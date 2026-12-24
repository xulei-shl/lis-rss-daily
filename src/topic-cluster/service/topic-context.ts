/**
 * 子课题侧的主题级上下文（零 token）。
 *
 * 子课题独立空白与深度综述过去只看局部成员，容易与主题级结论重复或错位。
 * 这里把确定性的主题级信号（全局矩阵、时效、主题级空白与其他分面已有空白）
 * 渲染成文本，经现有 SUBTOPIC_STATS / GROUP_STATS 注入提示词（不新增模板变量，
 * 保持用户自定义提示词兼容），并纳入缓存键。
 */

import type { ClusterTopicGapsSelection } from '../../db.js';
import type { MetricRow } from '../repo/metrics.js';
import { renderMatrixSummary, type MatrixResult } from './matrix.js';
import { renderStaleness } from './metrics-builder.js';

export interface TopicContextGap {
  id: number;
  gap: string;
  basis: string;
  scope: 'topic' | 'subtopic';
  subtopicKey: string | null;
}

export interface TopicReviewContext {
  matrix: MatrixResult | null;
  metrics: MetricRow[];
  gaps: TopicContextGap[];
  staleness: string | null;
}

export function buildTopicReviewContext(input: {
  metrics: readonly MetricRow[];
  gaps: readonly ClusterTopicGapsSelection[];
  matrix?: MatrixResult | null;
  now?: Date;
}): TopicReviewContext {
  const metrics = [...input.metrics];
  const gaps = input.gaps.map((gap) => ({
    id: gap.id,
    gap: truncate(gap.gap, 160),
    basis: gap.basis,
    scope: gap.scope === 'subtopic' ? ('subtopic' as const) : ('topic' as const),
    subtopicKey: gap.subtopic_key ? gap.subtopic_key.replace(/^rv-/, '') : null,
  }));
  const staleness = input.now
    ? renderStaleness(metrics, input.now)
    : renderStaleness(metrics);
  return {
    matrix: input.matrix ?? null,
    metrics,
    gaps,
    staleness,
  };
}

export interface RenderTopicContextOptions {
  /** 当前子课题归属 key（用于排除自身空白） */
  selfSubtopicKey?: string | null;
  /** 是否附带其他子课题已有空白（子课题空白生成时注入；深度综述默认不带，避免级联重算） */
  includeOtherSubtopicGaps?: boolean;
  maxTopicGaps?: number;
  maxOtherSubtopicGaps?: number;
}

export function renderTopicContextForSubtopic(
  context: TopicReviewContext,
  options: RenderTopicContextOptions = {}
): string {
  const sections: string[] = [];
  const matrix = context.matrix;
  if (matrix && (matrix.methods.length > 0 || matrix.objects.length > 0)) {
    sections.push(
      [
        '【全主题方法 × 对象矩阵（供对比本子课题局部分布，避免重复或错位判断）】',
        renderMatrixSummary(matrix, 10, 8),
      ].join('\n')
    );
  }

  if (context.staleness) {
    sections.push(context.staleness);
  }

  const maxTopicGaps = options.maxTopicGaps ?? 8;
  const topicGaps = context.gaps.filter((gap) => gap.scope === 'topic');
  if (topicGaps.length > 0) {
    sections.push(
      [
        `【主题级已有空白（最多展示 ${maxTopicGaps} 条，避免重复提出；若需补充证据或新视角请明确区分）】`,
        ...topicGaps.slice(0, maxTopicGaps).map((gap) => `- [${gap.basis}] ${gap.gap}`),
      ].join('\n')
    );
  }

  if (options.includeOtherSubtopicGaps) {
    const selfKey = options.selfSubtopicKey
      ? options.selfSubtopicKey.replace(/^rv-/, '')
      : null;
    const maxOther = options.maxOtherSubtopicGaps ?? 10;
    const otherGaps = context.gaps.filter(
      (gap) =>
        gap.scope === 'subtopic' &&
        gap.subtopicKey !== null &&
        (selfKey === null || gap.subtopicKey !== selfKey)
    );
    if (otherGaps.length > 0) {
      sections.push(
        [
          `【其他子课题已有空白（最多展示 ${maxOther} 条，仅用于避免重复；不要引用其他子课题成员文献）】`,
          ...otherGaps
            .slice(0, maxOther)
            .map((gap) => `- [${gap.basis}] ${gap.gap}（子课题：${gap.subtopicKey}）`),
        ].join('\n')
      );
    }
  }

  return sections.join('\n\n');
}

function truncate(value: string, max: number): string {
  const trimmed = value.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`;
}
