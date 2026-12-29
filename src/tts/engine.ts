/**
 * 本地模型推理引擎。
 *
 * 不启动常驻 sidecar / HTTP 服务：每次生成只启动一次项目内的 Python worker，
 * worker 内加载一次模型，按 TS 切好的标点片段逐段推理并写出 WAV；模型运行时的
 * 原生引擎（NeuTTS DLL / Pokka Rust 扩展）由官方本地 wheel 提供。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { modelReady, neuttsModelDir, pokkaModelDir, setupHint } from './models.js';
import { TtsEngineNotReadyError, type TtsProvider, type TtsWorkerRequest, type TtsWorkerResponse } from './types.js';

const log = logger.child({ module: 'tts-engine' });
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKER_SCRIPT = path.resolve(__dirname, '../../scripts/tts_worker.py');
const MAX_LOG_BYTES = 512 * 1024;

export function resolvePython(): string {
  if (config.ttsPython) return config.ttsPython;
  const candidates = process.platform === 'win32'
    ? [path.join(config.ttsVenvDir, 'Scripts', 'python.exe')]
    : [path.join(config.ttsVenvDir, 'bin', 'python')];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

function buildWorkerEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    windir: process.env.windir,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    APPDATA: process.env.APPDATA,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    HF_HUB_OFFLINE: '1',
    NEUTTS_TELEMETRY: '0',
    DO_NOT_TRACK: '1',
  };
  if (config.ttsPythonPath) {
    env.PYTHONPATH = config.ttsPythonPath;
  }
  return env;
}

function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => { try { child.kill(); } catch { /* ignore */ } });
    } catch {
      try { child.kill(); } catch { /* ignore */ }
    }
  } else {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }
}

function runWorker(req: TtsWorkerRequest, signal?: AbortSignal): Promise<TtsWorkerResponse> {
  if (signal?.aborted) return Promise.reject(new Error('本地 TTS 生成已取消'));

  return new Promise((resolve, reject) => {
    const python = resolvePython();
    const child = spawn(python, [WORKER_SCRIPT], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildWorkerEnv(),
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const append = (current: string, chunk: Buffer): string => {
      if (current.length >= MAX_LOG_BYTES) return current;
      return (current + chunk.toString('utf8')).slice(0, MAX_LOG_BYTES);
    };

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      killTree(child);
      reject(error);
    };

    const onAbort = () => fail(new Error('本地 TTS 生成已取消'));
    signal?.addEventListener('abort', onAbort, { once: true });

    timer = setTimeout(() => {
      fail(new Error(`本地 TTS 生成超时（${Math.round(config.ttsTimeoutMs / 1000)} 秒）`));
    }, config.ttsTimeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => { stdout = append(stdout, chunk); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr = append(stderr, chunk); });
    child.on('error', error => fail(new Error(`无法启动本地 TTS 运行时（${python}）：${error.message}。${setupHint(config.ttsProvider)}`)));
    child.stdin?.on('error', () => { /* 子进程提前退出时由 close/error 统一报告 */ });

    child.on('close', async code => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        let parsed: TtsWorkerResponse | null = null;
        try {
          parsed = JSON.parse(await fsp.readFile(req.resultFile, 'utf8')) as TtsWorkerResponse;
        } catch {
          parsed = null;
        }
        if (parsed?.ok && Array.isArray(parsed.files)) {
          resolve(parsed);
          return;
        }
        const detail = parsed?.error || stderr.trim().split(/\r?\n/).slice(-12).join('\n') || stdout.trim().slice(-500);
        reject(new Error(`本地 TTS 生成失败（退出码 ${code ?? 'null'}）：${detail || '无错误输出'}`));
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });

    child.stdin?.end(JSON.stringify(req), 'utf8');
  });
}

export interface LocalSynthesisOptions {
  provider: TtsProvider;
  voice: string;
  language: string;
  signal?: AbortSignal;
}

/** 调用本地模型一次合成全部片段，返回每段 16-bit PCM WAV。 */
export async function synthesizeSegments(segments: string[], opts: LocalSynthesisOptions): Promise<Buffer[]> {
  if (!segments.length) throw new Error('没有可朗读的文本片段');
  const provider: TtsProvider = opts.provider === 'pokka' ? 'pokka' : 'neutts';
  if (!modelReady(provider)) {
    throw new TtsEngineNotReadyError(`本地 TTS 模型未就绪（${provider}）：${setupHint(provider)}`);
  }
  const modelDir = provider === 'pokka' ? pokkaModelDir() : neuttsModelDir();
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'lis-tts-'));
  const outDir = path.join(tmp, 'segments');
  const resultFile = path.join(tmp, 'result.json');
  await fsp.mkdir(outDir, { recursive: true });

  const request: TtsWorkerRequest = {
    provider,
    modelDir,
    voice: opts.voice || config.ttsVoice,
    language: opts.language || config.ttsLanguage,
    backend: config.ttsBackend,
    threads: config.ttsThreads,
    seed: config.ttsSeed,
    temperature: config.ttsTemperature,
    segments,
    outDir,
    resultFile,
  };

  const startedAt = Date.now();
  try {
    const response = await runWorker(request, opts.signal);
    if (!Array.isArray(response.files) || response.files.length !== segments.length) {
      throw new Error(`本地 TTS 返回的片段数不符（期望 ${segments.length}，实际 ${response.files?.length ?? 0}）`);
    }
    const root = path.resolve(outDir) + path.sep;
    const buffers: Buffer[] = [];
    for (const file of response.files) {
      const resolved = path.resolve(file);
      if (!resolved.startsWith(root)) throw new Error('本地 TTS 返回了非法输出路径');
      buffers.push(await fsp.readFile(resolved));
    }
    log.info({ provider, segments: segments.length, elapsedMs: Date.now() - startedAt }, 'Local TTS worker finished');
    return buffers;
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}
