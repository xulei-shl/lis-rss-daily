/**
 * RSS 文献追踪系统 - Main Entry Point
 *
 * Entry point for the application.
 * Initializes database, logger, and starts web server.
 */

import 'dotenv/config';
import { initLogger, logger } from './logger.js';
import { initDb, closeDb } from './db.js';
import { initRSSParser } from './rss-parser.js';
import { initRSSScheduler } from './rss-scheduler.js';
import { initRelatedScheduler } from './related-scheduler.js';
import { initJournalScheduler } from './journal-scheduler.js';
import { initKeywordScheduler } from './keyword-scheduler.js';
import { initDailySummaryScheduler } from './daily-summary-scheduler.js';
import { initInsightsScheduler } from './insights-scheduler.js';
import { initTopicClusterScheduler } from './topic-cluster-scheduler.js';
import { initTopicAnalysisScheduler } from './topic-cluster-analysis-scheduler.js';
import { initTelegramBotManager } from './telegram/bot-manager.js';
import { acquireInstanceLock } from './instance-lock.js';
import { initGmailScheduler } from './gmail-scheduler.js';
import { initWebScheduler } from './web-scheduler.js';
import { initRejectedCleanupScheduler } from './rejected-cleanup-scheduler.js';
import { initMyDailyScorerScheduler } from './my-daily-scorer-scheduler.js';
import { config } from './config.js';
import { createApp, startServer } from './api/web.js';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const log = logger.child({ module: 'main' });

