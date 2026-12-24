/**
 * 主题仓储（cluster_topics）。
 *
 * 注意：`linked_count` / `primary_count` 由 links 层刷新（refreshTopicCounts），
 * 本文件只提供读写与状态维护，不自行推导计数，避免两处口径不一致。
 */

import { getDb, type ClusterTopicsSelection } from '../../db.js';
import { CLUSTER_LIMITS } from '../config.js';
import { addMonths, toPeriod } from '../domain/metrics.js';

export type TopicStatus = 'NEW' | 'ACTIVE' | 'DORMANT' | 'ARCHIVED';

export interface TopicInsertInput {
  userId: number;
  setVersion: number;
  slug: string;
  name: string;
  keywords: string[];
  centroid: Buffer;
  centroidDim: number;
  firstEventDate: string | null;
  lastEventDate: string | null;
}

export async function insertTopic(input: TopicInsertInput): Promise<number> {
  const result = await getDb()
    .insertInto('cluster_topics')
    .values({
      user_id: input.userId,
      set_version: input.setVersion,
      slug: input.slug,
      name: input.name,
      keywords: JSON.stringify(input.keywords),
      status: 'NEW',
      centroid: input.centroid,
      centroid_dim: input.centroidDim,
      first_event_date: input.firstEventDate,
      last_event_date: input.lastEventDate,
      is_dirty: 1,
      updated_at: new Date().toISOString(),
    })
    .executeTakeFirst();

  return Number(result.insertId);
}

/** 某版本下的主题总数（用于生成连续且不重复的 slug 序号） */
export async function countTopicsInVersion(setVersion: number): Promise<number> {
  const row = await getDb()
    .selectFrom('cluster_topics')
    .where('set_version', '=', setVersion)
    .select((eb) => eb.fn.count('id').as('count'))
    .executeTakeFirst();
  return Number(row?.count ?? 0);
}

export async function getTopicById(topicId: number): Promise<ClusterTopicsSelection | undefined> {
  return getDb()
    .selectFrom('cluster_topics')
    .selectAll()
    .where('id', '=', topicId)
    .executeTakeFirst();
}

export async function getTopicBySlug(
  setVersion: number,
  slug: string
): Promise<ClusterTopicsSelection | undefined> {
  return getDb()
    .selectFrom('cluster_topics')
    .selectAll()
    .where('set_version', '=', setVersion)
    .where('slug', '=', slug)
    .executeTakeFirst();
}

/** 某版本下可参与路由的主题（NEW/ACTIVE） */
export async function listRoutableTopics(setVersion: number): Promise<ClusterTopicsSelection[]> {
  return getDb()
    .selectFrom('cluster_topics')
    .selectAll()
    .where('set_version', '=', setVersion)
    .where('status', 'in', ['NEW', 'ACTIVE'])
    .orderBy('id', 'asc')
    .execute();
}

export async function listTopicsByVersion(setVersion: number): Promise<ClusterTopicsSelection[]> {
  return getDb()
    .selectFrom('cluster_topics')
    .selectAll()
    .where('set_version', '=', setVersion)
    .orderBy('id', 'asc')
    .execute();
}

/**
 * 时效缺口重评：把最近一次纳入月份 <= 当前月份 - stalePeriods 的主题标记为待分析。
 *
 * staleness 随自然月推进而改变，即使成员与指标值未变，分析结论也会过期；
 * 每轮分析前调用，让停滞主题重新进入缓存校验队列（同月内输入指纹一致时不会重复调用 LLM）。
 */
export async function markStaleTopicsDirty(
  setVersion: number,
  now: Date = new Date()
): Promise<number> {
  const nowPeriod = toPeriod(now.toISOString());
  if (!nowPeriod) return 0;
  const cutoff = addMonths(nowPeriod, -CLUSTER_LIMITS.stalePeriods);
  if (!cutoff) return 0;

  const rows = await getDb()
    .selectFrom('topic_metrics_period as m')
    .innerJoin('cluster_topics as t', 't.id', 'm.topic_id')
    .where('t.set_version', '=', setVersion)
    .where('t.is_dirty', '=', 0)
    .groupBy('m.topic_id')
    .select((eb) => ['m.topic_id as topic_id', eb.fn.max('m.period').as('last_period')])
    .execute();
  const staleIds = rows
    .filter((row) => String(row.last_period ?? '') <= cutoff)
    .map((row) => Number(row.topic_id))
    .filter((id) => Number.isInteger(id) && id > 0);
  if (staleIds.length === 0) return 0;

  // 每月最多重新置脏一次：同一自然月内已完成分析的沉睡主题不再占用队列，
  // 避免持续停滞主题每周清空 is_dirty 后又被重新标记，挤占新文章脏主题名额。
  const analyzedRows = await getDb()
    .selectFrom('cluster_topic_analysis')
    .select(['topic_id', 'analyzed_at'])
    .where('topic_id', 'in', staleIds)
    .execute();
  const analyzedThisMonth = new Set(
    analyzedRows
      .filter((row) => String(row.analyzed_at ?? '').slice(0, 7) >= nowPeriod)
      .map((row) => Number(row.topic_id))
  );
  const toMark = staleIds.filter((id) => !analyzedThisMonth.has(id));
  if (toMark.length === 0) return 0;

  await getDb()
    .updateTable('cluster_topics')
    .set({ is_dirty: 1, updated_at: now.toISOString() })
    .where('id', 'in', toMark)
    .execute();
  return toMark.length;
}

