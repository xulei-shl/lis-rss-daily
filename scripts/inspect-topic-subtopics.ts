/**
 * 只读诊断：在真实主题上跑一遍新的 Ward 子课题切分。
 *
 * 读取 active 版本里的某个主题，加载成员向量，分别按「脉络」与「深度综述」
 * 两条生产路径调用 groupSubtopics / groupAngles，打印子课题规模分布与内聚度。
 *
 * 不做任何写库操作、不调用 LLM/embedding。
 *
 * 运行：
 *   npx tsx scripts/inspect-topic-subtopics.ts v1-t-001-ab327d52
 */

import 'dotenv/config';

import { closeDb } from '../src/db.js';
import { CLUSTER_CONFIG, CLUSTER_LIMITS } from '../src/topic-cluster/config.js';
import {
  groupAngles,
  groupSubtopics,
  resolveSubtopicBudget,
  type ChainItem,
} from '../src/topic-cluster/domain/chaining.js';
import { cosine } from '../src/topic-cluster/domain/vector.js';
import { getActiveSet } from '../src/topic-cluster/repo/sets.js';
import { getTopicBySlug } from '../src/topic-cluster/repo/topics.js';
import { loadTopicMembers, type TopicMemberView } from '../src/topic-cluster/service/member-view.js';

function toChainItem(member: TopicMemberView): ChainItem {
  return {
    articleId: member.articleId,
    vector: member.vector,
    eventDate: member.eventDate,
    precision: member.precision,
    methodKeys: member.methodKeys,
    objectKeys: member.objectKeys,
  };
}

function summarize(
  label: string,
  groups: ReturnType<typeof groupSubtopics>,
  total: number
): void {
  const sizes = groups.map((group) => group.members.length).sort((a, b) => b - a);
  const covered = sizes.reduce((sum, size) => sum + size, 0);
  console.log(`\n── ${label} ──`);
  console.log(`  子课题 ${groups.length} 个  成员合计 ${covered} / ${total}  未归组 ${total - covered}`);
  if (sizes.length === 0) return;
  const maxShare = sizes[0] / total;
  const residual = groups.filter((group) => group.members.length <= 2).length;
  console.log(`  规模分布：${sizes.join(', ')}`);
  console.log(`  最大簇 ${sizes[0]} 篇（占比 ${(maxShare * 100).toFixed(1)}%）  2 篇级残差簇 ${residual} 个`);

  groups.forEach((group, index) => {
    const centroid = group.centroid;
    const sims = group.members.map((member) => cosine(member.vector, centroid)).sort((a, b) => a - b);
    const median = sims[Math.floor(sims.length / 2)] ?? 0;
    const min = sims[0] ?? 0;
    const span = group.members
      .map((member) => member.eventDate)
      .filter((date): date is string => Boolean(date))
      .sort();
    const period = span.length > 0 ? `${span[0].slice(0, 7)} → ${span[span.length - 1].slice(0, 7)}` : '无日期';
    console.log(
      `    #${index + 1}  ${String(group.members.length).padStart(3)} 篇  ` +
        `key=${group.subtopicKey}  质心相似 中位 ${median.toFixed(3)} / 最小 ${min.toFixed(3)}  ${period}`
    );
  });
}

async function main(): Promise<void> {
  const slug = process.argv[2];
  if (!slug) {
    console.error('用法：npx tsx scripts/inspect-topic-subtopics.ts <topic-slug>');
    process.exit(1);
  }

  const active = await getActiveSet(CLUSTER_CONFIG.userId);
  if (!active) {
    console.error('未找到 active 版本，请先执行 pnpm run cluster:init。');
    return;
  }

  const topic = await getTopicBySlug(active.version, slug);
  if (!topic) {
    console.error(`在版本 v${active.version} 中找不到主题 ${slug}`);
    return;
  }

  const { members, missingFacetArticleIds } = await loadTopicMembers(topic.id);
  console.log(`主题：${topic.name}`);
  console.log(`版本：v${active.version}  slug=${slug}  成员 ${members.length} 篇`);
  if (missingFacetArticleIds.length > 0) {
    console.log(`切面缺失、无法参与切分：${missingFacetArticleIds.length} 篇`);
  }
  if (members.length === 0) return;

  const items = members.map(toChainItem);

  // 深度综述路径（partitionReviewGroups）：上限按成员规模自适应，不再传固定值
  const reviewBudget = resolveSubtopicBudget(members.length);
  const reviewGroups = groupSubtopics(items, CLUSTER_CONFIG.subtopicThreshold);
  summarize(
    `深度综述路径 subtopicThreshold=${CLUSTER_CONFIG.subtopicThreshold} maxSubtopics=${reviewBudget.maxCount}（自适应）`,
    reviewGroups,
    members.length
  );

  // 脉络路径（thread-builder）
  const angleGroups = groupAngles(items, CLUSTER_CONFIG.angleThreshold, {
    maxAngleCount: CLUSTER_LIMITS.maxAngleCount,
  });
  summarize(
    `脉络路径 angleThreshold=${CLUSTER_CONFIG.angleThreshold} maxAngleCount=${CLUSTER_LIMITS.maxAngleCount}`,
    angleGroups,
    members.length
  );
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb();
    console.log('\n数据库连接已关闭');
  });
