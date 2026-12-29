/**
 * 本地 TTS 全链路核心回归测试（不调用 LLM、不下载模型、不触碰真实数据目录）。
 * 运行：npx tsx scripts/test-tts.ts
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { cacheKey, findCached, trimCache, writeCached } from '../src/tts/cache.js';
import { synthesize } from '../src/tts/synthesize.js';
import {
  applyPronunciation,
  buildWav,
  cleanSpeechText,
  concatPcm,
  parseWav,
  prepareSpeechSegments,
  splitSpeechSegments,
  wavDurationSeconds,
} from '../src/tts/text.js';
import type { TtsRequest } from '../src/tts/types.js';
import { renderSystemPrompt } from '../src/api/system-prompts.js';

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    console.error(`  ✗ ${name}`);
    throw error;
  }
}

/** 生成指定毫秒的 24000Hz 单声道静音 WAV，模拟本地模型输出。 */
function fakeWav(ms = 100, sampleRate = 24000): Buffer {
  const frames = Math.round((ms / 1000) * sampleRate);
  return buildWav(Buffer.alloc(frames * 2), sampleRate, 1);
}

function request(overrides: Partial<TtsRequest> = {}): TtsRequest {
  return {
    text: '第一句话。第二句话！',
    engine: 'neutts',
    model: 'neutts-mini-1',
    voice: 'wei',
    provider: 'neutts',
    language: 'zh',
    ...overrides,
  };
}

