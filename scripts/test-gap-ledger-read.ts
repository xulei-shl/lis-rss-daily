/**
 * 空白账本统一读取路径回归测试（临时 SQLite，不触碰 data/ 真实库，不调用 LLM）。
 *
 * 覆盖：
 *   1. query.getTopicDetail：detail.gaps 来自 cluster_topic_gaps；
 *      analysis_json.gaps（旧字段）被忽略，analysis.gaps 仅由账本主题级行派生；
 *      review.gaps 由同一账本按 subtopicKey 投影（不再被 subtopic 存在时一刀切隐藏 topic 空白）。
 *   2. query.listTopicCards：主题卡 gapCount 来自账本 active 行，而非 analysis_json.gaps。
 *   3. 账本持久化跨主题字段（evidence_scope / adjacent_topic_id / adjacent_topic_name）。
 *   4. 前端 Tab 3 renderGaps 读取 detail.gaps；Tab 1 renderReviews 读取 review.gaps，不再回退 analysis.gaps。
 *   5. repo.listActiveGapsBySet 包含无 embedding 的 active 空白（洞察读路径完整账本）。
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

const dbPath = path.join(tmpdir(), `cluster-gap-ledger-read-test-${process.pid}-${Date.now()}.db`);
process.env.DATABASE_PATH = dbPath;

let passed = 0;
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

async function main(): Promise<void> {
  const fs = await import('node:fs');
  const sqlDir = path.join(process.cwd(), 'sql');
  const bootstrap = new Database(dbPath);
  for (const file of [
    '045_add_topic_cluster.sql',
    '047_topic_cluster_v2.sql',
    '048_analysis_partial_status.sql',
    '049_topic_merge_remap.sql',
    '050_add_cluster_run_logs.sql',
    '051_add_cluster_reviews_insights.sql',
    '052_scope_insights_to_topic.sql',
    '053_add_gap_subtopic_key.sql',
    '054_add_gap_scope.sql',
    '055_add_cluster_topic_documents.sql',
    '056_add_cluster_rebalance_counters.sql',
    '057_add_cluster_rebalance_deltas.sql',
    '058_add_run_log_stage_provenance.sql',
    '059_add_review_gaps_hash.sql',
    '060_add_gap_relation_fields.sql',
    '062_add_gap_maturity.sql',
  ]) {
    bootstrap.exec(fs.readFileSync(path.join(sqlDir, file), 'utf8'));
  }
  bootstrap.exec(`
    CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY);
    INSERT OR IGNORE INTO users (id) VALUES (1);
    CREATE TABLE IF NOT EXISTS articles (
      id INTEGER PRIMARY KEY,
      title TEXT,
      url TEXT,
      published_at TEXT,
      published_year INTEGER,
      created_at TEXT,
      ai_summary TEXT
    );
  `);
  bootstrap.close();

  const { closeDb } = await import('../src/db.js');
  const { vectorToBlob } = await import('../src/topic-cluster/domain/vector.js');
  const { createSet } = await import('../src/topic-cluster/repo/sets.js');
  const { insertTopic } = await import('../src/topic-cluster/repo/topics.js');
  const { upsertTopicAnalysis } = await import('../src/topic-cluster/repo/analysis.js');
  const {
    replaceTopicGaps,
    replaceSubtopicGaps,
    listActiveGapsBySet,
    listActiveGapsByTopic,
    updateGapMaturities,
  } = await import('../src/topic-cluster/repo/gaps.js');
  const { insertReview } = await import('../src/topic-cluster/repo/reviews.js');
  const {
    getTopicDetail,
    listTopicCards,
  } = await import('../src/topic-cluster/query.js');
  // 渲染函数是无类型声明的浏览器端 ESM，用变量路径导入避免 tsc 解析无 d.ts 的 .js 模块
  const tabMatrixPath = '../src/public/js/cluster-detail/tab-matrix.js';
  const tabSynthesisPath = '../src/public/js/cluster-detail/tab-synthesis.js';
  const { renderGaps } = (await import(tabMatrixPath)) as {
    renderGaps: (detail: unknown, articleIndex: Record<number, unknown>) => string;
  };
  const { renderReviews } = (await import(tabSynthesisPath)) as {
    renderReviews: (detail: unknown, articleIndex: Record<number, unknown>) => string;
  };

  try {
    await createSet({
      version: 1,
      triggerReason: 'init',
      embeddingModel: 'test',
      embeddingDim: 4,
      facetContractVersion: 'v2',
      initThreshold: 0.65,
    });

    const centroid = vectorToBlob(new Float32Array([1, 0, 0, 0]));
    const topicId = await insertTopic({
      userId: 1,
      setVersion: 1,
      slug: 't-ledger-read',
      name: '智慧图书馆服务',
      keywords: ['智慧图书馆'],
      centroid,
      centroidDim: 4,
      firstEventDate: '2025-01-01',
      lastEventDate: '2025-02-01',
    });

    // 综述行
    await insertReview({
      userId: 1,
      setVersion: 1,
      topicId,
      reviewKey: 'rv-sub-a',
      title: '子课题 A 综述',
      abstract: '摘要',
      reviewJson: JSON.stringify({ sections: { findings: { text: '子课题发现' } }, citations: [1] }),
      memberIds: [1],
      representativeIds: [1],
      centroid,
      centroidDim: 4,
      inputHash: 'review-hash',
      linkedCount: 1,
      status: 'ok',
      supersedesId: null,
    });

    // 账本：2 条主题级（1 条跨主题带 adjacent 字段 + 1 条未归属）+ 1 条子课题级（无 embedding）
    await replaceTopicGaps(topicId, [
      {
        userId: 1,
        setVersion: 1,
        topicId,
        gapKey: 'gp-cross',
        subtopicKey: 'sub-a',
        scope: 'topic',
        gap: '跨主题迁移空白',
        basis: 'cross_topic_gap',
        method: null,
        object: null,
        evidenceScope: 'adjacent',
        adjacentTopicId: 2,
        adjacentTopicName: '邻近主题',
        evidenceIds: [1, 2],
        embedding: null,
        embeddingDim: null,
        sourceAnalysisHash: 'h',
      },
      {
        userId: 1,
        setVersion: 1,
        topicId,
        gapKey: 'gp-stale',
        subtopicKey: null,
        scope: 'topic',
        gap: '时效停滞空白',
        basis: 'staleness',
        method: null,
        object: null,
        evidenceIds: [1],
        embedding: null,
        embeddingDim: null,
        sourceAnalysisHash: 'h',
      },
    ]);
    await replaceSubtopicGaps(topicId, 'sub-a', [
      {
        userId: 1,
        setVersion: 1,
        topicId,
        gapKey: 'sg-local',
        gap: '子课题局部空白',
        basis: 'matrix_hole',
        method: '问卷调查',
        object: '公共图书馆',
        evidenceIds: [1],
        embedding: null,
        embeddingDim: null,
        sourceAnalysisHash: 'h',
      },
    ]);

    const beforeMaturity = await listActiveGapsByTopic(topicId);
    const localGapRow = beforeMaturity.find((row) => row.gap_key === 'sg-local');
    assert.ok(localGapRow);
    await updateGapMaturities([
      {
        gapId: localGapRow.id,
        state: 'closing',
        reason: '已被另一子课题回应',
      },
    ]);

    // analysis_json 中故意写入一条只存在于旧 JSON 的空白，验证读取路径不再信任它
    await upsertTopicAnalysis({
      topicId,
      analysisJson: JSON.stringify({
        overview: '主题导语',
        trend: { summary: '', direction: 'flat', evidenceArticleIds: [] },
        angles: [],
        gaps: [
          {
            gap: 'analysis_json 旧空白',
            basis: 'limitation',
            evidenceArticleIds: [1],
            evidenceScope: 'topic',
          },
        ],
        consensus: [],
        controversies: [],
        historySummary: null,
        phaseReview: [],
        paradigmReviews: [],
        frontierInsights: null,
        bibliometrics: null,
        relatedTopics: [],
        phaseBStatus: 'ok',
      }),
      matrixJson: JSON.stringify({ methods: [], objects: [], cells: [], holes: [] }),
      inputHash: 'analysis-hash',
      linkedCount: 1,
      contractVersion: 'v2',
      status: 'ok',
      errorMessage: null,
    });

    await checkAsync('listTopicCards 的 gapCount 来自空白账本 active 行', async () => {
      const list = await listTopicCards({ limit: 10 });
      assert.equal(list.setVersion, 1);
      assert.equal(list.items.length, 1);
      assert.equal(list.items[0].gapCount, 3);
    });

    const detail = await getTopicDetail(String(topicId));
    assert.ok(detail, '主题详情应存在');

    await checkAsync('detail.gaps 完整来自账本（含跨主题字段、子课题与未归属空白）', async () => {
      assert.equal(detail!.gaps.length, 3);
      const cross = detail!.gaps.find((gap) => gap.gap === '跨主题迁移空白');
      assert.ok(cross);
      assert.equal(cross?.scope, 'topic');
      assert.equal(cross?.subtopicKey, 'sub-a');
      assert.equal(cross?.evidenceScope, 'adjacent');
      assert.equal(cross?.adjacentTopicId, 2);
      assert.equal(cross?.adjacentTopicName, '邻近主题');
      assert.deepEqual(cross?.evidenceArticleIds, [1, 2]);

      const subtopic = detail!.gaps.find((gap) => gap.gap === '子课题局部空白');
      assert.equal(subtopic?.scope, 'subtopic');
      assert.equal(subtopic?.subtopicKey, 'sub-a');
      assert.equal(subtopic?.basis, 'matrix_hole');
      assert.equal(subtopic?.method, '问卷调查');
      assert.equal(subtopic?.object, '公共图书馆');
      assert.equal(subtopic?.maturityState, 'closing');
      assert.equal(subtopic?.maturityReason, '已被另一子课题回应');
      assert.ok(subtopic?.maturityUpdatedAt);

      const stale = detail!.gaps.find((gap) => gap.gap === '时效停滞空白');
      assert.equal(stale?.scope, 'topic');
      assert.equal(stale?.subtopicKey, null);
    });

    await checkAsync('detail.analysis.gaps 由账本主题级行派生，忽略 analysis_json.gaps', async () => {
      const gaps = detail!.analysis?.gaps ?? [];
      assert.equal(gaps.length, 2);
      assert.equal(gaps.some((gap) => gap.gap === 'analysis_json 旧空白'), false);
      const cross = gaps.find((gap) => gap.gap === '跨主题迁移空白');
      assert.equal(cross?.basis, 'cross_topic_gap');
      assert.equal(cross?.evidenceScope, 'adjacent');
      assert.equal(cross?.adjacentTopicId, 2);
      assert.equal(cross?.adjacentTopicName, '邻近主题');
      const stale = gaps.find((gap) => gap.gap === '时效停滞空白');
      assert.equal(stale?.basis, 'staleness');
    });

    await checkAsync('Tab 1 review.gaps 从同一账本按 subtopicKey 投影，不再隐藏 topic 空白', async () => {
      assert.equal(detail!.reviews.length, 1);
      const reviewGaps = detail!.reviews[0].gaps;
      assert.equal(reviewGaps.length, 2);
      assert.deepEqual(
        reviewGaps.map((gap) => gap.gap).sort(),
        ['子课题局部空白', '跨主题迁移空白'].sort()
      );
      assert.equal(reviewGaps.some((gap) => gap.gap === '时效停滞空白'), false);
      assert.equal(reviewGaps.some((gap) => gap.gap === 'analysis_json 旧空白'), false);
    });

    await checkAsync('Tab 3 renderGaps 读取 detail.gaps，不再读取 detail.analysis.gaps', async () => {
      const html = renderGaps(detail!, {});
      assert.ok(html.includes('跨主题迁移空白'));
      assert.ok(html.includes('子课题局部空白'));
      assert.ok(html.includes('时效停滞空白'));
      assert.ok(html.includes('关联主题'));
      assert.ok(html.includes('邻近主题'));
      assert.ok(html.includes('主题级'));
      assert.ok(html.includes('子课题级'));
      assert.ok(html.includes('问卷调查'));
      assert.ok(html.includes('公共图书馆'));
      assert.ok(html.includes('正在被填补'));
      assert.ok(!html.includes('analysis_json 旧空白'));

      const synthetic = {
        gaps: [{ gap: '账本空白 X', basis: 'staleness', evidenceArticleIds: [] }],
        analysis: { gaps: [{ gap: 'JSON 旧空白 Y', basis: 'limitation', evidenceArticleIds: [] }] },
      };
      const syntheticHtml = renderGaps(synthetic, {});
      assert.ok(syntheticHtml.includes('账本空白 X'));
      assert.ok(!syntheticHtml.includes('JSON 旧空白 Y'));
    });

    await checkAsync('Tab 1 renderReviews 读取 review.gaps，不再回退 detail.analysis.gaps', async () => {
      const html = renderReviews(detail!, {});
      assert.ok(html.includes('跨主题迁移空白'));
      assert.ok(html.includes('子课题局部空白'));
      assert.ok(html.includes('子课题级'));
      assert.ok(html.includes('主题级'));
      assert.ok(html.includes('问卷调查'));
      assert.ok(html.includes('公共图书馆'));
      assert.ok(html.includes('正在被填补'));
      assert.ok(!html.includes('时效停滞空白'));
      assert.ok(!html.includes('analysis_json 旧空白'));

      const synthetic = {
        analysis: { gaps: [{ gap: 'JSON 旧空白 Y', basis: 'limitation', evidenceArticleIds: [] }] },
        reviews: [
          {
            id: 1,
            title: '子课题',
            abstract: '',
            status: 'ok',
            version: 1,
            memberCount: 1,
            representativeIds: [],
            citations: [],
            sections: [],
            gaps: [],
            generatedAt: null,
            updatedAt: '',
          },
        ],
      };
      const syntheticHtml = renderReviews(synthetic, {});
      assert.ok(!syntheticHtml.includes('JSON 旧空白 Y'));
    });

    await checkAsync('洞察读路径 repo.listActiveGapsBySet 返回全部 active 空白（含无 embedding）', async () => {
      const rows = await listActiveGapsBySet(1);
      assert.equal(rows.length, 3);
      assert.ok(rows.every((row) => row.status === 'active'));
      assert.ok(rows.some((row) => row.embedding === null));
    });

    console.log(`\n空白账本统一读取路径测试通过：${passed} 项`);
  } finally {
    await closeDb();
  }
}

main()
  .catch((error) => {
    console.error('❌ 空白账本读取路径测试失败：', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => {
    for (const suffix of ['', '-wal', '-shm']) {
      rmSync(`${dbPath}${suffix}`, { force: true });
    }
  });
