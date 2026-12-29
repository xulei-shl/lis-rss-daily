/**
 * 朗读文本与 WAV 处理核心
 *
 * 参考 Sip 的「清洗 → 受控替换 → 分句 → PCM 规范化」链路，按 lis-rss 的
 * 每日总结 Markdown 场景重写：不依赖 Rust / 订阅模块，纯 TypeScript 实现。
 */

const WORD = /[\p{L}\p{N}]/u;
const CJK = /[\u3400-\u9fff]/;
const FENCE = /^\s*(`{3,}|~{3,})/;
const HR = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const FOOTNOTE_DEF = /^\s*\[\^[^\]]+\]:/;
const URL_CHARS = '[^\\s<>()\u3000-\u303f\uff00-\uffef]';
const LINK_TARGET = '(?:[^()\\n]|\\([^()\\n]*\\))*';

function isCjk(char: string | undefined): boolean {
  return Boolean(char && CJK.test(char));
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]+);/gi, (match, code: string) => {
    const lower = code.toLowerCase();
    if (lower === 'nbsp') return ' ';
    if (lower === 'amp') return '&';
    if (lower === 'lt') return '<';
    if (lower === 'gt') return '>';
    if (lower === 'quot') return '"';
    if (lower === 'apos') return "'";
    if (lower.startsWith('#x')) {
      const value = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(value) ? String.fromCodePoint(value) : match;
    }
    if (lower.startsWith('#')) {
      const value = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(value) ? String.fromCodePoint(value) : match;
    }
    return match;
  });
}

function sanitizeSpoken(text: string): string {
  return text
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D\u200B-\u200F\u202A-\u202E\u2060]/gu, '')
    .replace(/\u00A0/g, ' ')
    .replace(/\u0000/g, '');
}

/** 去掉行内 Markdown 标记，链接只读标题，URL/图片/脚注不朗读。 */
function stripInline(text: string): string {
  let out = '';
  let rest = text;
  while (rest.length > 0) {
    let m: RegExpExecArray | null;
    if (rest.startsWith('<!--')) {
      const end = rest.indexOf('-->');
      rest = end < 0 ? '' : rest.slice(end + 3);
      continue;
    }
    if (rest[0] === '\\' && /[\\`*_{}[\]()#+\-.!|~=$<>]/.test(rest[1] || '')) {
      out += rest[1];
      rest = rest.slice(2);
      continue;
    }
    if ((m = /^(`+)([\s\S]*?[^`])\1(?!`)/.exec(rest))) {
      out += m[2];
      rest = rest.slice(m[0].length);
      continue;
    }
    if ((m = new RegExp(`^!\\[[^\\]\\n]*\\]\\(${LINK_TARGET}\\)`).exec(rest))) {
      rest = rest.slice(m[0].length);
      continue;
    }
    if ((m = /^!\[[^\]\n]*\]\[[^\]\n]*\]/.exec(rest))) {
      rest = rest.slice(m[0].length);
      continue;
    }
    if ((m = new RegExp(`^\\[([^\\]\\n]+)\\]\\(${LINK_TARGET}\\)`).exec(rest))) {
      out += stripInline(m[1]);
      rest = rest.slice(m[0].length);
      continue;
    }
    if ((m = /^\[([^\]\n]+)\]\[[^\]\n]*\]/.exec(rest))) {
      out += stripInline(m[1]);
      rest = rest.slice(m[0].length);
      continue;
    }
    if ((m = /^<https?:\/\/[^>\s]+>/.exec(rest)) || (m = new RegExp(`^https?:\\/\\/${URL_CHARS}+`).exec(rest))) {
      rest = rest.slice(m[0].length);
      continue;
    }
    if ((m = /^<\/?[A-Za-z][^>\n]*>/.exec(rest))) {
      rest = rest.slice(m[0].length);
      continue;
    }
    if ((m = /^\[\^[^\]\n]+\]/.exec(rest))) {
      rest = rest.slice(m[0].length);
      continue;
    }
    if ((m = /^(\*\*|__|~~|==)/.exec(rest))) {
      rest = rest.slice(2);
      continue;
    }
    if (rest[0] === '*') {
      rest = rest.slice(1);
      continue;
    }
    if (rest[0] === '_' && !WORD.test(out.at(-1) || '') && !WORD.test(rest[1] || '')) {
      rest = rest.slice(1);
      continue;
    }
    out += rest[0];
    rest = rest.slice(1);
  }
  return out;
}

function spokenInline(text: string): string {
  return sanitizeSpoken(decodeEntities(stripInline(text)));
}

/** 把每日总结 Markdown 清洗成可朗读的纯文本。 */
export function cleanSpeechText(source: string): string {
  const lines = String(source || '').split(/\r?\n/);
  let fence: string | null = null;
  let out = '';
  let paragraph = false;

  const breakBlock = () => {
    if (out && !out.endsWith('\n')) out += '\n';
  };

  for (const line of lines) {
    if (fence) {
      if (new RegExp(`^\\s*${fence[0]}{${fence.length},}\\s*$`).test(line)) fence = null;
      continue;
    }
    const f = FENCE.exec(line);
    if (f) {
      fence = f[1];
      breakBlock();
      paragraph = false;
      continue;
    }
    if (!line.trim() || HR.test(line) || TABLE_RULE.test(line) || FOOTNOTE_DEF.test(line)) {
      breakBlock();
      paragraph = false;
      continue;
    }

    let start = 0;
    let separate = false;
    const quote = /^(\s*>\s?)+/.exec(line);
    if (quote) {
      start = quote[0].length;
      separate = true;
    }
    const heading = /^\s{0,3}#{1,6}\s+/.exec(line.slice(start));
    if (heading) {
      start += heading[0].length;
      separate = true;
    }
    const list = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[.\]\s+)?/.exec(line.slice(start));
    if (list) {
      start += list[0].length;
      separate = true;
    }
    const table = /^\s*\|/.test(line.slice(start));
    if (table) separate = true;

    const spoken = table
      ? line.slice(start).split(/(?<!\\)\|/).map(c => spokenInline(c).trim()).filter(Boolean).join('，')
      : spokenInline(line.slice(start));
    if (!spoken) continue;

    if (separate || !paragraph) breakBlock();
    else if (out && !/\s$/.test(out) && !(isCjk(out.at(-1)) && isCjk(spoken[0]))) out += ' ';

    out += spoken;
    paragraph = !separate;
    if (separate) breakBlock();
  }
  return out
    .replace(/[ \t]+/g, ' ')
    .replace(/ ([，。！？；：、）】》])/g, '$1')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 受控发音替换：参考 Sip neutts.rs::pronounce，只修正本地模型实测容易读错的词。
 * Pokka 自带文本规范化前端，不再做额外替换，避免与它的数字/百分比规则冲突。
 */
export function applyPronunciation(text: string, provider: 'neutts' | 'pokka' = 'neutts'): string {
  let out = String(text || '');
  if (provider === 'neutts') {
    out = out.replace(/\bPDF\b/gi, ' P D F ');
    out = out.replace(/\biPad\b/gi, ' 艾派德 ');
    out = out.replace(/\bAPI\s*地址/g, 'API，地址');
    out = out.replace(/折过的(那一页|书页|纸张|纸)/g, '哲过的$1');
  }
  return out.replace(/[ \t]{2,}/g, ' ').trim();
}

/**
 * 按段落 / 句子 / 短句切分，保证每段不超过 maxLength 个字符。
 * 参考 Sip neutts.rs::segments 的 72 字硬上限与句读优先策略。
 */
export function splitSpeechSegments(text: string, maxLength = 72): string[] {
  const limit = Math.max(8, maxLength);
  const result: string[] = [];
  const segmenter = typeof Intl !== 'undefined' && 'Segmenter' in Intl
    ? new Intl.Segmenter('zh-CN', { granularity: 'sentence' })
    : null;

  for (const paragraph of String(text || '').split(/\n+/)) {
    const trimmed = paragraph.trim();
    if (!trimmed) continue;
    const sentences = segmenter
      ? Array.from(segmenter.segment(trimmed), s => s.segment)
      : trimmed.split(/(?<=[。！？!?；;])|(?<=\.)(?!\d)/u);

    for (const sentence of sentences) {
      let rest = sentence;
      while (rest.length > 0) {
        const cut = rest.length <= limit ? rest.length : findCut(rest, limit);
        const piece = rest.slice(0, cut).replace(/\s+/g, ' ').trim();
        if (piece && WORD.test(piece)) result.push(piece);
        rest = rest.slice(cut);
      }
    }
  }
  return result;
}

/** 优先在标点或空白处断开，避免拆开代理对（emoji 等）。 */
function findCut(text: string, limit: number): number {
  let cut = limit;
  for (let i = limit; i >= Math.floor(limit * 0.6); i--) {
    if (/[。！？!?；;，,、. \t]/.test(text[i - 1])) {
      cut = i;
      break;
    }
  }
  if (cut > 0 && /[\uD800-\uDBFF]/.test(text[cut - 1])) cut--;
  return Math.max(1, cut);
}

export interface WavInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  pcm: Buffer;
}

/** 解析 16-bit PCM WAV，跳过 fmt 之前的额外 chunk；非 WAV 或空音频返回 null。 */
export function parseWav(buf: Buffer): WavInfo | null {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    return null;
  }
  let pos = 12;
  let audioFormat = 0;
  let sampleRate = 0;
  let channels = 0;
  let bitsPerSample = 0;
  let fmtFound = false;
  let pcm: Buffer | null = null;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    pos += 8;
    if (id === 'fmt ' && size >= 16 && pos + 16 <= buf.length) {
      audioFormat = buf.readUInt16LE(pos);
      channels = buf.readUInt16LE(pos + 2);
      sampleRate = buf.readUInt32LE(pos + 4);
      bitsPerSample = buf.readUInt16LE(pos + 14);
      fmtFound = true;
    } else if (id === 'data') {
      if (size <= 0 || pos + size > buf.length) return null;
      pcm = buf.subarray(pos, pos + size);
    }
    const next = pos + size + (size % 2);
    if (next <= pos) break;
    pos = next;
  }
  if (!fmtFound || audioFormat !== 1 || !pcm || pcm.length === 0) return null;
  if (!sampleRate || !channels || bitsPerSample !== 16) return null;
  return { sampleRate, channels, bitsPerSample, pcm };
}

/** 生成 16-bit PCM WAV 头。 */
export function buildWavHeader(pcmLength: number, sampleRate = 24000, channels = 1): Buffer {
  const bits = 16;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcmLength, 4);
  header.write('WAVEfmt ', 8, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * (bits / 8), 28);
  header.writeUInt16LE(channels * (bits / 8), 32);
  header.writeUInt16LE(bits, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcmLength, 40);
  return header;
}

export function buildWav(pcm: Buffer, sampleRate = 24000, channels = 1): Buffer {
  return Buffer.concat([buildWavHeader(pcm.length, sampleRate, channels), pcm]);
}

/** 从 WAV 头读取时长（秒）；不可解析时返回 0。 */
export function wavDurationSeconds(buf: Buffer): number {
  const info = parseWav(buf);
  if (!info) return 0;
  return info.pcm.length / (info.sampleRate * info.channels * 2);
}

/**
 * 拼接多个 16-bit 单声道 PCM 片段：片段间插入静音停顿，首尾做淡入淡出，
 * 避免分段合成产生咔哒声（参考 Sip pokka.rs 的 2400 采样停顿与 120 采样淡变）。
 */
export function concatPcm(
  chunks: Buffer[],
  opts: { sampleRate?: number; pauseSamples?: number; fadeSamples?: number } = {}
): Buffer {
  const sampleRate = opts.sampleRate ?? 24000;
  const pauseSamples = opts.pauseSamples ?? Math.round(sampleRate * 0.1);
  const fadeSamples = opts.fadeSamples ?? Math.min(120, Math.round(sampleRate * 0.005));
  const parts: Buffer[] = [];
  const silence = Buffer.alloc(pauseSamples * 2);
  let pushed = false;

  for (const chunk of chunks) {
    const pcm = Buffer.from(chunk);
    const frames = Math.floor(pcm.length / 2);
    if (frames === 0) continue;
    if (pushed) parts.push(silence);
    const fade = Math.min(fadeSamples, Math.floor(frames / 2));
    for (let f = 0; f < fade; f++) {
      const gain = (f + 1) / (fade + 1);
      const first = Math.round(pcm.readInt16LE(f * 2) * gain);
      const last = Math.round(pcm.readInt16LE((frames - 1 - f) * 2) * gain);
      pcm.writeInt16LE(first, f * 2);
      pcm.writeInt16LE(last, (frames - 1 - f) * 2);
    }
    parts.push(pcm);
    pushed = true;
  }
  return Buffer.concat(parts);
}

/** 清洗 + 受控替换 + 分句，得到可直接送本地引擎的朗读片段。 */
export function prepareSpeechSegments(
  markdown: string,
  maxLength = 72,
  provider: 'neutts' | 'pokka' = 'neutts'
): string[] {
  return splitSpeechSegments(applyPronunciation(cleanSpeechText(markdown), provider), maxLength);
}
