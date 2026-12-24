#!/usr/bin/env python3
"""
LIS-WIKI -> LIS-RSS 概念层只读投影同步脚本

职责：
1. 以只读方式打开 LIS-WIKI 的 lis_wiki.db，提取 active 概念、概念提及、
   带已验证引文（quote_verified = 1）的关系边与证据，以及最近一次成功同步任务；
2. 将 merged 概念上的残留提及沿 merged_into_id 归并到 active 目标（不丢弃）；
3. 通过源库指纹保持幂等，在一个事务内全量原子替换 rss-tracker.db 中的
   cluster_wiki_* 投影表；失败整体回滚，保留上一版投影；
4. --dry-run 只读打印对账统计，不写入目标库，不创建锁文件。

配置沿用 scripts/lis-wiki/.env：
- WIKI_DB_PATH：LIS-WIKI 源库（只读）
- LIS_RSS_DB_PATH：LIS-RSS 目标库（写入投影表）
- SYNC_FROM_WIKI_ENABLED：总开关，默认 true

设计见 docs/prd/主题综述导读-是否撰写Wiki短文分析与升级建议.md §4.4。
本脚本只写 rss-tracker.db 的 cluster_wiki_* 表，不写 lis_wiki.db 任何表。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import logging
import os
import sqlite3
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

PROJECT_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_ENV_FILE = Path(__file__).resolve().parent / ".env"
DEFAULT_LOCK_FILE = Path(__file__).resolve().parent / ".sync-from-wiki.lock"

# 投影逻辑版本：输出结构或取值规则变化时递增，使旧指纹失效并触发重写。
PROJECTION_VERSION = 2

REQUIRED_SOURCE_TABLES = {
    "concepts",
    "concept_mentions",
    "concept_relations",
    "concept_relation_evidences",
}
REQUIRED_TARGET_TABLES = (
    "cluster_wiki_concepts",
    "cluster_wiki_mentions",
    "cluster_wiki_relations",
    "cluster_wiki_relation_evidences",
    "cluster_wiki_sync_meta",
)

log = logging.getLogger("lis-wiki-projection")


class SyncError(RuntimeError):
    """配置错误或数据契约错误，需要显式失败而非静默跳过。"""


@dataclass(frozen=True)
class SyncConfig:
    wiki_db: Path
    rss_db: Path
    enabled: bool = True
    lock_file: Path = DEFAULT_LOCK_FILE
    pipeline_lock: Optional[Path] = None

    @classmethod
    def from_env(cls) -> "SyncConfig":
        def path_env(name: str, default: Path) -> Path:
            raw = os.getenv(name)
            return (Path(raw).expanduser() if raw else default).resolve()

        wiki_db = path_env("WIKI_DB_PATH", Path("/opt/lis-wiki/data/lis_wiki.db"))
        return cls(
            wiki_db=wiki_db,
            rss_db=path_env("LIS_RSS_DB_PATH", PROJECT_ROOT / "data" / "rss-tracker.db"),
            enabled=_bool_env("SYNC_FROM_WIKI_ENABLED", True),
            lock_file=path_env("SYNC_FROM_WIKI_LOCK_PATH", DEFAULT_LOCK_FILE),
            pipeline_lock=path_env(
                "WIKI_PIPELINE_LOCK_PATH", wiki_db.parent / ".pipeline.lock"
            ),
        )


@dataclass(frozen=True)
class ActiveConcept:
    concept_id: str
    slug: str
    canonical_name: str
    short_definition: str
    category: Optional[str]
    global_mention_count: int
    updated_at: Optional[str]


@dataclass(frozen=True)
class WikiSnapshot:
    concepts: List[ActiveConcept]
    mentions: List[Tuple[str, int]]
    relations: List[Tuple[str, str, str, str, Optional[str]]]
    evidences: List[Tuple[str, int, str]]
    mention_articles: Dict[str, Set[int]]
    fingerprint: str
    source_stats: Dict[str, Any]
    running_sync_job_id: Optional[int] = None


def _bool_env(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    return raw.strip().lower() not in {"0", "false", "no", "off"}


def load_env_file(path: Path) -> None:
    """加载简单 KEY=VALUE 格式的 .env；已存在的环境变量优先。"""
    if not path.is_file():
        return
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        if "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in {"'", '"'}:
            value = value[1:-1]
        if key:
            os.environ.setdefault(key, value)


def validate_config(cfg: SyncConfig) -> None:
    if not cfg.wiki_db.is_file():
        raise SyncError(f"LIS-WIKI 数据库不存在: {cfg.wiki_db}")
    if not cfg.rss_db.is_file():
        raise SyncError(f"LIS-RSS 数据库不存在: {cfg.rss_db}")


def connect_source(path: Path) -> sqlite3.Connection:
    """只读打开源库；写入会被 SQLite 直接拒绝。"""
    conn = sqlite3.connect(
        f"{path.resolve().as_uri()}?mode=ro", uri=True, timeout=5, isolation_level=None
    )
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA query_only = ON")
    conn.execute("PRAGMA busy_timeout = 5000")
    return conn


def connect_target(path: Path, *, readonly: bool) -> sqlite3.Connection:
    if readonly:
        conn = sqlite3.connect(
            f"{path.resolve().as_uri()}?mode=ro", uri=True, timeout=5, isolation_level=None
        )
        conn.execute("PRAGMA query_only = ON")
    else:
        conn = sqlite3.connect(str(path), timeout=5, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 5000")
    return conn


def _table_names(conn: sqlite3.Connection) -> Set[str]:
    rows = conn.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table'"
    ).fetchall()
    return {str(row[0]) for row in rows}


def _parse_article_id(raw: object) -> int:
    if isinstance(raw, bool):
        raise SyncError(f"非法 article_id: {raw!r}")
    if isinstance(raw, int):
        value = raw
    else:
        text = str(raw).strip()
        try:
            value = int(text)
        except ValueError as exc:
            raise SyncError(f"非法 article_id: {raw!r}") from exc
    if value <= 0:
        raise SyncError(f"非法 article_id: {raw!r}")
    return value


def _resolve_active_concept(
    concept_id: str, concept_info: Dict[str, Dict[str, Optional[str]]]
) -> str:
    """沿 merged_into_id 解析到 active 目标；缺失/非 active/成环均显式报错。"""
    current = concept_id
    seen: Set[str] = set()
    while True:
        entry = concept_info.get(current)
        if entry is None:
            raise SyncError(f"引用了不存在的概念: {current}")
        if entry["status"] == "active":
            return current
        if current in seen:
            raise SyncError(f"概念合并链成环: {concept_id}")
        seen.add(current)
        nxt = entry.get("merged_into_id")
        if not nxt:
            raise SyncError(f"merged 概念缺少 merged_into_id: {current}")
        current = nxt


def _max_column(conn: sqlite3.Connection, table: str, column: str) -> Optional[str]:
    row = conn.execute(f"SELECT MAX({column}) AS v FROM {table}").fetchone()
    return None if row is None or row["v"] is None else str(row["v"])


def load_wiki_snapshot(conn: sqlite3.Connection) -> WikiSnapshot:
    tables = _table_names(conn)
    missing = sorted(REQUIRED_SOURCE_TABLES - tables)
    if missing:
        raise SyncError(f"LIS-WIKI 源库缺少必需表: {', '.join(missing)}")

    conn.execute("BEGIN")
    try:
        concept_rows = conn.execute(
            """
            SELECT id, slug, canonical_name, short_definition, category,
                   mention_count, status, merged_into_id, updated_at
              FROM concepts
            """
        ).fetchall()
        concept_info: Dict[str, Dict[str, Optional[str]]] = {}
        active_concept_drafts: List[Dict[str, Any]] = []
        raw_mention_counts: Dict[str, int] = {}
        for row in concept_rows:
            cid = str(row["id"])
            status = str(row["status"] or "")
            merged_into = (
                str(row["merged_into_id"])
                if row["merged_into_id"] is not None
                else None
            )
            concept_info[cid] = {"status": status, "merged_into_id": merged_into}
            if status == "active":
                category_raw = row["category"]
                category = None
                if category_raw is not None and str(category_raw).strip():
                    category = str(category_raw).strip()
                raw_mention_counts[cid] = int(row["mention_count"] or 0)
                active_concept_drafts.append(
                    {
                        "concept_id": cid,
                        "slug": str(row["slug"] or ""),
                        "canonical_name": str(row["canonical_name"] or ""),
                        "short_definition": str(row["short_definition"] or ""),
                        "category": category,
                        "updated_at": (
                            str(row["updated_at"])
                            if row["updated_at"] is not None
                            else None
                        ),
                    }
                )
        active_ids = {str(item["concept_id"]) for item in active_concept_drafts}

        raw_active_pairs: Set[Tuple[str, int]] = set()
        mapped_pairs: Set[Tuple[str, int]] = set()
        mention_rows = 0
        merged_mention_rows = 0
        for row in conn.execute("SELECT concept_id, article_id FROM concept_mentions"):
            mention_rows += 1
            cid = str(row["concept_id"])
            aid = _parse_article_id(row["article_id"])
            target = _resolve_active_concept(cid, concept_info)
            if cid not in active_ids:
                merged_mention_rows += 1
            else:
                raw_active_pairs.add((cid, aid))
            mapped_pairs.add((target, aid))
        mentions = sorted(mapped_pairs)
        mention_articles: Dict[str, Set[int]] = {}
        for cid, aid in mentions:
            mention_articles.setdefault(cid, set()).add(aid)

        # global_mention_count 统一使用映射后全库 distinct article 数，避免
        # 本地篇数 > 全库篇数或单篇概念映射后 >=2 却永远进不了连接层。
        active_concepts: List[ActiveConcept] = []
        wiki_mismatch = 0
        wiki_upgraded = 0
        for draft in sorted(active_concept_drafts, key=lambda item: str(item["concept_id"])):
            cid = str(draft["concept_id"])
            mapped_count = len(mention_articles.get(cid, set()))
            wiki_count = raw_mention_counts.get(cid, 0)
            if wiki_count != mapped_count:
                wiki_mismatch += 1
            if wiki_count < 2 <= mapped_count:
                wiki_upgraded += 1
            active_concepts.append(
                ActiveConcept(
                    concept_id=cid,
                    slug=str(draft["slug"]),
                    canonical_name=str(draft["canonical_name"]),
                    short_definition=str(draft["short_definition"]),
                    category=draft["category"],
                    global_mention_count=mapped_count,
                    updated_at=draft["updated_at"],
                )
            )

        total_relations = int(
            conn.execute("SELECT COUNT(*) FROM concept_relations").fetchone()[0]
        )
        total_evidences = int(
            conn.execute(
                "SELECT COUNT(*) FROM concept_relation_evidences"
            ).fetchone()[0]
        )
        edge_rows = conn.execute(
            """
            SELECT edge_id, source_concept_id, target_concept_id, relation_type, updated_at
              FROM concept_relations
            """
        ).fetchall()
        edges_by_id: Dict[str, sqlite3.Row] = {
            str(row["edge_id"]): row for row in edge_rows
        }
        evidence_rows = conn.execute(
            """
            SELECT edge_id, article_id, quote
              FROM concept_relation_evidences
             WHERE quote_verified = 1
             ORDER BY id ASC
            """
        ).fetchall()
        verified_edge_ids: Set[str] = set()
        evidence_keys: Set[Tuple[str, int, str]] = set()
        evidences: List[Tuple[str, int, str]] = []
        duplicate_evidences = 0
        verified_rows_raw = 0
        for row in evidence_rows:
            verified_rows_raw += 1
            edge_id = str(row["edge_id"])
            if edge_id not in edges_by_id:
                raise SyncError(f"已验证证据引用了不存在的关系边: {edge_id}")
            aid = _parse_article_id(row["article_id"])
            quote = "" if row["quote"] is None else str(row["quote"])
            key = (edge_id, aid, quote)
            if key in evidence_keys:
                duplicate_evidences += 1
                continue
            evidence_keys.add(key)
            verified_edge_ids.add(edge_id)
            evidences.append(key)

        relations: List[Tuple[str, str, str, str, Optional[str]]] = []
        mapped_endpoint_edges = 0
        for edge_id in sorted(verified_edge_ids):
            row = edges_by_id[edge_id]
            source_raw = str(row["source_concept_id"])
            target_raw = str(row["target_concept_id"])
            source = _resolve_active_concept(source_raw, concept_info)
            target = _resolve_active_concept(target_raw, concept_info)
            if source != source_raw or target != target_raw:
                mapped_endpoint_edges += 1
            relations.append(
                (
                    edge_id,
                    source,
                    target,
                    str(row["relation_type"] or ""),
                    None if row["updated_at"] is None else str(row["updated_at"]),
                )
            )

        schema_version: Optional[str] = None
        if "schema_migrations" in tables:
            row = conn.execute(
                """
                SELECT version FROM schema_migrations
                 ORDER BY applied_at DESC, version DESC LIMIT 1
                """
            ).fetchone()
            if row is not None:
                schema_version = str(row["version"])

        sync_job_id: Optional[int] = None
        sync_job_finished_at: Optional[str] = None
        running_sync_job_id: Optional[int] = None
        if "sync_jobs" in tables:
            row = conn.execute(
                """
                SELECT id, finished_at FROM sync_jobs
                 WHERE lower(status) IN ('success', 'succeeded', 'completed', 'partial_failed')
                   AND finished_at IS NOT NULL
                 ORDER BY id DESC LIMIT 1
                """
            ).fetchone()
            if row is not None:
                sync_job_id = int(row["id"])
                sync_job_finished_at = str(row["finished_at"])
            running_row = conn.execute(
                """
                SELECT id FROM sync_jobs
                 WHERE finished_at IS NULL
                   AND lower(status) NOT IN ('failed', 'cancelled', 'canceled')
                 ORDER BY id DESC LIMIT 1
                """
            ).fetchone()
            if running_row is not None:
                running_sync_job_id = int(running_row["id"])

        def _content_sha(payload: Any) -> str:
            return hashlib.sha256(
                json.dumps(
                    payload,
                    ensure_ascii=False,
                    sort_keys=True,
                    separators=(",", ":"),
                ).encode("utf-8")
            ).hexdigest()

        # 指纹覆盖内容哈希：引文原地改写、slug/定义变化也能触发重写。
        concepts_content_sha = _content_sha(
            [
                (
                    item.concept_id,
                    item.slug,
                    item.canonical_name,
                    item.short_definition,
                    item.category,
                    item.global_mention_count,
                    item.updated_at,
                )
                for item in active_concepts
            ]
        )
        mentions_content_sha = _content_sha([[cid, aid] for cid, aid in mentions])
        relations_content_sha = _content_sha([list(item) for item in relations])
        evidences_content_sha = _content_sha(
            [[edge_id, aid, quote] for edge_id, aid, quote in evidences]
        )

        fingerprint_payload = {
            "projectionVersion": PROJECTION_VERSION,
            "schemaVersion": schema_version,
            "concepts": {
                "total": len(concept_rows),
                "active": len(active_concepts),
                "merged": len(concept_rows) - len(active_concepts),
                "maxUpdatedAt": _max_column(conn, "concepts", "updated_at"),
                "contentSha256": concepts_content_sha,
            },
            "mentions": {
                "rows": mention_rows,
                "distinctMappedPairs": len(mapped_pairs),
                "maxUpdatedAt": _max_column(conn, "concept_mentions", "updated_at"),
                "contentSha256": mentions_content_sha,
            },
            "relations": {
                "total": total_relations,
                "verifiedEdges": len(relations),
                "mappedEndpointEdges": mapped_endpoint_edges,
                "maxUpdatedAt": _max_column(conn, "concept_relations", "updated_at"),
                "contentSha256": relations_content_sha,
            },
            "evidences": {
                "total": total_evidences,
                "verifiedRows": verified_rows_raw,
                "distinctVerified": len(evidences),
                "maxCreatedAt": _max_column(
                    conn, "concept_relation_evidences", "created_at"
                ),
                "contentSha256": evidences_content_sha,
            },
            "lastSuccessJob": {
                "id": sync_job_id,
                "finishedAt": sync_job_finished_at,
            },
        }
        fingerprint = hashlib.sha256(
            json.dumps(
                fingerprint_payload,
                ensure_ascii=False,
                sort_keys=True,
                separators=(",", ":"),
            ).encode("utf-8")
        ).hexdigest()

        global_repeat = sum(
            1 for item in active_concepts if item.global_mention_count >= 2
        )
        wiki_reported_repeat = sum(
            1 for cid in active_ids if raw_mention_counts.get(cid, 0) >= 2
        )
        article_tasks_stats: Optional[Dict[str, Any]] = None
        if "article_tasks" in tables:
            try:
                task_rows = conn.execute(
                    """
                    SELECT COALESCE(status, 'unknown') AS status, COUNT(*) AS cnt
                      FROM article_tasks GROUP BY status
                    """
                ).fetchall()
                by_status = {str(r["status"]): int(r["cnt"]) for r in task_rows}
                article_tasks_stats = {
                    "total": sum(by_status.values()),
                    "byStatus": by_status,
                }
            except sqlite3.Error:
                article_tasks_stats = None

        warnings: List[str] = []
        verified_edge_set = {item[0] for item in relations}
        if any(cid not in active_ids for cid, _ in mentions):
            raise SyncError("投影提及包含非 active 概念")
        if any(cid not in active_ids for cid in mention_articles):
            raise SyncError("投影概念索引包含非 active 概念")
        if any(
            src not in active_ids or tgt not in active_ids
            for _, src, tgt, _, _ in relations
        ):
            raise SyncError("投影关系端点包含非 active 概念")
        if any(eid not in verified_edge_set for eid, _, _ in evidences):
            raise SyncError("投影证据引用了未投影的关系边")
        if wiki_mismatch:
            warnings.append(
                f"Wiki mention_count 与映射后 distinct 不一致: {wiki_mismatch} 个概念"
            )
        if wiki_upgraded:
            warnings.append(
                f"映射后跨过 2 篇门槛的单篇概念: {wiki_upgraded} 个"
            )
        if article_tasks_stats is None:
            warnings.append("源库缺少 article_tasks 表，跳过任务状态对账")

        source_stats: Dict[str, Any] = {
            "projectionVersion": PROJECTION_VERSION,
            "schemaVersion": schema_version,
            "activeConcepts": len(active_concepts),
            "mergedConcepts": len(concept_rows) - len(active_concepts),
            "globalRepeatConcepts": global_repeat,
            "wikiReportedRepeatConcepts": wiki_reported_repeat,
            "wikiMentionCountMismatches": wiki_mismatch,
            "wikiSmallMentionUpgraded": wiki_upgraded,
            "mentionRows": mention_rows,
            "activeDirectMentionPairs": len(raw_active_pairs),
            "mappedMentionPairs": len(mentions),
            "mergedMentionRows": merged_mention_rows,
            "recoveredMentionPairs": len(mapped_pairs - raw_active_pairs),
            "totalRelations": total_relations,
            "verifiedRelationEdges": len(relations),
            "mappedEndpointEdges": mapped_endpoint_edges,
            "totalRelationEvidences": total_evidences,
            "verifiedRelationEvidences": len(evidences),
            "verifiedEvidenceRows": verified_rows_raw,
            "duplicateVerifiedEvidencesDropped": duplicate_evidences,
            "syncJobId": sync_job_id,
            "wikiUpdatedAt": sync_job_finished_at,
            "runningSyncJobId": running_sync_job_id,
            "allConceptsMaxUpdatedAt": _max_column(conn, "concepts", "updated_at"),
            "articleTasks": article_tasks_stats,
            "checks": {"consistent": True, "warnings": warnings},
        }
        conn.execute("COMMIT")
        return WikiSnapshot(
            concepts=active_concepts,
            mentions=mentions,
            relations=relations,
            evidences=evidences,
            mention_articles=mention_articles,
            fingerprint=fingerprint,
            source_stats=source_stats,
            running_sync_job_id=running_sync_job_id,
        )
    except BaseException:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise


def _cluster_reconciliation(
    conn: sqlite3.Connection, snapshot: WikiSnapshot
) -> Optional[Dict[str, Any]]:
    """基于目标库 active set 计算覆盖对账；测试/最小库缺少表时返回 None。"""
    tables = _table_names(conn)
    if not {"cluster_topic_sets", "article_topic_links"} <= tables:
        return None
    row = conn.execute(
        """
        SELECT version FROM cluster_topic_sets
         WHERE status = 'active' ORDER BY version DESC LIMIT 1
        """
    ).fetchone()
    if row is None:
        return None
    version = int(row["version"])
    linked_articles = {
        int(r["article_id"])
        for r in conn.execute(
            "SELECT DISTINCT article_id FROM article_topic_links WHERE set_version = ?",
            (version,),
        )
    }
    covered_articles: Set[int] = set()
    corpus_concepts: Set[str] = set()
    for concept_id, articles in snapshot.mention_articles.items():
        inter = articles & linked_articles
        if inter:
            corpus_concepts.add(concept_id)
            covered_articles |= inter
    repeat_ids = {
        item.concept_id
        for item in snapshot.concepts
        if item.global_mention_count >= 2
    }
    linked_count = len(linked_articles)
    covered_count = len(covered_articles)
    return {
        "setVersion": version,
        "linkedArticles": linked_count,
        "coveredArticles": covered_count,
        "coveragePercent": round(covered_count * 100.0 / linked_count, 1)
        if linked_count
        else 0.0,
        "corpusConcepts": len(corpus_concepts),
        "corpusRepeatConcepts": len(corpus_concepts & repeat_ids),
    }


def _target_row_counts(conn: sqlite3.Connection) -> Dict[str, int]:
    return {
        "concepts": int(
            conn.execute("SELECT COUNT(*) FROM cluster_wiki_concepts").fetchone()[0]
        ),
        "mentions": int(
            conn.execute("SELECT COUNT(*) FROM cluster_wiki_mentions").fetchone()[0]
        ),
        "relations": int(
            conn.execute("SELECT COUNT(*) FROM cluster_wiki_relations").fetchone()[0]
        ),
        "evidences": int(
            conn.execute(
                "SELECT COUNT(*) FROM cluster_wiki_relation_evidences"
            ).fetchone()[0]
        ),
    }


def _expected_counts(snapshot: WikiSnapshot) -> Dict[str, int]:
    return {
        "concepts": len(snapshot.concepts),
        "mentions": len(snapshot.mentions),
        "relations": len(snapshot.relations),
        "evidences": len(snapshot.evidences),
    }


def _verify_written_counts(
    conn: sqlite3.Connection, expected: Dict[str, int]
) -> None:
    actual = _target_row_counts(conn)
    if actual != expected:
        raise SyncError(f"投影写入后行数不一致: expected={expected}, actual={actual}")


def _pipeline_lock_held(lock_path: Optional[Path]) -> bool:
    """探测 LIS-WIKI 流水线锁是否被占用。

    .pipeline.lock 是常驻文件，真实互斥由 OS 文件锁（flock / msvcrt.locking）保证；
    不能仅凭文件存在判断，否则锁释放后仍会永久跳过同步。
    """
    if lock_path is None or not lock_path.is_file():
        return False
    handle = None
    try:
        handle = open(lock_path, "r+b")
        handle.seek(0)
        if os.name == "nt":
            import msvcrt

            try:
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError:
                return True
            try:
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            except OSError:
                pass
            return False
        import fcntl

        try:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return True
        try:
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
        except OSError:
            pass
        return False
    except OSError:
        return False
    finally:
        if handle is not None:
            handle.close()


def _read_existing_meta(conn: sqlite3.Connection) -> Optional[sqlite3.Row]:
    if "cluster_wiki_sync_meta" not in _table_names(conn):
        return None
    columns = _sync_meta_columns(conn)
    extra = (
        ", last_attempt_at, last_error"
        if {"last_attempt_at", "last_error"} <= columns
        else ""
    )
    return conn.execute(
        f"""
        SELECT id, source_db_fingerprint, wiki_sync_job_id, wiki_updated_at,
               synced_at, stats_json, status{extra}
          FROM cluster_wiki_sync_meta WHERE id = 1
        """
    ).fetchone()


def _sync_meta_columns(conn: sqlite3.Connection) -> Set[str]:
    if "cluster_wiki_sync_meta" not in _table_names(conn):
        return set()
    return {
        str(row["name"])
        for row in conn.execute("PRAGMA table_info(cluster_wiki_sync_meta)")
    }


def mark_sync_failed(conn: sqlite3.Connection, error_message: str) -> None:
    """在独立事务中记录失败状态；不改动上一版投影行与 synced_at。"""
    columns = _sync_meta_columns(conn)
    if not columns:
        return
    message = str(error_message)[:1000]
    has_observability = {"last_attempt_at", "last_error"} <= columns
    conn.execute("BEGIN IMMEDIATE")
    try:
        existing = conn.execute(
            "SELECT id FROM cluster_wiki_sync_meta WHERE id = 1"
        ).fetchone()
        if existing is None:
            if has_observability:
                conn.execute(
                    """
                    INSERT INTO cluster_wiki_sync_meta
                        (id, source_db_fingerprint, wiki_sync_job_id, wiki_updated_at,
                         synced_at, stats_json, status, last_attempt_at, last_error)
                    VALUES (1, '', NULL, NULL, datetime('now', 'localtime'), '{}', 'failed',
                            datetime('now', 'localtime'), ?)
                    """,
                    (message,),
                )
            else:
                conn.execute(
                    """
                    INSERT INTO cluster_wiki_sync_meta
                        (id, source_db_fingerprint, wiki_sync_job_id, wiki_updated_at,
                         synced_at, stats_json, status)
                    VALUES (1, '', NULL, NULL, datetime('now', 'localtime'), '{}', 'failed')
                    """
                )
        else:
            if has_observability:
                conn.execute(
                    """
                    UPDATE cluster_wiki_sync_meta
                       SET status = 'failed',
                           last_attempt_at = datetime('now', 'localtime'),
                           last_error = ?
                     WHERE id = 1
                    """,
                    (message,),
                )
            else:
                conn.execute(
                    "UPDATE cluster_wiki_sync_meta SET status = 'failed' WHERE id = 1"
                )
        conn.execute("COMMIT")
    except BaseException:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise


def mark_sync_success_without_rewrite(conn: sqlite3.Connection) -> None:
    """指纹跳过也算一次成功尝试：刷新 last_attempt_at 并清除旧错误，不改 synced_at。"""
    columns = _sync_meta_columns(conn)
    if not {"last_attempt_at", "last_error"} <= columns:
        return
    conn.execute(
        """
        UPDATE cluster_wiki_sync_meta
           SET status = 'ok',
               last_attempt_at = datetime('now', 'localtime'),
               last_error = NULL
         WHERE id = 1
        """
    )


def replace_projection(
    conn: sqlite3.Connection, snapshot: WikiSnapshot, stats: Dict[str, Any]
) -> None:
    expected = _expected_counts(snapshot)
    stats_json = json.dumps(stats, ensure_ascii=False, sort_keys=True)
    conn.execute("BEGIN IMMEDIATE")
    try:
        conn.execute("DELETE FROM cluster_wiki_relation_evidences")
        conn.execute("DELETE FROM cluster_wiki_relations")
        conn.execute("DELETE FROM cluster_wiki_mentions")
        conn.execute("DELETE FROM cluster_wiki_concepts")
        conn.executemany(
            """
            INSERT INTO cluster_wiki_concepts
                (concept_id, slug, canonical_name, short_definition, category,
                 global_mention_count, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            [
                (
                    item.concept_id,
                    item.slug,
                    item.canonical_name,
                    item.short_definition,
                    item.category,
                    item.global_mention_count,
                    item.updated_at,
                )
                for item in snapshot.concepts
            ],
        )
        conn.executemany(
            "INSERT INTO cluster_wiki_mentions (concept_id, article_id) VALUES (?, ?)",
            snapshot.mentions,
        )
        conn.executemany(
            """
            INSERT INTO cluster_wiki_relations
                (edge_id, source_concept_id, target_concept_id, relation_type, updated_at)
            VALUES (?, ?, ?, ?, ?)
            """,
            snapshot.relations,
        )
        conn.executemany(
            """
            INSERT INTO cluster_wiki_relation_evidences (edge_id, article_id, quote)
            VALUES (?, ?, ?)
            """,
            snapshot.evidences,
        )
        meta_params = (
            snapshot.fingerprint,
            stats["source"].get("syncJobId"),
            stats["source"].get("wikiUpdatedAt"),
            stats_json,
        )
        if {"last_attempt_at", "last_error"} <= _sync_meta_columns(conn):
            conn.execute(
                """
                INSERT INTO cluster_wiki_sync_meta
                    (id, source_db_fingerprint, wiki_sync_job_id, wiki_updated_at,
                     synced_at, stats_json, status, last_attempt_at, last_error)
                VALUES (1, ?, ?, ?, datetime('now', 'localtime'), ?, 'ok',
                        datetime('now', 'localtime'), NULL)
                ON CONFLICT(id) DO UPDATE SET
                    source_db_fingerprint = excluded.source_db_fingerprint,
                    wiki_sync_job_id = excluded.wiki_sync_job_id,
                    wiki_updated_at = excluded.wiki_updated_at,
                    synced_at = excluded.synced_at,
                    stats_json = excluded.stats_json,
                    status = 'ok',
                    last_attempt_at = excluded.last_attempt_at,
                    last_error = NULL
                """,
                meta_params,
            )
        else:
            conn.execute(
                """
                INSERT INTO cluster_wiki_sync_meta
                    (id, source_db_fingerprint, wiki_sync_job_id, wiki_updated_at,
                     synced_at, stats_json, status)
                VALUES (1, ?, ?, ?, datetime('now', 'localtime'), ?, 'ok')
                ON CONFLICT(id) DO UPDATE SET
                    source_db_fingerprint = excluded.source_db_fingerprint,
                    wiki_sync_job_id = excluded.wiki_sync_job_id,
                    wiki_updated_at = excluded.wiki_updated_at,
                    synced_at = excluded.synced_at,
                    stats_json = excluded.stats_json,
                    status = 'ok'
                """,
                meta_params,
            )
        _verify_written_counts(conn, expected)
        conn.execute("COMMIT")
    except BaseException:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise


