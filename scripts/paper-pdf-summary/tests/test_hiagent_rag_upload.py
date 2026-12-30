import importlib.util
import io
import subprocess
import sys
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

SCRIPT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(SCRIPT_DIR))

import utils.summary_uploader as summary_uploader  # noqa: E402


def load_rag_upload_module():
    script = (
        SCRIPT_DIR
        / "summary-update"
        / "hiagent-rag-upload"
        / "upload_knowledge.py"
    )
    spec = importlib.util.spec_from_file_location("hiagent_rag_upload_knowledge", script)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


RAG_UPLOAD = load_rag_upload_module()


class FakeNotification:
    def __init__(self, text, visible=True):
        self.text = text
        self.visible = visible

    def is_visible(self):
        return self.visible

    def inner_text(self):
        return self.text


class FakeLocator:
    def __init__(self, notifications):
        self.notifications = notifications

    def count(self):
        return len(self.notifications)

    def nth(self, index):
        return self.notifications[index]


class FakePage:
    def __init__(self, notifications):
        self.notifications = notifications

    def locator(self, selector):
        assert selector == RAG_UPLOAD.UPLOAD_ERROR_NOTIFICATION_SELECTOR
        return FakeLocator(self.notifications)


class QuotaNotificationTests(unittest.TestCase):
    def test_quota_notification_detected(self):
        page = FakePage(
            [
                FakeNotification(
                    "请求参数异常\ndataset count quota exceed"
                )
            ]
        )
        text = RAG_UPLOAD.get_upload_error_notification(page)
        self.assertIn("dataset count quota exceed", text)

    def test_unrelated_notification_ignored(self):
        page = FakePage([FakeNotification("上传成功")])
        self.assertEqual(RAG_UPLOAD.get_upload_error_notification(page), "")

    def test_hidden_quota_notification_ignored(self):
        page = FakePage(
            [FakeNotification("请求参数异常\ndataset count quota exceed", visible=False)]
        )
        self.assertEqual(RAG_UPLOAD.get_upload_error_notification(page), "")

    def test_wait_raises_quota_error_with_distinct_message(self):
        page = FakePage(
            [FakeNotification("请求参数异常\ndataset count quota exceed")]
        )
        with self.assertRaises(RAG_UPLOAD.KnowledgeQuotaExceededError) as ctx:
            RAG_UPLOAD.wait_for_upload_error_notification(page, wait_seconds=0)
        self.assertIn("1000 条上限", str(ctx.exception))
        self.assertIn("dataset count quota exceed", str(ctx.exception))
        self.assertNotIn("HiAgent RAG上传被拒绝", str(ctx.exception))

    def test_wait_raises_generic_error_for_other_notifications(self):
        page = FakePage([FakeNotification("请求参数异常\ninvalid workspace")])
        with self.assertRaises(RuntimeError) as ctx:
            RAG_UPLOAD.wait_for_upload_error_notification(page, wait_seconds=0)
        self.assertNotIsInstance(ctx.exception, RAG_UPLOAD.KnowledgeQuotaExceededError)
        self.assertIn("HiAgent RAG上传被拒绝", str(ctx.exception))
        self.assertIn("invalid workspace", str(ctx.exception))


class SummaryUploaderResultTests(unittest.TestCase):
    def config(self):
        return {
            "summary_upload": {
                "hiagent_rag": {
                    "enabled": True,
                    "script": "summary-update/hiagent-rag-upload/upload_knowledge.py",
                    "delete_md": False,
                }
            }
        }

    def test_nonzero_exit_is_failure_even_if_output_contains_complete(self):
        result = subprocess.CompletedProcess(
            args=[],
            returncode=1,
            stdout=(
                "[步骤] 等待上传完成（100%）\n"
                "上传过程中出错: 知识库文档数量已达 1000 条上限，请清理知识库后再上传（dataset count quota exceed）\n"
                "❌ 任务失败: 知识库文档数量已达 1000 条上限，请清理知识库后再上传（dataset count quota exceed）\n"
            ),
            stderr="",
        )
        buf = io.StringIO()
        with mock.patch.object(summary_uploader.subprocess, "run", return_value=result):
            with redirect_stdout(buf):
                ok = summary_uploader.asyncio.run(
                    summary_uploader.upload_to_hiagent_rag("/tmp/test.md", self.config())
                )
        self.assertFalse(ok)
        self.assertIn("1000 条上限", buf.getvalue())
        self.assertIn("dataset count quota exceed", buf.getvalue())

    def test_progress_text_alone_is_not_success(self):
        result = subprocess.CompletedProcess(
            args=[],
            returncode=0,
            stdout="[步骤] 等待上传完成（100%）\n",
            stderr="",
        )
        with mock.patch.object(summary_uploader.subprocess, "run", return_value=result):
            with redirect_stdout(io.StringIO()):
                ok = summary_uploader.asyncio.run(
                    summary_uploader.upload_to_hiagent_rag("/tmp/test.md", self.config())
                )
        self.assertFalse(ok)

    def test_successful_exit_requires_completion_marker(self):
        result = subprocess.CompletedProcess(
            args=[],
            returncode=0,
            stdout="[步骤] 上传成功完成\n✅ 任务完成！文件已成功上传到知识库。\n",
            stderr="",
        )
        with mock.patch.object(summary_uploader.subprocess, "run", return_value=result):
            with redirect_stdout(io.StringIO()):
                ok = summary_uploader.asyncio.run(
                    summary_uploader.upload_to_hiagent_rag("/tmp/test.md", self.config())
                )
        self.assertTrue(ok)


if __name__ == "__main__":
    unittest.main()
