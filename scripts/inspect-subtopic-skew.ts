/**
 * 只读诊断：对比「库里现有子课题切分」与「新 Ward 切分」在每个主题上的差异。
 *
 * 用途：判断哪些主题需要用新切分整体重跑（综述 + 空白 + 洞察）。
 * 不做任何写库操作、不调用 LLM/embedding。
 *
 * 运行：
 *   npx tsx scripts/inspect-subtopic-skew.ts
 *   npx tsx scripts/inspect-subtopic-skew.ts --min 10   # 只看成员 >= 10 篇的主题
 */

import 'dotenv/config';

import { closeDb, getDb } from '../src/db.js';
import { CLUSTER_CONFIG } from '../src/topic-cluster/config.js';
import { getActiveSet } from '../src/topic-cluster/repo/sets.js';
import { listTopicsByVersion } from '../src/topic-cluster/repo/topics.js';
import { loadTopicMembers } from '../src/topic-cluster/service/member-view.js';
import { partitionReviewGroups } from '../src/topic-cluster/service/review-builder.js';

interface Row {
  slug: string;
  name: string;
  members: number;
  storedKeys: string[];
  storedSizes: number[];
  newKeys: string[];
  newSizes: number[];
}

function share(sizes: number[], total: number): number {
  return sizes.length === 0 || total === 0 ? 0 : sizes[0] / total;
}

function pct(value: number): string {
  return `${(value * 100).toFixed(0)}%`;
}

async function main(): Promise<void> {
  const minArgIndex = process.argv.indexOf('--min');
  const minMembers = minArgIndex > 0 ? Number(process.argv[minArgIndex + 1]) : 0;

  const active = await getActiveSet(CLUSTER_CONFIG.userId);
  if (!active) {
    console.error('未找到 active 版本。');
    return;
  }

  const topics = await listTopicsByVersion(active.version);
  const db = getDb();
  const rows: Row[] = [];

  for (const topic of topics) {
    if (topic.linked_count < minMembers) continue;

    const stored = await db
      .selectFrom('cluster_topic_reviews as r')
      .select(['r.review_key', 'r.linked_count'])
      .where('r.topic_id', '=', topic.id)
      .where('r.status', '=', 'ok')
      .execute();

    const { members } = await loadTopicMembers(topic.id);
    const partitions = partitionReviewGroups(members);

    rows.push({
      slug: topic.slug,
      name: topic.name,
      members: topic.linked_count,
      storedKeys: stored.map((item) => item.review_key).sort(),
      storedSizes: stored.map((item) => item.linked_count).sort((a, b) => b - a),
      newKeys: partitions.map((item) => item.key).sort(),
      newSizes: partitions.map((item) => item.memberIds.length).sort((a, b) => b - a),
    });
  }

  rows.sort((a, b) => b.members - a.members);

  const header = [
    '主题',
    '成员',
    '现有簇',
    '现有最大',
    '现有2篇',
    '新簇',
    '新最大',
    '新2篇',
    'key相同',
    '结论',
  ];

  console.log(
    `\n版本 v${active.version}；主题 ${rows.length} 个；新切分阈值 subtopicThreshold=${CLUSTER_CONFIG.subtopicThreshold}\n`
  );
  console.log(header.join('\t'));

  let needRerun = 0;
  for (const row of rows) {
    const sameKeys =
      row.storedKeys.length === row.newKeys.length &&
      row.storedKeys.every((key, index) => key === row.newKeys[index]);
    const storedTiny = row.storedSizes.filter((size) => size <= 2).length;
    const newTiny = row.newSizes.filter((size) => size <= 2).length;
    const skewGap = share(row.storedSizes, row.members) - share(row.newSizes, row.members);

    const reasons: string[] = [];
    if (!sameKeys) reasons.push('切分边界变化');
    if (storedTiny > newTiny) reasons.push(`现有残差簇 ${storedTiny} 个`);
    if (skewGap >= 0.15) reasons.push(`最大簇占比 ${pct(share(row.storedSizes, row.members))}→${pct(share(row.newSizes, row.members))}`);

    if (reasons.length > 0) needRerun += 1;

    console.log(
      [
        row.slug.slice(4, 16),
        row.members,
        row.storedKeys.length,
        `${row.storedSizes[0] ?? 0}(${pct(share(row.storedSizes, row.members))})`,
        storedTiny,
        row.newKeys.length,
        `${row.newSizes[0] ?? 0}(${pct(share(row.newSizes, row.members))})`,
        newTiny,
        sameKeys ? '是' : '否',
        reasons.length > 0 ? `需重跑：${reasons.join('；')}` : '可暂不动',
      ].join('\t')
    );
  }

  console.log(`\n需要重跑：${needRerun} / ${rows.length}`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb();
    process.exit(process.exitCode ?? 0);
  });
