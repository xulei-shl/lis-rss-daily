/**
 * 步骤 5.5（周分析前）：权威子主题周度重切 + LLM 分类判官。
 *
 * 只处理 needs_recluster=1 或尚无分区的主题；重切后立刻按新分区重建脉络与周期指标，
 * 并把主题标脏，使后续周分析/综述/洞察消费同一份新分类。
 */

import { logger } from '../../logger.js';
import { CLUSTER_LIMITS } from '../config.js';
import { repartitionTopicWeekly } from '../service/partition-builder.js';
import { rebuildTopicMetrics } from '../service/metrics-builder.js';
import { rebuildTopicThreads } from '../service/thread-builder.js';
import { listActivePartitionRowsBySet } from '../repo/subtopics.js';
import { listTopicsByVersion, markTopicDirty } from '../repo/topics.js';

const log = logger.child({ module: 'topic-cluster/repartition' });

export interface RepartitionStepResult {
  attempted: number;
  ok: number;
  fallback: number;
  unchanged: number;
  failed: number;
  failures: Array<{ topicId: number; error: string }>;
  /** 本轮完成重切并重建脉络/指标的主题（用于版本文件） */
  processedTopicIds: number[];
  /** 其中分类发生实质变化（发布新 partition version）的主题 */
  changedTopicIds: number[];
}

export interface RunRepartitionOptions {
  limit?: number;
  force?: boolean;
  skipJudge?: boolean;
}

export async function runWeeklyRepartition(
  setVersion: number,
  options: RunRepartitionOptions = {}
): Promise<RepartitionStepResult> {
  const limit = Math.max(
    options.limit ?? CLUSTER_LIMITS.repartitionWeeklyLimit,
    1
  );
  const [topics, partitions] = await Promise.all([
    listTopicsByVersion(setVersion),
    listActivePartitionRowsBySet(setVersion),
  ]);
  const partitionByTopic = new Map(partitions.map((row) => [row.topic_id, row]));
  const candidates = topics.filter((topic) => {
    if (options.force) return true;
    const partition = partitionByTopic.get(topic.id);
    return !partition || partition.needs_recluster === 1;
  });

  const selected = candidates.slice(0, limit);
  const result: RepartitionStepResult = {
    attempted: selected.length,
    ok: 0,
    fallback: 0,
    unchanged: 0,
    failed: 0,
    failures: [],
    processedTopicIds: [],
    changedTopicIds: [],
  };
  if (selected.length === 0) {
    return result;
  }

  for (const topic of selected) {
    try {
      const outcome = await repartitionTopicWeekly(topic.id, {
        force: options.force,
        skipJudge: options.skipJudge,
      });
      if (!outcome.changed) {
        result.unchanged += 1;
        if (outcome.judgeStatus === 'fallback') result.fallback += 1;
        continue;
      }

      const threads = await rebuildTopicThreads(topic.id, { subtopics: outcome.subtopics });
      await rebuildTopicMetrics(topic.id);
      await markTopicDirty(topic.id);
      result.ok += 1;
      if (outcome.judgeStatus === 'fallback') result.fallback += 1;
      result.processedTopicIds.push(topic.id);
      result.changedTopicIds.push(topic.id);
      log.info(
        {
          topicId: topic.id,
          partitionId: outcome.partitionId,
          version: outcome.version,
          judgeStatus: outcome.judgeStatus,
          threads: threads.threadCount,
        },
        '周度子主题重切后已重建脉络与指标'
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.failed += 1;
      result.failures.push({ topicId: topic.id, error: message });
      log.warn({ topicId: topic.id, error: message }, '周度子主题重切失败，保留上一版分类等待下一轮');
    }
  }

  log.info(
    {
      setVersion,
      candidates: candidates.length,
      attempted: result.attempted,
      ok: result.ok,
      fallback: result.fallback,
      unchanged: result.unchanged,
      failed: result.failed,
    },
    '周度子主题重切完成'
  );
  return result;
}
