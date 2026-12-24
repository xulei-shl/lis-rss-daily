/**
 * 跨主题语义关联的纯函数层（无 IO 依赖）。
 *
 * 核心思路：
 *   - 主题质心直接算余弦在图书情报领域普遍偏高（大量共享背景词），
 *     因此先减去全部主题质心的全局均值方向，再比较「相对聚焦方向」；
 *   - 关键词重叠只作为轻量补充，避免方法/对象词表这类粗粒度标签主导排序；
 *   - LLM 只负责在语义候选集内复核、排序与解释，不能凭空制造关联。
 */

import { dotNormalized, normalize } from './vector.js';

export const RELATED_RELATION_TYPES = [
  'thematic_peer',
  'conceptual_bridge',
  'method_transfer',
  'application_overlap',
  'complementary',
] as const;

export type RelatedRelationType = (typeof RELATED_RELATION_TYPES)[number];

export const RELATED_RELATION_LABELS: Record<RelatedRelationType, string> = {
  thematic_peer: '同题并行',
  conceptual_bridge: '概念互鉴',
  method_transfer: '方法迁移',
  application_overlap: '场景交叉',
  complementary: '互补张力',
};

/** 尚未经过 LLM 复核时的确定语义邻近标记 */
export const SEMANTIC_RELATION_LABEL = '语义邻近';

export interface TopicRelationInput {
  id: number;
  keywords: string[];
  /** 主题质心（允许未归一化；零向量会被跳过） */
  centroid: ArrayLike<number>;
}

export interface TopicRelationProfile {
  id: number;
  keywords: string[];
  raw: Float32Array;
  focus: Float32Array;
}

export interface TopicRelationProfileSet {
  profiles: Map<number, TopicRelationProfile>;
  topicCount: number;
  keywordDf: Map<string, number>;
  maxDf: number;
}

export interface RelatedTopicMatch {
  topicId: number;
  /** 综合相关度 = 0.92 × 聚焦向量余弦 + 0.08 × IDF 关键词 Jaccard */
  score: number;
  focusSimilarity: number;
  rawSimilarity: number;
  keywordOverlap: number;
  sharedKeywords: string[];
}

const FOCUS_WEIGHT = 0.92;
const KEYWORD_WEIGHT = 0.08;
/** 少量主题时全局中心化会退化（例如两个主题会被推到相反方向），此时退回原始余弦。 */
const MIN_TOPICS_FOR_GLOBAL_CENTERING = 4;
/** 低于该分数的候选只共享领域背景，不作为相关主题返回。 */
const MIN_RELATED_TOPIC_SCORE = 0.08;

