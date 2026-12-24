/**
 * 研究空白质量与对账去重回归测试（纯函数，不触碰 data/ 真实库，不调用 LLM）。
 *
 * 覆盖：
 *   1. dedupeGaps：精确文本 / matrix_hole 方法×对象 / embedding 阈值去重、优先级与证据合并；
 *   2. evaluateGapQuality：golden set 指标口径（重复率、可回链率、结构覆盖率、成熟度覆盖率）；
 *   3. topic-context：子课题侧主题矩阵 / 时效 / 主题级与其他分面空白摘要渲染与去重边界；
 *   4. 阶段 B matrix_hole 必须带 method/object 且落在输入矩阵的真实空缺上；
 *   5. buildGapMembers 严格尊重字符预算；小样本子课题注入主题矩阵切片。
 */

import assert from 'node:assert/strict';

import type { MetricRow } from '../src/topic-cluster/repo/metrics.js';
import type { TopicMemberView } from '../src/topic-cluster/service/member-view.js';
import type { ParadigmInput } from '../src/topic-cluster/llm/analysis.js';
import type { ClusterTopicGapsSelection } from '../src/db.js';
import type { MatrixResult } from '../src/topic-cluster/service/matrix.js';
import { parsePhaseB } from '../src/topic-cluster/llm/analysis.js';
import { dedupeGaps, type DedupeGapInput } from '../src/topic-cluster/service/gap-reconcile.js';
import { evaluateGapQuality, type GapQualityInput } from '../src/topic-cluster/service/gap-quality.js';
import {
  buildTopicReviewContext,
  renderTopicContextForSubtopic,
} from '../src/topic-cluster/service/topic-context.js';
import {
  buildGapMembers,
  buildReviewGroups,
} from '../src/topic-cluster/service/review-builder.js';

let passed = 0;
function check(name: string, fn: () => void): void {
  try {
    fn();
    passed += 1;
    console.log('  ✓ ' + name);
  } catch (error) {
    console.error('  ✗ ' + name);
    throw error;
  }
}

function gap(overrides: Partial<GapQualityInput> & Pick<DedupeGapInput, 'id' | 'gap'>): GapQualityInput {
  return {
    basis: 'limitation',
    scope: 'topic',
    subtopicKey: null,
    method: null,
    object: null,
    evidenceArticleIds: [],
    embedding: null,
    ...overrides,
  };
}

function metricRow(period: string): MetricRow {
  return {
    topicId: 1,
    period,
    addedLinkedCount: 2,
    addedPrimaryCount: 2,
    cumulativeLinkedCount: 2,
    cumulativePrimaryCount: 2,
    activeAngleCount: 1,
    avgSimilarity: 0.9,
    centroidDrift: null,
    methodEntropy: 0.5,
    objectEntropy: 0.4,
  };
}

function matrixHoleGap(id: number, method: string, object: string): MatrixResult['holes'][number] {
  return { method, object, methodCount: 2, objectCount: 2, weight: 2 };
}

function makeMatrix(): MatrixResult {
  return {
    methods: ['实验研究', '问卷调查'],
    objects: ['高校图书馆', '公共图书馆'],
    cells: [
      { method: '实验研究', object: '高校图书馆', count: 3, articleIds: [1, 2, 3] },
      { method: '问卷调查', object: '公共图书馆', count: 2, articleIds: [4, 5] },
    ],
    holes: [
      matrixHoleGap(1, '实验研究', '公共图书馆'),
      matrixHoleGap(2, '问卷调查', '高校图书馆'),
    ],
  };
}

function makeMember(
  id: number,
  methodKey: string,
  objectKey: string,
  textPad = ''
): TopicMemberView {
  const vector = new Float32Array(8);
  vector[0] = 1;
  return {
    articleId: id,
    vector,
    eventDate: '2025-01-0' + Math.min(id, 9),
    precision: 'day',
    methodKeys: [methodKey],
    objectKeys: [objectKey],
    similarity: 0.9,
    isPrimary: true,
    rank: id,
    facet: {
      research_question: '研究问题 ' + id + textPad,
      method: methodKey,
      study_object: objectKey,
      core_finding: '核心发现 ' + id + textPad,
      limitation: '自陈局限 ' + id + textPad,
      evidence_quotes: [],
    },
  };
}

