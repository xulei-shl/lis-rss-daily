/**
 * Daily Summary Push Scheduler
 *
 * Scheduled daily summary generation and push (WeChat + Telegram).
 * Features:
 * - Configurable schedule (default: 7:00 AM daily)
 * - Supports multiple summary types (journal, blog_news)
 * - Graceful shutdown
 */

import { logger } from './logger.js';
import { config } from './config.js';
import { BaseScheduler } from './utils/base-scheduler.js';
import { generateDailySummary, generateJournalAllSummary } from './api/daily-summary-generator.js';
import { saveDailySummary } from './api/daily-summary-repository.js';
import type { DailySummaryResult } from './api/daily-summary-repository.js';
import { getTelegramNotifier } from './telegram/index.js';
import { getWeChatNotifier } from './wechat/index.js';
import { generateSummaryAudio } from './tts/service.js';
import { buildDailySummaryShareUrl } from './share/daily-summary-share.js';

const log = logger.child({ module: 'daily-summary-scheduler' });

/**
 * Scheduler configuration
 */
export interface DailySummarySchedulerConfig {
  enabled: boolean;
  schedule: string;
  types: string[];
  userId: number;
}

/**
 * Scheduler status
 */
export interface DailySummarySchedulerStatus {
  isRunning: boolean;
  lastRunTime?: Date;
  nextRunTime?: Date;
  lastRunResult?: {
    success: boolean;
    types: string[];
    error?: string;
  };
}

// ============================================================================
// Push helpers — explicit notification dispatch
// ============================================================================

// 每日推送各条消息之间的间隔，避免触发企业微信 20 条/分钟的限制
const PUSH_INTERVAL_MS = 3000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pushDailySummaryToAll(result: DailySummaryResult, userId: number): Promise<void> {
  const { date, type, totalArticles, summary, articlesByType } = result;
  const counts = {
    journal: articlesByType.journal.length,
    blog: articlesByType.blog.length,
    news: articlesByType.news.length,
    email: articlesByType.email.length,
  };

  if (type === 'journal' || type === 'blog_news' || type === 'all') {
    try {
      await getTelegramNotifier().sendDailySummary(userId, { date, type, totalArticles, summary, articlesByType: counts });
    } catch (err) {
      log.warn({ error: err }, 'Failed to send daily summary to Telegram');
    }
  }

  try {
    await getWeChatNotifier().sendDailySummary(userId, { date, type, totalArticles, summary, articlesByType: counts });
  } catch (err) {
    log.warn({ error: err }, 'Failed to send daily summary to WeChat');
  }
}

async function pushJournalAllToAll(result: DailySummaryResult, userId: number): Promise<void> {
  const { date, totalArticles, summary, articlesByType } = result;

  try {
    await getTelegramNotifier().sendJournalAllSummary(userId, {
      date,
      type: 'journal_all',
      totalArticles,
      summary,
      articlesByType: {
        journal: articlesByType.journal.length,
        blog: 0,
        news: 0,
        email: 0,
      },
    });
  } catch (err) {
    log.warn({ error: err }, 'Failed to send journal all summary to Telegram');
  }

  const allArticles = [...articlesByType.journal, ...articlesByType.blog, ...articlesByType.news, ...articlesByType.email];
  try {
    await getWeChatNotifier().sendJournalAllSummary(userId, {
      date,
      totalArticles,
      summary,
      articles: allArticles,
    });
  } catch (err) {
    log.warn({ error: err }, 'Failed to send journal all summary to WeChat');
  }
}

/**
 * 依次推送：先推音频（默认只推在线收听链接，附件可选，独立于文本），再逐个推送各类型总结。
 * 每一步独立捕获错误并等待间隔，失败或无内容都不影响下一步。
 */