export function buildTopicRelationProfileSet(
  inputs: readonly TopicRelationInput[]
): TopicRelationProfileSet {
  const profiles = new Map<number, TopicRelationProfile>();
  const normalizedInputs: Array<{ id: number; keywords: string[]; raw: Float32Array }> = [];

  for (const input of inputs) {
    if (input.centroid.length === 0) continue;
    const raw = normalize(input.centroid);
    if (!hasPositiveNorm(raw)) continue;
    normalizedInputs.push({
      id: input.id,
      keywords: uniqueKeywords(input.keywords),
      raw,
    });
  }

  const dimCounts = new Map<number, number>();
  for (const item of normalizedInputs) {
    dimCounts.set(item.raw.length, (dimCounts.get(item.raw.length) ?? 0) + 1);
  }
  const dim =
    [...dimCounts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? 0;
  const comparableInputs = normalizedInputs.filter((item) => item.raw.length === dim);
  const useCentering = comparableInputs.length >= MIN_TOPICS_FOR_GLOBAL_CENTERING;
  const mean = new Float32Array(dim);

  if (useCentering) {
    for (const item of comparableInputs) {
      for (let i = 0; i < dim; i += 1) mean[i] += item.raw[i];
    }
    for (let i = 0; i < dim; i += 1) mean[i] /= comparableInputs.length;
    normalizeInPlace(mean);
  }

  const keywordDf = new Map<string, number>();
  for (const item of comparableInputs) {
    for (const keyword of item.keywords) {
      keywordDf.set(keyword, (keywordDf.get(keyword) ?? 0) + 1);
    }
  }

  for (const item of comparableInputs) {
    let focus = item.raw;
    if (useCentering) {
      const centered = new Float32Array(item.raw.length);
      for (let i = 0; i < item.raw.length; i += 1) centered[i] = item.raw[i] - mean[i];
      focus = normalize(centered);
    }
    profiles.set(item.id, {
      id: item.id,
      keywords: item.keywords,
      raw: item.raw,
      focus,
    });
  }

  return {
    profiles,
    topicCount: profiles.size,
    keywordDf,
    maxDf: Math.max(1, profiles.size),
  };
}

export function rankRelatedTopics(
  set: TopicRelationProfileSet,
  sourceTopicId: number,
  limit: number
): RelatedTopicMatch[] {
  const source = set.profiles.get(sourceTopicId);
  if (!source || limit <= 0) return [];

  const matches: RelatedTopicMatch[] = [];
  for (const target of set.profiles.values()) {
    if (target.id === sourceTopicId) continue;

    const focusSimilarity = dotNormalized(source.focus, target.focus);
    const rawSimilarity = dotNormalized(source.raw, target.raw);
    const keyword = keywordOverlap(source.keywords, target.keywords, set);
    const score = round4(
      FOCUS_WEIGHT * Math.max(0, focusSimilarity) + KEYWORD_WEIGHT * keyword.overlap
    );

    // 共享关键词不能给没有语义方向的候选凭空加分。
    if (focusSimilarity <= 0 || score < MIN_RELATED_TOPIC_SCORE) continue;

    matches.push({
      topicId: target.id,
      score,
      focusSimilarity: round4(focusSimilarity),
      rawSimilarity: round4(rawSimilarity),
      keywordOverlap: round4(keyword.overlap),
      sharedKeywords: keyword.shared,
    });
  }

  return matches
    .sort((a, b) => b.score - a.score || a.topicId - b.topicId)
    .slice(0, limit);
}

/** 未经 LLM 复核时的确定性说明，只陈述语义事实，不假装专家判断。 */
export function semanticRelationReason(
  match: RelatedTopicMatch,
  targetKeywords: readonly string[] = []
): string {
  const shared = match.sharedKeywords.slice(0, 3);
  if (shared.length > 0) {
    return `两主题语义重心相近，共同关注「${shared.join('、')}」，研究议程存在交叉。`;
  }
  const target = targetKeywords.slice(0, 3);
  if (target.length > 0) {
    return `两主题语义重心相近，可对照「${target.join('、')}」方向的研究问题与方法视角。`;
  }
  return '两主题语义重心相近，研究议题或方法视角存在潜在交叉。';
}

function keywordOverlap(
  left: string[],
  right: string[],
  set: TopicRelationProfileSet
): { overlap: number; shared: string[] } {
  if (left.length === 0 || right.length === 0) return { overlap: 0, shared: [] };

  const rightSet = new Set(right);
  const union = new Set([...left, ...right]);
  let intersectionWeight = 0;
  let unionWeight = 0;
  let shared: string[] = [];

  for (const keyword of union) {
    const weight = keywordIdf(keyword, set);
    unionWeight += weight;
    if (left.includes(keyword) && rightSet.has(keyword)) {
      intersectionWeight += weight;
      shared.push(keyword);
    }
  }

  shared = shared.sort(
    (a, b) => keywordIdf(b, set) - keywordIdf(a, set) || a.localeCompare(b)
  );

  return {
    overlap: unionWeight > 0 ? intersectionWeight / unionWeight : 0,
    shared: shared.slice(0, 6),
  };
}

function keywordIdf(keyword: string, set: TopicRelationProfileSet): number {
  const df = set.keywordDf.get(keyword) ?? 0;
  return Math.log((set.maxDf + 1) / (df + 1)) + 1;
}

function uniqueKeywords(keywords: readonly string[]): string[] {
  const out: string[] = [];
  for (const keyword of keywords) {
    const normalized = keyword.trim().toLowerCase();
    if (!normalized || out.includes(normalized)) continue;
    out.push(normalized);
  }
  return out;
}

function normalizeInPlace(vector: Float32Array): void {
  let sum = 0;
  for (let i = 0; i < vector.length; i += 1) sum += vector[i] * vector[i];
  const norm = Math.sqrt(sum);
  if (norm === 0) return;
  for (let i = 0; i < vector.length; i += 1) vector[i] /= norm;
}

function hasPositiveNorm(vector: Float32Array): boolean {
  for (let i = 0; i < vector.length; i += 1) {
    if (vector[i] !== 0) return true;
  }
  return false;
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}
