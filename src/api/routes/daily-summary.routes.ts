/**
 * 当日总结 API 路由
 */

import express from 'express';
import { generateSummaryAudio, resolveSummaryAudioFile } from '../../tts/service.js';
import { buildDailySummaryShareUrl, isShareSummaryType } from '../../share/daily-summary-share.js';
import type { DailySummariesSelection } from '../../db.js';
import type { AuthRequest } from '../../middleware/auth.js';
import { requireAuth, requireCliAuth, requireWriteAccess } from '../../middleware/auth.js';
import { logger } from '../../logger.js';
import * as dailySummaryService from '../daily-summary.js';
import { getUserLocalDate } from '../timezone.js';
import { config } from '../../config.js';
import type { SummaryType } from '../daily-summary.js';

const log = logger.child({ module: 'api-routes/daily-summary' });
const router = express.Router();

// 有效的总结类型
const VALID_SUMMARY_TYPES: SummaryType[] = ['journal', 'blog_news', 'all', 'journal_all', 'search', 'insights'];

/**
 * 验证并获取总结类型参数
 */
function parseSummaryType(typeParam: unknown): SummaryType | undefined {
  if (!typeParam || typeof typeParam !== 'string') return undefined;
  return VALID_SUMMARY_TYPES.includes(typeParam as SummaryType) 
    ? (typeParam as SummaryType) 
    : undefined;
}

/**
 * 为总结接口补充前端展示所需的公开分享信息：
 * - audioAvailable：当前音频文件是否有效（与分享页/音频接口同一套校验）
 * - shareUrl：公开分享页地址（按 PUBLIC_BASE_URL 生成，前端直接用于跳转）
 */
function withSummaryShareMeta(summary: DailySummariesSelection) {
  const audio = resolveSummaryAudioFile(summary);
  const shareUrl = isShareSummaryType(summary.summary_type)
    ? buildDailySummaryShareUrl(summary.summary_date, summary.summary_type)
    : undefined;
  return {
    ...summary,
    audioAvailable: audio.ok,
    shareUrl,
  };
}

/**
 * POST /api/daily-summary/generate
 * 生成当日总结并保存
 * 
 * Body 参数:
 * - date: 可选，日期 (YYYY-MM-DD)
 * - limit: 可选，文章数量限制 (默认 30)
 * - type: 可选，总结类型 (journal | blog_news | all)
 */
router.post('/daily-summary/generate', requireAuth, requireWriteAccess, async (req: AuthRequest, res) => {
  try {
    const { date, limit } = req.body || {};
    const type = parseSummaryType(req.body?.type);

    const result = await dailySummaryService.generateDailySummary({
      userId: req.userId!,
      date,
      limit,
      type,
    });

    // 保存到数据库
    await dailySummaryService.saveDailySummary({
      userId: req.userId!,
      date: result.date,
      type: result.type,
      articleCount: result.totalArticles,
      summaryContent: result.summary,
      articlesData: result.articlesByType,
    });

    res.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to generate daily summary';
    log.error({ error, userId: req.userId }, 'Failed to generate daily summary');
    res.status(500).json({ error: message });
  }
});

/**
 * GET /api/daily-summary/today
 * 获取今天的总结（如不存在返回 404）
 * 
 * Query 参数:
 * - type: 可选，总结类型 (journal | blog_news)
 */
router.get('/daily-summary/today', requireAuth, async (req: AuthRequest, res) => {
  try {
    const type = parseSummaryType(req.query.type);
    // Use effectiveUserId so guest users can see admin's data
    const summary = await dailySummaryService.getTodaySummary(req.effectiveUserId!, type);

    if (!summary) {
      res.status(404).json({ error: '今日总结尚未生成' });
      return;
    }

    res.json(withSummaryShareMeta(summary));
  } catch (error) {
    log.error({ error, userId: req.userId }, 'Failed to get today summary');
    res.status(500).json({ error: 'Failed to get today summary' });
  }
});

/**
 * GET /api/daily-summary/history
 * 获取历史总结列表
 * 
 * Query 参数:
 * - limit: 可选，数量限制 (默认 30)
 * - type: 可选，筛选总结类型 (journal | blog_news | all)
 */
router.get('/daily-summary/history', requireAuth, async (req: AuthRequest, res) => {
  try {
    const limit = typeof req.query.limit === 'string' ? parseInt(req.query.limit) : 30;
    const type = parseSummaryType(req.query.type);

    // Use effectiveUserId so guest users can see admin's data
    const history = await dailySummaryService.getDailySummaryHistory(req.effectiveUserId!, limit, type);

    res.json({ history });
  } catch (error) {
    log.error({ error, userId: req.userId }, 'Failed to get daily summary history');
    res.status(500).json({ error: 'Failed to get daily summary history' });
  }
});

