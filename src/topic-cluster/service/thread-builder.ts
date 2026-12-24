/**
 * 簇内脉络构建（规则先行，零 token）。
 *
 * 权威分区上线后，脉络不再自行分群：
 *   - 直接消费当前 active 分区中的子主题（含残差子主题）；
 *   - 每个子主题内部按时间串链，产出 linear / divergent；
 *   - 残差子主题强制 divergent，作为「新兴 / 未归类」展示，
 *     不再与 Tab 1 综述各自维护不同子主题集合。
 * LLM 只负责叙述回填（analysis-runner），不参与分群。
 */

import { CLUSTER_CONFIG, CLUSTER_LIMITS } from '../config.js';
import {
  buildThreads,
  type AngleGroup,
  type ChainItem,
  type Thread,
} from '../domain/chaining.js';
import { RESIDUAL_SUBTOPIC_LABEL, type SubtopicRecord } from '../domain/subtopics.js';
import { splitByMedian, trendLabel } from '../domain/metrics.js';
import {
  replaceTopicThreads,
  type ThreadWriteRow,
} from '../repo/threads.js';
import { ensureActiveSubtopicPartition } from './partition-builder.js';
import { loadTopicMembers, type TopicMemberView } from './member-view.js';

export interface ThreadBuildResult {
  memberCount: number;
  threadCount: number;
  looseCount: number;
  linearCount: number;
  divergentCount: number;
  angleKeys: string[];
  /** 切面缺失、无法参与分链的成员 */
  missingFacetArticleIds: number[];
}

/** 重建某主题的脉络（整体替换，天然幂等） */
export async function rebuildTopicThreads(
  topicId: number,
  options: { subtopics?: SubtopicRecord[] } = {}
): Promise<ThreadBuildResult> {
  const { members, missingFacetArticleIds } = await loadTopicMembers(topicId);

  if (members.length === 0) {
    await replaceTopicThreads(topicId, []);
    return {
      memberCount: 0,
      threadCount: 0,
      looseCount: 0,
      linearCount: 0,
      divergentCount: 0,
      angleKeys: [],
      missingFacetArticleIds,
    };
  }

  let subtopics = options.subtopics;
  if (!subtopics || subtopics.length === 0) {
    const context = await ensureActiveSubtopicPartition(topicId, members);
    subtopics = context?.subtopics ?? [];
  }

  const memberById = new Map(members.map((member) => [member.articleId, member]));
  const groups: AngleGroup[] = [];
  for (const subtopic of subtopics) {
    const groupMembers = subtopic.memberIds
      .map((id) => memberById.get(id))
      .filter((member): member is TopicMemberView => Boolean(member))
      .map(toChainItem);
    if (groupMembers.length === 0) continue;
    const label = subtopic.isResidual ? RESIDUAL_SUBTOPIC_LABEL : subtopic.label;
    groups.push({
      subtopicKey: subtopic.subtopicKey,
      label,
      angleKey: subtopic.subtopicKey,
      angleLabel: label,
      members: groupMembers,
      centroid: subtopic.centroid,
    });
  }

  const { threads } = buildThreads(groups, {
    minThreadLength: CLUSTER_LIMITS.minThreadLength,
    strongThreshold: CLUSTER_CONFIG.strongThreshold,
    chainThreshold: CLUSTER_CONFIG.chainThreshold,
  });

  const residualKeys = new Set(
    subtopics.filter((item) => item.isResidual).map((item) => item.subtopicKey)
  );
  const normalizedThreads: Thread[] = threads.map((thread) => {
    if (!residualKeys.has(thread.angleKey)) return thread;
    return {
      ...thread,
      angleLabel: RESIDUAL_SUBTOPIC_LABEL,
      patternType: 'divergent',
      steps: thread.steps.map((step) => ({
        ...step,
        relation: step.seq === 0 ? 'origin' : 'shift',
        sharedMethod: false,
        sharedObject: false,
        academicRole: 'divergent',
        isRepresentative: false,
      })),
    };
  });

  const dateOf = new Map(members.map((member) => [member.articleId, member.eventDate]));

  const rows: ThreadWriteRow[] = normalizedThreads.map((thread) => {
    const dates = thread.steps
      .map((step) => dateOf.get(step.articleId) ?? null)
      .filter((date): date is string => Boolean(date))
      .sort();

    return {
      angleKey: thread.angleKey,
      angleLabel: thread.angleLabel,
      patternType: thread.patternType,
      steps: thread.steps.map((step) => ({
        articleId: step.articleId,
        seq: step.seq,
        relation: step.relation,
        similarityToPrev: step.similarityToPrev,
        sharedMethod: step.sharedMethod,
        sharedObject: step.sharedObject,
        academicRole: step.academicRole ?? 'divergent',
        isRepresentative: step.isRepresentative ?? false,
      })),
      periodStart: dates.length > 0 ? dates[0] : null,
      periodEnd: dates.length > 0 ? dates[dates.length - 1] : null,
      trend: threadTrend(
        thread.steps.map((step) => step.articleId),
        dateOf
      ),
      summary: null,
    };
  });

  await replaceTopicThreads(topicId, rows);

  return {
    memberCount: members.length,
    threadCount: rows.length,
    looseCount: 0,
    linearCount: rows.filter((row) => row.patternType === 'linear').length,
    divergentCount: rows.filter((row) => row.patternType === 'divergent').length,
    angleKeys: rows.map((row) => row.angleKey),
    missingFacetArticleIds,
  };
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

/**
 * 线索趋势：按时间中位数切成前后两段比密度。
 * 样本不足时返回 null —— 前端据此显示「样本不足」，不画趋势箭头。
 */
function trendLabelForDates(dates: string[]): ReturnType<typeof trendLabel> {
  const { first, second } = splitByMedian(dates);
  return trendLabel(
    first.length,
    second.length,
    CLUSTER_CONFIG.minTrendSamples,
    CLUSTER_LIMITS.trendUpRatio,
    CLUSTER_LIMITS.trendDownRatio
  );
}

function threadTrend(
  articleIds: number[],
  dateOf: Map<number, string | null>
): ReturnType<typeof trendLabel> {
  const dates = articleIds
    .map((articleId) => dateOf.get(articleId) ?? null)
    .filter((date): date is string => Boolean(date))
    .sort();
  return trendLabelForDates(dates);
}
