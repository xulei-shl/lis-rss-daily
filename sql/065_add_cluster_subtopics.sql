-- ===========================================
-- 065. 主题权威子主题分区（分类学单一事实源）
-- ===========================================
-- 说明：
--   1. cluster_topic_partitions：每个主题当前唯一的权威子主题划分版本；
--      revision 记录日度归入/迁出修订，version 记录周度重切发布版本。
--   2. cluster_topic_subtopics：分区内的子主题及其成员集合；未归类新文献以
--      is_residual=1 的残差子主题承载，保证成员覆盖不变量。
--   3. cluster_topic_reviews 增加 partition_id / subtopic_key，使综述与分区 1:1。
--   4. 纯增量迁移；迁移器按表/列是否存在逐条跳过。

CREATE TABLE IF NOT EXISTS cluster_topic_partitions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  set_version INTEGER NOT NULL,
  topic_id INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  revision INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'archived')),
  algo_version TEXT NOT NULL,
  params_hash TEXT NOT NULL,
  judge_status TEXT NOT NULL DEFAULT 'rule' CHECK(judge_status IN ('rule', 'ok', 'fallback')),
  judge_error TEXT,
  needs_recluster INTEGER NOT NULL DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  FOREIGN KEY (topic_id) REFERENCES cluster_topics(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_ctp_topic_status ON cluster_topic_partitions(topic_id, status);
CREATE INDEX IF NOT EXISTS idx_ctp_set_status ON cluster_topic_partitions(set_version, status);

CREATE TABLE IF NOT EXISTS cluster_topic_subtopics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  partition_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  set_version INTEGER NOT NULL,
  topic_id INTEGER NOT NULL,
  subtopic_key TEXT NOT NULL,
  label TEXT NOT NULL,
  member_ids_json TEXT NOT NULL,
  centroid BLOB,
  centroid_dim INTEGER,
  size INTEGER NOT NULL DEFAULT 0,
  is_residual INTEGER NOT NULL DEFAULT 0,
  order_index INTEGER NOT NULL DEFAULT 0,
  review_dirty INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (partition_id) REFERENCES cluster_topic_partitions(id) ON DELETE CASCADE,
  FOREIGN KEY (topic_id) REFERENCES cluster_topics(id) ON DELETE CASCADE,
  UNIQUE(partition_id, subtopic_key)
);

CREATE INDEX IF NOT EXISTS idx_cts_partition_order ON cluster_topic_subtopics(partition_id, order_index);
CREATE INDEX IF NOT EXISTS idx_cts_topic ON cluster_topic_subtopics(topic_id, review_dirty);

ALTER TABLE cluster_topic_reviews ADD COLUMN partition_id INTEGER;
ALTER TABLE cluster_topic_reviews ADD COLUMN subtopic_key TEXT;
