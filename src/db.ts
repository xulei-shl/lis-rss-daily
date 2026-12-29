/**
 * Database module - Kysely + SQLite
 *
 * Database operations with Kysely ORM and SQLite.
 */

import Database from 'better-sqlite3';
import { Kysely, SqliteDialect, Generated } from 'kysely';

/**
 * Unwrap Generated<T> to T for selection results
 * Kysely returns unwrapped types from queries, but Generated<T> is needed for inserts
 */
type UnwrapGenerated<T> = T extends Generated<infer U> ? U : T;

/**
 * Convert a table type to its selection type (unwraps Generated fields)
 */
export type SelectionType<T> = {
  [K in keyof T]: UnwrapGenerated<T[K]>;
};
import { logger } from './logger.js';
import { config } from './config.js';
import { type SourceType } from './constants/source-types.js';
import fs from 'fs';
import path from 'path';

// Database table types
export interface DatabaseTable {
  users: UsersTable;
  rss_sources: RssSourcesTable;
  articles: ArticlesTable;
  topic_domains: TopicDomainsTable;
  topic_keywords: TopicKeywordsTable;
  article_filter_logs: ArticleFilterLogsTable;
  article_process_logs: ArticleProcessLogsTable;
  article_related: ArticleRelatedTable;
  article_translations: ArticleTranslationsTable;
  llm_configs: LlmConfigsTable;
  settings: SettingsTable;
  system_prompts: SystemPromptsTable;
  daily_summaries: DailySummariesTable;
  journals: JournalsTable;
  journal_crawl_logs: JournalCrawlLogsTable;
  rss_fetch_logs: RssFetchLogsTable;
  keyword_subscriptions: KeywordSubscriptionsTable;
  keyword_crawl_logs: KeywordCrawlLogsTable;
  telegram_chats: TelegramChatsTable;
  deepsearch_tasks: DeepSearchTasksTable;
  email_sources: EmailSourcesTable;
  email_fetch_logs: EmailFetchLogsTable;
  web_sources: WebSourcesTable;
  web_fetch_logs: WebFetchLogsTable;
  rejected_articles: RejectedArticlesTable;
  rejected_cleanup_stats: RejectedCleanupStatsTable;
  rejected_cleanup_logs: RejectedCleanupLogsTable;
  user_daily_scores: UserDailyScoresTable;
  cluster_topic_sets: ClusterTopicSetsTable;
  cluster_topics: ClusterTopicsTable;
  article_cluster_facets: ArticleClusterFacetsTable;
  article_topic_links: ArticleTopicLinksTable;
  cluster_topic_remap: ClusterTopicRemapTable;
  cluster_topic_merge_remap: ClusterTopicMergeRemapTable;
  topic_threads: TopicThreadsTable;
  thread_articles: ThreadArticlesTable;
  topic_metrics_period: TopicMetricsPeriodTable;
  cluster_topic_analysis: ClusterTopicAnalysisTable;
  cluster_run_logs: ClusterRunLogsTable;
  cluster_topic_partitions: ClusterTopicPartitionsTable;
  cluster_topic_subtopics: ClusterTopicSubtopicsTable;
  cluster_topic_reviews: ClusterTopicReviewsTable;
  cluster_topic_gaps: ClusterTopicGapsTable;
  cluster_insight_reports: ClusterInsightReportsTable;
  cluster_topic_documents: ClusterTopicDocumentsTable;
  cluster_wiki_concepts: ClusterWikiConceptsTable;
  cluster_wiki_mentions: ClusterWikiMentionsTable;
  cluster_wiki_relations: ClusterWikiRelationsTable;
  cluster_wiki_relation_evidences: ClusterWikiRelationEvidencesTable;
  cluster_wiki_sync_meta: ClusterWikiSyncMetaTable;
  cluster_ui_events: ClusterUiEventsTable;
}

export interface UsersTable {
  id: Generated<number>;
  username: string;
  password_hash: string;
  role: 'admin' | 'user' | 'guest';
  created_at: Generated<string>;
  updated_at: string;
}