/* ── 1. 去重 ── */

check('dedupeGaps：精确文本去重，按子课题优先级保留并合并证据', () => {
  const result = dedupeGaps([
    gap({
      id: 1,
      gap: '跨馆样本不足',
      scope: 'topic',
      evidenceArticleIds: [1, 2],
    }),
    gap({
      id: 2,
      gap: '  跨馆样本不足  ',
      scope: 'subtopic',
      subtopicKey: 'sub-a',
      evidenceArticleIds: [3],
    }),
  ]);
  assert.equal(result.length, 1);
  assert.equal(result[0].gap.id, 2);
  assert.deepEqual(result[0].evidenceArticleIds, [3, 1, 2]);
  assert.deepEqual(result[0].mergedIds, [1]);
});

check('dedupeGaps：同 matrix_hole 方法×对象视为重复（即使文本不同）', () => {
  const result = dedupeGaps([
    gap({
      id: 1,
      gap: '缺少实验研究在公共图书馆的验证',
      basis: 'matrix_hole',
      method: '实验研究',
      object: '公共图书馆',
      evidenceArticleIds: [1],
    }),
    gap({
      id: 2,
      gap: '公共图书馆场景需实验证据',
      basis: 'matrix_hole',
      method: ' 实验研究 ',
      object: '公共图书馆',
      evidenceArticleIds: [2],
    }),
    gap({
      id: 3,
      gap: '另一种空缺',
      basis: 'matrix_hole',
      method: '问卷调查',
      object: '高校图书馆',
      evidenceArticleIds: [3],
    }),
  ]);
  assert.equal(result.length, 2);
  assert.equal(result[0].gap.id, 1);
  assert.deepEqual(result[0].evidenceArticleIds, [1, 2]);
  assert.equal(result[1].gap.id, 3);
});

check('dedupeGaps：embedding 余弦达到阈值才合并，低于阈值各自保留', () => {
  const a = new Float32Array([1, 0]);
  const near = new Float32Array([0.95, Math.sqrt(1 - 0.95 * 0.95)]);
  const far = new Float32Array([0.7, Math.sqrt(1 - 0.7 * 0.7)]);
  const similar = dedupeGaps([
    gap({
      id: 1,
      gap: '跨场景方法迁移验证不足',
      scope: 'topic',
      embedding: a,
      evidenceArticleIds: [1],
    }),
    gap({
      id: 2,
      gap: '跨场景方法迁移缺乏验证',
      scope: 'subtopic',
      subtopicKey: 'sub-a',
      embedding: near,
      evidenceArticleIds: [2],
    }),
  ]);
  assert.equal(similar.length, 1);
  assert.deepEqual(similar[0].evidenceArticleIds, [2, 1]);

  const distinct = dedupeGaps([
    gap({
      id: 1,
      gap: '跨场景方法迁移验证不足',
      scope: 'topic',
      embedding: a,
      evidenceArticleIds: [1],
    }),
    gap({
      id: 2,
      gap: '跨场景方法迁移缺乏验证',
      scope: 'subtopic',
      subtopicKey: 'sub-a',
      embedding: far,
      evidenceArticleIds: [2],
    }),
  ]);
  assert.equal(distinct.length, 2);

  // 同一子课题的不同空白即使共享证据向量（相同 embedding）也不合并
  const sameTrack = dedupeGaps([
    gap({
      id: 1,
      gap: '跨场景方法迁移验证不足',
      scope: 'subtopic',
      subtopicKey: 'sub-a',
      embedding: a,
      evidenceArticleIds: [1],
    }),
    gap({
      id: 2,
      gap: '跨场景方法迁移缺乏验证',
      scope: 'subtopic',
      subtopicKey: 'sub-a',
      embedding: a,
      evidenceArticleIds: [2],
    }),
  ]);
  assert.equal(sameTrack.length, 2);
});