def sync_projection(
    cfg: SyncConfig, *, dry_run: bool = False, force: bool = False
) -> Dict[str, Any]:
    source = connect_source(cfg.wiki_db)
    try:
        snapshot = load_wiki_snapshot(source)
    finally:
        source.close()

    target = connect_target(cfg.rss_db, readonly=dry_run)
    try:
        tables = _table_names(target)
        missing_target = [
            name for name in REQUIRED_TARGET_TABLES if name not in tables
        ]
        existing_meta = _read_existing_meta(target)
        cluster_stats = _cluster_reconciliation(target, snapshot)
        stats: Dict[str, Any] = {
            "source": snapshot.source_stats,
            "cluster": cluster_stats,
            "fingerprint": snapshot.fingerprint,
        }
        pipeline_lock = cfg.pipeline_lock or (
            cfg.wiki_db.parent / ".pipeline.lock"
        )
        pipeline_lock_held = _pipeline_lock_held(pipeline_lock)
        pipeline_running = (
            snapshot.running_sync_job_id is not None or pipeline_lock_held
        )
        report: Dict[str, Any] = {
            "wikiDb": str(cfg.wiki_db),
            "rssDb": str(cfg.rss_db),
            "fingerprint": snapshot.fingerprint,
            "stats": stats,
            "written": False,
            "skipped": False,
            "skipReason": None,
            "missingTargetTables": missing_target,
            "pipelineInProgress": pipeline_running,
            "existingFingerprint": (
                str(existing_meta["source_db_fingerprint"])
                if existing_meta is not None
                else None
            ),
            "existingSyncedAt": (
                str(existing_meta["synced_at"])
                if existing_meta is not None
                else None
            ),
        }
        if dry_run:
            return report

        if missing_target:
            raise SyncError(
                "LIS-RSS 目标库缺少投影表（"
                + ", ".join(missing_target)
                + "），请先执行 sql/063_add_cluster_wiki_projection.sql 或 pnpm run db:migrate"
            )

        if pipeline_running:
            log.warning(
                "LIS-WIKI 流水线运行中（running_job=%s, lock=%s），跳过本次投影写入，保留上一版",
                snapshot.running_sync_job_id,
                pipeline_lock,
            )
            report["skipped"] = True
            report["skipReason"] = "pipeline_running"
            return report

        expected = _expected_counts(snapshot)
        if (
            not force
            and existing_meta is not None
            and str(existing_meta["status"]) == "ok"
            and str(existing_meta["source_db_fingerprint"]) == snapshot.fingerprint
        ):
            if _target_row_counts(target) == expected:
                mark_sync_success_without_rewrite(target)
                log.info("源库指纹未变且投影行数一致，跳过写入")
                report["skipped"] = True
                report["skipReason"] = "fingerprint_unchanged"
                return report
            log.warning("源库指纹一致但投影行数不一致，重新写入")

        try:
            replace_projection(target, snapshot, stats)
        except BaseException as exc:
            try:
                mark_sync_failed(target, str(exc))
            except sqlite3.Error as meta_exc:
                log.warning("记录投影同步失败状态失败: %s", meta_exc)
            raise
        report["written"] = True
        return report
    finally:
        target.close()


