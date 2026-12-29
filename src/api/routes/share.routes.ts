/**
 * 每日总结公开分享页（无需登录）
 *
 * GET /share/daily-summary/:date/:type        公开文字+语音播放页
 * GET /share/daily-summary/:date/:type/audio  公开音频流（支持 Range）
 */

import express from 'express';
import { logger } from '../../logger.js';
import { config } from '../../config.js';
import { getDailySummaryByDate } from '../daily-summary-repository.js';
import { resolveSummaryAudioFile } from '../../tts/service.js';
import { renderSummaryMarkdown } from '../../utils/summary-markdown.js';
import {
  SHARE_SUMMARY_TYPE_DESCRIPTIONS,
  SHARE_SUMMARY_TYPE_LABELS,
  buildDailySummarySharePath,
  buildDailySummaryShareUrl,
  isShareSummaryType,
  isValidShareDate,
} from '../../share/daily-summary-share.js';
import type { SummaryType } from '../daily-summary-repository.js';

const log = logger.child({ module: 'api-routes/share' });
const router = express.Router();

const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

function getParam(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

function formatSingleDate(date: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return date;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    utc.getUTCFullYear() !== year
    || utc.getUTCMonth() !== month - 1
    || utc.getUTCDate() !== day
  ) {
    return date;
  }
  return `${year}年${month}月${day}日 ${WEEKDAYS[utc.getUTCDay()]}`;
}

function formatShareDateLabel(date: string): string {
  const parts = date.split('~');
  if (parts.length === 2) {
    return `${formatSingleDate(parts[0])} — ${formatSingleDate(parts[1])}`;
  }
  return formatSingleDate(date);
}

function formatTimestamp(value: string | null | undefined): string {
  if (!value) return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  const hasZone = /[zZ]|[+-]\d{2}:?\d{2}$/.test(trimmed);
  const date = new Date(hasZone ? trimmed : `${trimmed.replace(' ', 'T')}Z`);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

function formatDuration(seconds: number | null | undefined): string {
  if (!Number.isFinite(seconds) || !seconds || seconds <= 0) return '0:00';
  const total = Math.floor(seconds);
  const minutes = Math.floor(total / 60);
  const remaining = total % 60;
  return `${minutes}:${String(remaining).padStart(2, '0')}`;
}

router.get('/daily-summary/:date/:type', async (req, res) => {
  const date = getParam(req.params.date);
  const rawType = getParam(req.params.type);
  const fallbackUrl = config.publicBaseUrl.replace(/\/+$/, '');

  if (!isValidShareDate(date) || !isShareSummaryType(rawType)) {
    res.status(404).render('share-daily-summary', {
      state: 'not_found',
      pageTitle: '分享链接不可用 - LIS-RSS',
      metaDescription: '该每日总结分享链接无效或已失效。',
      canonicalUrl: fallbackUrl,
      lisRssUrl: '/',
      summary: null,
      summaryHtml: '',
      typeLabel: '',
      dateLabel: '',
      description: '',
      audioUrl: '',
      audioAvailable: false,
      durationLabel: '0:00',
      articleCount: 0,
      generatedAtLabel: '',
    });
    return;
  }

  const type: SummaryType = rawType;
  const typeLabel = SHARE_SUMMARY_TYPE_LABELS[type];
  const dateLabel = formatShareDateLabel(date);
  const canonicalUrl = buildDailySummaryShareUrl(date, type);

  try {
    const summary = await getDailySummaryByDate(config.dailySummaryUserId, date, type);
    if (!summary) {
      res.status(404).render('share-daily-summary', {
        state: 'not_found',
        pageTitle: `${dateLabel} · ${typeLabel} 暂未生成 - LIS-RSS`,
        metaDescription: '该日期尚未生成对应的每日总结。',
        canonicalUrl,
        lisRssUrl: '/',
        summary: null,
        summaryHtml: '',
        typeLabel,
        dateLabel,
        description: '',
        audioUrl: '',
        audioAvailable: false,
        durationLabel: '0:00',
        articleCount: 0,
        generatedAtLabel: '',
      });
      return;
    }

    const audio = resolveSummaryAudioFile(summary);
    const audioPath = buildDailySummarySharePath(date, type);
    const description = SHARE_SUMMARY_TYPE_DESCRIPTIONS[type];
    const pageTitle = `${dateLabel} · ${typeLabel} | LIS-RSS 每日总结`;
    const metaDescription = `${dateLabel} ${typeLabel}每日总结语音版：在线收听语音并查看完整内容摘要。`;

    res.render('share-daily-summary', {
      state: 'ready',
      pageTitle,
      metaDescription,
      canonicalUrl,
      lisRssUrl: '/',
      summary: {
        date,
        type,
        typeLabel,
        dateLabel,
        articleCount: summary.article_count,
        audioSeconds: audio.ok ? audio.seconds : summary.audio_seconds ?? 0,
        generatedAt: summary.audio_generated_at || summary.created_at,
      },
      summaryHtml: renderSummaryMarkdown(summary.summary_content),
      typeLabel,
      dateLabel,
      description,
      audioUrl: audio.ok ? `${audioPath}/audio` : '',
      audioAvailable: audio.ok,
      durationLabel: formatDuration(audio.ok ? audio.seconds : summary.audio_seconds),
      articleCount: summary.article_count,
      generatedAtLabel: formatTimestamp(summary.audio_generated_at || summary.created_at),
    });
  } catch (error) {
    log.error({ error, date, type }, 'Failed to render public daily summary share page');
    res.status(500).render('share-daily-summary', {
      state: 'error',
      pageTitle: '分享页暂时不可用 - LIS-RSS',
      metaDescription: '每日总结分享页暂时无法打开。',
      canonicalUrl,
      lisRssUrl: '/',
      summary: null,
      summaryHtml: '',
      typeLabel,
      dateLabel,
      description: '',
      audioUrl: '',
      audioAvailable: false,
      durationLabel: '0:00',
      articleCount: 0,
      generatedAtLabel: '',
    });
  }
});

router.get('/daily-summary/:date/:type/audio', async (req, res) => {
  const date = getParam(req.params.date);
  const rawType = getParam(req.params.type);

  if (!isValidShareDate(date) || !isShareSummaryType(rawType)) {
    res.status(404).json({ error: '分享链接无效' });
    return;
  }

  try {
    const summary = await getDailySummaryByDate(config.dailySummaryUserId, date, rawType);
    const audio = resolveSummaryAudioFile(summary);
    if (!audio.ok) {
      res.status(404).json({
        error: audio.reason === 'stale' ? '语音版已过期' : '语音版尚未生成',
      });
      return;
    }

    const safeDate = date.replace(/[^0-9A-Za-z_.~-]/g, '_');
    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="daily-summary-${safeDate}-${rawType}.wav"`
    );
    res.sendFile(audio.file, (err) => {
      if (err && !res.headersSent) {
        res.status(404).json({ error: '语音版不可用' });
      } else if (err) {
        log.warn({ err, file: audio.file, date, type: rawType }, 'Failed to stream public daily summary audio');
      }
    });
  } catch (error) {
    log.error({ error, date, type: rawType }, 'Failed to stream public daily summary audio');
    if (!res.headersSent) {
      res.status(500).json({ error: '语音版读取失败' });
    }
  }
});

export default router;
