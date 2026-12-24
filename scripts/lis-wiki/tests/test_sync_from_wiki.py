import json
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(SCRIPT_DIR))

import sync_from_wiki as sync  # noqa: E402


WIKI_SCHEMA = """
CREATE TABLE concepts (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL,
    canonical_name TEXT NOT NULL,
    short_definition TEXT,
    category TEXT,
    mention_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    merged_into_id TEXT,
    updated_at TEXT
);
CREATE TABLE concept_mentions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    concept_id TEXT NOT NULL,
    article_id TEXT NOT NULL,
    updated_at TEXT
);
CREATE TABLE concept_relations (
    edge_id TEXT PRIMARY KEY,
    source_concept_id TEXT NOT NULL,
    target_concept_id TEXT NOT NULL,
    relation_type TEXT NOT NULL,
    updated_at TEXT
);
CREATE TABLE concept_relation_evidences (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    edge_id TEXT NOT NULL,
    article_id TEXT NOT NULL,
    quote TEXT,
    quote_verified INTEGER NOT NULL DEFAULT 0,
    created_at TEXT
);
CREATE TABLE sync_jobs (
    id INTEGER PRIMARY KEY,
    status TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT
);
CREATE TABLE schema_migrations (
    version TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL
);
"""

RSS_SCHEMA = """
CREATE TABLE cluster_topic_sets (
    version INTEGER PRIMARY KEY,
    status TEXT NOT NULL
);
CREATE TABLE article_topic_links (
    article_id INTEGER NOT NULL,
    topic_id INTEGER NOT NULL,
    set_version INTEGER NOT NULL
);
"""


class SyncFromWikiTestBase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.wiki_db = self.tmp / "lis_wiki.db"
        self.rss_db = self.tmp / "rss-tracker.db"
        self._init_wiki()
        self._init_rss(with_projection=True)

    def tearDown(self):
        self._tmp.cleanup()

    def _init_wiki(self):
        conn = sqlite3.connect(self.wiki_db)
        conn.executescript(WIKI_SCHEMA)
        conn.execute("INSERT INTO schema_migrations VALUES ('014_test', '2026-12-23 04:00:00')")
        conn.execute(
            "INSERT INTO sync_jobs (id, status, started_at, finished_at) VALUES (7, 'success', '2026-12-23 04:00:00', '2026-12-23 04:27:49')"
        )
        conn.executemany(
            "INSERT INTO concepts (id, slug, canonical_name, short_definition, category, mention_count, status, merged_into_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [
                ("c1", "alpha", "概念A", "A 的定义", "分类", 2, "active", None, "2026-12-23 04:20:00"),
                ("c2", "beta", "概念B", "B 的定义", None, 1, "active", None, "2026-12-23 04:20:00"),
                ("c3", "gamma", "概念C", "被合并 C", None, 1, "merged", "c1", "2026-12-20 04:20:00"),
                ("c4", "delta", "概念D", "被合并 D", None, 1, "merged", "c3", "2026-12-20 04:20:00"),
            ],
        )
        conn.executemany(
            "INSERT INTO concept_mentions (concept_id, article_id, updated_at) VALUES (?, ?, ?)",
            [
                ("c1", "101", "2026-12-23 04:20:00"),
                ("c1", "102", "2026-12-23 04:20:00"),
                ("c2", "101", "2026-12-23 04:20:00"),
                ("c3", "103", "2026-12-23 04:20:00"),
                ("c4", "101", "2026-12-23 04:20:00"),
            ],
        )
        conn.executemany(
            "INSERT INTO concept_relations (edge_id, source_concept_id, target_concept_id, relation_type, updated_at) VALUES (?, ?, ?, ?, ?)",
            [
                ("e1", "c1", "c2", "TENSION", "2026-12-23 04:20:00"),
                ("e2", "c1", "c2", "CAUSES", "2026-12-23 04:20:00"),
                ("e3", "c2", "c2", "REVEALS_GAP", "2026-12-23 04:20:00"),
            ],
        )
        conn.executemany(
            "INSERT INTO concept_relation_evidences (edge_id, article_id, quote, quote_verified, created_at) VALUES (?, ?, ?, ?, ?)",
            [
                ("e1", "101", "已验证引文", 1, "2026-12-23 04:20:00"),
                ("e2", "102", "未验证引文", 0, "2026-12-23 04:20:00"),
            ],
        )
        conn.commit()
        conn.close()

    def _init_rss(self, *, with_projection):
        conn = sqlite3.connect(self.rss_db)
        conn.executescript(RSS_SCHEMA)
        conn.execute("INSERT INTO cluster_topic_sets (version, status) VALUES (1, 'active')")
        conn.executemany(
            "INSERT INTO article_topic_links (article_id, topic_id, set_version) VALUES (?, ?, 1)",
            [(101, 1), (102, 1), (103, 1), (999, 1)],
        )
        if with_projection:
            sql = (
                REPO_ROOT / "sql" / "063_add_cluster_wiki_projection.sql"
            ).read_text(encoding="utf-8")
            conn.executescript(sql)
        conn.commit()
        conn.close()

    def config(self):
        return sync.SyncConfig(
            wiki_db=self.wiki_db,
            rss_db=self.rss_db,
            enabled=True,
            lock_file=self.tmp / ".sync.lock",
        )

    def target_count(self, table):
        conn = sqlite3.connect(self.rss_db)
        try:
            return conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
        finally:
            conn.close()

    def target_meta(self):
        conn = sqlite3.connect(self.rss_db)
        conn.row_factory = sqlite3.Row
        try:
            row = conn.execute(
                "SELECT * FROM cluster_wiki_sync_meta WHERE id = 1"
            ).fetchone()
            return dict(row) if row is not None else None
        finally:
            conn.close()


