/**
 * Configuration management
 *
 * Centralized configuration with environment variable support.
 */

import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { floatEnv, intEnv } from './utils/env.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const dataDir = path.dirname(process.env.DATABASE_PATH ? path.resolve(process.env.DATABASE_PATH) : path.join(process.cwd(), 'data', 'rss-tracker.db'));

export interface Config {
  // Server
  host: string;
  port: number;
  baseUrl: string;
  /** 公开分享链接使用的外部可访问地址（PUBLIC_BASE_URL > 非回环 BASE_URL > 局域网 IPv4） */
  publicBaseUrl: string;

  // Database
  databasePath: string;

  // JWT
  jwtSecret: string;
  jwtExpiresIn: string;

  // LLM
  llmProvider: 'openai' | 'gemini';
  openaiApiKey?: string;
  openaiBaseUrl?: string;
  openaiDefaultModel: string;
  geminiApiKey?: string;
  geminiModel: string;
  llmEncryptionKey: string;

  // RSS
  rssFetchSchedule: string;
  rssFetchEnabled: boolean;
  rssMaxConcurrent: number;
  rssFetchTimeout: number;
  rssFirstRunMaxArticles: number;

  // Related Articles Refresh
  relatedRefreshEnabled: boolean;
  relatedRefreshSchedule: string;
  relatedRefreshBatchSize: number;
  relatedRefreshStaleDays: number;

  // Daily Summary
  dailySummaryEnabled: boolean;
  dailySummarySchedule: string;
  dailySummaryTypes: string[];
  dailySummaryUserId: number;
  /** 每日音频是否在在线收听链接之外再推送音频附件（默认关闭） */
  dailyAudioAttachmentEnabled: boolean;

  // Local TTS (daily summary audio)
  ttsEnabled: boolean;
  ttsTypes: string[];
  ttsProvider: 'neutts' | 'pokka';
  ttsModel: string;
  ttsVoice: string;
  ttsLanguage: string;
  ttsModelDir: string;
  ttsNeuttsDir?: string;
  ttsPokkaDir?: string;
  ttsVenvDir: string;
  ttsPython: string;
  ttsPythonPath: string;
  ttsBackend: string;
  ttsThreads: number;
  ttsSeed: number;
  ttsTemperature: number;
  ttsTimeoutMs: number;

  // Insights
  insightsEnabled: boolean;
  insightsSchedule: string;
  insightsIntervalDays: number;
  insightsDays: number;
  insightsUserId: number;

  // Search AI Summary
  searchAiSummaryGuestEnabled: boolean;

  // Logging
  logLevel: string;
  logFile?: string;
  llmLogFile?: string;
  llmLogFullPrompt: boolean;
  llmLogFullSampleRate: number;

  // LLM Rate Limiting
  llmRateLimitEnabled: boolean;
  llmRateLimitRequestsPerMinute: number;
  llmRateLimitBurstCapacity: number;
  llmRateLimitQueueTimeout: number;

  // Staggered Delay (for auto-filter after RSS fetch)
  staggerDelayMaxMinutes: number;

  // Timezone
  defaultTimezone: string;

  // Telegram
  httpProxy?: string;

  // Journal Crawler
  journalCrawlEnabled: boolean;
  journalCrawlSchedule: string;
  journalInterval: number;
  journalIntervalRandom: number;
  spiderTimeout: number;

  // Keyword Crawler
  keywordCrawlEnabled: boolean;
  keywordCrawlSchedule: string;
  keywordInterval: number;
  keywordIntervalRandom: number;

  // Web Scraper Source
  webFetchEnabled: boolean;
  webFetchSchedule: string;

  // Gmail Email Source
  gmailFetchEnabled: boolean;
  gmailFetchSchedule: string;
  gmailMaxEmails: number;

  // Rejected Article Cleanup
  rejectedCleanupEnabled: boolean;
  rejectedCleanupSchedule: string;

  // Chroma
  chromaHost: string;
  chromaPort: number;

  // TypeSafe (JEV)
  typesafeApiKey?: string;
  jevRequestTimeoutMs: number;
  jevMaxRetries: number;

  // 语义检索 JEV 精排
  searchJevEnabled: boolean;
  searchJevBatch: number;
  searchJevMaxCandidates: number;
  searchJevWeight: number;

  // 我的每日评分
  myDailyEnabled: boolean;
  myDailySchedule: string;
  myDailyConcurrency: number;

  // DeepSearch
  deepSearchApiUrl: string;

