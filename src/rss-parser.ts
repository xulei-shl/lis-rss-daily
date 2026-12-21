/**
 * RSS Parser Module
 *
 * RSS/Atom feed parser using rss-parser library.
 * Provides feed parsing, validation, and error handling.
 * Connects directly (no proxy support).
 *
 * Fetch hardening:
 * - Explicit undici Agent connect options (fixes slow / IPv6-unreachable hosts
 *   where Node's default 250ms dual-stack attempt timeout fails too early).
 * - Bounded retries with exponential backoff for transient network/HTTP errors.
 * - Total deadline so one slow feed cannot hang a fetch task.
 * - Response size limit and charset-aware decoding.
 * - Feed XML cleanup (illegal control chars, bare ampersands, invalid dates)
 *   so one bad <updated> value does not break the whole feed.
 * - Error messages include the underlying network cause instead of only
 *   "fetch failed".
 */

import Parser from 'rss-parser';
import { Agent } from 'undici';
import { logger } from './logger.js';
import { config } from './config.js';
import { intEnv } from './utils/env.js';

const log = logger.child({ module: 'rss-parser' });

// Per-attempt fetch timeout (ms)
const REQUEST_TIMEOUT_MS = intEnv(process.env.RSS_REQUEST_TIMEOUT, 20000, 1000);
// Number of retries after the first failed attempt
const MAX_RETRIES = intEnv(process.env.RSS_FETCH_RETRIES, 2, 0);
// Base delay for exponential backoff (ms)
const RETRY_BASE_DELAY_MS = intEnv(process.env.RSS_RETRY_BASE_DELAY, 1000, 0);
// Maximum accepted feed body size (bytes)
const MAX_FEED_BYTES = intEnv(process.env.RSS_MAX_FEED_BYTES, 5 * 1024 * 1024, 1024);
// TCP connect timeout (ms) for direct connections
const CONNECT_TIMEOUT_MS = intEnv(process.env.RSS_CONNECT_TIMEOUT, 15000, 1000);
// Time allowed per address when Node tries IPv4/IPv6 in parallel (ms).
// Node's default is 250ms, which is too short for slow servers.
const CONNECT_ATTEMPT_TIMEOUT_MS = intEnv(process.env.RSS_CONNECT_ATTEMPT_TIMEOUT, 5000, 500);

const RETRYABLE_HTTP_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

const RETRYABLE_NETWORK_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
]);

/**
 * RSS feed item structure
 */
export interface RSSFeedItem {
  title: string;
  link: string;
  pubDate?: string;
  content?: string;
  contentSnippet?: string;
  description?: string;
  guid?: string;
  author?: string;
  categories?: string[];
}

/**
 * Parsed RSS feed structure
 */
export interface RSSFeed {
  title: string;
  description?: string;
  link?: string;
  language?: string;
  lastBuildDate?: string;
  items: RSSFeedItem[];
}

/**
 * Result of RSS feed parsing
 */
export interface ParseResult {
  success: boolean;
  feed?: RSSFeed;
  error?: string;
  itemCount: number;
  fetchTime: number;
}

/**
 * RSS source validation result
 */
export interface ValidationResult {
  valid: boolean;
  error?: string;
  feedTitle?: string;
  itemCount?: number;
}

/** Error with metadata used by the retry loop. */
class FeedFetchError extends Error {
  constructor(
    message: string,
    public readonly retryable: boolean,
    public readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = 'FeedFetchError';
  }
}

/** Small async delay helper. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Collect error codes/messages from an error and its cause/aggregate children. */
function collectErrorDetails(error: unknown, out: string[] = []): string[] {
  if (!error || typeof error !== 'object') return out;
  const err = error as {
    code?: unknown;
    message?: unknown;
    address?: unknown;
    port?: unknown;
    errors?: unknown;
    cause?: unknown;
  };

  if (typeof err.code === 'string' && err.code.length > 0) {
    const addr = typeof err.address === 'string' ? ` ${err.address}${err.port ? `:${String(err.port)}` : ''}` : '';
    out.push(`${err.code}${addr}`);
  } else if (typeof err.message === 'string' && err.message.length > 0 && err.message !== 'fetch failed') {
    out.push(err.message);
  }

  if (Array.isArray(err.errors)) {
    for (const child of err.errors) collectErrorDetails(child, out);
  }
  if (err.cause) collectErrorDetails(err.cause, out);
  return out;
}

