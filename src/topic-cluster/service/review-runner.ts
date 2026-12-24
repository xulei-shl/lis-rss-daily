/**
 * 深度综述编排（单个主题）。
 *
 * 增量纪律：
 *   - 成员集合未变且 input_hash 一致 → 跳过；
 *   - 成员只增/小幅变化（Jaccard ≥ 0.5）→ 续写同一行，把旧摘要与新增文献交给模型；
 *   - 明显变化 → 旧行 superseded，新建；
 *   - 失败不改写旧内容，保留 review_dirty 下轮重试。
 *
 * 调用频率由 review_dirty 决定，只有入链/回捞/整合后的主题才会重算。
 */

import { createHash } from 'node:crypto';
import { logger } from '../../logger.js';
import { resolvePromptFingerprint } from '../../api/system-prompts.js';
import { CLUSTER_CONFIG, CLUSTER_LIMITS } from '../config.js';
import { shortHash } from '../domain/hash.js';
import { centroidOf, vectorToBlob } from '../domain/vector.js';
import { synthesizeDeepReview, type DeepReview } from '../llm/review.js';
import { synthesizeSubtopicGaps } from '../llm/subtopic-gaps.js';
import { getTopicById, clearReviewDirty } from '../repo/topics.js';
import {
  listActiveGapsByTopic,
  listActiveSubtopicGaps,
  replaceSubtopicGaps,
  supersedeSubtopicGaps,
  type GapWriteRow,
} from '../repo/gaps.js';
import {
  getReviewByKey,
  insertReview,
  listActiveReviewsByTopic,
  setReviewGapsInputHash,
  supersedeReview,
  updateReview,
} from '../repo/reviews.js';
import { getArticleBriefs } from '../source.js';
import { mapWithConcurrency } from '../util/pool.js';
import { shouldReuseSubtopicGaps } from './gap-cache.js';
import { listTopicMetrics } from '../repo/metrics.js';
import { loadTopicMembers } from './member-view.js';
import { buildMatrix } from './matrix.js';
import { buildTopicReviewContext, renderTopicContextForSubtopic } from './topic-context.js';
import { buildReviewGroupsFromSubtopics, type ReviewGroup } from './review-builder.js';
import { ensureActiveSubtopicPartition } from './partition-builder.js';
import { clearSubtopicReviewDirtyIfRevision } from '../repo/subtopics.js';

const log = logger.child({ module: 'topic-cluster/review-runner' });

export interface TopicReviewRunResult {
  topicId: number;
  status: 'ok' | 'partial' | 'failed' | 'skipped';
  groups: number;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  gapsGenerated?: number;
  error: string | null;
}

export interface RunTopicReviewsOptions {
  force?: boolean;
}

