/**
 * 研究空白质量评测（纯函数，零 token）。
 *
 * 用于 golden set 回归与线上抽样评估：把「可验证的空白」拆成可量化指标，
 * 避免只凭主观阅读判断空白质量。指标口径：
 *   - duplicateRate：账本去重后减少的比例（越高说明跨轨重复越严重）；
 *   - groundedRate：去重后保留条目中带有效证据文献的比例；
 *   - structureCoverage：matrix_hole 条目是否完整携带 method × object；
 *   - maturityCoverage：被洞察报告回写成熟度的条目比例。
 */

import { dedupeGaps, type DedupeGapInput } from './gap-reconcile.js';

export interface GapQualityInput extends DedupeGapInput {
  maturityState?: string | null;
}

export interface GapQualityReport {
  /** 输入（原始账本）条目数 */
  total: number;
  /** 去重后保留条目数 */
  deduped: number;
  /** 去重合并比例 = (total - deduped) / total */
  duplicateRate: number;
  /** 去重后带证据文献的条目数 */
  grounded: number;
  groundedRate: number;
  /** 去重后结构化字段合法的条目数（matrix_hole 必须有 method/object） */
  structureValid: number;
  structureCoverage: number;
  /** 去重后被回写成熟度的条目数 */
  maturityAnnotated: number;
  maturityCoverage: number;
  basisDistribution: Record<string, number>;
  scopeDistribution: Record<string, number>;
  maturityDistribution: Record<string, number>;
  /** 结构非法的条目 id（仅 matrix_hole 缺失 method/object） */
  invalidStructureIds: number[];
  /** 无证据文献的条目 id */
  ungroundedIds: number[];
}

export function evaluateGapQuality(
  gaps: readonly GapQualityInput[],
  options: { dedupeThreshold?: number } = {}
): GapQualityReport {
  const total = gaps.length;
  const dedupedEntries = dedupeGaps(gaps, { threshold: options.dedupeThreshold });
  const deduped = dedupedEntries.length;

  const basisDistribution: Record<string, number> = {};
  const scopeDistribution: Record<string, number> = {};
  const maturityDistribution: Record<string, number> = {};
  const invalidStructureIds: number[] = [];
  const ungroundedIds: number[] = [];
  let grounded = 0;
  let structureValid = 0;
  let maturityAnnotated = 0;

  for (const entry of dedupedEntries) {
    const gap = entry.gap;
    basisDistribution[gap.basis] = (basisDistribution[gap.basis] ?? 0) + 1;
    scopeDistribution[gap.scope] = (scopeDistribution[gap.scope] ?? 0) + 1;
    if (gap.maturityState) {
      maturityDistribution[gap.maturityState] = (maturityDistribution[gap.maturityState] ?? 0) + 1;
      maturityAnnotated += 1;
    }
    if (entry.evidenceArticleIds.length > 0) grounded += 1;
    else ungroundedIds.push(gap.id);

    const method = (gap.method ?? '').trim();
    const object = (gap.object ?? '').trim();
    const valid = gap.basis === 'matrix_hole' ? method.length > 0 && object.length > 0 : true;
    if (valid) structureValid += 1;
    else invalidStructureIds.push(gap.id);
  }

  return {
    total,
    deduped,
    duplicateRate: total === 0 ? 0 : (total - deduped) / total,
    grounded,
    groundedRate: deduped === 0 ? 0 : grounded / deduped,
    structureValid,
    structureCoverage: deduped === 0 ? 0 : structureValid / deduped,
    maturityAnnotated,
    maturityCoverage: deduped === 0 ? 0 : maturityAnnotated / deduped,
    basisDistribution,
    scopeDistribution,
    maturityDistribution,
    invalidStructureIds,
    ungroundedIds,
  };
}
