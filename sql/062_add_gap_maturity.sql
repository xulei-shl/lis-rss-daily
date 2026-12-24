-- ===========================================
-- 062. 研究空白账本记录成熟度回写
-- ===========================================
-- 说明：
--   主题内洞察报告会评估每条空白的成熟度（opening / closing / unaddressed）。
--   此前只保存在 report_json 中，侧边账本无法直接展示；这里增加三列承接回写，
--   由 insight-runner 在报告成功落库后写入，页面可直接读取最新评估结果。

ALTER TABLE cluster_topic_gaps ADD COLUMN maturity_state TEXT;
ALTER TABLE cluster_topic_gaps ADD COLUMN maturity_reason TEXT;
ALTER TABLE cluster_topic_gaps ADD COLUMN maturity_updated_at TEXT;
