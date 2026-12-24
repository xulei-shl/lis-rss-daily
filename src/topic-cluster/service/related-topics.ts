/**
 * 跨主题关联候选（规则层语义检索 + 证据抽取）。
 *
 * 页面读取只使用纯语义排序；LLM 阶段 B 额外获得候选主题的代表证据，
 * 用于复核排序、写关系解释以及生成有证据约束的跨主题空白。
 */

import { getDb } from '../../db.js';
import { CLUSTER_LIMITS } from '../config.js';
import { parseFacetFields } from '../domain/facet.js';
import {
  buildTopicRelationProfileSet,
  rankRelatedTopics,
  type RelatedTopicMatch,
} from '../domain/relation.js';
import { blobToVector, dotNormalized, normalize } from '../domain/vector.js';
import { listTopicsByVersion } from '../repo/topics.js';
import { getArticleBriefs } from '../source.js';

export interface RelatedTopicEvidence {
  articleId: number;
  title: string;
  year: number | null;
  method: string;
  studyObject: string;
  coreFinding: string;
}

export interface RelatedTopicCandidate extends RelatedTopicMatch {
  name: string;
  keywords: string[];
  evidence: RelatedTopicEvidence[];
  /** 允许 LLM 在关系解释 / 跨主题空白中引用的邻题证据白名单 */
  evidenceArticleIds: number[];
}

export interface BuildRelatedTopicCandidatesInput {
  topicId: number;
  setVersion: number;
  /** 源主题质心（缺失时可回退到数据库里的主题质心） */
  sourceCentroid?: Float32Array | null;
  limit?: number;
  evidenceLimit?: number;
}

export async function buildRelatedTopicCandidates(
  input: BuildRelatedTopicCandidatesInput
): Promise<RelatedTopicCandidate[]> {
  const topics = await listTopicsByVersion(input.setVersion);
  if (topics.length <= 1) return [];

  const inputs = [];
  for (const topic of topics) {
    const centroid =
      topic.id === input.topicId && input.sourceCentroid
        ? input.sourceCentroid
        : topic.centroid
          ? blobToVector(topic.centroid)
          : null;
    if (!centroid || centroid.length === 0) continue;
    inputs.push({
      id: topic.id,
      keywords: parseKeywords(topic.keywords),
      centroid,
    });
  }

  const profileSet = buildTopicRelationProfileSet(inputs);
  const sourceProfile = profileSet.profiles.get(input.topicId);
  if (!sourceProfile) return [];

  const matches = rankRelatedTopics(
    profileSet,
    input.topicId,
    input.limit ?? CLUSTER_LIMITS.relatedTopicCandidateLimit
  );
  if (matches.length === 0) return [];

  const topicById = new Map(topics.map((topic) => [topic.id, topic]));
  const evidenceByTopic = await loadEvidenceByTopic({
    setVersion: input.setVersion,
    topicIds: matches.map((match) => match.topicId),
    sourceCentroid: sourceProfile.raw,
    topicCentroidById: new Map(
      [...profileSet.profiles.values()].map((profile) => [profile.id, profile.raw])
    ),
    limit: input.evidenceLimit ?? CLUSTER_LIMITS.relatedTopicEvidenceLimit,
  });

  return matches.map((match) => {
    const topic = topicById.get(match.topicId);
    const evidence = evidenceByTopic.get(match.topicId) ?? [];
    return {
      ...match,
      name: topic?.name ?? `#${match.topicId}`,
      keywords: topic ? parseKeywords(topic.keywords) : [],
      evidence,
      evidenceArticleIds: evidence.map((item) => item.articleId),
    };
  });
}

async function loadEvidenceByTopic(input: {
  setVersion: number;
  topicIds: number[];
  sourceCentroid: Float32Array;
  topicCentroidById: Map<number, Float32Array>;
  limit: number;
}): Promise<Map<number, RelatedTopicEvidence[]>> {
  const result = new Map<number, RelatedTopicEvidence[]>();
  if (input.topicIds.length === 0 || input.limit <= 0) return result;

  const rows = await getDb()
    .selectFrom('article_topic_links as l')
    .innerJoin('article_cluster_facets as f', 'f.article_id', 'l.article_id')
    .select([
      'l.topic_id as topic_id',
      'l.article_id as article_id',
      'f.facet_json as facet_json',
      'f.embedding as embedding',
      'f.event_date as event_date',
    ])
    .where('l.set_version', '=', input.setVersion)
    .where('l.is_primary', '=', 1)
    .where('l.topic_id', 'in', input.topicIds)
    .execute();

  const rankedByTopic = new Map<
    number,
    Array<{ articleId: number; facet: NonNullable<ReturnType<typeof parseFacetFields>>; eventDate: string | null; score: number }>
  >();

  for (const row of rows) {
    const facet = parseFacetFields(row.facet_json);
    if (!facet) continue;
    const targetCentroid = input.topicCentroidById.get(row.topic_id);
    if (!targetCentroid) continue;
    const vector = normalize(blobToVector(row.embedding));
    const score =
      0.6 * dotNormalized(vector, input.sourceCentroid) +
      0.4 * dotNormalized(vector, targetCentroid);
    const list = rankedByTopic.get(row.topic_id) ?? [];
    list.push({ articleId: row.article_id, facet, eventDate: row.event_date ?? null, score });
    rankedByTopic.set(row.topic_id, list);
  }

  const selected: Array<{ topicId: number; articleId: number; facet: NonNullable<ReturnType<typeof parseFacetFields>>; eventDate: string | null }> = [];
  for (const topicId of input.topicIds) {
    const list = (rankedByTopic.get(topicId) ?? [])
      .sort((a, b) => b.score - a.score || a.articleId - b.articleId)
      .slice(0, input.limit);
    for (const item of list) {
      selected.push({ topicId, ...item });
    }
  }

  const briefs = await getArticleBriefs(selected.map((item) => item.articleId));
  for (const item of selected) {
    const brief = briefs.get(item.articleId);
    const year = brief?.publishedYear ?? parseYear(item.eventDate);
    const evidence: RelatedTopicEvidence = {
      articleId: item.articleId,
      title: brief?.title ?? `#${item.articleId}`,
      year,
      method: item.facet.method,
      studyObject: item.facet.study_object,
      coreFinding: item.facet.core_finding,
    };
    const list = result.get(item.topicId) ?? [];
    list.push(evidence);
    result.set(item.topicId, list);
  }

  return result;
}

function parseKeywords(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === 'string');
    }
  } catch {
    return [];
  }
  return [];
}

function parseYear(date: string | null): number | null {
  if (!date) return null;
  const year = Number(date.slice(0, 4));
  return Number.isFinite(year) ? year : null;
}
