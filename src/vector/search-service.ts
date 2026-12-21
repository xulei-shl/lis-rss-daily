/**
 * Unified Search Service
 *
 * Provides a single entry point for all search operations:
 * - Semantic search (vector similarity)
 * - Keyword search (SQL LIKE)
 * - Hybrid search (semantic + keyword fusion)
 * - Related articles (with caching)
 *
 * Includes automatic fallback to keyword search when semantic search fails.
 */

import { getDb } from '../db.js';
import { logger } from '../logger.js';
import { config as appConfig } from '../config.js';
import { getEmbedding } from './embedding-client.js';
import { query as queryVector } from './vector-store.js';
import { rerank } from './reranker.js';
import { jevRerank, type JevRerankScore } from './jev-reranker.js';
import { buildVectorText } from './text-builder.js';

const log = logger.child({ module: 'search-service' });

type Candidate = {
  articleId: number;
  score: number;
  document: string;
  jevScore?: number;
  relevanceLevel?: number | null;
  ranked?: boolean;
};

/* ── Public Types ── */

export enum SearchMode {
  SEMANTIC = 'semantic',
  KEYWORD = 'keyword',
  HYBRID = 'hybrid',
  RELATED = 'related',
}

export interface SearchRequest {
  mode: SearchMode;
  userId: number;

  // Query input
  query?: string;
  articleId?: number;

  // Search parameters
  limit?: number;
  offset?: number;

  /** 最低最终得分过滤（按 results[].score，分页前生效）；缺省不过滤 */
  minScore?: number;

  // Fusion parameters
  semanticWeight?: number;
  keywordWeight?: number;
  normalizeScores?: boolean;

  // Cache parameters (RELATED mode only)
  useCache?: boolean;
  refreshCache?: boolean;

  // Fallback
  fallbackEnabled?: boolean;
}

export interface SearchResult {
  articleId: number;
  score: number;
  semanticScore?: number;
  keywordScore?: number;
  /** JEV 精排综合分 0-1（未走 JEV 时缺省） */
  jevScore?: number;
  /** JEV score 档位 0-4（未走 JEV 时缺省） */
  relevanceLevel?: number | null;
  /** 是否经过 JEV/rerank 判分；false 表示回退向量分、应沉底 */
  ranked?: boolean;
  metadata?: {
    title: string;
    url: string;
    summary: string | null;
    published_at: string | null;
    rss_source_name?: string;
    source_name?: string;
    published_year?: number | null;
    published_issue?: number | null;
    published_volume?: number | null;
    source_origin?: 'rss' | 'journal' | 'keyword' | 'email' | 'web';
    journal_name?: string;
    keyword_name?: string;
  };
}

export interface SearchResponse {
  results: SearchResult[];
  mode: SearchMode;
  query?: string;
  total: number;
  page?: number;
  limit?: number;
  cached: boolean;
  fallback?: boolean;
  /** 本次排序实际使用的精排方式（仅语义检索上报） */
  rerank?: 'jev' | 'rerank' | 'vector';
}

/* ── Configuration ── */

const DEFAULT_LIMIT = 50;  // Increased from 10 to show more results
const MAX_RESULTS = 100;   // Maximum results to fetch from vector DB (optimized for performance)
const DEFAULT_SEMANTIC_WEIGHT = 0.7;
const DEFAULT_KEYWORD_WEIGHT = 0.3;

/**
 * Create a base query builder for articles with user source filtering.
 *
 * Encapsulates the common JOIN + user_id OR filter pattern that was repeated
 * across keywordSearchOnly, computeRelated, getRelatedFromCache, and
 * enrichWithMetadata, eliminating the Shotgun Surgery code smell.
 */
function createArticlesQuery(userId: number) {
  const db = getDb();
  return db
    .selectFrom('articles')
    .leftJoin('rss_sources', 'rss_sources.id', 'articles.rss_source_id')
    .leftJoin('journals', 'journals.id', 'articles.journal_id')
    .leftJoin('keyword_subscriptions', 'keyword_subscriptions.id', 'articles.keyword_id')
    .leftJoin('email_sources', 'email_sources.id', 'articles.email_source_id')
    .leftJoin('web_sources', 'web_sources.id', 'articles.web_source_id')
    .where((eb) =>
      eb.or([
        eb('rss_sources.user_id', '=', userId),
        eb('journals.user_id', '=', userId),
        eb('keyword_subscriptions.user_id', '=', userId),
        eb('email_sources.user_id', '=', userId),
        eb('web_sources.user_id', '=', userId),
      ])
    );
}

