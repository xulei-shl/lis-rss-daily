/**
 * LIS-WIKI 概念层只读投影读取（主题详情页「概念索引」数据源）。
 *
 * - 只读 cluster_wiki_* 表，不跨库访问 lis_wiki.db；
 * - 概念分层、关系展示门与排序规则见
 *   docs/prd/主题综述导读-是否撰写Wiki短文分析与升级建议.md §4.3；
 * - 任何表缺失 / 数据损坏都在此降级返回 null，不让请求 500。
 */

import { sql } from 'kysely';
import { getDb } from '../db.js';
import { config as appConfig } from '../config.js';
import { logger } from '../logger.js';

const log = logger.child({ module: 'topic-cluster/wiki-projection' });

export type TopicConceptTier = 'core' | 'connector';
export type AnomalyRelationType = 'TENSION' | 'CONTRADICTS' | 'REVEALS_GAP';

export interface TopicConceptItem {
  conceptId: string;
  slug: string;
  canonicalName: string;
  shortDefinition: string;
  category: string | null;
  tier: TopicConceptTier;
  /** 本主题 active 成员文献中提及该概念的篇数 */
  localMentionCount: number;
  globalMentionCount: number;
  /** 本主题内提及该概念的文献 id（升序） */
  articleIds: number[];
  /** 该概念在 active set 中出现的主题数（跨主题导航备用） */
  crossTopicCount: number;
  /** 已做 http(s) 白名单校验与 slug/主题编码的外链；未配置时为 null */
  wikiUrl: string | null;
}

export interface TopicConceptRelationEndpoint {
  conceptId: string;
  slug: string;
  canonicalName: string;
  shortDefinition: string;
  wikiUrl: string | null;
  isRepeatInTopic: boolean;
}

export interface TopicConceptRelationEvidence {
  articleId: number;
  quote: string;
}

export interface TopicConceptRelationItem {
  edgeId: string;
  relationType: AnomalyRelationType;
  relationLabel: string;
  source: TopicConceptRelationEndpoint;
  target: TopicConceptRelationEndpoint;
  /** 由证据行实时统计，不读 concept_relations.evidence_count */
  verifiedEvidenceCount: number;
  /** 最多 2 条已验证引文 */
  evidences: TopicConceptRelationEvidence[];
}

export interface TopicConceptCoverage {
  coveredArticles: number;
  linkedArticles: number;
  syncedAt: string | null;
  syncJobId: number | null;
  syncStatus: 'ok' | 'failed';
  isStale: boolean;
  lastAttemptAt: string | null;
}

export interface TopicWikiView {
  concepts: TopicConceptItem[];
  conceptRelations: TopicConceptRelationItem[];
  conceptCoverage: TopicConceptCoverage;
}

export const ANOMALY_RELATION_LABELS: Record<AnomalyRelationType, string> = {
  TENSION: '研究张力',
  CONTRADICTS: '结论冲突',
  REVEALS_GAP: '揭示空白',
};

const ANOMALY_RELATION_TYPES: AnomalyRelationType[] = ['TENSION', 'CONTRADICTS', 'REVEALS_GAP'];
const REQUIRED_TABLES = [
  'cluster_wiki_concepts',
  'cluster_wiki_mentions',
  'cluster_wiki_relations',
  'cluster_wiki_relation_evidences',
  'cluster_wiki_sync_meta',
];

const CORE_LIMIT = 6;
const CONNECTOR_LIMIT = 4;
const CONNECTOR_LIMIT_WHEN_NO_CORE = 6;
const RELATION_LIMIT = 2;
const RELATION_EVIDENCE_LIMIT = 2;

export function normalizeWikiBaseUrl(raw: string | null | undefined): string {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    const base = (parsed.origin + parsed.pathname).replace(/\/+$/, '');
    return base;
  } catch {
    return '';
  }
}

export function buildWikiConceptUrl(
  slug: string,
  topicSlug: string,
  base: string = appConfig.wikiBaseUrl
): string | null {
  const root = normalizeWikiBaseUrl(base);
  if (!root || !slug) return null;
  return (
    root +
    '/concepts/' +
    encodeURIComponent(slug) +
    '?from=clusters&topic=' +
    encodeURIComponent(topicSlug || '')
  );
}

