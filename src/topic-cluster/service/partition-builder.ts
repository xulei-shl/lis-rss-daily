/**
 * 权威子主题分区编排（IO 层）。
 *
 * 三个入口：
 *   - ensureActiveSubtopicPartition：读路径/综述缺失分区时按规则初始化（零 LLM）；
 *   - syncTopicPartitionDaily：日度增量归入/迁出（零 LLM），更新 revision 与脏标记；
 *   - repartitionTopicWeekly：周度重切 + LLM 分类判官，发布新 partition version；
 *     判官失败自动回退规则分区并记录 judge_status='fallback'。
 */

import { logger } from '../../logger.js';
import { CLUSTER_CONFIG, CLUSTER_LIMITS } from '../config.js';
import { shortHash } from '../domain/hash.js';
import { dotNormalized } from '../domain/vector.js';
import {
  SUBTOPIC_ALGO_VERSION,
  applyTaxonomyJudge,
  assertSubtopicCoverage,
  buildRuleSubtopics,
  listJudgeableSubtopics,
  subtopicSignature,
  syncSubtopicsDaily,
  type SubtopicIdentityLike,
  type SubtopicMember,
  type SubtopicRecord,
} from '../domain/subtopics.js';
import { synthesizeTaxonomyJudgement } from '../llm/taxonomy.js';
import { getArticleBriefs } from '../source.js';
import {
  clearPartitionNeedsRecluster,
  getActiveSubtopicPartition,
  saveNewPartition,
  updatePartitionMembers,
  type PartitionContext,
} from '../repo/subtopics.js';
import { getTopicById, markTopicDirty, markTopicReviewDirty } from '../repo/topics.js';
import { listThreadArticles, listThreads } from '../repo/threads.js';
import { loadTopicMembers, type TopicMemberView } from './member-view.js';

const log = logger.child({ module: 'topic-cluster/partition-builder' });

export function partitionParamsHash(): string {
  return shortHash(
    JSON.stringify({
      algo: SUBTOPIC_ALGO_VERSION,
      threshold: CLUSTER_CONFIG.subtopicThreshold,
      maxSubtopicsHardCap: CLUSTER_LIMITS.maxSubtopicsHardCap,
      subtopicAdaptiveMinAvgSize: CLUSTER_LIMITS.subtopicAdaptiveMinAvgSize,
      budgetFormula: 'sqrt-baseline+natural-boundary',
      facetContract: CLUSTER_CONFIG.facetContractVersion,
    }),
    12
  );
}

function toDomainMembers(members: TopicMemberView[]): SubtopicMember[] {
  return members.map((member) => ({
    articleId: member.articleId,
    vector: member.vector,
    eventDate: member.eventDate,
    precision: member.precision,
    methodKeys: member.methodKeys,
    objectKeys: member.objectKeys,
  }));
}

/**
 * 无分区时为兼容历史数据，从既有 topic_threads 还原上一版 key/label/成员集合，
 * 让规则分区按 Jaccard 继承旧身份，避免首轮上线造成全量综述身份漂移。
 */
async function loadLegacyIdentities(topicId: number): Promise<SubtopicIdentityLike[]> {
  const [threads, threadArticles] = await Promise.all([
    listThreads(topicId),
    listThreadArticles(topicId),
  ]);
  if (threads.length === 0) return [];
  const byThread = new Map<number, number[]>();
  for (const row of threadArticles) {
    const bucket = byThread.get(row.thread_id);
    if (bucket) bucket.push(row.article_id);
    else byThread.set(row.thread_id, [row.article_id]);
  }
  return threads
    .map((thread) => ({
      subtopicKey: thread.angle_key,
      label: thread.angle_label && thread.angle_label.trim().length >= 2 ? thread.angle_label : null,
      memberIds: byThread.get(thread.id) ?? [],
      isResidual: false,
    }))
    .filter((item) => item.memberIds.length > 0);
}