export interface RssSourcesTable {
  id: number;
  user_id: number;
  name: string;
  url: string;
  source_type: SourceType;
  domain_id: number;
  last_fetched_at: string | null;
  fetch_interval: number;
  auto_cleanup_rejected: number;
  status: 'active' | 'inactive';
  created_at: string;
  updated_at: string;
}

export interface ArticlesTable {
  id: Generated<number>;
  rss_source_id: number | null;
  journal_id: number | null;
  keyword_id: number | null;
  email_source_id: number | null;
  web_source_id: number | null;
  title: string;
  title_normalized: string | null;
  url: string;
  summary: string | null;
  content: string | null;
  markdown_content: string | null;
  filter_status: 'pending' | 'passed' | 'rejected';
  filter_score: number | null;
  filtered_at: string | null;
  process_status: 'pending' | 'processing' | 'completed' | 'failed';
  process_stages: string | null;
  processed_at: string | null;
  published_at: string | null;
  published_year: number | null;
  published_issue: number | null;
  published_volume: number | null;
  error_message: string | null;
  is_read: number;
  source_origin: 'rss' | 'journal' | 'keyword' | 'email' | 'web';
  rating: number | null;
  ai_summary: string | null;
  created_at: Generated<string>;
  updated_at: string;
}

export interface TopicDomainsTable {
  id: number;
  user_id: number;
  name: string;
  description: string | null;
  is_active: number;
  priority: number;
  created_at: string;
  updated_at: string;
}

export interface TopicKeywordsTable {
  id: number;
  domain_id: number;
  keyword: string;
  description: string | null;
  weight: number;
  is_active: number;
  created_at: string;
  updated_at: string;
}

export interface ArticleFilterLogsTable {
  id: Generated<number>;
  article_id: number;
  domain_id: number | null;
  is_passed: number;
  relevance_score: number | null;
  matched_keywords: string | null;
  filter_reason: string | null;
  llm_response: string | null;
  created_at: Generated<string>;
}

export interface ArticleProcessLogsTable {
  id: Generated<number>;
  user_id: number;
  article_id: number;
  stage: 'markdown' | 'translate' | 'vector' | 'related' | 'pipeline_complete';
  status: 'processing' | 'completed' | 'failed' | 'skipped';
  duration_ms: number | null;
  error_message: string | null;
  details: string | null;
  created_at: Generated<string>;
}

export interface ArticleRelatedTable {
  article_id: number;
  related_article_id: number;
  score: number;
  created_at: string;
  updated_at: string;
}

export interface ArticleTranslationsTable {
  article_id: number;
  title_zh: string | null;
  summary_zh: string | null;
  source_lang: string | null;
  created_at: string;
  updated_at: string;
}

export interface LlmConfigsTable {
  id: number;
  user_id: number;
  provider: string;
  base_url: string;
  api_key_encrypted: string;
  model: string;
  config_type: string;
  task_type: string | null;
  enabled: number;
  is_default: number;
  priority: number;
  timeout: number;
  max_retries: number;
  max_concurrent: number;
  created_at: string;
  updated_at: string;
}

export interface SettingsTable {
  id: number;
  user_id: number;
  key: string;
  value: string;
  updated_at: string;
}

export interface SystemPromptsTable {
  id: number;
  user_id: number;
  type: string;
  name: string;
  template: string;
  variables: string | null;
  is_active: number;
  /** 最近一次由默认模板写入/升级时的模板哈希；用户自定义后置空（sql/061） */
  default_hash: string | null;
  created_at: string;
  updated_at: string;
}

export interface DailySummariesTable {
  id: Generated<number>;
  user_id: number;
  summary_date: string;
  summary_type: 'journal' | 'blog_news' | 'all' | 'search' | 'journal_all' | 'insights';
  article_count: number;
  summary_content: string;
  articles_data: string;
  broadcast_text: string | null;
  source_hash: string | null;
  audio_path: string | null;
  audio_seconds: number | null;
  audio_generated_at: string | null;
  created_at: Generated<string>;
}

