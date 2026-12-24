/**
 * 权威子主题分区仓储（cluster_topic_partitions + cluster_topic_subtopics）。
 *
 * 写策略：
 *   - 周度重切发布新 partition（旧 partition 归档），version 递增；
 *   - 日度成员修订在同一 partition 上原地更新 subtopics，revision 递增，
 *     仅把发生变化的非残差子主题标记为 review_dirty；
 *   - 残差子主题不参与深度综述，review_dirty 恒为 0。
 */

import {
  getDb,
  type ClusterTopicPartitionsSelection,
  type ClusterTopicSubtopicsSelection,
} from '../../db.js';
import { blobToVector, vectorToBlob } from '../domain/vector.js';
import type { SubtopicRecord } from '../domain/subtopics.js';

export interface PartitionContext {
  partition: ClusterTopicPartitionsSelection;
  subtopics: SubtopicRecord[];
  rows: ClusterTopicSubtopicsSelection[];
}

export interface SaveNewPartitionInput {
  userId: number;
  setVersion: number;
  topicId: number;
  subtopics: SubtopicRecord[];
  previous: PartitionContext | null;
  algoVersion: string;
  paramsHash: string;
  judgeStatus: 'rule' | 'ok' | 'fallback';
  judgeError?: string | null;
  needsRecluster: boolean;
}

export interface UpdatePartitionMembersInput {
  topicId: number;
  partitionId: number;
  subtopics: SubtopicRecord[];
  changedKeys: string[];
  addedKeys: string[];
  needsRecluster: boolean;
}

function parseMemberIds(raw: string): number[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.map((item) => Number(item)).filter((id) => Number.isFinite(id))
      : [];
  } catch {
    return [];
  }
}

function rowToRecord(row: ClusterTopicSubtopicsSelection): SubtopicRecord {
  return {
    subtopicKey: row.subtopic_key,
    label: row.label,
    memberIds: parseMemberIds(row.member_ids_json).sort((a, b) => a - b),
    centroid: row.centroid ? blobToVector(row.centroid) : new Float32Array(0),
    isResidual: row.is_residual === 1,
    orderIndex: row.order_index,
  };
}

function subtopicInsertValues(
  input: {
    partitionId: number;
    userId: number;
    setVersion: number;
    topicId: number;
    now: string;
  },
  subtopic: SubtopicRecord,
  reviewDirty: number
) {
  return {
    partition_id: input.partitionId,
    user_id: input.userId,
    set_version: input.setVersion,
    topic_id: input.topicId,
    subtopic_key: subtopic.subtopicKey,
    label: subtopic.label,
    member_ids_json: JSON.stringify(subtopic.memberIds),
    centroid: subtopic.centroid.length > 0 ? vectorToBlob(subtopic.centroid) : null,
    centroid_dim: subtopic.centroid.length > 0 ? subtopic.centroid.length : null,
    size: subtopic.memberIds.length,
    is_residual: subtopic.isResidual ? 1 : 0,
    order_index: subtopic.orderIndex,
    review_dirty: reviewDirty,
    updated_at: input.now,
  };
}

export async function getActiveSubtopicPartition(
  topicId: number
): Promise<PartitionContext | null> {
  const db = getDb();
  const partition = await db
    .selectFrom('cluster_topic_partitions')
    .selectAll()
    .where('topic_id', '=', topicId)
    .where('status', '=', 'active')
    .orderBy('id', 'desc')
    .executeTakeFirst();
  if (!partition) return null;

  const rows = await db
    .selectFrom('cluster_topic_subtopics')
    .selectAll()
    .where('partition_id', '=', partition.id)
    .orderBy('order_index', 'asc')
    .orderBy('id', 'asc')
    .execute();

  return {
    partition,
    rows,
    subtopics: rows.map(rowToRecord),
  };
}

export async function listActivePartitionRowsBySet(
  setVersion: number
): Promise<ClusterTopicPartitionsSelection[]> {
  return getDb()
    .selectFrom('cluster_topic_partitions')
    .selectAll()
    .where('set_version', '=', setVersion)
    .where('status', '=', 'active')
    .orderBy('topic_id', 'asc')
    .execute();
}

