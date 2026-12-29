-- 每日总结语音版：口播稿、来源指纹与本地 TTS 音频元数据
ALTER TABLE daily_summaries ADD COLUMN broadcast_text TEXT;
ALTER TABLE daily_summaries ADD COLUMN source_hash TEXT;
ALTER TABLE daily_summaries ADD COLUMN audio_path TEXT;
ALTER TABLE daily_summaries ADD COLUMN audio_seconds REAL;
ALTER TABLE daily_summaries ADD COLUMN audio_generated_at DATETIME;