check('dedupeGaps：同 scope 下证据更多、非 llm_analysis 优先', () => {
  const result = dedupeGaps([
    gap({ id: 1, gap: '同题空白', basis: 'llm_analysis', evidenceArticleIds: [1] }),
    gap({ id: 2, gap: '同题空白', basis: 'limitation', evidenceArticleIds: [2, 3] }),
    gap({ id: 3, gap: '同题空白', basis: 'limitation', evidenceArticleIds: [4] }),
  ]);
  assert.equal(result.length, 1);
  assert.equal(result[0].gap.id, 2);
  assert.deepEqual(result[0].evidenceArticleIds, [2, 3, 4, 1]);
});

/* ── 2. 质量评测 golden set ── */

check('evaluateGapQuality：golden set 指标计算正确', () => {
  const fixture: GapQualityInput[] = [
    gap({
      id: 1,
      gap: '实验研究未覆盖公共图书馆',
      basis: 'matrix_hole',
      scope: 'subtopic',
      subtopicKey: 'sub-a',
      method: '实验研究',
      object: '公共图书馆',
      evidenceArticleIds: [1, 2],
      maturityState: 'closing',
    }),
    gap({
      id: 2,
      gap: '实验研究未覆盖公共图书馆',
      basis: 'matrix_hole',
      scope: 'topic',
      method: '实验研究',
      object: '公共图书馆',
      evidenceArticleIds: [3],
    }),
    gap({
      id: 3,
      gap: '样本局限',
      basis: 'limitation',
      evidenceArticleIds: [1],
    }),
    gap({
      id: 4,
      gap: '缺少对象字段的矩阵空白',
      basis: 'matrix_hole',
      method: '问卷调查',
      evidenceArticleIds: [],
    }),
    gap({
      id: 5,
      gap: '跨区域验证不足',
      basis: 'llm_analysis',
      scope: 'subtopic',
      subtopicKey: 'sub-b',
      evidenceArticleIds: [2],
      maturityState: 'unaddressed',
    }),
    gap({
      id: 6,
      gap: '主题间迁移空白',
      basis: 'cross_topic_gap',
      evidenceArticleIds: [3],
      maturityState: 'opening',
    }),
  ];
  const report = evaluateGapQuality(fixture);
  assert.equal(report.total, 6);
  assert.equal(report.deduped, 5);
  assert.equal(report.duplicateRate, 1 / 6);
  assert.equal(report.grounded, 4);
  assert.equal(report.groundedRate, 4 / 5);
  assert.equal(report.structureValid, 4);
  assert.equal(report.structureCoverage, 4 / 5);
  assert.equal(report.maturityAnnotated, 3);
  assert.equal(report.maturityCoverage, 3 / 5);
  assert.deepEqual(report.invalidStructureIds, [4]);
  assert.deepEqual(report.ungroundedIds, [4]);
  assert.deepEqual(report.basisDistribution, {
    matrix_hole: 2,
    limitation: 1,
    llm_analysis: 1,
    cross_topic_gap: 1,
  });
  assert.deepEqual(report.scopeDistribution, { subtopic: 2, topic: 3 });
  assert.deepEqual(report.maturityDistribution, {
    closing: 1,
    unaddressed: 1,
    opening: 1,
  });
});

/* ── 3. 子课题侧主题上下文 ── */

check('topic-context：渲染主题矩阵/时效/主题级与其他分面摘要，并排除自身空白', () => {
  const gaps = [
    {
      id: 11,
      gap: '主题级陈旧空白',
      basis: 'staleness',
      scope: 'topic',
      subtopic_key: null,
    },
    {
      id: 12,
      gap: '本子课题已有空白',
      basis: 'llm_analysis',
      scope: 'subtopic',
      subtopic_key: 'sub-a',
    },
    {
      id: 13,
      gap: '其他子课题已有空白',
      basis: 'limitation',
      scope: 'subtopic',
      subtopic_key: 'rv-sub-b',
    },
  ] as unknown as ClusterTopicGapsSelection[];
  const context = buildTopicReviewContext({
    metrics: [metricRow('2024-06')],
    gaps,
    matrix: makeMatrix(),
    now: new Date('2025-01-15T00:00:00.000Z'),
  });

  const reviewText = renderTopicContextForSubtopic(context, {
    selfSubtopicKey: 'sub-a',
    includeOtherSubtopicGaps: false,
  });
  assert.ok(reviewText.includes('全主题方法 × 对象矩阵'));
  assert.ok(reviewText.includes('时效缺口'));
  assert.ok(reviewText.includes('主题级已有空白'));
  assert.ok(reviewText.includes('主题级陈旧空白'));
  assert.ok(!reviewText.includes('本子课题已有空白'));
  assert.ok(!reviewText.includes('其他子课题已有空白'));

  const gapText = renderTopicContextForSubtopic(context, {
    selfSubtopicKey: 'sub-a',
    includeOtherSubtopicGaps: true,
  });
  assert.ok(gapText.includes('其他子课题已有空白'));
  assert.ok(gapText.includes('子课题：sub-b'));
  assert.ok(!gapText.includes('本子课题已有空白'));
});