export async function ensureActiveSubtopicPartition(
  topicId: number,
  membersInput?: TopicMemberView[]
): Promise<PartitionContext | null> {
  const existing = await getActiveSubtopicPartition(topicId);
  if (existing) return existing;

  const topic = await getTopicById(topicId);
  if (!topic) return null;
  const members = membersInput ?? (await loadTopicMembers(topicId)).members;
  if (members.length === 0) return null;

  const legacy = await loadLegacyIdentities(topicId);
  const subtopics = buildRuleSubtopics(toDomainMembers(members), legacy);
  if (subtopics.length === 0) return null;
  assertSubtopicCoverage(subtopics, members.map((member) => member.articleId));

  const saved = await saveNewPartition({
    userId: topic.user_id,
    setVersion: topic.set_version,
    topicId,
    subtopics,
    previous: null,
    algoVersion: SUBTOPIC_ALGO_VERSION,
    paramsHash: partitionParamsHash(),
    judgeStatus: 'rule',
    judgeError: null,
    needsRecluster: true,
  });
  await markTopicReviewDirty(topicId);
  log.info(
    { topicId, partitionId: saved.partition.id, subtopics: saved.subtopics.length },
    '已按规则初始化权威子主题分区'
  );
  return saved;
}

export interface PartitionSyncResult {
  topicId: number;
  partitionId: number | null;
  revision: number;
  subtopics: SubtopicRecord[];
  created: boolean;
  changed: boolean;
  changedKeys: string[];
  addedKeys: string[];
  removedKeys: string[];
  memberAddedIds: number[];
  memberRemovedIds: number[];
}

/** 日度增量同步：零 LLM，仅归入新成员/移除迁出成员，成员集合变动标脏待周度重切。 */
export async function syncTopicPartitionDaily(topicId: number): Promise<PartitionSyncResult> {
  const topic = await getTopicById(topicId);
  const members = (await loadTopicMembers(topicId)).members;
  const existing = await getActiveSubtopicPartition(topicId);

  if (members.length === 0) {
    if (!existing) {
      return {
        topicId,
        partitionId: null,
        revision: 0,
        subtopics: [],
        created: false,
        changed: false,
        changedKeys: [],
        addedKeys: [],
        removedKeys: [],
        memberAddedIds: [],
        memberRemovedIds: [],
      };
    }
    const removedKeys = existing.subtopics
      .filter((item) => !item.isResidual)
      .map((item) => item.subtopicKey);
    const updated = await updatePartitionMembers({
      topicId,
      partitionId: existing.partition.id,
      subtopics: [],
      changedKeys: removedKeys,
      addedKeys: [],
      needsRecluster: false,
    });
    if (removedKeys.length > 0) await markTopicReviewDirty(topicId);
    return {
      topicId,
      partitionId: updated.partition.id,
      revision: updated.partition.revision,
      subtopics: [],
      created: false,
      changed: true,
      changedKeys: removedKeys,
      addedKeys: [],
      removedKeys,
      memberAddedIds: [],
      memberRemovedIds: existing.subtopics.flatMap((item) => item.memberIds),
    };
  }

  const domainMembers = toDomainMembers(members);

  if (!existing) {
    const ensured = await ensureActiveSubtopicPartition(topicId, members);
    if (!ensured) {
      return {
        topicId,
        partitionId: null,
        revision: 0,
        subtopics: [],
        created: false,
        changed: false,
        changedKeys: [],
        addedKeys: [],
        removedKeys: [],
        memberAddedIds: [],
        memberRemovedIds: [],
      };
    }
    const nonResidualKeys = ensured.subtopics
      .filter((item) => !item.isResidual)
      .map((item) => item.subtopicKey);
    return {
      topicId,
      partitionId: ensured.partition.id,
      revision: ensured.partition.revision,
      subtopics: ensured.subtopics,
      created: true,
      changed: true,
      changedKeys: nonResidualKeys,
      addedKeys: nonResidualKeys,
      removedKeys: [],
      memberAddedIds: members.map((member) => member.articleId).sort((a, b) => a - b),
      memberRemovedIds: [],
    };
  }

  const sync = syncSubtopicsDaily(existing.subtopics, domainMembers);
  assertSubtopicCoverage(sync.subtopics, members.map((member) => member.articleId));

  if (!sync.changed) {
    return {
      topicId,
      partitionId: existing.partition.id,
      revision: existing.partition.revision,
      subtopics: existing.subtopics,
      created: false,
      changed: false,
      changedKeys: [],
      addedKeys: [],
      removedKeys: [],
      memberAddedIds: [],
      memberRemovedIds: [],
    };
  }

  const updated = await updatePartitionMembers({
    topicId,
    partitionId: existing.partition.id,
    subtopics: sync.subtopics,
    changedKeys: sync.changedKeys,
    addedKeys: sync.addedKeys,
    needsRecluster: true,
  });
  if (
    sync.changedKeys.length > 0 ||
    sync.addedKeys.length > 0 ||
    sync.removedKeys.length > 0
  ) {
    await markTopicReviewDirty(topicId);
  }
  log.info(
    {
      topicId,
      partitionId: updated.partition.id,
      revision: updated.partition.revision,
      added: sync.memberAddedIds.length,
      removed: sync.memberRemovedIds.length,
      changedSubtopics: sync.changedKeys.length,
    },
    '子主题分区日度同步完成'
  );
  return {
    topicId,
    partitionId: updated.partition.id,
    revision: updated.partition.revision,
    subtopics: updated.subtopics,
    created: false,
    changed: true,
    changedKeys: sync.changedKeys,
    addedKeys: sync.addedKeys,
    removedKeys: sync.removedKeys,
    memberAddedIds: sync.memberAddedIds,
    memberRemovedIds: sync.memberRemovedIds,
  };
}