class SyncLock:
    """跨平台非阻塞文件锁（POSIX flock / Windows msvcrt.locking）。"""

    def __init__(self, path: Path):
        self.path = path
        self._handle: Optional[Any] = None

    def __enter__(self) -> "SyncLock":
        self.path.parent.mkdir(parents=True, exist_ok=True)
        handle = open(self.path, "a+b")
        try:
            handle.seek(0)
            if handle.read(1) == b"":
                handle.write(b"\x00")
                handle.flush()
            handle.seek(0)
            if os.name == "nt":
                import msvcrt

                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            handle.close()
            raise SyncError(
                f"另一个反向同步任务正在运行，无法获取锁: {self.path}"
            ) from exc
        self._handle = handle
        return self

    def __exit__(self, exc_type: object, exc: object, tb: object) -> None:
        handle = self._handle
        if handle is None:
            return
        try:
            if os.name == "nt":
                import msvcrt

                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl

                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
        finally:
            handle.close()
            self._handle = None


def log_report(report: Dict[str, Any], *, dry_run: bool) -> None:
    source = report["stats"]["source"]
    cluster = report["stats"].get("cluster")
    prefix = "dry-run 对账" if dry_run else "投影同步"
    log.info("%s | 源库=%s | 目标库=%s", prefix, report["wikiDb"], report["rssDb"])
    log.info(
        "概念: active=%d merged=%d global_repeat=%d (mapped; wiki_reported=%d mismatches=%d upgraded=%d)",
        source["activeConcepts"],
        source["mergedConcepts"],
        source["globalRepeatConcepts"],
        source.get("wikiReportedRepeatConcepts", 0),
        source.get("wikiMentionCountMismatches", 0),
        source.get("wikiSmallMentionUpgraded", 0),
    )
    log.info(
        "提及: rows=%d active_direct_pairs=%d mapped_pairs=%d merged_rows=%d recovered_pairs=%d",
        source["mentionRows"],
        source["activeDirectMentionPairs"],
        source["mappedMentionPairs"],
        source["mergedMentionRows"],
        source["recoveredMentionPairs"],
    )
    log.info(
        "关系: total=%d verified_edges=%d verified_evidences=%d (rows=%d duplicated=%d)",
        source["totalRelations"],
        source["verifiedRelationEdges"],
        source["verifiedRelationEvidences"],
        source["verifiedEvidenceRows"],
        source["duplicateVerifiedEvidencesDropped"],
    )
    log.info(
        "来源同步任务: job_id=%s finished_at=%s running_job=%s | schema=%s",
        source["syncJobId"],
        source["wikiUpdatedAt"],
        source.get("runningSyncJobId"),
        source["schemaVersion"],
    )
    tasks = source.get("articleTasks")
    if tasks is None:
        log.info("任务状态对账: 源库缺少 article_tasks，跳过")
    else:
        log.info(
            "任务状态对账: total=%d by_status=%s",
            tasks["total"],
            json.dumps(tasks["byStatus"], ensure_ascii=False, sort_keys=True),
        )
    checks = source.get("checks") or {}
    for warning in checks.get("warnings") or []:
        log.warning("对账提示: %s", warning)
    if report.get("pipelineInProgress"):
        if dry_run:
            log.info("源库流水线运行中；正式同步将跳过写入并保留上一版")
        else:
            log.warning("源库流水线运行中，本次写入将被跳过")
    if cluster is None:
        log.info("语料对账: 目标库缺少 cluster_topic_sets/article_topic_links，跳过")
    else:
        log.info(
            "语料对账: set_version=%d linked=%d covered=%d (%.1f%%) corpus_concepts=%d corpus_repeat=%d",
            cluster["setVersion"],
            cluster["linkedArticles"],
            cluster["coveredArticles"],
            cluster["coveragePercent"],
            cluster["corpusConcepts"],
            cluster["corpusRepeatConcepts"],
        )
    if report["missingTargetTables"]:
        log.warning(
            "目标库缺少投影表: %s", ", ".join(report["missingTargetTables"])
        )
    elif report["existingSyncedAt"]:
        log.info(
            "现有投影: synced_at=%s fingerprint=%s...",
            report["existingSyncedAt"],
            (report["existingFingerprint"] or "")[:12],
        )
    log.info("源库指纹: %s", report["fingerprint"])
    log.info(
        "对账统计 JSON: %s",
        json.dumps(report["stats"], ensure_ascii=False, sort_keys=True),
    )
    if dry_run:
        log.info("dry-run 完成：未写入目标库，未创建锁文件")
    elif report["skipped"]:
        if report.get("skipReason") == "pipeline_running":
            log.info("同步跳过：LIS-WIKI 流水线运行中，保留上一版投影")
        else:
            log.info("同步跳过：源库未变化且投影一致")
    elif report["written"]:
        log.info("同步完成：投影表已原子替换")


