-- ===========================================
-- 064. 主题洞察页最小阅读埋点事件表
-- ===========================================
-- 说明：
--   由 POST /api/cluster-topics/:slugOrId/ui-events 写入，仅记录匿名聚合维度；
--   用于评估「概念索引 / 证据回链 / 锚点」等入口卡模块是否带来正向阅读反馈。
--   不记录用户身份、IP、UA 或任何自由文本。

CREATE TABLE IF NOT EXISTS cluster_ui_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  topic_id INTEGER NOT NULL,
  event_name TEXT NOT NULL,
  article_id INTEGER,
  concept_id TEXT,
  tier TEXT,
  edge_id TEXT,
  target TEXT,
  source TEXT,
  expanded INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cluster_ui_events_event ON cluster_ui_events(event_name, created_at);
CREATE INDEX IF NOT EXISTS idx_cluster_ui_events_topic ON cluster_ui_events(topic_id, created_at);
