-- ===========================================
-- 060. 研究空白账本补充证据范围与跨主题关联字段
-- ===========================================
-- 说明：
--   研究空白统一由 cluster_topic_gaps 账本供页面与洞察读取后，账本需承载
--   跨主题空白（basis='cross_topic_gap'）的 adjacent_topic_id / adjacent_topic_name
--   与 evidence_scope，避免页面读取 analysis_json.gaps 才能展示跨主题入口。

ALTER TABLE cluster_topic_gaps ADD COLUMN evidence_scope TEXT NOT NULL DEFAULT 'topic';
ALTER TABLE cluster_topic_gaps ADD COLUMN adjacent_topic_id INTEGER;
ALTER TABLE cluster_topic_gaps ADD COLUMN adjacent_topic_name TEXT;