export async function runTopicReviews(
  topicId: number,
  options: RunTopicReviewsOptions = {}
): Promise<TopicReviewRunResult> {
  const topic = await getTopicById(topicId);
  if (!topic) {
    return {
      topicId,
      status: 'failed',
      groups: 0,
      created: 0,
      updated: 0,
      skipped: 0,
      failed: 1,
      error: '主题不存在',
    };
  }

  const { members } = await loadTopicMembers(topicId);
  const briefs = await getArticleBriefs(members.map((member) => member.articleId));
  // 权威分区是综述的唯一分组来源；缺失时按规则初始化（零 LLM）。
  const partitionContext = await ensureActiveSubtopicPartition(topicId, members);
  const snapshotPartitionId = partitionContext?.partition.id ?? null;
  const snapshotRevision = partitionContext?.partition.revision ?? 0;
  const nonResidualKeys = (partitionContext?.subtopics ?? [])
    .filter((item) => !item.isResidual)
    .map((item) => item.subtopicKey);
  const [metricRows, activeGaps] = await Promise.all([
    listTopicMetrics(topicId),
    listActiveGapsByTopic(topicId),
  ]);
  const topicMatrix = buildMatrix(
    members.map((member) => ({
      articleId: member.articleId,
      methodKeys: member.methodKeys,
      objectKeys: member.objectKeys,
    })),
    { minCount: CLUSTER_LIMITS.matrixMinCount, maxHoles: 12 }
  );
  const topicContext = buildTopicReviewContext({
    metrics: metricRows,
    gaps: activeGaps,
    matrix: topicMatrix,
  });
  const groups = buildReviewGroupsFromSubtopics(
    partitionContext?.subtopics ?? [],
    members,
    briefs,
    { topicMatrix }
  );
  const existing = await listActiveReviewsByTopic(topicId);

  if (groups.length === 0) {
    // 主题缩小到不足以综述：旧综述与子课题级空白不再代表当前成员，置为 superseded。
    for (const review of existing) await supersedeReview(review.id, null);
    await supersedeSubtopicGaps(topicId);
    if (partitionContext) {
      await clearSubtopicReviewDirtyIfRevision({
        topicId,
        partitionId: partitionContext.partition.id,
        expectedRevision: snapshotRevision,
        cleanKeys: nonResidualKeys,
      });
    } else {
      await clearReviewDirty(topicId, new Date().toISOString());
    }
    return {
      topicId,
      status: 'skipped',
      groups: 0,
      created: 0,
      updated: 0,
      skipped: 0,
      failed: 0,
      gapsGenerated: 0,
      error: null,
    };
  }

  const keywords = parseKeywords(topic.keywords);
  const vectorById = new Map(members.map((member) => [member.articleId, member.vector]));
  const memberById = new Map(members.map((member) => [member.articleId, member]));
  const [reviewPromptFingerprint, subtopicGapsPromptFingerprint] = await Promise.all([
    resolvePromptFingerprint(topic.user_id, 'cluster_deep_review'),
    resolvePromptFingerprint(topic.user_id, 'cluster_subtopic_gaps'),
  ]);
  // 权威分区下 review_key 由 subtopic_key 派生，精确匹配即可；
  // 历史上按 Jaccard 续写的旧行不再复用，统一 superseded 后按规范 key 重建。
  const existingByKey = new Map(existing.map((review) => [review.review_key, review]));
  const matchedIds = new Set<number>();
  const assignments = groups.map((group) => {
    const match = existingByKey.get(group.key) ?? null;
    if (match) matchedIds.add(match.id);
    return { group, match };
  });

  const obsoleteReviews = existing.filter((review) => !matchedIds.has(review.id));
  for (const review of obsoleteReviews) {
    await supersedeReview(review.id, null);
  }
  if (obsoleteReviews.length > 0) {
    await supersedeSubtopicGaps(
      topicId,
      obsoleteReviews.map((review) => review.review_key)
    );
  }

  const outcomes = await mapWithConcurrency(
    assignments,
    CLUSTER_CONFIG.llmConcurrency,
    async ({ group, match }) => {
      const effectiveSubtopicKey = group.subtopicKey;
      const reviewContextText = renderTopicContextForSubtopic(topicContext, {
        selfSubtopicKey: effectiveSubtopicKey,
        includeOtherSubtopicGaps: false,
      });
      const gapContextText = renderTopicContextForSubtopic(topicContext, {
        selfSubtopicKey: effectiveSubtopicKey,
        includeOtherSubtopicGaps: true,
      });
      const reviewInputHash = computeReviewHash({
        topicId,
        topicName: topic.name,
        group,
        promptFingerprint: reviewPromptFingerprint,
        context: reviewContextText,
      });

      let reviewAction: 'created' | 'updated' | 'skipped' = 'skipped';
      let reviewId: number | null = match ? match.id : null;
      let cachedGapsHash: string | null = match?.gaps_input_hash ?? null;
      let deepReview: DeepReview | null =
        match && !options.force && match.input_hash === reviewInputHash && match.status === 'ok'
          ? parseStoredReview(match.review_json)
          : null;

      if (!deepReview) {
        const previous = match
          ? { title: match.title, abstract: match.abstract }
          : null;
        const previousMemberIds = match ? parseIdArray(match.member_ids_json) : [];
        const newArticleIds = match
          ? group.memberIds.filter((id) => !previousMemberIds.includes(id))
          : group.memberIds;

        const evidenceById = new Map(group.evidence.map((pack) => [pack.articleId, pack]));
        const allowedArticleIds = new Set(group.evidence.map((pack) => pack.articleId));

        try {
          deepReview = await synthesizeDeepReview({
            userId: topic.user_id,
            topicName: topic.name,
            topicKeywords: keywords,
            groupStats: [group.statsText, reviewContextText].filter(Boolean).join('\n\n'),
            evidence: group.evidence,
            previousReview: previous,
            newArticleIds,
            allowedArticleIds,
            evidenceByArticleId: evidenceById,
          });

          const row = {
            userId: topic.user_id,
            setVersion: topic.set_version,
            topicId,
            partitionId: snapshotPartitionId,
            subtopicKey: effectiveSubtopicKey,
            title: deepReview.title,
            abstract: deepReview.abstract,
            reviewJson: JSON.stringify(deepReview),
            memberIds: group.memberIds,
            representativeIds: group.representativeIds,
            centroid: vectorToBlob(group.centroid),
            centroidDim: group.centroid.length,
            inputHash: reviewInputHash,
            linkedCount: group.memberIds.length,
            status: 'ok' as const,
            supersedesId: match?.supersedes_id ?? null,
          };

          if (match) {
            await updateReview(match.id, { ...row, version: match.version + 1 });
            reviewAction = 'updated';
          } else {
            // 同一锚点的旧行可能已被 superseded：复活它，避免 UNIQUE(topic_id, review_key) 冲突。
            const duplicate = await getReviewByKey(topicId, group.key);
            if (duplicate) {
              await updateReview(duplicate.id, {
                ...row,
                supersedesId: null,
                version: duplicate.version + 1,
              });
              reviewAction = 'updated';
              reviewId = duplicate.id;
              cachedGapsHash = duplicate.gaps_input_hash ?? null;
            } else {
              reviewId = await insertReview({ ...row, reviewKey: group.key });
              reviewAction = 'created';
              cachedGapsHash = null;
            }
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          log.warn(
            { topicId, group: group.key, error: message },
            '深度综述生成失败，保留旧内容并等待下一轮重试'
          );
          return {
            action: 'failed' as const,
            subtopicKey: effectiveSubtopicKey,
            gapsGenerated: 0,
            error: message,
          };
        }
      }

      // 第二步：对该子课题独立调用一次 LLM 生成结构化研究空白（复用子课题级缓存）
      // 空数组也是合法结果：必须结合综述行上的 gaps_input_hash 判断命中，否则会反复调用 LLM。
      const gapsInputHash = computeSubtopicGapHash({
        topicId,
        topicName: topic.name,
        subtopicKey: effectiveSubtopicKey,
        group,
        promptFingerprint: subtopicGapsPromptFingerprint,
        context: gapContextText,
        reviewFingerprint: hashReviewContent(deepReview),
      });
      const existingGaps = await listActiveSubtopicGaps(topicId, effectiveSubtopicKey);
      const gapsHit = shouldReuseSubtopicGaps({
        force: options.force === true,
        cachedHash: cachedGapsHash,
        inputHash: gapsInputHash,
        existingHashes: existingGaps.map((gap) => gap.source_analysis_hash),
      });

      if (gapsHit) {
        return {
          action: reviewAction,
          subtopicKey: effectiveSubtopicKey,
          gapsGenerated: 0,
          error: null,
        };
      }

      try {
        const reviewContext = [
          `标题：${deepReview.title}`,
          deepReview.abstract ? `摘要：${deepReview.abstract}` : '',
          deepReview.sections.debates?.text ? `已有分歧：${deepReview.sections.debates.text}` : '',
          deepReview.sections.limitations?.text
            ? `综述指出的局限：${deepReview.sections.limitations.text}`
            : '',
        ]
          .filter(Boolean)
          .join('\n');

        // 白名单与规范词表只取实际展示给模型的成员（受字符预算裁剪），
        // 避免模型引用未出现在 MEMBERS_JSON 中的文献或词条。
        const allowedArticleIds = new Set(
          group.gapMembers.map((member) => member.articleId)
        );
        const allowedMethods = new Set<string>();
        const allowedObjects = new Set<string>();
        for (const item of group.gapMembers) {
          const member = memberById.get(item.articleId);
          if (!member) continue;
          for (const key of member.methodKeys) allowedMethods.add(key);
          for (const key of member.objectKeys) allowedObjects.add(key);
        }

        const gapItems = await synthesizeSubtopicGaps({
          userId: topic.user_id,
          topicName: topic.name,
          topicKeywords: keywords,
          subtopicStats: [group.gapStatsText, gapContextText].filter(Boolean).join('\n\n'),
          reviewContext,
          members: group.gapMembers,
          allowedArticleIds,
          allowedMethods,
          allowedObjects,
        });

        const gapRows: GapWriteRow[] = gapItems.map((item) => {
          const vectors = item.evidenceArticleIds
            .map((id) => vectorById.get(id))
            .filter((vector): vector is Float32Array => Boolean(vector));
          const embedding = vectors.length > 0 ? centroidOf(vectors) : group.centroid;
          return {
            userId: topic.user_id,
            setVersion: topic.set_version,
            topicId,
            gapKey: `sg-${shortHash(`${effectiveSubtopicKey}|${normalizeGap(item.gap)}`, 10)}`,
            subtopicKey: effectiveSubtopicKey,
            scope: 'subtopic',
            gap: item.gap,
            basis: item.basisType,
            method: item.method,
            object: item.object,
            evidenceIds: item.evidenceArticleIds,
            embedding: embedding ? vectorToBlob(embedding) : null,
            embeddingDim: embedding ? embedding.length : null,
            sourceAnalysisHash: gapsInputHash,
          };
        });

        await replaceSubtopicGaps(topicId, effectiveSubtopicKey, gapRows);
        if (reviewId !== null) {
          await setReviewGapsInputHash(reviewId, gapsInputHash);
        }
        return {
          action: reviewAction,
          subtopicKey: effectiveSubtopicKey,
          gapsGenerated: gapRows.length,
          error: null,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log.warn(
          { topicId, group: group.key, subtopicKey: effectiveSubtopicKey, error: message },
          '子主题独立研究空白生成失败，保留旧空白并等待下一轮重试'
        );
        return {
          action: 'failed' as const,
          subtopicKey: effectiveSubtopicKey,
          gapsGenerated: 0,
          error: message,
        };
      }
    }
  );

  let created = 0;
  let updated = 0;
  let skipped = 0;
  let failed = 0;
  let gapsGenerated = 0;
  let lastError: string | null = null;
  // 规模不足 reviewMinMembers 的子主题不生成综述，也视为无需清理的干净子主题，
  // 否则其历史 review_dirty 会永久阻塞主题级脏标记。
  const reviewableKeys = new Set(groups.map((group) => group.subtopicKey));
  const cleanKeys: string[] = nonResidualKeys.filter((key) => !reviewableKeys.has(key));

  for (const outcome of outcomes) {
    gapsGenerated += outcome.gapsGenerated;
    if (outcome.action === 'created') {
      created += 1;
      cleanKeys.push(outcome.subtopicKey);
    } else if (outcome.action === 'updated') {
      updated += 1;
      cleanKeys.push(outcome.subtopicKey);
    } else if (outcome.action === 'skipped') {
      skipped += 1;
      cleanKeys.push(outcome.subtopicKey);
    } else {
      failed += 1;
      lastError = outcome.error;
    }
  }

  // 快照隔离：若综述期间日增量已修改分区（revision 变化），本轮结果不清理任何脏标记，
  // 保留给下一轮按最新成员重算，避免旧结果覆盖新修订。
  let revisionMatched = true;
  if (partitionContext) {
    const cleared = await clearSubtopicReviewDirtyIfRevision({
      topicId,
      partitionId: partitionContext.partition.id,
      expectedRevision: snapshotRevision,
      cleanKeys,
    });
    revisionMatched = cleared.revisionMatched;
  } else if (failed === 0) {
    await clearReviewDirty(topicId, new Date().toISOString());
  }

  if (!revisionMatched) {
    return {
      topicId,
      status: 'partial',
      groups: groups.length,
      created,
      updated,
      skipped,
      failed,
      gapsGenerated,
      error: '子主题分区在综述期间已更新，本轮结果按旧修订写入，等待下一轮重算',
    };
  }

  return {
    topicId,
    status: failed === 0 ? 'ok' : failed === groups.length ? 'failed' : 'partial',
    groups: groups.length,
    created,
    updated,
    skipped,
    failed,
    gapsGenerated,
    error: lastError,
  };
}

export function hashReviewContent(review: DeepReview): string {
  return createHash('sha256').update(JSON.stringify(review), 'utf8').digest('hex');
}

export function computeReviewHash(input: {
  topicId: number;
  topicName: string;
  group: Pick<ReviewGroup, 'memberIds' | 'representativeIds' | 'facetSignature'> & {
    subtopicKey?: string;
    label?: string;
  };
  promptFingerprint: string;
  /** 注入综述的主题级上下文（全主题矩阵/时效/主题级空白） */
  context?: string;
}): string {
  const hash = createHash('sha256');
  hash.update(
    `review:v4|topic:${input.topicId}|name:${input.topicName}|facet:${CLUSTER_CONFIG.facetContractVersion}|prompt:${input.promptFingerprint}`
  );
  if (input.group.subtopicKey) hash.update(`|sub:${input.group.subtopicKey}`);
  if (input.group.label) hash.update(`|label:${input.group.label}`);
  hash.update(`|members:${input.group.memberIds.join(',')}`);
  hash.update(`|reps:${input.group.representativeIds.join(',')}`);
  hash.update(`|facets:${input.group.facetSignature}`);
  if (input.context) hash.update(`|context:${input.context}`);
  return hash.digest('hex');
}

export function computeSubtopicGapHash(input: {
  topicId: number;
  topicName: string;
  subtopicKey: string;
  group: Pick<ReviewGroup, 'memberIds' | 'facetSignature'>;
  promptFingerprint: string;
  /** 注入子课题空白生成的主题级上下文（含其他分面空白摘要） */
  context?: string;
  /** 深度综述内容指纹：综述内容变化必须触发空白重算 */
  reviewFingerprint?: string;
}): string {
  const hash = createHash('sha256');
  hash.update(
    `subtopic-gaps:v3|topic:${input.topicId}|name:${input.topicName}|sub:${input.subtopicKey}|facet:${CLUSTER_CONFIG.facetContractVersion}|prompt:${input.promptFingerprint}`
  );
  hash.update(`|members:${input.group.memberIds.join(',')}`);
  hash.update(`|facets:${input.group.facetSignature}`);
  if (input.reviewFingerprint) hash.update(`|review:${input.reviewFingerprint}`);
  if (input.context) hash.update(`|context:${input.context}`);
  return hash.digest('hex');
}

function parseStoredReview(raw: string): DeepReview | null {
  try {
    const parsed = JSON.parse(raw) as DeepReview;
    return parsed && typeof parsed === 'object' && parsed.sections ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeGap(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, '');
}

function parseKeywords(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
  } catch {
    return [String(raw)];
  }
}

function parseIdArray(raw: string | null | undefined): number[] {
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

export { parseIdArray as parseReviewIdArray };
