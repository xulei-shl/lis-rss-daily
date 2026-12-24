/**
 * 主题洞察页最小阅读埋点（sql/064）。
 *
 * 只记录匿名聚合维度（事件名 / 主题 / 文章 / 概念 / 层级 / 关系边 / 锚点 / 来源），
 * 不接受自由文本，不记录用户身份与网络信息。
 */

import { getDb } from '../../db.js';

export const CLUSTER_UI_EVENT_NAMES = [
  'entry_citation_click',
  'entry_reading_click',
  'concept_index_toggle',
  'entry_concept_click',
  'entry_relation_quote_click',
  'entry_anchor_click',
] as const;

export type ClusterUiEventName = (typeof CLUSTER_UI_EVENT_NAMES)[number];

export interface ClusterUiEventInput {
  topicId: number;
  eventName: ClusterUiEventName;
  articleId?: number | null;
  conceptId?: string | null;
  tier?: string | null;
  edgeId?: string | null;
  target?: string | null;
  source?: string | null;
  expanded?: boolean | null;
}

export function isClusterUiEventName(value: unknown): value is ClusterUiEventName {
  return (
    typeof value === 'string' &&
    (CLUSTER_UI_EVENT_NAMES as readonly string[]).includes(value)
  );
}

function cleanText(value: unknown, maxLength = 160): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLength);
}

export async function insertClusterUiEvent(input: ClusterUiEventInput): Promise<void> {
  await getDb()
    .insertInto('cluster_ui_events')
    .values({
      topic_id: input.topicId,
      event_name: input.eventName,
      article_id:
        typeof input.articleId === 'number' && Number.isInteger(input.articleId) && input.articleId > 0
          ? input.articleId
          : null,
      concept_id: cleanText(input.conceptId),
      tier: cleanText(input.tier, 32),
      edge_id: cleanText(input.edgeId),
      target: cleanText(input.target, 64),
      source: cleanText(input.source, 64),
      expanded: typeof input.expanded === 'boolean' ? (input.expanded ? 1 : 0) : null,
      created_at: new Date().toISOString(),
    })
    .execute();
}

/** 按事件聚合（供运维 / P3 决策查询使用） */
export async function summarizeClusterUiEvents(
  sinceIso?: string
): Promise<Array<{ eventName: string; count: number }>> {
  let query = getDb()
    .selectFrom('cluster_ui_events')
    .select((eb) => ['event_name as event_name', eb.fn.countAll<number>().as('count')])
    .groupBy('event_name')
    .orderBy('event_name', 'asc');
  if (sinceIso) {
    query = query.where('created_at', '>=', sinceIso);
  }
  const rows = await query.execute();
  return rows.map((row) => ({ eventName: row.event_name, count: Number(row.count) }));
}