async function pushGeneratedResults(
  generated: Array<{ type: string; result: DailySummaryResult }>,
  userId: number,
  logCtx: { warn: (obj: any, msg: string) => void; info: (obj: any, msg: string) => void }
): Promise<void> {
  // 1. 音频附件优先推送
  for (const { result } of generated) {
    if (result.totalArticles <= 0) continue;
    try {
      const audio = await generateSummaryAudio({ userId, date: result.date, type: result.type });
      if (!audio) {
        logCtx.info({ type: result.type, date: result.date }, 'No daily audio to push, skipping');
        continue;
      }
      const shareUrl = buildDailySummaryShareUrl(result.date, result.type);
      const sent = await getWeChatNotifier().sendDailyAudio(userId, result.date, result.type, audio.path, {
        url: shareUrl,
        seconds: audio.seconds,
      });
      if (!sent) {
        logCtx.warn({ type: result.type, date: result.date }, 'Daily audio was not sent to any WeChat webhook');
      }
    } catch (error) {
      logCtx.warn({ type: result.type, error: error instanceof Error ? error.message : String(error) }, 'Failed to push daily audio');
    }
    await sleep(PUSH_INTERVAL_MS);
  }

  // 2. 逐个类型推送总结文本
  for (const { type, result } of generated) {
    if (result.totalArticles <= 0) {
      logCtx.info({ type }, 'No content to push, skipping');
      continue;
    }
    try {
      if (type === 'journal_all') {
        await pushJournalAllToAll(result, userId);
      } else {
        await pushDailySummaryToAll(result, userId);
      }
    } catch (error) {
      logCtx.warn({ type, error: error instanceof Error ? error.message : String(error) }, 'Failed to push daily summary');
    }
    await sleep(PUSH_INTERVAL_MS);
  }
}

// ============================================================================

/**
 * Daily Summary Scheduler class
 */
export class DailySummaryScheduler extends BaseScheduler {
  private static instance: DailySummaryScheduler | null = null;

  private config: DailySummarySchedulerConfig;
  private isExecuting: boolean = false;
  private stats = {
    lastRunTime: undefined as Date | undefined,
    lastRunResult: undefined as { success: boolean; types: string[]; error?: string } | undefined,
  };

  private constructor(config: DailySummarySchedulerConfig) {
    super();
    this.config = config;
  }

  /* ── BaseScheduler overrides ── */

  get schedulerName(): string { return 'Daily summary scheduler'; }
  get cronSchedule(): string { return this.config.schedule; }
  get isEnabled(): boolean { return this.config.enabled; }

  protected async run(): Promise<void> {
    await this.runScheduledPush();
  }

  /**
   * Wait for in-flight execution to finish (up to 5 minutes)
   */
  protected async waitForCompletion(): Promise<void> {
    if (!(await this.pollWhile(() => this.isExecuting, 300000))) {
      log.warn('Forced shutdown while daily summary generation in progress');
    }
  }

  /**
   * Get singleton instance
   */
  static getInstance(config?: DailySummarySchedulerConfig): DailySummaryScheduler {
    if (!DailySummaryScheduler.instance) {
      if (!config) {
        throw new Error('DailySummaryScheduler config required on first initialization');
      }
      DailySummaryScheduler.instance = new DailySummaryScheduler(config);
    }
    return DailySummaryScheduler.instance;
  }

  /**
   * Update configuration
   */
  updateConfig(newConfig: Partial<DailySummarySchedulerConfig>): void {
    const wasRunning = this.isRunning;

    if (wasRunning) {
      this.stop();
    }

    this.config = { ...this.config, ...newConfig };

    if (wasRunning && this.config.enabled) {
      this.start();
    }

    log.info({ config: this.config }, 'Daily summary scheduler config updated');
  }

