#!/usr/bin/env python3
"""
PDF 归档/清理模块。

职责：
1. 每日 cron 的 3 篇文献：LIS-RSS 数据库提交成功后，把工作 PDF 原子移动到
   pdf_staging/daily/<YYYY-MM-DD>/<article_id>.pdf，供 LIS-WIKI 同步脚本消费。
2. 手动/API 触发的总结：LIS-RSS 数据库提交成功后，把工作 PDF 原子移动到
   pdf_staging/api/<YYYY-MM-DD>/<article_id>.pdf（LIS-WIKI 收件箱）；同步脚本
   按白名单策略决定入库或自动清理。没有关联文献、未成功写库或显式指定 manual 时
   仍直接删除工作 PDF。

注意：
- 这里只负责“移动到暂存区”，不负责写 LIS-WIKI 数据库，也不负责复制到 wiki PDF 根目录。
- 真正的“剪切到 LIS-WIKI”由 scripts/lis-wiki/sync_to_wiki.py 完成：
  复制 -> 校验 -> 落盘 -> DB 提交 -> 删除暂存文件。
- 同一文章在同一暂存区只保留最新一份 PDF，避免旧版本在后续同步覆盖新版本。
"""

import errno
import os
import re
import shutil
import uuid
from datetime import date
from pathlib import Path
from typing import Dict, Optional

from utils.project_root import PROJECT_ROOT


# 进入 LIS-WIKI 流转的暂存区子目录；其余 source 一律视为清理
STAGING_SOURCE_DIRS = ("daily", "api")


def safe_article_id(article_id) -> str:
    """把 article_id 转成安全的文件名片段；数据库 article_id 不受影响。"""
    value = re.sub(r'[\\/:*?"<>|\s]+', "_", str(article_id).strip())
    value = value.strip("._")
    return value or "unknown"


def _normalize_date(date_str: Optional[str]) -> str:
    """优先使用调用方传入的日期，非法时回退到当天。"""
    if date_str:
        try:
            return date.fromisoformat(str(date_str).strip()).isoformat()
        except ValueError:
            pass
    return date.today().isoformat()


def _archive_root(config: Dict) -> Optional[Path]:
    storage = config.get("storage", {}) or {}
    if not storage.get("archive_enabled", True):
        return None
    root = Path(storage.get("archive_root", "pdf_staging"))
    if not root.is_absolute():
        root = PROJECT_ROOT / root
    return root


def _atomic_move(src: Path, dest: Path) -> None:
    """
    原子移动。同文件系统直接 os.replace；跨文件系统时复制到临时文件后替换。
    目标已存在时会被原子覆盖。
    """
    dest.parent.mkdir(parents=True, exist_ok=True)
    if src.resolve() == dest.resolve():
        return

    tmp = dest.parent / f".{dest.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp"
    try:
        try:
            os.replace(src, dest)
            return
        except OSError as exc:
            if exc.errno != errno.EXDEV:
                raise

        shutil.copy2(src, tmp)
        if tmp.stat().st_size <= 0:
            raise ValueError("归档文件大小为 0")
        os.replace(tmp, dest)
        src.unlink()
    finally:
        if tmp.exists():
            tmp.unlink(missing_ok=True)


def _purge_stale_copies(root: Path, source: str, filename: str, keep: Path) -> None:
    """
    清理同一暂存区下同一文章的历史副本，只保留本次归档的最新文件。

    同步脚本按“日期最新优先”建立索引；如果旧日期目录里残留同 ID 文件，
    在新文件被消费后旧文件会在后续运行中再次被扫到，可能用旧 PDF 覆盖 wiki 里的新版本。
    """
    base = root / source
    try:
        if not base.is_dir():
            return
        keep_resolved = keep.resolve()
        for date_dir in base.iterdir():
            if not date_dir.is_dir():
                continue
            stale = date_dir / filename
            try:
                if not stale.is_file() or stale.resolve() == keep_resolved:
                    continue
                stale.unlink()
                print(f"[归档] 已清理同文章旧暂存副本: {stale}")
            except OSError as exc:
                print(f"[警告] 清理旧暂存副本失败: {stale}: {exc}")
    except OSError as exc:
        # 清理旧副本只是优化，失败不影响本次归档结果
        print(f"[警告] 扫描旧暂存副本失败: {base}: {exc}")


def finalize_pdf(
    pdf_path: str,
    article_id: int,
    date_str: Optional[str],
    source: str,
    config: Dict,
) -> Optional[Path]:
    """
    摘要成功后处理工作 PDF。

    Args:
        pdf_path: 已下载并验证通过的 PDF 路径
        article_id: 上游 articles.id；<=0 表示没有关联文献
        date_str: 每日工作目录名（YYYY-MM-DD）
        source: "daily" 进入每日同步暂存区；"api" 进入 API/LIS-WIKI 收件箱；
            "manual" 或其他值直接删除
        config: config.yaml 配置字典

    Returns:
        归档后的路径；删除或失败时返回 None。
    """
    src = Path(pdf_path)
    if not src.exists():
        print(f"[归档] PDF 不存在，跳过: {src}")
        return None

    article_key = str(article_id).strip() if article_id is not None else ""

    # 没有 article_id 的手动总结无法关联到 wiki 文献，保持原有清理行为
    if not article_key or article_key == "0":
        try:
            src.unlink()
            print(f"[清理] 已删除无关联文献的 PDF: {src}")
        except OSError as exc:
            print(f"[警告] 删除 PDF 失败: {src}: {exc}")
        return None

    if source not in STAGING_SOURCE_DIRS:
        try:
            src.unlink()
            print(f"[清理] 该来源 PDF 不进入 LIS-WIKI 暂存区，已删除: {src}")
        except OSError as exc:
            print(f"[警告] 删除 PDF 失败: {src}: {exc}")
        return None

    root = _archive_root(config)
    if root is None:
        try:
            src.unlink()
            print(f"[清理] 归档功能未启用，已删除 PDF: {src}")
        except OSError as exc:
            print(f"[警告] 删除 PDF 失败: {src}: {exc}")
        return None

    filename = f"{safe_article_id(article_key)}.pdf"
    target_dir = root / source / _normalize_date(date_str)
    target = target_dir / filename

    try:
        _atomic_move(src, target)
        _purge_stale_copies(root, source, filename, target)
        label = "LIS-WIKI 收件箱(api)" if source == "api" else "LIS-WIKI 暂存区(daily)"
        print(f"[归档] PDF 已移入 {label}: {target}")
        return target
    except Exception as exc:
        # 归档失败时不删除 PDF，避免丢文件；摘要流程继续成功。
        print(f"[错误] PDF 归档失败，文件保留在工作目录: {src}: {exc}")
        return None
