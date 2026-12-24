/**
 * 一次性脚本：强制重跑全部已分析主题的两阶段分析（阶段 A + 阶段 B）。
 *
 * 用途：分析契约或提示词升级（如 contract:v3 的关联主题与跨主题空白）后，
 * 旧缓存指纹失效，但未变脏的主题不会被日常流水线选中。本脚本对当前 active
 * 版本中 `status='ok'` 的主题逐个调用 `runTopicAnalysis(id, { force: true })`，
 * 重写 `cluster_topic_analysis` 与主题级空白（materializeTopicGaps）。
 *
 * 不做什么：不重算派生层、不重跑深度综述/洞察、不生成版本文件。
 *
 * 运行方式：
 *   pnpm run cluster:rerun-analysis -- --dry-run        # 只列出目标主题
 *   pnpm run cluster:rerun-analysis -- --yes            # 全量强刷（约 2 次 LLM/主题）
 *   pnpm run cluster:rerun-analysis -- --yes --limit 5  # 只跑前 5 个
 */

import 'dotenv/config';

import { closeDb, getDb } from '../src/db.js';
import { CLUSTER_CONFIG } from '../src/topic-cluster/config.js';
import { getActiveSet } from '../src/topic-cluster/repo/sets.js';
import { clearTopicDirty } from '../src/topic-cluster/repo/topics.js';
import { runTopicAnalysis } from '../src/topic-cluster/service/analysis-runner.js';

interface CliOptions {
  dryRun: boolean;
  yes: boolean;
  limit: number | null;
  help: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { dryRun: false, yes: false, limit: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--yes' || arg === '-y') options.yes = true;
    else if (arg === '--limit') options.limit = Number(argv[++i]);
    else {
      console.error(`未知参数：${arg}（用 --help 查看用法）`);
      process.exit(1);
    }
  }
  return options;
}

function printHelp(): void {
  console.log(`强制重跑已分析主题的两阶段分析

用法：pnpm run cluster:rerun-analysis [选项]

选项：
  --dry-run   只列出目标主题，不写库、不调用 LLM
  --yes, -y   确认执行（除 --dry-run 外必填）
  --limit N   最多处理 N 个主题（默认全部）
  -h, --help  显示本帮助
`);
}

async function listAnalyzedTopicIds(setVersion: number, limit: number | null): Promise<number[]> {
  const query = getDb()
    .selectFrom('cluster_topic_analysis as a')
    .innerJoin('cluster_topics as t', 't.id', 'a.topic_id')
    .select(['a.topic_id as topic_id', 't.name as name'])
    .where('t.set_version', '=', setVersion)
    .where('a.status', '=', 'ok')
    .orderBy('a.topic_id', 'asc');
  const rows = limit !== null ? await query.limit(limit).execute() : await query.execute();
  return rows.map((row) => row.topic_id);
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }

  const active = await getActiveSet(CLUSTER_CONFIG.userId);
  if (!active) {
    console.error('当前没有 active 主题集合版本。');
    process.exitCode = 1;
    return;
  }

  const topicIds = await listAnalyzedTopicIds(active.version, options.limit);
  console.log(`集合版本：v${active.version}；待强制重跑主题：${topicIds.length} 个`);
  if (topicIds.length === 0) return;

  if (options.dryRun) {
    console.log(`主题 id：${topicIds.join(', ')}`);
    console.log(`预计 LLM 调用：约 ${topicIds.length * 2} 次（每主题阶段 A + 阶段 B）`);
    return;
  }

  if (!options.yes) {
    console.error('拒绝执行：将消耗 LLM 调用并改写分析结果。确认请加 --yes。');
    process.exitCode = 1;
    return;
  }

  let ok = 0;
  let partial = 0;
  let failed = 0;
  const failures: Array<{ topicId: number; error: string }> = [];

  for (let i = 0; i < topicIds.length; i += 1) {
    const topicId = topicIds[i];
    const prefix = `[${i + 1}/${topicIds.length}] 主题 #${topicId}`;
    const outcome = await runTopicAnalysis(topicId, { force: true });

    if (outcome.status === 'ok') {
      ok += 1;
      await clearTopicDirty(topicId, new Date().toISOString());
      console.log(`${prefix}：ok（角度 ${outcome.angleCount}，空白 ${outcome.gapCount}）`);
    } else if (outcome.status === 'partial') {
      partial += 1;
      console.log(`${prefix}：partial（阶段 A 已落库，阶段 B 待重试）：${outcome.error ?? '未知错误'}`);
    } else {
      failed += 1;
      failures.push({ topicId, error: outcome.error ?? '未知错误' });
      console.log(`${prefix}：${outcome.status}：${outcome.error ?? '未知错误'}`);
    }
  }

  console.log(
    `重跑完成：成功 ${ok}，partial ${partial}，其他 ${failed}（共 ${topicIds.length}）`
  );
  for (const failure of failures.slice(0, 10)) {
    console.log(`  ✗ 主题 #${failure.topicId}：${failure.error}`);
  }
  if (partial > 0 || failed > 0) process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error('❌ 执行失败：', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb();
    // 部分 LLM 客户端连接句柄不会自行释放，显式退出避免进程挂起。
    process.exit(process.exitCode ?? 0);
  });