function truncateText(value: string | null | undefined, max: number): string {
  const text = String(value ?? '').trim();
  if (text.length <= max) return text;
  return text.slice(0, max) + '…';
}

async function buildJudgePayload(
  topicName: string,
  subtopics: readonly SubtopicRecord[],
  members: TopicMemberView[]
): Promise<string> {
  const memberById = new Map(members.map((member) => [member.articleId, member]));
  const briefs = await getArticleBriefs(members.map((member) => member.articleId));
  const judgeable = listJudgeableSubtopics([...subtopics]);

  const presets = [
    { reps: CLUSTER_LIMITS.taxonomyJudgeReps, question: 90, finding: 100, limitation: 70 },
    { reps: 4, question: 60, finding: 70, limitation: 45 },
    { reps: 3, question: 45, finding: 50, limitation: 35 },
  ];

  for (const preset of presets) {
    const payload = {
      topic: topicName,
      subtopics: judgeable.map((subtopic) => {
        const ranked = subtopic.memberIds
          .map((id) => memberById.get(id))
          .filter((member): member is TopicMemberView => Boolean(member))
          .sort(
            (a, b) =>
              dotNormalized(b.vector, subtopic.centroid) -
                dotNormalized(a.vector, subtopic.centroid) || a.articleId - b.articleId
          )
          .slice(0, preset.reps);
        return {
          subtopic_key: subtopic.subtopicKey,
          label: subtopic.label,
          size: subtopic.memberIds.length,
          member_ids: subtopic.memberIds,
          representatives: ranked.map((member) => ({
            article_id: member.articleId,
            title: truncateText(briefs.get(member.articleId)?.title, 48),
            research_question: truncateText(member.facet.research_question, preset.question),
            method: truncateText(member.facet.method, 32),
            study_object: truncateText(member.facet.study_object, 40),
            core_finding: truncateText(member.facet.core_finding, preset.finding),
            limitation: truncateText(member.facet.limitation, preset.limitation),
          })),
        };
      }),
    };
    const json = JSON.stringify(payload, null, 2);
    if (json.length <= 16_000) return json;
  }

  return JSON.stringify({
    topic: topicName,
    subtopics: judgeable.map((subtopic) => ({
      subtopic_key: subtopic.subtopicKey,
      label: subtopic.label,
      size: subtopic.memberIds.length,
      member_ids: subtopic.memberIds,
    })),
  });
}

export interface RepartitionTopicResult {
  topicId: number;
  partitionId: number | null;
  version: number;
  revision: number;
  subtopics: SubtopicRecord[];
  changed: boolean;
  judgeStatus: 'rule' | 'ok' | 'fallback';
  judgeError: string | null;
  subtopicCount: number;
  residualCount: number;
}

/**
 * 周度重切：规则重聚 + LLM 分类判官。无实质变化时只清 needs_recluster，
 * 不发布新版本、不标脏，避免每周无谓重写综述与文档。
 */
