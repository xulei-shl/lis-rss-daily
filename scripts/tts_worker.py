#!/usr/bin/env python3
"""lis-rss 本地 TTS 推理 worker。

由 Node 通过 stdin 传入一次合成任务，模型只加载一次，逐段推理后把每段 WAV 写入 outDir，
结果 JSON 写入 resultFile。stdout 全部重定向到 stderr，避免模型运行库日志污染协议。

支持：
- neutts: NeuTTS Mini 1（官方 neutts 2.0.1 本地运行时，模型目录只需两个 GGUF）
- pokka:  Pokka Mini（官方 pokka-tts 1.2.0 本地运行时 + pokka-mini-web 资源目录）
"""

from __future__ import annotations

import contextlib
import json
import os
import sys
import traceback
import warnings
import wave
from pathlib import Path

os.environ.setdefault("NEUTTS_TELEMETRY", "0")
os.environ.setdefault("DO_NOT_TRACK", "1")
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("PYTHONUTF8", "1")

SAMPLE_RATE = 24000


def detect_language(text: str, default: str) -> str:
    if any("\u3400" <= ch <= "\u9fff" for ch in text):
        return "zh"
    if any("\u3040" <= ch <= "\u30ff" for ch in text):
        return "ja"
    if any("\uac00" <= ch <= "\ud7af" for ch in text):
        return "ko"
    if any("a" <= ch.lower() <= "z" for ch in text):
        return "en"
    return default


def write_wav(path: Path, samples) -> None:
    import numpy as np

    arr = np.asarray(samples, dtype=np.float32).reshape(-1)
    if arr.size == 0:
        raise RuntimeError("模型返回了空音频")
    if not np.all(np.isfinite(arr)):
        arr = np.nan_to_num(arr, nan=0.0, posinf=1.0, neginf=-1.0)
    arr = np.clip(arr, -1.0, 1.0)
    pcm = (arr * 32767.0).round().astype("<i2")
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SAMPLE_RATE)
        w.writeframes(pcm.tobytes())


NEUTTS_ZH_VOICES = {"wei", "mei", "hao"}
NEUTTS_EN_VOICES = {"amelia", "oscar"}
POKKA_PRESETS = {"zh", "en-us-f", "en-us-m", "en-gb-f"}


def neutts_voice(lang: str, voice: str) -> str | None:
    voice = (voice or "").strip()
    if lang == "en":
        if voice in NEUTTS_EN_VOICES:
            return voice
        return "amelia" if voice == "mei" else "oscar"
    if lang == "zh":
        if voice in NEUTTS_ZH_VOICES:
            return voice
        return "wei"
    return voice or None


def pokka_voice(lang: str, voice: str) -> str | None:
    voice = (voice or "").strip()
    if voice in POKKA_PRESETS:
        return voice
    if voice and voice != "auto":
        return voice
    if lang == "en":
        return "en-us-f"
    if lang == "zh":
        return "zh"
    return lang


def synth_neutts(req: dict, segments: list[str], out_dir: Path, default_lang: str) -> list[str]:
    from neutts import NeuTTSMini

    tts = NeuTTSMini(
        backbone_repo=str(req["modelDir"]),
        language=default_lang,
        seed=int(req.get("seed", 42)),
        n_threads=int(req.get("threads", 0)),
        neural_engine="off",
        watermark=False,
        telemetry=False,
    )
    files: list[str] = []
    for index, segment in enumerate(segments):
        lang = detect_language(segment, default_lang)
        speaker = neutts_voice(lang, str(req.get("voice", "")))
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            audio = tts.infer(segment, speaker=speaker, language=lang)
        for warning in caught:
            if "30 s limit" in str(warning.message) or "stopped at" in str(warning.message):
                raise RuntimeError("NeuTTS 单段音频达到 30 秒上限，文本未读完：" + str(warning.message))
        target = out_dir / f"seg-{index:04d}.wav"
        write_wav(target, audio)
        files.append(str(target))
    return files


def synth_pokka(req: dict, segments: list[str], out_dir: Path, default_lang: str) -> list[str]:
    from pokka import PokkaTTS

    tts = PokkaTTS.from_pretrained(
        str(req["modelDir"]),
        variant="mini",
        backend=str(req.get("backend", "cpu")),
    )
    files: list[str] = []
    temperature = float(req.get("temperature", 0.25))
    for index, segment in enumerate(segments):
        lang = detect_language(segment, default_lang)
        voice = pokka_voice(lang, str(req.get("voice", "")))
        audio, _info = tts.generate(
            segment,
            lang=lang,
            voice=voice,
            temp=temperature,
            max_pause_seconds=0.6,
        )
        target = out_dir / f"seg-{index:04d}.wav"
        write_wav(target, audio)
        files.append(str(target))
    return files


def write_result(path: Path, payload: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")


def run() -> int:
    raw = sys.stdin.buffer.read().decode("utf-8")
    req = json.loads(raw)
    result_file = Path(req["resultFile"])
    try:
        out_dir = Path(req["outDir"])
        out_dir.mkdir(parents=True, exist_ok=True)

        segments = [str(s).strip() for s in req.get("segments", []) if str(s).strip()]
        if not segments:
            raise ValueError("没有可朗读的文本片段")

        provider = str(req.get("provider", "neutts")).lower()
        default_lang = str(req.get("language") or "zh").split("-")[0].lower() or "zh"

        with contextlib.redirect_stdout(sys.stderr):
            if provider == "neutts":
                files = synth_neutts(req, segments, out_dir, default_lang)
            elif provider == "pokka":
                files = synth_pokka(req, segments, out_dir, default_lang)
            else:
                raise ValueError(f"不支持的本地 TTS 模型：{provider}")

        write_result(result_file, {
            "ok": True,
            "provider": provider,
            "sampleRate": SAMPLE_RATE,
            "files": files,
        })
        return 0
    except BaseException as error:
        traceback.print_exc(file=sys.stderr)
        try:
            write_result(result_file, {"ok": False, "error": str(error)})
        except Exception:
            pass
        return 1


if __name__ == "__main__":
    raise SystemExit(run())