/**
 * 为给定文章 id 加载 JEV 精排用的候选文本（与索引器口径一致）。
 * 仅返回能构建出非空文本的条目。
 */
async function loadCandidateTexts(userId: number, ids: number[]): Promise<Map<number, string>> {
  if (ids.length === 0) return new Map();

  const rows = await createArticlesQuery(userId)
    .leftJoin('article_translations as t', 't.article_id', 'articles.id')
    .where('articles.id', 'in', ids)
    .select([
      'articles.id',
      'articles.title',
      'articles.content',
      'articles.markdown_content',
      't.title_zh',
      't.summary_zh',
    ])
    .execute();

  const texts = new Map<number, string>();
  for (const row of rows) {
    const text = buildVectorText(row as any);
    if (text) texts.set(row.id, text);
  }
  return texts;
}

/* ── Main Search Entry ── */

/**
 * Unified search entry point.
 */
export async function search(request: SearchRequest): Promise<SearchResponse> {
  const {
    mode,
    userId,
    query,
    articleId,
    limit = DEFAULT_LIMIT,
    offset = 0,
    minScore,
    semanticWeight = DEFAULT_SEMANTIC_WEIGHT,
    keywordWeight = DEFAULT_KEYWORD_WEIGHT,
    normalizeScores = true,
    useCache = true,
    refreshCache = false,
    fallbackEnabled = true,
  } = request;

  // Validate parameters
  if (mode === SearchMode.RELATED && !articleId) {
    throw new Error('articleId is required for RELATED mode');
  }
  if ((mode === SearchMode.SEMANTIC || mode === SearchMode.HYBRID || mode === SearchMode.KEYWORD) && !query) {
    throw new Error('query is required for search modes');
  }

  // Related articles with cache
  if (mode === SearchMode.RELATED) {
    const related = await searchRelated(
      userId,
      articleId!,
      limit,
      useCache && !refreshCache
    );

    if (minScore === undefined) return related;

    const filtered = related.results.filter((r) => r.score >= minScore);
    return {
      ...related,
      results: filtered.slice(offset, offset + limit),
      total: filtered.length,
    };
  }

  // Text search modes
  const effectiveQuery = query!.trim();
  const startTime = Date.now();

  try {
    let results: SearchResult[];
    let fallback = false;
    let rerankKind: 'jev' | 'rerank' | 'vector' | undefined;

    switch (mode) {
      case SearchMode.SEMANTIC: {
        const semOutcome = await semanticSearchOnly(
          userId,
          effectiveQuery,
          limit,
          appConfig.searchJevEnabled
        );
        results = semOutcome.results;
        rerankKind = semOutcome.rerank;
        break;
      }
      case SearchMode.KEYWORD:
        results = await keywordSearchOnly(userId, effectiveQuery, limit);
        break;
      case SearchMode.HYBRID: {
        const hybridResult = await hybridSearch(
          userId,
          effectiveQuery,
          limit,
          semanticWeight,
          keywordWeight,
          normalizeScores,
          fallbackEnabled
        );
        results = hybridResult.results;
        fallback = hybridResult.fallback;
        rerankKind = hybridResult.rerank;
        break;
      }
      default:
        throw new Error(`Unsupported search mode: ${mode}`);
    }

    const duration = Date.now() - startTime;
    log.info(
      { userId, mode, query: effectiveQuery, resultCount: results.length, duration, fallback },
      'Search completed'
    );

    // 最低分过滤在分页前生效，保证 total / page 与过滤后的结果一致
    const scored = minScore === undefined
      ? results
      : results.filter((r) => r.score >= minScore);

    return {
      results: scored.slice(offset, offset + limit),
      mode,
      query: effectiveQuery,
      total: scored.length,
      page: Math.floor(offset / limit) + 1,
      limit,
      cached: false,
      fallback,
      rerank: rerankKind,
    };
  } catch (error) {
    log.warn({ error, userId, mode, query: effectiveQuery }, 'Search failed, returning empty results');
    return {
      results: [],
      mode,
      query: effectiveQuery,
      total: 0,
      page: 1,
      limit,
      cached: false,
      fallback: false,
    };
  }
}

