/**
 * 研究空白链路修复回归测试（纯函数 + 临时 SQLite，不触碰 data/ 真实库，不调用 LLM）。
 *
 * 覆盖：
 *   1. 空白物化失败/不一致后的重试与空结果同步（ensureTopicGapsMaterialized）；
 *   2. 子课题空白空结果的缓存命中判定与综述行缓存指纹持久化；
 *   3. 指标/时效（metrics/staleness）纳入主题分析输入指纹；
 *   4. 主题级空白归属映射到稳定的综述 review_key（与 review-runner 同源匹配）；
 *   5. 阶段 B 空白 basis 越界不再默认降级为 limitation，而是整条丢弃。
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import type { MetricRow } from '../src/topic-cluster/repo/metrics.js';
import type { AnalysisGap, ParadigmInput } from '../src/topic-cluster/llm/analysis.js';
import type { TopicMemberView } from '../src/topic-cluster/service/member-view.js';

const dbPath = path.join(tmpdir(), `cluster-gap-pipeline-test-${process.pid}-${Date.now()}.db`);
process.env.DATABASE_PATH = dbPath;

let passed = 0;
function check(name: string, fn: () => void): void {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    console.error(`  ✗ ${name}`);
    throw error;
  }
}
async function checkAsync(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    console.error(`  ✗ ${name}`);
    throw error;
  }
}

function makeVector(a: number, b: number, dim = 8): Float32Array {
  const vector = new Float32Array(dim);
  vector[0] = a;
  vector[1] = b;
  const norm = Math.sqrt(a * a + b * b) || 1;
  vector[0] /= norm;
  vector[1] /= norm;
  return vector;
}

function makeMember(id: number, vector: Float32Array, method: string, objectKey: string): TopicMemberView {
  return {
    articleId: id,
    vector,
    eventDate: `2025-0${id}-01`,
    precision: 'day',
    methodKeys: [method],
    objectKeys: [objectKey],
    similarity: 0.9,
    isPrimary: true,
    rank: id,
    facet: {
      research_question: `研究问题 ${id}`,
      method,
      study_object: objectKey,
      core_finding: `核心发现 ${id}`,
      limitation: `自陈局限 ${id}`,
      evidence_quotes: [],
    },
  };
}

function makePilotMembers(): TopicMemberView[] {
  return [
    makeMember(1, makeVector(1, 0), '实验研究', '高校图书馆'),
    makeMember(2, makeVector(1, 0.02), '实验研究', '高校图书馆'),
    makeMember(3, makeVector(0, 1), '问卷调查', '公共图书馆'),
    makeMember(4, makeVector(0.02, 1), '问卷调查', '公共图书馆'),
  ];
}

async function main(): Promise<void> {
  /* ── 先建临时库，再动态导入会触发 src/config / db 初始化的模块 ── */
  const sqlDir = path.join(process.cwd(), 'sql');
  const bootstrap = new Database(dbPath);
  for (const file of [
    '045_add_topic_cluster.sql',
    '050_add_cluster_run_logs.sql',
    '051_add_cluster_reviews_insights.sql',
    '053_add_gap_subtopic_key.sql',
    '054_add_gap_scope.sql',
    '059_add_review_gaps_hash.sql',
    '060_add_gap_relation_fields.sql',
    '062_add_gap_maturity.sql',
    '065_add_cluster_subtopics.sql',
  ]) {
    bootstrap.exec(
      (await import('node:fs')).readFileSync(path.join(sqlDir, file), 'utf8')
    );
  }
  bootstrap.exec(
    'CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY); INSERT OR IGNORE INTO users (id) VALUES (1);'
  );
  bootstrap.close();

  const { closeDb } = await import('../src/db.js');
  const { vectorToBlob } = await import('../src/topic-cluster/domain/vector.js');
  const { createSet } = await import('../src/topic-cluster/repo/sets.js');
  const {
    insertTopic,
    clearTopicDirty,
    listDirtyTopics,
    markStaleTopicsDirty,
  } = await import('../src/topic-cluster/repo/topics.js');
  const { replaceTopicMetrics } = await import('../src/topic-cluster/repo/metrics.js');
  const {
    ensureTopicGapsMaterialized,
    areTopicGapsMaterialized,
    materializeTopicGaps,
  } = await import('../src/topic-cluster/service/gap-materializer.js');
  const { listActiveGapsByTopic } = await import('../src/topic-cluster/repo/gaps.js');
  const {
    insertReview,
    setReviewGapsInputHash,
    listActiveReviewsByTopic,
    updateReview,
  } = await import('../src/topic-cluster/repo/reviews.js');
  const {
    buildReviewGroups,
    partitionReviewGroups,
    resolveSubtopicTargets,
  } = await import('../src/topic-cluster/service/review-builder.js');
  const { shouldReuseSubtopicGaps } = await import('../src/topic-cluster/service/gap-cache.js');
  const { buildMetricsFingerprint } = await import('../src/topic-cluster/service/metrics-builder.js');
  const { computeInputHash } = await import('../src/topic-cluster/service/analysis-runner.js');
  const { parsePhaseB } = await import('../src/topic-cluster/llm/analysis.js');

  try {
    await createSet({
      version: 1,
      triggerReason: 'init',
      embeddingModel: 'test',
      embeddingDim: 8,
      facetContractVersion: 'v2',
      initThreshold: 0.65,
    });

    const members = makePilotMembers();
    const topicName = '智慧图书馆服务';

    async function createTopic(slug: string): Promise<number> {
      return insertTopic({
        userId: 1,
        setVersion: 1,
        slug,
        name: topicName,
        keywords: ['智慧图书馆', '服务'],
        centroid: vectorToBlob(makeVector(1, 1)),
        centroidDim: 8,
        firstEventDate: '2025-01-01',
        lastEventDate: '2025-02-01',
      });
    }

    const topicForSync = await createTopic('t-gap-sync');
    const topicForMapping = await createTopic('t-gap-mapping');
    const topicForReview = await createTopic('t-gap-review-cache');

    /* ── 1 & 4/2 纯函数部分 ── */

    check('basis 越界/缺失不再默认降级为 limitation，而是整条丢弃', () => {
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
        topicName,
        topicKeywords: ['智慧图书馆'],
        statsText: '',
        threadsJson: '',
        matrixSummary: '',
        changeContext: '',
        allowedArticleIds: new Set([1]),
        evidenceByArticleId: new Map(),
        anglePatterns: new Map(),
        synthesis,
      };
      const result = parsePhaseB(
        {
          paradigm_reviews: [],
          gaps: [
            { gap: '未知依据', basis: 'made_up', evidence_article_ids: [1], evidence_scope: 'topic' },
            { gap: '缺失依据', evidence_article_ids: [1], evidence_scope: 'topic' },
            { gap: '大小写不符', basis: 'MATRIX_HOLE', evidence_article_ids: [1], evidence_scope: 'topic' },
            { gap: '合法局限空白', basis: 'limitation', evidence_article_ids: [1], evidence_scope: 'topic' },
          ],
        },
        input
      );
      assert.equal(result.gaps.length, 1);
      assert.equal(result.gaps[0].gap, '合法局限空白');
      assert.equal(result.gaps[0].basis, 'limitation');
    });

    check('指标/时效指纹随指标值、当前月份变化，同输入保持稳定', () => {
      const rows: MetricRow[] = [
        {
          topicId: 1,
          period: '2025-01',
          addedLinkedCount: 2,
          addedPrimaryCount: 2,
          cumulativeLinkedCount: 2,
          cumulativePrimaryCount: 2,
          activeAngleCount: 1,
          avgSimilarity: 0.9,
          centroidDrift: null,
          methodEntropy: 0.5,
          objectEntropy: 0.4,
        },
        {
          topicId: 1,
          period: '2025-02',
          addedLinkedCount: 1,
          addedPrimaryCount: 1,
          cumulativeLinkedCount: 3,
          cumulativePrimaryCount: 3,
          activeAngleCount: 2,
          avgSimilarity: 0.8,
          centroidDrift: 0.01,
          methodEntropy: 0.6,
          objectEntropy: 0.5,
        },
      ];
      const jan = new Date('2026-01-15T00:00:00.000Z');
      const jun = new Date('2026-06-15T00:00:00.000Z');
      const base = buildMetricsFingerprint(rows, jan);
      assert.equal(buildMetricsFingerprint(JSON.parse(JSON.stringify(rows)), jan), base);
      assert.notEqual(
        buildMetricsFingerprint([{ ...rows[0], addedLinkedCount: 9 }, rows[1]], jan),
        base
      );
      assert.notEqual(buildMetricsFingerprint(rows, jun), base);
    });

    check('主题分析指纹包含 metrics/staleness 与关键词变化', () => {
      const baseInput = {
        topicId: 1,
        name: topicName,
        keywords: ['智慧图书馆', '服务'],
        metricsSignature: 'metrics-a',
        promptSignature: 'phaseA:a|phaseB:b',
        memberIds: [1, 2],
        facetTexts: ['f1', 'f2'],
        angleKeys: ['a-1:linear'],
        representativeIds: [1],
        relatedTopicSignature: [],
      };
      const base = computeInputHash(baseInput);
      assert.equal(computeInputHash({ ...baseInput, keywords: ['智慧图书馆'] }) !== base, true);
      assert.equal(computeInputHash({ ...baseInput, metricsSignature: 'metrics-b' }) !== base, true);
      assert.equal(computeInputHash({ ...baseInput, promptSignature: 'phaseA:a|phaseB:c' }) !== base, true);
      assert.equal(computeInputHash(baseInput), base);
    });

    check('子课题空白缓存：空结果凭综述行 gaps_input_hash 命中，旧/强制场景不命中', () => {
      // 旧实现只看 existing.length > 0，空结果永远不命中
      assert.equal(
        shouldReuseSubtopicGaps({
          force: false,
          cachedHash: 'h1',
          inputHash: 'h1',
          existingHashes: [],
        }),
        true
      );
      assert.equal(
        shouldReuseSubtopicGaps({
          force: true,
          cachedHash: 'h1',
          inputHash: 'h1',
          existingHashes: [],
        }),
        false
      );
      assert.equal(
        shouldReuseSubtopicGaps({
          force: false,
          cachedHash: null,
          inputHash: 'h1',
          existingHashes: [],
        }),
        false
      );
      assert.equal(
        shouldReuseSubtopicGaps({
          force: false,
          cachedHash: 'old',
          inputHash: 'h1',
          existingHashes: [],
        }),
        false
      );
      // 兼容旧数据：行存在且指纹全部匹配即可命中
      assert.equal(
        shouldReuseSubtopicGaps({
          force: false,
          cachedHash: null,
          inputHash: 'h1',
          existingHashes: ['h1', 'h1'],
        }),
        true
      );
      // 行指纹不一致视为脏数据，重新生成
      assert.equal(
        shouldReuseSubtopicGaps({
          force: false,
          cachedHash: 'h1',
          inputHash: 'h1',
          existingHashes: ['h1', 'stale'],
        }),
        false
      );
    });

    check('空白子课题划分与深度综述分组 1:1 一致', () => {
      const groups = buildReviewGroups(members, new Map());
      const partitions = partitionReviewGroups(members);
      assert.equal(partitions.length, groups.length);
      assert.equal(partitions.length, 2);
      for (let i = 0; i < groups.length; i += 1) {
        assert.equal(partitions[i].key, groups[i].key);
        assert.equal(partitions[i].subtopicKey, groups[i].subtopicKey);
        assert.deepEqual(partitions[i].memberIds, groups[i].memberIds);
      }
    });

    check('归属映射复用已有综述的稳定 review_key，未匹配时回退本轮划分 key', () => {
      const partitions = partitionReviewGroups(members);
      const existing = [
        {
          id: 9,
          review_key: 'rv-legacy-sub',
          member_ids_json: JSON.stringify(partitions[0].memberIds),
        },
      ];
      const targets = resolveSubtopicTargets(partitions, existing);
      assert.equal(targets[0].key, 'legacy-sub');
      assert.deepEqual(targets[0].memberIds, partitions[0].memberIds);
      assert.equal(targets[1].key, partitions[1].subtopicKey);
    });

    /* ── DB 集成部分 ── */

    await checkAsync('空白物化同步检查：无行/过期行/空结果均触发重试，一致时跳过', async () => {
      const gapA: AnalysisGap = {
        gap: '缺少年度纵向追踪实验',
        basis: 'matrix_hole',
        evidenceArticleIds: [1, 2],
        evidenceScope: 'topic',
        method: '实验研究',
        object: '高校图书馆',
      };
      const gapB: AnalysisGap = {
        gap: '跨机构比较样本不足',
        basis: 'limitation',
        evidenceArticleIds: [3, 4],
        evidenceScope: 'topic',
      };
      const inputFor = (
        gaps: AnalysisGap[],
        sourceAnalysisHash: string
      ) => ({
        userId: 1,
        setVersion: 1,
        topicId: topicForSync,
        gaps,
        members,
        topicCentroid: makeVector(1, 1),
        sourceAnalysisHash,
      });

      // 首次物化
      const first = await ensureTopicGapsMaterialized(inputFor([gapA], 'hash-1'));
      assert.equal(first.ok, true);
      assert.equal(first.retried, true);
      const rows1 = await listActiveGapsByTopic(topicForSync);
      assert.equal(rows1.length, 1);
      assert.equal(rows1[0].source_analysis_hash, 'hash-1');

      // 一致时跳过，不重写
      const second = await ensureTopicGapsMaterialized(inputFor([gapA], 'hash-1'));
      assert.equal(second.ok, true);
      assert.equal(second.retried, false);

      // 旧分析指纹残留（例如上次物化失败）→ 检测并重试替换
      assert.equal(
        areTopicGapsMaterialized(rows1, 'hash-2', 1),
        false
      );
      const retried = await ensureTopicGapsMaterialized(inputFor([gapB], 'hash-2'));
      assert.equal(retried.ok, true);
      assert.equal(retried.retried, true);
      const rows2 = await listActiveGapsByTopic(topicForSync);
      assert.equal(rows2.length, 1);
      assert.equal(rows2[0].gap, gapB.gap);
      assert.equal(rows2[0].source_analysis_hash, 'hash-2');

      // 新结果为空但旧行仍在：必须清空旧行并记住空结果同步状态
      assert.equal(areTopicGapsMaterialized(rows2, 'hash-3', 0), false);
      const cleared = await ensureTopicGapsMaterialized(inputFor([], 'hash-3'));
      assert.equal(cleared.ok, true);
      assert.equal(cleared.retried, true);
      assert.equal((await listActiveGapsByTopic(topicForSync)).length, 0);
      const emptyAgain = await ensureTopicGapsMaterialized(inputFor([], 'hash-3'));
      assert.equal(emptyAgain.ok, true);
      assert.equal(emptyAgain.retried, false);
      assert.equal(areTopicGapsMaterialized([], 'hash-3', 0), true);
    });

    await checkAsync('主题级空白归因使用权威子主题分区 key，与深度综述 1:1 对齐', async () => {
      const partitions = partitionReviewGroups(members);
      const firstPartition = partitions[0];
      const reviewId = await insertReview({
        userId: 1,
        setVersion: 1,
        topicId: topicForMapping,
        reviewKey: 'rv-legacy-gap-key',
        title: '既有子课题综述',
        abstract: '摘要',
        reviewJson: JSON.stringify({ sections: {} }),
        memberIds: firstPartition.memberIds,
        representativeIds: firstPartition.memberIds.slice(0, 2),
        centroid: vectorToBlob(firstPartition.centroid),
        centroidDim: firstPartition.centroid.length,
        inputHash: 'review-hash',
        linkedCount: firstPartition.memberIds.length,
        status: 'ok',
        supersedesId: null,
      });

      await materializeTopicGaps({
        userId: 1,
        setVersion: 1,
        topicId: topicForMapping,
        gaps: [
          {
            gap: '归属应复用既有综述身份',
            basis: 'matrix_hole',
            evidenceArticleIds: firstPartition.memberIds,
            evidenceScope: 'topic',
            method: '实验研究',
            object: '高校图书馆',
          },
        ],
        members,
        topicCentroid: makeVector(1, 1),
        sourceAnalysisHash: 'hash-map',
      });
      const rows = await listActiveGapsByTopic(topicForMapping);
      const gapRow = rows.find((row) => row.gap === '归属应复用既有综述身份');
      assert.ok(gapRow);
      assert.equal(gapRow?.subtopic_key, firstPartition.subtopicKey);

      // 综述行缓存指纹可持久化，且重写综述内容时不被清除
      await setReviewGapsInputHash(reviewId, 'gaps-hash-1');
      let active = await listActiveReviewsByTopic(topicForMapping);
      assert.equal(active[0].gaps_input_hash, 'gaps-hash-1');
      await updateReview(reviewId, {
        userId: 1,
        setVersion: 1,
        topicId: topicForMapping,
        title: '既有子课题综述 v2',
        abstract: '摘要 v2',
        reviewJson: JSON.stringify({ sections: { findings: { text: 'x' } } }),
        memberIds: firstPartition.memberIds,
        representativeIds: firstPartition.memberIds.slice(0, 2),
        centroid: vectorToBlob(firstPartition.centroid),
        centroidDim: firstPartition.centroid.length,
        inputHash: 'review-hash-2',
        linkedCount: firstPartition.memberIds.length,
        status: 'ok',
        supersedesId: null,
        version: 2,
      });
      active = await listActiveReviewsByTopic(topicForMapping);
      assert.equal(active[0].gaps_input_hash, 'gaps-hash-1');
    });

    await checkAsync('过期主题在分析前被自动置脏，未过期主题保持干净', async () => {
      const staleTopic = await createTopic('t-stale');
      const freshTopic = await createTopic('t-fresh');
      await clearTopicDirty(staleTopic, '2025-01-01T00:00:00.000Z');
      await clearTopicDirty(freshTopic, '2025-01-01T00:00:00.000Z');
      const metricOf = (topicId: number, period: string): MetricRow => ({
        topicId,
        period,
        addedLinkedCount: 1,
        addedPrimaryCount: 1,
        cumulativeLinkedCount: 1,
        cumulativePrimaryCount: 1,
        activeAngleCount: 1,
        avgSimilarity: 0.9,
        centroidDrift: null,
        methodEntropy: null,
        objectEntropy: null,
      });
      await replaceTopicMetrics(staleTopic, [metricOf(staleTopic, '2024-10')]);
      await replaceTopicMetrics(freshTopic, [metricOf(freshTopic, '2024-12')]);

      // 2025-01 截止 2024-10（stalePeriods=3）：只有 2024-10 及更早的主题被置脏
      const marked = await markStaleTopicsDirty(1, new Date('2025-01-15T00:00:00.000Z'));
      assert.equal(marked, 1);
      const dirtyIds = (await listDirtyTopics(1)).map((topic) => topic.id);
      assert.ok(dirtyIds.includes(staleTopic));
      assert.ok(!dirtyIds.includes(freshTopic));
      assert.equal(await markStaleTopicsDirty(1, new Date('2025-01-15T00:00:00.000Z')), 0);
    });

    await checkAsync('综述行空白缓存指纹在空结果场景可被读回（D3 持久化）', async () => {
      const reviewId = await insertReview({
        userId: 1,
        setVersion: 1,
        topicId: topicForReview,
        reviewKey: 'rv-empty-gap-cache',
        title: '空空白综述',
        abstract: '',
        reviewJson: JSON.stringify({ sections: {} }),
        memberIds: [1, 2],
        representativeIds: [1, 2],
        centroid: vectorToBlob(makeVector(1, 0)),
        centroidDim: 8,
        inputHash: 'empty-review-hash',
        linkedCount: 2,
        status: 'ok',
        supersedesId: null,
      });
      await setReviewGapsInputHash(reviewId, 'empty-gaps-hash');
      const rows = await listActiveReviewsByTopic(topicForReview);
      const row = rows.find((item) => item.id === reviewId);
      assert.equal(row?.gaps_input_hash, 'empty-gaps-hash');
      assert.equal(
        shouldReuseSubtopicGaps({
          force: false,
          cachedHash: row?.gaps_input_hash,
          inputHash: 'empty-gaps-hash',
          existingHashes: [],
        }),
        true
      );
    });

    console.log(`\n研究空白链路回归测试通过：${passed} 项`);
  } finally {
    await closeDb();
  }
}

main()
  .catch((error) => {
    console.error('❌ 研究空白链路测试失败：', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => {
    for (const suffix of ['', '-wal', '-shm']) {
      rmSync(`${dbPath}${suffix}`, { force: true });
    }
  });
