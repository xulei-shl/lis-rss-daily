/**
 * 权威子主题分区纯函数验证（无需数据库/LLM/embedding）。
 * 运行：npx tsx scripts/test-subtopics.ts
 */

import assert from 'node:assert/strict';

import {
  RESIDUAL_SUBTOPIC_KEY,
  RESIDUAL_SUBTOPIC_LABEL,
  applyTaxonomyJudge,
  assertSubtopicCoverage,
  buildRuleSubtopics,
  syncSubtopicsDaily,
  type SubtopicMember,
  type SubtopicRecord,
} from '../src/topic-cluster/domain/subtopics.js';
import { resolveSubtopicBudget } from '../src/topic-cluster/domain/chaining.js';
import { buildReviewGroupsFromSubtopics } from '../src/topic-cluster/service/review-builder.js';
import type { TopicMemberView } from '../src/topic-cluster/service/member-view.js';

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

function unit(angleDeg: number, dim = 8): Float32Array {
  const rad = (angleDeg * Math.PI) / 180;
  const vector = new Float32Array(dim);
  vector[0] = Math.cos(rad);
  vector[1] = Math.sin(rad);
  let norm = 0;
  for (const value of vector) norm += value * value;
  norm = Math.sqrt(norm);
  for (let i = 0; i < vector.length; i += 1) vector[i] /= norm;
  return vector;
}

function makeMember(articleId: number, angleDeg: number, method = '实验研究', object = '高校图书馆'): SubtopicMember {
  return {
    articleId,
    vector: unit(angleDeg),
    eventDate: `2024-0${Math.min(9, (articleId % 9) + 1)}-01`,
    precision: 'day',
    methodKeys: [method],
    objectKeys: [object],
  };
}

function makeView(member: SubtopicMember): TopicMemberView {
  return {
    articleId: member.articleId,
    vector: member.vector,
    eventDate: member.eventDate,
    precision: member.precision,
    methodKeys: member.methodKeys,
    objectKeys: member.objectKeys,
    similarity: 0.9,
    isPrimary: true,
    rank: member.articleId,
    facet: {
      research_question: `研究问题 ${member.articleId}`,
      method: member.methodKeys[0] ?? '实验研究',
      study_object: member.objectKeys[0] ?? '高校图书馆',
      core_finding: `核心发现 ${member.articleId}`,
      limitation: '样本范围有限',
    },
  };
}

console.log('① 规则分区与覆盖不变量');
check('两个明显分离的方向被分成 2 个子主题，全部成员被覆盖', () => {
  const members = [
    makeMember(1, 0, '实验研究', '高校图书馆'),
    makeMember(2, 2, '实验研究', '高校图书馆'),
    makeMember(3, 178, '案例研究', '公共图书馆'),
    makeMember(4, 180, '案例研究', '公共图书馆'),
  ];
  const subtopics = buildRuleSubtopics(members);
  assert.equal(subtopics.length, 2);
  assertSubtopicCoverage(subtopics, members.map((m) => m.articleId));
  assert.equal(subtopics.filter((item) => item.isResidual).length, 0);
  assert.ok(subtopics.every((item) => item.label.length >= 2));
});

check('previous 身份平滑：成员不变时复用 key 与标签', () => {
  const members = [makeMember(1, 0), makeMember(2, 2), makeMember(3, 178), makeMember(4, 180)];
  const first = buildRuleSubtopics(members);
  const renamed = first.map((item) => ({ ...item, label: `保留-${item.subtopicKey}` }));
  const second = buildRuleSubtopics(members, renamed);
  assert.deepEqual(
    second.map((item) => item.subtopicKey).sort(),
    first.map((item) => item.subtopicKey).sort()
  );
  assert.ok(second.every((item) => item.label.startsWith('保留-')));
});

console.log('\n①.5 自适应子主题预算（成员规模 + 自然语义边界）');
check('规模预算随成员数平滑增长，硬熔断仅防失控', () => {
  const b4 = resolveSubtopicBudget(4);
  const b24 = resolveSubtopicBudget(24);
  const b80 = resolveSubtopicBudget(80);
  const b156 = resolveSubtopicBudget(156);
  assert.deepEqual({ b: b4.baselineCount, m: b4.maxCount }, { b: 2, m: 2 });
  assert.deepEqual({ b: b24.baselineCount, m: b24.maxCount }, { b: 5, m: 6 });
  assert.deepEqual({ b: b80.baselineCount, m: b80.maxCount }, { b: 9, m: 20 });
  assert.deepEqual({ b: b156.baselineCount, m: b156.maxCount }, { b: 12, m: 20 });
  assert.equal(b156.adaptive, true);
  const explicit = resolveSubtopicBudget(156, { maxSubtopics: 8 });
  assert.deepEqual(explicit, { baselineCount: 8, maxCount: 8, adaptive: false });
});

