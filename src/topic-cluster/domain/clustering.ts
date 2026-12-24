/**
 * 聚类算法（纯函数，无 IO）。
 *
 * 用途：冷启动全量聚类、游离池孵化。
 *
 * ## 为什么默认用平均连接（UPGMA）而不是单链
 *
 * 单链只要存在**一条**桥接对，就会把两个不相干的簇连成一个：
 * 实测（30 篇、θ=0.65）单链产出 25 篇的簇，而簇内最小两两相似度只有 **0.47** ——
 * 阈值说 0.65，实际放进来 0.47 的文章，这种「主题」的语义不可信，
 * 而且它直接污染下游的角度分群、脉络与多维分析。
 *
 * 平均连接用**两簇成员之间的平均相似度**判合并，实测 θ=0.70 时簇内最小两两 0.69 ≈ θ，
 * 即阈值「说到做到」。两者都无需新依赖（对照：HDBSCAN 需 Python 侧依赖，见设计文档 §7.0）。
 *
 * ## 边界（不要误读）
 *
 * - 平均连接修的是**假合并**，不修**空仓**：阈值高于整个数据集相似度上界时，照样一簇都孵不出。
 *   两个问题独立，前者靠算法，后者靠阈值校准（`pnpm run cluster:validate`）。
 * - 相似度矩阵 O(n²) 内存（817 篇 ≈ 2.7MB），凝聚过程 O(n³) 量级（817 篇数秒内）。
 *   当前规模（数百篇）足够；若未来上到万篇量级需要重新评估。
 */

import { centroidOf, dotNormalized } from './vector.js';

export interface ClusterItem {
  id: number;
  /** 必须已归一化（调用方负责），否则相似度计算会失准 */
  vector: Float32Array;
}

export interface ClusterComponent {
  ids: number[];
  centroid: Float32Array;
}

export interface ClusterResult {
  /** 成簇的分量（按成员数降序），每个分量含归一化质心 */
  components: ClusterComponent[];
  /** 未成簇的文章 id（留在游离池） */
  noiseIds: number[];
}

/**
 * 簇间相似度的连接方式。
 *
 * `average` 是生产默认值。`single` 保留用于两点：校准脚本做 A/B 对比（
 * `cluster:validate` 会同时打印两种连接的结果），以及必要时回退到旧行为。
 */
export type Linkage = 'average' | 'single';

export interface CohesionOptions {
  /** 低于此规模的分量视为噪声 */
  minSize: number;
  /** 默认 'average' */
  linkage?: Linkage;
  /**
   * 目标簇数（仅平均连接生效）：达到该数量即停止合并。
   * 它是护栏而不是唯一判据——若下一次合并已低于 cutSimilarityFloor，仍应停止。
   */
  targetCount?: number;
  /** 合并的平均相似度下限；默认等于 threshold */
  cutSimilarityFloor?: number;
  /** 相似度矩阵构建进度回调（凝聚阶段不再回调） */
  onProgress?: (done: number, total: number) => void;
}

/**
 * 按相似度阈值成簇。
 *
 * 判据是**簇间连接度**：平均连接取两簇成员间的平均相似度，
 * 单链取两簇间最近的一对（后者会产生桥接链）。
 *
 * @param items 待聚类项（向量需已归一化）
 * @param threshold 簇间相似度阈值
 */
export function cohesionClusters(
  items: ClusterItem[],
  threshold: number,
  options: CohesionOptions
): ClusterResult {
  const n = items.length;
  if (n === 0) return { components: [], noiseIds: [] };

  const sim = buildSimilarityMatrix(items, options.onProgress);
  const groups =
    (options.linkage ?? 'average') === 'single'
      ? mergeBySingleLink(sim, n, threshold)
      : mergeByAverageLink(sim, n, threshold, options.targetCount, options.cutSimilarityFloor);

  return toResult(groups, items, options.minSize);
}

/* ── 内部实现 ── */

/** 对称相似度矩阵（仅计算上三角后镜像），行主序展开为 Float32Array */
function buildSimilarityMatrix(items: ClusterItem[], onProgress?: CohesionOptions['onProgress']): Float32Array {
  const n = items.length;
  const sim = new Float32Array(n * n);
  const progressEvery = Math.max(1, Math.floor(n / 10));

  for (let i = 0; i < n; i += 1) {
    sim[i * n + i] = 1;
    const vi = items[i].vector;
    for (let j = i + 1; j < n; j += 1) {
      const value = dotNormalized(vi, items[j].vector);
      sim[i * n + j] = value;
      sim[j * n + i] = value;
    }
    if (onProgress && i % progressEvery === 0) onProgress(i, n);
  }

  return sim;
}

