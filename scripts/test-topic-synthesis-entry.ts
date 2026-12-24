/**
 * 主题综述导读 3 区块入口卡 + LIS-WIKI 概念投影读取 + 导出兼容 + 埋点回归测试。
 * 临时 SQLite，不触碰 data/ 真实库，不调用 LLM。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

const dbPath = path.join(tmpdir(), `cluster-synthesis-entry-test-${process.pid}-${Date.now()}.db`);
process.env.DATABASE_PATH = dbPath;
process.env.WIKI_BASE_URL = 'https://wiki.example.com';
process.env.CLUSTER_WIKI_UI_ENABLED = 'true';
process.env.CLUSTER_WIKI_STALE_DAYS = '7';

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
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
    '063_add_cluster_wiki_projection.sql',
    '064_add_cluster_ui_events.sql',
    '065_add_cluster_subtopics.sql',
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
  const articleIds: number[] = [];
  for (let base = 100; base <= 900; base += 100) {
    for (let i = 1; i <= 12; i += 1) articleIds.push(base + i);
  }
  const insertArticle = bootstrap.prepare(
    'INSERT OR IGNORE INTO articles (id, title, url, published_at, published_year, created_at, ai_summary) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  for (const id of articleIds) {
    insertArticle.run(id, `文献 ${id}`, `https://example.com/${id}`, '2025-03-01', 2025, '2025-03-02', '摘要');
  }
  bootstrap.close();

  const { closeDb, getDb } = await import('../src/db.js');
  const { vectorToBlob } = await import('../src/topic-cluster/domain/vector.js');
  const { createSet } = await import('../src/topic-cluster/repo/sets.js');
  const { insertTopic } = await import('../src/topic-cluster/repo/topics.js');
  const { upsertTopicAnalysis } = await import('../src/topic-cluster/repo/analysis.js');
  const { insertReview } = await import('../src/topic-cluster/repo/reviews.js');
  const { replaceTopicGaps } = await import('../src/topic-cluster/repo/gaps.js');
  const { getTopicDetail } = await import('../src/topic-cluster/query.js');
  const { buildRelatedTopicSignature, computeInputHash } = await import('../src/topic-cluster/service/analysis-runner.js');
  const { remapAdjacentTopicReferences } = await import('../src/topic-cluster/repo/gaps.js');
  const {
    replaceTopicMetrics,
    markStaleTopicsDirty,
    listDirtyTopics,
    clearTopicDirty,
  } = await import('../src/topic-cluster/repo/topics.js').then(async (topicsRepo) => {
    const metricsRepo = await import('../src/topic-cluster/repo/metrics.js');
    return { ...topicsRepo, replaceTopicMetrics: metricsRepo.replaceTopicMetrics };
  });
  const {
    insertClusterUiEvent,
    summarizeClusterUiEvents,
    isClusterUiEventName,
  } = await import('../src/topic-cluster/repo/ui-events.js');
  const headerPath = '../src/public/js/cluster-detail/header.js';
  const tabSynthesisPath = '../src/public/js/cluster-detail/tab-synthesis.js';
  const tocPath = '../src/public/js/cluster-detail/toc.js';
  const rendererPath = '../src/topic-cluster/document-renderer.js';
  const { renderSummary, renderConsensusDualView } = (await import(tabSynthesisPath)) as {
    renderSummary: (detail: unknown, articleIndex?: Record<number, unknown>) => string;
    renderConsensusDualView: (detail: unknown, articleIndex?: Record<number, unknown>) => string;
  };
  const { renderHeader } = (await import(headerPath)) as {
    renderHeader: (detail: unknown) => string;
  };
  const { buildSynthesisToc } = (await import(tocPath)) as {
    buildSynthesisToc: (detail: unknown) => any;
  };
  const { renderClusterDocumentHtml } = (await import(rendererPath)) as {
    renderClusterDocumentHtml: (
      detail: unknown,
      meta: { version: string | number; generatedAtLabel: string }
    ) => string;
  };

  const nowIso = new Date().toISOString().slice(0, 19).replace('T', ' ');

  async function createTopicWithLinks(
    slug: string,
    name: string,
    memberIds: number[]
  ): Promise<number> {
    const topicId = await insertTopic({
      userId: 1,
      setVersion: 1,
      slug,
      name,
      keywords: ['关键词A', '关键词B'],
      centroid: vectorToBlob(new Float32Array([1, 0, 0, 0])),
      centroidDim: 4,
      firstEventDate: '2024-01-01',
      lastEventDate: '2026-12-01',
    });
    if (memberIds.length > 0) {
      await getDb()
        .insertInto('article_topic_links')
        .values(
          memberIds.map((articleId) => ({
            article_id: articleId,
            topic_id: topicId,
            set_version: 1,
            similarity: 0.9,
            assign_method: 'init' as const,
            assigned_at: nowIso,
          }))
        )
        .execute();
    }
    await getDb()
      .updateTable('cluster_topics')
      .set({ linked_count: memberIds.length, primary_count: memberIds.length })
      .where('id', '=', topicId)
      .execute();
    return topicId;
  }

  async function writeAnalysis(
    topicId: number,
    opts: { status?: 'ok' | 'insufficient_data'; overview?: string; consensus?: string[]; synthesis?: unknown; entryLead?: string; linkedCount?: number }
  ): Promise<void> {
    await upsertTopicAnalysis({
      topicId,
      analysisJson: JSON.stringify({
        overview: opts.overview ?? '',
        ...(opts.entryLead ? { entryLead: opts.entryLead } : {}),
        ...(opts.synthesis ? { synthesis: opts.synthesis } : {}),
        trend: { summary: '', direction: 'flat', evidenceArticleIds: [] },
        angles: [],
        gaps: [],
        consensus: opts.consensus ?? [],
        controversies: [],
        historySummary: null,
        paradigmReviews: [],
        frontierInsights: null,
        bibliometrics: null,
        relatedTopics: [],
        phaseBStatus: 'ok',
      }),
      matrixJson: JSON.stringify({ methods: [], objects: [], cells: [], holes: [] }),
      inputHash: `hash-${topicId}`,
      linkedCount: opts.linkedCount ?? 10,
      contractVersion: 'v2',
      status: opts.status ?? 'ok',
      errorMessage: null,
    });
  }

  try {
    await createSet({
      version: 1,
      triggerReason: 'init',
      embeddingModel: 'test',
      embeddingDim: 4,
      facetContractVersion: 'v2',
      initThreshold: 0.65,
    });

    // ── 主题与成员 ──
    const fullMembers = [101, 102, 103, 104, 105, 106, 107, 108, 109, 110];
    const fullId = await createTopicWithLinks('t-full', '完整入口主题', fullMembers);
    const conciseMembers = [401, 402, 403, 404, 405, 406, 407];
    const conciseId = await createTopicWithLinks('t-concise', '简版事实主题', conciseMembers);
    const insufficientMembers = [501, 502, 503];
    const insufficientId = await createTopicWithLinks('t-insufficient', '样本不足主题', insufficientMembers);
    const zeroMembers = [201, 202, 203, 204, 205, 206, 207, 208, 209];
    const zeroId = await createTopicWithLinks('t-zero', '零复现概念主题', zeroMembers);
    const connectorMembers = [301, 302, 303, 304, 305, 306, 307, 308];
    const connectorId = await createTopicWithLinks('t-connector', '仅连接概念主题', connectorMembers);
    const lowCovMembers = [601, 602, 603, 604, 605, 606, 607, 608];
    const lowCovId = await createTopicWithLinks('t-lowcov', '低覆盖主题', lowCovMembers);

    // ── 分析快照 ──
    await writeAnalysis(fullId, {
      overview: '完整入口导语 <script>alert(1)</script>',
      entryLead: '可选导语覆盖',
      consensus: ['共识一', '共识二'],
      synthesis: {
        consensus: [
          { text: '共识一', basisArticleIds: [101, 102], quotes: [], insufficient: false },
          { text: '共识二 <img src=x onerror=alert(2)>', basisArticleIds: [103], quotes: ['引文 <b>x</b>'], insufficient: false },
        ],
        controversies: [],
        historicalStages: {
          text: '证据不足：当前样本不足以划分历史阶段',
          basisArticleIds: [],
          quotes: [],
          insufficient: true,
        },
      },
    });
    await writeAnalysis(conciseId, {
      overview: '简版主题不应输出的结论文本',
      consensus: ['简版已有共识'],
      synthesis: {
        consensus: [{ text: '简版已有共识', basisArticleIds: [401], quotes: [], insufficient: false }],
        controversies: [],
        historicalStages: null,
      },
      linkedCount: 7,
    });
    await writeAnalysis(insufficientId, { status: 'insufficient_data', linkedCount: 3 });
    await writeAnalysis(zeroId, { overview: '零复现主题导语', consensus: ['零复现共识'], linkedCount: 9 });
    await writeAnalysis(connectorId, { overview: '仅连接概念导语', linkedCount: 8 });
    await writeAnalysis(lowCovId, { overview: '低覆盖导语', linkedCount: 8 });

    // 综述（citations 与 representativeIds 用于先读 3 篇）
    await insertReview({
      userId: 1,
      setVersion: 1,
      topicId: fullId,
      reviewKey: 'rv-full-a',
      title: '子课题综述 A',
      abstract: '摘要',
      reviewJson: JSON.stringify({ sections: { findings: { text: '发现' } }, citations: [101, 102] }),
      memberIds: [101, 102, 103],
      representativeIds: [103, 104],
      centroid: vectorToBlob(new Float32Array([1, 0, 0, 0])),
      centroidDim: 4,
      inputHash: 'rv-hash',
      linkedCount: 3,
      status: 'ok',
      supersedesId: null,
    });
    await replaceTopicGaps(fullId, [
      {
        userId: 1,
        setVersion: 1,
        topicId: fullId,
        gapKey: 'gp-1',
        subtopicKey: null,
        scope: 'topic',
        gap: '主题级空白 1',
        basis: 'limitation',
        method: null,
        object: null,
        evidenceScope: 'topic',
        evidenceIds: [101],
        embedding: null,
        embeddingDim: null,
        sourceAnalysisHash: 'h',
      },
      {
        userId: 1,
        setVersion: 1,
        topicId: fullId,
        gapKey: 'gp-2',
        subtopicKey: null,
        scope: 'topic',
        gap: '主题级空白 2',
        basis: 'staleness',
        method: null,
        object: null,
        evidenceScope: 'topic',
        evidenceIds: [102],
        embedding: null,
        embeddingDim: null,
        sourceAnalysisHash: 'h',
      },
    ]);

    // ── LIS-WIKI 投影数据 ──
    const conn = getDb();
    const concepts: Array<[string, string, string, string, string | null, number]> = [
      ['c1', '人智协同', '人智协同', '人与人工智能协同工作的概念定义 <script>alert(3)</script>。' + '很长'.repeat(40), '方法', 5],
      ['c2', 'ai-literacy', 'AI素养', 'AI 素养的短定义', '能力', 10],
      ['c3', 'single', '单篇概念', '只被一篇文献提及', null, 1],
      ['c4', 'user-profile', '用户画像', '用户画像短定义', null, 4],
      ['c5', 'consult', '智能咨询服务', '智能咨询短定义', null, 3],
      ['c6', 'data-power', '数据权力', '数据权力短定义', null, 1],
      ['c7', 'open-science', '开放科学服务模式', '开放科学短定义', null, 1],
      ['c8', 'connector-only', '连接概念A', '仅连接概念短定义', null, 3],
      ['c9', 'lowcov-conn', '低覆盖连接概念', '低覆盖短定义', null, 5],
      ['c10', 'lowcov-single', '低覆盖单篇端点', '单篇端点定义', null, 1],
      ['c11', 'zero-single', '零复现单篇概念', '零复现主题唯一概念', null, 1],
    ];
    // 额外核心概念（凑满 7 个核心，验证最多展示 6 个与排序）
    for (let i = 12; i <= 15; i += 1) {
      concepts.push([`c${i}`, `core-${i}`, `核心概念${i}`, `核心定义${i}`, null, i === 12 ? 6 : 3]);
    }
    await conn
      .insertInto('cluster_wiki_concepts')
      .values(
        concepts.map(([conceptId, slug, canonicalName, shortDefinition, category, globalCount]) => ({
          concept_id: conceptId,
          slug,
          canonical_name: canonicalName,
          short_definition: shortDefinition,
          category,
          global_mention_count: globalCount,
          updated_at: nowIso,
        }))
      )
      .execute();

    const mentionPairs: Array<[string, number]> = [
      // full: 7 个核心（local>=2）→ 只展示 Top 6
      ['c1', 101], ['c1', 102], ['c1', 103], // local 3
      ['c2', 101], ['c2', 102], // local 2
      ['c12', 101], ['c12', 102], ['c12', 103], // local 3
      ['c13', 101], ['c13', 104], // local 2
      ['c14', 101], ['c14', 105], // local 2
      ['c15', 101], ['c15', 106], // local 2
      // 另一核心 local 2（应被 6 个上限截掉）
      ['c2', 107],
      // 单篇/连接
      ['c3', 104],
      ['c4', 105],
      ['c5', 106],
      ['c6', 107],
      ['c7', 108],
      // zero：只有全库单篇概念
      ['c11', 201],
      // connector-only
      ['c8', 301],
      // low coverage: 仅 601 被提及
      ['c9', 601],
      ['c10', 601],
    ];
    await conn
      .insertInto('cluster_wiki_mentions')
      .values(mentionPairs.map(([conceptId, articleId]) => ({ concept_id: conceptId, article_id: articleId })))
      .execute();

    const relations: Array<[string, string, string, string]> = [
      ['e1', 'c1', 'c6', 'TENSION'],
      ['e2', 'c4', 'c7', 'REVEALS_GAP'],
      ['e3', 'c6', 'c7', 'CONTRADICTS'],
      ['e4', 'c1', 'c2', 'CAUSES'],
      ['e5', 'c1', 'c2', 'TENSION'],
      ['e6', 'c9', 'c10', 'REVEALS_GAP'],
    ];
    await conn
      .insertInto('cluster_wiki_relations')
      .values(
        relations.map(([edgeId, source, target, relationType]) => ({
          edge_id: edgeId,
          source_concept_id: source,
          target_concept_id: target,
          relation_type: relationType,
          updated_at: nowIso,
        }))
      )
      .execute();
    const evidences: Array<[string, number, string]> = [
      ['e1', 107, '引文一 <script>alert(4)</script>'],
      ['e1', 108, '引文二'],
      ['e1', 109, '引文三'],
      ['e1', 110, '引文四'],
      ['e2', 105, '连接线索引文'],
      ['e3', 107, '未通过展示门'],
      ['e4', 101, '结构类不展示'],
      ['e5', 101, '核心关系引文'],
      ['e6', 601, '低覆盖关系引文'],
    ];
    await conn
      .insertInto('cluster_wiki_relation_evidences')
      .values(evidences.map(([edgeId, articleId, quote]) => ({ edge_id: edgeId, article_id: articleId, quote })))
      .execute();
    await conn
      .insertInto('cluster_wiki_sync_meta')
      .values({
        id: 1,
        source_db_fingerprint: 'fp-test',
        wiki_sync_job_id: 49,
        wiki_updated_at: nowIso,
        synced_at: nowIso,
        stats_json: '{}',
        status: 'ok',
        last_attempt_at: nowIso,
        last_error: null,
      })
      .execute();

    // ── 查询断言 ──
    const full = await getTopicDetail('t-full');
    assert.ok(full);
    const concise = await getTopicDetail('t-concise');
    assert.ok(concise);
    const insufficient = await getTopicDetail('t-insufficient');
    assert.ok(insufficient);
    const zero = await getTopicDetail('t-zero');
    assert.ok(zero);
    const connector = await getTopicDetail('t-connector');
    assert.ok(connector);
    const lowCov = await getTopicDetail('t-lowcov');
    assert.ok(lowCov);

    await check('完整入口：核心/连接分层、排序与上限（核心≤6、连接≤4）', () => {
      const concepts = full.concepts ?? [];
      const core = concepts.filter((item) => item.tier === 'core');
      const connectors = concepts.filter((item) => item.tier === 'connector');
      assert.equal(core.length, 6);
      assert.equal(connectors.length, 2);
      assert.deepEqual(core.map((c) => c.conceptId), ['c2', 'c12', 'c1', 'c13', 'c14', 'c15']);
      assert.deepEqual(connectors.map((c) => c.conceptId), ['c4', 'c5']);
      assert.ok(!concepts.some((c) => c.conceptId === 'c3'), '全库单篇概念不得进入概念索引');
      assert.equal(connectors[0].localMentionCount, 1);
      assert.equal(connectors[0].globalMentionCount, 4);
      assert.deepEqual(core[0].articleIds, [101, 102, 107]);
      const c1 = core.find((c) => c.conceptId === 'c1');
      assert.ok(c1);
      assert.deepEqual(c1!.articleIds, [101, 102, 103]);
      assert.ok(c1!.crossTopicCount >= 1);
      assert.ok(c1!.wikiUrl && c1!.wikiUrl.includes('/concepts/'));
    });

    await check('wikiUrl 编码、http(s) 白名单与 from=clusters 归因参数', () => {
      const concept = (full.concepts ?? []).find((item) => item.conceptId === 'c1');
      assert.ok(concept?.wikiUrl);
      assert.ok(concept!.wikiUrl!.startsWith('https://wiki.example.com/concepts/%E4%BA%BA%E6%99%BA%E5%8D%8F%E5%90%8C'));
      assert.ok(concept!.wikiUrl!.includes('from=clusters'));
      assert.ok(concept!.wikiUrl!.includes('topic=t-full'));
    });

    await check('异常关系展示门：仅 TENSION/CONTRADICTS/REVEALS_GAP、至少一端为复现概念、≤2 条', () => {
      const relations = full.conceptRelations ?? [];
      assert.equal(relations.length, 2);
      assert.deepEqual(relations.map((r) => r.edgeId), ['e1', 'e5']);
      assert.equal(relations[0].relationType, 'TENSION');
      assert.equal(relations[0].source.conceptId, 'c1');
      assert.equal(relations[0].target.conceptId, 'c6');
      assert.equal(relations[0].target.isRepeatInTopic, false);
      assert.equal(relations[0].verifiedEvidenceCount, 4, '证据条数必须实时统计，不读 evidence_count');
      assert.equal(relations[0].evidences.length, 2);
      assert.ok(relations[0].evidences[0].quote.includes('<script>'));
      const edgeIds = relations.map((r) => r.edgeId);
      assert.ok(!edgeIds.includes('e3'), '两端均为单篇概念的关系不得展示');
      assert.ok(!edgeIds.includes('e4'), '结构类关系本期不展示');
      assert.ok(!edgeIds.includes('e2'), '每主题最多 2 条且核心端点优先');
    });

    await check('零复现概念主题：concepts 为空且不渲染空壳概念区', () => {
      assert.equal((zero.concepts ?? []).length, 0);
      assert.equal((zero.conceptRelations ?? []).length, 0);
      const html = renderSummary(zero, {});
      assert.ok(!html.includes('cluster-concept-index'));
      assert.ok(!html.includes('概念索引'));
      assert.ok(html.includes('cluster-entry-lead-block'));
    });

    await check('仅连接概念主题：无核心提示 + 本主题 1 篇 / 全库 3 篇', () => {
      const concepts = connector.concepts ?? [];
      assert.equal(concepts.length, 1);
      assert.equal(concepts[0].tier, 'connector');
      assert.equal(concepts[0].localMentionCount, 1);
      const html = renderSummary(connector, {});
      assert.ok(html.includes('本主题暂无核心复现概念，以下为跨主题连接概念'));
      assert.ok(html.includes('本主题 1 篇 / 全库 3 篇'));
      assert.ok(!html.includes('>核心<'));
    });

    // ── 渲染断言 ──
    await check('顶部合并速览事实：文献/时间/综述/空白只在顶部展示一次', () => {
      const headerHtml = renderHeader(full);
      assert.ok(headerHtml.includes('<strong>10</strong> 篇文献'));
      assert.ok(headerHtml.includes('2024-01 ~ 2026-12'));
      assert.ok(headerHtml.includes('<strong>1</strong> 个子课题综述'));
      assert.ok(headerHtml.includes('<strong>2</strong> 条研究空白'));
      assert.equal((headerHtml.match(/条研究空白/g) || []).length, 1);
      const summaryHtml = renderSummary(full, {});
      assert.ok(!summaryHtml.includes('cluster-entry-facts'));
      assert.ok(!summaryHtml.includes('已关联'));
      assert.ok(!summaryHtml.includes('2024-01 ~ 2026-12'));
      assert.ok(!summaryHtml.includes('个子课题综述'));
    });

    await check('完整入口：3 区块、共识唯一展示处、导语优先 entryLead', () => {
      const html = renderSummary(full, {});
      assert.ok(html.includes('data-entry-tier="full"'));
      assert.ok(html.includes('可选导语覆盖'));
      assert.ok(html.includes('cluster-entry-lead-block'));
      assert.ok(html.includes('cluster-consensus-section'));
      assert.ok(html.includes('cluster-concept-index'));
      assert.ok(!html.includes('已关联'), '文献数与时间跨度只在顶部展示，不在导读重复');
      assert.ok(!html.includes('cluster-entry-facts'), '导读不再重复顶部速览事实行');
      assert.ok(!html.includes('2</strong> 条研究空白'));
      assert.ok(html.includes('先读 3 篇'));
      assert.ok(html.includes('href="/articles/101"'));
      assert.ok(html.includes('href="/articles/102"'));
      assert.ok(html.includes('href="/articles/103"'));
      assert.ok(!html.includes('cluster-entry-anchors'), '导读不再重复导航跳转链接');
      assert.ok(!html.includes('查看子群深度综述 ↓'));
      assert.ok(!html.includes('查看全部研究空白 → Tab 3'));
      assert.ok(!html.includes('查看全部关联主题 → Tab 3'));
      assert.ok(html.includes('暂未探测到显著的条件性争论'));
      assert.ok(html.includes('学术共识与边界分歧'));
      assert.ok(html.includes('研究历史分期'));
      assert.ok(html.includes('证据不足'));
      assert.ok(html.includes('当前样本不足以划分历史阶段'));
      assert.ok(html.includes('rel="noopener"'));
      assert.ok(html.includes('/concepts/%E4%BA%BA%E6%99%BA%E5%8D%8F%E5%90%8C'));
      assert.ok(html.includes('data-entry-event="entry_citation_click"'));
      assert.ok(html.includes('data-entry-event="entry_reading_click"'));
      assert.ok(html.includes('data-entry-event="entry_concept_click"'));
      assert.ok(html.includes('data-entry-event="entry_relation_quote_click"'));
    });

    await check('共识/争议只出现一次且不承诺每条带引文', () => {
      const html = renderSummary(full, {});
      assert.equal((html.match(/id="cluster-consensus-section"/g) || []).length, 1);
      assert.ok(!html.includes('每条带引文'));
      assert.ok(html.includes('href="/articles/101"'));
      assert.ok(html.includes('href="/articles/103"'));
      assert.ok(html.includes('引文 &lt;b&gt;x&lt;/b&gt;'));
    });

    await check('XSS：外部概念名/定义/引文/共识文本全部转义，无 javascript: 链接', () => {
      const html = renderSummary(full, {});
      assert.ok(!html.includes('<script>alert(1)</script>'));
      assert.ok(!html.includes('<script>alert(3)</script>'));
      assert.ok(!html.includes('<script>alert(4)</script>'));
      assert.ok(!html.includes('<img src=x onerror=alert(2)>'));
      assert.ok(html.includes('&lt;script&gt;alert(3)&lt;/script&gt;'));
      assert.ok(html.includes('&lt;script&gt;alert(4)&lt;/script&gt;'));
      const forged = {
        ...full,
        concepts: (full.concepts ?? []).map((item) => ({ ...item, wikiUrl: 'javascript:alert(1)' })),
        conceptRelations: (full.conceptRelations ?? []).map((rel) => ({
          ...rel,
          source: { ...rel.source, wikiUrl: 'javascript:alert(2)' },
        })),
      };
      const forgedHtml = renderSummary(forged, {});
      assert.ok(!forgedHtml.includes('href="javascript:'));
    });

    await check('短定义截断 ≤60 字（省略号），关系卡片自带两端概念名与短定义', () => {
      const html = renderSummary(full, {});
      assert.ok(html.includes('…'));
      assert.ok(!html.includes('很长'.repeat(40)));
      assert.ok(html.includes('研究张力'));
      assert.ok(html.includes('数据权力'), '端点不在概念索引展示项时也必须自带名称');
      assert.ok(html.includes('4 条已验证证据'));
      assert.ok(html.includes('概念覆盖 8/10 (80.0%)'));
      assert.ok(html.includes('同步于'));
    });

    await check('简版事实卡（6–7 篇）：不展示导语结论/概念索引，保留已有证据回链', () => {
      const html = renderSummary(concise, {});
      assert.ok(html.includes('data-entry-tier="concise"'));
      assert.ok(html.includes('简版事实卡'));
      assert.ok(html.includes('简版事实主题'));
      assert.ok(html.includes('该主题当前关联 7 篇文献'));
      assert.ok(!html.includes('cluster-entry-facts'));
      assert.ok(renderHeader(concise).includes('<strong>7</strong> 篇文献'));
      assert.ok(!html.includes('简版主题不应输出的结论文本'));
      assert.ok(html.includes('简版已有共识'));
      assert.ok(html.includes('href="/articles/401"'));
      assert.equal((html.match(/id="cluster-consensus-section"/g) || []).length, 1);
      assert.ok(!html.includes('cluster-concept-index'));
    });

    await check('样本不足卡：明确写出当前 N 篇低于阈值 6 篇，无空壳', () => {
      const html = renderSummary(insufficient, {});
      assert.ok(html.includes('data-entry-tier="insufficient"'));
      assert.ok(html.includes('当前 3 篇，低于分析阈值 6 篇'));
      assert.ok(!html.includes('cluster-consensus-section'));
      assert.ok(!html.includes('cluster-concept-index'));
    });

    await check('低覆盖（<50%）与过期/失败：显示警示并隐藏关系线索', async () => {
      const normalHtml = renderSummary(lowCov, {});
      assert.ok(normalHtml.includes('概念覆盖不足（1/8，12.5%）'));
      assert.ok(!normalHtml.includes('cluster-relation-card'), '<50% 时隐藏关系线索');
      assert.ok(normalHtml.includes('低覆盖连接概念'));

      await getDb()
        .updateTable('cluster_wiki_sync_meta')
        .set({ synced_at: '2020-01-01 00:00:00' })
        .where('id', '=', 1)
        .execute();
      const staleDetail = await getTopicDetail('t-full');
      assert.ok(staleDetail?.conceptCoverage?.isStale);
      const staleHtml = renderSummary(staleDetail, {});
      assert.ok(staleHtml.includes('已过期'));
      assert.ok(!staleHtml.includes('cluster-relation-card'));
      assert.ok(staleHtml.includes('cluster-concept-index'));

      await getDb()
        .updateTable('cluster_wiki_sync_meta')
        .set({ synced_at: nowIso, status: 'failed', last_error: '模拟失败' })
        .where('id', '=', 1)
        .execute();
      const failedDetail = await getTopicDetail('t-full');
      assert.equal(failedDetail?.conceptCoverage?.syncStatus, 'failed');
      assert.equal(failedDetail?.conceptCoverage?.isStale, true);
      const failedHtml = renderSummary(failedDetail, {});
      assert.ok(failedHtml.includes('同步失败，沿用上次快照'));
      assert.ok(!failedHtml.includes('cluster-relation-card'));

      await getDb()
        .updateTable('cluster_wiki_sync_meta')
        .set({ status: 'ok', last_error: null })
        .where('id', '=', 1)
        .execute();
    });

    await check('灰度开关关闭：接口返回字段但前端不渲染概念索引', () => {
      assert.equal(full.wikiConceptsEnabled, true);
      const disabledHtml = renderSummary({ ...full, wikiConceptsEnabled: false }, {});
      assert.ok(!disabledHtml.includes('cluster-concept-index'));
      const disabledToc = buildSynthesisToc({ ...full, wikiConceptsEnabled: false });
      assert.ok(!disabledToc.groups.some((group: any) => group.items.some((item: any) => item.id === 'cluster-concept-index')));
    });

    await check('TOC：导读/共识/概念索引锚点与分层标签正确', () => {
      const fullToc = buildSynthesisToc(full);
      const ids = fullToc.groups.flatMap((group: any) => group.items.map((item: any) => item.id));
      assert.ok(ids.includes('cluster-summary-dossier'));
      assert.ok(ids.includes('cluster-consensus-section'));
      assert.ok(ids.includes('cluster-concept-index'));
      const domHtml = renderClusterDocumentHtml(full, { version: '1.0', generatedAtLabel: '2026-12-24 12:00' });
      const domIds = Array.from(
        domHtml.matchAll(/id="([^"]+)" data-toc-target="true" data-toc-panel="synthesis"/g)
      ).map((m) => m[1]);
      assert.deepEqual(ids, domIds, '目录顺序必须与页面实际章节顺序一致');
      const conciseToc = buildSynthesisToc(concise);
      const conciseIds = conciseToc
        ? conciseToc.groups.flatMap((group: any) => group.items.map((item: any) => item.id))
        : [];
      if (conciseToc) {
        assert.ok(conciseIds.includes('cluster-consensus-section'));
        assert.ok(!conciseIds.includes('cluster-concept-index'));
      }
      const conciseTocWithReviews = buildSynthesisToc({
        ...concise,
        reviews: [{ title: 'A', memberCount: 2 }, { title: 'B', memberCount: 2 }],
      });
      const conciseReviewIds = conciseTocWithReviews.groups.flatMap((group: any) =>
        group.items.map((item: any) => item.id)
      );
      assert.ok(conciseReviewIds.includes('cluster-consensus-section'));
      assert.ok(!conciseReviewIds.includes('cluster-concept-index'));
      const insufficientToc = buildSynthesisToc(insufficient);
      if (insufficientToc) {
        assert.equal(insufficientToc.groups[0].items[0].meta, '样本不足');
      }
    });

    await check('导出兼容：Node 端生成 HTML 含 3 区块且共识唯一', () => {
      const html = renderClusterDocumentHtml(full, { version: '1.0', generatedAtLabel: '2026-12-24 12:00' });
      assert.ok(html.includes('cluster-entry-lead-block'));
      assert.ok(html.includes('id="cluster-concept-index"'));
      assert.equal((html.match(/id="cluster-consensus-section"/g) || []).length, 1);
      assert.ok(!html.includes('<script>alert(3)</script>'));
      const conciseHtml = renderClusterDocumentHtml(concise, { version: '1.0', generatedAtLabel: '2026-12-24 12:00' });
      assert.ok(conciseHtml.includes('简版事实卡'));
      assert.ok(!conciseHtml.includes('id="cluster-concept-index"'));
      assert.equal((conciseHtml.match(/id="cluster-consensus-section"/g) || []).length, 1);
    });

    await check('降级：投影损坏（缺失概念行/删除表）时 getTopicDetail 不抛错', async () => {
      // 删除被关系引用的概念行：关系应被跳过而不是崩溃
      await getDb().deleteFrom('cluster_wiki_concepts').where('concept_id', '=', 'c6').execute();
      const degraded = await getTopicDetail('t-full');
      assert.ok(degraded, '主题详情仍应返回');
      assert.ok(!(degraded!.conceptRelations ?? []).some((item) => item.edgeId === 'e1'));
      assert.ok((degraded!.conceptRelations ?? []).every((item) => item.source.conceptId && item.target.conceptId));

      await getDb().executeQuery({ sql: 'DROP TABLE cluster_wiki_sync_meta', parameters: [] } as any).catch(async () => {
        const DatabaseCtor = (await import('better-sqlite3')).default;
        const raw = new DatabaseCtor(dbPath);
        raw.exec('DROP TABLE cluster_wiki_sync_meta');
        raw.close();
      });
      const noProjection = await getTopicDetail('t-full');
      assert.ok(noProjection);
      assert.equal(noProjection!.concepts, undefined);
      assert.equal(noProjection!.conceptCoverage, undefined);
    });

    await check('埋点：事件白名单校验、写入与按事件聚合', async () => {
      assert.equal(isClusterUiEventName('entry_citation_click'), true);
      assert.equal(isClusterUiEventName('unknown_event'), false);
      await insertClusterUiEvent({ topicId: fullId, eventName: 'entry_citation_click', articleId: 101, source: 'consensus' });
      await insertClusterUiEvent({ topicId: fullId, eventName: 'entry_citation_click', articleId: 102, source: 'consensus' });
      await insertClusterUiEvent({ topicId: fullId, eventName: 'concept_index_toggle', expanded: true });
      await insertClusterUiEvent({ topicId: fullId, eventName: 'entry_anchor_click', target: 'gaps' });
      const summary = await summarizeClusterUiEvents();
      const byName = new Map(summary.map((row) => [row.eventName, row.count]));
      assert.equal(byName.get('entry_citation_click'), 2);
      assert.equal(byName.get('concept_index_toggle'), 1);
      assert.equal(byName.get('entry_anchor_click'), 1);
    });

    await check('分析哈希：邻题展示分数扰动不影响签名，证据内容变化才影响（P1-02/P3-03）', () => {
      const baseCandidate = {
        topicId: 2,
        name: '邻近主题',
        keywords: ['图书', '服务'],
        evidence: [{ articleId: 2, method: '实验研究', studyObject: '公共图书馆', coreFinding: '邻题发现' }],
      };
      const sigA = buildRelatedTopicSignature([{ ...baseCandidate, score: 0.541 } as any]);
      const sigB = buildRelatedTopicSignature([{ ...baseCandidate, score: 0.5392, focusSimilarity: 0.1 } as any]);
      assert.deepEqual(sigA, sigB);
      const hashInput = (sig: string[]) => ({
        topicId: 1,
        name: '当前主题',
        keywords: ['智慧图书馆'],
        metricsSignature: 'm',
        promptSignature: 'shared',
        memberIds: [1],
        facetTexts: ['f'],
        angleKeys: ['a:linear'],
        representativeIds: [1],
        relatedTopicSignature: sig,
      });
      assert.equal(computeInputHash(hashInput(sigA)), computeInputHash(hashInput(sigB)));
      const sigC = buildRelatedTopicSignature([
        { ...baseCandidate, evidence: [{ ...baseCandidate.evidence[0], coreFinding: '邻题新发现' }] },
      ]);
      assert.notEqual(computeInputHash(hashInput(sigA)), computeInputHash(hashInput(sigC)));
      assert.ok(sigA.length === 1 && !sigA[0].includes('0.54'));
    });

    await check('沉睡主题每月最多重新置脏一次，不饿死新脏主题（P2-03）', async () => {
      const staleA = await createTopicWithLinks('t-stale-a', '沉睡主题A', [701]);
      const staleB = await createTopicWithLinks('t-stale-b', '沉睡主题B', [702]);
      const fresh = await createTopicWithLinks('t-fresh-c', '新文章主题', [703]);
      await clearTopicDirty(staleA, '2025-01-01T00:00:00.000Z');
      await clearTopicDirty(staleB, '2025-01-01T00:00:00.000Z');
      await clearTopicDirty(fresh, '2025-01-01T00:00:00.000Z');
      const metric = (topicId: number, period: string) => ({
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
      await replaceTopicMetrics(staleA, [metric(staleA, '2024-10')]);
      await replaceTopicMetrics(staleB, [metric(staleB, '2024-10')]);
      await replaceTopicMetrics(fresh, [metric(fresh, '2024-12')]);
      await writeAnalysis(staleB, { overview: '本月已分析', linkedCount: 1 });
      await getDb()
        .updateTable('cluster_topic_analysis')
        .set({ analyzed_at: '2025-01-10T00:00:00.000Z' })
        .where('topic_id', '=', staleB)
        .execute();
      const marked = await markStaleTopicsDirty(1, new Date('2025-01-15T00:00:00.000Z'));
      assert.equal(marked, 1);
      const dirtyIds = (await listDirtyTopics(1)).map((topic) => topic.id);
      assert.ok(dirtyIds.includes(staleA));
      assert.ok(!dirtyIds.includes(staleB), '同月已分析的沉睡主题不应重复置脏');
      assert.ok(!dirtyIds.includes(fresh));
      // 下个月重新允许置脏
      await clearTopicDirty(staleB, '2025-01-01T00:00:00.000Z');
      const nextMonth = await markStaleTopicsDirty(1, new Date('2025-02-15T00:00:00.000Z'));
      assert.ok(nextMonth >= 1);
      const dirtyNext = (await listDirtyTopics(1)).map((topic) => topic.id);
      assert.ok(dirtyNext.includes(staleB));
    });

    await check('主题合并：其他空白的 adjacent_topic_id/name 被改写到吸收方（P2-07）', async () => {
      await replaceTopicGaps(lowCovId, [
        {
          userId: 1,
          setVersion: 1,
          topicId: lowCovId,
          gapKey: 'gp-adj',
          subtopicKey: null,
          scope: 'topic',
          gap: '指向邻题的跨主题空白',
          basis: 'cross_topic_gap',
          method: null,
          object: null,
          evidenceScope: 'adjacent',
          adjacentTopicId: conciseId,
          adjacentTopicName: '简版事实主题',
          evidenceIds: [601],
          embedding: null,
          embeddingDim: null,
          sourceAnalysisHash: 'h',
        },
      ]);
      await remapAdjacentTopicReferences(conciseId, fullId);
      const rows = await getDb()
        .selectFrom('cluster_topic_gaps')
        .selectAll()
        .where('topic_id', '=', lowCovId)
        .where('gap_key', '=', 'gp-adj')
        .execute();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].adjacent_topic_id, fullId);
      assert.equal(rows[0].adjacent_topic_name, '完整入口主题');
    });

    console.log(`\n✅ 主题综述入口卡测试通过：${passed} 项`);
  } finally {
    await closeDb();
    fs.rmSync(dbPath, { force: true });
    for (const suffix of ['-wal', '-shm']) fs.rmSync(dbPath + suffix, { force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