function basisMember(articleId: number, cluster: number, dim = 12): SubtopicMember {
  const vector = new Float32Array(dim);
  vector[cluster] = 1;
  return { ...makeMember(articleId, 0), vector };
}

check('自然语义边界可在规模预算内突破旧固定上限 10（156 篇 12 个正交簇）', () => {
  const members: SubtopicMember[] = [];
  for (let cluster = 0; cluster < 12; cluster += 1) {
    for (let i = 0; i < 13; i += 1) {
      members.push(basisMember(cluster * 13 + i + 1, cluster));
    }
  }
  const adaptive = buildRuleSubtopics(members);
  assert.equal(adaptive.length, 12, '自然边界应保留 12 个清晰子主题，而不是被硬截断为 10');
  assertSubtopicCoverage(adaptive, members.map((m) => m.articleId));
  // 显式传入旧上限时保持兼容：仍限制在 8
  const legacy = buildRuleSubtopics(members, [], { maxSubtopics: 8 });
  assert.equal(legacy.length, 8);
  assertSubtopicCoverage(legacy, members.map((m) => m.articleId));
});

check('极小主题受规模上限约束，不会切出超过规模预算的细碎簇', () => {
  const members = [
    basisMember(1, 0, 4),
    basisMember(2, 1, 4),
    basisMember(3, 2, 4),
    basisMember(4, 3, 4),
  ];
  const subtopics = buildRuleSubtopics(members);
  assert.equal(subtopics.length, 2);
  assertSubtopicCoverage(subtopics, [1, 2, 3, 4]);
});

console.log('\n② 日度增量同步（只归入/迁出，不重切）');
check('新增成员归入最近子主题；低相似度成员进入残差；迁出成员被移除', () => {
  const baseMembers = [
    makeMember(1, 0, '实验研究', '高校图书馆'),
    makeMember(2, 2, '实验研究', '高校图书馆'),
    makeMember(3, 178, '案例研究', '公共图书馆'),
    makeMember(4, 180, '案例研究', '公共图书馆'),
  ];
  const previous = buildRuleSubtopics(baseMembers);
  const currentMembers = [
    makeMember(1, 0, '实验研究', '高校图书馆'),
    makeMember(3, 178, '案例研究', '公共图书馆'),
    makeMember(4, 180, '案例研究', '公共图书馆'),
    makeMember(5, 1, '实验研究', '高校图书馆'), // 接近 0° -> 应归入 1 所在簇
    makeMember(6, 90, '问卷调查', '科研机构'), // 与两簇都远 -> 残差
  ];
  const sync = syncSubtopicsDaily(previous, currentMembers);
  assert.equal(sync.changed, true);
  assert.ok(sync.memberAddedIds.includes(5) && sync.memberAddedIds.includes(6));
  assert.ok(sync.memberRemovedIds.includes(2));
  assertSubtopicCoverage(sync.subtopics, currentMembers.map((m) => m.articleId));
  const residual = sync.subtopics.find((item) => item.isResidual);
  assert.ok(residual);
  assert.equal(residual!.subtopicKey, RESIDUAL_SUBTOPIC_KEY);
  assert.equal(residual!.label, RESIDUAL_SUBTOPIC_LABEL);
  assert.deepEqual(residual!.memberIds, [6]);
  const groupWith5 = sync.subtopics.find((item) => item.memberIds.includes(5));
  assert.ok(groupWith5 && groupWith5.memberIds.includes(1));
  assert.ok(sync.changedKeys.includes(groupWith5!.subtopicKey));
});

check('旧子主题全部迁空时回退规则重建，不把成员全塞残差', () => {
  const previous = buildRuleSubtopics([makeMember(1, 0), makeMember(2, 2)]);
  const current = [makeMember(10, 178), makeMember(11, 180)];
  const sync = syncSubtopicsDaily(previous, current);
  assert.ok(sync.subtopics.some((item) => !item.isResidual));
  assertSubtopicCoverage(sync.subtopics, [10, 11]);
});

console.log('\n③ LLM 分类判官动作应用');
function baseThree(): { members: SubtopicMember[]; subtopics: SubtopicRecord[] } {
  // 18 篇 → targetCount = clamp(ceil(18/8),2,max) = 3，三个紧簇方向明确
  const members: SubtopicMember[] = [];
  for (let i = 0; i < 6; i += 1) members.push(makeMember(1 + i, 0 + i * 0.2));
  for (let i = 0; i < 6; i += 1) members.push(makeMember(7 + i, 60 + i * 0.2));
  for (let i = 0; i < 6; i += 1) members.push(makeMember(13 + i, 120 + i * 0.2));
  const subtopics = buildRuleSubtopics(members);
  const byId = (id: number) => subtopics.find((item) => item.memberIds.includes(id))!;
  // 规范排序：按首成员方向重排为 A/B/C，便于断言
  const a = byId(1);
  const b = byId(7);
  const c = byId(13);
  return { members, subtopics: [a, b, c] };
}

