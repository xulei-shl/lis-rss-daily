/**
 * 深度综述的规则层（零 token）：1:1 对齐二次聚类子课题分面 + 证据包。
 *
 * 重构说明（方案 v3.0）：
 *   - 废除原“合并多个角度”的再次聚类逻辑，确保 cluster_topic_reviews 与二级聚类
 *     划分出的子课题（SubtopicGroup）1:1 严格对齐；
 *   - 每个子课题生成一篇深度综述，并直接挂载本子课题内部的研究局限与空白；
 *   - 保持确定性与高内聚，彻底避免文献在综述与脉络间落到不同子域。
 *
 * LLM 不参与分群：簇、代表文献与证据白名单都由规则先行确定，模型只负责写作。
 */

import { CLUSTER_CONFIG, CLUSTER_LIMITS } from '../config.js';
import { groupSubtopics, type ChainItem } from '../domain/chaining.js';
import { shortHash } from '../domain/hash.js';
import { dotNormalized } from '../domain/vector.js';
import type { SubtopicMemberFacetInput } from '../llm/subtopic-gaps.js';
import type { ArticleBrief } from '../source.js';
import type { EvidencePack } from './analysis-payload.js';
import { buildMatrix, renderMatrixSummary, type MatrixResult } from './matrix.js';
import type { TopicMemberView } from './member-view.js';

export interface ReviewGroup {
  /** 稳定身份（与 subtopicKey 严格对齐） */
  key: string;
  subtopicKey: string;
  /** 权威子主题规范短标签（来自分区，不由综述自行命名） */
  label?: string;
  memberIds: number[];
  representativeIds: number[];
  /** 已归一化的群质心，供洞察层二次聚类 */
  centroid: Float32Array;
  evidence: EvidencePack[];
  statsText: string;
  /** 供子主题独立空白分析使用的局部统计与矩阵分布 */
  gapStatsText: string;
  /** 供子主题独立空白分析使用的全量成员轻量切面 */
  gapMembers: SubtopicMemberFacetInput[];
  /** 全成员切面签名，用于增量重算判定（非代表成员变化也要触发） */
  facetSignature: string;
}

const MAX_SUMMARY_CHARS = 800;

export interface SubtopicPartition {
  /** 综述稳定身份（带 rv- 前缀） */
  key: string;
  /** 子课题原始 key（回退整主题综述时可能自带 rv-） */
  subtopicKey: string;
  /** 子课题成员（保持二次聚类输出顺序，facetSignature 依赖该顺序） */
  members: TopicMemberView[];
  /** 升序成员 id，用于匹配与哈希 */
  memberIds: number[];
  centroid: Float32Array;
}

export interface ReviewMatchCandidate {
  id: number;
  review_key: string;
  member_ids_json: string | null;
}

export interface SubtopicGapTarget {
  /** 与深度综述 review_key 对齐后的子课题归属 key（无 rv- 前缀） */
  key: string;
  memberIds: number[];
  centroid: Float32Array;
}

export interface BuildReviewGroupsOptions {
  /** 主题级全局矩阵；注入子课题统计供小样本局部对比 */
  topicMatrix?: MatrixResult | null;
  /** 权威子主题规范标签 */
  label?: string;
  isResidual?: boolean;
}

export function buildReviewGroups(
  members: TopicMemberView[],
  briefs: Map<number, ArticleBrief>,
  options: BuildReviewGroupsOptions = {}
): ReviewGroup[] {
  return partitionReviewGroups(members).map((partition) =>
    buildGroup(partition, briefs, options)
  );
}

export interface ReviewSubtopicInput {
  subtopicKey: string;
  label: string;
  memberIds: number[];
  centroid: Float32Array;
  isResidual?: boolean;
}

/**
 * 权威分区 → 深度综述分组（1:1 对齐，不再二次聚类）。
 * 残差子主题（未归类新文献）不生成深度综述；其余子主题成员数达标即生成。
 */