export interface JournalsTable {
  id: Generated<number>;
  user_id: number;
  name: string;
  source_type: 'cnki' | 'rdfybk' | 'lis' | 'wanfang';
  source_url: string | null;
  journal_code: string | null;
  publication_cycle: string;
  issues_per_year: number;
  volume_offset: number;
  last_year: number | null;
  last_issue: number | null;
  last_volume: number | null;
  domain_id: number;
  auto_cleanup_rejected: number;
  status: 'active' | 'inactive';
  created_at: Generated<string>;
  updated_at: string;
}

export interface JournalCrawlLogsTable {
  id: Generated<number>;
  journal_id: number;
  crawl_year: number;
  crawl_issue: number;
  crawl_volume: number | null;
  articles_count: number;
  new_articles_count: number;
  status: 'success' | 'failed' | 'partial';
  error_message: string | null;
  duration_ms: number | null;
  created_at: Generated<string>;
}

export interface RssFetchLogsTable {
  id: Generated<number>;
  user_id: number;
  rss_source_id: number;
  status: 'success' | 'failed' | 'partial';
  articles_count: number;
  new_articles_count: number;
  duration_ms: number | null;
  is_scheduled: number;
  error_message: string | null;
  created_at: Generated<string>;
}

export interface KeywordSubscriptionsTable {
  id: Generated<number>;
  user_id: number;
  keyword: string;
  year_start: number | null;
  year_end: number | null;
  domain_id: number;
  auto_cleanup_rejected: number;
  is_active: number;
  spider_type: 'google_scholar' | 'cnki';
  num_results: number;
  last_crawl_time: string | null;
  crawl_count: number;
  total_articles: number;
  created_at: Generated<string>;
  updated_at: string;
}

export interface KeywordCrawlLogsTable {
  id: Generated<number>;
  keyword_id: number;
  keyword: string;
  spider_type: string;
  year_start: number | null;
  year_end: number | null;
  articles_count: number;
  new_articles_count: number;
  status: 'success' | 'failed' | 'partial';
  error_message: string | null;
  duration_ms: number | null;
  created_at: Generated<string>;
}

export interface TelegramChatsTable {
  id: Generated<number>;
  user_id: number;
  chat_id: string;
  chat_name: string | null;
  role: 'admin' | 'viewer';
  daily_summary_journal: number;
  daily_summary_blog_news: number;
  journal_all: number;  // 接收全部期刊总结（包含未通过）
  new_articles: number;
  insights: number;
  pdf_summary: number;
  health_alert: number;
  is_active: number;
  created_at: Generated<string>;
  updated_at: string;
}

export interface EmailSourcesTable {
  id: Generated<number>;
  user_id: number;
  name: string;
  email_address: string;
  imap_password_encrypted: string;
  target_senders: string;
  domain_id: number;
  auto_cleanup_rejected: number;
  status: 'active' | 'inactive';
  last_fetched_at: string | null;
  last_error: string | null;
  created_at: Generated<string>;
  updated_at: string;
}

export interface RejectedArticlesTable {
  id: number;
  rss_source_id: number | null;
  journal_id: number | null;
  keyword_id: number | null;
  email_source_id: number | null;
  title: string;
  title_normalized: string | null;
  url: string;
  summary: string | null;
  content: string | null;
  markdown_content: string | null;
  filter_status: string | null;
  filter_score: number | null;
  filtered_at: string | null;
  process_status: string | null;
  process_stages: string | null;
  processed_at: string | null;
  published_at: string | null;
  published_year: number | null;
  published_issue: number | null;
  published_volume: number | null;
  error_message: string | null;
  is_read: number | null;
  source_origin: string | null;
  rating: number | null;
  ai_summary: string | null;
  created_at: string | null;
  updated_at: string | null;
  filter_logs_data: string | null;
  translation_data: string | null;
  process_logs_data: string | null;
  related_data: string | null;
  source_name: string | null;
  moved_at: string | null;
}