async function main() {
  // Initialize logger
  initLogger();
  log.info('🚀 LIS-RSS Literature Tracker starting...');

  // Single-instance guard: a second instance polling the same Telegram bot token
  // makes Telegram answer 409 Conflict and kill the long poll, so /getarticles stops working.
  const lockPath = path.join(path.dirname(config.databasePath), 'app.lock');
  const instanceLock = await acquireInstanceLock(lockPath);
  if (!instanceLock.acquired) {
    log.error(
      { lockPath, pid: process.pid },
      '❌ 另一个 LIS-RSS 主应用实例正在运行，本次启动退出（避免重复轮询同一个 Telegram bot）'
    );
    process.exit(0);
  }

  // 任何退出路径都释放锁（崩溃时残留的 socket 也会在下次启动被接管）
  process.once('exit', instanceLock.release);

  // Log configuration
  log.info({
    port: config.port,
    publicBaseUrl: config.publicBaseUrl,
    database: config.databasePath,
    llmProvider: config.llmProvider,
    rssFetchEnabled: config.rssFetchEnabled,
    rssFetchSchedule: config.rssFetchSchedule,
    relatedRefreshEnabled: config.relatedRefreshEnabled,
    relatedRefreshSchedule: config.relatedRefreshSchedule,
    dailySummaryEnabled: config.dailySummaryEnabled,
    dailySummarySchedule: config.dailySummarySchedule,
    insightsEnabled: config.insightsEnabled,
    insightsSchedule: config.insightsSchedule,
    insightsIntervalDays: config.insightsIntervalDays,
    gmailFetchEnabled: config.gmailFetchEnabled,
    gmailFetchSchedule: config.gmailFetchSchedule,
    rejectedCleanupEnabled: config.rejectedCleanupEnabled,
    rejectedCleanupSchedule: config.rejectedCleanupSchedule,
    myDailyEnabled: config.myDailyEnabled,
    myDailySchedule: config.myDailySchedule,
  }, 'Configuration loaded');

  // Initialize database
  log.info('Initializing database...');
  initDb();
  log.info('✅ Database initialized');

  // Initialize RSS parser
  initRSSParser();
  log.info('✅ RSS parser initialized');

  // Configure Express app
  const app = createApp();
  app.set('views', path.join(__dirname, 'views'));
  app.set('view engine', 'ejs');
  app.set('view options', {
    layout: false
  });

  // Start web server
  const server = startServer(app);

  // Initialize and start RSS scheduler
  const scheduler = initRSSScheduler();
  if (config.rssFetchEnabled) {
    scheduler.start();
    log.info(`📅 RSS scheduler started (schedule: ${config.rssFetchSchedule})`);
  } else {
    log.info('📅 RSS scheduler disabled');
  }

  // Initialize and start Related Articles refresh scheduler
  const relatedScheduler = initRelatedScheduler({
    enabled: config.relatedRefreshEnabled,
    schedule: config.relatedRefreshSchedule,
    batchSize: config.relatedRefreshBatchSize,
    staleDays: config.relatedRefreshStaleDays,
  });
  if (config.relatedRefreshEnabled) {
    relatedScheduler.start();
    log.info(`🔄 Related articles scheduler started (schedule: ${config.relatedRefreshSchedule})`);
  } else {
    log.info('🔄 Related articles scheduler disabled');
  }

  // Initialize and start Journal scheduler
  const journalScheduler = initJournalScheduler();
  const journalCrawlEnabled = process.env.JOURNAL_CRAWL_ENABLED !== 'false';
  const journalCrawlSchedule = process.env.JOURNAL_CRAWL_SCHEDULE || '15 2 * * 6';
  if (journalCrawlEnabled) {
    journalScheduler.start();
    log.info(`📚 Journal scheduler started (schedule: ${journalCrawlSchedule})`);
  } else {
    log.info('📚 Journal scheduler disabled');
  }

  // Initialize and start Keyword scheduler
  const keywordScheduler = initKeywordScheduler();
  const keywordCrawlEnabled = process.env.KEYWORD_CRAWL_ENABLED !== 'false';
  const keywordCrawlSchedule = process.env.KEYWORD_CRAWL_SCHEDULE || '15 3 * * 6';
  if (keywordCrawlEnabled) {
    keywordScheduler.start();
    log.info(`🔑 Keyword scheduler started (schedule: ${keywordCrawlSchedule})`);
  } else {
    log.info('🔑 Keyword scheduler disabled');
  }

  // Initialize and start Daily Summary scheduler
  const dailySummaryScheduler = initDailySummaryScheduler();
  if (config.dailySummaryEnabled) {
    dailySummaryScheduler.start();
    log.info(`📨 Daily summary scheduler started (schedule: ${config.dailySummarySchedule}, types: ${config.dailySummaryTypes.join(',')})`);
  } else {
    log.info('📨 Daily summary scheduler disabled');
  }

  // Initialize and start Insights scheduler
  const insightsScheduler = initInsightsScheduler();
  if (config.insightsEnabled) {
    insightsScheduler.start();
    log.info(`💡 Insights scheduler started (schedule: ${config.insightsSchedule}, intervalDays: ${config.insightsIntervalDays}, days: ${config.insightsDays})`);
  } else {
    log.info('💡 Insights scheduler disabled');
  }

  // Initialize and start Topic Cluster scheduler
  const topicClusterScheduler = initTopicClusterScheduler();
  if (topicClusterScheduler.isEnabled) {
    topicClusterScheduler.start();
    log.info(`🔭 Topic cluster scheduler started (schedule: ${config.clusterSchedule})`);
  } else {
    log.info('🔭 Topic cluster scheduler disabled');
  }

  // Initialize and start weekly Topic analysis scheduler
  const topicAnalysisScheduler = initTopicAnalysisScheduler();
  if (topicAnalysisScheduler.isEnabled) {
    topicAnalysisScheduler.start();
    log.info(
      `🧭 Topic analysis scheduler started (schedule: ${config.clusterAnalysisSchedule})`
    );
  } else {
    log.info('🧭 Topic analysis scheduler disabled');
  }

  // Initialize and start Rejected Article Cleanup Scheduler
  const rejectedCleanupScheduler = initRejectedCleanupScheduler();
  if (config.rejectedCleanupEnabled) {
    rejectedCleanupScheduler.start();
    log.info(`🗑️ Rejected article cleanup scheduler started (schedule: ${config.rejectedCleanupSchedule})`);
  } else {
    log.info('🗑️ Rejected article cleanup scheduler disabled');
  }

  // Initialize and start Web Scraper Scheduler
  const webScheduler = initWebScheduler();
  if (config.webFetchEnabled) {
    webScheduler.start();
    log.info(`🕷️ Web scraper scheduler started (schedule: ${config.webFetchSchedule})`);
  } else {
    log.info('🕷️ Web scraper scheduler disabled');
  }

  // Initialize and start Gmail Email Scheduler
  const gmailScheduler = initGmailScheduler();
  if (config.gmailFetchEnabled) {
    gmailScheduler.start();
    log.info(`Gmail scheduler started (schedule: ${config.gmailFetchSchedule})`);
  } else {
    log.info('Gmail scheduler disabled');
  }

  // Initialize and start My Daily Scorer Scheduler
  const myDailyScorerScheduler = initMyDailyScorerScheduler();
  if (config.myDailyEnabled) {
    myDailyScorerScheduler.start();
    log.info(`📊 My daily scorer scheduler started (schedule: ${config.myDailySchedule})`);
  } else {
    log.info('📊 My daily scorer scheduler disabled');
  }

  // Initialize and start Telegram Bot
  const telegramBotManager = await initTelegramBotManager();
  if (telegramBotManager) {
    log.info('🤖 Telegram bot manager started');
  } else {
    log.info('🤖 Telegram bot manager: No enabled users');
  }

  // Keep process running
  log.info('✅ Application ready. Press Ctrl+C to stop.');

  // Graceful shutdown
  const shutdown = async () => {
    log.info('🛑 Shutting down gracefully...');

    // Stop scheduler
    await scheduler.stop();
    log.info('📅 RSS scheduler stopped');

    // Stop related articles scheduler
    await relatedScheduler.stop();
    log.info('🔄 Related articles scheduler stopped');

    // Stop journal scheduler
    await journalScheduler.stop();
    log.info('📚 Journal scheduler stopped');

    // Stop keyword scheduler
    await keywordScheduler.stop();
    log.info('🔑 Keyword scheduler stopped');

    // Stop daily summary push scheduler
    await dailySummaryScheduler.stop();
    log.info('📨 Daily summary push scheduler stopped');

    // Stop insights scheduler
    await insightsScheduler.stop();
    log.info('💡 Insights scheduler stopped');

    // Stop topic cluster scheduler
    await topicClusterScheduler.stop();
    log.info('🔭 Topic cluster scheduler stopped');

    await topicAnalysisScheduler.stop();
    log.info('🧭 Topic analysis scheduler stopped');

    // Stop rejected cleanup scheduler
    await rejectedCleanupScheduler.stop();
    log.info('🗑️ Rejected article cleanup scheduler stopped');

    // Stop web scraper scheduler
    await webScheduler.stop();
    log.info('🕷️ Web scraper scheduler stopped');

    // Stop Gmail scheduler
    await gmailScheduler.stop();
    log.info('Gmail scheduler stopped');

    // Stop My Daily scorer scheduler
    await myDailyScorerScheduler.stop();
    log.info('📊 My daily scorer scheduler stopped');

    // Stop Telegram bot manager
    if (telegramBotManager) {
      await telegramBotManager.stop();
      log.info('🤖 Telegram bot manager stopped');
    }

    server.close(() => {
      log.info('🌐 Web server closed');
    });
    await closeDb();
    instanceLock.release();
    log.info('👋 Goodbye!');
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error) => {
  log.error({ error }, '❌ Failed to start application');
  process.exit(1);
});