export function buildReviewGroupsFromSubtopics(
  subtopics: readonly ReviewSubtopicInput[],
  members: TopicMemberView[],
  briefs: Map<number, ArticleBrief>,
  options: BuildReviewGroupsOptions = {}
): ReviewGroup[] {
  const memberMap = new Map(members.map((member) => [member.articleId, member]));
  const partitions: SubtopicPartition[] = [];
  const metaByKey = new Map<string, { label: string; isResidual: boolean }>();

  for (const subtopic of subtopics) {
    if (subtopic.isResidual) continue;
    const groupMembers = subtopic.memberIds
      .map((id) => memberMap.get(id))
      .filter((member): member is TopicMemberView => Boolean(member));
    if (groupMembers.length < CLUSTER_LIMITS.reviewMinMembers) continue;
    const centroid =
      subtopic.centroid && subtopic.centroid.length > 0
        ? subtopic.centroid
        : centroidOf(groupMembers.map((member) => member.vector));
    const partition = buildPartition(groupMembers, centroid, subtopic.subtopicKey);
    partitions.push(partition);
    metaByKey.set(partition.key, { label: subtopic.label, isResidual: false });
  }

  return partitions
    .sort((a, b) => b.memberIds.length - a.memberIds.length || a.key.localeCompare(b.key))
    .slice(0, CLUSTER_LIMITS.maxSubtopics)
    .map((partition) =>
      buildGroup(partition, briefs, {
        ...options,
        ...(metaByKey.get(partition.key) ?? { label: partition.subtopicKey }),
      })
    );
}

/**
 * 规则层子课题划分（零 token）：深度综述与主题级空白归属共用同一份划分，
 * 避免两处各自调用 groupSubtopics 导致 subtopic_key 漂移。
 */
export function partitionReviewGroups(members: TopicMemberView[]): SubtopicPartition[] {
  if (members.length < CLUSTER_LIMITS.reviewMinMembers) return [];

  // 1:1 严格对齐主题内二级聚类划分出的子课题分面
  const subtopics = groupSubtopics(
    members.map(toChainItem),
    CLUSTER_CONFIG.subtopicThreshold,
    { maxSubtopics: CLUSTER_LIMITS.maxSubtopics }
  );

  const memberMap = new Map(members.map((member) => [member.articleId, member]));
  const partitions: SubtopicPartition[] = [];

  for (const subtopic of subtopics) {
    const groupMembers = subtopic.members
      .map((item) => memberMap.get(item.articleId))
      .filter((member): member is TopicMemberView => Boolean(member));

    if (groupMembers.length < CLUSTER_LIMITS.reviewMinMembers) continue;

    partitions.push(buildPartition(groupMembers, subtopic.centroid, subtopic.subtopicKey));
  }

  // 低于阈值导致一簇都聚不出时，退化为「整主题一篇综述」，
  // 而不是让中等规模主题完全没有深度综述。
  if (partitions.length === 0) {
    const centroid = centroidOf(members.map((member) => member.vector));
    partitions.push(buildPartition(members, centroid));
  }

  return partitions
    .sort((a, b) => b.memberIds.length - a.memberIds.length || a.key.localeCompare(b.key))
    .slice(0, CLUSTER_LIMITS.maxSubtopics);
}

/**
 * 把本轮规则划分映射到已有综述行的稳定 review_key。
 *
 * 与 review-runner 使用同一套匹配函数与顺序，因此分析阶段写入的 subtopic_key
 * 与稍后综述阶段使用的 effectiveSubtopicKey 保持一致。
 */
export function resolveSubtopicTargets(
  partitions: readonly SubtopicPartition[],
  existingReviews: readonly ReviewMatchCandidate[]
): SubtopicGapTarget[] {
  const used = new Set<number>();
  return partitions.map((partition) => {
    const match = matchExistingReview(partition.memberIds, existingReviews, used);
    if (match) used.add(match.id);
    return {
      key: match ? match.review_key.replace(/^rv-/, '') : partition.subtopicKey,
      memberIds: partition.memberIds,
      centroid: partition.centroid,
    };
  });
}