/* ── Semantic Search Only ── */

async function semanticSearchOnly(
  userId: number,
  query: string,
  limit: number,
  enableJev = false
): Promise<{ results: SearchResult[]; rerank: 'jev' | 'rerank' | 'vector' }> {
  const embedding = await getEmbedding(query, userId);
  const hits = await queryVector(userId, embedding, MAX_RESULTS, {
    user_id: userId,
  });

  const candidates: Candidate[] = hits
    .filter((hit) => Number.isFinite(hit.articleId) && hit.articleId > 0)
    .map((hit) => ({
      articleId: hit.articleId,
      score: hit.score,
      document: hit.document,
    }));

  // 词法补召回：向量对专有名词/缩写（如 AccessLib）不敏感，
  // 将标题/摘要/正文精确命中的文章并入候选池，再由精排统一打分。
  const vectorIds = new Set(candidates.map((c) => c.articleId));
  const keywordHits = await keywordSearchOnly(userId, query, MAX_RESULTS);
  const keywordOnly = keywordHits.filter((r) => !vectorIds.has(r.articleId));
  if (keywordOnly.length > 0) {
    const idSet = new Set(keywordOnly.map((r) => r.articleId));
    const texts = await loadCandidateTexts(userId, [...idSet]);
    for (const hit of keywordOnly) {
      const doc = texts.get(hit.articleId);
      if (!doc) continue;
      candidates.push({
        articleId: hit.articleId,
        // 精确词命中给出不低于 0.5 的保底分，避免被向量分淹没
        score: Math.max(0.5, hit.score),
        document: doc,
      });
    }
  }

  // 高分（含精确词命中）候选优先进入 JEV/rerank 的候选截断窗口
  candidates.sort((a, b) => b.score - a.score);

  let finalList = candidates;
  let rerankKind: 'jev' | 'rerank' | 'vector' = 'vector';

  // 精排第一优先：JEV（未启用/未配置/失败时返回 null，落到下一层）
  if (enableJev && candidates.length > 0) {
    const jevItems = candidates
      .slice(0, appConfig.searchJevMaxCandidates)
      .map((c) => ({ articleId: c.articleId, text: c.document }));
    const jevOutcome = await jevRerank(query, jevItems, userId);
    if (jevOutcome && jevOutcome.scores.size > 0) {
      finalList = applyJevRerank(candidates, jevOutcome.scores, MAX_RESULTS);
      rerankKind = 'jev';
    }
  }

  // 兜底：现有 reranker；其未配置时 rerank() 返回 null，最终退化为向量分排序
  if (rerankKind !== 'jev' && candidates.length > 0) {
    const rerankResults = await rerank(
      query,
      candidates.map((c) => c.document),
      userId,
      Math.min(MAX_RESULTS, candidates.length)
    );
    if (rerankResults) {
      finalList = applyRerank(candidates, rerankResults, MAX_RESULTS);
      rerankKind = 'rerank';
    }
  }

  const results = await enrichWithMetadata(
    userId,
    finalList.map((c) => ({
      articleId: c.articleId,
      score: c.score,
      jevScore: c.jevScore,
      relevanceLevel: c.relevanceLevel,
      ranked: c.ranked,
    }))
  );

  return { results, rerank: rerankKind };
}

/* ── Keyword Search Only ── */

