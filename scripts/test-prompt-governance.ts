/**
 * 提示词治理与子群空白结构化回归测试（临时 SQLite，不触碰 data/ 真实库，不调用 LLM）。
 *
 * 覆盖：
 *   1. 061 迁移：system_prompts.default_hash 列存在；
 *   2. DB 默认提示词升级：未修改旧默认升级、已匹配新默认回填指纹、用户自定义永不覆盖、缺失创建；
 *   3. 用户编辑提示词后 default_hash 清空；仅改名称不清空；
 *   4. resolvePromptFingerprint：DB 覆盖优先、缺省回退内置 md；
 *   5. 提示词指纹纳入所有缓存键：analysis / review / subtopic gaps / insight；
 *   6. 子群空白 basis_type 白名单、matrix_hole 条件结构化字段与词条白名单校验。
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import type {
  ClusterTopicGapsSelection,
  ClusterTopicReviewsSelection,
} from '../src/db.js';

const dbPath = path.join(tmpdir(), `cluster-prompt-governance-test-${process.pid}-${Date.now()}.db`);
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
  const bootstrap = new Database(dbPath);
  bootstrap.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT);
    INSERT INTO users (id, username) VALUES (1, 'u1'), (2, 'u2');
    CREATE TABLE system_prompts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      type TEXT NOT NULL,
      name TEXT NOT NULL,
      template TEXT NOT NULL,
      variables TEXT,
      is_active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
  bootstrap
    .prepare(
      'INSERT INTO system_prompts (user_id, type, name, template, is_active) VALUES (?, ?, ?, ?, 1)'
    )
    .run(1, 'cluster_subtopic_gaps', '子主题空白', '旧默认 V1');
  bootstrap
    .prepare(
      'INSERT INTO system_prompts (user_id, type, name, template, is_active) VALUES (?, ?, ?, ?, 1)'
    )
    .run(1, 'cluster_deep_review', '用户自定义综述', '用户自定义综述提示词');
  bootstrap
    .prepare(
      'INSERT INTO system_prompts (user_id, type, name, template, is_active) VALUES (?, ?, ?, ?, 1)'
    )
    .run(1, 'cluster_insight', '新默认洞察', '新默认 V2');
  bootstrap.exec(fs.readFileSync(path.join(process.cwd(), 'sql/061_system_prompt_default_hash.sql'), 'utf8'));
  bootstrap.close();

  const { closeDb, getDb } = await import('../src/db.js');
  const {
    hashPromptTemplate,
    planDefaultPromptUpgrade,
    syncDefaultSystemPromptsForUser,
    resolvePromptFingerprint,
    readDefaultPromptTemplate,
    updateSystemPrompt,
    LEGACY_DEFAULT_PROMPT_HASHES,
  } = await import('../src/api/system-prompts.js');
  const { computeInputHash } = await import('../src/topic-cluster/service/analysis-runner.js');
  const {
    computeReviewHash,
    computeSubtopicGapHash,
  } = await import('../src/topic-cluster/service/review-runner.js');
  const { computeReportHash } = await import('../src/topic-cluster/service/insight-runner.js');
  const { parseSubtopicGaps } = await import('../src/topic-cluster/llm/subtopic-gaps.js');
  const { ClusterSchemaError } = await import('../src/topic-cluster/llm/schema.js');

  try {
    await checkAsync('061 迁移新增 system_prompts.default_hash 列', async () => {
      const probe = new Database(dbPath, { readonly: true });
      const columns = probe.prepare('PRAGMA table_info(system_prompts)').all() as Array<{
        name: string;
      }>;
      probe.close();
      assert.equal(columns.some((row) => row.name === 'default_hash'), true);
    });

    const injectedDefaults = {
      cluster_subtopic_gaps: '新默认 V2',
      cluster_deep_review: '新综述默认 V2',
      cluster_insight: '新默认 V2',
    };
    const injectedLegacy = {
      cluster_subtopic_gaps: [hashPromptTemplate('旧默认 V1')],
    };

    await checkAsync('DB 默认提示词同步：旧默认升级/新默认回填/自定义保留/缺失创建', async () => {
      const user1 = await syncDefaultSystemPromptsForUser(1, {
        defaultTemplates: injectedDefaults,
        legacyDefaultHashes: injectedLegacy,
      });
      assert.equal(user1.created, 0);
      assert.equal(user1.upgraded, 1);
      assert.equal(user1.backfilled, 1);

      const rows = await getDb()
        .selectFrom('system_prompts')
        .selectAll()
        .where('user_id', '=', 1)
        .execute();
      const subtopic = rows.find((row) => row.type === 'cluster_subtopic_gaps');
      assert.equal(subtopic?.template, '新默认 V2');
      assert.equal(subtopic?.default_hash, hashPromptTemplate('新默认 V2'));

      const custom = rows.find((row) => row.type === 'cluster_deep_review');
      assert.equal(custom?.template, '用户自定义综述提示词');
      assert.equal(custom?.default_hash, null);

      const insight = rows.find((row) => row.type === 'cluster_insight');
      assert.equal(insight?.template, '新默认 V2');
      assert.equal(insight?.default_hash, hashPromptTemplate('新默认 V2'));

      // 幂等：再次同步不重复升级/回填
      const again = await syncDefaultSystemPromptsForUser(1, {
        defaultTemplates: injectedDefaults,
        legacyDefaultHashes: injectedLegacy,
      });
      assert.equal(again.upgraded, 0);
      assert.equal(again.backfilled, 0);

      // 缺失用户：按注入默认模板创建
      const user2 = await syncDefaultSystemPromptsForUser(2, {
        defaultTemplates: injectedDefaults,
        legacyDefaultHashes: injectedLegacy,
      });
      assert.equal(user2.created, 3);
      const rows2 = await getDb()
        .selectFrom('system_prompts')
        .selectAll()
        .where('user_id', '=', 2)
        .execute();
      assert.equal(rows2.length, 3);
      assert.ok(rows2.every((row) => Boolean(row.default_hash)));
    });

    await checkAsync('planDefaultPromptUpgrade 纯函数分支完整', async () => {
      const newDefault = '新默认 V2';
      const newHash = hashPromptTemplate(newDefault);
      assert.equal(
        planDefaultPromptUpgrade({
          rowDefaultHash: newHash,
          rowTemplate: newDefault,
          newDefaultTemplate: newDefault,
        }),
        'keep_current'
      );
      assert.equal(
        planDefaultPromptUpgrade({
          rowDefaultHash: null,
          rowTemplate: newDefault,
          newDefaultTemplate: newDefault,
        }),
        'backfill_hash'
      );
      const oldHash = hashPromptTemplate('旧默认 V1');
      assert.equal(
        planDefaultPromptUpgrade({
          rowDefaultHash: oldHash,
          rowTemplate: '旧默认 V1',
          newDefaultTemplate: newDefault,
        }),
        'upgrade_default'
      );
      assert.equal(
        planDefaultPromptUpgrade({
          rowDefaultHash: null,
          rowTemplate: '旧默认 V1',
          newDefaultTemplate: newDefault,
          legacyDefaultHashes: [oldHash],
        }),
        'upgrade_default'
      );
      assert.equal(
        planDefaultPromptUpgrade({
          rowDefaultHash: null,
          rowTemplate: '用户自定义',
          newDefaultTemplate: newDefault,
          legacyDefaultHashes: [oldHash],
        }),
        'keep_custom'
      );
    });

    await checkAsync('用户编辑模板会清空 default_hash，仅改名保持默认跟踪', async () => {
      const before = await getDb()
        .selectFrom('system_prompts')
        .selectAll()
        .where('user_id', '=', 2)
        .where('type', '=', 'cluster_subtopic_gaps')
        .executeTakeFirstOrThrow();
      const newHash = hashPromptTemplate('新默认 V2');
      assert.equal(before.default_hash, newHash);

      await updateSystemPrompt(before.id, 2, { name: '仅改名称' });
      const renamed = await getDb()
        .selectFrom('system_prompts')
        .select(['name', 'default_hash'])
        .where('id', '=', before.id)
        .executeTakeFirstOrThrow();
      assert.equal(renamed.default_hash, newHash);

      await updateSystemPrompt(before.id, 2, { template: '用户自定义系统提示词' });
      const customized = await getDb()
        .selectFrom('system_prompts')
        .select(['template', 'default_hash'])
        .where('id', '=', before.id)
        .executeTakeFirstOrThrow();
      assert.equal(customized.template, '用户自定义系统提示词');
      assert.equal(customized.default_hash, null);
    });

    await checkAsync('resolvePromptFingerprint：DB 覆盖优先，缺省回退内置 md', async () => {
      const md = readDefaultPromptTemplate('cluster_subtopic_gaps') ?? '';
      assert.ok(md.includes('basis_type'));
      assert.ok(md.includes('matrix_hole'));
      const mdHash = hashPromptTemplate(md);
      assert.notEqual(
        mdHash,
        LEGACY_DEFAULT_PROMPT_HASHES.cluster_subtopic_gaps[0]
      );
      assert.equal(await resolvePromptFingerprint(undefined, 'cluster_subtopic_gaps'), mdHash);
      assert.equal(await resolvePromptFingerprint(99999, 'cluster_subtopic_gaps'), mdHash);
      assert.equal(
        await resolvePromptFingerprint(1, 'cluster_subtopic_gaps'),
        hashPromptTemplate('新默认 V2')
      );
      assert.equal(
        await resolvePromptFingerprint(2, 'cluster_subtopic_gaps'),
        hashPromptTemplate('用户自定义系统提示词')
      );
    });

    await checkAsync('提示词模板指纹纳入分析/综述/子群空白/洞察四类缓存键', async () => {
      const baseAnalysis = {
        topicId: 1,
        name: '主题',
        keywords: ['k'],
        metricsSignature: 'm',
        promptSignature: 'phaseA:a|phaseB:b',
        memberIds: [1, 2],
        facetTexts: ['f'],
        angleKeys: ['a:linear'],
        representativeIds: [1],
        relatedTopicSignature: [],
      };
      assert.notEqual(
        computeInputHash({ ...baseAnalysis, promptSignature: 'phaseA:a|phaseB:c' }),
        computeInputHash(baseAnalysis)
      );

      const group = { memberIds: [1, 2], representativeIds: [1], facetSignature: 'sig' };
      const reviewBase = { topicId: 1, topicName: '主题', group, promptFingerprint: 'p1' };
      assert.notEqual(
        computeReviewHash({ ...reviewBase, promptFingerprint: 'p2' }),
        computeReviewHash(reviewBase)
      );
      assert.notEqual(
        computeReviewHash({ ...reviewBase, context: 'c1' }),
        computeReviewHash({ ...reviewBase, context: 'c2' })
      );

      const subtopicBase = {
        topicId: 1,
        topicName: '主题',
        subtopicKey: 'sub',
        group: { memberIds: [1, 2], facetSignature: 'sig' },
        promptFingerprint: 'p1',
      };
      assert.notEqual(
        computeSubtopicGapHash({ ...subtopicBase, promptFingerprint: 'p2' }),
        computeSubtopicGapHash(subtopicBase)
      );
      assert.notEqual(
        computeSubtopicGapHash({ ...subtopicBase, context: 'c1' }),
        computeSubtopicGapHash({ ...subtopicBase, context: 'c2' })
      );
      assert.notEqual(
        computeSubtopicGapHash({ ...subtopicBase, reviewFingerprint: 'r1' }),
        computeSubtopicGapHash({ ...subtopicBase, reviewFingerprint: 'r2' })
      );

      const cluster = {
        topicId: 1,
        refs: [
          { kind: 'review' as const, id: 11, topicId: 1 },
          { kind: 'gap' as const, id: 21, topicId: 1 },
        ],
      };
      const reviews = [{ id: 11, input_hash: 'r1' }] as unknown as ClusterTopicReviewsSelection[];
      const gaps = [
        {
          id: 21,
          gap: '空白',
          scope: 'topic',
          basis: 'staleness',
          subtopic_key: null,
          source_analysis_hash: 'h',
        },
      ] as unknown as ClusterTopicGapsSelection[];
      assert.notEqual(
        computeReportHash(cluster, reviews, gaps, 'p2'),
        computeReportHash(cluster, reviews, gaps, 'p1')
      );
    });

    await checkAsync('子群空白 basis_type 白名单与 matrix_hole 条件结构化字段校验', async () => {
      const allowed = new Set([1, 2, 3]);
      const parsed = parseSubtopicGaps(
        {
          gaps: [
            {
              gap: '多位成员自陈样本仅限单馆。',
              basis_type: 'limitation',
              method: '应被忽略',
              object: '应被忽略',
              evidence_article_ids: [1],
            },
            {
              gap: '局部矩阵缺少实验研究×公共图书馆组合。',
              basis_type: 'matrix_hole',
              method: '实验研究',
              object: '公共图书馆',
              evidence_article_ids: [2],
            },
            {
              gap: '跨区域验证设计不足。',
              basis_type: 'llm_analysis',
              evidence_article_ids: [3],
            },
            { gap: '缺少依据类型', evidence_article_ids: [1] },
            { gap: '依据类型越界', basis_type: 'cross_topic_gap', evidence_article_ids: [1] },
            {
              gap: '矩阵缺对象',
              basis_type: 'matrix_hole',
              method: '实验研究',
              evidence_article_ids: [1],
            },
            {
              gap: '矩阵方法不在白名单',
              basis_type: 'matrix_hole',
              method: '虚构方法',
              object: '公共图书馆',
              evidence_article_ids: [1],
            },
            {
              gap: '矩阵对象不在白名单',
              basis_type: 'matrix_hole',
              method: '实验研究',
              object: '虚构对象',
              evidence_article_ids: [1],
            },
          ],
        },
        allowed,
        {
          allowedMethods: new Set(['实验研究']),
          allowedObjects: new Set(['公共图书馆']),
        }
      );
      assert.equal(parsed.length, 3);
      assert.equal(parsed[0].basisType, 'limitation');
      assert.equal(parsed[0].method, null);
      assert.equal(parsed[0].object, null);
      assert.equal(parsed[1].basisType, 'matrix_hole');
      assert.equal(parsed[1].method, '实验研究');
      assert.equal(parsed[1].object, '公共图书馆');
      assert.equal(parsed[2].basisType, 'llm_analysis');
      assert.equal(parsed[2].method, null);

      assert.deepEqual(
        parseSubtopicGaps(
          { gaps: [{ gap: '无有效依据', basis_type: 'limitation', evidence_article_ids: [999] }] },
          allowed
        ),
        []
      );
      assert.throws(() => parseSubtopicGaps({}, allowed), ClusterSchemaError);
    });

    console.log(`\n提示词治理与子群空白结构化测试通过：${passed} 项`);
  } finally {
    await closeDb();
  }
}

main()
  .catch((error) => {
    console.error('❌ 提示词治理测试失败：', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => {
    for (const suffix of ['', '-wal', '-shm']) {
      rmSync(`${dbPath}${suffix}`, { force: true });
    }
  });
