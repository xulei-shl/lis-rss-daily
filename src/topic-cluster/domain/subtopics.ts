/**
 * 权威子主题分区的纯函数层（无 IO）。
 *
 * 设计原则：
 *   - 主题成员必须被分区完全覆盖：每个成员恰好归属一个子主题；
 *   - 未归类的新文献放入显式残差子主题（isResidual），而不是游离在分区之外；
 *   - 日度只做增量归入/迁出（不改分类框架），周度才重切并可由 LLM 判官裁定；
 *   - 所有函数确定性、可单测，仓储与 LLM 调用在 service 层。
 */

import {
  deriveAngleLabel,
  groupSubtopics,
  resolveSubtopicBudget,
  type ChainItem,
  type SubtopicIdentity,
  type SubtopicOptions,
} from './chaining.js';
import { shortHash } from './hash.js';
import { centroidOf, dotNormalized } from './vector.js';
import { CLUSTER_CONFIG } from '../config.js';
import { ClusterSchemaError } from '../llm/schema.js';

export const RESIDUAL_SUBTOPIC_KEY = 'st-residual';
export const RESIDUAL_SUBTOPIC_LABEL = '新兴 / 未归类';
export const SUBTOPIC_ALGO_VERSION = 'ward-subtopics-v1';

export interface SubtopicMember {
  articleId: number;
  vector: Float32Array;
  eventDate: string | null;
  precision: 'day' | 'year' | 'ingest';
  methodKeys: string[];
  objectKeys: string[];
}

export interface SubtopicRecord {
  subtopicKey: string;
  label: string;
  memberIds: number[];
  centroid: Float32Array;
  isResidual: boolean;
  orderIndex: number;
}

export interface SubtopicIdentityLike {
  subtopicKey: string;
  label: string | null;
  memberIds: number[];
  centroid?: Float32Array;
  isResidual?: boolean;
}

export interface DailySyncResult {
  subtopics: SubtopicRecord[];
  changed: boolean;
  changedKeys: string[];
  addedKeys: string[];
  removedKeys: string[];
  memberAddedIds: number[];
  memberRemovedIds: number[];
}

export interface TaxonomyJudgeGroupAction {
  subtopicKey: string;
  label?: string | null;
  mergeInto?: string | null;
  moveArticleIds?: number[];
  moveTargetKey?: string | null;
  splitArticleIds?: number[];
  splitLabel?: string | null;
}

export interface BuildRuleOptions {
  threshold?: number;
  maxSubtopics?: number;
}

function toChainItem(member: SubtopicMember): ChainItem {
  return {
    articleId: member.articleId,
    vector: member.vector,
    eventDate: member.eventDate,
    precision: member.precision,
    methodKeys: member.methodKeys,
    objectKeys: member.objectKeys,
  };
}

function sortedUniqueIds(ids: Iterable<number>): number[] {
  return [...new Set(ids)].sort((a, b) => a - b);
}

function minId(ids: readonly number[]): number {
  return ids.length > 0 ? Math.min(...ids) : Number.MAX_SAFE_INTEGER;
}

function ensureDistinctLabels(subtopics: SubtopicRecord[]): void {
  const used = new Map<string, number>();
  for (const subtopic of subtopics) {
    if (subtopic.isResidual) {
      subtopic.label = RESIDUAL_SUBTOPIC_LABEL;
      continue;
    }
    let label = subtopic.label.trim();
    if (label.length < 2) {
      label = `子主题 ${subtopic.orderIndex + 1}`;
    }
    const count = used.get(label) ?? 0;
    used.set(label, count + 1);
    if (count > 0) {
      label = `${label}（${count + 1}）`;
      used.set(label, 1);
    }
    subtopic.label = label;
  }
}