export function matchExistingReview<T extends { id: number; member_ids_json: string | null }>(
  memberIds: readonly number[],
  existing: readonly T[],
  used: ReadonlySet<number>
): T | null {
  let best: T | null = null;
  let bestScore = 0;

  for (const review of existing) {
    if (used.has(review.id)) continue;
    const existingIds = parseMemberIdArray(review.member_ids_json);
    const score = jaccard(memberIds, existingIds);
    if (score > bestScore) {
      bestScore = score;
      best = review;
    }
  }

  if (!best || bestScore < 0.5) return null;

  // 只增成员时允许更低阈值续写；整体替换/分裂时要求更严格的 0.6。
  const existingIds = parseMemberIdArray(best.member_ids_json);
  if (isSubset(existingIds, memberIds) && bestScore >= 0.5) return best;
  return bestScore >= 0.6 ? best : null;
}

function toChainItem(member: TopicMemberView): ChainItem {
  return {
    articleId: member.articleId,
    vector: member.vector,
    eventDate: member.eventDate,
    precision: member.precision,
    methodKeys: member.methodKeys,
    objectKeys: member.objectKeys,
  };
}

function buildPartition(
  members: TopicMemberView[],
  centroid: Float32Array,
  subtopicKey?: string
): SubtopicPartition {
  const scored = [...members].sort(
    (a, b) =>
      dotNormalized(b.vector, centroid) - dotNormalized(a.vector, centroid) ||
      a.articleId - b.articleId
  );
  const core = scored.slice(
    0,
    Math.min(CLUSTER_LIMITS.reviewEvidenceCap - 2, scored.length)
  );
  const anchor = core
    .slice(0, 3)
    .map((member) => member.articleId)
    .sort((a, b) => a - b);
  const key = subtopicKey
    ? (subtopicKey.startsWith('rv-') ? subtopicKey : `rv-${subtopicKey}`)
    : `rv-${shortHash(anchor.join(','), 10)}`;
  return {
    key,
    subtopicKey: subtopicKey ?? key,
    members,
    memberIds: members.map((member) => member.articleId).sort((a, b) => a - b),
    centroid,
  };
}

function parseMemberIdArray(raw: string | null | undefined): number[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.map((item) => Number(item)).filter((id) => Number.isFinite(id))
      : [];
  } catch {
    return [];
  }
}

function buildGroup(
  partition: SubtopicPartition,
  briefs: Map<number, ArticleBrief>,
  options: BuildReviewGroupsOptions = {}
): ReviewGroup {
  const { members, centroid, key, subtopicKey } = partition;
  const scored = [...members].sort(
    (a, b) =>
      dotNormalized(b.vector, centroid) - dotNormalized(a.vector, centroid) ||
      a.articleId - b.articleId
  );

  // 深度综述需要足够证据：核心取到证据上限减 2，剩余名额留给最新/异质文献。
  const core = scored.slice(
    0,
    Math.min(CLUSTER_LIMITS.reviewEvidenceCap - 2, scored.length)
  );
  const newest = [...members]
    .filter((member) => Boolean(member.eventDate))
    .sort((a, b) => (b.eventDate ?? '').localeCompare(a.eventDate ?? ''))[0];
  const outlier = scored[scored.length - 1];

  const selected = uniqueMembers([...core, ...(newest ? [newest] : []), ...(outlier ? [outlier] : [])])
    .slice(0, CLUSTER_LIMITS.reviewEvidenceCap);

  const evidence = selected.map((member) => toEvidencePack(member, briefs.get(member.articleId)));
  const statsText = renderGroupStats(members);
  const gapStatsText = renderSubtopicGapStats(members, statsText, options.topicMatrix);
  const gapMembers = buildGapMembers(
    scored,
    briefs,
    Math.floor(CLUSTER_CONFIG.reviewInputCharBudget * 0.7)
  );

  return {
    key,
    subtopicKey,
    ...(options.label ? { label: options.label } : {}),
    memberIds: partition.memberIds,
    representativeIds: selected.map((member) => member.articleId),
    centroid,
    evidence,
    statsText,
    gapStatsText,
    gapMembers,
    facetSignature: members
      .map(
        (member) =>
          `${member.articleId}:${member.facet.research_question}|${member.facet.method}|` +
          `${member.facet.study_object}|${member.facet.core_finding}|${member.facet.limitation ?? ''}`
      )
      .join('||'),
  };
}

