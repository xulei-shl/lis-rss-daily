import argparse
import asyncio
import sys
import json
import re
import pyperclip
from pathlib import Path

from playwright.async_api import async_playwright
import os
from dotenv import load_dotenv

load_dotenv()

URL = os.getenv("HIAGENT_PDF_URL")
ERROR_KEYWORDS = ["无法访问", "无法生成", "抱歉，", "出错了", "请求异常，请稍后重试", "请求异常"]
# 错误消息前缀模式：只匹配以这些词开头的短消息（<200字），避免误杀正常摘要中的用词
ERROR_PREFIX_PATTERNS = [
    r"无法访问",
    r"无法生成",
    r"抱歉，",
    r"出错了",
    r"请求异常",
]
# HiAgent agent 本身执行失败（工具未授权 / 入参错误 / 网络异常），返回的不是摘要。
# 错误信息会附带 tool 调用异常和请求详情，长度可能超过 200 字，不能受短消息长度限制。
FATAL_ERROR_PATTERNS = [
    r"agent\s*执行出错",
    r"执行出错.*(?:工具未授权|入参错误|网络异常)",
]
COPY_ICON_SEL = "svg.hiagent-icon-copy-areality, svg.copy-icon"
RESULT_SELECTORS = [
    '.message-content',
    '.markdown-body',
    '[class*="message"][class*="content"]',
    '.react-markdown',
    '.prose',
    '[class*="chat-message"]',
    '[class*="ai-response"]',
    '[class*="assistant-message"]',
    '[class*="msg-item"]',
    '.message-text',
    '.msg-content',
]


def is_error_result(result: str) -> bool:
    """判断 HiAgent 返回内容是否为错误信息。"""
    if not result:
        return False
    text = result.strip()
    if any(re.search(p, text, re.IGNORECASE) for p in FATAL_ERROR_PATTERNS):
        return True
    # 仅当结果较短（<200字）且以错误关键词开头时才判定为错误，避免正常摘要中包含这些词被误杀
    return len(text) < 200 and any(
        re.match(p, text, re.IGNORECASE) for p in ERROR_PREFIX_PATTERNS
    )