class DryRunTests(SyncFromWikiTestBase):
    def test_dry_run_reports_without_writing(self):
        report = sync.sync_projection(self.config(), dry_run=True)
        source = report["stats"]["source"]
        cluster = report["stats"]["cluster"]

        self.assertFalse(report["written"])
        self.assertFalse(report["skipped"])
        self.assertEqual(report["missingTargetTables"], [])
        self.assertEqual(source["activeConcepts"], 2)
        self.assertEqual(source["mergedConcepts"], 2)
        self.assertEqual(source["globalRepeatConcepts"], 1)
        self.assertEqual(source["wikiReportedRepeatConcepts"], 1)
        self.assertEqual(source["wikiMentionCountMismatches"], 1)
        self.assertEqual(source["wikiSmallMentionUpgraded"], 0)
        self.assertEqual(source["mentionRows"], 5)
        self.assertEqual(source["activeDirectMentionPairs"], 3)
        self.assertEqual(source["mappedMentionPairs"], 4)
        self.assertEqual(source["mergedMentionRows"], 2)
        self.assertEqual(source["recoveredMentionPairs"], 1)
        self.assertEqual(source["totalRelations"], 3)
        self.assertEqual(source["verifiedRelationEdges"], 1)
        self.assertEqual(source["verifiedRelationEvidences"], 1)
        self.assertEqual(source["syncJobId"], 7)
        self.assertEqual(source["wikiUpdatedAt"], "2026-12-23 04:27:49")
        self.assertTrue(source["checks"]["consistent"])
        self.assertIsNone(source["runningSyncJobId"])
        self.assertEqual(cluster["setVersion"], 1)
        self.assertEqual(cluster["linkedArticles"], 4)
        self.assertEqual(cluster["coveredArticles"], 3)
        self.assertEqual(cluster["corpusConcepts"], 2)
        self.assertEqual(cluster["corpusRepeatConcepts"], 1)
        self.assertEqual(self.target_count("cluster_wiki_concepts"), 0)
        self.assertIsNone(self.target_meta())

    def test_dry_run_reports_missing_projection_tables(self):
        self.rss_db.unlink()
        self._init_rss(with_projection=False)
        report = sync.sync_projection(self.config(), dry_run=True)
        self.assertEqual(len(report["missingTargetTables"]), 5)
        self.assertEqual(self.target_count("cluster_topic_sets"), 1)

    def test_dry_run_does_not_create_lock_file(self):
        lock = self.tmp / ".sync.lock"
        with sync.SyncLock(lock):
            pass
        self.assertTrue(lock.exists())
        lock.unlink()
        sync.sync_projection(self.config(), dry_run=True)
        self.assertFalse(lock.exists())

    def test_merged_cycle_fails_loud(self):
        conn = sqlite3.connect(self.wiki_db)
        conn.execute("UPDATE concepts SET merged_into_id = 'c3' WHERE id = 'c4'")
        conn.execute("UPDATE concepts SET merged_into_id = 'c4' WHERE id = 'c3'")
        conn.commit()
        conn.close()
        with self.assertRaises(sync.SyncError) as ctx:
            sync.sync_projection(self.config(), dry_run=True)
        self.assertIn("成环", str(ctx.exception))


