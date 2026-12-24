/**
 * 研究空白账本对账与去重（纯函数，零 token）。
 *
 * 同一主题里，主题级空白（阶段 B）与子课题独立空白可能从不同轨道提出同一问题；
 * 读取/洞察前按统一规则归并，避免页面重复展示与洞察重复计数：
 *   1. 归一化文本完全相同；
 *   2. 同属 matrix_hole 且方法 × 对象组合一致；
 *   3. embedding 余弦相似度达到阈值。
 *
 * 归并时按优先级保留代表条目：子课题级 > 主题级，其次证据更多者，
 * 再次非 llm_analysis（有结构化依据）优先；重复条目的证据 id 合并进代表条目。
 */

import { CLUSTER_LIMITS } from '../config.js';
import { cosine } from '../domain/vector.js';

export interface DedupeGapInput {
  id: number;
  gap: string;
  basis: string;
  scope: 'topic' | 'subtopic';
  subtopicKey: string | null;
  method: string | null;
  object: string | null;
  evidenceArticleIds: readonly number[];
  embedding?: Float32Array | null;
}

export interface DedupedGap<T extends DedupeGapInput> {
  gap: T;
  /** 合并全部重复条目后的证据文献 id（去重、保持稳定顺序） */
  evidenceArticleIds: number[];
  /** 被合并掉的重复条目 id（不含代表条目自身） */
  mergedIds: number[];
}

interface WorkingGap<T extends DedupeGapInput> {
  index: number;
  gap: T;
  evidenceArticleIds: number[];
  mergedIds: number[];
  normText: string;
  matrixKey: string | null;
  priority: [number, number, number];
}

export function dedupeGaps<T extends DedupeGapInput>(
  gaps: readonly T[],
  options: { threshold?: number } = {}
): Array<DedupedGap<T>> {
  const threshold = options.threshold ?? CLUSTER_LIMITS.gapDedupeThreshold;
  const working: WorkingGap<T>[] = gaps.map((gap, index) => {
    const method = normalizeKey(gap.method);
    const object = normalizeKey(gap.object);
    const isMatrixHole = gap.basis === 'matrix_hole' && method.length > 0 && object.length > 0;
    return {
      index,
      gap,
      evidenceArticleIds: [...new Set(gap.evidenceArticleIds)],
      mergedIds: [],
      normText: normalizeGapText(gap.gap),
      matrixKey: isMatrixHole ? `${method}\u0000${object}` : null,
      priority: [
        gap.scope === 'subtopic' ? 2 : 1,
        gap.evidenceArticleIds.length,
        gap.basis === 'llm_analysis' ? 0 : 1,
      ],
    };
  });

  const ordered = [...working].sort(
    (a, b) =>
      comparePriority(b.priority, a.priority) ||
      a.gap.id - b.gap.id ||
      a.index - b.index
  );

  const kept: WorkingGap<T>[] = [];
  for (const candidate of ordered) {
    const duplicate = kept.find((rep) => isDuplicate(rep, candidate, threshold));
    if (!duplicate) {
      kept.push(candidate);
      continue;
    }
    duplicate.mergedIds.push(candidate.gap.id);
    for (const id of candidate.evidenceArticleIds) {
      if (!duplicate.evidenceArticleIds.includes(id)) duplicate.evidenceArticleIds.push(id);
    }
  }

  return kept
    .sort((a, b) => a.index - b.index)
    .map((entry) => ({
      gap: entry.gap,
      evidenceArticleIds: entry.evidenceArticleIds,
      mergedIds: entry.mergedIds,
    }));
}

function isDuplicate<T extends DedupeGapInput>(
  left: WorkingGap<T>,
  right: WorkingGap<T>,
  threshold: number
): boolean {
  if (left.normText.length > 0 && left.normText === right.normText) return true;
  if (left.matrixKey !== null && left.matrixKey === right.matrixKey) return true;
  const leftVector = left.gap.embedding;
  const rightVector = right.gap.embedding;
  if (!leftVector || !rightVector) return false;
  if (leftVector.length === 0 || rightVector.length === 0) return false;
  if (leftVector.length !== rightVector.length) return false;
  if (cosine(leftVector, rightVector) < threshold) return false;
  // 空白 embedding 由证据文献质心生成：同一子课题/同主题级的不同空白常共享同一向量，
  // 同轨道内已由解析阶段做精确去重；embedding 去重只用于跨轨道（主题级↔子课题级、
  // 不同子课题）且文本有实质重叠的条目，避免把不同空白误合并。
  if (isSameTrack(left, right)) return false;
  return textOverlap(left.normText, right.normText) >= EMBEDDING_TEXT_MIN_OVERLAP;
}

const EMBEDDING_TEXT_MIN_OVERLAP = 0.4;

function isSameTrack<T extends DedupeGapInput>(left: WorkingGap<T>, right: WorkingGap<T>): boolean {
  if (left.gap.scope !== right.gap.scope) return false;
  if (left.gap.scope === 'topic') return true;
  return normalizeKey(left.gap.subtopicKey ?? '') === normalizeKey(right.gap.subtopicKey ?? '');
}

function textOverlap(left: string, right: string): number {
  if (left.length === 0 || right.length === 0) return 0;
  const a = bigrams(left);
  const b = bigrams(right);
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const gram of a) if (b.has(gram)) intersection += 1;
  return intersection / (a.size + b.size - intersection);
}

function bigrams(text: string): Set<string> {
  if (text.length < 2) return new Set([text]);
  const out = new Set<string>();
  for (let i = 0; i < text.length - 1; i += 1) out.add(text.slice(i, i + 2));
  return out;
}

function comparePriority(left: readonly number[], right: readonly number[]): number {
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function normalizeGapText(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, '');
}

function normalizeKey(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase();
}