/**
 * GET /api/daily-summary/:date/audio
 * 获取指定日期总结的语音版（支持 Range 拖动播放）
 */
router.get('/daily-summary/:date/audio', requireAuth, async (req: AuthRequest, res) => {
  try {
    const dateParam = Array.isArray(req.params.date) ? req.params.date[0] : req.params.date;
    const rawType = req.query.type;
    const parsedType = parseSummaryType(rawType);
    if (rawType !== undefined && rawType !== '' && !parsedType) {
      res.status(400).json({ error: '无效的总结类型' });
      return;
    }
    const type = parsedType ?? 'journal';
    const summary = await dailySummaryService.getDailySummaryByDate(req.effectiveUserId!, dateParam, type);
    const audio = resolveSummaryAudioFile(summary);
    if (!audio.ok) {
      if (audio.reason === 'invalid_path') {
        res.status(403).json({ error: '音频路径无效' });
        return;
      }
      res.status(404).json({ error: audio.reason === 'stale' ? '语音版已过期，请重新生成' : '语音版尚未生成' });
      return;
    }
    const safeDate = String(dateParam).replace(/[^0-9A-Za-z_.~-]/g, '_');
    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', `inline; filename="daily-summary-${safeDate}.wav"`);
    res.sendFile(audio.file, err => {
      if (err && !res.headersSent) {
        res.status(404).json({ error: '语音版不可用' });
      } else if (err) {
        log.warn({ err, file: audio.file }, 'Failed to stream daily summary audio');
      }
    });
  } catch (error) {
    log.error({ error, userId: req.userId }, 'Failed to get daily summary audio');
    res.status(500).json({ error: 'Failed to get daily summary audio' });
  }
});

/**
 * POST /api/daily-summary/:date/audio/generate
 * 手动生成/刷新指定总结的语音版（本地 TTS）
 */
