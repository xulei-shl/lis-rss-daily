/**
 * 每日总结语音版服务
 *
 * summary_content (Markdown) → LLM 口播稿 → 清洗/标点分段 → 本地模型合成 → 缓存 + 数据库。
 * 口播稿与音频都带 source_hash，总结被 upsert 覆盖后自动失效重建；音频缓存 key 包含
 * 模型/音色/语种，切换本地模型后旧音频不会继续命中。
 */

import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { getDb, type DailySummariesSelection } from '../db.js';
import { logger } from '../logger.js';
import { getUserLLMProvider } from '../llm.js';
import { readDefaultPromptTemplate, resolveSystemPrompt } from '../api/system-prompts.js';
import { cacheFileName, sourceHash, ttsCacheDir } from './cache.js';
import { synthesize } from './synthesize.js';
import { cleanSpeechText } from './text.js';
import type { SummaryType } from '../api/daily-summary-repository.js';
import type { TtsRequest, TtsResult } from './types.js';

const log = logger.child({ module: 'tts-service' });
const MAX_SPEECH_CHARS = 1500;

export interface SummaryAudioOptions {
  userId: number;
  date: string;
  type: SummaryType;
  /** 手动触发时忽略开关与数据库快路径，重新合成音频（内容未变时复用口播稿） */
  force?: boolean;
}

/** 用现有 LLM 配置把 Markdown 总结改写成适合朗读的纯文本口播稿。 */
export async function generateBroadcastText(userId: number, summaryContent: string): Promise<string> {
  const prompt = await resolveSystemPrompt(
    userId,
    'daily_summary_broadcast',
    readDefaultPromptTemplate('daily_summary_broadcast') ?? '',
    { SUMMARY_CONTENT: summaryContent }
  );
  if (!prompt) throw new Error('缺少每日总结口播稿提示词模板');

  const llm = await getUserLLMProvider(userId, 'daily_summary_broadcast');
  const raw = await llm.chat([{ role: 'user', content: prompt }], {
    temperature: 0.3,
    label: 'daily_summary_broadcast',
  });
  const text = cleanSpeechText(raw);
  if (text.length < 1 || text.length > MAX_SPEECH_CHARS) {
    throw new Error(`口播稿长度超限（${text.length} 字，允许 1–${MAX_SPEECH_CHARS} 字）`);
  }
  return text;
}

/**
 * 生成（或复用）指定总结的语音版。
 * 返回 null 表示没有对应总结或未启用自动语音生成。
 */
const inFlight = new Map<string, Promise<TtsResult | null>>();

async function generateSummaryAudioImpl(options: SummaryAudioOptions): Promise<TtsResult | null> {
  const { userId, date, type, force = false } = options;
  if (!force && !config.ttsEnabled) return null;

  const db = getDb();
  const row = await db
    .selectFrom('daily_summaries')
    .selectAll()
    .where('user_id', '=', userId)
    .where('summary_date', '=', date)
    .where('summary_type', '=', type)
    .executeTakeFirst();
  if (!row) return null;

  const hash = sourceHash(row.summary_content);
  const cacheReq = {
    engine: config.ttsProvider,
    model: config.ttsModel,
    voice: config.ttsVoice,
    language: config.ttsLanguage,
    seed: config.ttsSeed,
    temperature: config.ttsTemperature,
  };
  const expectedFile = row.broadcast_text ? cacheFileName(cacheReq, row.broadcast_text) : '';
  if (
    !force
    && row.source_hash === hash
    && row.broadcast_text
    && row.audio_path
    && row.audio_seconds != null
    && row.audio_seconds > 0
    && path.basename(row.audio_path) === expectedFile
    && fs.existsSync(row.audio_path)
  ) {
    const now = new Date();
    await fs.promises.utimes(row.audio_path, now, now).catch(() => {});
    return { path: row.audio_path, seconds: row.audio_seconds, cached: true };
  }

  const broadcastText = row.source_hash !== hash || !row.broadcast_text
    ? await generateBroadcastText(userId, row.summary_content)
    : row.broadcast_text;

  const req: TtsRequest = {
    text: broadcastText,
    engine: config.ttsProvider,
    model: config.ttsModel,
    voice: config.ttsVoice,
    provider: config.ttsProvider,
    language: config.ttsLanguage,
    seed: config.ttsSeed,
    temperature: config.ttsTemperature,
  };
  const result = await synthesize(req);

  const update = await db
    .updateTable('daily_summaries')
    .set({
      broadcast_text: broadcastText,
      source_hash: hash,
      audio_path: result.path,
      audio_seconds: result.seconds,
      audio_generated_at: new Date().toISOString(),
    })
    .where('id', '=', row.id)
    .where('summary_content', '=', row.summary_content)
    .executeTakeFirst();
  if (Number(update.numUpdatedRows) === 0) {
    throw new Error('总结内容在语音生成期间已更新，请重新生成语音');
  }

  log.info({ userId, date, type, seconds: result.seconds, provider: config.ttsProvider }, 'Daily summary audio generated');
  return result;
}

/**
 * 校验总结记录对应的音频是否仍然有效，返回可安全流式发送的文件路径。
 * 登录态音频接口与公开分享页共用同一套校验，避免过期音频被播放。
 */
export type SummaryAudioResolution =
  | { ok: true; file: string; seconds: number }
  | { ok: false; reason: 'not_generated' | 'stale' | 'invalid_path' };

export function resolveSummaryAudioFile(
  summary: DailySummariesSelection | undefined
): SummaryAudioResolution {
  if (
    !summary?.audio_path
    || !summary.broadcast_text
    || summary.source_hash !== sourceHash(summary.summary_content)
    || !fs.existsSync(summary.audio_path)
  ) {
    return { ok: false, reason: 'not_generated' };
  }

  const expectedFile = cacheFileName({
    engine: config.ttsProvider,
    model: config.ttsModel,
    voice: config.ttsVoice,
    language: config.ttsLanguage,
    seed: config.ttsSeed,
    temperature: config.ttsTemperature,
  }, summary.broadcast_text);

  if (path.basename(summary.audio_path) !== expectedFile) {
    return { ok: false, reason: 'stale' };
  }

  const file = path.resolve(summary.audio_path);
  const cacheDir = path.resolve(ttsCacheDir());
  if (!file.startsWith(cacheDir + path.sep)) {
    return { ok: false, reason: 'invalid_path' };
  }

  return { ok: true, file, seconds: summary.audio_seconds ?? 0 };
}

/**
 * 生成（或复用）指定总结的语音版；同一 (user,date,type) 同时只允许一个任务，
 * 避免自动保存触发与手动点击重复调用 LLM/模型。
 */
export function generateSummaryAudio(options: SummaryAudioOptions): Promise<TtsResult | null> {
  const key = `${options.userId}|${options.date}|${options.type}`;
  const running = inFlight.get(key);
  if (running) return running;
  let task: Promise<TtsResult | null>;
  task = generateSummaryAudioImpl(options).finally(() => {
    if (inFlight.get(key) === task) inFlight.delete(key);
  });
  inFlight.set(key, task);
  return task;
}

/** 自动链路火后即忘：语音失败不影响总结保存与文本推送。 */
export function triggerSummaryAudio(options: SummaryAudioOptions): void {
  if (!config.ttsEnabled) return;
  if (!config.ttsTypes.includes(options.type)) return;
  void generateSummaryAudio(options).catch(err => {
    log.warn({ err, userId: options.userId, date: options.date, type: options.type }, 'Failed to generate daily summary audio');
  });
}