def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="LIS-WIKI -> LIS-RSS 概念层只读投影同步"
    )
    parser.add_argument(
        "--dry-run", action="store_true", help="只读计算并打印对账统计，不写入目标库"
    )
    parser.add_argument(
        "--force", action="store_true", help="忽略源库指纹，强制重写投影"
    )
    parser.add_argument(
        "--env-file",
        default=str(DEFAULT_ENV_FILE),
        help=f".env 路径（默认 {DEFAULT_ENV_FILE}）",
    )
    parser.add_argument("--verbose", action="store_true", help="输出 DEBUG 日志")
    return parser.parse_args(argv)


def _record_failure_safely(cfg: SyncConfig, message: str) -> None:
    """best-effort 记录失败状态；不改动旧投影与 synced_at。"""
    if not cfg.rss_db.is_file():
        return
    try:
        conn = connect_target(cfg.rss_db, readonly=False)
    except (sqlite3.Error, OSError) as exc:
        log.warning("无法打开目标库记录失败状态: %s", exc)
        return
    try:
        mark_sync_failed(conn, message)
    except sqlite3.Error as exc:
        log.warning("记录投影同步失败状态失败: %s", exc)
    finally:
        conn.close()


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = parse_args(argv)
    load_env_file(Path(args.env_file).expanduser())
    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
    )

    try:
        cfg = SyncConfig.from_env()
    except ValueError as exc:
        log.error("配置错误: %s", exc)
        return 2
    if not cfg.enabled:
        log.info("SYNC_FROM_WIKI_ENABLED=false，跳过本次同步")
        return 0
    try:
        validate_config(cfg)
    except SyncError as exc:
        log.error("%s", exc)
        if not args.dry_run:
            _record_failure_safely(cfg, str(exc))
        return 2

    try:
        if args.dry_run:
            report = sync_projection(cfg, dry_run=True, force=args.force)
        else:
            with SyncLock(cfg.lock_file):
                report = sync_projection(cfg, dry_run=False, force=args.force)
    except SyncError as exc:
        message = str(exc)
        log.error("同步失败: %s", exc)
        if not args.dry_run and "另一个反向同步任务正在运行" not in message:
            _record_failure_safely(cfg, message)
        return 2 if "缺少投影表" in message else 1
    except sqlite3.Error as exc:
        log.error("数据库错误: %s", exc)
        if not args.dry_run:
            _record_failure_safely(cfg, f"数据库错误: {exc}")
        return 1

    log_report(report, dry_run=args.dry_run)
    return 0


if __name__ == "__main__":
    sys.exit(main())