/** Human-readable description of a fetch error, including the real cause. */
function describeFetchError(error: unknown): string {
  const details = [...new Set(collectErrorDetails(error))];
  if (details.length > 0) return details.join('; ');
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

/** True if any error code in the chain is considered transient. */
function isRetryableNetworkError(error: unknown): boolean {
  const codes = collectErrorDetails(error);
  return codes.some((entry) => {
    const code = entry.split(' ')[0];
    return RETRYABLE_NETWORK_CODES.has(code);
  });
}

/** Parse Retry-After header (seconds or HTTP date) into milliseconds. */
function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number.parseInt(value, 10);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return undefined;
}

/** Decode response bytes using the HTTP charset or the XML declaration. */
function decodeResponseText(bytes: Buffer, contentType: string | null): string {
  let charset = /charset=["']?([^;"'\s]+)/i.exec(contentType || '')?.[1];
  if (!charset) {
    const head = bytes.subarray(0, 256).toString('latin1');
    charset = /<\?xml[^>]*encoding=["']([^"']+)["']/i.exec(head)?.[1];
  }
  const decoder = charset
    ? (() => {
        try {
          return new TextDecoder(charset, { fatal: false });
        } catch {
          return new TextDecoder('utf-8', { fatal: false });
        }
      })()
    : new TextDecoder('utf-8', { fatal: false });
  return decoder.decode(bytes);
}

/**
 * Read response body as text with a hard size limit.
 */
async function readBodyText(response: Response, maxBytes: number): Promise<string> {
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new FeedFetchError(`Feed is too large (${declaredLength} bytes, limit ${maxBytes})`, false);
  }
  if (!response.body) return '';

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new FeedFetchError(`Feed is too large (limit ${maxBytes} bytes)`, false);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof FeedFetchError) throw error;
    throw new FeedFetchError(`Failed to read feed response: ${describeFetchError(error)}`, true);
  }

  const bytes = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)));
  return decodeResponseText(bytes, response.headers.get('content-type'));
}

/**
 * Clean feed XML so common publisher mistakes do not fail the whole parse.
 * Runs only outside CDATA sections.
 */