async function keywordSearchOnly(
  userId: number,
  query: string,
  limit: number,
  includeRejected: boolean = true  // 默认包含未通过的文章
): Promise<SearchResult[]> {
  const lowerQuery = query.toLowerCase();
  const terms = query.trim().split(/\s+/).filter((t) => t.length > 0);

  const calcRelevance = (title: string, titleZh?: string | null): number => {
    let score = 0;
    const safeTitle = `${title ?? ''} ${titleZh ?? ''}`.toLowerCase();

    if (safeTitle.includes(lowerQuery)) score += 0.7;
    if (safeTitle.startsWith(lowerQuery)) score += 0.3;

    return Math.min(score, 1);
  };

  // 支持全部来源：RSS、期刊、关键词订阅、邮件订阅、网页抓取
  // 默认包含所有状态的文章（passed + rejected），除非 includeRejected 为 false
  let queryBuilder = createArticlesQuery(userId)
    .leftJoin('article_translations as t', 't.article_id', 'articles.id');

  // 只有当 includeRejected 为 false 时才过滤只返回 passed 的文章
  if (!includeRejected) {
    queryBuilder = queryBuilder.where('articles.filter_status', '=', 'passed');
  }

  if (terms.length > 0) {
    queryBuilder = queryBuilder.where((eb) =>
      eb.and(
        terms.map((term) => {
          const pattern = `%${term}%`;
          return eb.or([
            eb('articles.title', 'like', pattern),
            eb('articles.summary', 'like', pattern),
            eb('articles.markdown_content', 'like', pattern),
            eb('t.title_zh', 'like', pattern),
            eb('t.summary_zh', 'like', pattern),
          ]);
        })
      )
    );
  }

  const articles = await queryBuilder
    .select([
      'articles.id',
      'articles.title',
      'articles.url',
      'articles.summary',
      'articles.published_at',
      'articles.source_origin',
      't.title_zh',
      't.summary_zh',
      'rss_sources.name as rss_source_name',
      'journals.name as journal_name',
      'keyword_subscriptions.keyword as keyword_name',
      'email_sources.name as email_source_name',
      'web_sources.name as web_source_name',
    ])
    .orderBy('articles.published_at', 'desc')
    .limit(MAX_RESULTS)
    .execute();

  return articles
    .map((article) => ({
      articleId: article.id,
      score: calcRelevance(article.title, article.title_zh),
      keywordScore: calcRelevance(article.title, article.title_zh),
      metadata: {
        title: article.title_zh?.trim() || article.title,
        url: article.url,
        summary: article.summary || article.summary_zh || null,
        published_at: article.published_at,
        source_origin: article.source_origin,
        rss_source_name: article.rss_source_name ?? undefined,
        journal_name: article.journal_name ?? undefined,
        keyword_name: article.keyword_name ?? undefined,
        source_name: article.email_source_name ?? article.web_source_name ?? undefined,
      },
    }))
    .sort((a, b) => b.score - a.score);
}

/* ── Hybrid Search ── */

interface HybridResult {
  results: SearchResult[];
  fallback: boolean;
  /** 融合后是否走了 JEV 精排（未走时为 undefined，表示保留加权融合排序的兜底） */
  rerank?: 'jev';
}

async function hybridSearch(
  userId: number,
  query: string,
  limit: number,
  semanticWeight: number,
  keywordWeight: number,
  normalizeScores: boolean,
  fallbackEnabled: boolean
): Promise<HybridResult> {
  // Try semantic search
  let semanticResults: SearchResult[] = [];
  let semanticFailed = false;

  try {
    semanticResults = (await semanticSearchOnly(userId, query, limit)).results;
  } catch (error) {
    semanticFailed = true;
    log.warn({ error, query }, 'Semantic search failed in hybrid mode');
  }

  // Keyword search (always succeeds)
  const keywordResults = await keywordSearchOnly(userId, query, limit);

  // Fallback: if semantic failed and fallback enabled, return keyword-only
  if (semanticFailed && semanticResults.length === 0) {
    if (fallbackEnabled) {
      log.info({ query, count: keywordResults.length }, 'Using keyword-only results (fallback)');
      return { results: keywordResults, fallback: true };
    }
    // If fallback disabled, throw the original error
    throw new Error('Semantic search failed and fallback is disabled');
  }

  // Merge results
  const mergedByArticleId = new Map<number, SearchResult>();

  // Add semantic results
  for (const result of semanticResults) {
    mergedByArticleId.set(result.articleId, {
      ...result,
      semanticScore: result.score,
    });
  }

  // Merge keyword results
  for (const result of keywordResults) {
    const existing = mergedByArticleId.get(result.articleId);
    if (existing) {
      // Merge scores
      const kwScore = result.keywordScore ?? result.score;
      const semScore = existing.semanticScore ?? existing.score;

      let finalScore: number;
      if (normalizeScores) {
        // Normalize semantic scores (search page behavior)
        const maxSemScore = Math.max(
          ...semanticResults.map((r) => r.semanticScore ?? r.score),
          0.01
        );
        const normalizedSem = semScore / maxSemScore;
        finalScore = normalizedSem * semanticWeight + kwScore * keywordWeight;
      } else {
        // No normalization (related articles behavior)
        finalScore = semScore * semanticWeight + kwScore * keywordWeight;
      }

      mergedByArticleId.set(result.articleId, {
        ...existing,
        score: finalScore,
        keywordScore: kwScore,
      });
    } else {
      // Keyword-only result
      mergedByArticleId.set(result.articleId, {
        ...result,
        keywordScore: result.score,
      });
    }
  }

  const results = Array.from(mergedByArticleId.values())
    .sort((a, b) => b.score - a.score);

  // Phase 3：融合去重后，对候选池统一 JEV 精排；
  // 未配置 / 失败 / 无文本时不改变顺序，保留当前加权融合排序（兜底）。
  if (appConfig.searchJevEnabled && results.length > 0) {
    const pool = results.slice(0, appConfig.searchJevMaxCandidates);
    const texts = await loadCandidateTexts(userId, pool.map((r) => r.articleId));
    const jevItems = pool
      .map((r) => ({ articleId: r.articleId, text: texts.get(r.articleId) ?? '' }))
      .filter((item) => item.text.length > 0);

    const jevOutcome = jevItems.length > 0 ? await jevRerank(query, jevItems, userId) : null;
    if (jevOutcome && jevOutcome.scores.size > 0) {
      return {
        results: applyJevRerank(results, jevOutcome.scores, results.length),
        fallback: false,
        rerank: 'jev',
      };
    }
  }

  return { results, fallback: false };
}

