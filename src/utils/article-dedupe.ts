/**
 * Title-based duplicate detection for article ingestion.
 *
 * Normalized titles are compared for an exact match first, then near-duplicates
 * are found by comparing titles that share a prefix (index-backed range scan)
 * with edit-distance similarity. This catches the same article from different
 * sources whose titles differ slightly (e.g. one extra "下" or punctuation).
 */
import type { DB } from '../db.js';
import { generateNormalizedTitle, titleSimilarity, TITLE_SIMILARITY_THRESHOLD } from './title.js';

export interface DuplicateArticleMatch {
  id: number;
  table: 'articles' | 'rejected_articles';
  /** 1 = exact normalized title match, otherwise edit-distance similarity */
  similarity: number;
}

const TITLE_PREFIX_LEN = 6;
const PREFIX_UPPER_BOUND = '\uffff';

export async function findDuplicateArticleByTitle(
  db: DB,
  title: string
): Promise<DuplicateArticleMatch | null> {
  const titleNormalized = generateNormalizedTitle(title);
  if (!titleNormalized) return null;

  // 1. Exact normalized title match (uses the title_normalized index)
  for (const table of ['articles', 'rejected_articles'] as const) {
    const exact = await db
      .selectFrom(table)
      .select('id')
      .where('title_normalized', '=', titleNormalized)
      .executeTakeFirst();
    if (exact) {
      return { id: exact.id, table, similarity: 1 };
    }
  }

  // 2. Near-duplicate check: only fetch titles with the same prefix (uses index),
  // then compare by normalized-title similarity.
  const prefix = titleNormalized.slice(0, TITLE_PREFIX_LEN);
  const prefixUpper = prefix + PREFIX_UPPER_BOUND;

  for (const table of ['articles', 'rejected_articles'] as const) {
    const candidates = await db
      .selectFrom(table)
      .select(['id', 'title_normalized'])
      .where('title_normalized', '>=', prefix)
      .where('title_normalized', '<', prefixUpper)
      .execute();

    for (const candidate of candidates) {
      if (!candidate.title_normalized) continue;
      const similarity = titleSimilarity(titleNormalized, candidate.title_normalized);
      if (similarity >= TITLE_SIMILARITY_THRESHOLD) {
        return { id: candidate.id, table, similarity };
      }
    }
  }

  return null;
}