function finalize(
  raw: Array<{
    subtopicKey: string;
    label: string;
    memberIds: number[];
    centroid?: Float32Array;
    isResidual: boolean;
  }>,
  memberById: Map<number, SubtopicMember>
): SubtopicRecord[] {
  const out: SubtopicRecord[] = [];
  for (const item of raw) {
    const memberIds = sortedUniqueIds(item.memberIds);
    if (memberIds.length === 0) continue;
    const vectors = memberIds
      .map((id) => memberById.get(id)?.vector)
      .filter((vector): vector is Float32Array => Boolean(vector));
    const centroid =
      vectors.length > 0
        ? centroidOf(vectors)
        : item.centroid ?? new Float32Array(0);
    out.push({
      subtopicKey: item.subtopicKey,
      label: item.label,
      memberIds,
      centroid,
      isResidual: item.isResidual,
      orderIndex: 0,
    });
  }

  out.sort((a, b) => {
    if (a.isResidual !== b.isResidual) return a.isResidual ? 1 : -1;
    return (
      b.memberIds.length - a.memberIds.length ||
      minId(a.memberIds) - minId(b.memberIds) ||
      a.subtopicKey.localeCompare(b.subtopicKey)
    );
  });
  out.forEach((item, index) => {
    item.orderIndex = index;
  });
  ensureDistinctLabels(out);
  return out;
}

function deriveRuleLabel(members: SubtopicMember[], index: number): string {
  const label = deriveAngleLabel(
    members.map((member) => ({
      methodKeys: member.methodKeys,
      objectKeys: member.objectKeys,
    }))
  );
  return label && label.trim().length >= 2 ? label.trim() : `子主题 ${index + 1}`;
}

/** 分类判官输入中不包含残差子主题（其不可被重命名/合并） */
export function listJudgeableSubtopics(subtopics: readonly SubtopicRecord[]): SubtopicRecord[] {
  return subtopics.filter((item) => !item.isResidual);
}

/**
 * 用规则层（Ward 层次聚类）构建权威分区；保留 previous 的身份与标签。
 * 保证所有成员被覆盖（安全兜底：遗漏成员进入残差子主题）。
 */
export function buildRuleSubtopics(
  members: SubtopicMember[],
  previous: readonly SubtopicIdentityLike[] = [],
  options: BuildRuleOptions = {}
): SubtopicRecord[] {
  if (members.length === 0) return [];

  const memberById = new Map(members.map((member) => [member.articleId, member]));
  const prevNonResidual = previous.filter((item) => !item.isResidual);
  const previousIdentities: SubtopicIdentity[] = prevNonResidual.map((item) => ({
    subtopicKey: item.subtopicKey,
    label: item.label,
    angleKey: item.subtopicKey,
    angleLabel: item.label,
    articleIds: item.memberIds,
  }));

  const threshold = options.threshold ?? CLUSTER_CONFIG.subtopicThreshold;
  const groupOptions: SubtopicOptions = { previous: previousIdentities };
  if (options.maxSubtopics !== undefined) groupOptions.maxSubtopics = options.maxSubtopics;
  const groups = groupSubtopics(members.map(toChainItem), threshold, groupOptions);

  const raw = groups.map((group, index) => {
    const groupMembers = group.members
      .map((member) => memberById.get(member.articleId))
      .filter((member): member is SubtopicMember => Boolean(member));
    return {
      subtopicKey: group.subtopicKey,
      label: group.label ?? deriveRuleLabel(groupMembers, index),
      memberIds: group.members.map((member) => member.articleId),
      centroid: group.centroid,
      isResidual: false,
    };
  });

  const subtopics = finalize(raw, memberById);
  const covered = new Set(subtopics.flatMap((item) => item.memberIds));
  const missing = members.map((member) => member.articleId).filter((id) => !covered.has(id));
  if (missing.length > 0) {
    subtopics.push({
      subtopicKey: RESIDUAL_SUBTOPIC_KEY,
      label: RESIDUAL_SUBTOPIC_LABEL,
      memberIds: sortedUniqueIds(missing),
      centroid: centroidOf(
        missing
          .map((id) => memberById.get(id)?.vector)
          .filter((vector): vector is Float32Array => Boolean(vector))
      ),
      isResidual: true,
      orderIndex: subtopics.length,
    });
  }
  return finalize(
    subtopics.map((item) => ({ ...item })),
    memberById
  );
}

/**
 * 日度增量同步：只把新增成员按质心归入已有子主题（或残差），并移除已迁出成员；
 * 不重切分类框架、不做 LLM 判断。无历史分区时退化为规则初始分区。
 */
