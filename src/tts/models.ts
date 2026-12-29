/**
 * 本地 TTS 模型管理：固定版本、断点续传、SHA-256 校验、解包。
 *
 * - NeuTTS Mini 1：从 Sip 固定地址下载 .sipvoice 数据包，校验后只解出两个 GGUF 权重；
 *   voices / neutts-data / neutts.dll 由官方 neutts Python 包提供。
 * - Pokka Mini：按 Sip 的固定清单从 Hugging Face 下载 pokka-mini-web 资源并逐个校验。
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { config } from '../config.js';
import { logger } from '../logger.js';
import type { TtsProvider } from './types.js';

const log = logger.child({ module: 'tts-models' });

export interface DownloadProgress {
  file: string;
  received: number;
  total: number;
}

type ProgressFn = (p: DownloadProgress) => void;

const NEUTTS_PACK = {
  url: 'https://sip.qiaomu.ai/models/neutts/2.0.1/NeuTTS-Mini-1.sipvoice',
  bytes: 94998216,
  sha256: '554a5b363beb5c7937691e5645939b93d84c1a37a0e50a91a8d0cbe3e8db802c',
  files: [
    { path: 'neutts-backbone-q8_0.gguf', size: 54083840 },
    { path: 'neutts-decoder-q8_0.gguf', size: 24452704 },
  ],
} as const;

interface PokkaFile {
  path: string;
  size: number;
  sha256: string;
}

const POKKA_MANIFEST: { repo: string; revision: string; files: PokkaFile[] } = {
  repo: 'bgub/pokka',
  revision: 'b446ce463298e0b45565b8885c6ab5d74b5e141e',
  files: [
    { path: 'pokka-mini-web/assets/LICENSES.md', size: 1659, sha256: '2aced9f3ec5c13760b577ca004a8031d8acff3d08f4fc4f380eebbae7539962a' },
    { path: 'pokka-mini-web/assets/READINGS-LICENSES.txt', size: 2691, sha256: '8b7ba498bd23943bc21c371ff73086cb40c43b8261a3012d3488975e7a368b53' },
    { path: 'pokka-mini-web/assets/en_gb.json.gz', size: 1425942, sha256: 'd428710d59953a0025471750112ba8c60f2e9c355d6127cc3341d49097242a55' },
    { path: 'pokka-mini-web/assets/en_pos.bin.gz', size: 1289314, sha256: '27a7d8252ec54e0d1606bc749c2bb6ca30bd135a6b5ca90b1f0f3fdc8dd636e0' },
    { path: 'pokka-mini-web/assets/en_us.json.gz', size: 1347651, sha256: '321b89f9cb51f374bee52c06d29a12af8bace6319266568d37c61185163f99b0' },
    { path: 'pokka-mini-web/assets/fr_ipa.json.gz', size: 1087353, sha256: '48d90776a0cbcf27e947a4a48f24c73117ae3a2aba37d53ea1568740a9e3dae9' },
    { path: 'pokka-mini-web/assets/ru_stress.json.gz', size: 2319790, sha256: 'c90d5eb5144d828b1ba92b423ead39d18c765eef3060e3345f5afb5688539901' },
    { path: 'pokka-mini-web/assets/zh_phrases.json.gz', size: 1803247, sha256: 'b96fcd897a3e9c58260b51afbac017f6c9994fb1e1851205fc45f6a199a97837' },
    { path: 'pokka-mini-web/config.json', size: 1702, sha256: 'b099ff2ad39f5595ed681a8be4f52d6856ae11370274215a71c04dc0dd1fbbc2' },
    { path: 'pokka-mini-web/frontend-pin.json', size: 22034, sha256: 'a3079a793bba5eaf3c02d3e2b0283503d0d7a0dc83861bd37286e7e7d1cd40b1' },
    { path: 'pokka-mini-web/model.safetensors', size: 131976892, sha256: 'b65389f1f7c9a39b5e8f106338a94b5dafd85c57dfc103f948d949a899d7f393' },
    { path: 'pokka-mini-web/tokenizer-v5.json', size: 961201, sha256: '631b948cc618319785a833f1d210b2d4c4278e7a2690cc0d559578e771036b46' },
    { path: 'pokka-mini-web/voices/ATTRIBUTION.md', size: 7961, sha256: '17b1ce618419fe2aa438b66138e4d65997b3bfd3c0bc01f5ea571c72f81e836a' },
    { path: 'pokka-mini-web/voices/presets/en-gb-f.safetensors', size: 8608, sha256: 'a751f195ef83bce4785d766a00def0a60134a8dc4699115de21ad01098ae3497' },
    { path: 'pokka-mini-web/voices/presets/en-us-f.safetensors', size: 8608, sha256: 'be449ded6dae9556589dde9accdc56328596982e68df619246ee73a526fd2989' },
    { path: 'pokka-mini-web/voices/presets/en-us-m.safetensors', size: 7112, sha256: 'c6087d75fbc9541d9a7697be533c83bc1f32cb2960104d879ecab9a6cdc207f5' },
    { path: 'pokka-mini-web/voices/presets/zh.safetensors', size: 8584, sha256: 'ac9671f4f53fc58dc59d0d48b495043d9fea882678dc3a10547a15b78a501b2f' },
    { path: 'pokka-mini-web/voices/voices.json', size: 19620, sha256: '59790571d77d2a0755769f8ffa9c86dd56fbc0e2f5da89b153944ced31081058' },
  ],
};

export function ttsModelsRoot(): string {
  return path.resolve(config.ttsModelDir);
}

export function neuttsModelDir(): string {
  return path.resolve(config.ttsNeuttsDir || path.join(ttsModelsRoot(), 'neutts'));
}

export function pokkaModelDir(): string {
  return path.resolve(config.ttsPokkaDir || path.join(ttsModelsRoot(), 'pokka', 'pokka-mini-web'));
}

function fileSize(file: string): number | null {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() ? stat.size : null;
  } catch {
    return null;
  }
}

export function neuttsModelReady(dir = neuttsModelDir()): boolean {
  return NEUTTS_PACK.files.every(f => fileSize(path.join(dir, f.path)) === f.size);
}

function pokkaRelative(file: PokkaFile): string {
  return file.path.replace(/^pokka-mini-web\//, '');
}

export function pokkaModelReady(dir = pokkaModelDir()): boolean {
  return POKKA_MANIFEST.files.every(f => fileSize(path.join(dir, pokkaRelative(f))) === f.size);
}

export function modelReady(provider: TtsProvider): boolean {
  return provider === 'pokka' ? pokkaModelReady() : neuttsModelReady();
}

export function setupHint(provider: TtsProvider): string {
  return `请先运行 npm run tts:setup -- --provider ${provider} 下载模型并安装本地推理运行时`;
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

async function fetchToPart(
  url: string,
  part: string,
  expectedSize: number,
  label: string,
  onProgress?: ProgressFn
): Promise<void> {
  const existing = (await fsp.stat(part).catch(() => null))?.size ?? 0;
  if (existing > expectedSize) await fsp.rm(part, { force: true });
  const saved = existing > expectedSize ? 0 : existing;
  const headers: Record<string, string> = {
    'Accept-Encoding': 'identity',
    'User-Agent': 'lis-rss-daily/tts-setup',
  };
  if (saved > 0) headers.Range = `bytes=${saved}-`;

  const res = await fetch(url, {
    headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(6 * 60 * 60 * 1000),
  });
  if (res.status === 416 && saved > 0) {
    await fsp.rm(part, { force: true });
    throw new Error(`${label} 断点续传位置无效，请重试`);
  }
  if (!res.ok) throw new Error(`${label} 下载失败：HTTP ${res.status}`);
  if (!res.body) throw new Error(`${label} 下载响应为空`);

  const append = res.status === 206 && saved > 0;
  const handle = await fsp.open(part, append ? 'a' : 'w');
  let received = append ? saved : 0;
  try {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      received += value.length;
      if (received > expectedSize) throw new Error(`${label} 超过预期大小`);
      await handle.write(value);
      onProgress?.({ file: label, received, total: expectedSize });
    }
  } finally {
    await handle.close().catch(() => {});
  }
  if (received !== expectedSize) {
    throw new Error(`${label} 下载不完整：${received}/${expectedSize}`);
  }
}

async function downloadVerified(
  urls: string[],
  dest: string,
  expectedSize: number,
  sha256: string,
  label: string,
  onProgress?: ProgressFn
): Promise<void> {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  let lastError: unknown;
  for (const url of urls) {
    try {
      await fetchToPart(url, part, expectedSize, label, onProgress);
      const stat = await fsp.stat(part);
      if (stat.size !== expectedSize) throw new Error(`${label} 文件大小不符`);
      const actual = await sha256File(part);
      if (actual !== sha256) {
        await fsp.rm(part, { force: true });
        throw new Error(`${label} SHA-256 校验失败`);
      }
      await fsp.rm(dest, { force: true });
      await fsp.rename(part, dest);
      return;
    } catch (error) {
      lastError = error;
      log.warn({ label, url, err: error }, 'TTS model download attempt failed');
    }
  }
  throw new Error(`${label} 下载失败：${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

export async function downloadNeuttsModel(onProgress?: ProgressFn): Promise<string> {
  const dir = neuttsModelDir();
  if (neuttsModelReady(dir)) return dir;
  await fsp.mkdir(dir, { recursive: true });
  const cacheDir = path.join(dir, '.cache');
  const packPath = path.join(cacheDir, 'NeuTTS-Mini-1.sipvoice');
  await downloadVerified([NEUTTS_PACK.url], packPath, NEUTTS_PACK.bytes, NEUTTS_PACK.sha256, 'NeuTTS-Mini-1.sipvoice', onProgress);
  const entries = unzipSync(new Uint8Array(await fsp.readFile(packPath)));
  for (const f of NEUTTS_PACK.files) {
    const entry = entries[f.path];
    if (!entry) throw new Error(`NeuTTS 数据包缺少 ${f.path}`);
    if (entry.length !== f.size) throw new Error(`NeuTTS ${f.path} 大小不符`);
    const target = path.join(dir, f.path);
    const tmp = `${target}.tmp`;
    await fsp.writeFile(tmp, entry);
    await fsp.rename(tmp, target);
  }
  await fsp.writeFile(path.join(dir, '.ready'), `${NEUTTS_PACK.sha256}\n`, 'utf8');
  await fsp.rm(cacheDir, { recursive: true, force: true });
  log.info({ dir }, 'NeuTTS Mini 1 model ready');
  return dir;
}

async function runPool<T>(items: T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      await worker(items[index]);
    }
  });
  await Promise.all(runners);
}

export async function downloadPokkaModel(onProgress?: ProgressFn): Promise<string> {
  const dir = pokkaModelDir();
  if (pokkaModelReady(dir)) return dir;
  const hosts = ['https://huggingface.co', 'https://hf-mirror.com'];
  await fsp.mkdir(dir, { recursive: true });
  await runPool(POKKA_MANIFEST.files, 3, async (f) => {
    const rel = pokkaRelative(f);
    const dest = path.join(dir, rel);
    if (fileSize(dest) === f.size) return;
    const encoded = f.path.split('/').map(encodeURIComponent).join('/');
    const urls = hosts.map(host => `${host}/${POKKA_MANIFEST.repo}/resolve/${POKKA_MANIFEST.revision}/${encoded}`);
    await downloadVerified(urls, dest, f.size, f.sha256, rel, onProgress);
  });
  await fsp.writeFile(path.join(dir, '.ready'), `${POKKA_MANIFEST.revision}\n`, 'utf8');
  log.info({ dir }, 'Pokka Mini model ready');
  return dir;
}

export async function downloadModel(provider: TtsProvider, onProgress?: ProgressFn): Promise<string> {
  return provider === 'pokka' ? downloadPokkaModel(onProgress) : downloadNeuttsModel(onProgress);
}