  // Topic Cluster（主题聚类与多维分析）
  clusterEnabled: boolean;
  clusterSchedule: string;
  clusterAnalysisSchedule: string;
  clusterUserId: number;
  clusterScope: 'journal_only' | 'all_summary';
  clusterSimThreshold: number;
  clusterInitThreshold: number;
  clusterReclaimThreshold: number;
  clusterAngleThreshold: number;
  clusterChainThreshold: number;
  clusterStrongThreshold: number;
  clusterMinPoolSize: number;
  clusterMinClusterSize: number;
  clusterMaxTopicsPerArticle: number;
  /** 周期归属再平衡：迟滞带宽度（0 表示关闭迟滞） */
  clusterRebalanceMargin: number;
  /** 每日切面抽取的总量上限（分批拉满，避免积压） */
  clusterFacetMaxPerRun: number;
  /** 切面积压告警阈值：待抽篇数超过该值时页面提示并写告警日志 */
  clusterFacetBacklogAlert: number;
  clusterMinTrendSamples: number;
  clusterDormantDays: number;
  clusterLlmConcurrency: number;
  clusterEmbeddingDim: number;
  clusterFacetContractVersion: string;
  /** 分析模型上下文窗口（token）；用于计算输入预算，默认按 128k 模型 */
  clusterAnalysisContextTokens: number;
  /** 分析阶段 B 的输出上限（token） */
  clusterAnalysisOutputTokens: number;
  /** 可选：直接覆盖输入字符预算（调优/小模型兜底） */
  clusterAnalysisInputChars: number | null;
  /** LIS-WIKI 前台基地址（如 https://wiki.example.com），用于概念索引外链；空则只展示文本 */
  wikiBaseUrl: string;
  /** 主题综述导读-概念索引灰度开关（默认关闭） */
  clusterWikiUiEnabled: boolean;
  /** 概念投影陈旧判定天数（默认 7 天） */
  clusterWikiStaleDays: number;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host === '::1' || host === '[::1]' || host.startsWith('127.');
}

function detectLanIPv4(): string | null {
  const candidates: string[] = [];
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const addr of addresses ?? []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      if (addr.address.startsWith('169.254.')) continue;
      candidates.push(addr.address);
    }
  }
  const privateIp = candidates.find((ip) =>
    /^10\./.test(ip) || /^192\.168\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
  );
  return privateIp || candidates[0] || null;
}

function resolvePublicBaseUrl(port: number): string {
  const explicit = (process.env.PUBLIC_BASE_URL || process.env.SHARE_BASE_URL || '').trim().replace(/\/+$/, '');
  if (explicit) return explicit;

  const configured = (process.env.BASE_URL || '').trim().replace(/\/+$/, '');
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (!isLoopbackHost(parsed.hostname)) return configured;
    } catch {
      return configured;
    }
  }

  const lanIp = detectLanIPv4();
  if (lanIp) return `http://${lanIp}:${port}`;
  return configured || `http://localhost:${port}`;
}

