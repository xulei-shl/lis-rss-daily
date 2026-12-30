import asyncio
import sqlite3
import sys
import tempfile
import unittest
from datetime import date, datetime
from pathlib import Path
from unittest import mock

SCRIPT_DIR = Path(__file__).resolve().parent.parent
PROJECT_ROOT = SCRIPT_DIR.parent.parent
PAPER_DIR = PROJECT_ROOT / "scripts" / "paper-pdf-summary"
sys.path.insert(0, str(SCRIPT_DIR))
sys.path.insert(0, str(PAPER_DIR))

import sync_to_wiki as sync  # noqa: E402
from utils.api_queue import QueueManager  # noqa: E402


WIKI_SCHEMA = """
CREATE TABLE article_tasks (
    article_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    url TEXT,
    ai_summary TEXT,
    ai_summary_sha256 TEXT,
    pdf_filename TEXT,
    source_sha256 TEXT,
    published_date TEXT,
    source_name TEXT,
    parser_version TEXT,
    parsed_md_path TEXT,
    parsed_at DATETIME,
    extract_prompt_version TEXT,
    extracted_source_sha256 TEXT,
    extracted_summary_sha256 TEXT,
    raw_extracted_json TEXT,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('awaiting_pdf', 'pending', 'parsed', 'extracted', 'merged', 'failed')),
    error_msg TEXT,
    created_at DATETIME NOT NULL DEFAULT (datetime('now', 'localtime')),
    updated_at DATETIME NOT NULL DEFAULT (datetime('now', 'localtime')),
    CHECK (status IN ('awaiting_pdf', 'failed') OR (pdf_filename IS NOT NULL AND source_sha256 IS NOT NULL))
);
"""

RSS_SCHEMA = """
CREATE TABLE rss_sources (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE journals (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE articles (
    id INTEGER PRIMARY KEY,
    rss_source_id INTEGER,
    journal_id INTEGER,
    title TEXT NOT NULL,
    url TEXT NOT NULL UNIQUE,
    ai_summary TEXT,
    published_at DATETIME,
    filter_status TEXT DEFAULT 'pending'
);
"""


class FakeDatetime(datetime):
    fixed = datetime(2026, 11, 26, 23, 30)

    @classmethod
    def now(cls, tz=None):
        return cls.fixed


class ApiInboxEndToEndTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.rss_db = self.tmp / "rss.db"
        self.wiki_db = self.tmp / "wiki.db"
        self.pdf_root = self.tmp / "pdfs"
        self.staging_root = self.tmp / "staging"
        self.journals_yaml = self.tmp / "journals_list.yaml"
        self.journals_yaml.write_text("- 无条件期刊\n", encoding="utf-8")
        self.summary_journals_yaml = self.tmp / "journals_summary_list.yaml"
        self.summary_journals_yaml.write_text("- 摘要期刊\n", encoding="utf-8")

        rss = sqlite3.connect(self.rss_db)
        rss.executescript(RSS_SCHEMA)
        rss.executemany(
            "INSERT INTO rss_sources (id, name) VALUES (?, ?)",
            [(1, "无条件期刊"), (2, "摘要期刊"), (3, "其他期刊")],
        )
        rss.executemany(
            """
            INSERT INTO articles
                (id, rss_source_id, journal_id, title, url, ai_summary, published_at)
            VALUES (?, ?, NULL, ?, ?, ?, '2026-11-20T12:00:00Z')
            """,
            [
                (1, 1, "无条件文章", "https://example.com/1", None),
                (2, 2, "摘要文章", "https://example.com/2", None),
                (3, 3, "其他期刊文章", "https://example.com/3", None),
                (4, 1, "黑名单文章", "https://example.com/4", None),
            ],
        )
        rss.commit()
        rss.close()

        wiki = sqlite3.connect(self.wiki_db)
        wiki.executescript(WIKI_SCHEMA)
        wiki.commit()
        wiki.close()

        self.cfg = sync.SyncConfig(
            rss_db=self.rss_db,
            wiki_db=self.wiki_db,
            pdf_root=self.pdf_root,
            staging_root=self.staging_root,
            journals_list=self.journals_yaml,
            journal_names=("无条件期刊",),
            summary_journals_list=self.summary_journals_yaml,
            summary_journal_names=("摘要期刊",),
            anchor_date=date(1970, 1, 1),
            daily_limit=3,
            backfill_batch_size=200,
            delete_source=True,
            enabled=True,
            exclude_ids=("4",),
        )
        self.work = self.tmp / "download" / "2026-11-26"
        self.work.mkdir(parents=True)
        self.md_path = self.work / "summary.md"
        self.md_path.write_text("# 摘要\n\n" + "这是正常摘要内容。" * 30, encoding="utf-8")

    def tearDown(self):
        self._tmp.cleanup()

    def simulate_api_summary(self, article_id, title):
        """模拟 /process：下载校验摘要后把 ai_summary 写回 LIS-RSS，再交接 PDF。"""
        pdf_path = self.work / f"{title}.pdf"
        pdf_path.write_bytes(f"%PDF-1.4 e2e {article_id}".encode())
        manager = QueueManager(max_concurrent=1)
        manager._config = {
            "storage": {
                "download_root": str(self.tmp / "download"),
                "logs_root": str(self.tmp / "logs"),
                "archive_enabled": True,
                "archive_root": str(self.staging_root),
            },
            "pdf_download": {"match_threshold": 0},
            "summary_upload": {"lis_rss": {"enabled": True}},
        }

        async def fake_upload(**kwargs):
            summary = Path(kwargs["md_path"]).read_text(encoding="utf-8")
            conn = sqlite3.connect(self.rss_db)
            conn.execute(
                "UPDATE articles SET ai_summary = ? WHERE id = ?",
                (summary, kwargs["article_id"]),
            )
            conn.commit()
            conn.close()
            return {
                "hiagent_rag": True,
                "lis_rss": True,
                "memos": True,
                "blinko": False,
                "wechat": False,
                "_skipped": ["blinko", "wechat"],
            }

        with (
            mock.patch("utils.api_queue.datetime", FakeDatetime),
            mock.patch("utils.api_queue.download_pdf", return_value=str(pdf_path)),
            mock.patch("utils.api_queue.validate_and_cleanup", return_value=(True, "ok")),
            mock.patch("utils.api_queue.summarize_pdf", return_value=str(self.md_path)),
            mock.patch("utils.api_queue.parallel_upload", side_effect=fake_upload),
        ):
            result = asyncio.run(
                manager._process_single_article("task", title, article_id)
            )
        return result

    def wiki_rows(self):
        conn = sqlite3.connect(self.wiki_db)
        conn.row_factory = sqlite3.Row
        rows = conn.execute("SELECT * FROM article_tasks ORDER BY article_id").fetchall()
        conn.close()
        return {row["article_id"]: row for row in rows}

    def test_any_time_api_summary_is_drained_by_next_day_cron(self):
        # 2026-11-26 23:30（晚于当日所有定时任务）完成四篇 API 总结
        results = {
            article_id: self.simulate_api_summary(article_id, title)
            for article_id, title in [
                (1, "无条件文章"),
                (2, "摘要文章"),
                (3, "其他期刊文章"),
                (4, "黑名单文章"),
            ]
        }
        for result in results.values():
            self.assertTrue(result["success"])
            self.assertEqual(result["stages"]["pdf_handoff"], "api")

        api_dir = self.staging_root / "api" / "2026-11-26"
        self.assertEqual(
            {p.name for p in api_dir.glob("*.pdf")},
            {"1.pdf", "2.pdf", "3.pdf", "4.pdf"},
        )

        # 次日 10:30 默认定时运行（不带 --date，catch_up=True）
        stats = sync.sync_daily(self.cfg, date(2026, 11, 27), catch_up=True)

        self.assertEqual(stats["pending"], 2)
        self.assertEqual(stats["out_of_scope"], 1)
        self.assertEqual(stats["skipped"], 1)
        self.assertEqual(stats["cleaned"], 2)
        self.assertEqual(stats["failed"], 0)

        rows = self.wiki_rows()
        self.assertEqual(set(rows), {"1", "2"})
        for article_id, expected_title in [("1", "无条件文章"), ("2", "摘要文章")]:
            row = rows[article_id]
            self.assertEqual(row["status"], "pending")
            self.assertEqual(row["title"], expected_title)
            self.assertEqual(row["pdf_filename"], f"2026-11-23/{article_id}.pdf")
            self.assertIsNotNone(row["ai_summary"])
            self.assertTrue(
                (self.pdf_root / "2026-11-23" / f"{article_id}.pdf").is_file()
            )
        # 收件箱全部清空：合格件已入库删除，越界/黑名单件已自动清理
        self.assertEqual(list(api_dir.glob("*.pdf")), [])

    def test_same_day_cron_drains_api_inbox_without_catch_up(self):
        result = self.simulate_api_summary(2, "摘要文章")
        self.assertEqual(result["stages"]["pdf_handoff"], "api")
        stats = sync.sync_daily(self.cfg, date(2026, 11, 26))
        self.assertEqual(stats["pending"], 1)
        self.assertEqual(self.wiki_rows()["2"]["status"], "pending")

    def test_backfill_promotes_awaiting_pdf_after_late_api_summary(self):
        # 13:00 补录先为无条件白名单建 awaiting_pdf
        first = sync.sync_backfill(self.cfg)
        self.assertEqual(first["awaiting_pdf"], 1)
        self.assertEqual(self.wiki_rows()["1"]["status"], "awaiting_pdf")

        # 23:30 手动 API 总结完成
        self.simulate_api_summary(1, "无条件文章")
        self.simulate_api_summary(2, "摘要文章")

        # 次日 13:00 补录兜底：两个 awaiting_pdf / 新摘要文章都推进为 pending
        second = sync.sync_backfill(self.cfg)
        self.assertEqual(second["pending"], 2)
        self.assertEqual(second["cleaned"], 0)
        rows = self.wiki_rows()
        self.assertEqual(rows["1"]["status"], "pending")
        self.assertEqual(rows["2"]["status"], "pending")
        self.assertTrue((self.pdf_root / "2026-11-23" / "1.pdf").is_file())
        self.assertTrue((self.pdf_root / "2026-11-23" / "2.pdf").is_file())
        self.assertEqual(
            list((self.staging_root / "api" / "2026-11-26").glob("*.pdf")), []
        )


if __name__ == "__main__":
    unittest.main()
