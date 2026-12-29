/**
 * 磁盘音频缓存
 *
 * key 包含模型提供方 / 模型标识 / 音色 / 语种 / 版本 / 文本，避免跨模型、跨音色命中错误音频；
 * 命中时刷新 mtime，超过 500 MB 按 LRU 淘汰到 80%（参考 Sip speech.rs::cache_dir）。
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { parseWav, wavDurationSeconds } from './text.js';
import type { TtsRequest, TtsResult } from './types.js';

const CACHE_VERSION = 'v3';
const CACHE_LIMIT = 500 * 1024 * 1024;

export function ttsCacheDir(): string {
  return path.resolve(path.dirname(config.databasePath), 'tts-cache');
}

export function cacheKey(
  req: Pick<TtsRequest, 'engine' | 'model' | 'voice'> & { language?: string; seed?: number; temperature?: number },
  text: string
): string {
  const raw = `${CACHE_VERSION}|${req.engine}|${req.model}|${req.voice}|${req.language ?? ''}|${req.seed ?? ''}|${req.temperature ?? ''}|${text}`;
  return createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 32);
}

export function cacheFileName(req: Pick<TtsRequest, 'engine' | 'model' | 'voice'> & { language?: string; seed?: number; temperature?: number }, text: string): string {
  return `${cacheKey(req, text)}.wav`;
}

export function sourceHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export async function findCached(dir: string, key: string): Promise<TtsResult | null> {
  const file = path.join(dir, `${key}.wav`);
  try {
    const stat = await fs.stat(file);
    if (stat.size <= 64) return null;
    const buf = await fs.readFile(file);
    const info = parseWav(buf);
    if (!info || info.pcm.length === 0) return null;
    const now = new Date();
    await fs.utimes(file, now, now);
    return { path: file, seconds: wavDurationSeconds(buf), cached: true };
  } catch {
    return null;
  }
}

/** 先写临时文件再原子 rename，避免半写入音频被命中。 */
export async function writeCached(dir: string, key: string, wav: Buffer): Promise<TtsResult> {
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${key}.wav`);
  const tmp = path.join(dir, `${key}.${process.pid}.${Date.now()}.tmp`);
  try {
    await fs.writeFile(tmp, wav);
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  await trimCache(dir).catch(() => {});
  return { path: file, seconds: wavDurationSeconds(wav), cached: false };
}

export async function trimCache(dir: string, limit = CACHE_LIMIT): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const files = (await Promise.all(entries
    .filter(e => e.isFile() && e.name.endsWith('.wav'))
    .map(async e => {
      const file = path.join(dir, e.name);
      try {
        const stat = await fs.stat(file);
        return { file, size: stat.size, mtime: stat.mtimeMs };
      } catch {
        return null;
      }
    })))
    .filter((f): f is { file: string; size: number; mtime: number } => f !== null);
  const total = files.reduce((sum, f) => sum + f.size, 0);
  if (total <= limit) return;
  files.sort((a, b) => a.mtime - b.mtime);
  let remaining = total;
  for (const f of files) {
    if (remaining <= limit * 0.8) break;
    try {
      await fs.rm(f.file);
      remaining -= f.size;
    } catch {
      // 文件正被读取时忽略，下次再淘汰
    }
  }
}