/**
 * 平均连接凝聚：每轮合并「平均相似度最高」且 ≥ 阈值的一对簇。
 *
 * 用 Lance–Williams 更新式增量计算簇间平均相似度，避免每轮重扫全部成员对：
 *   s(A∪B, C) = (|A|·s(A,C) + |B|·s(B,C)) / (|A|+|B|)
 *
 * 合并写回槽位 A、停用槽位 B，因此不需要重建矩阵。
 */
function mergeByAverageLink(
  sim: Float32Array,
  n: number,
  threshold: number,
  targetCount?: number,
  cutSimilarityFloor?: number
): number[][] {
  const active = new Uint8Array(n).fill(1);
  const size = new Int32Array(n).fill(1);
  const members: number[][] = Array.from({ length: n }, (_, index) => [index]);
  let activeCount = n;
  const floor = cutSimilarityFloor ?? threshold;

  while (activeCount > 1) {
    let bestA = -1;
    let bestB = -1;
    let best = Number.NEGATIVE_INFINITY;

    for (let a = 0; a < n; a += 1) {
      if (!active[a]) continue;
      const rowOffset = a * n;
      for (let b = a + 1; b < n; b += 1) {
        if (!active[b]) continue;
        const value = sim[rowOffset + b];
        if (value > best) {
          best = value;
          bestA = a;
          bestB = b;
        }
      }
    }

    // 没有任何一对达到阈值（或低于停止下限）→ 收敛
    if (bestA === -1 || best < floor) break;

    // 达到目标簇数且下一次合并相似度已经低于门槛时停止；高于门槛的同质成员始终允许合并成簇
    if (targetCount !== undefined && activeCount <= targetCount && best < threshold) break;

    const sizeA = size[bestA];
    const sizeB = size[bestB];
    const merged = sizeA + sizeB;

    for (let k = 0; k < n; k += 1) {
      if (!active[k] || k === bestA || k === bestB) continue;
      const average = (sizeA * sim[bestA * n + k] + sizeB * sim[bestB * n + k]) / merged;
      sim[bestA * n + k] = average;
      sim[k * n + bestA] = average;
    }

    members[bestA].push(...members[bestB]);
    members[bestB] = [];
    size[bestA] = merged;
    active[bestB] = 0;
    activeCount -= 1;
  }

  return members.filter((_, index) => active[index] === 1);
}

/** 单链（并查集）：相似度 ≥ 阈值即归入同一连通分量。保留用于 A/B 对比与回退 */
function mergeBySingleLink(sim: Float32Array, n: number, threshold: number): number[][] {
  const parent = new Int32Array(n);
  for (let i = 0; i < n; i += 1) parent[i] = i;

  const find = (start: number): number => {
    let root = start;
    while (parent[root] !== root) root = parent[root];
    let current = start;
    while (parent[current] !== root) {
      const next = parent[current];
      parent[current] = root;
      current = next;
    }
    return root;
  };

  for (let i = 0; i < n; i += 1) {
    const rowOffset = i * n;
    for (let j = i + 1; j < n; j += 1) {
      if (sim[rowOffset + j] < threshold) continue;
      const rootI = find(i);
      const rootJ = find(j);
      if (rootI !== rootJ) parent[rootJ] = rootI;
    }
  }

  const buckets = new Map<number, number[]>();
  for (let i = 0; i < n; i += 1) {
    const root = find(i);
    const bucket = buckets.get(root);
    if (bucket) bucket.push(i);
    else buckets.set(root, [i]);
  }
  return [...buckets.values()];
}

function toResult(groups: number[][], items: ClusterItem[], minSize: number): ClusterResult {
  const components: ClusterComponent[] = [];
  const noiseIds: number[] = [];

  for (const group of groups) {
    // 成员 id 排序，保证同一成员集合产出同一结果（路径/哈希不随内部合并顺序变化）
    const ids = group.map((index) => items[index].id).sort((a, b) => a - b);
    if (group.length < minSize) {
      noiseIds.push(...ids);
      continue;
    }
    components.push({
      ids,
      centroid: centroidOf(group.map((index) => items[index].vector)),
    });
  }

  // 按成员数降序，成员数相同按最小 id，保证输出稳定可复现
  components.sort((a, b) => b.ids.length - a.ids.length || a.ids[0] - b.ids[0]);
  noiseIds.sort((a, b) => a - b);

  return { components, noiseIds };
}

/* ── Ward 层次聚类（主题内二级子课题切分专用） ── */