export async function repartitionTopicWeekly(
  topicId: number,
  options: { force?: boolean; skipJudge?: boolean } = {}
): Promise<RepartitionTopicResult> {
  const topic = await getTopicById(topicId);
  if (!topic) throw new Error(`主题不存在：${topicId}`);

  const members = (await loadTopicMembers(topicId)).members;
  const existing = await getActiveSubtopicPartition(topicId);
  const domainMembers = toDomainMembers(members);

  if (existing && !options.force && existing.partition.needs_recluster === 0) {
    return {
      topicId,
      partitionId: existing.partition.id,
      version: existing.partition.version,
      revision: existing.partition.revision,
      subtopics: existing.subtopics,
      changed: false,
      judgeStatus: existing.partition.judge_status,
      judgeError: existing.partition.judge_error,
      subtopicCount: existing.subtopics.filter((item) => !item.isResidual).length,
      residualCount: existing.subtopics.filter((item) => item.isResidual).length,
    };
  }

  if (members.length === 0) {
    if (!existing) {
      return {
        topicId,
        partitionId: null,
        version: 0,
        revision: 0,
        subtopics: [],
        changed: false,
        judgeStatus: 'rule',
        judgeError: null,
        subtopicCount: 0,
        residualCount: 0,
      };
    }
    const updated = await updatePartitionMembers({
      topicId,
      partitionId: existing.partition.id,
      subtopics: [],
      changedKeys: existing.subtopics.filter((item) => !item.isResidual).map((item) => item.subtopicKey),
      addedKeys: [],
      needsRecluster: false,
    });
    return {
      topicId,
      partitionId: updated.partition.id,
      version: updated.partition.version,
      revision: updated.partition.revision,
      subtopics: [],
      changed: true,
      judgeStatus: updated.partition.judge_status,
      judgeError: updated.partition.judge_error,
      subtopicCount: 0,
      residualCount: 0,
    };
  }

  const previous = existing?.subtopics ?? (await loadLegacyIdentities(topicId));
  const ruleSubtopics = buildRuleSubtopics(domainMembers, previous);
  assertSubtopicCoverage(ruleSubtopics, members.map((member) => member.articleId));

  let finalSubtopics = ruleSubtopics;
  let judgeStatus: 'rule' | 'ok' | 'fallback' = 'rule';
  let judgeError: string | null = null;
  let judgeAttempted = false;

  if (!options.skipJudge && members.length >= CLUSTER_LIMITS.reviewMinMembers) {
    judgeAttempted = true;
    try {
      const subtopicsJson = await buildJudgePayload(topic.name, ruleSubtopics, members);
      const judged = await synthesizeTaxonomyJudgement({
        userId: topic.user_id,
        topicName: topic.name,
        topicKeywords: parseKeywords(topic.keywords),
        subtopicsJson,
      });
      const applied = applyTaxonomyJudge(ruleSubtopics, judged.actions, domainMembers);
      assertSubtopicCoverage(applied, members.map((member) => member.articleId));
      finalSubtopics = applied;
      judgeStatus = 'ok';
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      judgeError = message;
      judgeStatus = 'fallback';
      finalSubtopics = ruleSubtopics;
      log.warn(
        { topicId, error: message },
        '子主题分类判官失败，回退规则分区（自动重试将在下一轮）'
      );
    }
  } else if (options.skipJudge && existing?.partition.judge_status === 'ok') {
    judgeStatus = 'ok';
  }

  const changed = !existing || subtopicSignature(finalSubtopics) !== subtopicSignature(existing.subtopics);
  if (existing && !changed) {
    if (judgeStatus !== 'fallback') {
      await clearPartitionNeedsRecluster(existing.partition.id);
    }
    return {
      topicId,
      partitionId: existing.partition.id,
      version: existing.partition.version,
      revision: existing.partition.revision,
      subtopics: existing.subtopics,
      changed: false,
      judgeStatus: judgeStatus === 'fallback' ? existing.partition.judge_status : judgeStatus,
      judgeError: judgeError ?? existing.partition.judge_error,
      subtopicCount: existing.subtopics.filter((item) => !item.isResidual).length,
      residualCount: existing.subtopics.filter((item) => item.isResidual).length,
    };
  }

  const saved = await saveNewPartition({
    userId: topic.user_id,
    setVersion: topic.set_version,
    topicId,
    subtopics: finalSubtopics,
    previous: existing,
    algoVersion: SUBTOPIC_ALGO_VERSION,
    paramsHash: partitionParamsHash(),
    judgeStatus,
    judgeError,
    needsRecluster: judgeStatus === 'fallback',
  });
  if (changed) await markTopicDirty(topicId);
  log.info(
    {
      topicId,
      partitionId: saved.partition.id,
      version: saved.partition.version,
      judgeStatus,
      judgeAttempted,
      subtopics: saved.subtopics.length,
      residual: saved.subtopics.filter((item) => item.isResidual).length,
    },
    '子主题分区周度重切完成'
  );

  return {
    topicId,
    partitionId: saved.partition.id,
    version: saved.partition.version,
    revision: saved.partition.revision,
    subtopics: saved.subtopics,
    changed: true,
    judgeStatus,
    judgeError,
    subtopicCount: saved.subtopics.filter((item) => !item.isResidual).length,
    residualCount: saved.subtopics.filter((item) => item.isResidual).length,
  };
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
