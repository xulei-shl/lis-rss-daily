import asyncio
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest import mock

SCRIPT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(SCRIPT_DIR))

from utils import api_queue  # noqa: E402
from utils.pdf_archive import finalize_pdf as real_finalize_pdf  # noqa: E402
from utils.summary_uploader import lis_rss_committed  # noqa: E402


class LisRssCommittedTests(unittest.TestCase):
    def config(self, enabled=True):
        return {"summary_upload": {"lis_rss": {"enabled": enabled}}}

    def test_committed_requires_true_and_not_skipped(self):
        self.assertTrue(lis_rss_committed({"lis_rss": True, "_skipped": []}, self.config()))
        self.assertFalse(lis_rss_committed({"lis_rss": False, "_skipped": []}, self.config()))
        self.assertFalse(
            lis_rss_committed({"lis_rss": True, "_skipped": ["lis_rss"]}, self.config())
        )
        self.assertFalse(lis_rss_committed({"lis_rss": True}, self.config(), skip_lis_rss=True))
        self.assertFalse(lis_rss_committed(None, self.config()))
        self.assertFalse(lis_rss_committed({"error": "boom"}, self.config()))

    def test_committed_rejects_disabled_config(self):
        self.assertFalse(
            lis_rss_committed({"lis_rss": True, "_skipped": []}, self.config(enabled=False))
        )


class ApiQueueHandoffTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.work = self.tmp / "download" / "2026-11-26"
        self.work.mkdir(parents=True)
        self.staging = self.tmp / "staging"
        self.pdf_path = self.work / "测试文章.pdf"
        self.md_path = self.work / "测试文章.md"
        self.today = datetime.now().strftime("%Y-%m-%d")
        self.config = {
            "storage": {
                "download_root": str(self.tmp / "download"),
                "logs_root": str(self.tmp / "logs"),
                "archive_enabled": True,
                "archive_root": str(self.staging),
            },
            "pdf_download": {"match_threshold": 0},
            "summary_upload": {"lis_rss": {"enabled": True}},
        }
        self.manager = api_queue.QueueManager(max_concurrent=1)
        self.manager._config = self.config

    def tearDown(self):
        self._tmp.cleanup()

    def prepare(self):
        self.pdf_path.write_bytes(b"%PDF-1.4 test " * 20)
        self.md_path.write_text("这是一段正常的摘要内容。" * 20, encoding="utf-8")

    def run_task(self, upload_result, article_id=42, config=None):
        self.prepare()
        events = []

        async def fake_upload(**kwargs):
            events.append("upload")
            if isinstance(upload_result, Exception):
                raise upload_result
            return upload_result

        def fake_finalize(*args, **kwargs):
            events.append("finalize")
            return real_finalize_pdf(*args, **kwargs)

        if config is not None:
            self.manager._config = config
        with (
            mock.patch("utils.api_queue.download_pdf", return_value=str(self.pdf_path)),
            mock.patch("utils.api_queue.validate_and_cleanup", return_value=(True, "ok")),
            mock.patch("utils.api_queue.summarize_pdf", return_value=str(self.md_path)),
            mock.patch("utils.api_queue.parallel_upload", side_effect=fake_upload),
            mock.patch("utils.api_queue.finalize_pdf", side_effect=fake_finalize) as finalize_mock,
        ):
            result = asyncio.run(
                self.manager._process_single_article("task-1", "测试文章", article_id)
            )
        return result, events, finalize_mock

    def test_api_task_hands_off_to_inbox_after_lis_rss_commit(self):
        result, events, finalize_mock = self.run_task(
            {"hiagent_rag": True, "lis_rss": True, "_skipped": []}
        )
        self.assertTrue(result["success"])
        self.assertEqual(events, ["upload", "finalize"])
        self.assertEqual(result["stages"]["pdf_handoff"], "api")
        finalize_mock.assert_called_once()
        self.assertEqual(finalize_mock.call_args.args[3], "api")
        target = self.staging / "api" / self.today / "42.pdf"
        self.assertTrue(target.is_file())
        self.assertFalse(self.pdf_path.exists())
        self.assertFalse((self.staging / "daily").exists())

    def test_api_task_deletes_pdf_when_lis_rss_fails(self):
        result, events, finalize_mock = self.run_task(
            {"hiagent_rag": True, "lis_rss": False, "_skipped": []}
        )
        self.assertTrue(result["success"])
        self.assertEqual(events, ["upload", "finalize"])
        self.assertEqual(result["stages"]["pdf_handoff"], "deleted")
        self.assertEqual(finalize_mock.call_args.args[3], "manual")
        self.assertFalse(self.pdf_path.exists())
        self.assertFalse(self.staging.exists())

    def test_api_task_without_id_deletes_pdf(self):
        result, events, finalize_mock = self.run_task(
            {"hiagent_rag": True, "lis_rss": True, "_skipped": ["lis_rss"]},
            article_id=0,
        )
        self.assertTrue(result["success"])
        self.assertEqual(result["stages"]["pdf_handoff"], "deleted")
        self.assertEqual(finalize_mock.call_args.args[3], "manual")
        self.assertFalse(self.pdf_path.exists())
        self.assertFalse(self.staging.exists())

    def test_api_task_deletes_pdf_when_lis_rss_disabled(self):
        config = {
            **self.config,
            "summary_upload": {"lis_rss": {"enabled": False}},
        }
        result, events, finalize_mock = self.run_task(
            {"hiagent_rag": True, "lis_rss": True, "_skipped": []},
            config=config,
        )
        self.assertTrue(result["success"])
        self.assertEqual(result["stages"]["pdf_handoff"], "deleted")
        self.assertEqual(finalize_mock.call_args.args[3], "manual")
        self.assertFalse(self.pdf_path.exists())
        self.assertFalse(self.staging.exists())

    def test_api_task_deletes_pdf_when_upload_raises(self):
        result, events, finalize_mock = self.run_task(RuntimeError("upload boom"))
        self.assertTrue(result["success"])
        self.assertEqual(result["stages"]["pdf_handoff"], "deleted")
        self.assertIn("error", result["stages"]["upload"])
        self.assertEqual(finalize_mock.call_args.args[3], "manual")
        self.assertFalse(self.pdf_path.exists())
        self.assertFalse(self.staging.exists())

    def test_api_task_reports_archive_failure_without_losing_pdf(self):
        self.prepare()
        with (
            mock.patch("utils.api_queue.download_pdf", return_value=str(self.pdf_path)),
            mock.patch("utils.api_queue.validate_and_cleanup", return_value=(True, "ok")),
            mock.patch("utils.api_queue.summarize_pdf", return_value=str(self.md_path)),
            mock.patch(
                "utils.api_queue.parallel_upload",
                new=mock.AsyncMock(
                    return_value={"hiagent_rag": True, "lis_rss": True, "_skipped": []}
                ),
            ),
            mock.patch("utils.api_queue.finalize_pdf", side_effect=OSError("disk full")),
        ):
            result = asyncio.run(
                self.manager._process_single_article("task-1", "测试文章", 42)
            )
        self.assertTrue(result["success"])
        self.assertEqual(result["stages"]["pdf_handoff"], "archive_failed")
        self.assertTrue(self.pdf_path.exists())


if __name__ == "__main__":
    unittest.main()