/* ── Related Articles Search ── */

async function searchRelated(
  userId: number,
  articleId: number,
  limit: number,
  useCache: boolean
): Promise<SearchResponse> {
  // Try cache first if enabled
  if (useCache) {
    const cached = await getRelatedFromCache(userId, articleId, limit);
    if (cached.length > 0) {
      return {
        results: cached,
        mode: SearchMode.RELATED,
        total: cached.length,
        limit,
        cached: true,
      };
    }
  }

  // Compute related articles
  const computed = await computeRelated(
    userId,
    articleId,
    limit
  );

  // Save cache asynchronously
  saveRelatedToCache(articleId, computed).catch((error) => {
    log.warn({ error, articleId }, 'Failed to save related articles cache');
  });

  return {
    results: computed,
    mode: SearchMode.RELATED,
    total: computed.length,
    limit,
    cached: false,
  };
}

async function computeRelated(
  userId: number,
  articleId: number,
  limit: number
): Promise<SearchResult[]> {
  // Get source article (支持 RSS、期刊、关键词、邮箱、网页五种来源)
  const article = await createArticlesQuery(userId)
    .leftJoin('article_translations as t', 't.article_id', 'articles.id')
    .where('articles.id', '=', articleId)
    .select([
      'articles.id',
      'articles.title',
      'articles.content',
      'articles.markdown_content',
      't.title_zh',
      't.summary_zh',
    ])
    .executeTakeFirst();

  if (!article) return [];

  // Build query text
  const text = buildVectorText(article as any);
  if (!text) return [];

  // Semantic search only (keyword search removed)
  const embedding = await getEmbedding(text, userId);
  const semanticHits = await queryVector(userId, embedding, Math.max(limit * 10, 100), {
    user_id: userId,
  });

  // 先过滤掉本人不可见或未通过过滤/未完成的文章，再截取候选，
  // 避免向量库中被拒绝文章挤占候选导致相关文献为空。
  const hitIds = semanticHits
    .filter((hit) => hit.articleId && hit.articleId !== articleId)
    .map((hit) => hit.articleId);
  if (hitIds.length === 0) return [];

  const eligibleRows = await createArticlesQuery(userId)
    .where('articles.filter_status', '=', 'passed')
    .where('articles.process_status', '=', 'completed')
    .where('articles.id', 'in', hitIds)
    .select(['articles.id'])
    .execute();
  const eligibleIds = new Set(eligibleRows.map((row) => row.id));

  const semanticResults = semanticHits
    .filter((hit) => hit.articleId && hit.articleId !== articleId && eligibleIds.has(hit.articleId))
    .map((hit) => ({
      articleId: hit.articleId,
      finalScore: hit.score,
      semanticScore: hit.score,
    }));

  if (semanticResults.length === 0) return [];

  // Sort by score descending
  semanticResults.sort((a, b) => b.finalScore - a.finalScore);

  // Apply score threshold logic:
  // - Prioritize articles with score > 0.6, max 5 articles
  // - If insufficient high-score articles, return max 3 articles by score
  const highScoreArticles = semanticResults.filter((r) => r.finalScore > 0.6);
  const effectiveLimit = highScoreArticles.length >= 3 ? Math.min(limit, 5) : Math.min(limit, 3);
  const topResults = highScoreArticles.length >= effectiveLimit
    ? highScoreArticles.slice(0, effectiveLimit)
    : semanticResults.slice(0, effectiveLimit);

  // Load details (支持三种来源)
  const topIds = topResults.map((item) => item.articleId);
  if (topIds.length === 0) return [];

  const rows = await createArticlesQuery(userId)
    .where('articles.filter_status', '=', 'passed')
    .where('articles.process_status', '=', 'completed')
    .where('articles.id', 'in', topIds)
    .select([
      'articles.id',
      'articles.title',
      'articles.url',
      'articles.published_at',
      'articles.source_origin',
      'rss_sources.name as rss_source_name',
      'journals.name as journal_name',
      'keyword_subscriptions.keyword as keyword_name',
      'email_sources.name as email_source_name',
      'web_sources.name as web_source_name',
    ])
    .execute();

  const scoreLookup = new Map(topResults.map((item) => [item.articleId, item.finalScore]));
  const semScoreLookup = new Map(topResults.map((item) => [item.articleId, item.semanticScore]));

  return rows
    .map((row) => ({
      articleId: row.id,
      score: Number(scoreLookup.get(row.id) ?? 0),
      semanticScore: semScoreLookup.get(row.id),
      keywordScore: undefined,
      metadata: {
        title: row.title,
        url: row.url,
        summary: null,
        published_at: row.published_at,
        source_origin: row.source_origin,
        rss_source_name: row.rss_source_name ?? undefined,
        journal_name: row.journal_name ?? undefined,
        keyword_name: row.keyword_name ?? undefined,
        source_name: row.email_source_name ?? row.web_source_name ?? undefined,
      },
    }))
    .filter((row) => row.articleId !== articleId)
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const aTime = a.metadata?.published_at ? Date.parse(a.metadata.published_at) : 0;
      const bTime = b.metadata?.published_at ? Date.parse(b.metadata.published_at) : 0;
      return bTime - aTime;
    })
    .slice(0, effectiveLimit);
}