  /**
   * Scheduled push execution entry point
   */
  private async runScheduledPush(): Promise<void> {
    if (this.isExecuting) {
      log.warn('Previous execution still in progress, skipping this run');
      return;
    }

    const runId = `run-${Date.now()}`;
    const runLog = log.child({ runId });

    runLog.info('Starting scheduled daily summary push');

    this.isExecuting = true;
    this.stats.lastRunTime = new Date();

    try {
      const results: Array<{ type: string; success: boolean; articleCount?: number; error?: string }> = [];
      const generated: Array<{ type: string; result: DailySummaryResult }> = [];

      // 生成各类总结
      for (const type of this.config.types) {
        try {
          runLog.info({ type }, 'Generating daily summary');

          let result;
          if (type === 'journal_all') {
            result = await generateJournalAllSummary({
              userId: this.config.userId,
            });
            // Save + push for journal_all (pure generate doesn't do either)
            if (result.totalArticles > 0) {
              await saveDailySummary({
                userId: this.config.userId,
                date: result.date,
                type: result.type,
                articleCount: result.totalArticles,
                summaryContent: result.summary,
                articlesData: result.articlesByType,
              });
            }
            generated.push({ type, result });
          } else {
            result = await generateDailySummary({
              userId: this.config.userId,
              type: type as any,
            });

            // 保存到数据库
            if (result.totalArticles > 0) {
              await saveDailySummary({
                userId: this.config.userId,
                date: result.date,
                type: result.type,
                articleCount: result.totalArticles,
                summaryContent: result.summary,
                articlesData: result.articlesByType,
              });
            }
            generated.push({ type, result });
          }

          results.push({
            type,
            success: true,
            articleCount: result.totalArticles,
          });

          runLog.info(
            { type, articleCount: result.totalArticles },
            'Daily summary generated and pushed successfully'
          );
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          results.push({
            type,
            success: false,
            error: errorMessage,
          });

          runLog.error(
            { type, error: errorMessage },
            'Failed to generate/push daily summary'
          );
        }
      }

      // 先音频、后各类型总结，顺序推送且互不影响
      await pushGeneratedResults(generated, this.config.userId, runLog);

      const allSuccess = results.every(r => r.success);
      this.stats.lastRunResult = {
        success: allSuccess,
        types: this.config.types,
        error: allSuccess ? undefined : 'Some summaries failed',
      };

      runLog.info(
        {
          results,
          successCount: results.filter(r => r.success).length,
          totalCount: results.length,
        },
        'Scheduled daily summary push completed'
      );
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.stats.lastRunResult = {
        success: false,
        types: this.config.types,
        error: errorMessage,
      };

      runLog.error({ error }, 'Scheduled daily summary push failed');
    } finally {
      this.isExecuting = false;
    }
  }

  /**
   * Get scheduler status
   */
  getStatus(): DailySummarySchedulerStatus {
    const nextRun = this.isRunning ? new Date(Date.now() + 60000) : undefined;

    return {
      isRunning: this.isRunning,
      lastRunTime: this.stats.lastRunTime,
      nextRunTime: nextRun,
      lastRunResult: this.stats.lastRunResult,
    };
  }

  /**
   * Manual trigger push now
   */
  async pushNow(types?: string[]): Promise<void> {
    log.info({ types: types || this.config.types }, 'Manual daily summary push triggered');

    const typesToRun = types || this.config.types;
    const generated: Array<{ type: string; result: DailySummaryResult }> = [];

    for (const type of typesToRun) {
      try {
        log.info({ type }, 'Generating daily summary (manual)');

        let result;
        if (type === 'journal_all') {
          result = await generateJournalAllSummary({
            userId: this.config.userId,
          });
          if (result.totalArticles > 0) {
            await saveDailySummary({
              userId: this.config.userId,
              date: result.date,
              type: result.type,
              articleCount: result.totalArticles,
              summaryContent: result.summary,
              articlesData: result.articlesByType,
            });
          }
          generated.push({ type, result });
        } else {
          result = await generateDailySummary({
            userId: this.config.userId,
            type: type as any,
          });

          if (result.totalArticles > 0) {
            await saveDailySummary({
              userId: this.config.userId,
              date: result.date,
              type: result.type,
              articleCount: result.totalArticles,
              summaryContent: result.summary,
              articlesData: result.articlesByType,
            });
          }
          generated.push({ type, result });
        }

        log.info(
          { type, articleCount: result.totalArticles },
          'Daily summary generated, pending push (manual)'
        );
      } catch (error) {
        log.error(
          { type, error },
          'Failed to generate/push daily summary (manual)'
        );
      }
    }

    await pushGeneratedResults(generated, this.config.userId, log);
  }
}

/**
 * Initialize and get scheduler instance
 */
export function initDailySummaryScheduler(): DailySummaryScheduler {
  const schedulerConfig: DailySummarySchedulerConfig = {
    enabled: process.env.DAILY_SUMMARY_ENABLED !== 'false',
    schedule: process.env.DAILY_SUMMARY_SCHEDULE || '0 7 * * *',
    types: (process.env.DAILY_SUMMARY_TYPES || 'journal,blog_news,journal_all').split(','),
    userId: config.dailySummaryUserId,
  };

  return DailySummaryScheduler.getInstance(schedulerConfig);
}