function renderSubtopicGapStats(
  members: TopicMemberView[],
  baseStats: string,
  topicMatrix?: MatrixResult | null
): string {
  const matrix = buildMatrix(
    members.map((member) => ({
      articleId: member.articleId,
      methodKeys: member.methodKeys,
      objectKeys: member.objectKeys,
    })),
    { minCount: 2, maxHoles: 8 }
  );

  if (matrix.cells.length > 0 || matrix.holes.length > 0) {
    return `${baseStats}\n\n${renderMatrixSummary(matrix, 12, 8)}`;
  }

  const methods = formatTopKeyCounts(members.flatMap((member) => member.methodKeys), 8);
  const objects = formatTopKeyCounts(members.flatMap((member) => member.objectKeys), 8);
  const lines = [
    baseStats,
    `【方法频次（局部样本较少，未构成 ≥2 篇交叉矩阵）】${methods}`,
    `【对象频次】${objects}`,
  ];

  // 局部样本不足时，注入全主题矩阵中与本子课题方法/对象相关的切片。
  const sliceLines = renderTopicMatrixSlice(members, topicMatrix);
  if (sliceLines.length > 0) lines.push(...sliceLines);
  return lines.join('\n');
}

function renderTopicMatrixSlice(
  members: TopicMemberView[],
  topicMatrix?: MatrixResult | null
): string[] {
  if (!topicMatrix) return [];
  const localMethods = new Set(members.flatMap((member) => member.methodKeys));
  const localObjects = new Set(members.flatMap((member) => member.objectKeys));
  const relevant = (method: string, object: string) =>
    localMethods.has(method) || localObjects.has(object);

  const cells = topicMatrix.cells.filter((cell) => relevant(cell.method, cell.object)).slice(0, 6);
  const holes = topicMatrix.holes.filter((hole) => relevant(hole.method, hole.object)).slice(0, 6);
  if (cells.length === 0 && holes.length === 0) return [];

  const lines = ['【全主题矩阵切片（局部样本较少，供判断本子课题方法/对象在全主题的覆盖）】'];
  for (const cell of cells) {
    lines.push(`- 已有：${cell.method} × ${cell.object} → ${cell.count} 篇`);
  }
  for (const hole of holes) {
    lines.push(
      `- 全主题空缺：${hole.method} × ${hole.object}（方法 ${hole.methodCount} 篇，对象 ${hole.objectCount} 篇）`
    );
  }
  return lines;
}

function formatTopKeyCounts(keys: string[], limit: number): string {
  const counts = new Map<string, number>();
  for (const key of keys) {
    if (!key) continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  if (counts.size === 0) return '暂无规范词条';
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([key, count]) => `${key}（${count} 篇）`)
    .join('、');
}

export function buildGapMembers(
  scoredMembers: TopicMemberView[],
  briefs: Map<number, ArticleBrief>,
  charBudget: number
): SubtopicMemberFacetInput[] {
  const presets = [
    { title: 90, question: 100, finding: 120, limitation: 200 },
    { title: 60, question: 60, finding: 70, limitation: 140 },
    { title: 45, question: 45, finding: 50, limitation: 100 },
  ];

  for (const limits of presets) {
    const packed = scoredMembers.map((member) => toGapMember(member, briefs.get(member.articleId), limits));
    if (JSON.stringify(packed, null, 2).length <= charBudget) {
      return packed;
    }
  }

  // 极端长列表：优先保留有自陈局限的文献，再按质心代表性裁剪到预算内
  const compact = scoredMembers.map((member) =>
    toGapMember(member, briefs.get(member.articleId), presets[2])
  );
  const prioritized = [
    ...compact.filter((item) => Boolean(item.limitation)),
    ...compact.filter((item) => !item.limitation),
  ];
  const kept: SubtopicMemberFacetInput[] = [];
  let currentChars = 4;
  for (const item of prioritized) {
    const size = JSON.stringify(item).length + 4;
    // 严格尊重字符预算：不再强制塞满 6 条导致超预算（预算极小时允许返回 0 条）。
    if (currentChars + size > charBudget) break;
    kept.push(item);
    currentChars += size;
  }
  return kept;
}