/** 待重算多维分析的主题 */
export async function listDirtyTopics(setVersion: number): Promise<ClusterTopicsSelection[]> {
  return getDb()
    .selectFrom('cluster_topics')
    .selectAll()
    .where('set_version', '=', setVersion)
    .where('is_dirty', '=', 1)
    .orderBy('id', 'asc')
    .execute();
}

export async function updateTopicCentroid(
  topicId: number,
  centroid: Buffer,
  dim: number
): Promise<void> {
  await getDb()
    .updateTable('cluster_topics')
    .set({ centroid, centroid_dim: dim, updated_at: new Date().toISOString() })
    .where('id', '=', topicId)
    .execute();
}

export async function updateTopicIdentity(
  topicId: number,
  name: string,
  keywords: string[]
): Promise<void> {
  await getDb()
    .updateTable('cluster_topics')
    .set({ name, keywords: JSON.stringify(keywords), updated_at: new Date().toISOString() })
    .where('id', '=', topicId)
    .execute();
}

export async function updateTopicDates(
  topicId: number,
  firstEventDate: string | null,
  lastEventDate: string | null
): Promise<void> {
  await getDb()
    .updateTable('cluster_topics')
    .set({
      first_event_date: firstEventDate,
      last_event_date: lastEventDate,
      updated_at: new Date().toISOString(),
    })
    .where('id', '=', topicId)
    .execute();
}

export async function setTopicStatus(topicId: number, status: TopicStatus): Promise<void> {
  await getDb()
    .updateTable('cluster_topics')
    .set({ status, updated_at: new Date().toISOString() })
    .where('id', '=', topicId)
    .execute();
}

export async function markTopicDirty(topicId: number): Promise<void> {
  // 分析变脏意味着成员/切面已变化，深度综述也必须重算；两个标记彼此独立，
  // 避免分析成功后误清综述的待更新状态。
  await getDb()
    .updateTable('cluster_topics')
    .set({ is_dirty: 1, review_dirty: 1, updated_at: new Date().toISOString() })
    .where('id', '=', topicId)
    .execute();
}

/** 仅标记深度综述待更新（不强制重算多维分析，用于子主题成员局部变化） */
export async function markTopicReviewDirty(topicId: number): Promise<void> {
  await getDb()
    .updateTable('cluster_topics')
    .set({ review_dirty: 1, updated_at: new Date().toISOString() })
    .where('id', '=', topicId)
    .execute();
}

/** 待重算深度综述的主题 */
export async function listReviewDirtyTopics(setVersion: number): Promise<ClusterTopicsSelection[]> {
  return getDb()
    .selectFrom('cluster_topics')
    .selectAll()
    .where('set_version', '=', setVersion)
    .where('review_dirty', '=', 1)
    .orderBy('id', 'asc')
    .execute();
}

export async function clearReviewDirty(topicId: number, analyzedAt: string): Promise<void> {
  await getDb()
    .updateTable('cluster_topics')
    .set({ review_dirty: 0, review_analyzed_at: analyzedAt, updated_at: analyzedAt })
    .where('id', '=', topicId)
    .execute();
}

export async function clearTopicDirty(topicId: number, analyzedAt: string): Promise<void> {
  await getDb()
    .updateTable('cluster_topics')
    .set({ is_dirty: 0, last_analyzed_at: analyzedAt, updated_at: analyzedAt })
    .where('id', '=', topicId)
    .execute();
}

/** 重置某版本的周期新增计数（每轮流水线开始时调用） */
export async function resetPeriodAddedCount(setVersion: number): Promise<void> {
  await getDb()
    .updateTable('cluster_topics')
    .set({ period_added_count: 0 })
    .where('set_version', '=', setVersion)
    .execute();
}
