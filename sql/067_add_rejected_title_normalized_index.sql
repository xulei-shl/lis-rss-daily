-- 067: Add index on rejected_articles(title_normalized) for title deduplication lookups
-- Near-duplicate title checks query rejected_articles by title_normalized range.
CREATE INDEX IF NOT EXISTS idx_rejected_articles_title_normalized
  ON rejected_articles(title_normalized)
  WHERE title_normalized IS NOT NULL;