function compareSlug(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

interface ConceptRow {
  concept_id: string;
  slug: string;
  canonical_name: string;
  short_definition: string;
  category: string | null;
  global_mention_count: number;
  updated_at: string | null;
}

function toEndpoint(
  row: ConceptRow,
  topicSlug: string,
  isRepeatInTopic: boolean
): TopicConceptRelationEndpoint {
  return {
    conceptId: row.concept_id,
    slug: row.slug,
    canonicalName: row.canonical_name,
    shortDefinition: row.short_definition || '',
    wikiUrl: buildWikiConceptUrl(row.slug, topicSlug),
    isRepeatInTopic,
  };
}

export interface LoadTopicWikiViewInput {
  topicId: number;
  topicSlug: string;
  setVersion: number;
  memberArticleIds: number[];
  now?: Date;
}

/**
 * 读取单个主题的概念索引与异常关系线索；投影不存在或损坏时返回 null。
 */
export async function loadTopicWikiView(
  input: LoadTopicWikiViewInput
): Promise<TopicWikiView | null> {
  const db = getDb();
  try {
    const tableRows = await sql<{ name: string }>`
      SELECT name FROM sqlite_master
       WHERE type = 'table'
         AND name IN ('cluster_wiki_concepts', 'cluster_wiki_mentions',
                      'cluster_wiki_relations', 'cluster_wiki_relation_evidences',
                      'cluster_wiki_sync_meta')
    `.execute(db);
    const present = new Set(tableRows.rows.map((row) => String(row.name)));
    if (!REQUIRED_TABLES.every((table) => present.has(table))) return null;

    const metaRow = await db
      .selectFrom('cluster_wiki_sync_meta')
      .selectAll()
      .where('id', '=', 1)
      .executeTakeFirst();
    if (!metaRow) return null;

    const syncedAt = metaRow.synced_at ? String(metaRow.synced_at) : null;
    const syncStatus: 'ok' | 'failed' = metaRow.status === 'failed' ? 'failed' : 'ok';
    const lastAttemptAt = metaRow.last_attempt_at ? String(metaRow.last_attempt_at) : null;
    const now = input.now ?? new Date();
    let ageFresh = false;
    if (syncedAt) {
      const parsed = Date.parse(syncedAt.replace(' ', 'T'));
      if (Number.isFinite(parsed)) {
        ageFresh = now.getTime() - parsed <= appConfig.clusterWikiStaleDays * 86_400_000;
      }
    }
    const isStale = syncStatus === 'failed' || !syncedAt || !Number.isFinite(
      syncedAt ? Date.parse(syncedAt.replace(' ', 'T')) : NaN
    ) || !ageFresh;

    const localRows = await db
      .selectFrom('cluster_wiki_mentions as m')
      .innerJoin('cluster_wiki_concepts as c', 'c.concept_id', 'm.concept_id')
      .innerJoin('article_topic_links as l', 'l.article_id', 'm.article_id')
      .select(['m.concept_id as concept_id', 'm.article_id as article_id'])
      .where('l.topic_id', '=', input.topicId)
      .where('l.set_version', '=', input.setVersion)
      .execute();

    const localArticlesByConcept = new Map<string, Set<number>>();
    const coveredArticleIds = new Set<number>();
    for (const row of localRows) {
      const cid = String(row.concept_id);
      const aid = Number(row.article_id);
      let set = localArticlesByConcept.get(cid);
      if (!set) {
        set = new Set<number>();
        localArticlesByConcept.set(cid, set);
      }
      set.add(aid);
      coveredArticleIds.add(aid);
    }

    const linkedArticles = input.memberArticleIds.length;
    const conceptCoverage: TopicConceptCoverage = {
      coveredArticles: coveredArticleIds.size,
      linkedArticles,
      syncedAt,
      syncJobId: metaRow.wiki_sync_job_id === null ? null : Number(metaRow.wiki_sync_job_id),
      syncStatus,
      isStale,
      lastAttemptAt,
    };

    const localIds = [...localArticlesByConcept.keys()].sort();
    if (localIds.length === 0) {
      return { concepts: [], conceptRelations: [], conceptCoverage };
    }

    const conceptRows = await db
      .selectFrom('cluster_wiki_concepts')
      .selectAll()
      .where('concept_id', 'in', localIds)
      .execute();
    const conceptById = new Map<string, ConceptRow>();
    for (const row of conceptRows) {
      conceptById.set(row.concept_id, row as ConceptRow);
    }

    const crossPairs = await db
      .selectFrom('cluster_wiki_mentions as m')
      .innerJoin('article_topic_links as l', 'l.article_id', 'm.article_id')
      .select(['m.concept_id as concept_id', 'l.topic_id as topic_id'])
      .distinct()
      .where('l.set_version', '=', input.setVersion)
      .where('m.concept_id', 'in', localIds)
      .execute();
    const topicsByConcept = new Map<string, Set<number>>();
    for (const row of crossPairs) {
      const cid = String(row.concept_id);
      let set = topicsByConcept.get(cid);
      if (!set) {
        set = new Set<number>();
        topicsByConcept.set(cid, set);
      }
      set.add(Number(row.topic_id));
    }

    const localCount = (cid: string): number => localArticlesByConcept.get(cid)?.size ?? 0;
    const globalCount = (cid: string): number => {
      const row = conceptById.get(cid);
      const stored = row ? Number(row.global_mention_count) || 0 : 0;
      // 防御旧投影/口径不一致：全库篇数不应小于本主题篇数
      return Math.max(stored, localCount(cid));
    };
    const isRepeat = (cid: string): boolean => {
      const local = localCount(cid);
      const global = globalCount(cid);
      return local >= 2 || (global >= 2 && local === 1);
    };

    interface RankedConcept {
      row: ConceptRow;
      local: number;
      global: number;
      tier: TopicConceptTier;
    }
    const core: RankedConcept[] = [];
    const connector: RankedConcept[] = [];
    for (const cid of localIds) {
      const row = conceptById.get(cid);
      if (!row) continue;
      const local = localCount(cid);
      const global = globalCount(cid);
      if (local >= 2) {
        core.push({ row, local, global, tier: 'core' });
      } else if (global >= 2 && local === 1) {
        connector.push({ row, local, global, tier: 'connector' });
      }
    }
    core.sort(
      (a, b) =>
        b.local - a.local ||
        b.global - a.global ||
        compareSlug(a.row.slug, b.row.slug) ||
        compareSlug(a.row.concept_id, b.row.concept_id)
    );
    connector.sort(
      (a, b) =>
        b.global - a.global ||
        compareSlug(a.row.slug, b.row.slug) ||
        compareSlug(a.row.concept_id, b.row.concept_id)
    );
    const displayCore = core.slice(0, CORE_LIMIT);
    const connectorLimit = core.length === 0 ? CONNECTOR_LIMIT_WHEN_NO_CORE : CONNECTOR_LIMIT;
    const displayConnector = connector.slice(0, connectorLimit);

    const toItem = (entry: RankedConcept): TopicConceptItem => {
      const row = entry.row;
      return {
        conceptId: row.concept_id,
        slug: row.slug,
        canonicalName: row.canonical_name,
        shortDefinition: row.short_definition || '',
        category: row.category ?? null,
        tier: entry.tier,
        localMentionCount: entry.local,
        globalMentionCount: entry.global,
        articleIds: [...(localArticlesByConcept.get(row.concept_id) ?? [])].sort((a, b) => a - b),
        crossTopicCount: topicsByConcept.get(row.concept_id)?.size ?? 0,
        wikiUrl: buildWikiConceptUrl(row.slug, input.topicSlug),
      };
    };
    const concepts: TopicConceptItem[] = [
      ...displayCore.map(toItem),
      ...displayConnector.map(toItem),
    ];

    // ── 异常关系线索（展示门：两端均在端点集合，且至少一端为本主题复现概念）──
    const relationRows = await db
      .selectFrom('cluster_wiki_relations')
      .selectAll()
      .where('relation_type', 'in', ANOMALY_RELATION_TYPES)
      .where('source_concept_id', 'in', localIds)
      .where('target_concept_id', 'in', localIds)
      .execute();
    const gatedRelations = relationRows.filter((row) => {
      const source = String(row.source_concept_id);
      const target = String(row.target_concept_id);
      if (!conceptById.has(source) || !conceptById.has(target)) return false;
      return isRepeat(source) || isRepeat(target);
    });

    const gatedEdgeIds = gatedRelations.map((row) => String(row.edge_id));
    const evidenceRows = gatedEdgeIds.length
      ? await db
          .selectFrom('cluster_wiki_relation_evidences')
          .selectAll()
          .where('edge_id', 'in', gatedEdgeIds)
          .orderBy('article_id', 'asc')
          .orderBy('quote', 'asc')
          .execute()
      : [];
    const evidencesByEdge = new Map<string, TopicConceptRelationEvidence[]>();
    for (const row of evidenceRows) {
      const edgeId = String(row.edge_id);
      const quote = String(row.quote ?? '');
      let list = evidencesByEdge.get(edgeId);
      if (!list) {
        list = [];
        evidencesByEdge.set(edgeId, list);
      }
      list.push({ articleId: Number(row.article_id), quote });
    }

    interface RankedRelation {
      edgeId: string;
      relationType: AnomalyRelationType;
      sourceId: string;
      targetId: string;
      coreEndpoint: boolean;
      verifiedEvidenceCount: number;
      maxGlobal: number;
      evidences: TopicConceptRelationEvidence[];
    }
    const ranked: RankedRelation[] = [];
    for (const row of gatedRelations) {
      const edgeId = String(row.edge_id);
      const list = evidencesByEdge.get(edgeId) ?? [];
      if (list.length === 0) continue;
      const relationType = String(row.relation_type) as AnomalyRelationType;
      if (!ANOMALY_RELATION_TYPES.includes(relationType)) continue;
      const sourceId = String(row.source_concept_id);
      const targetId = String(row.target_concept_id);
      ranked.push({
        edgeId,
        relationType,
        sourceId,
        targetId,
        coreEndpoint: localCount(sourceId) >= 2 || localCount(targetId) >= 2,
        verifiedEvidenceCount: list.length,
        maxGlobal: Math.max(globalCount(sourceId), globalCount(targetId)),
        evidences: list.slice(0, RELATION_EVIDENCE_LIMIT),
      });
    }
    ranked.sort(
      (a, b) =>
        Number(b.coreEndpoint) - Number(a.coreEndpoint) ||
        b.verifiedEvidenceCount - a.verifiedEvidenceCount ||
        b.maxGlobal - a.maxGlobal ||
        compareSlug(a.edgeId, b.edgeId)
    );
    const conceptRelations: TopicConceptRelationItem[] = [];
    for (const item of ranked.slice(0, RELATION_LIMIT)) {
      const sourceRow = conceptById.get(item.sourceId);
      const targetRow = conceptById.get(item.targetId);
      if (!sourceRow || !targetRow) continue;
      conceptRelations.push({
        edgeId: item.edgeId,
        relationType: item.relationType,
        relationLabel: ANOMALY_RELATION_LABELS[item.relationType],
        source: toEndpoint(sourceRow, input.topicSlug, isRepeat(item.sourceId)),
        target: toEndpoint(targetRow, input.topicSlug, isRepeat(item.targetId)),
        verifiedEvidenceCount: item.verifiedEvidenceCount,
        evidences: item.evidences,
      });
    }

    return { concepts, conceptRelations, conceptCoverage };
  } catch (error) {
    log.warn(
      {
        topicId: input.topicId,
        error: error instanceof Error ? error.message : String(error),
      },
      '读取 LIS-WIKI 概念投影失败，已降级跳过概念索引'
    );
    return null;
  }
}
