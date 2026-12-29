/**
 * 本地 TTS 首次安装脚本：
 *   npm run tts:setup -- --provider neutts
 *   npm run tts:setup -- --provider pokka
 *   npm run tts:setup -- --provider all
 *
 * 1. 安装官方本地运行时（neutts / pokka-tts / soundfile）到项目虚拟环境（或 TTS_PYTHON 指定的解释器）
 * 2. 下载并校验 NeuTTS Mini 1 或 Pokka Mini 模型到 data/tts-models
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../src/config.js';
import {
  downloadModel,
  modelReady,
  neuttsModelDir,
  pokkaModelDir,
} from '../src/tts/models.js';
import type { TtsProvider } from '../src/tts/types.js';

function usage(): void {
  console.log(`用法：npm run tts:setup -- [--provider neutts|pokka|all] [--skip-python] [--skip-models]`);
}

function parseArgs(argv: string[]): { providers: TtsProvider[]; skipPython: boolean; skipModels: boolean } {
  let provider = config.ttsProvider as string;
  let skipPython = false;
  let skipModels = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--provider') {
      provider = argv[++i] || '';
    } else if (arg.startsWith('--provider=')) {
      provider = arg.slice('--provider='.length);
    } else if (arg === '--skip-python') {
      skipPython = true;
    } else if (arg === '--skip-models') {
      skipModels = true;
    } else if (arg === '--help' || arg === '-h') {
      usage();
      process.exit(0);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  if (provider === 'all') return { providers: ['neutts', 'pokka'], skipPython, skipModels };
  if (provider === 'neutts' || provider === 'pokka') return { providers: [provider], skipPython, skipModels };
  throw new Error(`无效的 --provider：${provider}（可选 neutts / pokka / all）`);
}

function runChecked(command: string, args: string[], label: string): void {
  console.log(`> ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, { stdio: 'inherit', windowsHide: false });
  if (result.error) throw new Error(`${label} 启动失败：${result.error.message}`);
  if (result.status !== 0) throw new Error(`${label} 失败（退出码 ${result.status ?? 'null'}）`);
}

function probePython(command: string): { major: number; minor: number } {
  const result = spawnSync(command, ['-c', 'import sys; print(f"{sys.version_info[0]}.{sys.version_info[1]}")'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`找不到可用的 Python：${command}。请安装 Python 3.10+（Pokka 需要 3.12+）或设置 TTS_PYTHON。`);
  }
  const [major, minor] = result.stdout.trim().split('.').map(Number);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) {
    throw new Error(`无法识别 Python 版本：${result.stdout.trim()}`);
  }
  return { major, minor };
}

function venvPython(venvDir: string): string {
  return process.platform === 'win32'
    ? path.join(venvDir, 'Scripts', 'python.exe')
    : path.join(venvDir, 'bin', 'python');
}

function setupPython(providers: TtsProvider[]): void {
  const configured = config.ttsPython.trim();
  const base = configured || (process.platform === 'win32' ? 'python' : 'python3');
  const baseVersion = probePython(base);
  console.log(`检测到 Python ${baseVersion.major}.${baseVersion.minor}：${base}`);

  let python = base;
  if (!configured) {
    const venvDir = config.ttsVenvDir;
    const candidate = venvPython(venvDir);
    if (!fs.existsSync(candidate)) {
      console.log(`创建项目虚拟环境：${venvDir}`);
      runChecked(base, ['-m', 'venv', '--system-site-packages', venvDir], '创建 Python 虚拟环境');
    }
    python = candidate;
  }

  const packages = ['soundfile>=0.13.1'];
  if (providers.includes('neutts')) packages.push('neutts==2.0.1');
  if (providers.includes('pokka')) {
    if (baseVersion.major < 3 || (baseVersion.major === 3 && baseVersion.minor < 12)) {
      throw new Error(`Pokka Mini 需要 Python 3.12+，当前为 ${baseVersion.major}.${baseVersion.minor}；请设置 TTS_PYTHON 指向 3.12+ 解释器`);
    }
    packages.push('pokka-tts==1.2.0');
  }

  console.log(`安装本地 TTS 运行时：${packages.join(', ')}`);
  runChecked(
    python,
    ['-m', 'pip', 'install', '--upgrade', '--disable-pip-version-check', ...packages],
    '安装 Python 运行时依赖'
  );
}

async function setupModels(providers: TtsProvider[]): Promise<void> {
  for (const provider of providers) {
    const dir = provider === 'pokka' ? pokkaModelDir() : neuttsModelDir();
    if (modelReady(provider)) {
      console.log(`模型已就绪：${provider} -> ${dir}`);
      continue;
    }
    console.log(`下载模型：${provider} -> ${dir}`);
    let lastLogged = 0;
    let lastFile = '';
    const started = Date.now();
    await downloadModel(provider, ({ file, received, total }) => {
      const now = Date.now();
      if (file !== lastFile || now - lastLogged > 5000 || received === total) {
        lastFile = file;
        lastLogged = now;
        const percent = total > 0 ? ((received / total) * 100).toFixed(1) : '?';
        const mb = (received / 1024 / 1024).toFixed(1);
        const totalMb = (total / 1024 / 1024).toFixed(1);
        console.log(`  [${provider}] ${file}: ${mb}/${totalMb} MB (${percent}%)`);
      }
    });
    console.log(`模型下载完成：${provider}（${((Date.now() - started) / 1000).toFixed(1)} 秒）`);
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  console.log(`本地 TTS 安装：${args.providers.join(', ')}`);
  if (!args.skipPython) setupPython(args.providers);
  if (!args.skipModels) await setupModels(args.providers);
  console.log('\n完成。请在 .env 中设置 DAILY_SUMMARY_TTS_ENABLED=true 与 TTS_PROVIDER，然后重启服务。');
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
