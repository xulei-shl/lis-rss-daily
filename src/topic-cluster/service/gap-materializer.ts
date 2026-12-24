/**
 * 研究空白物化：把阶段 B 产出的 gaps 写成 cluster_topic_gaps 行。
 *
 * 为什么需要物化：
 *   - 主题内二次聚类需要稳定 id 与向量，不能反复从 analysis_json 反序列化；
 *   - 洞察报告需要回链到具体空白，JSON 内联数组没有稳定身份。
 *
 * 向量复用证据文献的切面向量质心，不额外调用 embedding 模型。
 */

import type { AnalysisGap } from '../llm/analysis.js';
import { CLUSTER_CONFIG } from '../config.js';
import { shortHash } from '../domain/hash.js';
import { blobToVector, centroidOf, dotNormalized, vectorToBlob } from '../domain/vector.js';
import { listFacetsByArticleIds } from '../repo/facets.js';
import {
  listActiveTopicScopeGaps,
  replaceTopicGaps,
  type GapWriteRow,
} from '../repo/gaps.js';
import { listActiveReviewsByTopic } from '../repo/reviews.js';
import type { TopicMemberView } from './member-view.js';
import { partitionReviewGroups, resolveSubtopicTargets } from './review-builder.js';
import { ensureActiveSubtopicPartition } from './partition-builder.js';

export interface MaterializeGapsInput {
  userId: number;
  setVersion: number;
  topicId: number;
  gaps: AnalysisGap[];
  members: TopicMemberView[];
  topicCentroid: Float32Array | null;
  sourceAnalysisHash: string;
}

export interface GapSyncResult {
  ok: boolean;
  /** 是否因检测到 active 行与当前分析不同步而重新执行了物化 */
  retried: boolean;
  error: string | null;
}

/**
 * 判断物化表的 active topic 级空白是否与当前分析结果同步。
 *
 * - 当前结果有空白：至少存在 active 行，且全部行都来自同一分析指纹；
 *   （相同文本去重会合并行，不能用行数严格等于 gaps.length）
 * - 当前结果为空：必须没有任何 active topic 级行（上次可能失败而残留旧行）
 */
export function areTopicGapsMaterialized(
  rows: ReadonlyArray<{ source_analysis_hash: string }>,
  expectedHash: string,
  expectedGapCount: number
): boolean {
  if (expectedGapCount === 0) return rows.length === 0;
  return rows.length > 0 && rows.every((row) => row.source_analysis_hash === expectedHash);
}

/**
 * 确保空白物化与已缓存/新产出的分析同步；不同步时重试物化。
 *
 * 用于两个入口：
 *   1. 阶段 B 成功后首次物化；
 *   2. 早退命中分析缓存时校验上次物化是否成功（失败不再永久沉默）。
 */
export async function ensureTopicGapsMaterialized(
  input: MaterializeGapsInput
): Promise<GapSyncResult> {
  const active = await listActiveTopicScopeGaps(input.topicId);
  if (areTopicGapsMaterialized(active, input.sourceAnalysisHash, input.gaps.length)) {
    return { ok: true, retried: false, error: null };
  }
  try {
    await materializeTopicGaps(input);
    return { ok: true, retried: true, error: null };
  } catch (error) {
    return {
      ok: false,
      retried: true,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function materializeTopicGaps(input: MaterializeGapsInput): Promise<number> {
  if (input.gaps.length === 0) {
    await replaceTopicGaps(input.topicId, []);
    return 0;
  }

  const evidenceIds = [...new Set(input.gaps.flatMap((gap) => gap.evidenceArticleIds))];
  const facets = await listFacetsByArticleIds(evidenceIds);
  const vectorById = new Map<number, Float32Array>();
  for (const member of input.members) vectorById.set(member.articleId, member.vector);

  for (const facet of facets) {
    if (!vectorById.has(facet.article_id)) {
      vectorById.set(facet.article_id, blobToVector(facet.embedding));
    }
  }

  // 优先消费权威子主题分区（与深度综述、研究脉络同一份分类，key 天然对齐）。
  // 仅在无主题/无分区的历史脚本场景回退到旧规则划分，避免破坏既有集成测试。
  const partitionContext = await ensureActiveSubtopicPartition(input.topicId, input.members);
  let subtopicMemberSets: Array<{
    key: string;
    centroid: Float32Array;
    memberIds: Set<number>;
  }>;
  if (partitionContext && partitionContext.subtopics.length > 0) {
    subtopicMemberSets = partitionContext.subtopics
      .filter((item) => !item.isResidual)
      .map((item) => ({
        key: item.subtopicKey,
        centroid: item.centroid,
        memberIds: new Set(item.memberIds),
      }));
  } else {
    const partitions = partitionReviewGroups(input.members);
    const existingReviews =
      partitions.length > 0 ? await listActiveReviewsByTopic(input.topicId) : [];
    subtopicMemberSets = resolveSubtopicTargets(partitions, existingReviews).map(
      (target) => ({
        key: target.key,
        centroid: target.centroid,
        memberIds: new Set(target.memberIds),
      })
    );
  }

  const rows: GapWriteRow[] = input.gaps.map((gap) => {
    const vectors = gap.evidenceArticleIds
      .map((id) => vectorById.get(id))
      .filter((vector): vector is Float32Array => Boolean(vector));
    const embedding =
      vectors.length > 0
        ? centroidOf(vectors)
        : input.topicCentroid;
    const gapKey = `gp-${shortHash(normalizeGap(gap.gap), 10)}`;

    // 确定所属子课题分面（优先依据证据文献包含数，次之依据质心相似度）
    let assignedSubtopicKey: string | null = null;
    let maxEvidenceMatch = 0;

    for (const sub of subtopicMemberSets) {
      let matchCount = 0;
      for (const id of gap.evidenceArticleIds) {
        if (sub.memberIds.has(id)) matchCount += 1;
      }
      if (matchCount > maxEvidenceMatch) {
        maxEvidenceMatch = matchCount;
        assignedSubtopicKey = sub.key;
      }
    }

    if (!assignedSubtopicKey && embedding && subtopicMemberSets.length > 0) {
      let bestSim = -Infinity;
      let bestKey: string | null = null;
      for (const sub of subtopicMemberSets) {
        const sim = dotNormalized(embedding, sub.centroid);
        if (sim > bestSim) {
          bestSim = sim;
          bestKey = sub.key;
        }
      }
      if (bestSim >= CLUSTER_CONFIG.subtopicThreshold) {
        assignedSubtopicKey = bestKey;
      }
    }

    return {
      userId: input.userId,
      setVersion: input.setVersion,
      topicId: input.topicId,
      gapKey,
      subtopicKey: assignedSubtopicKey,
      scope: 'topic',
      gap: gap.gap,
      basis: gap.basis,
      method: gap.method ?? null,
      object: gap.object ?? null,
      evidenceScope: gap.evidenceScope === 'adjacent' ? 'adjacent' : 'topic',
      adjacentTopicId: gap.adjacentTopicId ?? null,
      adjacentTopicName: gap.adjacentTopicName ?? null,
      evidenceIds: gap.evidenceArticleIds,
      embedding: embedding ? vectorToBlob(embedding) : null,
      embeddingDim: embedding ? embedding.length : null,
      sourceAnalysisHash: input.sourceAnalysisHash,
    };
  });

  await replaceTopicGaps(input.topicId, rows);
  return rows.length;
}

function normalizeGap(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, '');
}