export function syncSubtopicsDaily(
  previous: readonly SubtopicIdentityLike[],
  members: SubtopicMember[],
  options: { threshold?: number } = {}
): DailySyncResult {
  const memberById = new Map(members.map((member) => [member.articleId, member]));
  const currentIds = new Set(members.map((member) => member.articleId));
  const prevAllIds = new Set(previous.flatMap((item) => item.memberIds));

  if (previous.length === 0) {
    const subtopics = buildRuleSubtopics(members, [], options);
    return {
      subtopics,
      changed: members.length > 0,
      changedKeys: subtopics.filter((item) => !item.isResidual).map((item) => item.subtopicKey),
      addedKeys: subtopics.filter((item) => !item.isResidual).map((item) => item.subtopicKey),
      removedKeys: [],
      memberAddedIds: sortedUniqueIds(currentIds),
      memberRemovedIds: [],
    };
  }

  const threshold = options.threshold ?? CLUSTER_CONFIG.subtopicThreshold;
  const prevNonResidual = previous.filter((item) => !item.isResidual);
  const prevResidual = previous.find((item) => item.isResidual) ?? null;
  const assigned = new Set<number>();
  const working = new Map<
    string,
    { key: string; label: string; memberIds: Set<number>; centroid: Float32Array }
  >();

  for (const item of prevNonResidual) {
    const retained = item.memberIds.filter((id) => currentIds.has(id));
    if (retained.length === 0) continue;
    retained.forEach((id) => assigned.add(id));
    const vectors = retained
      .map((id) => memberById.get(id)?.vector)
      .filter((vector): vector is Float32Array => Boolean(vector));
    const centroid =
      item.centroid && item.centroid.length > 0 && retained.length === item.memberIds.length
        ? item.centroid
        : vectors.length > 0
          ? centroidOf(vectors)
          : item.centroid ?? new Float32Array(0);
    working.set(item.subtopicKey, {
      key: item.subtopicKey,
      label: item.label && item.label.trim().length >= 2 ? item.label : '子主题',
      memberIds: new Set(retained),
      centroid,
    });
  }

  // 若旧非残差子主题已全部迁空，直接重建规则分区（避免所有成员被塞进残差）。
  if (working.size === 0 && members.length > 0) {
    const rebuilt = buildRuleSubtopics(members, prevNonResidual, options);
    return {
      subtopics: rebuilt,
      changed: true,
      changedKeys: rebuilt.filter((item) => !item.isResidual).map((item) => item.subtopicKey),
      addedKeys: rebuilt.filter((item) => !item.isResidual).map((item) => item.subtopicKey),
      removedKeys: prevNonResidual.map((item) => item.subtopicKey),
      memberAddedIds: sortedUniqueIds([...currentIds].filter((id) => !prevAllIds.has(id))),
      memberRemovedIds: sortedUniqueIds([...prevAllIds].filter((id) => !currentIds.has(id))),
    };
  }

  // 旧残差成员中仍在本主题的继续保留；新成员按最近非残差质心归入。
  const residualIds = new Set<number>();
  for (const id of prevResidual?.memberIds ?? []) {
    if (!currentIds.has(id)) continue;
    if (!assigned.has(id)) {
      assigned.add(id);
      residualIds.add(id);
    }
  }

  const candidates = [...working.values()];
  for (const member of members) {
    if (assigned.has(member.articleId)) continue;
    let bestKey: string | null = null;
    let bestSim = -Infinity;
    for (const candidate of candidates) {
      if (candidate.memberIds.size === 0) continue;
      const sim = dotNormalized(member.vector, candidate.centroid);
      if (sim > bestSim) {
        bestSim = sim;
        bestKey = candidate.key;
      }
    }
    if (bestKey && bestSim >= threshold) {
      working.get(bestKey)!.memberIds.add(member.articleId);
    } else {
      residualIds.add(member.articleId);
    }
    assigned.add(member.articleId);
  }

  const residualKey = prevResidual?.subtopicKey ?? RESIDUAL_SUBTOPIC_KEY;
  const raw = [...working.values()].map((item) => ({
    subtopicKey: item.key,
    label: item.label,
    memberIds: [...item.memberIds],
    isResidual: false,
  }));
  if (residualIds.size > 0) {
    raw.push({
      subtopicKey: residualKey,
      label: RESIDUAL_SUBTOPIC_LABEL,
      memberIds: [...residualIds],
      isResidual: true,
    });
  } else if (prevResidual) {
    // 保留残差 key 供后续新增继续归入，但成员为空时不展开具体行。
  }

  const subtopics = finalize(raw, memberById);

  // 覆盖兜底：理论上不会发生；若发生则并入残差。
  const covered = new Set(subtopics.flatMap((item) => item.memberIds));
  const missing = members.map((member) => member.articleId).filter((id) => !covered.has(id));
  if (missing.length > 0) {
    const existingResidual = subtopics.find((item) => item.isResidual);
    if (existingResidual) {
      existingResidual.memberIds = sortedUniqueIds([...existingResidual.memberIds, ...missing]);
      existingResidual.centroid = centroidOf(
        existingResidual.memberIds
          .map((id) => memberById.get(id)?.vector)
          .filter((vector): vector is Float32Array => Boolean(vector))
      );
    } else {
      subtopics.push({
        subtopicKey: residualKey,
        label: RESIDUAL_SUBTOPIC_LABEL,
        memberIds: sortedUniqueIds(missing),
        centroid: centroidOf(
          missing
            .map((id) => memberById.get(id)?.vector)
            .filter((vector): vector is Float32Array => Boolean(vector))
        ),
        isResidual: true,
        orderIndex: subtopics.length,
      });
    }
  }

  const normalized = finalize(
    subtopics.map((item) => ({
      subtopicKey: item.subtopicKey,
      label: item.label,
      memberIds: item.memberIds,
      centroid: item.centroid,
      isResidual: item.isResidual,
    })),
    memberById
  );

  const prevByKey = new Map(previous.map((item) => [item.subtopicKey, item]));
  const nextByKey = new Map(normalized.map((item) => [item.subtopicKey, item]));
  const prevNonResidualKeys = new Set(prevNonResidual.map((item) => item.subtopicKey));
  const nextNonResidualKeys = new Set(
    normalized.filter((item) => !item.isResidual).map((item) => item.subtopicKey)
  );

  const changedKeys: string[] = [];
  const addedKeys: string[] = [];
  for (const item of normalized) {
    if (item.isResidual) continue;
    const prev = prevByKey.get(item.subtopicKey);
    if (!prev) {
      addedKeys.push(item.subtopicKey);
      changedKeys.push(item.subtopicKey);
      continue;
    }
    const prevIds = sortedUniqueIds(prev.memberIds).join(',');
    const nextIds = item.memberIds.join(',');
    if (prevIds !== nextIds || (prev.label ?? '') !== item.label) {
      changedKeys.push(item.subtopicKey);
    }
  }
  const removedKeys = [...prevNonResidualKeys].filter((key) => !nextNonResidualKeys.has(key));

  const prevResidualIds = sortedUniqueIds(prevResidual?.memberIds ?? []).join(',');
  const nextResidual = normalized.find((item) => item.isResidual);
  const nextResidualIds = sortedUniqueIds(nextResidual?.memberIds ?? []).join(',');
  const residualChanged = prevResidualIds !== nextResidualIds;

  // 新/旧成员差量（用于审计与 needs_recluster 判定）
  const memberAddedIds = sortedUniqueIds([...currentIds].filter((id) => !prevAllIds.has(id)));
  const memberRemovedIds = sortedUniqueIds([...prevAllIds].filter((id) => !currentIds.has(id)));
  const changed =
    changedKeys.length > 0 ||
    removedKeys.length > 0 ||
    memberAddedIds.length > 0 ||
    memberRemovedIds.length > 0 ||
    residualChanged;

  return {
    subtopics: normalized,
    changed,
    changedKeys,
    addedKeys,
    removedKeys,
    memberAddedIds,
    memberRemovedIds,
  };
}

