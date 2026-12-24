-- ===========================================
-- 063. LIS-WIKI 概念层只读投影表
-- ===========================================
-- 说明：
--   由 scripts/lis-wiki/sync_from_wiki.py 全量原子刷新，可按源库 lis_wiki.db 重建；
--   页面与 API 只读本库投影表，请求路径不跨库联查 LIS-WIKI。
--   所有表均为派生快照，不进入 cluster_* 业务写入路径。

CREATE TABLE IF NOT EXISTS cluster_wiki_concepts (
  concept_id TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  canonical_name TEXT NOT NULL,
  short_definition TEXT NOT NULL DEFAULT '',
  category TEXT,
  global_mention_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS cluster_wiki_mentions (
  concept_id TEXT NOT NULL,
  article_id INTEGER NOT NULL,
  PRIMARY KEY (concept_id, article_id)
);
CREATE INDEX IF NOT EXISTS idx_cluster_wiki_mentions_article ON cluster_wiki_mentions(article_id);
CREATE INDEX IF NOT EXISTS idx_cluster_wiki_mentions_concept ON cluster_wiki_mentions(concept_id);

CREATE TABLE IF NOT EXISTS cluster_wiki_relations (
  edge_id TEXT PRIMARY KEY,
  source_concept_id TEXT NOT NULL,
  target_concept_id TEXT NOT NULL,
  relation_type TEXT NOT NULL,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_cluster_wiki_relations_source ON cluster_wiki_relations(source_concept_id);
CREATE INDEX IF NOT EXISTS idx_cluster_wiki_relations_target ON cluster_wiki_relations(target_concept_id);
CREATE INDEX IF NOT EXISTS idx_cluster_wiki_relations_type ON cluster_wiki_relations(relation_type);

CREATE TABLE IF NOT EXISTS cluster_wiki_relation_evidences (
  edge_id TEXT NOT NULL,
  article_id INTEGER NOT NULL,
  quote TEXT NOT NULL,
  PRIMARY KEY (edge_id, article_id, quote)
);
CREATE INDEX IF NOT EXISTS idx_cluster_wiki_evidences_edge ON cluster_wiki_relation_evidences(edge_id);

CREATE TABLE IF NOT EXISTS cluster_wiki_sync_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  source_db_fingerprint TEXT NOT NULL,
  wiki_sync_job_id INTEGER,
  wiki_updated_at TEXT,
  synced_at TEXT NOT NULL,
  stats_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'failed')),
  last_attempt_at TEXT,
  last_error TEXT
);