export interface RejectedCleanupStatsTable {
  user_id: number;
  article_date: string;
  rejected_count: number;
  completed_rejected_count: number;
}

export interface RejectedCleanupLogsTable {
  id: Generated<number>;
  user_id: number;
  total_sources: number;
  total_articles_moved: number;
  success_count: number;
  failed_count: number;
  duration_ms: number;
  is_scheduled: number;
  details_json: string | null;
  error_message: string | null;
  created_at: Generated<string>;
}

export interface UserDailyScoresTable {
  id: Generated<number>;
  user_id: number;
  article_id: number;
  score_date: string;
  relevance_score: number;
  matched_domain: string | null;
  jev_response: string | null;
  created_at: Generated<string>;
}

export interface EmailFetchLogsTable {
  id: Generated<number>;
  email_source_id: number;
  status: 'success' | 'failed';
  emails_found: number;
  emails_new: number;
  error_message: string | null;
  duration_ms: number | null;
  created_at: Generated<string>;
}

export interface WebSourcesTable {
  id: Generated<number>;
  user_id: number;
  name: string;
  url: string;
  source_type: 'journal' | 'blog' | 'news';
  scraper_type: string;
  domain_id: number;
  last_fetched_at: string | null;
  fetch_interval: number;
  auto_cleanup_rejected: number;
  status: 'active' | 'inactive';
  created_at: Generated<string>;
  updated_at: string;
}

export interface WebFetchLogsTable {
  id: Generated<number>;
  web_source_id: number;
  status: 'success' | 'failed' | 'partial';
  articles_count: number;
  new_articles_count: number;
  duration_ms: number | null;
  is_scheduled: number;
  error_message: string | null;
  created_at: Generated<string>;
}

export interface DeepSearchTasksTable {
  id: Generated<number>;
  user_id: number;
  task_name: string;
  input_md: string;
  rounds: number;
  semantic_limit: number;
  score_threshold: number;
  max_final_articles: number;
  skip_pdf_summary: number;
  external_task_id: string | null;
  status: 'pending' | 'running' | 'completed' | 'failed';
  result_report_path: string | null;
  result_articles_dir: string | null;
  article_count: number;
  pdf_summary_success: number;
  pdf_summary_failed: number;
  pdf_summary_skipped: number;
  search_stats_json: string | null;
  execution_logs_json: string | null;
  error_message: string | null;
  created_at: Generated<string>;
  updated_at: string;
  completed_at: string | null;
}

/* ── 主题聚类与多维分析模块（sql/045）── */

/** 主题集合版本（同时充当重建触发器快照） */
export interface ClusterTopicSetsTable {
  version: number;
  status: 'active' | 'archived';
  trigger_reason: string | null;
  embedding_model: string | null;
  embedding_dim: number | null;
  facet_contract_version: string | null;
  init_threshold: number | null;
  note: string | null;
  created_at: Generated<string>;
  archived_at: string | null;
}

/** 主题（一个版本内的一个语义聚类中心） */
export interface ClusterTopicsTable {
  id: Generated<number>;
  user_id: number;
  set_version: number;
  slug: string;
  name: string;
  keywords: string | null;
  status: 'NEW' | 'ACTIVE' | 'DORMANT' | 'ARCHIVED';
  centroid: Buffer | null;
  centroid_dim: number | null;
  linked_count: Generated<number>;
  primary_count: Generated<number>;
  period_added_count: Generated<number>;
  first_event_date: string | null;
  last_event_date: string | null;
  is_dirty: Generated<number>;
  last_analyzed_at: string | null;
  /** 深度综述待重算（与 is_dirty 分开，避免两个阶段互相覆盖） */
  review_dirty: Generated<number>;
  review_analyzed_at: string | null;
  created_at: Generated<string>;
  updated_at: Generated<string>;
}