function sanitizeFeedXml(xml: string): string {
  const withoutBom = xml.replace(/^\uFEFF/, '');
  // Remove control characters that are illegal in XML 1.0 (tab/LF/CR are allowed).
  const withoutControlChars = withoutBom.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '');

  return withoutControlChars
    .split(/(<!\[CDATA\[[\s\S]*?\]\]>)/)
    .map((segment, index) => {
      if (index % 2 === 1) return segment; // CDATA stays untouched

      // Escape bare ampersands (not part of an entity).
      let cleaned = segment.replace(/&(?!(?:[a-zA-Z][\w.-]*|#\d+|#x[0-9a-fA-F]+);)/g, '&amp;');

      // Drop invalid date values so rss-parser does not throw RangeError.
      cleaned = cleaned.replace(
        /<((?:[a-zA-Z_][\w.-]*:)?(?:updated|published|pubDate|lastBuildDate|date|issued|modified|created))\b([^>]*)>([\s\S]*?)<\/\1>/g,
        (match, tag: string, attrs: string, value: string) => {
          const trimmed = value.trim();
          if (!trimmed) return match;
          if (Number.isNaN(Date.parse(trimmed))) return `<${tag}${attrs}></${tag}>`;
          return match;
        }
      );

      return cleaned;
    })
    .join('');
}

/** Return a valid ISO date string from candidate values, or undefined. */
function pickValidDate(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (value instanceof Date) {
      if (!Number.isNaN(value.getTime())) return value.toISOString();
      continue;
    }
    if (typeof value !== 'string' || !value.trim()) continue;
    const time = Date.parse(value.trim());
    if (!Number.isNaN(time)) return new Date(time).toISOString();
  }
  return undefined;
}

/** Map a parsed rss-parser item into the project's RSSFeedItem shape. */
function toFeedItem(item: Record<string, any>): RSSFeedItem {
  let authorValue: string | undefined;
  if (item.creator) {
    authorValue = item.creator;
  } else if (item.author) {
    if (typeof item.author === 'string') {
      authorValue = item.author;
    } else if (typeof item.author === 'object' && item.author.name) {
      authorValue = item.author.name;
    }
  }

  const feedItem: RSSFeedItem = {
    title: item.title || 'Untitled',
    link: item.link || '',
    // Atom uses <published>, RSS uses <pubDate>. Ignore invalid dates.
    pubDate: pickValidDate(item.pubDate, item.published, item.isoDate),
    content: item.content || item['content:encoded'] || item.summary,
    contentSnippet: item.contentSnippet,
    description: item.description || item.summary,
    // Atom uses <id>, RSS uses <guid>
    guid: item.guid || item.id,
    author: authorValue,
    categories: Array.isArray(item.categories) ? item.categories : [],
  };
  return feedItem;
}

/** Map a parsed rss-parser feed into the project's RSSFeed shape. */
function toFeed(feed: { title?: string; description?: string; link?: string; language?: string; lastBuildDate?: string; items?: any[] }): RSSFeed {
  return {
    title: feed.title || 'Untitled Feed',
    description: feed.description,
    link: feed.link,
    language: feed.language,
    lastBuildDate: pickValidDate(feed.lastBuildDate),
    items: (feed.items || []).map(toFeedItem),
  };
}

/**
 * RSS Parser implementation
 */
export class RSSParserImpl {
  private parser: Parser;

  private dispatcher: Agent;

  constructor() {
    this.dispatcher = new Agent({
      connect: {
        timeout: CONNECT_TIMEOUT_MS,
        autoSelectFamilyAttemptTimeout: CONNECT_ATTEMPT_TIMEOUT_MS,
      },
    });

    this.parser = new Parser({
      timeout: 10000,
      customFields: {
        item: ['author', 'categories'],
      },
    });
  }

  /**
   * Normalize and validate the feed URL.
   */
  private normalizeUrl(url: string): string {
    const trimmed = url.trim();
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new FeedFetchError(`Invalid URL: ${url}`, false);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new FeedFetchError(`Unsupported URL protocol: ${parsed.protocol}`, false);
    }
    return parsed.toString();
  }

  /**
   * Perform one HTTP request and return the response body text.
   */
  private async fetchOnce(url: string, timeoutMs: number): Promise<string> {
    let response: Response;
    try {
      response = await fetch(url, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          Accept: 'application/rss+xml, application/rdf+xml, application/atom+xml, application/xml, text/xml, */*',
          'Accept-Language': 'en-US,en;q=0.9',
          'Cache-Control': 'no-cache',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
        dispatcher: this.dispatcher,
      } as RequestInit);
    } catch (error) {
      const err = error as { name?: string; code?: string; message?: string };
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
        throw new FeedFetchError(`Request timed out after ${timeoutMs}ms`, true);
      }
      const retryable = isRetryableNetworkError(error);
      throw new FeedFetchError(`Network error: ${describeFetchError(error)}`, retryable);
    }

    if (!response.ok) {
      const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
      await response.body?.cancel().catch(() => {});
      const statusText = response.statusText ? ` ${response.statusText}` : '';
      throw new FeedFetchError(`HTTP ${response.status}${statusText}`, RETRYABLE_HTTP_STATUS.has(response.status), retryAfterMs);
    }

    return readBodyText(response, MAX_FEED_BYTES);
  }

  /**
   * Fetch feed XML with retries and a total time budget.
   */
  private async fetchFeedXML(url: string, totalBudgetMs: number): Promise<string> {
    const startedAt = Date.now();
    let lastError: unknown;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      const elapsed = Date.now() - startedAt;
      const remaining = totalBudgetMs - elapsed;
      if (remaining <= 500) break;

      const attemptTimeoutMs = Math.min(REQUEST_TIMEOUT_MS, remaining);

      try {
        return await this.fetchOnce(url, attemptTimeoutMs);
      } catch (error) {
        lastError = error;

        if (!(error instanceof FeedFetchError) || !error.retryable || attempt === MAX_RETRIES) {
          throw error;
        }

        const backoff = RETRY_BASE_DELAY_MS * Math.pow(2, attempt) + Math.floor(Math.random() * 250);
        const delay = Math.min(error.retryAfterMs ?? backoff, 10000);
        const timeLeft = totalBudgetMs - (Date.now() - startedAt);

        if (timeLeft < delay + 1000) {
          throw error;
        }

        log.warn(
          { url, attempt: attempt + 1, error: error.message, nextDelayMs: delay },
          'RSS fetch failed, retrying'
        );
        await sleep(delay);
      }
    }

    if (lastError instanceof FeedFetchError) throw lastError;
    throw new FeedFetchError('Request timed out', true);
  }

  /**
   * Parse XML text into an rss-parser feed with sanitization and clear errors.
   */
  private async parseXml(xml: string): Promise<ReturnType<Parser['parseString']> extends Promise<infer T> ? T : never> {
    if (!xml.trim()) {
      throw new FeedFetchError('Feed response is empty', false);
    }

    const cleaned = sanitizeFeedXml(xml);

    try {
      return await this.parser.parseString(cleaned);
    } catch (error) {
      if (/^\s*(?:<!doctype\s+html|<html[\s>])/i.test(cleaned)) {
        throw new FeedFetchError('URL did not return an RSS/Atom feed (got an HTML page)', false);
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new FeedFetchError(`Invalid feed XML: ${message}`, false);
    }
  }

  /**
   * Parse RSS feed from URL
   * @param url - RSS feed URL
   * @returns Parse result with feed data or error
   */
  async parseFeed(url: string): Promise<ParseResult> {
    const startTime = Date.now();

    try {
      log.debug({ url }, 'Parsing RSS feed');

      const normalizedUrl = this.normalizeUrl(url);
      // Leave a small margin so the scheduler's outer timeout fires later.
      const totalBudgetMs = Math.max(5000, config.rssFetchTimeout - 2000);

      const xml = await this.fetchFeedXML(normalizedUrl, totalBudgetMs);
      const parsed = await this.parseXml(xml);
      const feed = toFeed(parsed);
      const elapsed = Date.now() - startTime;

      log.info(
        { url, itemCount: feed.items.length, elapsed: `${elapsed}ms` },
        'RSS feed parsed successfully'
      );

      return {
        success: true,
        feed,
        itemCount: feed.items.length,
        fetchTime: elapsed,
      };
    } catch (error) {
      const elapsed = Date.now() - startTime;
      const errorMessage = error instanceof Error ? error.message : String(error);

      log.error(
        { url, error: errorMessage, elapsed: `${elapsed}ms` },
        'Failed to parse RSS feed'
      );

      return {
        success: false,
        error: errorMessage,
        itemCount: 0,
        fetchTime: elapsed,
      };
    }
  }

  /**
   * Validate RSS source (quick check)
   * @param url - RSS feed URL to validate
   * @returns Validation result
   */
  async validateSource(url: string): Promise<ValidationResult> {
    try {
      const result = await this.parseFeed(url);

      if (result.success && result.feed) {
        return {
          valid: true,
          feedTitle: result.feed.title,
          itemCount: result.itemCount,
        };
      }

      return {
        valid: false,
        error: result.error || 'Unknown error',
      };
    } catch (error) {
      return {
        valid: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Parse RSS feed from raw XML string
   * @param xml - Raw XML string
   * @returns Parse result with feed data or error
   */
  async parseFromString(xml: string): Promise<ParseResult> {
    const startTime = Date.now();

    try {
      log.debug('Parsing RSS feed from string');

      const parsed = await this.parseXml(xml);
      const feed = toFeed(parsed);
      const elapsed = Date.now() - startTime;

      log.info(
        { itemCount: feed.items.length, elapsed: `${elapsed}ms` },
        'RSS feed parsed successfully from string'
      );

      return {
        success: true,
        feed,
        itemCount: feed.items.length,
        fetchTime: elapsed,
      };
    } catch (error) {
      const elapsed = Date.now() - startTime;
      const errorMessage = error instanceof Error ? error.message : String(error);

      log.error(
        { error: errorMessage, elapsed: `${elapsed}ms` },
        'Failed to parse RSS feed from string'
      );

      return {
        success: false,
        error: errorMessage,
        itemCount: 0,
        fetchTime: elapsed,
      };
    }
  }
}

// Singleton instance
let _instance: RSSParserImpl | null = null;

/**
 * Get RSS parser instance
 */
export function getRSSParser(): RSSParserImpl {
  if (!_instance) {
    _instance = new RSSParserImpl();
  }
  return _instance;
}

/**
 * Initialize RSS parser
 */
export function initRSSParser(): RSSParserImpl {
  return getRSSParser();
}
