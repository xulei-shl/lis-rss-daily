/**
 * Title normalization utilities for article deduplication
 */

/**
 * Normalize title for deduplication
 *
 * Rules:
 * - Convert to lowercase
 * - Remove punctuation and special characters
 * - Keep Chinese characters, letters, numbers, and spaces
 * - Collapse multiple whitespace to single space
 * - Trim leading/trailing spaces
 *
 * @param title - Original title
 * @returns Normalized title or null if input is invalid/empty
 */
export function normalizeTitle(title: string): string | null {
  if (!title || typeof title !== 'string') {
    return null;
  }

  const trimmed = title.trim();
  if (trimmed.length === 0) {
    return null;
  }

  // 1. Convert to lowercase
  let normalized = trimmed.toLowerCase();

  // 2. Remove punctuation and special characters
  // Keep: word characters, whitespace, Chinese characters
  // \u4e00-\u9fff: Common Chinese characters
  // \u3400-\u4dbf: Chinese extension A
  normalized = normalized.replace(/[^\w\s\u4e00-\u9fff\u3400-\u4dbf]/g, ' ');

  // 3. Collapse multiple whitespace to single space
  normalized = normalized.replace(/\s+/g, ' ');

  // 4. Trim leading/trailing spaces
  normalized = normalized.trim();

  // 5. Return null if empty after normalization
  if (normalized.length === 0) {
    return null;
  }

  return normalized;
}

/**
 * Generate normalized title for storage
 * Returns null if title cannot be normalized (such article won't participate in title deduplication)
 *
 * @param title - Original title
 * @returns Normalized title (max 500 chars) or null
 */
export function generateNormalizedTitle(title: string): string | null {
  const normalized = normalizeTitle(title);

  // Limit length to prevent index issues
  if (normalized && normalized.length > 500) {
    return normalized.substring(0, 500);
  }

  return normalized;
}

/**
 * Minimum similarity (0..1) for two normalized titles to count as the same article.
 * Titles are normalized (punctuation/whitespace removed) before comparing.
 */
export const TITLE_SIMILARITY_THRESHOLD = 0.9;

/**
 * Similarity of two titles (0..1), based on normalized title + edit distance.
 * 1 means the normalized titles are identical.
 */
export function titleSimilarity(a: string, b: string): number {
  const normA = normalizeTitle(a);
  const normB = normalizeTitle(b);
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;
  const maxLen = Math.max(normA.length, normB.length);
  return 1 - levenshtein(normA, normB) / maxLen;
}

/**
 * Levenshtein edit distance (insert/delete/substitute = 1).
 */
function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  let prev = new Array<number>(b.length + 1);
  let curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }

  return prev[b.length];
}