function getConfig(): Config {
  // LLM Encryption Key with security warning
  const llmEncryptionKey = process.env.LLM_ENCRYPTION_KEY || '0000000000000000000000000000000000000000000000000000000000000000';
  const DEFAULT_ENCRYPTION_KEY = '0000000000000000000000000000000000000000000000000000000000000000';

  if (llmEncryptionKey === DEFAULT_ENCRYPTION_KEY) {
    console.warn('⚠️  警告: 使用默认的 LLM 加密密钥。生产环境请设置 LLM_ENCRYPTION_KEY 环境变量。');
  }

  // JWT Secret with security warning
  const jwtSecret = process.env.JWT_SECRET || 'change-this-secret-in-production';
  if (jwtSecret === 'change-this-secret-in-production') {
    console.warn('⚠️  警告: 使用默认的 JWT 密钥。生产环境请设置 JWT_SECRET 环境变量。');
  }

  return {
    // Server
    host: process.env.HOST || '0.0.0.0',
    port: intEnv(process.env.PORT, 3000, 1),
    baseUrl: process.env.BASE_URL || 'http://localhost:3000',
    publicBaseUrl: resolvePublicBaseUrl(intEnv(process.env.PORT, 3000, 1)),

    // Database
    databasePath: process.env.DATABASE_PATH || path.join(process.cwd(), 'data', 'rss-tracker.db'),

    // JWT
    jwtSecret,
    jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',

    // LLM
    llmProvider: (process.env.LLM_PROVIDER as 'openai' | 'gemini') || 'openai',
    openaiApiKey: process.env.OPENAI_API_KEY,
    openaiBaseUrl: process.env.OPENAI_BASE_URL,
    openaiDefaultModel: process.env.OPENAI_DEFAULT_MODEL || 'gpt-4o-mini',
    geminiApiKey: process.env.GEMINI_API_KEY,
    geminiModel: process.env.GEMINI_MODEL || 'gemini-1.5-flash',
    llmEncryptionKey,

    // RSS
    rssFetchSchedule: process.env.RSS_FETCH_SCHEDULE || '0 2 * * *',
    rssFetchEnabled: process.env.RSS_FETCH_ENABLED !== 'false',
    rssMaxConcurrent: intEnv(process.env.RSS_MAX_CONCURRENT, 5, 1),
    rssFetchTimeout: intEnv(process.env.RSS_FETCH_TIMEOUT, 30000, 1),
    rssFirstRunMaxArticles: intEnv(process.env.RSS_FIRST_RUN_MAX_ARTICLES, 50, 0),

    // Related Articles Refresh
    relatedRefreshEnabled: process.env.RELATED_REFRESH_ENABLED !== 'false',
    relatedRefreshSchedule: process.env.RELATED_REFRESH_SCHEDULE || '0 2 * * *',
    relatedRefreshBatchSize: intEnv(process.env.RELATED_REFRESH_BATCH_SIZE, 100, 1),
    relatedRefreshStaleDays: intEnv(process.env.RELATED_REFRESH_STALE_DAYS, 7, 0),

    // Logging
    logLevel: process.env.LOG_LEVEL || 'info',
    logFile: process.env.LOG_FILE,
    llmLogFile: process.env.LLM_LOG_FILE,
    llmLogFullPrompt: process.env.LLM_LOG_FULL_PROMPT === 'true',
    llmLogFullSampleRate: intEnv(process.env.LLM_LOG_FULL_SAMPLE_RATE, 20, 0),

    // LLM Rate Limiting
    llmRateLimitEnabled: process.env.LLM_RATE_LIMIT_ENABLED !== 'false',
    llmRateLimitRequestsPerMinute: intEnv(process.env.LLM_RATE_LIMIT_REQUESTS_PER_MINUTE, 60, 1),
    llmRateLimitBurstCapacity: intEnv(process.env.LLM_RATE_LIMIT_BURST_CAPACITY, 10, 1),
    llmRateLimitQueueTimeout: intEnv(process.env.LLM_RATE_LIMIT_QUEUE_TIMEOUT, 30000, 0),

    // Staggered Delay (for auto-filter after RSS fetch)
    staggerDelayMaxMinutes: intEnv(process.env.STAGGER_DELAY_MAX_MINUTES, 30, 0),

    // Timezone
    defaultTimezone: process.env.DEFAULT_TIMEZONE || 'Asia/Shanghai',

    // Telegram
    httpProxy: process.env.HTTP_PROXY,

    // Journal Crawler
    journalCrawlEnabled: process.env.JOURNAL_CRAWL_ENABLED !== 'false',
    journalCrawlSchedule: process.env.JOURNAL_CRAWL_SCHEDULE || '15 2 * * 6',
    journalInterval: intEnv(process.env.JOURNAL_INTERVAL, 480000, 1),
    journalIntervalRandom: intEnv(process.env.JOURNAL_INTERVAL_RANDOM, 0, 0),
    spiderTimeout: intEnv(process.env.SPIDER_TIMEOUT, 430000, 1),

    // Keyword Crawler
    keywordCrawlEnabled: process.env.KEYWORD_CRAWL_ENABLED !== 'false',
    keywordCrawlSchedule: process.env.KEYWORD_CRAWL_SCHEDULE || '15 3 * * 6',
    keywordInterval: intEnv(process.env.KEYWORD_INTERVAL, 300000, 1),
    keywordIntervalRandom: intEnv(process.env.KEYWORD_INTERVAL_RANDOM, 30000, 0),

    // Daily Summary
    dailySummaryEnabled: process.env.DAILY_SUMMARY_ENABLED !== 'false',
    dailySummarySchedule: process.env.DAILY_SUMMARY_SCHEDULE || '0 7 * * *',
    dailySummaryTypes: (process.env.DAILY_SUMMARY_TYPES || 'journal,blog_news,journal_all').split(','),
    dailySummaryUserId: intEnv(process.env.DAILY_SUMMARY_USER_ID, 1, 1),
    dailyAudioAttachmentEnabled: process.env.DAILY_SUMMARY_AUDIO_ATTACHMENT_ENABLED === 'true',

    // Local TTS (每日总结语音版，默认关闭，显式开启后才生成)
    ttsEnabled: process.env.DAILY_SUMMARY_TTS_ENABLED === 'true',
    ttsTypes: (() => {
      const types = (process.env.DAILY_SUMMARY_TTS_TYPES ?? '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
      return types.length > 0 ? types : ['journal', 'blog_news', 'journal_all', 'insights'];
    })(),
    ttsProvider: (process.env.TTS_PROVIDER || 'neutts').trim().toLowerCase() === 'pokka' ? 'pokka' : 'neutts',
    ttsModel: process.env.TTS_MODEL || '',
    ttsVoice: process.env.TTS_VOICE || '',
    ttsLanguage: process.env.TTS_LANGUAGE || 'zh',
    ttsModelDir: process.env.TTS_MODEL_DIR || path.join(dataDir, 'tts-models'),
    ttsNeuttsDir: process.env.TTS_NEUTTS_DIR || undefined,
    ttsPokkaDir: process.env.TTS_POKKA_DIR || undefined,
    ttsVenvDir: process.env.TTS_VENV_DIR || path.join(dataDir, 'tts-venv'),
    ttsPython: process.env.TTS_PYTHON || '',
    ttsPythonPath: process.env.TTS_PYTHON_PATH || '',
    ttsBackend: process.env.TTS_BACKEND || 'cpu',
    ttsThreads: intEnv(process.env.TTS_THREADS, 0, 0),
    ttsSeed: intEnv(process.env.TTS_SEED, 42, 0),
    ttsTemperature: floatEnv(process.env.TTS_TEMPERATURE, 0.25, 0),
    ttsTimeoutMs: intEnv(process.env.TTS_TIMEOUT_MS, 600000, 10000),

    // Insights
    insightsEnabled: process.env.INSIGHTS_ENABLED !== 'false',
    insightsSchedule: process.env.INSIGHTS_SCHEDULE || '15 7 * * *',
    insightsIntervalDays: intEnv(process.env.INSIGHTS_INTERVAL_DAYS, 10, 1),
    insightsDays: intEnv(process.env.INSIGHTS_DAYS, 10, 1),
    insightsUserId: intEnv(process.env.INSIGHTS_USER_ID, 1, 1),

    // Search AI Summary
    searchAiSummaryGuestEnabled: process.env.SEARCH_AI_SUMMARY_GUEST_ENABLED === 'true',

    // Web Scraper Source
    webFetchEnabled: process.env.WEB_FETCH_ENABLED !== 'false',
    webFetchSchedule: process.env.WEB_FETCH_SCHEDULE || '0 3 * * *',

    // Gmail Email Source
    gmailFetchEnabled: process.env.GMAIL_FETCH_ENABLED !== 'false',
    gmailFetchSchedule: process.env.GMAIL_FETCH_SCHEDULE || '0 4 * * *',
    gmailMaxEmails: intEnv(process.env.GMAIL_MAX_EMAILS, 20, 1),


    // Rejected Article Cleanup
    rejectedCleanupEnabled: process.env.REJECTED_CLEANUP_ENABLED !== 'false',
    rejectedCleanupSchedule: process.env.REJECTED_CLEANUP_SCHEDULE || '0 8 * * *',

    // Chroma
    chromaHost: process.env.CHROMA_HOST || '127.0.0.1',
    chromaPort: intEnv(process.env.CHROMA_PORT, 8000, 1),

    // TypeSafe (JEV)
    typesafeApiKey: process.env.TYPESAFE_API_KEY,
    jevRequestTimeoutMs: intEnv(process.env.JEV_REQUEST_TIMEOUT_MS, 30000, 1),
    jevMaxRetries: intEnv(process.env.JEV_MAX_RETRIES, 2, 0),

    // 语义检索 JEV 精排
    searchJevEnabled: process.env.SEARCH_JEV_ENABLED !== 'false',
    searchJevBatch: intEnv(process.env.SEARCH_JEV_BATCH, 20, 1),
    searchJevMaxCandidates: intEnv(process.env.SEARCH_JEV_MAX_CANDIDATES, 50, 1),
    searchJevWeight: floatEnv(process.env.SEARCH_JEV_WEIGHT, 1, 0),

    // 我的每日评分
    myDailyEnabled: process.env.MY_DAILY_ENABLED !== 'false',
    myDailySchedule: process.env.MY_DAILY_SCHEDULE || '30 7 * * *',
    myDailyConcurrency: intEnv(process.env.MY_DAILY_CONCURRENCY, 5, 1),

    // DeepSearch
    deepSearchApiUrl: process.env.DEEPSEARCH_API_URL || 'http://localhost:8082',

    // Topic Cluster（按重构方案 v3.0 校准固化）
    clusterEnabled: process.env.CLUSTER_ENABLED !== 'false',
    clusterSchedule: process.env.CLUSTER_SCHEDULE || '30 8 * * *',
    clusterAnalysisSchedule: process.env.CLUSTER_ANALYSIS_SCHEDULE || '30 9 * * 1',
    clusterUserId: intEnv(process.env.CLUSTER_USER_ID, 1, 1),
    clusterScope: process.env.CLUSTER_SCOPE === 'journal_only' ? 'journal_only' : 'all_summary',
    // 增量路由阈值
    clusterSimThreshold: floatEnv(process.env.CLUSTER_SIM_THRESHOLD, 0.70, 0),
    // 一级宏观聚类/冷启动/孵化阈值（推荐 0.68，单主题控制在 15~40 篇）
    clusterInitThreshold: floatEnv(process.env.CLUSTER_INIT_THRESHOLD, 0.68, 0),
    // 定向回捞阈值
    clusterReclaimThreshold: floatEnv(process.env.CLUSTER_RECLAIM_THRESHOLD, 0.72, 0),
    // 二级子主题聚类阈值（推荐 0.70）
    clusterAngleThreshold: floatEnv(process.env.CLUSTER_ANGLE_THRESHOLD, 0.70, 0),
    clusterChainThreshold: floatEnv(process.env.CLUSTER_CHAIN_THRESHOLD, 0.70, 0),
    clusterStrongThreshold: floatEnv(process.env.CLUSTER_STRONG_THRESHOLD, 0.75, 0),
    clusterMinPoolSize: intEnv(process.env.CLUSTER_MIN_POOL_SIZE, 6, 1),
    clusterMinClusterSize: intEnv(process.env.CLUSTER_MIN_CLUSTER_SIZE, 3, 2),
    clusterMaxTopicsPerArticle: intEnv(process.env.CLUSTER_MAX_TOPICS_PER_ARTICLE, 2, 1),
    // 再平衡迟滞带：0.03 意味着“挑战者要领先当前主归属 3 个百分点才迁主归属”，
    // 既有链接在 θ_route - 0.03 以上保留，避免阈值附近来回抖动。
    clusterRebalanceMargin: floatEnv(process.env.CLUSTER_REBALANCE_MARGIN, 0.03, 0),
    // 每日切面上限：按批拉满，单日新增超过此前默认 50 篇也不会积压。
    clusterFacetMaxPerRun: intEnv(process.env.CLUSTER_FACET_MAX_PER_RUN, 2000, 1),
    // 积压告警阈值：单日新增远超处理能力时，页面与日志都要能看见。
    clusterFacetBacklogAlert: intEnv(process.env.CLUSTER_FACET_BACKLOG_ALERT, 50, 1),
    clusterMinTrendSamples: intEnv(process.env.CLUSTER_MIN_TREND_SAMPLES, 6, 2),
    clusterDormantDays: intEnv(process.env.CLUSTER_DORMANT_DAYS, 60, 1),
    clusterLlmConcurrency: intEnv(process.env.CLUSTER_LLM_CONCURRENCY, 2, 1),
    clusterEmbeddingDim: intEnv(process.env.CLUSTER_EMBEDDING_DIM, 1024, 1),
    // v2：方法/研究对象改为封闭词表（见 topic-cluster/domain/vocab.ts），
    // 契约变更后 v1 切面自动回到「待抽取」，无需手工清库（设计文档 §7.9）
    clusterFacetContractVersion: process.env.CLUSTER_FACET_CONTRACT_VERSION || 'v2',
    // v2 分析预算：上下文窗口不是目标，但也不能浪费可用窗口。
    // 128k 上下文、16k 输出是当前主流配置；小模型请显式覆盖这两个值。
    clusterAnalysisContextTokens: intEnv(
      process.env.CLUSTER_ANALYSIS_CONTEXT_TOKENS,
      128_000,
      8_000
    ),
    clusterAnalysisOutputTokens: intEnv(
      process.env.CLUSTER_ANALYSIS_OUTPUT_TOKENS,
      16_384,
      1_024
    ),
    clusterAnalysisInputChars: process.env.CLUSTER_ANALYSIS_INPUT_CHARS
      ? intEnv(process.env.CLUSTER_ANALYSIS_INPUT_CHARS, 24_000, 4_000)
      : null,
    wikiBaseUrl: process.env.WIKI_BASE_URL || '',
    clusterWikiUiEnabled: process.env.CLUSTER_WIKI_UI_ENABLED === 'true',
    clusterWikiStaleDays: intEnv(process.env.CLUSTER_WIKI_STALE_DAYS, 7, 1),
  };
}

export const config = getConfig();
