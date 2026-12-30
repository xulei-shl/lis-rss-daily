#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
知识库文档上传脚本
使用 Playwright 自动化上传 Markdown 文件到知识库
"""

import argparse
import json
import os
import re
import sys
import time
from pathlib import Path

from dotenv import load_dotenv
from playwright.sync_api import sync_playwright

# 加载 .env 文件（从根目录加载）
load_dotenv(Path(__file__).parent.parent.parent / ".env")

# storage_state 默认路径
STORAGE_STATE_PATH = Path(__file__).parent / "playwright_storage_state.json"


def get_env_var(name: str, default=None):
    """获取环境变量"""
    value = os.environ.get(name.upper(), None)
    if value:
        return value
    return os.environ.get(name, default)


def parse_headless(value):
    """解析 headless 参数"""
    if isinstance(value, bool):
        return value
    return value.lower() in ('true', '1', 'yes', 'on')


def log_step(step: str):
    """输出分步日志，便于定位失败环节"""
    print(f"[步骤] {step}", flush=True)


UPLOAD_ERROR_NOTIFICATION_SELECTOR = ".arco-notification, .arco-notification-right"
QUOTA_EXCEEDED_PATTERN = r"dataset\s+count\s+quota\s+exceed"
UPLOAD_ERROR_NOTIFICATION_PATTERNS = (
    QUOTA_EXCEEDED_PATTERN,
    r"请求参数异常",
)


class KnowledgeQuotaExceededError(RuntimeError):
    """知识库文档数量达到配额上限。"""


def make_upload_error(error_text: str) -> Exception:
    """按通知内容区分配额上限与其他上传错误。"""
    if re.search(QUOTA_EXCEEDED_PATTERN, error_text, re.IGNORECASE):
        return KnowledgeQuotaExceededError(
            "知识库文档数量已达 1000 条上限，请清理知识库后再上传"
            "（dataset count quota exceed）"
        )
    return RuntimeError(f"HiAgent RAG上传被拒绝: {error_text}")


def get_upload_error_notification(page) -> str:
    """读取页面上的上传错误通知，返回规范化后的提示文本。"""
    notifications = page.locator(UPLOAD_ERROR_NOTIFICATION_SELECTOR)
    for i in range(notifications.count()):
        notice = notifications.nth(i)
        try:
            if not notice.is_visible():
                continue
            text = " ".join(notice.inner_text().split())
        except Exception:
            continue
        if text and any(
            re.search(pattern, text, re.IGNORECASE)
            for pattern in UPLOAD_ERROR_NOTIFICATION_PATTERNS
        ):
            return text
    return ""


def wait_for_upload_error_notification(page, wait_seconds: float = 2.0) -> None:
    """在等待界面响应时捕获错误通知，避免服务端拒绝被误判为上传成功。"""
    deadline = time.monotonic() + wait_seconds
    while True:
        error_text = get_upload_error_notification(page)
        if error_text:
            raise make_upload_error(error_text)
        if time.monotonic() >= deadline:
            return
        time.sleep(0.2)


def parse_args():
    """解析命令行参数"""
    parser = argparse.ArgumentParser(
        description='知识库文档上传脚本 - 使用 Playwright 自动化上传 Markdown 文件'
    )

    parser.add_argument(
        '--workspace-type',
        type=str,
        default=None,
        help='工作空间类型，可选，没有则从环境变量 WORKSPACE_TYPE 获取'
    )
    parser.add_argument(
        '--workspace-id',
        type=str,
        default=None,
        help='工作空间 ID，可选，没有则从环境变量 WORKSPACE_ID 获取'
    )
    parser.add_argument(
        '--knowledge-id',
        type=str,
        default=None,
        help='知识库 ID，可选，没有则从环境变量 DATASET_ID 获取'
    )
    parser.add_argument(
        '--headless',
        type=parse_headless,
        default=True,
        help='浏览器是否 headless 模式，默认 True，设置 False 打开浏览器窗口'
    )
    parser.add_argument(
        '--auto-export',
        type=parse_headless,
        default=False,
        help='上传成功后是否自动刷新登录状态 JSON，默认 False'
    )
    parser.add_argument(
        '--delete',
        type=parse_headless,
        default=False,
        help='上传成功后删除本地的 md 文件（需要配合此标志）'
    )
    parser.add_argument(
        '--no-delete',
        action='store_true',
        help='上传成功后保留本地的 md 文件（默认行为，此标志优先级高于 --delete）'
    )

    parser.add_argument(
        'file_path',
        type=str,
        help='要上传的 Markdown 文件路径'
    )

    return parser.parse_args()


def build_url(workspace_type: str, workspace_id: str, knowledge_id: str) -> str:
    """构建知识库 URL"""
    return f"https://hiagent.library.sh.cn/product/llm/{workspace_type}/{workspace_id}/knowledge/{knowledge_id}"


def delete_uploaded_file(file_path: str, delete: bool = True):
    """
    删除上传的 Markdown 文档文件
    """
    if not delete:
        print(f"已跳过删除文件: {file_path}")
        return False

    file_path = Path(file_path)

    if not file_path.exists():
        print(f"文件不存在，跳过删除: {file_path}")
        return False

    try:
        file_path.unlink()
        print(f"✅ 文件已删除: {file_path}")
        return True
    except Exception as e:
        print(f"❌ 删除文件失败: {e}")
        return False


def upload_to_knowledge(file_path: str, headless: bool = True, auto_export: bool = False, delete: bool = True):
    """
    上传文件到知识库

    Args:
        file_path: 要上传的文件路径
        headless: 是否使用 headless 模式
        auto_export: 上传成功后是否自动刷新登录状态 JSON
        delete: 上传成功后是否删除本地的 md 文件，默认 True（删除）
    """
    # 获取参数
    workspace_type = args.workspace_type or get_env_var('WorkspaceType', 'personal')
    workspace_id = args.workspace_id or get_env_var('WorkspaceID')
    knowledge_id = args.knowledge_id or get_env_var('DatasetID')

    if not workspace_id:
        raise ValueError("缺少 WorkspaceID 参数，请通过 --workspace-id 指定或设置环境变量 WORKSPACE_ID")
    if not knowledge_id:
        raise ValueError("缺少 knowledge_id 参数，请通过 --knowledge-id 指定或设置环境变量 DATASET_ID")

    url = build_url(workspace_type, workspace_id, knowledge_id)
    print(f"目标 URL: {url}")

    file_path = Path(file_path)
    if not file_path.exists():
        raise FileNotFoundError(f"文件不存在: {file_path}")
    if not file_path.suffix.lower() == '.md':
        raise ValueError("仅支持 Markdown (.md) 格式文件")

    print(f"上传文件: {file_path}")

    with sync_playwright() as p:
        browser = p.chromium.launch(
            headless=headless,
            args=[
                '--disable-blink-features=AutomationControlled',
                '--no-sandbox',
                '--disable-gpu',
                '--disable-dev-shm-usage',
                '--disable-software-rasterizer'
            ]
        )

        # 加载 storage_state（如果存在）
        if STORAGE_STATE_PATH.exists():
            print(f"加载登录状态: {STORAGE_STATE_PATH}")
            try:
                with open(STORAGE_STATE_PATH, 'r', encoding='utf-8') as f:
                    state = json.load(f)
                context = browser.new_context(storage_state=state)
            except (json.JSONDecodeError, KeyError) as e:
                print(f"⚠️ storage_state 加载失败: {e}，使用无登录态模式")
                context = browser.new_context()
        else:
            print("⚠️ 未找到登录状态文件，请先运行: python session_manager.py login")
            context = browser.new_context()

        page = context.new_page()

        try:
            print("正在打开页面...")
            page.goto(url, wait_until="networkidle", timeout=60000)

            time.sleep(2)

            print("页面已打开，请确保已登录...")

            log_step("点击'导入文件'按钮")
            import_button = page.locator('button:has-text("导入文件")').first
            import_button.click()
            time.sleep(1)

            log_step("选择'层级文本'导入类型")
            markdown_option = page.locator('.card:has-text("层级文本")').first
            markdown_option.click()
            time.sleep(0.5)

            # 该"确定"用于确认导入类型弹窗，限定在可见的对话框内，避免误匹配
            log_step("确认导入类型")
            ok_button = page.locator('.arco-modal:visible button:has-text("确定")').last
            if ok_button.count() == 0:
                ok_button = page.locator('button:has-text("确定")').first
            ok_button.click()
            time.sleep(1)

            log_step("上传文件")
            file_input = page.locator('input[type="file"]').first
            file_input.set_input_files(str(file_path.resolve()))

            # 上传完成检测：不再依赖哈希类名 FileCountPercent-kjGzH7G（前端每次构建都会变），
            # 改为检测包含"100%"的进度文本 + 成功勾选图标，兼容新旧版本 UI。
            log_step("等待上传完成（100%）")
            page.wait_for_function(
                """() => {
                    // 兼容旧版：类名前缀匹配（不依赖完整哈希后缀）
                    const legacy = document.querySelector('[class*="FileCountPercent"]');
                    if (legacy && (legacy.textContent || '').includes('100%')) return true;
                    // 新版：匹配所有含 100% 的叶子文本节点（文件数 (1/1) 100% 等）
                    const candidates = Array.from(document.querySelectorAll('*')).filter(el => {
                        const text = (el.textContent || '').trim();
                        return el.children.length === 0 && text.includes('100%');
                    });
                    return candidates.length > 0;
                }""",
                timeout=120000
            )
            time.sleep(1)

            # 切分层级开关：文案可能随版本变化，用 includes 模糊匹配，并兼容 .arco-space
            log_step("配置切分层级开关")
            switched = page.evaluate('''
                () => {
                    const labels = ['按照默认标题级别切分', '按照默认层级切分'];
                    const elements = Array.from(document.querySelectorAll('*'));
                    for (const el of elements) {
                        const text = (el.textContent || '').trim();
                        if (!labels.some(label => text === label || text.includes(label))) continue;
                        // 只处理文本节点本身（避免父容器误命中）
                        if (el.children.length > 0) continue;
                        const parent = el.closest('.arco-space') || el.parentElement;
                        if (!parent) continue;
                        const switchBtn = parent.querySelector('button.arco-switch');
                        if (!switchBtn) continue;
                        if (switchBtn.getAttribute('aria-checked') !== 'true') {
                            switchBtn.click();
                        }
                        return true;
                    }
                    return false;
                }
            ''')
            if switched:
                time.sleep(0.5)
                print("已开启按标题级别切分开关")
            else:
                print("未找到切分层级开关（当前 UI 可能已调整，跳过）")

            # 标题级别复选框：新版 UI 可能用 radio「层级策略」替代，找不到则跳过
            for value in ['2', '3', '4', '5']:
                try:
                    label = page.locator(f'label:has(input[type="checkbox"][value="{value}"])').first
                    if label.is_visible():
                        label.click()
                        time.sleep(0.2)
                except Exception as e:
                    print(f"取消勾选级别 {value} 失败: {e}")

            time.sleep(0.5)

            # 分段字符数：优先用 id 片段（旧版），找不到则按标签文本定位（新版）
            try:
                chunk_size_input = page.locator('input[id*="ProcessRuleChunkSize"]').first
                if chunk_size_input.count() == 0 or not chunk_size_input.is_visible():
                    chunk_size_input = page.locator(
                        'input.arco-input-number-input:near(:text("分段字符数"))'
                    ).first
                if chunk_size_input.count() > 0 and chunk_size_input.is_visible():
                    chunk_size_input.fill('1200')
                    time.sleep(0.3)
                    print("分段字符数已设置为: 1200")
                else:
                    print("未找到分段字符数输入框，使用默认值")
            except Exception as e:
                print(f"设置分段字符数失败: {e}")

            # 「确认」按钮仅在某些版本出现，存在且可见才点击
            try:
                confirm_btn = page.locator('button:has-text("确认")').first
                if confirm_btn.count() > 0 and confirm_btn.is_visible():
                    confirm_btn.click()
                    time.sleep(0.5)
            except Exception as e:
                print(f"点击确认按钮失败: {e}")

            time.sleep(0.5)

            # 下一步：限定可见按钮，避免命中隐藏的同名元素
            log_step("点击下一步")
            next_button = page.locator('button:has-text("下一步"):visible').first
            next_button.click(timeout=30000)
            wait_for_upload_error_notification(page, wait_seconds=2.0)

            # 下一步后的最终确认：优先在当前可见弹窗/页面内查找
            log_step("点击最终确定")
            confirm_button = page.locator('button:has-text("确定"):visible').last
            if confirm_button.count() == 0:
                print("未找到最终确定按钮，检查页面是否已自动完成")
            else:
                confirm_button.click(timeout=30000)

            wait_for_upload_error_notification(page, wait_seconds=1.0)

            log_step("上传成功完成")

            delete_uploaded_file(str(file_path), delete)

            # 上传成功后刷新 storage_state（保持登录态有效）
            if auto_export:
                try:
                    print("正在刷新登录状态...")
                    context.storage_state(path=str(STORAGE_STATE_PATH))
                    print(f"✅ 登录状态已更新: {STORAGE_STATE_PATH}")
                except Exception as e:
                    print(f"刷新登录状态失败: {e}")
            else:
                print("提示：如需保持登录态，请运行: python session_manager.py login")

            return True

        except Exception as e:
            print(f"上传过程中出错: {e}")
            # 同时打印当前可见按钮，便于定位卡在哪一步
            try:
                visible_buttons = page.locator('button:visible').all_text_contents()
                print(f"出错时可见按钮: {[b.strip() for b in visible_buttons if b.strip()]}")
                print(f"出错时页面 URL: {page.url}")
            except Exception:
                pass
            screenshot_path = Path(__file__).parent / "error_screenshot.png"
            page.screenshot(path=str(screenshot_path), full_page=True)
            print(f"错误截图已保存: {screenshot_path}")
            raise

        finally:
            context.close()
            browser.close()


if __name__ == "__main__":
    args = parse_args()

    delete = args.delete and not args.no_delete

    try:
        upload_to_knowledge(args.file_path, args.headless, args.auto_export, delete)
        print("\n✅ 任务完成！文件已成功上传到知识库。")
        sys.exit(0)
    except Exception as e:
        print(f"\n❌ 任务失败: {e}")
        sys.exit(1)
