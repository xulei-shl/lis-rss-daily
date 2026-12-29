/** 本地 TTS 统一契约：输入文本与音色，输出 16-bit PCM WAV。 */

export type TtsProvider = 'neutts' | 'pokka';

export interface TtsRequest {
  text: string;
  voice: string;
  model: string;
  engine: string;
  provider: TtsProvider;
  language: string;
  seed?: number;
  temperature?: number;
  /** 单句切分上限，默认 72 字 */
  maxLength?: number;
}

export interface TtsResult {
  path: string;
  seconds: number;
  cached: boolean;
}

export interface TtsWorkerRequest {
  provider: TtsProvider;
  modelDir: string;
  voice: string;
  language: string;
  backend: string;
  threads: number;
  seed: number;
  temperature: number;
  segments: string[];
  outDir: string;
  resultFile: string;
}

export interface TtsWorkerResponse {
  ok: boolean;
  provider?: TtsProvider;
  sampleRate?: number;
  files?: string[];
  error?: string;
}

/** 模型或本地推理运行时尚未准备好；提示用户运行 npm run tts:setup。 */
export class TtsEngineNotReadyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TtsEngineNotReadyError';
  }
}