async function getRelatedFromCache(
  userId: number,
  articleId: number,
  limit: number
): Promise<SearchResult[]> {
  // 支持三种来源：RSS、期刊、关键词订阅
  const rows = await createArticlesQuery(userId)
    .innerJoin('article_related as ar', 'articles.id', 'ar.related_article_id')
    .where('ar.article_id', '=', articleId)
    .where('articles.filter_status', '=', 'passed')
    .where('articles.process_status', '=', 'completed')
    .select([
      'articles.id',
      'articles.title',
      'articles.url',
      'articles.published_at',
      'articles.source_origin',
      'rss_sources.name as rss_source_name',
      'journals.name as journal_name',
      'keyword_subscriptions.keyword as keyword_name',
      'email_sources.name as email_source_name',
      'web_sources.name as web_source_name',
      'ar.score as score',
    ])
    .orderBy('ar.score', 'desc')
    .orderBy('articles.published_at', 'desc')
    .limit(limit)
    .execute();

  return rows.map((row) => ({
    articleId: row.id,
    score: Number(row.score ?? 0),
    metadata: {
      title: row.title,
      url: row.url,
      summary: null,
      published_at: row.published_at,
      source_origin: row.source_origin,
      rss_source_name: row.rss_source_name ?? undefined,
      journal_name: row.journal_name ?? undefined,
      keyword_name: row.keyword_name ?? undefined,
      source_name: row.email_source_name ?? row.web_source_name ?? undefined,
    },
  }));
}