export async function saveNewPartition(input: SaveNewPartitionInput): Promise<PartitionContext> {
  const db = getDb();
  const now = new Date().toISOString();
  const prevRowsByKey = new Map(
    (input.previous?.rows ?? []).map((row) => [row.subtopic_key, row])
  );
  const maxVersionRow = await db
    .selectFrom('cluster_topic_partitions')
    .select((eb) => eb.fn.max('version').as('max_version'))
    .where('topic_id', '=', input.topicId)
    .executeTakeFirst();
  const version = Number(maxVersionRow?.max_version ?? 0) + 1;

  const dirtyFlags = input.subtopics.map((subtopic) => {
    if (subtopic.isResidual) return 0;
    const prev = prevRowsByKey.get(subtopic.subtopicKey);
    if (!prev || prev.is_residual === 1) return 1;
    const sameMembers = prev.member_ids_json === JSON.stringify(subtopic.memberIds);
    const sameLabel = prev.label === subtopic.label;
    return sameMembers && sameLabel && prev.review_dirty === 0 ? 0 : 1;
  });

  let partitionId = 0;
  await db.transaction().execute(async (trx) => {
    await trx
      .updateTable('cluster_topic_partitions')
      .set({ status: 'archived', archived_at: now, updated_at: now })
      .where('topic_id', '=', input.topicId)
      .where('status', '=', 'active')
      .execute();

    const inserted = await trx
      .insertInto('cluster_topic_partitions')
      .values({
        user_id: input.userId,
        set_version: input.setVersion,
        topic_id: input.topicId,
        version,
        revision: 1,
        status: 'active',
        algo_version: input.algoVersion,
        params_hash: input.paramsHash,
        judge_status: input.judgeStatus,
        judge_error: input.judgeError ?? null,
        needs_recluster: input.needsRecluster ? 1 : 0,
        updated_at: now,
      })
      .executeTakeFirst();
    partitionId = Number(inserted.insertId);

    if (input.subtopics.length > 0) {
      const base = {
        partitionId,
        userId: input.userId,
        setVersion: input.setVersion,
        topicId: input.topicId,
        now,
      };
      await trx
        .insertInto('cluster_topic_subtopics')
        .values(
          input.subtopics.map((subtopic, index) =>
            subtopicInsertValues(base, subtopic, dirtyFlags[index] ?? 1)
          )
        )
        .execute();
    }
  });

  const saved = await getActiveSubtopicPartition(input.topicId);
  if (!saved) {
    throw new Error(`新分区写入后读取失败：topic=${input.topicId}, partition=${partitionId}`);
  }
  return saved;
}

export async function updatePartitionMembers(
  input: UpdatePartitionMembersInput
): Promise<PartitionContext> {
  const db = getDb();
  const now = new Date().toISOString();
  const partition = await db
    .selectFrom('cluster_topic_partitions')
    .selectAll()
    .where('id', '=', input.partitionId)
    .executeTakeFirst();
  if (!partition) {
    throw new Error(`分区不存在：${input.partitionId}`);
  }
  if (partition.status !== 'active') {
    throw new Error(`分区已归档，禁止原地更新：${input.partitionId}`);
  }

  const prevRows = await db
    .selectFrom('cluster_topic_subtopics')
    .selectAll()
    .where('partition_id', '=', input.partitionId)
    .execute();
  const prevByKey = new Map(prevRows.map((row) => [row.subtopic_key, row]));
  const changedSet = new Set([...input.changedKeys, ...input.addedKeys]);

  await db.transaction().execute(async (trx) => {
    await trx
      .updateTable('cluster_topic_partitions')
      .set({
        revision: partition.revision + 1,
        needs_recluster: input.needsRecluster ? 1 : partition.needs_recluster,
        updated_at: now,
      })
      .where('id', '=', input.partitionId)
      .execute();

    await trx
      .deleteFrom('cluster_topic_subtopics')
      .where('partition_id', '=', input.partitionId)
      .execute();

    if (input.subtopics.length > 0) {
      const base = {
        partitionId: input.partitionId,
        userId: partition.user_id,
        setVersion: partition.set_version,
        topicId: input.topicId,
        now,
      };
      await trx
        .insertInto('cluster_topic_subtopics')
        .values(
          input.subtopics.map((subtopic) => {
            let dirty = 0;
            if (!subtopic.isResidual) {
              const prev = prevByKey.get(subtopic.subtopicKey);
              if (!prev || prev.is_residual === 1 || changedSet.has(subtopic.subtopicKey)) {
                dirty = 1;
              } else {
                dirty = prev.review_dirty;
              }
            }
            return subtopicInsertValues(base, subtopic, dirty);
          })
        )
        .execute();
    }
  });

  const updated = await getActiveSubtopicPartition(input.topicId);
  if (!updated) {
    throw new Error(`日度更新后读取分区失败：topic=${input.topicId}`);
  }
  return updated;
}

