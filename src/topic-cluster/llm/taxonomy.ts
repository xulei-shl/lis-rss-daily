/**
 * 周度子主题分类判官（LLM 语义裁定）。
 *
 * 只负责产出结构化裁定动作；所有约束校验与落库由
 * domain/subtopics.ts + service/partition-builder.ts 执行，
 * 任何越界/非法输出都会抛 ClusterSchemaError 并回退规则分区。
 */

import { CLUSTER_CONFIG, CLUSTER_TASKS } from '../config.js';
import type { TaxonomyJudgeGroupAction } from '../domain/subtopics.js';
import { runClusterJsonTask } from './client.js';
import { ClusterSchemaError, optionalText } from './schema.js';

export interface TaxonomyJudgeInput {
  userId: number;
  topicName: string;
  topicKeywords: string[];
  subtopicsJson: string;
}

export interface TaxonomyJudgeOutput {
  actions: TaxonomyJudgeGroupAction[];
}

export async function synthesizeTaxonomyJudgement(
  input: TaxonomyJudgeInput
): Promise<TaxonomyJudgeOutput> {
  return runClusterJsonTask<TaxonomyJudgeOutput>({
    userId: input.userId,
    taskType: CLUSTER_TASKS.judge,
    promptType: 'cluster_taxonomy_judge',
    label: 'cluster_taxonomy_judge',
    maxTokens: CLUSTER_CONFIG.taxonomyJudgeOutputTokens,
    temperature: 0.1,
    variables: {
      TOPIC_NAME: input.topicName,
      TOPIC_KEYWORDS: input.topicKeywords.join('、') || '未提供',
      SUBTOPICS_JSON: input.subtopicsJson,
    },
    validate: (raw) => parseTaxonomyJudgeOutput(raw),
  });
}

export function parseTaxonomyJudgeOutput(raw: Record<string, unknown>): TaxonomyJudgeOutput {
  if (!Array.isArray(raw.subtopics)) {
    throw new ClusterSchemaError('分类判官响应缺少 subtopics 数组');
  }
  const actions: TaxonomyJudgeGroupAction[] = [];
  for (const item of raw.subtopics) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const subtopicKey = typeof record.subtopic_key === 'string' ? record.subtopic_key.trim() : '';
    if (!subtopicKey) {
      throw new ClusterSchemaError('分类判官条目缺少 subtopic_key');
    }
    const labelRaw = optionalText(record.label);
    const mergeInto = optionalText(record.merge_into);
    const moveTargetKey = optionalText(record.move_target_key);
    const splitLabel = optionalText(record.split_label);
    actions.push({
      subtopicKey,
      label: labelRaw,
      mergeInto,
      moveArticleIds: parseIdList(record.move_article_ids),
      moveTargetKey,
      splitArticleIds: parseIdList(record.split_article_ids),
      splitLabel,
    });
  }
  if (actions.length === 0) {
    throw new ClusterSchemaError('分类判官未返回任何子主题裁定');
  }
  return { actions };
}

function parseIdList(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const ids: number[] = [];
  for (const item of value) {
    const num = Number(item);
    if (Number.isInteger(num) && num > 0 && !ids.includes(num)) ids.push(num);
  }
  return ids;
}
