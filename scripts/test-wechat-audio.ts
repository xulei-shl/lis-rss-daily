/**
 * 企业微信音频附件推送测试：把 WAV 作为文件上传并发送到指定 webhook。
 * 运行：npx tsx scripts/test-wechat-audio.ts "<webhookUrl>" [wavPath]
 */

import fs from 'node:fs';
import path from 'node:path';
import { WeChatClient } from '../src/wechat/client.js';

async function pickWav(): Promise<string> {
  const fromArg = process.argv[3];
  if (fromArg) return path.resolve(fromArg);
  const dir = path.join(process.cwd(), 'data', 'tts-cache');
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.wav'));
  if (files.length === 0) throw new Error('data/tts-cache 下没有 wav 文件');
  const withTime = files.map(f => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }));
  withTime.sort((a, b) => b.t - a.t);
  return path.join(dir, withTime[0].f);
}

async function main() {
  const url = process.argv[2];
  if (!url) {
    console.error('用法: npx tsx scripts/test-wechat-audio.ts "<webhookUrl>" [wavPath]');
    process.exit(1);
  }
  const wavPath = await pickWav();
  const buffer = fs.readFileSync(wavPath);
  const filename = `daily-summary-test-${Date.now()}.wav`;
  console.log(`WAV: ${wavPath} (${(buffer.length / 1024 / 1024).toFixed(2)} MB)`);

  const client = new WeChatClient(url);
  const mediaId = await client.uploadMedia('file', buffer, filename);
  console.log(`上传成功 media_id=${mediaId}`);

  const sent = await client.sendFile(mediaId);
  console.log(sent ? '文件消息发送成功' : '文件消息发送失败');
  process.exit(sent ? 0 : 1);
}

main().catch((error) => {
  console.error('测试失败:', error instanceof Error ? error.message : error);
  process.exit(1);
});