export async function clearPartitionNeedsRecluster(partitionId: number): Promise<void> {
  await getDb()
    .updateTable('cluster_topic_partitions')
    .set({ needs_recluster: 0, updated_at: new Date().toISOString() })
    .where('id', '=', partitionId)
    .execute();
}

export interface ClearReviewDirtyResult {
  revisionMatched: boolean;
  remainingDirty: number;
}

/**
 * 快照隔离地清理子主题综述脏标记：
 * 只有当前 active 分区仍是处理时那个 partition/revision 才允许清理，
 * 否则保留脏标记等待下一轮，避免日增量写入被旧综述结果误清。
 */
export async function clearSubtopicReviewDirtyIfRevision(input: {
  topicId: number;
  partitionId: number;
  expectedRevision: number;
  cleanKeys: readonly string[];
}): Promise<ClearReviewDirtyResult> {
  const db = getDb();
  const now = new Date().toISOString();
  const partition = await db
    .selectFrom('cluster_topic_partitions')
    .selectAll()
    .where('topic_id', '=', input.topicId)
    .where('status', '=', 'active')
    .orderBy('id', 'desc')
    .executeTakeFirst();
  if (
    !partition ||
    partition.id !== input.partitionId ||
    partition.revision !== input.expectedRevision
  ) {
    return { revisionMatched: false, remainingDirty: -1 };
  }

  const keys = [...new Set(input.cleanKeys)];
  if (keys.length > 0) {
    await db
      .updateTable('cluster_topic_subtopics')
      .set({ review_dirty: 0, updated_at: now })
      .where('partition_id', '=', input.partitionId)
      .where('is_residual', '=', 0)
      .where('subtopic_key', 'in', keys)
      .execute();
  }

  const remainingRow = await db
    .selectFrom('cluster_topic_subtopics')
    .select((eb) => eb.fn.count('id').as('count'))
    .where('partition_id', '=', input.partitionId)
    .where('is_residual', '=', 0)
    .where('review_dirty', '=', 1)
    .executeTakeFirst();
  const remainingDirty = Number(remainingRow?.count ?? 0);

  await db
    .updateTable('cluster_topics')
    .set(
      remainingDirty === 0
        ? { review_dirty: 0, review_analyzed_at: now, updated_at: now }
        : { review_dirty: 1, updated_at: now }
    )
    .where('id', '=', input.topicId)
    .execute();

  return { revisionMatched: true, remainingDirty };
}

/** 主题被微主题整合删除时归档其分区，避免孤儿 active 行 */
export async function archiveActivePartitionsForTopic(topicId: number): Promise<void> {
  const now = new Date().toISOString();
  await getDb()
    .updateTable('cluster_topic_partitions')
    .set({ status: 'archived', archived_at: now, updated_at: now })
    .where('topic_id', '=', topicId)
    .where('status', '=', 'active')
    .execute();
}

export interface ActivePartitionSummary {
  partition: ClusterTopicPartitionsSelection;
  subtopicCount: number;
  residualCount: number;
  dirtySubtopicCount: number;
  subtopics: Array<{
    subtopicKey: string;
    label: string;
    size: number;
    isResidual: boolean;
    reviewDirty: boolean;
  }>;
}

export async function getActivePartitionSummary(
  topicId: number
): Promise<ActivePartitionSummary | null> {
  const context = await getActiveSubtopicPartition(topicId);
  if (!context) return null;
  const nonResidual = context.rows.filter((row) => row.is_residual === 0);
  return {
    partition: context.partition,
    subtopicCount: nonResidual.length,
    residualCount: context.rows.filter((row) => row.is_residual === 1).length,
    dirtySubtopicCount: nonResidual.filter((row) => row.review_dirty === 1).length,
    subtopics: context.rows.map((row) => ({
      subtopicKey: row.subtopic_key,
      label: row.label,
      size: row.size,
      isResidual: row.is_residual === 1,
      reviewDirty: row.review_dirty === 1,
    })),
  };
}

/** 仅用于读路径：把 stored subtopics 转成评审分组兼容的轻量对象 */
export function toSubtopicLight(row: ClusterTopicSubtopicsSelection) {
  return {
    subtopicKey: row.subtopic_key,
    label: row.label,
    memberIds: parseMemberIds(row.member_ids_json).sort((a, b) => a - b),
    centroid: row.centroid ? blobToVector(row.centroid) : new Float32Array(0),
    isResidual: row.is_residual === 1,
    orderIndex: row.order_index,
    reviewDirty: row.review_dirty === 1,
  };
}