function toGapMember(
  member: TopicMemberView,
  brief: ArticleBrief | undefined,
  limits: { title: number; question: number; finding: number; limitation: number }
): SubtopicMemberFacetInput {
  const year =
    brief?.publishedYear ??
    (member.eventDate ? Number(member.eventDate.slice(0, 4)) : null);
  return {
    articleId: member.articleId,
    title: truncate(brief?.title ?? '', limits.title),
    year: Number.isFinite(year ?? NaN) ? year : null,
    researchQuestion: truncate(member.facet.research_question, limits.question),
    method: truncate(member.facet.method, 50),
    studyObject: truncate(member.facet.study_object, 60),
    coreFinding: truncate(member.facet.core_finding, limits.finding),
    limitation: member.facet.limitation ? truncate(member.facet.limitation, limits.limitation) : null,
  };
}

function renderGroupStats(members: TopicMemberView[]): string {
  const methods = topCounts(members.map((member) => member.facet.method), 4);
  const objects = topCounts(members.map((member) => member.facet.study_object), 4);
  const dates = members
    .map((member) => member.eventDate)
    .filter((date): date is string => Boolean(date))
    .sort();

  return [
    `文献数：${members.length}`,
    dates.length > 0 ? `时间范围：${dates[0]} ~ ${dates[dates.length - 1]}` : '时间范围：未知',
    methods.length > 0 ? `主要方法：${methods.join('、')}` : '',
    objects.length > 0 ? `主要研究对象：${objects.join('、')}` : '',
  ]
    .filter(Boolean)
    .join('；');
}

function toEvidencePack(member: TopicMemberView, brief: ArticleBrief | undefined): EvidencePack {
  const year =
    brief?.publishedYear ??
    (member.eventDate ? Number(member.eventDate.slice(0, 4)) : null);
  return {
    articleId: member.articleId,
    title: truncate(brief?.title ?? '', 100),
    year: Number.isFinite(year ?? NaN) ? year : null,
    researchQuestion: truncate(member.facet.research_question, 140),
    method: truncate(member.facet.method, 60),
    studyObject: truncate(member.facet.study_object, 80),
    coreFinding: truncate(member.facet.core_finding, 140),
    limitation: member.facet.limitation ? truncate(member.facet.limitation, 120) : null,
    evidenceQuotes: (member.facet.evidence_quotes ?? []).slice(0, 2).map((quote) => truncate(quote, 140)),
    summaryExcerpt: truncate(brief?.aiSummary ?? '', MAX_SUMMARY_CHARS),
  };
}

/** 集合 Jaccard，用于增量匹配综述/报告身份 */
export function jaccard(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 && b.length === 0) return 1;
  const left = new Set(a);
  const right = new Set(b);
  let intersection = 0;
  for (const value of left) if (right.has(value)) intersection += 1;
  const union = left.size + right.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function isSubset(subset: readonly number[], superset: readonly number[]): boolean {
  const target = new Set(superset);
  return subset.every((value) => target.has(value));
}

function uniqueMembers(members: TopicMemberView[]): TopicMemberView[] {
  const seen = new Set<number>();
  const out: TopicMemberView[] = [];
  for (const member of members) {
    if (seen.has(member.articleId)) continue;
    seen.add(member.articleId);
    out.push(member);
  }
  return out;
}

function topCounts(values: string[], limit: number): string[] {
  const counts = new Map<string, number>();
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed) continue;
    counts.set(trimmed, (counts.get(trimmed) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([value]) => value);
}

function centroidOf(vectors: Float32Array[]): Float32Array {
  if (vectors.length === 0) return new Float32Array(0);
  const dim = vectors[0].length;
  const sum = new Float32Array(dim);
  for (const vector of vectors) {
    for (let i = 0; i < dim; i += 1) sum[i] += vector[i];
  }
  let norm = 0;
  for (let i = 0; i < dim; i += 1) {
    sum[i] /= vectors.length;
    norm += sum[i] * sum[i];
  }
  norm = Math.sqrt(norm);
  if (norm > 0) for (let i = 0; i < dim; i += 1) sum[i] /= norm;
  return sum;
}

function truncate(value: string, max: number): string {
  const trimmed = value.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}