export interface WardOptions {
  /** 无自然语义边界时的基线簇数（高基线连续分布兜底） */
  targetCount: number;
  /**
   * 自然语义边界可上调到的上限；默认等于 targetCount（保持旧行为）。
   * 自适应模式下由成员规模预算传入，允许真实语义分界切出比基线更多的子主题。
   */
  maxCount?: number;
  /** 合并两簇时质心余弦低于此值，视为自然语义分界，提前停止 */
  separationThreshold?: number;
  /** 最小簇成员数；低于此值的簇会就近并入其他簇 */
  minSize?: number;
}

interface WardMergeStep {
  countBefore: number;
  cosine: number;
  nodeA: number;
  nodeB: number;
  nodeId: number;
}

/**
 * Ward 凝聚层次聚类（方差最小化 / SSE 增量最小）。
 *
 * 为什么主题内二次聚类不能用固定阈值平均连接 + 质心相似度贪心合并：
 * 主题内向量天然高基线（BGE-M3 同主题相似度常集中在 0.55~0.75），
 * 固定阈值 0.70/0.68 切不出稳定簇，而"合并质心最相近两簇"会被中心大簇
 * 反复选中，形成黑洞吞并（1 个大簇 + 大量 2 篇残差簇）。
 *
 * 这里改为：
 *   1. 用 Ward 准则（簇间平方距离 × 规模惩罚）从单点凝聚成完整树；
 *   2. 若某次合并的簇质心余弦低于 separationThreshold，视为主体之间的自然边界，
 *      记录自然簇数；自然簇数 ≥2 时优先使用（不超过 maxCount，默认=targetCount），
 *      否则退回到 targetCount（避免高基线连续分布退化成单一簇）；
 *   3. 沿树切出目标簇数；过小簇（< minSize）就近吸收，不丢成员。
 *
 * 向量必须已归一化。复杂度 O(n²·dim + n³) 扫描，当前主题规模（百篇级）足够。
 */