/* ── 4. 主题级 matrix_hole 校验 ── */

check('阶段 B matrix_hole 必须带方法/对象且落在输入矩阵真实空缺上', () => {
  const synthesis = {
    theoreticalBasis: null,
    studyObjectsSummary: null,
    methodologySummary: null,
    consensus: [],
    controversies: [],
    historicalStages: null,
  };
  const input: ParadigmInput = {
    userId: 1,
    topicName: '测试主题',
    topicKeywords: ['测试'],
    statsText: '',
    threadsJson: '',
    matrixSummary: '',
    changeContext: '',
    allowedArticleIds: new Set([1]),
    evidenceByArticleId: new Map(),
    anglePatterns: new Map(),
    synthesis,
    matrix: makeMatrix(),
  };
  const result = parsePhaseB(
    {
      paradigm_reviews: [],
      gaps: [
        {
          gap: '真实矩阵空缺',
          basis: 'matrix_hole',
          method: '实验研究',
          object: '公共图书馆',
          evidence_article_ids: [1],
        },
        {
          gap: '已被覆盖的组合',
          basis: 'matrix_hole',
          method: '实验研究',
          object: '高校图书馆',
          evidence_article_ids: [1],
        },
        {
          gap: '缺少方法对象',
          basis: 'matrix_hole',
          evidence_article_ids: [1],
        },
        {
          gap: '方法不在矩阵中',
          basis: 'matrix_hole',
          method: '虚构方法',
          object: '公共图书馆',
          evidence_article_ids: [1],
        },
        {
          gap: '对象不在矩阵中',
          basis: 'matrix_hole',
          method: '实验研究',
          object: '虚构对象',
          evidence_article_ids: [1],
        },
      ],
    },
    input
  );
  assert.equal(result.gaps.length, 1);
  assert.equal(result.gaps[0].gap, '真实矩阵空缺');
  assert.equal(result.gaps[0].method, '实验研究');
  assert.equal(result.gaps[0].object, '公共图书馆');
});

/* ── 5. 预算与主题矩阵切片 ── */

check('buildGapMembers：严格尊重字符预算，不再强制塞满 6 条', () => {
  const pad = ' ' + '超长切面文本'.repeat(30);
  const scored = Array.from({ length: 24 }, (_, idx) =>
    makeMember(idx + 1, '实验研究', '高校图书馆', pad)
  );
  const tiny = buildGapMembers(scored, new Map(), 10);
  assert.equal(tiny.length, 0);

  const limited = buildGapMembers(scored, new Map(), 900);
  assert.ok(limited.length < 6, '期望少于 6 条，实际 ' + limited.length);
  assert.ok(limited.length >= 1);
  assert.ok(JSON.stringify(limited, null, 2).length <= 900);

  const full = buildGapMembers(scored, new Map(), 1_000_000);
  assert.equal(full.length, 24);
});

check('小样本子课题统计注入主题级矩阵切片', () => {
  const members = [
    makeMember(1, '实验研究', '高校图书馆'),
    makeMember(2, '问卷调查', '高校图书馆'),
  ];
  const groups = buildReviewGroups(members, new Map(), { topicMatrix: makeMatrix() });
  assert.equal(groups.length, 1);
  assert.ok(groups[0].gapStatsText.includes('全主题矩阵切片'));
  assert.ok(groups[0].gapStatsText.includes('已有：实验研究 × 高校图书馆'));
  assert.ok(groups[0].gapStatsText.includes('实验研究 × 公共图书馆'));
});

console.log('\n研究空白质量与对账测试通过：' + passed + ' 项');