/** 单篇切面 + 切面向量（不存放归属关系） */
export interface ArticleClusterFacetsTable {
  article_id: number;
  user_id: number;
  facet_json: string;
  facet_text: string;
  facet_contract_version: Generated<string>;
  embedding: Buffer;
  embedding_model: string | null;
  embedding_dim: number;
  event_date: string | null;
  date_precision: 'day' | 'year' | 'ingest' | null;
  created_at: Generated<string>;
  updated_at: Generated<string>;
}

/** 主题聚类执行日志（每轮流水线一行） */
export interface ClusterRunLogsTable {
  id: Generated<number>;
  user_id: number;
  set_version: number | null;
  trigger: 'cron' | 'manual' | 'cold_start' | 'rebuild';
  status: Generated<'running' | 'completed' | 'failed'>;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
  facet_succeeded: Generated<number>;
  facet_failed: Generated<number>;
  routed_articles: Generated<number>;
  new_topics: Generated<number>;
  reclaimed_links: Generated<number>;
  analyzed_topics: Generated<number>;
  reviewed_topics: Generated<number>;
  new_reviews: Generated<number>;
  insight_reports: Generated<number>;
  /** 本轮归属再平衡中链接集合/主归属发生变化的文章数 */
  rebalanced_articles: Generated<number>;
  /** 本轮再平衡中主归属迁移的文章数 */
  primary_switches: Generated<number>;
  /** 本轮结束时仍待抽取切面的文章数 */
  facet_pending: Generated<number>;
  /** JSON：{"<topic_id>": { added, removed, migratedIn }}，只存被再平衡改动的主题 */
  rebalance_deltas: string | null;
  /** 本轮是否执行了归属再平衡 */
  rebalance_executed: Generated<number>;
  /** 本轮是否执行了周分析（两阶段分析/综述/洞察） */
  analysis_executed: Generated<number>;
  /** 周分析覆盖的再平衡轮次数 */
  source_rebalance_runs: Generated<number>;
  /** 周分析覆盖的再平衡调整文章数合计 */
  source_rebalanced_articles: Generated<number>;
  /** 覆盖范围内最近一次再平衡的完成时间 */
  source_last_rebalance_at: string | null;
  /** JSON：{"<topic_id>": 该轮新增链接数}，只存增量 > 0 的主题 */
  topic_deltas: string | null;
  /** JSON：{"<topic_id>": 该轮新增/重写综述数} */
  review_deltas: string | null;
  error_message: string | null;
  created_at: Generated<string>;
}

/** 文章 ↔ 主题（多归属链接） */
export interface ArticleTopicLinksTable {
  article_id: number;
  topic_id: number;
  set_version: number;
  similarity: number;
  is_primary: Generated<number>;
  link_rank: Generated<number>;
  assign_method: 'init' | 'centroid' | 'incubation' | 'reclaim';
  assigned_at: string | null;
}

/** 跨版本重定向（旧 URL 不失效） */
export interface ClusterTopicRemapTable {
  old_topic_id: number;
  new_topic_id: number;
  similarity: number;
  from_version: number;
  to_version: number;
  created_at: Generated<string>;
}

/** 同版本内微主题整合的旧主题重定向（不随旧主题删除而级联） */
export interface ClusterTopicMergeRemapTable {
  old_topic_id: number;
  old_slug: string;
  new_topic_id: number;
  similarity: number;
  set_version: number;
  created_at: Generated<string>;
}

/** 簇内研究脉络（角度 + 时间链） */
export interface TopicThreadsTable {
  id: Generated<number>;
  topic_id: number;
  angle_key: string;
  angle_label: string | null;
  article_count: Generated<number>;
  period_start: string | null;
  period_end: string | null;
  status: Generated<'ACTIVE' | 'DORMANT'>;
  /** linear：高承接时序链；divergent：发散子议题 */
  pattern_type: Generated<'linear' | 'divergent'>;
  trend: 'up' | 'flat' | 'down' | null;
  summary: string | null;
  created_at: Generated<string>;
  updated_at: Generated<string>;
}