check('重命名 + 合并 + 移动 + 拆分均保持覆盖且产生规范标签', () => {
  const { members, subtopics } = baseThree();
  assert.equal(subtopics.length, 3);
  const [a, b, c] = subtopics;
  assert.equal(a.memberIds.includes(1), true);
  assert.equal(b.memberIds.includes(7), true);
  assert.equal(c.memberIds.includes(13), true);
  const final = applyTaxonomyJudge(
    subtopics,
    [
      {
        subtopicKey: a.subtopicKey,
        label: '实验方法主线',
        splitArticleIds: [2],
        splitLabel: '新兴实验分支',
      },
      { subtopicKey: b.subtopicKey, label: '案例比较研究', mergeInto: c.subtopicKey },
      { subtopicKey: c.subtopicKey, label: '公共文化服务', moveArticleIds: [13], moveTargetKey: RESIDUAL_SUBTOPIC_KEY },
    ],
    members
  );
  assertSubtopicCoverage(final, members.map((m) => m.articleId));
  assert.ok(final.some((item) => item.label === '实验方法主线'));
  assert.ok(final.some((item) => item.label === '新兴实验分支' && item.memberIds.join(',') === '2'));
  assert.ok(!final.some((item) => item.subtopicKey === b.subtopicKey));
  const residual = final.find((item) => item.isResidual);
  assert.ok(residual && residual.memberIds.includes(13));
  const labels = final.filter((item) => !item.isResidual).map((item) => item.label);
  assert.equal(new Set(labels).size, labels.length);
});

check('越界 key / 链式合并 / 拆分不属于源成员 均抛错拒绝应用', () => {
  const { members, subtopics } = baseThree();
  const [a, b, c] = subtopics;
  assert.throws(
    () => applyTaxonomyJudge(subtopics, [{ subtopicKey: 'st-not-exist', label: '不存在' }], members),
    /不存在/
  );
  assert.throws(
    () =>
      applyTaxonomyJudge(
        subtopics,
        [
          { subtopicKey: a.subtopicKey, label: '甲方案研究', mergeInto: b.subtopicKey },
          { subtopicKey: b.subtopicKey, label: '乙方案研究', mergeInto: c.subtopicKey },
          { subtopicKey: c.subtopicKey, label: '丙方案研究' },
        ],
        members
      ),
    /链式合并/
  );
  assert.throws(
    () =>
      applyTaxonomyJudge(
        subtopics,
        [{ subtopicKey: a.subtopicKey, label: '甲方案研究', splitArticleIds: [13], splitLabel: '错误拆分' }],
        members
      ),
    /不属于子主题/
  );
});

console.log('\n④ 权威分区 → 综述分组 1:1');
check('综述分组消费权威子主题、排除残差、key 带 rv- 前缀且成员一致', () => {
  const members = [
    makeMember(1, 0),
    makeMember(2, 1),
    makeMember(3, 178),
    makeMember(4, 180),
    makeMember(5, 90),
  ];
  const subtopics = buildRuleSubtopics(members);
  // 人工追加残差以验证排除逻辑
  const withResidual: SubtopicRecord[] = [
    ...subtopics,
    {
      subtopicKey: RESIDUAL_SUBTOPIC_KEY,
      label: RESIDUAL_SUBTOPIC_LABEL,
      memberIds: [5],
      centroid: unit(90),
      isResidual: true,
      orderIndex: subtopics.length,
    },
  ];
  // 保证覆盖（上面构建的规则分区可能已包含 5，这里以实际分组为准）
  const groups = buildReviewGroupsFromSubtopics(
    withResidual,
    members.map(makeView),
    new Map()
  );
  assert.ok(groups.every((group) => !group.subtopicKey.includes('residual')));
  assert.ok(groups.every((group) => group.key === `rv-${group.subtopicKey}`));
  assert.ok(groups.every((group) => (group.label ?? '').length >= 2));
  const groupedIds = new Set(groups.flatMap((group) => group.memberIds));
  for (const id of [1, 2, 3, 4]) {
    assert.ok(groupedIds.has(id), `成员 ${id} 应进入综述分组`);
  }
});

console.log(`\n全部通过：${passed} 项`);
