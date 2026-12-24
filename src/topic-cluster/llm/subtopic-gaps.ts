/**
 * 子主题独立研究空白分析（主题内每个语义子簇一次独立 LLM 调用）。
 *
 * 与主题级阶段 B 空白的区别：
 *   - 只聚焦当前子课题，喂入该子课题「全量成员」切面（含完整自陈局限）+ 局部矩阵；
 *   - 产出带 basis_type 的结构化局部研究空白，直接挂载到本子课题下；
 *     支持 limitation / matrix_hole / llm_analysis 三类，matrix_hole 必须携带经白名单校验的 method/object；
 *   - 严格沿用白名单文献引用校验，无有效引用的条目丢弃，绝不写空话。
 */

import { CLUSTER_CONFIG, CLUSTER_LIMITS, CLUSTER_TASKS } from '../config.js';
import { runClusterJsonTask } from './client.js';
import { ClusterSchemaError, filterAllowedIds, optionalText } from './schema.js';

export type SubtopicGapBasis = 'limitation' | 'matrix_hole' | 'llm_analysis';

const SUBTOPIC_GAP_BASES: readonly SubtopicGapBasis[] = [
  'limitation',
  'matrix_hole',
  'llm_analysis',
];

export interface SubtopicMemberFacetInput {
  articleId: number;
  title: string;
  year: number | null;
  researchQuestion: string;
  method: string;
  studyObject: string;
  coreFinding: string;
  limitation: string | null;
}

export interface SubtopicGapItem {
  gap: string;
  /** 对应 LLM 输出的 basis_type；写入账本时落到 cluster_topic_gaps.basis */
  basisType: SubtopicGapBasis;
  method: string | null;
  object: string | null;
  evidenceArticleIds: number[];
}

export interface SubtopicGapsInput {
  userId: number;
  topicName: string;
  topicKeywords: string[];
  subtopicStats: string;
  reviewContext: string;
  members: SubtopicMemberFacetInput[];
  allowedArticleIds: ReadonlySet<number>;
  /** 子课题成员切面归一化后的规范方法/对象白名单（matrix_hole 校验用） */
  allowedMethods?: ReadonlySet<string>;
  allowedObjects?: ReadonlySet<string>;
}

export interface ParseSubtopicGapsOptions {
  allowedMethods?: ReadonlySet<string>;
  allowedObjects?: ReadonlySet<string>;
}

export async function synthesizeSubtopicGaps(
  input: SubtopicGapsInput
): Promise<SubtopicGapItem[]> {
  return runClusterJsonTask<SubtopicGapItem[]>({
    userId: input.userId,
    taskType: CLUSTER_TASKS.review,
    promptType: 'cluster_subtopic_gaps',
    label: 'cluster_subtopic_gaps',
    maxTokens: CLUSTER_CONFIG.subtopicGapsOutputTokens,
    temperature: 0.3,
    variables: {
      TOPIC_NAME: input.topicName,
      TOPIC_KEYWORDS: input.topicKeywords.join('、') || '未提供',
      SUBTOPIC_STATS: input.subtopicStats,
      REVIEW_CONTEXT: input.reviewContext || '暂无综述摘要',
      MEMBERS_JSON: JSON.stringify(input.members, null, 2),
    },
    validate: (raw) =>
      parseSubtopicGaps(raw, input.allowedArticleIds, {
        allowedMethods: input.allowedMethods,
        allowedObjects: input.allowedObjects,
      }),
  });
}

export function parseSubtopicGaps(
  raw: Record<string, unknown>,
  allowedArticleIds: ReadonlySet<number>,
  options: ParseSubtopicGapsOptions = {}
): SubtopicGapItem[] {
  if (!Array.isArray(raw.gaps)) {
    throw new ClusterSchemaError('子主题研究空白响应缺少 gaps 数组');
  }

  const out: SubtopicGapItem[] = [];
  const seen = new Set<string>();

  for (const item of raw.gaps) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const gap = optionalText(record.gap);
    if (!gap) continue;

    const basisRaw = typeof record.basis_type === 'string' ? record.basis_type.trim() : '';
    if (!(SUBTOPIC_GAP_BASES as readonly string[]).includes(basisRaw)) continue;
    const basisType = basisRaw as SubtopicGapBasis;

    let method: string | null = null;
    let object: string | null = null;
    if (basisType === 'matrix_hole') {
      const methodText = optionalText(record.method);
      const objectText = optionalText(record.object);
      if (!methodText || !objectText) continue;
      method = truncate(methodText, 50);
      object = truncate(objectText, 60);
      if (options.allowedMethods && !options.allowedMethods.has(method)) continue;
      if (options.allowedObjects && !options.allowedObjects.has(object)) continue;
    }

    const evidenceArticleIds = filterAllowedIds(record.evidence_article_ids, allowedArticleIds);
    if (evidenceArticleIds.length === 0) continue;

    const normalized = normalizeGapText(gap);
    if (seen.has(normalized)) continue;
    seen.add(normalized);

    out.push({
      gap: truncate(gap, 160),
      basisType,
      method,
      object,
      evidenceArticleIds,
    });
    if (out.length >= CLUSTER_LIMITS.subtopicMaxGaps) break;
  }

  // 解析语义与主题级空白一致：所有条目被证据/依据校验丢弃时返回空数组，
  // 不再抛错（抛错会让该子课题每轮永久失败重试）。仅缺少 gaps 数组本身才判定为响应格式错误。
  return out;
}

function normalizeGapText(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, '');
}

function truncate(value: string, max: number): string {
  const trimmed = value.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`;
}