class WriteTests(SyncFromWikiTestBase):
    def test_sync_writes_projection_and_is_idempotent(self):
        cfg = self.config()
        report = sync.sync_projection(cfg, dry_run=False)
        self.assertTrue(report["written"])
        self.assertFalse(report["skipped"])
        self.assertEqual(self.target_count("cluster_wiki_concepts"), 2)
        self.assertEqual(self.target_count("cluster_wiki_mentions"), 4)
        self.assertEqual(self.target_count("cluster_wiki_relations"), 1)
        self.assertEqual(self.target_count("cluster_wiki_relation_evidences"), 1)

        conn = sqlite3.connect(self.rss_db)
        try:
            global_counts = dict(
                conn.execute(
                    "SELECT concept_id, global_mention_count FROM cluster_wiki_concepts"
                ).fetchall()
            )
        finally:
            conn.close()
        # 映射后 distinct：c1 = {101,102,103} = 3；c2 = {101} = 1
        self.assertEqual(global_counts, {"c1": 3, "c2": 1})

        meta = self.target_meta()
        assert meta is not None
        self.assertEqual(meta["source_db_fingerprint"], report["fingerprint"])
        self.assertEqual(meta["wiki_sync_job_id"], 7)
        self.assertEqual(meta["wiki_updated_at"], "2026-12-23 04:27:49")
        self.assertEqual(meta["status"], "ok")
        self.assertIsNotNone(meta["last_attempt_at"])
        self.assertIsNone(meta["last_error"])
        self.assertEqual(json.loads(meta["stats_json"])["source"]["activeConcepts"], 2)

        conn = sqlite3.connect(self.rss_db)
        try:
            mentions = {
                tuple(row)
                for row in conn.execute(
                    "SELECT concept_id, article_id FROM cluster_wiki_mentions"
                ).fetchall()
            }
            evidence_rows = conn.execute(
                "SELECT edge_id, article_id, quote FROM cluster_wiki_relation_evidences"
            ).fetchall()
        finally:
            conn.close()
        self.assertIn(("c1", 103), mentions)
        self.assertNotIn(("c3", 103), mentions)
        self.assertEqual(evidence_rows, [("e1", 101, "已验证引文")])

        second = sync.sync_projection(cfg, dry_run=False)
        self.assertTrue(second["skipped"])
        self.assertFalse(second["written"])
        self.assertEqual(self.target_meta()["synced_at"], meta["synced_at"])

        forced = sync.sync_projection(cfg, dry_run=False, force=True)
        self.assertTrue(forced["written"])
        self.assertFalse(forced["skipped"])

    def test_missing_projection_tables_raises_in_write_mode(self):
        self.rss_db.unlink()
        self._init_rss(with_projection=False)
        with self.assertRaises(sync.SyncError) as ctx:
            sync.sync_projection(self.config(), dry_run=False)
        self.assertIn("缺少投影表", str(ctx.exception))

    def test_failure_rolls_back_and_preserves_previous_projection(self):
        cfg = self.config()
        first = sync.sync_projection(cfg, dry_run=False)
        meta_before = self.target_meta()
        counts_before = {
            table: self.target_count(table)
            for table in (
                "cluster_wiki_concepts",
                "cluster_wiki_mentions",
                "cluster_wiki_relations",
                "cluster_wiki_relation_evidences",
            )
        }

        # 修改源库使指纹变化，随后在写入事务内制造失败。
        conn = sqlite3.connect(self.wiki_db)
        conn.execute(
            "INSERT INTO concepts (id, slug, canonical_name, short_definition, category, mention_count, status, merged_into_id, updated_at) VALUES ('c9', 'omega', '概念Ω', '新概念', NULL, 1, 'active', NULL, '2026-12-24 00:00:00')"
        )
        conn.commit()
        conn.close()

        with mock.patch.object(
            sync, "_verify_written_counts", side_effect=sync.SyncError("模拟写入校验失败")
        ):
            with self.assertRaises(sync.SyncError):
                sync.sync_projection(cfg, dry_run=False)

        assert meta_before is not None
        meta_after = self.target_meta()
        assert meta_after is not None
        # 失败可观测：status=failed + last_error；旧投影、synced_at、指纹与统计保持不变
        self.assertEqual(meta_after["status"], "failed")
        self.assertIn("模拟写入校验失败", meta_after["last_error"])
        self.assertEqual(meta_after["synced_at"], meta_before["synced_at"])
        self.assertEqual(
            meta_after["source_db_fingerprint"], meta_before["source_db_fingerprint"]
        )
        self.assertEqual(meta_after["stats_json"], meta_before["stats_json"])
        self.assertEqual(
            {
                table: self.target_count(table)
                for table in counts_before
            },
            counts_before,
        )
        self.assertTrue(first["fingerprint"] != sync.sync_projection(cfg, dry_run=True)["fingerprint"])
        # 失败后即使源库指纹未变也会重新写入并恢复 status=ok
        retried = sync.sync_projection(cfg, dry_run=False)
        self.assertTrue(retried["written"])
        meta_retry = self.target_meta()
        assert meta_retry is not None
        self.assertEqual(meta_retry["status"], "ok")
        self.assertIsNone(meta_retry["last_error"])

    def test_pipeline_running_job_skips_write(self):
        conn = sqlite3.connect(self.wiki_db)
        conn.execute(
            "INSERT INTO sync_jobs (id, status, started_at, finished_at) VALUES (8, 'running', '2026-12-24 04:00:00', NULL)"
        )
        conn.commit()
        conn.close()

        report = sync.sync_projection(self.config(), dry_run=False)
        self.assertTrue(report["skipped"])
        self.assertEqual(report["skipReason"], "pipeline_running")
        self.assertFalse(report["written"])
        self.assertTrue(report["pipelineInProgress"])
        self.assertEqual(self.target_count("cluster_wiki_concepts"), 0)
        self.assertIsNone(self.target_meta())

    def test_pipeline_lock_held_skips_write_but_idle_lock_file_does_not(self):
        lock = self.wiki_db.parent / ".pipeline.lock"
        with sync.SyncLock(lock):
            report = sync.sync_projection(self.config(), dry_run=False)
            self.assertTrue(report["skipped"])
            self.assertEqual(report["skipReason"], "pipeline_running")
            self.assertEqual(self.target_count("cluster_wiki_concepts"), 0)
        # 锁文件常驻但已释放：不应再阻止写入
        self.assertTrue(lock.exists())
        released = sync.sync_projection(self.config(), dry_run=False)
        self.assertTrue(released["written"])
        self.assertFalse(released["pipelineInProgress"])

    def test_evidence_quote_edit_changes_fingerprint(self):
        cfg = self.config()
        sync.sync_projection(cfg, dry_run=False)
        before = self.target_meta()
        assert before is not None

        conn = sqlite3.connect(self.wiki_db)
        conn.execute(
            "UPDATE concept_relation_evidences SET quote = '原地改写后的引文' WHERE edge_id = 'e1'"
        )
        conn.commit()
        conn.close()

        dry = sync.sync_projection(cfg, dry_run=True)
        self.assertNotEqual(dry["fingerprint"], before["source_db_fingerprint"])
        written = sync.sync_projection(cfg, dry_run=False)
        self.assertTrue(written["written"])
        conn = sqlite3.connect(self.rss_db)
        try:
            quote = conn.execute(
                "SELECT quote FROM cluster_wiki_relation_evidences WHERE edge_id = 'e1'"
            ).fetchone()[0]
        finally:
            conn.close()
        self.assertEqual(quote, "原地改写后的引文")

    def test_partial_failed_job_counts_as_latest_success(self):
        conn = sqlite3.connect(self.wiki_db)
        conn.execute(
            "INSERT INTO sync_jobs (id, status, started_at, finished_at) VALUES (9, 'partial_failed', '2026-12-24 04:00:00', '2026-12-24 04:20:00')"
        )
        conn.commit()
        conn.close()
        report = sync.sync_projection(self.config(), dry_run=True)
        self.assertEqual(report["stats"]["source"]["syncJobId"], 9)
        self.assertEqual(report["stats"]["source"]["wikiUpdatedAt"], "2026-12-24 04:20:00")

    def test_lock_prevents_concurrent_run(self):
        lock_path = self.tmp / ".sync.lock"
        with sync.SyncLock(lock_path):
            with self.assertRaises(sync.SyncError):
                with sync.SyncLock(lock_path):
                    pass
        with sync.SyncLock(lock_path):
            pass


if __name__ == "__main__":
    unittest.main()