async function saveRelatedToCache(articleId: number, results: SearchResult[]): Promise<void> {
  const db = getDb();
  const now = new Date().toISOString();

  await db.transaction().execute(async (trx) => {
    await trx.deleteFrom('article_related').where('article_id', '=', articleId).execute();

    if (results.length === 0) return;

    await trx
      .insertInto('article_related')
      .values(
        results.map((item) => ({
          article_id: articleId,
          related_article_id: item.articleId,
          score: item.score,
          created_at: now,
          updated_at: now,
        }))
      )
      .execute();
  });
}

/* ── Utility Functions ── */

async function enrichWithMetadata(
  userId: number,
  results: Array<{
    articleId: number;
    score: number;
    jevScore?: number;
    relevanceLevel?: number | null;
    ranked?: boolean;
  }>
): Promise<SearchResult[]> {
  if (results.length === 0) return [];

  const ids = results.map((r) => r.articleId);

  // 支持三种来源：RSS、期刊、关键词订阅
  const articles = await createArticlesQuery(userId)
    .where('articles.filter_status', '=', 'passed')
    .where('articles.id', 'in', ids)
    .select([
      'articles.id',
      'articles.title',
      'articles.url',
      'articles.published_at',
      'articles.source_origin',
      'rss_sources.name as rss_source_name',
      'journals.name as journal_name',
      'keyword_subscriptions.keyword as keyword_name',
      'email_sources.name as email_source_name',
      'web_sources.name as web_source_name',
    ])
    .execute();

  const articleMap = new Map(articles.map((a) => [a.id, a]));

  return results
    .filter((r) => articleMap.has(r.articleId))
    .map((r) => {
      const article = articleMap.get(r.articleId)!;
      return {
        articleId: r.articleId,
        score: r.score,
        jevScore: r.jevScore,
        relevanceLevel: r.relevanceLevel,
        ranked: r.ranked,
        metadata: {
          title: article.title,
          url: article.url,
          summary: null,
          published_at: article.published_at,
          source_origin: article.source_origin,
          rss_source_name: article.rss_source_name ?? undefined,
          journal_name: article.journal_name ?? undefined,
          keyword_name: article.keyword_name ?? undefined,
          source_name: article.email_source_name ?? article.web_source_name ?? undefined,
        },
      };
    });
}

/**
 * 应用 JEV 精排结果：JEV 分主排序，未判分候选沉底但保留。
 *
 * `searchJevWeight < 1` 时与归一化向量分加权融合；`>= 1` 时直接用 JEV 分。
 */
function applyJevRerank<
  T extends {
    articleId: number;
    score: number;
    jevScore?: number;
    relevanceLevel?: number | null;
    ranked?: boolean;
  }
>(candidates: T[], scores: Map<number, JevRerankScore>, limit: number): T[] {
  const maxVectorScore = Math.max(...candidates.map((c) => c.score), 0.01);
  const weight = appConfig.searchJevWeight;

  const annotated = candidates.map((candidate) => {
    const jev = scores.get(candidate.articleId);
    if (!jev) {
      return { ...candidate, ranked: false };
    }

    const normalizedVector = candidate.score / maxVectorScore;
    const score =
      weight >= 1
        ? jev.value
        : weight * jev.value + (1 - weight) * normalizedVector;

    return {
      ...candidate,
      score,
      jevScore: jev.value,
      relevanceLevel: jev.relevanceLevel,
      ranked: true,
    };
  });

  annotated.sort((a, b) => {
    const aRanked = a.ranked ? 0 : 1;
    const bRanked = b.ranked ? 0 : 1;
    if (aRanked !== bRanked) return aRanked - bRanked;
    return b.score - a.score;
  });

  return annotated.slice(0, limit);
}

function applyRerank(
  candidates: Array<{ articleId: number; score: number; document: string }>,
  rerankResults: Array<{ index: number; score: number }>,
  limit: number
): Array<{ articleId: number; score: number; document: string }> {
  if (rerankResults.length === 0) return candidates.slice(0, limit);

  const picked = new Set<number>();
  const reordered: typeof candidates = [];

  for (const item of rerankResults) {
    const idx = item.index;
    if (!Number.isFinite(idx) || idx < 0 || idx >= candidates.length) continue;
    picked.add(idx);
    reordered.push({
      ...candidates[idx],
      score: item.score,
    });
  }

  for (let i = 0; i < candidates.length; i++) {
    if (picked.has(i)) continue;
    reordered.push(candidates[i]);
  }

  return reordered.slice(0, limit);
}