router.post('/daily-summary/:date/audio/generate', requireAuth, requireWriteAccess, async (req: AuthRequest, res) => {
  try {
    const dateParam = Array.isArray(req.params.date) ? req.params.date[0] : req.params.date;
    const type = parseSummaryType(req.body?.type) || parseSummaryType(req.query.type) || 'journal';
    const result = await generateSummaryAudio({ userId: req.userId!, date: dateParam, type, force: true });
    if (!result) {
      res.status(404).json({ error: '总结不存在' });
      return;
    }
    res.json({
      seconds: result.seconds,
      cached: result.cached,
      audioAvailable: true,
      shareUrl: buildDailySummaryShareUrl(dateParam, type),
      url: `/api/daily-summary/${encodeURIComponent(dateParam)}/audio?type=${encodeURIComponent(type)}`,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to generate daily summary audio';
    log.error({ error, userId: req.userId }, 'Failed to generate daily summary audio');
    res.status(500).json({ error: message });
  }
});

/**
 * GET /api/daily-summary/:date
 * 获取指定日期的总结
 * 
 * Query 参数:
 * - type: 可选，总结类型 (journal | blog_news | all)
 */
router.get('/daily-summary/:date', requireAuth, async (req: AuthRequest, res) => {
  try {
    const { date } = req.params;

    // Handle array case from express
    const dateParam = Array.isArray(date) ? date[0] : date;

    const type = parseSummaryType(req.query.type);
    
    // For insights type, use the full date string directly
    if (type === 'insights' || dateParam.includes('~')) {
      const summary = await dailySummaryService.getDailySummaryByDate(req.effectiveUserId!, dateParam, 'insights');
      if (!summary) {
        res.status(404).json({ error: '总结不存在' });
        return;
      }
      res.json(withSummaryShareMeta(summary));
      return;
    }

    // 验证日期格式 (YYYY-MM-DD)
    if (!dateParam || !/^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
      res.status(400).json({ error: 'Invalid date format. Use YYYY-MM-DD' });
      return;
    }

    // Use effectiveUserId so guest users can see admin's data
    const summary = await dailySummaryService.getDailySummaryByDate(req.effectiveUserId!, dateParam, type);

    if (!summary) {
      res.status(404).json({ error: '总结不存在' });
      return;
    }

    res.json(withSummaryShareMeta(summary));
  } catch (error) {
    log.error({ error, userId: req.userId }, 'Failed to get daily summary');
    res.status(500).json({ error: 'Failed to get daily summary' });
  }
});

/**
 * GET /api/daily-summary/:date/articles
 * 获取指定日期使用的文章列表
 * 
 * Query 参数:
 * - type: 可选，总结类型 (journal | blog_news | all)
 */
router.get('/daily-summary/:date/articles', requireAuth, async (req: AuthRequest, res) => {
  try {
    const { date } = req.params;

    // Handle array case from express
    const dateParam = Array.isArray(date) ? date[0] : date;

    const type = parseSummaryType(req.query.type);

    // For insights type, use the full date string directly
    if (type === 'insights' || dateParam.includes('~')) {
      const summary = await dailySummaryService.getDailySummaryByDate(req.effectiveUserId!, dateParam, 'insights');
      if (!summary) {
        res.status(404).json({ error: '总结不存在' });
        return;
      }
      const articlesData = JSON.parse(summary.articles_data);
      res.json({
        date: dateParam,
        type: summary.summary_type,
        total: summary.article_count,
        ...articlesData,
      });
      return;
    }

    // 验证日期格式
    if (!dateParam || !/^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
      res.status(400).json({ error: 'Invalid date format. Use YYYY-MM-DD' });
      return;
    }

    // Use effectiveUserId so guest users can see admin's data
    const summary = await dailySummaryService.getDailySummaryByDate(req.effectiveUserId!, dateParam, type);

    if (!summary) {
      res.status(404).json({ error: '总结不存在' });
      return;
    }

    // 解析 articles_data JSON
    const articlesData = JSON.parse(summary.articles_data);

    res.json({
      date: dateParam,
      type: summary.summary_type,
      total: summary.article_count,
      ...articlesData,
    });
  } catch (error) {
    log.error({ error, userId: req.userId }, 'Failed to get daily summary articles');
    res.status(500).json({ error: 'Failed to get daily summary articles' });
  }
});

/**
 * POST /api/daily-summary/cli
 * CLI 专用端点：生成当日总结（无需 Cookie 认证）
 * 使用 user_id 和 api_key 查询参数进行认证
 *
 * Body 参数:
 * - date: 可选，日期 (YYYY-MM-DD)
 * - limit: 可选，文章数量限制
 * - type: 可选，总结类型 (journal | blog_news | all)
 * - generateAll: 可选，是否同时生成两类总结
 *
 * 行为：
 * - 如果数据库中已存在当天总结，直接返回
 * - 如果不存在，生成新的总结并保存
 */
router.post('/daily-summary/cli', requireCliAuth, async (req: AuthRequest, res) => {
  try {
    const { date, limit, generateAll } = req.body || {};
    const type = parseSummaryType(req.body?.type);
    const targetDate = date || await getUserLocalDate(req.userId!);

    // 如果请求生成所有类型的总结
    if (generateAll) {
      const results = [];
      const types: SummaryType[] = ['journal', 'blog_news'];
      
      for (const t of types) {
        // 检查是否已存在
        const existing = await dailySummaryService.getDailySummaryByDate(req.userId!, targetDate, t);
        
        if (existing) {
          const articlesData = JSON.parse(existing.articles_data);
          results.push({
            type: t,
            cached: true,
            data: {
              date: existing.summary_date,
              type: existing.summary_type,
              totalArticles: existing.article_count,
              articlesByType: articlesData,
              summary: existing.summary_content,
              generatedAt: existing.created_at,
            },
          });
        } else {
          // 生成新的总结
          const result = await dailySummaryService.generateDailySummary({
            userId: req.userId!,
            date: targetDate,
            limit,
            type: t,
          });
          
          if (result.totalArticles > 0) {
            await dailySummaryService.saveDailySummary({
              userId: req.userId!,
              date: result.date,
              type: result.type,
              articleCount: result.totalArticles,
              summaryContent: result.summary,
              articlesData: result.articlesByType,
            });
          }
          
          results.push({
            type: t,
            cached: false,
            data: result,
          });
        }
      }
      
      return res.json({
        status: 'success',
        results,
      });
    }

    // 单类型总结逻辑
    const targetType = type || 'all';
    
    // 先检查数据库是否已有当天的总结
    const existing = await dailySummaryService.getDailySummaryByDate(req.userId!, targetDate, targetType);

    if (existing) {
      // 已存在，直接返回
      log.info({ userId: req.userId, date: targetDate, type: targetType }, 'CLI: Returning cached daily summary');

      const articlesData = JSON.parse(existing.articles_data);

      return res.json({
        status: 'success',
        cached: true,
        data: {
          date: existing.summary_date,
          type: existing.summary_type,
          totalArticles: existing.article_count,
          articlesByType: articlesData,
          summary: existing.summary_content,
          generatedAt: existing.created_at,
        },
      });
    }

    // 不存在，生成新的总结
    log.info({ userId: req.userId, date: targetDate, type: targetType }, 'CLI: Generating new daily summary');

    const result = await dailySummaryService.generateDailySummary({
      userId: req.userId!,
      date: targetDate,
      limit,
      type: targetType,
    });

    // 判断是否为空结果（无新文章）
    const isEmpty = result.totalArticles === 0;

    if (isEmpty) {
      // 无新文章，返回空状态
      res.json({
        status: 'empty',
        cached: false,
        message: '当日暂无通过的文章',
        data: {
          date: result.date,
          type: result.type,
          totalArticles: result.totalArticles,
          articlesByType: result.articlesByType,
        },
      });
    } else {
      // 有新文章，保存到数据库并返回完整结果
      await dailySummaryService.saveDailySummary({
        userId: req.userId!,
        date: result.date,
        type: result.type,
        articleCount: result.totalArticles,
        summaryContent: result.summary,
        articlesData: result.articlesByType,
      });

      res.json({
        status: 'success',
        cached: false,
        data: result,
      });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to generate daily summary';
    log.error({ error, userId: req.userId }, 'CLI: Failed to generate daily summary');
    res.status(500).json({
      status: 'error',
      error: message,
    });
  }
});

/**
 * POST /api/daily-summary/journal-all/generate
 * 生成全部期刊总结（包含未通过的文章）
 *
 * Body 参数:
 * - date: 可选，日期 (YYYY-MM-DD)
 */
router.post('/daily-summary/journal-all/generate', requireAuth, requireWriteAccess, async (req: AuthRequest, res) => {
  try {
    const { date } = req.body || {};

    const result = await dailySummaryService.generateJournalAllSummary({
      userId: req.userId!,
      date,
    });

    res.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to generate journal all summary';
    log.error({ error, userId: req.userId }, 'Failed to generate journal all summary');
    res.status(500).json({ error: message });
  }
});

/**
 * POST /api/daily-summary/journal-all/cli
 * CLI 专用端点：生成全部期刊总结
 */
router.post('/daily-summary/journal-all/cli', requireCliAuth, async (req: AuthRequest, res) => {
  try {
    const { date } = req.body || {};
    const targetDate = date || await getUserLocalDate(req.userId!);

    // 先检查是否已存在
    const existing = await dailySummaryService.getDailySummaryByDate(req.userId!, targetDate, 'journal_all');

    if (existing) {
      log.info({ userId: req.userId, date: targetDate }, 'CLI: Returning cached journal all summary');
      const articlesData = JSON.parse(existing.articles_data);
      return res.json({
        status: 'success',
        cached: true,
        data: {
          date: existing.summary_date,
          type: existing.summary_type,
          totalArticles: existing.article_count,
          articlesByType: articlesData,
          summary: existing.summary_content,
          generatedAt: existing.created_at,
        },
      });
    }

    // 生成新的总结
    log.info({ userId: req.userId, date: targetDate }, 'CLI: Generating new journal all summary');
    const result = await dailySummaryService.generateJournalAllSummary({
      userId: req.userId!,
      date: targetDate,
    });

    if (result.totalArticles === 0) {
      res.json({
        status: 'empty',
        cached: false,
        message: '当日暂无期刊文章',
        data: {
          date: result.date,
          type: result.type,
          totalArticles: result.totalArticles,
          articlesByType: result.articlesByType,
        },
      });
    } else {
      res.json({
        status: 'success',
        cached: false,
        data: result,
      });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to generate journal all summary';
    log.error({ error, userId: req.userId }, 'CLI: Failed to generate journal all summary');
    res.status(500).json({
      status: 'error',
      error: message,
    });
  }
});

/**
 * POST /api/daily-summary/insights/generate
 * 手动触发生成洞察报告
 * 
 * Body 参数:
 * - days: 可选，天数 (默认使用环境变量 INSIGHTS_DAYS)
 */
router.post('/daily-summary/insights/generate', requireAuth, requireWriteAccess, async (req: AuthRequest, res) => {
  try {
    const { days } = req.body || {};
    const defaultDays = config.insightsDays || 15;

    const result = await dailySummaryService.generateInsightsSummary({
      userId: req.userId!,
      days: days || defaultDays,
    });

    res.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to generate insights summary';
    log.error({ error, userId: req.userId }, 'Failed to generate insights summary');
    res.status(500).json({ error: message });
  }
});

/**
 * GET /api/daily-summary/insights/latest
 * 获取今天的洞察报告（只返回今天生成的）
 */
router.get('/daily-summary/insights/latest', requireAuth, async (req: AuthRequest, res) => {
  try {
    // Use getTodaySummary to only get today's insights report
    const summary = await dailySummaryService.getTodaySummary(req.effectiveUserId!, 'insights');

    if (!summary) {
      res.status(404).json({ error: '今日洞察报告尚未生成' });
      return;
    }

    res.json(withSummaryShareMeta(summary));
  } catch (error) {
    log.error({ error, userId: req.userId }, 'Failed to get latest insights summary');
    res.status(500).json({ error: 'Failed to get latest insights summary' });
  }
});

export default router;