async function main(): Promise<void> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lis-tts-test-'));
  try {
    await check('清洗 Markdown：去标记、URL 不吞中文标点、链接括号与 HTML 实体、emoji', () => {
      const md = [
        '# 2026-12-29 期刊精选',
        '',
        '## 📑 主题一',
        '- 研究发现了 **新方法**，见 [原文](https://example.com/a) 与 https://example.com/b',
        '> 引用内容',
        '详见 https://example.com，非常重要。',
        '见 [条目](https://en.wikipedia.org/wiki/Foo_(bar)) 后续。',
        'R&amp;D 与 &nbsp; 空白',
        '```js',
        'const shouldNotSpeak = true;',
        '```',
        '| 指标 | 数值 |',
        '| --- | --- |',
        '| 准确率 | 90% |',
      ].join('\n');
      const text = cleanSpeechText(md);
      assert.match(text, /研究发现了 新方法，见 原文/);
      assert.match(text, /引用内容/);
      assert.match(text, /详见，非常重要。/);
      assert.match(text, /见 条目 后续。/);
      assert.match(text, /R&D/);
      assert.match(text, /准确率，90%/);
      assert.doesNotMatch(text, /https?:\/\//);
      assert.doesNotMatch(text, /shouldNotSpeak/);
      assert.doesNotMatch(text, /#{1,6}/);
      assert.doesNotMatch(text, /📑/);
      assert.doesNotMatch(text, /&amp;/);
    });

    await check('受控发音替换：NeuTTS 按 Sip 规则，Pokka 交给自身规范化', () => {
      assert.equal(applyPronunciation('阅读 PDF 与 iPad，发到 API 地址', 'neutts'), '阅读 P D F 与 艾派德 ，发到 API，地址');
      assert.equal(applyPronunciation('阅读 PDF 与 12.5%', 'pokka'), '阅读 PDF 与 12.5%');
    });

    await check('分句：按句读切分且不超过上限', () => {
      const text = '第一句话比较长，需要按标点切开，避免超过模型限制。第二句话！第三句话？';
      const segments = splitSpeechSegments(text, 20);
      assert.ok(segments.length >= 3);
      assert.ok(segments.every(s => s.length <= 20));
      assert.ok(segments.every(s => /[\p{L}\p{N}]/u.test(s)));
      const prepared = prepareSpeechSegments('第一句。第二句！', 72, 'neutts');
      assert.deepEqual(prepared, ['第一句。', '第二句！']);
    });

    await check('WAV 头、时长、空音频与非 PCM 拒绝、PCM 拼接正确', () => {
      const a = Buffer.alloc(24000 * 2, 0x10);
      const b = Buffer.alloc(24000 * 2, 0x20);
      const joined = concatPcm([a, b], { sampleRate: 24000, pauseSamples: 2400, fadeSamples: 120 });
      const wav = buildWav(joined, 24000, 1);
      const info = parseWav(wav);
      assert.equal(info?.sampleRate, 24000);
      assert.equal(info?.channels, 1);
      assert.equal(info?.pcm.length, 24000 * 2 * 2 + 2400 * 2);
      assert.ok(Math.abs(wavDurationSeconds(wav) - 2.1) < 0.01);
      assert.equal(parseWav(buildWav(Buffer.alloc(0), 24000, 1)), null);
      const floatWav = Buffer.from(wav);
      floatWav.writeUInt16LE(3, 20);
      assert.equal(parseWav(floatWav), null);
      const leadingEmpty = concatPcm([Buffer.alloc(0), a], { sampleRate: 24000, pauseSamples: 2400, fadeSamples: 120 });
      assert.equal(leadingEmpty.length, a.length);
    });

    await check('缓存 key 包含引擎/模型/音色/语种/文本', () => {
      const base = { engine: 'neutts', model: 'm1', voice: 'v1', language: 'zh' };
      const k1 = cacheKey(base, '今天天气不错');
      assert.equal(k1, cacheKey(base, '今天天气不错'));
      assert.notEqual(k1, cacheKey({ ...base, voice: 'v2' }, '今天天气不错'));
      assert.notEqual(k1, cacheKey({ ...base, model: 'm2' }, '今天天气不错'));
      assert.notEqual(k1, cacheKey({ ...base, language: 'en' }, '今天天气不错'));
      assert.notEqual(k1, cacheKey({ ...base, engine: 'pokka' }, '今天天气不错'));
      assert.notEqual(k1, cacheKey(base, '今天天气一般'));
    });

    await check('缓存写入 / 命中 / 损坏拒绝 / LRU 淘汰', async () => {
      const dir = path.join(tmp, 'cache');
      const first = await writeCached(dir, 'aaaaaaaaaaaa', fakeWav());
      assert.equal(first.cached, false);
      const hit = await findCached(dir, 'aaaaaaaaaaaa');
      assert.ok(hit?.cached);
      assert.ok(Math.abs((hit?.seconds ?? 0) - 0.1) < 0.01);
      await fs.writeFile(path.join(dir, 'broken.wav'), Buffer.alloc(128));
      assert.equal(await findCached(dir, 'broken'), null);
      await fs.writeFile(path.join(dir, 'b.wav'), fakeWav(10));
      await fs.writeFile(path.join(dir, 'c.wav'), fakeWav(10));
      await trimCache(dir, 300);
      const left = await fs.readdir(dir);
      assert.ok(left.length <= 2);
    });

    await check('端到端合成：一次调用本地模型合成全部片段、拼接并复用缓存', async () => {
      const calls: string[][] = [];
      const fakeSynth = async (segments: string[]) => {
        calls.push(segments);
        return segments.map(() => fakeWav(100));
      };
      const req = request({ text: '第一句话。第二句话！' });
      const cacheDir = path.join(tmp, 'synth-cache');
      const first = await synthesize(req, { cacheDir, synth: fakeSynth });
      assert.equal(first.cached, false);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].length, 2);
      assert.ok(Math.abs(first.seconds - 0.3) < 0.01);
      const second = await synthesize(req, { cacheDir, synth: fakeSynth });
      assert.equal(second.cached, true);
      assert.equal(calls.length, 1);
    });

    await check('空音频与长度超限直接报错', async () => {
      const req = request({ text: '字'.repeat(1501) });
      await assert.rejects(
        () => synthesize(req, { cacheDir: tmp, synth: async () => [] }),
        /长度需在 1–1500/
      );
      const emptySynth = async (segments: string[]) => segments.map(() => buildWav(Buffer.alloc(0), 24000, 1));
      await assert.rejects(
        () => synthesize(request(), { cacheDir: path.join(tmp, 'empty-cache'), synth: emptySynth }),
        /有效的 16-bit PCM WAV/
      );
    });

    await check('提示词渲染不解释内容中的 $ 替换模式', () => {
      const out = renderSystemPrompt('前 {{SUMMARY_CONTENT}} 后', { SUMMARY_CONTENT: '价格 $& 与 $$' });
      assert.equal(out, '前 价格 $& 与 $$ 后');
    });

    console.log(`\n✅ ${passed} 项 TTS 核心测试通过`);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