/**
 * 应用 LLM 分类判官的裁定。
 *
 * 支持：重命名、拆分（split_*）、移动成员（move_*，目标可为已有子主题或残差）、
 * 合并（merge_into，禁止链式合并）。任何越界/循环/覆盖破坏都会抛
 * ClusterSchemaError，由 service 回退到规则分区，绝不半应用。
 */
export function applyTaxonomyJudge(
  base: readonly SubtopicRecord[],
  actions: readonly TaxonomyJudgeGroupAction[],
  members: SubtopicMember[],
  options: { maxSubtopics?: number } = {}
): SubtopicRecord[] {
  const memberById = new Map(members.map((member) => [member.articleId, member]));
  const baseNonResidual = base.filter((item) => !item.isResidual);
  const baseResidual = base.find((item) => item.isResidual) ?? null;
  const baseKeys = new Set(baseNonResidual.map((item) => item.subtopicKey));
  const residualKey = baseResidual?.subtopicKey ?? RESIDUAL_SUBTOPIC_KEY;

  const actionByKey = new Map<string, TaxonomyJudgeGroupAction>();
  for (const action of actions) {
    const key = action.subtopicKey;
    if (!key || !baseKeys.has(key)) {
      throw new ClusterSchemaError(`分类判官引用了不存在的子主题 key：${key || '(空)'}`);
    }
    if (actionByKey.has(key)) {
      throw new ClusterSchemaError(`分类判官重复输出子主题：${key}`);
    }
    actionByKey.set(key, action);
  }

  const groups = new Map<
    string,
    { key: string; label: string; memberIds: Set<number>; isResidual: boolean }
  >();
  for (const item of baseNonResidual) {
    const action = actionByKey.get(item.subtopicKey);
    let label = item.label;
    if (action && action.label !== undefined && action.label !== null) {
      const trimmed = String(action.label).trim();
      if (trimmed.length < 2 || trimmed.length > 24) {
        throw new ClusterSchemaError(`分类判官标签长度非法：${item.subtopicKey} -> ${action.label}`);
      }
      label = trimmed;
    }
    groups.set(item.subtopicKey, {
      key: item.subtopicKey,
      label,
      memberIds: new Set(item.memberIds),
      isResidual: false,
    });
  }
  const residualIds = new Set(baseResidual?.memberIds ?? []);

  const ensureTarget = (targetKey: string): Set<number> => {
    if (targetKey === residualKey || targetKey === RESIDUAL_SUBTOPIC_KEY) {
      return residualIds;
    }
    const target = groups.get(targetKey);
    if (!target) {
      throw new ClusterSchemaError(`分类判官引用了不存在的移动目标：${targetKey}`);
    }
    return target.memberIds;
  };

  // 1. 拆分：必须先于移动执行，拆分出的新子主题可继续作为移动目标。
  for (const action of actions) {
    const splitIds = sortedUniqueIds(action.splitArticleIds ?? []);
    if (splitIds.length === 0) continue;
    const source = groups.get(action.subtopicKey);
    if (!source) continue;
    if (!action.splitLabel || action.splitLabel.trim().length < 2) {
      throw new ClusterSchemaError(`拆分 ${action.subtopicKey} 缺少有效 split_label`);
    }
    for (const id of splitIds) {
      if (!source.memberIds.has(id)) {
        throw new ClusterSchemaError(
          `拆分 id ${id} 不属于子主题 ${action.subtopicKey}，拒绝应用`
        );
      }
    }
    for (const id of splitIds) source.memberIds.delete(id);
    const splitKey = uniqueKey(`st-${shortHash(splitIds.join(','), 10)}`, groups);
    groups.set(splitKey, {
      key: splitKey,
      label: action.splitLabel.trim(),
      memberIds: new Set(splitIds),
      isResidual: false,
    });
  }

  // 2. 移动成员（拆出的新子主题不在 actions 中，不可作为源；可作为目标）
  for (const action of actions) {
    const moveIds = sortedUniqueIds(action.moveArticleIds ?? []);
    if (moveIds.length === 0) continue;
    const source = groups.get(action.subtopicKey);
    if (!source) continue;
    const targetKey = action.moveTargetKey?.trim() || '';
    if (!targetKey) {
      throw new ClusterSchemaError(`移动 ${action.subtopicKey} 缺少 move_target_key`);
    }
    if (targetKey === source.key) {
      throw new ClusterSchemaError(`移动目标不能是自身：${targetKey}`);
    }
    const targetSet = ensureTarget(targetKey);
    for (const id of moveIds) {
      if (!source.memberIds.has(id)) {
        throw new ClusterSchemaError(
          `移动 id ${id} 不属于子主题 ${action.subtopicKey}，拒绝应用`
        );
      }
    }
    for (const id of moveIds) {
      source.memberIds.delete(id);
      targetSet.add(id);
    }
  }

  // 3. 合并：禁止链式（目标自身不能再 merge_into）
  const mergeTargets = new Map<string, string>();
  for (const action of actions) {
    const target = action.mergeInto?.trim();
    if (!target) continue;
    if (target === action.subtopicKey) {
      throw new ClusterSchemaError(`合并目标不能是自身：${target}`);
    }
    if (!baseKeys.has(target)) {
      throw new ClusterSchemaError(`分类判官引用了不存在的合并目标：${target}`);
    }
    const targetAction = actionByKey.get(target);
    if (targetAction?.mergeInto && targetAction.mergeInto.trim()) {
      throw new ClusterSchemaError(`禁止链式合并：${action.subtopicKey} -> ${target} -> ${targetAction.mergeInto}`);
    }
    mergeTargets.set(action.subtopicKey, target);
  }
  for (const [sourceKey, targetKey] of mergeTargets) {
    const source = groups.get(sourceKey);
    const target = groups.get(targetKey);
    if (!source || !target) continue;
    for (const id of source.memberIds) target.memberIds.add(id);
    groups.delete(sourceKey);
  }

  const raw: Array<{
    subtopicKey: string;
    label: string;
    memberIds: number[];
    isResidual: boolean;
  }> = [];
  for (const group of groups.values()) {
    if (group.memberIds.size === 0) continue;
    raw.push({
      subtopicKey: group.key,
      label: group.label,
      memberIds: [...group.memberIds],
      isResidual: false,
    });
  }
  if (residualIds.size > 0) {
    raw.push({
      subtopicKey: residualKey,
      label: RESIDUAL_SUBTOPIC_LABEL,
      memberIds: [...residualIds],
      isResidual: true,
    });
  }

  const maxSubtopics = options.maxSubtopics ?? resolveSubtopicBudget(members.length).maxCount;
  const nonResidualCount = raw.filter((item) => !item.isResidual).length;
  if (nonResidualCount > maxSubtopics) {
    throw new ClusterSchemaError(
      `分类判官拆分后子主题数 ${nonResidualCount} 超过上限 ${maxSubtopics}，拒绝应用`
    );
  }

  // 覆盖校验：所有成员必须恰好出现一次；重复直接拒绝，遗漏补入残差。
  const counts = new Map<number, number>();
  for (const item of raw) {
    for (const id of item.memberIds) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  for (const [id, count] of counts) {
    if (count > 1) {
      throw new ClusterSchemaError(`分类判官应用后成员 ${id} 重复归属 ${count} 次`);
    }
  }
  const missing = members
    .map((member) => member.articleId)
    .filter((id) => !counts.has(id));
  if (missing.length > 0) {
    raw.push({
      subtopicKey: residualKey,
      label: RESIDUAL_SUBTOPIC_LABEL,
      memberIds: missing,
      isResidual: true,
    });
  }

  return finalize(raw, memberById);
}

function uniqueKey(base: string, groups: Map<string, unknown>): string {
  if (!groups.has(base)) return base;
  let suffix = 2;
  while (groups.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

/** 断言分区完全覆盖主题成员且无重复归属 */
export function assertSubtopicCoverage(
  subtopics: readonly SubtopicIdentityLike[],
  memberIds: readonly number[]
): void {
  const seen = new Map<number, string>();
  for (const item of subtopics) {
    for (const id of item.memberIds) {
      if (seen.has(id)) {
        throw new Error(`子主题分区成员重复：${id} 同时属于 ${seen.get(id)} 与 ${item.subtopicKey}`);
      }
      seen.set(id, item.subtopicKey);
    }
  }
  const expected = new Set(memberIds);
  const missing = memberIds.filter((id) => !seen.has(id));
  const extra = [...seen.keys()].filter((id) => !expected.has(id));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(
      `子主题分区覆盖不一致：缺失 ${missing.length} 篇，越界 ${extra.length} 篇` +
        (missing.length > 0 ? `（示例 ${missing.slice(0, 5).join(',')}）` : '')
    );
  }
}

/** 判断两组子主题的成员集合是否完全一致（用于周度重切是否产生实质变化的判定） */
export function subtopicSignature(subtopics: readonly SubtopicRecord[]): string {
  return subtopics
    .map((item) => `${item.subtopicKey}:${item.isResidual ? 'r' : 'n'}:${item.label}:${item.memberIds.join(',')}`)
    .sort()
    .join('|');
}
