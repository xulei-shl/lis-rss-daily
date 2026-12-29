-- ===========================================
-- RSS 文献追踪系统 - 数据库初始化脚本
-- ===========================================

-- Enable WAL mode for better concurrency
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

-- ===========================================
-- 1. Users Table
-- ===========================================
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT DEFAULT 'user' CHECK(role IN ('admin', 'user', 'guest')),
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);

-- ===========================================
-- 2. RSS Sources Table
-- ===========================================
-- source_type 取值来自 config/types.yaml: source_types
--   - 'journal' (期刊)
--   - 'blog' (博客, 默认)
--   - 'news' (资讯)
-- 新增类型需更新 YAML 配置并创建新的迁移脚本
CREATE TABLE IF NOT EXISTS rss_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  source_type TEXT DEFAULT 'blog' CHECK(source_type IN ('journal', 'blog', 'news')),
  domain_id INTEGER NOT NULL REFERENCES topic_domains(id),
  last_fetched_at DATETIME,
  fetch_interval INTEGER DEFAULT 3600,
  auto_cleanup_rejected INTEGER NOT NULL DEFAULT 0,
  status TEXT DEFAULT 'active' CHECK(status IN ('active', 'inactive')),
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE(user_id, url)
);

CREATE INDEX IF NOT EXISTS idx_rss_sources_user_id ON rss_sources(user_id);
CREATE INDEX IF NOT EXISTS idx_rss_sources_status ON rss_sources(status);
CREATE INDEX IF NOT EXISTS idx_rss_sources_source_type ON rss_sources(source_type);
CREATE INDEX IF NOT EXISTS idx_rss_sources_domain_id ON rss_sources(domain_id);

-- ===========================================
-- 2b. Email Sources Table
-- ===========================================
CREATE TABLE IF NOT EXISTS email_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  email_address TEXT NOT NULL,
  imap_password_encrypted TEXT NOT NULL,
  target_senders TEXT NOT NULL DEFAULT '[]',
  domain_id INTEGER NOT NULL REFERENCES topic_domains(id),
  auto_cleanup_rejected INTEGER NOT NULL DEFAULT 0,
  status TEXT DEFAULT 'active' CHECK(status IN ('active', 'inactive')),
  last_fetched_at DATETIME,
  last_error TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_email_sources_user_id ON email_sources(user_id);
CREATE INDEX IF NOT EXISTS idx_email_sources_status ON email_sources(status);
CREATE INDEX IF NOT EXISTS idx_email_sources_domain_id ON email_sources(domain_id);

-- ===========================================
-- 2c. Web Sources Table (网络爬虫来源)
-- ===========================================
-- 通用网络爬虫来源表，用于管理定期爬取网站的配置
-- scraper_type: 爬虫脚本类型（如 'lsc' 中图学会）
-- source_type: 来源类型（journal/blog/news），用于每日总结分类
CREATE TABLE IF NOT EXISTS web_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  source_type TEXT DEFAULT 'blog' CHECK(source_type IN ('journal', 'blog', 'news')),
  scraper_type TEXT NOT NULL DEFAULT 'lsc',
  domain_id INTEGER NOT NULL REFERENCES topic_domains(id),
  last_fetched_at DATETIME,
  fetch_interval INTEGER DEFAULT 3600,
  auto_cleanup_rejected INTEGER NOT NULL DEFAULT 0,
  status TEXT DEFAULT 'active' CHECK(status IN ('active', 'inactive')),
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE(user_id, url)
);

CREATE INDEX IF NOT EXISTS idx_web_sources_user_id ON web_sources(user_id);
CREATE INDEX IF NOT EXISTS idx_web_sources_status ON web_sources(status);
CREATE INDEX IF NOT EXISTS idx_web_sources_scraper_type ON web_sources(scraper_type);
CREATE INDEX IF NOT EXISTS idx_web_sources_source_type ON web_sources(source_type);
CREATE INDEX IF NOT EXISTS idx_web_sources_domain_id ON web_sources(domain_id);

