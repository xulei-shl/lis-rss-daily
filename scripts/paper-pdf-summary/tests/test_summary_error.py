import importlib.util
import sys
import unittest
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(SCRIPT_DIR))

from utils.summary_error import contains_summary_error  # noqa: E402

AGENT_ERROR = (
    "agent 执行出错，可能是因为工具未授权、入参错误或者网络异常。错误信息: "
    "tool browser_basic execution failed: error: response status code 400, body: "
    '{"code":"BadRequest","msg":"400 Client Error: Bad Request for url: '
    'https://hiagent.library.sh.cn/api/proxy/down?Action=Downl...'
)


class SummaryErrorTests(unittest.TestCase):
    def test_long_agent_execution_error_detected_with_max_length(self):
        self.assertGreaterEqual(len(AGENT_ERROR), 200)
        self.assertTrue(contains_summary_error(AGENT_ERROR, max_length=200))

    def test_long_normal_summary_not_error(self):
        normal = "## 摘要\n" + "本文研究了公共图书馆的数字素养服务。" * 20
        self.assertGreaterEqual(len(normal), 200)
        self.assertFalse(contains_summary_error(normal, max_length=200))


class HiagentUploadErrorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        script = SCRIPT_DIR / "pdf-summary" / "hiagent_upload.py"
        spec = importlib.util.spec_from_file_location("hiagent_upload", script)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        cls.module = module

    def test_long_agent_execution_error_detected(self):
        self.assertGreaterEqual(len(AGENT_ERROR), 200)
        self.assertTrue(self.module.is_error_result(AGENT_ERROR))

    def test_short_error_prefix_detected(self):
        self.assertTrue(self.module.is_error_result("抱歉，无法处理该PDF"))

    def test_normal_summary_not_error(self):
        normal = "## 摘要\n" + "本文研究了公共图书馆的数字素养服务。" * 20
        self.assertFalse(self.module.is_error_result(normal))


if __name__ == "__main__":
    unittest.main()