/** 脉络内的文章序列 */
export interface ThreadArticlesTable {
  thread_id: number;
  article_id: number;
  seq: number;
  relation: 'origin' | 'continue' | 'shift' | 'refute' | 'satellite' | null;
  similarity_to_prev: number | null;
  shared_method: Generated<number>;
  shared_object: Generated<number>;
  /** backbone / divergent / satellite / frontier */
  academic_role: Generated<'backbone' | 'divergent' | 'satellite' | 'frontier'>;
  /** divergent 角度的代表作标记（3 篇近质心 + 最新 1 篇） */
  is_representative: Generated<number>;
}

/** 周期指标（规则计算） */
export interface TopicMetricsPeriodTable {
  topic_id: number;
  period: string;
  added_linked_count: Generated<number>;
  added_primary_count: Generated<number>;
  cumulative_linked_count: Generated<number>;
  cumulative_primary_count: Generated<number>;
  active_angle_count: number | null;
  avg_similarity: number | null;
  centroid_drift: number | null;
  method_entropy: number | null;
  object_entropy: number | null;
}

/** 主题的权威子主题分区版本（sql/065） */
export interface ClusterTopicPartitionsTable {
  id: Generated<number>;
  user_id: number;
  set_version: number;
  topic_id: number;
  /** 周度重切发布的版本号（每主题递增） */
  version: number;
  /** 日度归入/迁出修订号（同一 version 内递增） */
  revision: number;
  status: 'active' | 'archived';
  algo_version: string;
  params_hash: string;
  /** rule=规则初始分区；ok=LLM 判官成功；fallback=判官失败回退规则 */
  judge_status: 'rule' | 'ok' | 'fallback';
  judge_error: string | null;
  /** 1=成员发生过日度变化，等待下一次周度重切 */
  needs_recluster: Generated<number>;
  created_at: Generated<string>;
  updated_at: Generated<string>;
  archived_at: string | null;
}

/** 权威分区内的子主题（含残差子主题，sql/065） */
export interface ClusterTopicSubtopicsTable {
  id: Generated<number>;
  partition_id: number;
  user_id: number;
  set_version: number;
  topic_id: number;
  subtopic_key: string;
  label: string;
  member_ids_json: string;
  centroid: Buffer | null;
  centroid_dim: number | null;
  size: Generated<number>;
  is_residual: Generated<number>;
  order_index: number;
  /** 该子主题的综述是否待更新（残差子主题恒为 0） */
  review_dirty: Generated<number>;
  created_at: Generated<string>;
  updated_at: Generated<string>;
}

/** 主题内语义子簇的长篇综述（sql/051） */
export interface ClusterTopicReviewsTable {
  id: Generated<number>;
  user_id: number;
  set_version: number;
  topic_id: number;
  /** 稳定身份：首次生成时的核心锚点哈希，续写不改变 */
  review_key: string;
  /** 对应权威分区（sql/065） */
  partition_id: number | null;
  /** 对应权威子主题 key（无 rv- 前缀，sql/065） */
  subtopic_key: string | null;
  title: string;
  abstract: string;
  review_json: string;
  member_ids_json: string;
  representative_ids_json: string;
  centroid: Buffer | null;
  centroid_dim: number | null;
  input_hash: string;
  linked_count: Generated<number>;
  status: Generated<'ok' | 'partial' | 'failed' | 'superseded'>;
  supersedes_id: number | null;
  version: Generated<number>;
  generated_at: string | null;
  /** 子课题空白最近一次成功生成（含空结果）的输入指纹（sql/059） */
  gaps_input_hash: string | null;
  created_at: Generated<string>;
  updated_at: string;
}