-- ===========================================
-- 3. Articles Table
-- ===========================================
CREATE TABLE IF NOT EXISTS articles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rss_source_id INTEGER,  -- RSS来源（期刊文章为 null）
  journal_id INTEGER,  -- 期刊ID（RSS文章为 null）
  keyword_id INTEGER,  -- 关键词订阅ID（关键词文章使用）
  email_source_id INTEGER,  -- 邮件订阅源ID（邮件文章使用）
  web_source_id INTEGER,  -- 网络爬虫来源ID
  title TEXT NOT NULL,
  title_normalized TEXT,  -- 规范化标题用于去重
  url TEXT NOT NULL UNIQUE,
  summary TEXT,
  content TEXT,
  markdown_content TEXT,
  filter_status TEXT DEFAULT 'pending' CHECK(filter_status IN ('pending', 'passed', 'rejected')),
  filter_score REAL,
  filtered_at DATETIME,
  process_status TEXT DEFAULT 'pending' CHECK(process_status IN ('pending', 'processing', 'completed', 'failed')),
  process_stages TEXT,
  processed_at DATETIME,
  published_at DATETIME,
  published_year INTEGER,    -- 年份（期刊文章使用）
  published_issue INTEGER,   -- 期号（期刊文章使用）
  published_volume INTEGER,  -- 卷号（期刊文章使用）
  error_message TEXT,
  is_read INTEGER DEFAULT 0,
  source_origin TEXT DEFAULT 'rss' CHECK(source_origin IN ('rss', 'journal', 'keyword', 'email', 'web')),  -- 文章来源
  rating INTEGER,
  ai_summary TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (rss_source_id) REFERENCES rss_sources(id) ON DELETE CASCADE,
  FOREIGN KEY (journal_id) REFERENCES journals(id) ON DELETE SET NULL,
  FOREIGN KEY (keyword_id) REFERENCES keyword_subscriptions(id) ON DELETE SET NULL,
  FOREIGN KEY (email_source_id) REFERENCES email_sources(id) ON DELETE CASCADE,
  FOREIGN KEY (web_source_id) REFERENCES web_sources(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_articles_rss_source_id ON articles(rss_source_id);
CREATE INDEX IF NOT EXISTS idx_articles_filter_status ON articles(filter_status);
CREATE INDEX IF NOT EXISTS idx_articles_process_status ON articles(process_status);
CREATE INDEX IF NOT EXISTS idx_articles_is_read ON articles(is_read);
CREATE INDEX IF NOT EXISTS idx_articles_created_at ON articles(created_at);
CREATE INDEX IF NOT EXISTS idx_articles_published_at ON articles(published_at);
CREATE INDEX IF NOT EXISTS idx_articles_source_origin ON articles(source_origin);
CREATE INDEX IF NOT EXISTS idx_articles_journal_id ON articles(journal_id);
CREATE INDEX IF NOT EXISTS idx_articles_keyword_id ON articles(keyword_id);
CREATE INDEX IF NOT EXISTS idx_articles_email_source_id ON articles(email_source_id);
CREATE INDEX IF NOT EXISTS idx_articles_web_source_id ON articles(web_source_id);
CREATE INDEX IF NOT EXISTS idx_articles_published_year ON articles(published_year);
CREATE INDEX IF NOT EXISTS idx_articles_published_issue ON articles(published_issue);
CREATE UNIQUE INDEX IF NOT EXISTS idx_articles_title_normalized ON articles(title_normalized) WHERE title_normalized IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_articles_rating ON articles(rating) WHERE rating IS NOT NULL;

-- ===========================================
-- 4. Topic Domains Table
-- ===========================================
CREATE TABLE IF NOT EXISTS topic_domains (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  is_active INTEGER DEFAULT 1,
  priority INTEGER DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE(user_id, name)
);

CREATE INDEX IF NOT EXISTS idx_topic_domains_user_id ON topic_domains(user_id);
CREATE INDEX IF NOT EXISTS idx_topic_domains_is_active ON topic_domains(is_active);

-- ===========================================
-- 5. Topic Keywords Table
-- ===========================================
CREATE TABLE IF NOT EXISTS topic_keywords (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  domain_id INTEGER NOT NULL,
  keyword TEXT NOT NULL,
  description TEXT,
  weight REAL DEFAULT 1.0,
  is_active INTEGER DEFAULT 1,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (domain_id) REFERENCES topic_domains(id) ON DELETE CASCADE,
  UNIQUE(domain_id, keyword)
);

CREATE INDEX IF NOT EXISTS idx_topic_keywords_domain_id ON topic_keywords(domain_id);
CREATE INDEX IF NOT EXISTS idx_topic_keywords_is_active ON topic_keywords(is_active);

-- ===========================================
-- 6. Article Filter Logs Table
-- ===========================================
CREATE TABLE IF NOT EXISTS article_filter_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  article_id INTEGER NOT NULL,
  domain_id INTEGER,
  is_passed INTEGER NOT NULL,
  relevance_score REAL,
  matched_keywords TEXT,
  filter_reason TEXT,
  llm_response TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (article_id) REFERENCES articles(id) ON DELETE CASCADE,
  FOREIGN KEY (domain_id) REFERENCES topic_domains(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_article_filter_logs_article_id ON article_filter_logs(article_id);
CREATE INDEX IF NOT EXISTS idx_article_filter_logs_domain_id ON article_filter_logs(domain_id);
CREATE INDEX IF NOT EXISTS idx_article_filter_logs_is_passed ON article_filter_logs(is_passed);

-- ===========================================
-- 7. RSS Fetch Logs
-- ===========================================
CREATE TABLE IF NOT EXISTS rss_fetch_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  rss_source_id INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('success', 'failed', 'partial')),
  articles_count INTEGER DEFAULT 0,
  new_articles_count INTEGER DEFAULT 0,
  duration_ms INTEGER DEFAULT 0,
  is_scheduled INTEGER DEFAULT 0,
  error_message TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (rss_source_id) REFERENCES rss_sources(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_rss_fetch_logs_user_id ON rss_fetch_logs(user_id);
CREATE INDEX IF NOT EXISTS idx_rss_fetch_logs_rss_source_id ON rss_fetch_logs(rss_source_id);
CREATE INDEX IF NOT EXISTS idx_rss_fetch_logs_status ON rss_fetch_logs(status);
CREATE INDEX IF NOT EXISTS idx_rss_fetch_logs_created_at ON rss_fetch_logs(created_at);

-- ===========================================
-- 7b. Email Fetch Logs
-- ===========================================
CREATE TABLE IF NOT EXISTS email_fetch_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email_source_id INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('success', 'failed')),
  emails_found INTEGER DEFAULT 0,
  emails_new INTEGER DEFAULT 0,
  error_message TEXT,
  duration_ms INTEGER,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (email_source_id) REFERENCES email_sources(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_email_fetch_logs_email_source_id ON email_fetch_logs(email_source_id);
CREATE INDEX IF NOT EXISTS idx_email_fetch_logs_created_at ON email_fetch_logs(created_at);

-- ===========================================
-- 7c. Web Fetch Logs
-- ===========================================
CREATE TABLE IF NOT EXISTS web_fetch_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  web_source_id INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('success', 'failed', 'partial')),
  articles_count INTEGER DEFAULT 0,
  new_articles_count INTEGER DEFAULT 0,
  duration_ms INTEGER DEFAULT 0,
  is_scheduled INTEGER DEFAULT 0,
  error_message TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (web_source_id) REFERENCES web_sources(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_web_fetch_logs_web_source_id ON web_fetch_logs(web_source_id);
CREATE INDEX IF NOT EXISTS idx_web_fetch_logs_created_at ON web_fetch_logs(created_at);
CREATE INDEX IF NOT EXISTS idx_web_fetch_logs_status ON web_fetch_logs(status);

-- ===========================================
-- 8. Article Process Logs
-- ===========================================
CREATE TABLE IF NOT EXISTS article_process_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  article_id INTEGER NOT NULL,
  stage TEXT NOT NULL CHECK(stage IN ('markdown', 'translate', 'vector', 'related', 'pipeline_complete')),
  status TEXT NOT NULL CHECK(status IN ('processing', 'completed', 'failed', 'skipped')),
  duration_ms INTEGER,
  error_message TEXT,
  details TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (article_id) REFERENCES articles(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_article_process_logs_user_id ON article_process_logs(user_id);
CREATE INDEX IF NOT EXISTS idx_article_process_logs_article_id ON article_process_logs(article_id);
CREATE INDEX IF NOT EXISTS idx_article_process_logs_stage ON article_process_logs(stage);
CREATE INDEX IF NOT EXISTS idx_article_process_logs_created_at ON article_process_logs(created_at);

-- ===========================================
-- 9. Article Related Table
-- ===========================================
CREATE TABLE IF NOT EXISTS article_related (
  article_id INTEGER NOT NULL,
  related_article_id INTEGER NOT NULL,
  score REAL NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (article_id, related_article_id),
  FOREIGN KEY (article_id) REFERENCES articles(id) ON DELETE CASCADE,
  FOREIGN KEY (related_article_id) REFERENCES articles(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_article_related_article_id ON article_related(article_id);
CREATE INDEX IF NOT EXISTS idx_article_related_related_article_id ON article_related(related_article_id);
CREATE INDEX IF NOT EXISTS idx_article_related_updated_at ON article_related(updated_at);

-- ===========================================
-- 10. Article Translations Table
-- ===========================================
CREATE TABLE IF NOT EXISTS article_translations (
  article_id INTEGER PRIMARY KEY,
  title_zh TEXT,
  summary_zh TEXT,
  source_lang TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (article_id) REFERENCES articles(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_article_translations_article_id ON article_translations(article_id);

-- ===========================================
-- 11. LLM Configs Table
-- ===========================================
-- task_type 取值来自 config/types.yaml: task_types (filter, summary, keywords, translation, daily_summary, daily_summary_journal, daily_summary_blog_news, analysis, insights, email_parse)
-- 新增类型需更新 YAML 配置并创建新的迁移脚本
CREATE TABLE IF NOT EXISTS llm_configs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  provider TEXT NOT NULL,
  base_url TEXT NOT NULL,
  api_key_encrypted TEXT NOT NULL,
  model TEXT NOT NULL,
  config_type TEXT NOT NULL DEFAULT 'llm',
  task_type TEXT,
  enabled INTEGER DEFAULT 0,
  is_default INTEGER DEFAULT 0,
  priority INTEGER DEFAULT 100,
  timeout INTEGER DEFAULT 30000,
  max_retries INTEGER DEFAULT 3,
  max_concurrent INTEGER DEFAULT 5,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_llm_configs_user_id ON llm_configs(user_id);
CREATE INDEX IF NOT EXISTS idx_llm_configs_is_default ON llm_configs(is_default);
CREATE INDEX IF NOT EXISTS idx_llm_configs_task_type ON llm_configs(task_type);
CREATE INDEX IF NOT EXISTS idx_llm_configs_user_config_task ON llm_configs(user_id, config_type, task_type, is_default, priority);

-- ===========================================
-- 12. Settings Table
-- ===========================================
CREATE TABLE IF NOT EXISTS settings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE(user_id, key)
);

CREATE INDEX IF NOT EXISTS idx_settings_user_id ON settings(user_id);
CREATE INDEX IF NOT EXISTS idx_settings_key ON settings(key);

-- ===========================================
-- 11. System Prompts Table
-- ===========================================
-- type 取值来自 config/types.yaml: task_types (filter, summary, keywords, translation, daily_summary, daily_summary_journal, daily_summary_blog_news, analysis, insights, email_parse)
CREATE TABLE IF NOT EXISTS system_prompts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  template TEXT NOT NULL,
  variables TEXT,
  is_active INTEGER DEFAULT 1,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_system_prompts_user_id ON system_prompts(user_id);
CREATE INDEX IF NOT EXISTS idx_system_prompts_type ON system_prompts(type);
CREATE INDEX IF NOT EXISTS idx_system_prompts_is_active ON system_prompts(is_active);

-- ===========================================
-- 12. Daily Summaries Table
-- ===========================================
-- summary_type 取值：'journal'（期刊）、'blog_news'（博客资讯）、'all'（历史兼容）、'search'（搜索总结）、'journal_all'（全部期刊）、'insights'（洞察报告）
CREATE TABLE IF NOT EXISTS daily_summaries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  summary_date TEXT NOT NULL,
  summary_type TEXT DEFAULT 'all' CHECK(summary_type IN ('journal', 'blog_news', 'all', 'search', 'journal_all', 'insights')),
  article_count INTEGER NOT NULL,
  summary_content TEXT NOT NULL,
  articles_data TEXT NOT NULL,
  broadcast_text TEXT,
  source_hash TEXT,
  audio_path TEXT,
  audio_seconds REAL,
  audio_generated_at DATETIME,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE(user_id, summary_date, summary_type)
);

-- 唯一复合索引：支持按用户、日期、类型查询，同时保证同一用户同一天同一类型只有一条记录
CREATE UNIQUE INDEX IF NOT EXISTS idx_daily_summaries_user_date_type ON daily_summaries(user_id, summary_date, summary_type);

-- 日期排序索引：支持按日期降序查询
CREATE INDEX IF NOT EXISTS idx_daily_summaries_user_date ON daily_summaries(user_id, summary_date DESC);

-- 类型筛选索引
CREATE INDEX IF NOT EXISTS idx_daily_summaries_type ON daily_summaries(summary_type);

-- ===========================================
-- 13. Journals Table (期刊表)
-- ===========================================
-- 存储待爬取期刊的基本信息
-- source_type 取值：'cnki'（CNKI期刊）、'rdfybk'（人大报刊）、'lis'（独立网站期刊）
CREATE TABLE IF NOT EXISTS journals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,                    -- 期刊名称
  source_type TEXT NOT NULL CHECK(source_type IN ('cnki', 'rdfybk', 'lis')),  -- 期刊来源类型
  source_url TEXT,                       -- 期刊 URL 或导航页 URL
  journal_code TEXT,                     -- 期刊代码（人大报刊专用）
  publication_cycle TEXT NOT NULL,       -- 发行周期：monthly/bimonthly/semimonthly/quarterly
  issues_per_year INTEGER NOT NULL,      -- 每年期数
  volume_offset INTEGER DEFAULT 1956,    -- 卷号计算偏移量: volume = year - volume_offset
  last_year INTEGER,                     -- 上次爬取年份
  last_issue INTEGER,                    -- 上次爬取期号
  last_volume INTEGER,                   -- 上次爬取卷号（LIS期刊使用）
  domain_id INTEGER NOT NULL REFERENCES topic_domains(id),
  auto_cleanup_rejected INTEGER NOT NULL DEFAULT 0,
  status TEXT DEFAULT 'active' CHECK(status IN ('active', 'inactive')),
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_journals_user_id ON journals(user_id);
CREATE INDEX IF NOT EXISTS idx_journals_status ON journals(status);
CREATE INDEX IF NOT EXISTS idx_journals_source_type ON journals(source_type);
CREATE INDEX IF NOT EXISTS idx_journals_domain_id ON journals(domain_id);

-- ===========================================
-- 14. Journal Crawl Logs Table (爬取日志表)
-- ===========================================
-- 记录每次爬取的详细信息，用于追踪和排错
CREATE TABLE IF NOT EXISTS journal_crawl_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  journal_id INTEGER NOT NULL,
  crawl_year INTEGER NOT NULL,           -- 爬取年份
  crawl_issue INTEGER NOT NULL,          -- 爬取期号
  crawl_volume INTEGER,                  -- 爬取卷号（LIS期刊使用）
  articles_count INTEGER DEFAULT 0,      -- 爬取文章数
  new_articles_count INTEGER DEFAULT 0,  -- 新增文章数
  status TEXT NOT NULL CHECK(status IN ('success', 'failed', 'partial')),
  error_message TEXT,
  duration_ms INTEGER,                   -- 爬取耗时（毫秒）
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (journal_id) REFERENCES journals(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_journal_crawl_logs_journal_id ON journal_crawl_logs(journal_id);
CREATE INDEX IF NOT EXISTS idx_journal_crawl_logs_created_at ON journal_crawl_logs(created_at);

-- ===========================================
-- 16. Keyword Subscriptions Table (关键词订阅表)
-- ===========================================
-- 存储关键词订阅配置，用于定期爬取学术文献
CREATE TABLE IF NOT EXISTS keyword_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  keyword TEXT NOT NULL,
  year_start INTEGER,
  year_end INTEGER,
  domain_id INTEGER NOT NULL REFERENCES topic_domains(id),
  auto_cleanup_rejected INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER DEFAULT 1,
  spider_type TEXT DEFAULT 'google_scholar' CHECK(spider_type IN ('google_scholar', 'cnki')),
  num_results INTEGER DEFAULT 20,
  last_crawl_time DATETIME,
  crawl_count INTEGER DEFAULT 0,
  total_articles INTEGER DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_keyword_subscriptions_user_id ON keyword_subscriptions(user_id);
CREATE INDEX IF NOT EXISTS idx_keyword_subscriptions_is_active ON keyword_subscriptions(is_active);
CREATE INDEX IF NOT EXISTS idx_keyword_subscriptions_spider_type ON keyword_subscriptions(spider_type);
CREATE INDEX IF NOT EXISTS idx_keyword_subscriptions_domain_id ON keyword_subscriptions(domain_id);

-- ===========================================
-- 17. Keyword Crawl Logs Table (关键词爬取日志表)
-- ===========================================
-- 记录每次关键词爬取的详细信息
CREATE TABLE IF NOT EXISTS keyword_crawl_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  keyword_id INTEGER NOT NULL,
  keyword TEXT NOT NULL,
  spider_type TEXT NOT NULL,
  year_start INTEGER,
  year_end INTEGER,
  articles_count INTEGER DEFAULT 0,
  new_articles_count INTEGER DEFAULT 0,
  status TEXT NOT NULL CHECK(status IN ('success', 'failed', 'partial')),
  error_message TEXT,
  duration_ms INTEGER,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (keyword_id) REFERENCES keyword_subscriptions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_keyword_crawl_logs_keyword_id ON keyword_crawl_logs(keyword_id);
CREATE INDEX IF NOT EXISTS idx_keyword_crawl_logs_created_at ON keyword_crawl_logs(created_at);
CREATE INDEX IF NOT EXISTS idx_keyword_crawl_logs_status ON keyword_crawl_logs(status);

-- ===========================================
-- 18. Telegram Chats Table (多用户权限支持)
-- ===========================================
-- 存储多个 Telegram Chat ID 及其权限配置
-- 支持 admin（完整功能）和 viewer（只接收推送）两种角色
CREATE TABLE IF NOT EXISTS telegram_chats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  chat_id TEXT NOT NULL,
  chat_name TEXT,                    -- 显示名称
  role TEXT DEFAULT 'viewer' CHECK(role IN ('admin', 'viewer')),
  daily_summary_journal INTEGER DEFAULT 1,   -- 接收通过期刊总结
  daily_summary_blog_news INTEGER DEFAULT 1, -- 接收通过资讯总结
  journal_all INTEGER DEFAULT 0,        -- 接收全部期刊总结（包含未通过）
  insights INTEGER DEFAULT 1,        -- 接收洞察总结（10天周期）
  new_articles INTEGER DEFAULT 1,        -- 接收新增文章
  pdf_summary INTEGER DEFAULT 1,         -- 接收 PDF 全文总结
  is_active INTEGER DEFAULT 1,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE(user_id, chat_id)
);

CREATE INDEX IF NOT EXISTS idx_telegram_chats_user_id ON telegram_chats(user_id);
CREATE INDEX IF NOT EXISTS idx_telegram_chats_is_active ON telegram_chats(is_active);
CREATE INDEX IF NOT EXISTS idx_telegram_chats_role ON telegram_chats(role);

-- ===========================================
-- 20. DeepSearch Tasks Table (深度检索任务表)
-- ===========================================
CREATE TABLE IF NOT EXISTS deepsearch_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  task_name TEXT NOT NULL,
  input_md TEXT NOT NULL,
  rounds INTEGER DEFAULT 1,
  semantic_limit INTEGER DEFAULT 5,
  score_threshold REAL DEFAULT 0.65,
  max_final_articles INTEGER DEFAULT 10,
  external_task_id TEXT,
  status TEXT DEFAULT 'pending' CHECK(status IN ('pending', 'running', 'completed', 'failed')),
  result_report_path TEXT,
  result_articles_dir TEXT,
  article_count INTEGER DEFAULT 0,
  pdf_summary_success INTEGER DEFAULT 0,
  pdf_summary_failed INTEGER DEFAULT 0,
  pdf_summary_skipped INTEGER DEFAULT 0,
  search_stats_json TEXT,
  execution_logs_json TEXT,
  error_message TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  completed_at DATETIME,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_deepsearch_tasks_user_id ON deepsearch_tasks(user_id);
CREATE INDEX IF NOT EXISTS idx_deepsearch_tasks_status ON deepsearch_tasks(status);
CREATE INDEX IF NOT EXISTS idx_deepsearch_tasks_created_at ON deepsearch_tasks(created_at);

-- ===========================================
-- 21. Rejected Articles Archive Table (被过滤拒绝的文章归档)
-- ===========================================
-- 当源的 auto_cleanup_rejected=1 时，定时清理任务将 filter_status='rejected' 的文章
-- 从 articles 表移动到本表，并打包关联数据（过滤日志、翻译、处理日志、相关文章）为 JSON
-- 目的是保持 articles 表轻量，同时保留被拒数据以备查验
CREATE TABLE IF NOT EXISTS rejected_articles (
  -- articles 表全部字段（一一对应）
  id INTEGER PRIMARY KEY,
  rss_source_id INTEGER,
  journal_id INTEGER,
  keyword_id INTEGER,
  email_source_id INTEGER,
  web_source_id INTEGER,
  title TEXT NOT NULL,
  title_normalized TEXT,
  url TEXT NOT NULL,
  summary TEXT,
  content TEXT,
  markdown_content TEXT,
  filter_status TEXT,
  filter_score REAL,
  filtered_at TEXT,
  process_status TEXT,
  process_stages TEXT,
  processed_at TEXT,
  published_at TEXT,
  published_year INTEGER,
  published_issue INTEGER,
  published_volume INTEGER,
  error_message TEXT,
  is_read INTEGER,
  source_origin TEXT,
  rating INTEGER,
  ai_summary TEXT,
  created_at TEXT,
  updated_at TEXT,
  -- 关联数据归档（JSON 格式）
  filter_logs_data TEXT,        -- article_filter_logs 关联行 JSON 数组
  translation_data TEXT,        -- article_translations 关联行 JSON 对象
  process_logs_data TEXT,       -- article_process_logs 关联行 JSON 数组
  related_data TEXT,            -- article_related 关联行 JSON 数组
  -- 来源标识
  source_name TEXT,             -- 来源名称（如 RSS 源名称/期刊名/关键词）
  moved_at TEXT DEFAULT (datetime('now', 'localtime'))
);

CREATE INDEX IF NOT EXISTS idx_rejected_articles_source_origin ON rejected_articles(source_origin);
CREATE INDEX IF NOT EXISTS idx_rejected_articles_moved_at ON rejected_articles(moved_at);
CREATE INDEX IF NOT EXISTS idx_rejected_articles_rss_source_id ON rejected_articles(rss_source_id);
CREATE INDEX IF NOT EXISTS idx_rejected_articles_journal_id ON rejected_articles(journal_id);
CREATE INDEX IF NOT EXISTS idx_rejected_articles_keyword_id ON rejected_articles(keyword_id);
CREATE INDEX IF NOT EXISTS idx_rejected_articles_email_source_id ON rejected_articles(email_source_id);
CREATE INDEX IF NOT EXISTS idx_rejected_articles_web_source_id ON rejected_articles(web_source_id);

-- ===========================================
-- 22. Rejected Cleanup Stats Cache (拒绝清理统计缓存)
-- ===========================================
-- 清理 rejected 文章时，按用户按日期累计被移除的 rejected 文章数量，
-- 首页统计时与此缓存相加，避免因清理导致「今日新增」和「通过率」统计失真。
CREATE TABLE IF NOT EXISTS rejected_cleanup_stats (
  user_id INTEGER NOT NULL,
  article_date TEXT NOT NULL,
  rejected_count INTEGER NOT NULL DEFAULT 0,
  completed_rejected_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, article_date)
);

-- ===========================================
-- 23. Rejected Cleanup Logs (拒绝文章清理执行日志)
-- ===========================================
-- 记录每次 rejected-cleanup-scheduler 运行的汇总信息，
-- 供 /filter-logs 页面查看清理流程的执行记录。
CREATE TABLE IF NOT EXISTS rejected_cleanup_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  total_sources INTEGER NOT NULL DEFAULT 0,
  total_articles_moved INTEGER NOT NULL DEFAULT 0,
  success_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  is_scheduled INTEGER NOT NULL DEFAULT 1,
  details_json TEXT,
  error_message TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_rejected_cleanup_logs_user_id ON rejected_cleanup_logs(user_id);
CREATE INDEX IF NOT EXISTS idx_rejected_cleanup_logs_created_at ON rejected_cleanup_logs(created_at);

-- ===========================================
-- 24. User Daily Scores Table (用户每日评分表)
-- ===========================================
CREATE TABLE IF NOT EXISTS user_daily_scores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  article_id INTEGER NOT NULL,
  score_date TEXT NOT NULL,
  relevance_score REAL NOT NULL,
  matched_domain TEXT,
  jev_response TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (article_id) REFERENCES articles(id) ON DELETE CASCADE,
  UNIQUE(user_id, article_id, score_date)
);

CREATE INDEX IF NOT EXISTS idx_user_daily_scores_user_date ON user_daily_scores(user_id, score_date);
CREATE INDEX IF NOT EXISTS idx_user_daily_scores_score ON user_daily_scores(relevance_score);

-- ===========================================
-- 19. Schema Metadata Table
-- ===========================================
-- 用于跟踪数据库 schema 版本和配置版本
CREATE TABLE IF NOT EXISTS schema_metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 存储当前类型配置版本（与 config/types.yaml 对应）
INSERT OR IGNORE INTO schema_metadata (key, value, updated_at)
VALUES ('types_config_version', '1.0', CURRENT_TIMESTAMP);

-- ===========================================
-- Insert Default Data
-- ===========================================

-- Default admin user (password: yfzjlxy0527 - CHANGE IN PRODUCTION!)
-- 密码哈希使用 SHA256 格式（兼容 bcryptjs ESM 加载问题）
INSERT OR IGNORE INTO users (id, username, password_hash, role)
VALUES (1, 'admin', '163beddad7f19c8e18fae17fee42bf8c9a4e2f156d460d2d42e1ecfa40ff81da', 'admin');

-- Default guest user (password: cc@7007 - read-only access)
INSERT OR IGNORE INTO users (id, username, password_hash, role)
VALUES (2, 'guest', '369a85abf5be438e8d598ede77a8efabff97669c483efaa2ca0a29f749d83f22', 'guest');

-- Default settings for admin user
INSERT OR IGNORE INTO settings (user_id, key, value)
VALUES
  (1, 'rss_fetch_schedule', '0 9 * * *'),
  (1, 'rss_fetch_enabled', 'true'),
  (1, 'llm_filter_enabled', 'true'),
  (1, 'max_concurrent_fetch', '5'),
  (1, 'timezone', 'Asia/Shanghai'),
  (1, 'language', 'zh-CN'),
  (1, 'chroma_host', '127.0.0.1'),
  (1, 'chroma_port', '8000'),
  (1, 'chroma_collection', 'articles'),
  (1, 'chroma_distance_metric', 'cosine');

-- Default settings for guest user (read-only access)
INSERT OR IGNORE INTO settings (user_id, key, value)
VALUES
  (2, 'rss_fetch_schedule', '0 9 * * *'),
  (2, 'rss_fetch_enabled', 'true'),
  (2, 'llm_filter_enabled', 'true'),
  (2, 'max_concurrent_fetch', '5'),
  (2, 'timezone', 'Asia/Shanghai'),
  (2, 'language', 'zh-CN'),
  (2, 'chroma_host', '127.0.0.1'),
  (2, 'chroma_port', '8000'),
  (2, 'chroma_collection', 'articles'),
  (2, 'chroma_distance_metric', 'cosine');

-- Default system prompt for article filtering
INSERT OR IGNORE INTO system_prompts (user_id, type, name, template, variables, is_active)
VALUES (
  1,
  'filter',
  '默认文章过滤提示词',
  '你是一个专业的文献内容分析助手。

## 用户关注的主题领域和主题词：
{{TOPIC_DOMAINS}}

## 待分析文章：
标题：{{ARTICLE_TITLE}}
链接：{{ARTICLE_URL}}

## 输出要求：
请以 JSON 格式输出，包含以下字段：
{
  "is_relevant": true/false,
  "relevance_score": 0.0-1.0,
  "matched_keywords": ["关键词1", "关键词2"],
  "reason": "判断理由（中文）"
}

## 评分标准：
- 0.9-1.0：高度相关，直接涉及核心主题
- 0.6-0.8：中度相关，与主题领域有关联
- 0.3-0.5：低度相关，可能仅提及
- 0.0-0.2：不相关',
  '{"TOPIC_DOMAINS": "主题领域列表", "ARTICLE_TITLE": "文章标题", "ARTICLE_URL": "文章链接"}',
  1
);

-- Default system prompt for article analysis
INSERT OR IGNORE INTO system_prompts (user_id, type, name, template, variables, is_active)
VALUES (
  1,
  'analysis',
  '默认文章分析提示词',
  '请分析以下文章并生成摘要。

## 文章内容：
标题：{{ARTICLE_TITLE}}
来源：{{ARTICLE_SOURCE}}
作者：{{ARTICLE_AUTHOR}}
发布时间：{{PUBLISHED_DATE}}

正文：
{{ARTICLE_CONTENT}}

## 输出要求（JSON 格式）：
{
  "summary": "文章摘要（200-300字中文）",
  "key_points": ["要点1", "要点2", "要点3"],
  "tags": ["标签1", "标签2"],
  "category": "文章分类"
}',
  '{"ARTICLE_TITLE": "文章标题", "ARTICLE_SOURCE": "文章来源", "ARTICLE_AUTHOR": "作者", "PUBLISHED_DATE": "发布时间", "ARTICLE_CONTENT": "正文内容"}',
  1
);

-- ===========================================
-- Default Journal Data
-- ===========================================
-- CNKI 期刊
INSERT OR IGNORE INTO journals (user_id, name, source_type, source_url, publication_cycle, issues_per_year, last_year, last_issue) VALUES
(1, '中国图书馆学报', 'cnki', 'https://navi.cnki.net/knavi/journals/ZGTS/detail', 'bimonthly', 6, 2025, 6),
(1, '图书情报知识', 'cnki', 'https://navi.cnki.net/knavi/journals/TSQC/detail', 'bimonthly', 6, 2025, 6),
(1, '信息资源管理学报', 'cnki', 'https://navi.cnki.net/knavi/journals/XNZY/detail', 'bimonthly', 6, 2025, 4),
(1, '图书馆论坛', 'cnki', 'https://navi.cnki.net/knavi/journals/TSGL/detail', 'monthly', 12, 2025, 12),
(1, '大学图书馆学报', 'cnki', 'https://navi.cnki.net/knavi/journals/DXTS/detail', 'bimonthly', 6, 2025, 6),
(1, '图书馆建设', 'cnki', 'https://navi.cnki.net/knavi/journals/TSGJ/detail', 'bimonthly', 6, 2025, 6),
(1, '国家图书馆学刊', 'cnki', 'https://navi.cnki.net/knavi/journals/BJJG/detail', 'bimonthly', 6, 2025, 6),
(1, '图书与情报', 'cnki', 'https://navi.cnki.net/knavi/journals/BOOK/detail', 'bimonthly', 6, 2025, 5),
(1, '图书馆杂志', 'cnki', 'https://navi.cnki.net/knavi/journals/TNGZ/detail', 'monthly', 12, 2025, 12),
(1, '图书馆学研究', 'cnki', 'https://navi.cnki.net/knavi/journals/TSSS/detail', 'monthly', 12, 2025, 12),
(1, '图书馆工作与研究', 'cnki', 'https://navi.cnki.net/knavi/journals/TSGG/detail', 'monthly', 12, 2025, 12),
(1, '图书馆', 'cnki', 'https://navi.cnki.net/knavi/journals/TSGT/detail', 'monthly', 12, NULL, NULL),
(1, '图书馆理论与实践', 'cnki', 'https://navi.cnki.net/knavi/journals/LSGL/detail', 'monthly', 12, 2025, 12),
(1, '文献与数据学报', 'cnki', 'https://navi.cnki.net/knavi/journals/BXJW/detail', 'quarterly', 4, 2025, 4),
(1, '农业图书情报学报', 'cnki', 'https://navi.cnki.net/knavi/journals/LYTS/detail', 'monthly', 12, 2025, 12);

-- 人大报刊期刊
INSERT OR IGNORE INTO journals (user_id, name, source_type, journal_code, publication_cycle, issues_per_year, last_year, last_issue) VALUES
(1, '图书馆学情报学', 'rdfybk', 'G9', 'monthly', 12, 2025, 12),
(1, '档案学', 'rdfybk', 'G7', 'bimonthly', 6, NULL, NULL),
(1, '出版业', 'rdfybk', 'Z1', 'monthly', 12, NULL, NULL);

-- 独立网站期刊
INSERT OR IGNORE INTO journals (user_id, name, source_type, source_url, publication_cycle, issues_per_year, volume_offset, last_year, last_issue, last_volume) VALUES
(1, '图书情报工作', 'lis', 'https://www.lis.ac.cn', 'semimonthly', 24, 1956, 2026, 4, 70);
