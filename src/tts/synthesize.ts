/**
 * 统一合成调度
 *
 * 清洗与分句 → 本地模型一次加载、逐段合成 → PCM 淡入淡出/停顿拼接 → 16-bit WAV → 磁盘缓存。
 * 单任务串行执行（对应 Sip 的全局锁），缓存命中直接返回文件路径与时长。
 */

import { logger } from '../logger.js';
import { cacheKey, findCached, ttsCacheDir, writeCached } from './cache.js';
import { synthesizeSegments } from './engine.js';
import { buildWav, concatPcm, parseWav, prepareSpeechSegments } from './text.js';
import type { TtsRequest, TtsResult } from './types.js';

const log = logger.child({ module: 'tts-synthesize' });
const MAX_CHARS = 1500;
const MAX_PCM_BYTES = 32 * 1024 * 1024;

export type SegmentSynthesizer = (
  segments: string[],
  req: TtsRequest,
  signal?: AbortSignal
) => Promise<Buffer[]>;

let queue: Promise<unknown> = Promise.resolve();
function serialize<T>(fn: () => Promise<T>): Promise<T> {
  const next = queue.then(fn, fn);
  queue = next.catch(() => {});
  return next;
}

export async function synthesize(
  req: TtsRequest,
  opts: {
    cacheDir?: string;
    signal?: AbortSignal;
    synth?: SegmentSynthesizer;
  } = {}
): Promise<TtsResult> {
  const text = String(req.text || '').trim();
  if (text.length < 1 || text.length > MAX_CHARS) {
    throw new Error(`朗读文本长度需在 1–${MAX_CHARS} 字之间`);
  }
  const key = cacheKey(req, text);
  const dir = opts.cacheDir ?? ttsCacheDir();

  const hit = await findCached(dir, key);
  if (hit) return hit;

  return serialize(async () => {
    const hitAgain = await findCached(dir, key);
    if (hitAgain) return hitAgain;

    const segments = prepareSpeechSegments(text, req.maxLength ?? 72, req.provider);
    if (segments.length === 0) throw new Error('没有可朗读的文本');

    const synth = opts.synth ?? ((parts, request, signal) => synthesizeSegments(parts, {
      provider: request.provider,
      voice: request.voice,
      language: request.language,
      signal,
    }));
    const wavs = await synth(segments, req, opts.signal);
    if (wavs.length !== segments.length) {
      throw new Error(`本地 TTS 返回片段数不符（期望 ${segments.length}，实际 ${wavs.length}）`);
    }

    const pcmChunks: Buffer[] = [];
    let sampleRate = 24000;
    let channels = 1;
    let totalBytes = 0;
    for (const wav of wavs) {
      const info = parseWav(wav);
      if (!info) throw new Error('本地 TTS 返回的不是有效的 16-bit PCM WAV');
      if (pcmChunks.length > 0 && (info.sampleRate !== sampleRate || info.channels !== channels)) {
        throw new Error('本地 TTS 分段采样率/声道不一致');
      }
      sampleRate = info.sampleRate;
      channels = info.channels;
      pcmChunks.push(info.pcm);
      totalBytes += info.pcm.length;
      if (totalBytes > MAX_PCM_BYTES) throw new Error('朗读音频过长');
    }

    const pcm = channels === 1
      ? concatPcm(pcmChunks, { sampleRate })
      : Buffer.concat(pcmChunks);
    if (pcm.length === 0) throw new Error('本地 TTS 未生成有效音频');
    const result = await writeCached(dir, key, buildWav(pcm, sampleRate, channels));
    log.info(
      { engine: req.engine, model: req.model, segments: segments.length, seconds: result.seconds },
      'TTS synthesis completed'
    );
    return result;
  });
}