/** 物化的研究空白（sql/051），供跨主题二次聚类与洞察回链 */
export interface ClusterTopicGapsTable {
  id: Generated<number>;
  user_id: number;
  set_version: number;
  topic_id: number;
  gap_key: string;
  subtopic_key: string | null;
  scope: Generated<'topic' | 'subtopic'>;
  gap: string;
  basis: string;
  method: string | null;
  object: string | null;
  /** 证据范围：topic=当前主题内；adjacent=跨主题（sql/060） */
  evidence_scope: string;
  adjacent_topic_id: number | null;
  adjacent_topic_name: string | null;
  evidence_ids_json: string;
  embedding: Buffer | null;
  embedding_dim: number | null;
  source_analysis_hash: string;
  /** 洞察报告评估的空白成熟度（sql/062） */
  maturity_state: Generated<string | null>;
  maturity_reason: Generated<string | null>;
  maturity_updated_at: Generated<string | null>;
  status: Generated<'active' | 'superseded'>;
  created_at: Generated<string>;
  updated_at: string;
}

/** 主题内综述子簇 + 研究空白二次聚类后的洞察报告（sql/051、052） */
export interface ClusterInsightReportsTable {
  id: Generated<number>;
  user_id: number;
  set_version: number;
  /** 报告所属的单个大主题；052 之前的跨主题历史行为 null */
  topic_id: number | null;
  report_key: string;
  title: string;
  report_json: string;
  /** JSON：[{kind:'review'|'gap', id, topicId}]，同属 topic_id 一个主题 */
  member_refs_json: string;
  /** 兼容字段：仅含 topic_id 一个元素 */
  topic_ids_json: string;
  centroid: Buffer | null;
  centroid_dim: number | null;
  input_hash: string;
  status: Generated<'ok' | 'failed' | 'superseded'>;
  supersedes_id: number | null;
  version: Generated<number>;
  generated_at: string | null;
  created_at: Generated<string>;
  updated_at: string;
}

/** 主题洞察版本文件（每轮周分析成功后生成的 HTML 快照，sql/055） */
export interface ClusterTopicDocumentsTable {
  id: Generated<number>;
  user_id: number;
  set_version: number;
  topic_id: number;
  version: number;
  filename: string;
  size_bytes: number;
  content_hash: string;
  created_at: string;
}

/** LIS-WIKI 概念层只读投影（sql/063，由 sync_from_wiki.py 全量原子刷新） */
export interface ClusterWikiConceptsTable {
  concept_id: string;
  slug: string;
  canonical_name: string;
  short_definition: string;
  category: string | null;
  global_mention_count: number;
  updated_at: string | null;
}

export interface ClusterWikiMentionsTable {
  concept_id: string;
  article_id: number;
}

export interface ClusterWikiRelationsTable {
  edge_id: string;
  source_concept_id: string;
  target_concept_id: string;
  relation_type: string;
  updated_at: string | null;
}

export interface ClusterWikiRelationEvidencesTable {
  edge_id: string;
  article_id: number;
  quote: string;
}

export interface ClusterWikiSyncMetaTable {
  id: number;
  source_db_fingerprint: string;
  wiki_sync_job_id: number | null;
  wiki_updated_at: string | null;
  synced_at: string;
  stats_json: string;
  status: 'ok' | 'failed';
  last_attempt_at: string | null;
  last_error: string | null;
}

/** 主题洞察页最小阅读埋点（sql/064，仅匿名聚合维度） */
export interface ClusterUiEventsTable {
  id: Generated<number>;
  topic_id: number;
  event_name: string;
  article_id: number | null;
  concept_id: string | null;
  tier: string | null;
  edge_id: string | null;
  target: string | null;
  source: string | null;
  expanded: number | null;
  created_at: string;
}

/** 多维分析缓存（脏标记增量更新） */
export interface ClusterTopicAnalysisTable {
  topic_id: number;
  analysis_json: string;
  matrix_json: string | null;
  input_hash: string | null;
  linked_count: number;
  contract_version: string | null;
  status: Generated<'ok' | 'partial' | 'insufficient_data' | 'failed'>;
  error_message: string | null;
  analyzed_at: string | null;
}

export type DB = Kysely<DatabaseTable>;