export function wardClusters(items: ClusterItem[], options: WardOptions): ClusterComponent[] {
  const n = items.length;
  if (n === 0) return [];
  if (n === 1) {
    return [{ ids: [items[0].id], centroid: centroidOf([items[0].vector]) }];
  }

  const targetCount = Math.min(Math.max(Math.round(options.targetCount), 1), n);
  const separationThreshold = options.separationThreshold ?? 0.7;
  const minSize = Math.max(1, options.minSize ?? 1);

  // 1. 初始平方欧氏距离矩阵：d² = 2 - 2·cos（向量已 L2 归一化）
  const d2 = new Float64Array(n * n);
  for (let i = 0; i < n; i += 1) {
    const vi = items[i].vector;
    for (let j = i + 1; j < n; j += 1) {
      const value = Math.max(0, 2 - 2 * dotNormalized(vi, items[j].vector));
      d2[i * n + j] = value;
      d2[j * n + i] = value;
    }
  }

  const centroids: Float32Array[] = items.map((item) => Float32Array.from(item.vector));
  const sizes = new Int32Array(n).fill(1);
  const active = new Uint8Array(n).fill(1);
  const slotNode = Int32Array.from({ length: n }, (_, index) => index);
  const children: Array<readonly [number, number] | null> = Array.from(
    { length: n },
    () => null
  );
  const steps: WardMergeStep[] = [];
  let activeCount = n;

  for (let stepIndex = 0; stepIndex < n - 1; stepIndex += 1) {
    let bestA = -1;
    let bestB = -1;
    let bestCost = Number.POSITIVE_INFINITY;

    for (let a = 0; a < n; a += 1) {
      if (!active[a]) continue;
      const rowOffset = a * n;
      const sizeA = sizes[a];
      for (let b = a + 1; b < n; b += 1) {
        if (!active[b]) continue;
        const sizeB = sizes[b];
        // Ward 合并代价 = (|A|·|B| / (|A|+|B|)) · d²(A,B)
        const cost = ((sizeA * sizeB) / (sizeA + sizeB)) * d2[rowOffset + b];
        if (cost < bestCost) {
          bestCost = cost;
          bestA = a;
          bestB = b;
        }
      }
    }
    if (bestA < 0 || bestB < 0) break;

    const sizeA = sizes[bestA];
    const sizeB = sizes[bestB];
    const mergedSize = sizeA + sizeB;
    const cosine = dotNormalized(centroids[bestA], centroids[bestB]);
    const nodeA = slotNode[bestA];
    const nodeB = slotNode[bestB];
    const nodeId = n + stepIndex;
    children.push([nodeA, nodeB]);
    steps.push({ countBefore: activeCount, cosine, nodeA, nodeB, nodeId });

    // Lance–Williams 更新 Ward 平方距离：
    // d²(A∪B, C) = ((|A|+|C|)d²(A,C) + (|B|+|C|)d²(B,C) − |C|d²(A,B)) / (|A|+|B|+|C|)
    const dAB = d2[bestA * n + bestB];
    for (let k = 0; k < n; k += 1) {
      if (!active[k] || k === bestA || k === bestB) continue;
      const sizeK = sizes[k];
      const value =
        ((sizeA + sizeK) * d2[bestA * n + k] +
          (sizeB + sizeK) * d2[bestB * n + k] -
          sizeK * dAB) /
        (mergedSize + sizeK);
      const clamped = value > 0 ? value : 0;
      d2[bestA * n + k] = clamped;
      d2[k * n + bestA] = clamped;
    }

    // 质心 = 两簇质心的规模加权平均后重新归一化
    const mergedCentroid = new Float32Array(centroids[bestA].length);
    for (let d = 0; d < mergedCentroid.length; d += 1) {
      mergedCentroid[d] =
        (centroids[bestA][d] * sizeA + centroids[bestB][d] * sizeB) / mergedSize;
    }
    let norm = 0;
    for (let d = 0; d < mergedCentroid.length; d += 1) {
      norm += mergedCentroid[d] * mergedCentroid[d];
    }
    norm = Math.sqrt(norm);
    if (norm > 0) {
      for (let d = 0; d < mergedCentroid.length; d += 1) mergedCentroid[d] /= norm;
    }

    centroids[bestA] = mergedCentroid;
    sizes[bestA] = mergedSize;
    sizes[bestB] = 0;
    active[bestB] = 0;
    slotNode[bestA] = nodeId;
    activeCount -= 1;
  }

  // 2. 确定切分簇数：自然边界优先；连续高基线数据回退到 targetCount
  let naturalCount = 1;
  for (const step of steps) {
    if (step.cosine < separationThreshold) {
      naturalCount = step.countBefore;
      break;
    }
  }
  const maxAllowed = Math.min(
    Math.max(Math.round(options.maxCount ?? options.targetCount), 1),
    n
  );
  const boundedTarget = Math.min(Math.max(Math.round(targetCount), 1), maxAllowed);
  const desiredCount =
    naturalCount >= 2 ? Math.min(naturalCount, maxAllowed) : boundedTarget;
  const mergeCount = Math.max(0, n - Math.min(desiredCount, n));

  // 3. 沿前 mergeCount 次合并切树
  const activeNodes = new Set<number>();
  for (let i = 0; i < n; i += 1) activeNodes.add(i);
  for (let s = 0; s < mergeCount; s += 1) {
    const step = steps[s];
    activeNodes.delete(step.nodeA);
    activeNodes.delete(step.nodeB);
    activeNodes.add(step.nodeId);
  }

  const collectLeaves = (nodeId: number, out: number[]): void => {
    const child = children[nodeId];
    if (!child) {
      out.push(nodeId);
      return;
    }
    collectLeaves(child[0], out);
    collectLeaves(child[1], out);
  };

  const clusters = [...activeNodes].map((nodeId) => {
    const indices: number[] = [];
    collectLeaves(nodeId, indices);
    indices.sort((a, b) => a - b);
    return {
      indices,
      centroid: centroidOf(indices.map((index) => items[index].vector)),
    };
  });

  // 4. 过小簇就近吸收，避免残差单点/极小簇
  if (minSize > 1) {
    while (clusters.length > 1) {
      const smallIndex = clusters.findIndex((cluster) => cluster.indices.length < minSize);
      if (smallIndex === -1) break;
      const small = clusters[smallIndex];
      let bestIndex = -1;
      let bestSimilarity = Number.NEGATIVE_INFINITY;
      for (let i = 0; i < clusters.length; i += 1) {
        if (i === smallIndex) continue;
        const similarity = dotNormalized(small.centroid, clusters[i].centroid);
        if (similarity > bestSimilarity) {
          bestSimilarity = similarity;
          bestIndex = i;
        }
      }
      if (bestIndex === -1) break;
      const mergedIndices = [...clusters[bestIndex].indices, ...small.indices].sort(
        (a, b) => a - b
      );
      clusters[bestIndex] = {
        indices: mergedIndices,
        centroid: centroidOf(mergedIndices.map((index) => items[index].vector)),
      };
      clusters.splice(smallIndex, 1);
    }
  }

  const components: ClusterComponent[] = clusters.map((cluster) => ({
    ids: cluster.indices.map((index) => items[index].id).sort((a, b) => a - b),
    centroid: cluster.centroid,
  }));
  components.sort((a, b) => b.ids.length - a.ids.length || a.ids[0] - b.ids[0]);
  return components;
}