async def main(pdf_path: str, md_path: str = None, headless: bool = True, delete_pdf: bool = True):
    result = None
    error_msg = None

    try:
        pdf_path_obj = Path(pdf_path)

        if not pdf_path_obj.is_absolute():
            if not pdf_path_obj.exists():
                cwd_path = Path.cwd() / pdf_path_obj
                if cwd_path.exists():
                    pdf_path_obj = cwd_path
                else:
                    error_msg = f"PDF文件不存在: {pdf_path}"
                    print(json.dumps({"status": "error", "message": error_msg}))
                    return

        if not pdf_path_obj.exists():
            error_msg = f"PDF文件不存在: {pdf_path}"
            print(json.dumps({"status": "error", "message": error_msg}))
            return

        pdf_path = str(pdf_path_obj.resolve())

        if md_path is None:
            md_path = str(pdf_path_obj.with_suffix(".md"))
        else:
            md_path = str(Path(md_path).resolve())

        async with async_playwright() as p:
            browser = await p.chromium.launch(headless=headless)

            context = await browser.new_context(
                permissions=["clipboard-read", "clipboard-write"],
            )
            page = await context.new_page()

            await page.goto(URL)
            await page.wait_for_load_state("networkidle")

            agent_info_selector = ".agent-info-X_bxnfv.center"
            try:
                await page.wait_for_selector(agent_info_selector, timeout=3000)
            except Exception:
                new_chat_button = page.locator("button:has-text('新增会话')")
                await new_chat_button.click()
                await page.wait_for_load_state("networkidle")

            upload_input = page.locator('input[type="file"]')
            await upload_input.set_input_files(pdf_path)
            await page.wait_for_timeout(1000)

            baseline_copy_count = await page.evaluate(f"""
                () => document.querySelectorAll('{COPY_ICON_SEL}').length
            """)
            baseline_body_len = await page.evaluate("() => (document.body?.innerText || '').length")

            send_button = page.locator(".send-button-nkISIzC:not(.disabled-aewpicp)")
            await send_button.click()

            for i in range(180):
                count = await page.evaluate(f"""
                    () => document.querySelectorAll('{COPY_ICON_SEL}').length
                """)
                if count > baseline_copy_count:
                    break
                await page.wait_for_timeout(1000)
            else:
                raise Exception("等待 AI 结果超时（3 分钟）")

            copy_icon_el = await page.evaluate_handle(f"""
                () => {{
                    const icons = document.querySelectorAll('{COPY_ICON_SEL}');
                    return icons[icons.length - 1];
                }}
            """)
            copy_icon = copy_icon_el.as_element()
            if not copy_icon:
                raise Exception("未找到复制图标")

            result = ""
            await page.bring_to_front()
            for attempt in range(3):
                await copy_icon.scroll_into_view_if_needed()
                await page.wait_for_timeout(200)
                clip_before = await page.evaluate("""
                    () => navigator.clipboard.readText().catch(() => '')
                """)
                await copy_icon.click()
                await page.wait_for_timeout(500)
                clip_after = await page.evaluate("""
                    () => navigator.clipboard.readText().catch(() => '')
                """)
                if clip_after and clip_after != clip_before and len(clip_after) > 100:
                    result = clip_after
                    break

            if not result or len(result) < 100:
                pyperclip.copy('')
                await page.wait_for_timeout(200)
                await copy_icon.scroll_into_view_if_needed()
                await copy_icon.click()
                await page.wait_for_timeout(500)
                result = pyperclip.paste()

            if not result or len(result) < 100:
                result = await page.evaluate(f"""
                    () => {{
                        const selectors = {json.dumps(RESULT_SELECTORS)};
                        for (const selector of selectors) {{
                            const nodes = document.querySelectorAll(selector);
                            if (nodes.length > 0) {{
                                const parts = [];
                                for (const node of nodes) {{
                                    const t = (node.innerText || '').trim();
                                    if (t) parts.push(t);
                                }}
                                const text = parts.join('\\n').trim();
                                if (text.length >= 100) return text;
                            }}
                        }}
                        const icons = document.querySelectorAll('{COPY_ICON_SEL}');
                        if (icons.length > 0) {{
                            let parent = icons[icons.length - 1].parentElement;
                            for (let depth = 0; parent && depth < 10; depth++) {{
                                const dt = (parent.innerText || '').trim();
                                if (dt.length >= 100) {{
                                    const ae = parent.querySelector('.message-actions, [class*=\"actions\"]');
                                    const clean = ae ? dt.replace(ae.innerText || '', '').trim() : dt;
                                    if (clean.length >= 100) return clean;
                                }}
                                parent = parent.parentElement;
                            }}
                        }}
                        const fullText = (document.body?.innerText || '').trim();
                        const newText = fullText.slice({baseline_body_len}).trim();
                        if (newText.length >= 100) return newText;
                        if (fullText.length >= 100) return fullText;
                        return fullText;
                    }}
                """)

            result_length = len(result) if result else 0

            if is_error_result(result):
                error_msg = "检测到错误内容"
                await browser.close()
                print(json.dumps({"status": "error", "message": error_msg}))
                return

            if result:
                with open(md_path, "w", encoding="utf-8") as f:
                    f.write(result)

            if delete_pdf:
                try:
                    pdf_path_obj.unlink()
                except Exception:
                    pass

            await browser.close()

            result_json = json.dumps({
                "status": "success",
                "md_path": md_path,
                "chars": result_length
            })
            print(result_json, flush=True)

    except asyncio.TimeoutError:
        print(json.dumps({
            "status": "error", 
            "message": "处理超时(5分钟)"
        }))
    except Exception as e:
        print(json.dumps({
            "status": "error", 
            "message": str(e)
        }))


if __name__ == "__main__":
    import io

    if sys.stdin.encoding.lower() != 'utf-8':
        sys.stdin = io.TextIOWrapper(sys.stdin.buffer, encoding='utf-8')
    if sys.stdout.encoding.lower() != 'utf-8':
        sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
    if sys.stderr.encoding.lower() != 'utf-8':
        sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding='utf-8')

    parser = argparse.ArgumentParser(description="HiAgent PDF处理脚本")
    parser.add_argument("pdf_path", help="PDF文件路径（必备）")
    parser.add_argument("--md", "-m", help="MD保存路径（可选，默认与PDF同目录同名）")
    parser.add_argument("--headed", action="store_true", help="有头模式（显示浏览器窗口，默认无头）")
    parser.add_argument("--delete", "-d", action="store_true", help="上传后删除本地 PDF 文件（默认删除）")
    parser.add_argument("--no-delete", action="store_true", help="上传后保留本地 PDF 文件")

    args = parser.parse_args()

    delete_pdf = args.delete and not args.no_delete

    asyncio.run(main(args.pdf_path, args.md, headless=not args.headed, delete_pdf=delete_pdf))