// Selection result types (unwraps Generated<T> to T)
export type UsersSelection = SelectionType<UsersTable>;
export type RssSourcesSelection = SelectionType<RssSourcesTable>;
export type ArticlesSelection = SelectionType<ArticlesTable>;
export type TopicDomainsSelection = SelectionType<TopicDomainsTable>;
export type TopicKeywordsSelection = SelectionType<TopicKeywordsTable>;
export type ArticleFilterLogsSelection = SelectionType<ArticleFilterLogsTable>;
export type ArticleProcessLogsSelection = SelectionType<ArticleProcessLogsTable>;
export type DailySummariesSelection = SelectionType<DailySummariesTable>;
export type JournalsSelection = SelectionType<JournalsTable>;
export type JournalCrawlLogsSelection = SelectionType<JournalCrawlLogsTable>;
export type RssFetchLogsSelection = SelectionType<RssFetchLogsTable>;
export type KeywordSubscriptionsSelection = SelectionType<KeywordSubscriptionsTable>;
export type KeywordCrawlLogsSelection = SelectionType<KeywordCrawlLogsTable>;
export type TelegramChatsSelection = SelectionType<TelegramChatsTable>;
export type DeepSearchTasksSelection = SelectionType<DeepSearchTasksTable>;
export type EmailFetchLogsSelection = SelectionType<EmailFetchLogsTable>;
export type WebSourcesSelection = SelectionType<WebSourcesTable>;
export type WebFetchLogsSelection = SelectionType<WebFetchLogsTable>;
export type RejectedArticlesSelection = SelectionType<RejectedArticlesTable>;
export type UserDailyScoresSelection = SelectionType<UserDailyScoresTable>;
export type ClusterTopicSetsSelection = SelectionType<ClusterTopicSetsTable>;
export type ClusterTopicsSelection = SelectionType<ClusterTopicsTable>;
export type ClusterTopicPartitionsSelection = SelectionType<ClusterTopicPartitionsTable>;
export type ClusterTopicSubtopicsSelection = SelectionType<ClusterTopicSubtopicsTable>;
export type ArticleClusterFacetsSelection = SelectionType<ArticleClusterFacetsTable>;
export type ArticleTopicLinksSelection = SelectionType<ArticleTopicLinksTable>;
export type ClusterTopicRemapSelection = SelectionType<ClusterTopicRemapTable>;
export type TopicThreadsSelection = SelectionType<TopicThreadsTable>;
export type ThreadArticlesSelection = SelectionType<ThreadArticlesTable>;
export type TopicMetricsPeriodSelection = SelectionType<TopicMetricsPeriodTable>;
export type ClusterTopicAnalysisSelection = SelectionType<ClusterTopicAnalysisTable>;
export type ClusterTopicReviewsSelection = SelectionType<ClusterTopicReviewsTable>;
export type ClusterTopicGapsSelection = SelectionType<ClusterTopicGapsTable>;
export type ClusterInsightReportsSelection = SelectionType<ClusterInsightReportsTable>;
export type ClusterTopicDocumentsSelection = SelectionType<ClusterTopicDocumentsTable>;

let _db: DB | null = null;

/**
 * Initialize database connection
 */
export function initDb(): DB {
  if (_db) return _db;

  // Ensure data directory exists
  const dbDir = path.dirname(config.databasePath);
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }

  const sqlite = new Database(config.databasePath);

  // Enable WAL mode for better concurrency
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('synchronous = NORMAL');
  sqlite.pragma('cache_size = -64000'); // 64MB cache
  sqlite.pragma('foreign_keys = ON'); // Enable foreign key constraints

  _db = new Kysely<DatabaseTable>({
    dialect: new SqliteDialect({
      database: sqlite,
    }),
  });

  logger.info({ database: config.databasePath }, 'Database initialized');
  return _db;
}

/**
 * Get database instance
 */
export function getDb(): DB {
  if (!_db) {
    return initDb();
  }
  return _db;
}

/**
 * Close database connection
 */
export async function closeDb(): Promise<void> {
  if (_db) {
    await _db.destroy();
    _db = null;
    logger.info('Database connection closed');
  }
}
