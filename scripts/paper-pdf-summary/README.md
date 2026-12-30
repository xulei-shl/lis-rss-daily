# 论文 PDF 摘要工作流

自动化论文 PDF 下载、AI 总结和多系统分发的完整工作流系统。

## 功能特性

- **多 PDF 源下载**：支持智社科、万方、CNKI 等多个数据库
- **智能 PDF 验证**：自动验证下载的 PDF 文件名与文章标题匹配
- **AI 摘要生成**：通过 HiAgent 自动生成论文摘要（Markdown 格式）
- **多系统并行上传**：同时上传到摘要到 HiAgent RAG、LIS-RSS、Memos
- **统一推送渠道**：处理完成后调用主项目统一推送渠道，按主项目配置发送 Telegram / 企业微信
- **每日处理报告**：生成详细的每日处理结果报告
- **断点恢复机制**：支持中断后恢复处理

## 项目结构

```
paper-pdf-summary/
├── config/                    # 配置文件目录
│   ├── config.yaml           # 主配置文件
│   └── journals_list.yaml    # 期刊白名单
├── pdf-download/               # PDF 下载脚本
│   ├── zhesheke_pdf_download.py
│   ├── wanfang_pdf_download.py
│   └── cnki_pdf_download.py
├── pdf-summary/              # PDF 总结脚本
│   └── hiagent_upload.py
├── summary-update/            # 上传脚本
│   ├── hiagent-rag-upload/
│   ├── lis-rss-summary-update/
│   └── memos/
├── wechat/                   # 企业微信推送模块
│   ├── client.py             # WeChat 客户端
│   └── message_formatter.py   # 消息格式化器
├── telegram-bot/           # Telegram Bot 模块 (Node.js)
│   ├── index.ts            # Bot 核心逻辑
│   ├── logger.ts           # 日志模块
│   ├── package.json        # 依赖配置
│   └── tsconfig.json       # TypeScript 配置
├── utils/                    # 工具模块
│   ├── database.py          # 数据库操作
│   ├── pdf_downloader.py     # PDF 下载器
│   ├── pdf_validator.py     # PDF 验证器
│   ├── pdf_summarizer.py   # PDF 总结器
│   ├── summary_uploader.py  # 并行上传器
│   └── logger.py           # 日志记录器
├── download/                  # 下载文件存储目录
├── logs/                     # 每日日志目录
├── docs/
├── deploy/                   # 部署配置文件
│   ├── paper-pdf-api.service              # systemd 服务配置（API）
│   ├── paper-pdf-summary-telegram.service # systemd 服务配置（Telegram Bot）
│   └── paper-pdf-summary-logrotate        # cron.log 日志轮转配置
├── main.py                   # 主入口脚本
├── start_telegram_bot.sh     # Telegram Bot 启动脚本
├── .env.example              # 环境变量模板
└── README.md                 # 本文档
```

## 安装

### 1. 克隆项目

```bash
cd /opt/lis-rss-daily/scripts/paper-pdf-summary
```

### 2. 配置环境变量

复制环境变量模板并填写实际值：

```bash
cp .env.example .env
```

编辑 `.env` 文件，配置以下以下服务：

#### Memos 配置
```env
MEMOS_BASE_URL=https://your-memos-instance.com
MEMOS_ACCESS_TOKEN=memos_pat_your_token_here
```

#### LIS-RSS 配置
```env
LIS_RSS_API_URL=https://your-lis-rss.com
LIS_RSS_USERNAME=your_username
LIS_RSS_PASSWORD=your_password
```

#### 主项目统一推送配置
```env
# 主项目地址；不配置时默认回退使用 LIS_RSS_API_URL
BASE_URL=https://your-lis-rss.com

# 主项目 CLI API 密钥，用于调用统一推送接口
CLI_API_KEY=your_cli_api_key_here

# 接收 PDF 总结推送的主项目用户 ID，默认 1
PDF_SUMMARY_NOTIFY_USER_ID=1
```

#### HiAgent RAG 知识库配置
```env
WorkspaceType=personal
WorkspaceID=your_workspace_id
DatasetID=your_knowledge_id
```

#### HiAgent PDF 总结配置
```env
HIAGENT_PDF_URL=https://your-hiagent-pdf-url.com
```

#### 脚本侧企业微信配置（可选）
```env
PDF_SUMMARY_PUSH_WECHAT=false
WECHAT_WEBHOOK_KEY=your_wechat_webhook_key_here
```

> `PDF_SUMMARY_PUSH_WECHAT=false` 时，脚本默认不走内部企业微信 Webhook，仅在 Telegram `/papers ... --wechat` 时强制推送全文。
> `PDF_SUMMARY_PUSH_WECHAT=true` 时，脚本会默认将生成的 Markdown 全文推送到脚本内企业微信 Webhook。
> `WECHAT_WEBHOOK_KEY` 仅对脚本内部企业微信模块有效，不影响主项目统一推送。

### 3. 配置虚拟环境

```bash
# 本项目直接复用主项目虚拟环境（Python 3.14）
/opt/lis-rss-daily/lis-rss/bin/python --version
```

### 4. 安装依赖

```bash
# 安装 Camoufox（如需要）
pip install camoufox[geoip]

# 安装 Playwright 浏览器（必须为运行用户安装）
playwright install chromium

# 安装 PDF 处理、剪贴板等依赖
pip install pymupdf pyperclip aiohttp

# 安装 xclip（pyperclip 在 Linux 下需要）
apt-get install xclip
```

### 5. 目录权限初始化

首次部署或切换运行用户后，必须修复目录权限：

```bash
# 当前部署以 root 运行，修复所有需要写入的目录权限
chown -R root:root /opt/lis-rss-daily/scripts/paper-pdf-summary/download/
chown -R root:root /opt/lis-rss-daily/scripts/paper-pdf-summary/logs/
chown -R root:root /opt/lis-rss-daily/scripts/paper-pdf-summary/pdf-download/cnki_session/
chown -R root:root /opt/lis-rss-daily/scripts/paper-pdf-summary/summary-update/hiagent-rag-upload/
```

### 6. Camoufox 浏览器初始化

需要为运行用户初始化 Camoufox 浏览器：

```bash
# 以运行用户身份执行（关键：设置正确的 HOME 环境变量）
HOME=/root /opt/lis-rss-daily/lis-rss/bin/python -c 'from camoufox.sync_api import Camoufox; from camoufox.addons import DefaultAddons; Camoufox(headless=True, geoip=False, exclude_addons=[DefaultAddons.UBO])'
```

> **注意**：Camoufox 默认会尝试下载 UBO 插件，但国内网络可能导致下载失败。上述命令会初始化浏览器并跳过 UBO 插件。如果后续运行仍遇到 `InvalidAddonPath: manifest.json is missing` 错误，手动删除损坏的插件目录：
> ```bash
> rm -rf /root/.cache/camoufox/addons/UBO
> ```

## 配置说明

### config.yaml

主配置文件包含以下部分：

#### 数据库配置
```yaml
database:
  path: "/opt/lis-rss-daily/data/rss-tracker.db"
```

#### 处理限制
```yaml
daily_process_limit: 3  # 每日最多处理的文章数量
max_runtime_minutes: 60  # 每日最大运行时间（分钟），超过则停止
max_attempts: 10          # 最大尝试次数（含成功和失败）
retry_intervals: [10, 20, 30]  # 失败重试间隔（秒）
```

#### PDF 下载配置
```yaml
pdf_download:
  priority_scripts:          # 下载脚本优先级
    - "pdf-download/zhesheke_pdf_download.py"
    - "pdf-download/wanfang_pdf_download.py"
    - "pdf-download/cnki_pdf_download.py"
  max_retries: 1            # 每个脚本最大重试次数
  match_threshold: 0          # PDF 文件名匹配阈值（0=完全匹配）
```

#### PDF 总结配置
```yaml
pdf_summary:
  script: "pdf-summary/hiagent_upload.py"
  # 必须为 false：每日 cron 与手动/API 的 PDF 需要暂存后同步到 LIS-WIKI。
  delete_pdf: false
```

#### PDF 暂存配置
```yaml
storage:
  archive_enabled: true       # 是否启用 PDF 暂存/收件箱
  archive_root: "pdf_staging" # 暂存根目录，daily/ 与 api/ 均按 <YYYY-MM-DD>/<article_id>.pdf 存放
```

> 每日 cron 与手动/API 路径都在 LIS-RSS 数据库提交成功后才归档 PDF：
> 每日 cron 移入 `pdf_staging/daily/<YYYY-MM-DD>/`；
> 手动 `--title --id` 与 API `/process`（有效 `id`）移入 `pdf_staging/api/<YYYY-MM-DD>/` 收件箱。
> 随后由 `scripts/lis-wiki/sync_to_wiki.py` 按白名单策略复制到 LIS-WIKI 并删除暂存文件，
> 收件箱中被策略拒绝的 PDF 会自动清理；未写库的手动/API PDF 仍立即删除。

#### 上传配置
```yaml
summary_upload:
  hiagent_rag:
    enabled: true
    script: "summary-update/hiagent-rag-upload/upload_knowledge.py"
    delete_md: true

  lis_rss:
    enabled: true
    script: "summary-update/lis-rss-summary-update/update_summary.py"

  memos:
    enabled: true
    script: "summary-update/memos/memos_client.py"

  wechat:
    enabled: true
    # 仅脚本内部企业微信推送使用
    # 当前 main.py 默认改为调用主项目统一推送渠道
    timeout: 30
    max_retries: 2
```

##### 推送配置说明
- `summary_upload.wechat.enabled`: 是否保留脚本内部企业微信推送能力
- `timeout`: 请求超时时间（秒）
- `max_retries`: 失败重试次数

**主项目统一推送环境变量**：在 `.env` 文件中添加：
```env
BASE_URL=https://your-lis-rss.com
CLI_API_KEY=your_cli_api_key_here
PDF_SUMMARY_NOTIFY_USER_ID=1
```

**当前行为**：
- `main.py` 在摘要生成并完成上传后，会调用主项目 `/api/pdf-summary/notify/cli`
- 实际发送渠道由主项目统一控制，包括 Telegram 和企业微信
- 同时可选启用脚本内部企业微信全文推送，开关由 `PDF_SUMMARY_PUSH_WECHAT` 控制
- `WECHAT_WEBHOOK_KEY` 仅对脚本内部企业微信模块有效，不影响主项目统一推送

## 使用方法

### 完整工作流（数据库模式）

```bash
# 以 root 运行（当前部署方式，cron 也以 root 执行）
cd /opt/lis-rss-daily/scripts/paper-pdf-summary && /opt/lis-rss-daily/lis-rss/bin/python main.py
```

### 直接处理指定论文

跳过数据库查询，直接处理指定的论文。

```bash
# 带文章ID：包含 LIS-RSS API 调用
cd /opt/lis-rss-daily/scripts/paper-pdf-summary && /opt/lis-rss-daily/lis-rss/bin/python main.py --title '论文题名' --id 1984

# 不带文章ID：跳过 LIS-RSS API 调用
cd /opt/lis-rss-daily/scripts/paper-pdf-summary && /opt/lis-rss-daily/lis-rss/bin/python main.py --title '论文题名'
```

```bash
# ssh远程使用时
# 带文章ID：包含 LIS-RSS API 调用
cd /opt/lis-rss-daily/scripts/paper-pdf-summary && xvfb-run -a /opt/lis-rss-daily/lis-rss/bin/python main.py --title '论文题名' --id 1984

# 不带文章ID：跳过 LIS-RSS API 调用
cd /opt/lis-rss-daily/scripts/paper-pdf-summary && xvfb-run -a /opt/lis-rss-daily/lis-rss/bin/python main.py --title '论文题名'
```

**参数说明**：
- `--title`：论文题名（PDF 下载检索词，必需）
- `--id`：文章 ID（可选）
  - 提供 ID：执行完整流程，包含 LIS-RSS API 调用
  - 不提供 ID：跳过 LIS-RSS API 调用，只执行 HiAgent RAG、Memos，并调用主项目统一推送
- `--skip-wechat`：跳过最终通知发送（历史参数名保留，当前实际含义是跳过主项目统一推送）
- `PDF_SUMMARY_PUSH_WECHAT`：控制是否默认启用脚本内部企业微信全文推送

### 定时任务配置

系统已配置为每天早上 7:00 自动执行脚本，使用 **root 用户的 crontab**（当前部署以 root 运行，虚拟环境复用主项目的 `/opt/lis-rss-daily/lis-rss`）。

**当前配置：**
- 执行时间：每天早上 7:00
- 执行用户：root
- 虚拟环境：`/opt/lis-rss-daily/lis-rss/bin/python`
- 脚本：`main.py`
- 日志：`/opt/lis-rss-daily/scripts/paper-pdf-summary/logs/cron.log`
- 推送方式：调用主项目统一推送渠道（Telegram / 企业微信）

**Crontab 条目：**
```cron
0 7 * * * cd /opt/lis-rss-daily/scripts/paper-pdf-summary && /opt/lis-rss-daily/lis-rss/bin/python main.py >> /opt/lis-rss-daily/scripts/paper-pdf-summary/logs/cron.log 2>&1
```

> 重新部署或迁移主机后必须重新安装这个条目，否则任务不会被拉起（表现为当天没有报告、也没有 `logs/cron.log`）。

**常用操作：**
```bash
# 查定时任务
crontab -l

# 编辑定时任务
crontab -e

# 删除定时任务（小心！）
crontab -r

# 查看执行日志
tail -f /opt/lis-rss-daily/scripts/paper-pdf-summary/logs/cron.log
```

### 处理流程

工作流自动执行以下步骤：

1. **获取待处理数据**：从数据库查询符合期刊白名单的待处理文章
2. **PDF 下载**：按优先级尝试多个下载源
3. **PDF 验证**：验证文件名与文章标题匹配
4. **AI 总结**：调用 HiAgent 生成 Markdown 格式摘要
5. **并行上传**：同时上传到三个子系统
   - HiAgent RAG 知识库
   - LIS-RSS 系统（更新 ai_summary 字段）
   - Memos（创建论文笔记）
6. **统一推送**：调用主项目统一推送渠道发送 PDF 总结
   - Telegram：按主项目 `pdf_summary` 接收配置发送
   - 企业微信：按主项目 webhook `pdf_summary` 配置发送
7. **生成报告**：生成每日处理报告

### 运行模式对比

| 模式 | 触发方式 | 步骤1-4 | 步骤5上传 | 步骤6通知 | 适用场景 |
|------|---------|--------|-----------|-----------|---------|
| **数据库模式** | cron定时任务 | ✅ | ✅ 完整 | ✅ 主项目统一推送 | 每日自动处理 |
| **命令行模式** | 直接运行 `main.py --title xxx` | ✅ | ✅ 完整 | ✅ 主项目统一推送 | 手动单篇处理 |

**说明**：
- 步骤1-4：获取文章 → PDF下载 → PDF验证 → AI总结
- 步骤5：上传到 HiAgent RAG、LIS-RSS、Memos
- 步骤6：调用主项目统一推送渠道发送 Telegram / 企业微信

## 日志和报告

### 每日日志

日志文件保存在 `logs/` 目录，按日期命名：

```
logs/2026-03-18.md
```

### 处理报告

每日报告包含：
- 处理概览（成功/失败统计）
- 成功记录列表
- 失败记录列表（含失败原因）

## Telegram Bot

通过 Telegram Bot 远程触发论文处理，支持 `/start`、`/help`、`/papers` 命令。

### 环境配置

在 `.env` 文件中添加：

```bash
# Telegram Bot 配置
# 从 @BotFather 获取 Bot Token
TELEGRAM_BOT_TOKEN=your_telegram_bot_token
# 可选：允许的用户ID，不设置则不限制
TELEGRAM_USER_ID=your_telegram_user_id

# API 地址（默认 http://localhost:8081）
TELEGRAM_API_URL=http://localhost:8081
# 等待任务完成的总截止时间（秒）。异步提交+轮询模式：任务阶段变化会实时推送进度；
# 超时仅中断等待并提示，不影响 Python 端任务继续执行
TELEGRAM_API_TIMEOUT=600

# HTTP 代理（已废弃，当前网络可直连 Telegram）
# 如需使用代理，取消注释并设置 TELEGRAM_HTTP_PROXY
# TELEGRAM_HTTP_PROXY=http://127.0.0.1:7890
```

### 启动方式

#### systemd 服务（推荐，开机自启）

```bash
# 安装服务
sudo cp deploy/paper-pdf-summary-telegram.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable paper-pdf-summary-telegram

# 启动服务
sudo systemctl start paper-pdf-summary-telegram

# 常用命令
sudo systemctl status paper-pdf-summary-telegram  # 查看状态
sudo systemctl restart paper-pdf-summary-telegram  # 重启
sudo systemctl stop paper-pdf-summary-telegram     # 停止
```

#### 手动运行

```bash
cd /opt/lis-rss-daily/scripts/paper-pdf-summary/telegram-bot
npx tsx index.ts
```

### 命令说明

| 命令 | 说明 |
|------|------|
| `/start` | 欢迎信息 |
| `/help` | 使用帮助 |
| `/papers <标题> [@ID] [--wechat]` | 触发论文处理 |

### 使用示例

```
/papers Attention Is All You Need
/papers Attention Is All You Need @123
/papers Attention Is All You Need --wechat
/papers Attention Is All You Need @123 --wechat
```

- `<标题>`：论文标题（必填）
- `@ID`：LIS-RSS系统ID（可选，不传则跳过LIS-RSS上传）
- `--wechat`：强制启用脚本内部企业微信全文推送；不传时按 `.env` 中 `PDF_SUMMARY_PUSH_WECHAT` 决定

### 日志

Bot 日志保存在 `logs/telegram-node.log`

### 注意事项

- 同一时间只能处理一个任务
- Bot 使用 Node.js + undici ProxyAgent 连接 Telegram
- 修改 `.env` 或 Telegram Bot / API 代码后，需要重启对应服务进程才能生效

## 故障排查

### PDF 下载失败

检查：
1. 网络连接是否正常
2. 下载源网站是否可访问
3. PDF 下载脚本配置是否正确

### Camoufox 浏览器启动失败

**常见错误**：`InvalidAddonPath: manifest.json is missing`

**原因**：Camoufox 的 UBO 插件下载失败或损坏

**解决方案**：
```bash
# 1. 删除损坏的插件目录
rm -rf ~/.cache/camoufox/addons/UBO

# 2. 重新初始化（跳过 UBO 插件）
HOME=/root /opt/lis-rss-daily/lis-rss/bin/python -c 'from camoufox.sync_api import Camoufox; from camoufox.addons import DefaultAddons; Camoufox(headless=True, geoip=False, exclude_addons=[DefaultAddons.UBO])'
```

### Playwright 浏览器未安装

**常见错误**：`BrowserType.launch: Executable doesn't exist`

**解决方案**：
```bash
# 必须为运行用户安装 Playwright 浏览器
HOME=/root /opt/lis-rss-daily/lis-rss/bin/python -m playwright install chromium
```

### pyperclip 复制机制缺失

**常见错误**：`Pyperclip could not find a copy/paste mechanism`

**解决方案**：
```bash
apt-get install xclip
```

### 目录权限问题

**常见错误**：`Permission denied` 对 `logs/`, `download/`, `cnki_session/` 等目录

**解决方案**：
```bash
chown -R root:root /opt/lis-rss-daily/scripts/paper-pdf-summary/download/
chown -R root:root /opt/lis-rss-daily/scripts/paper-pdf-summary/logs/
chown -R root:root /opt/lis-rss-daily/scripts/paper-pdf-summary/pdf-download/cnki_session/
chown -R root:root /opt/lis-rss-daily/scripts/paper-pdf-summary/summary-update/hiagent-rag-upload/
```

### PDF 验证失败

检查：
1. 下载的 PDF 文件名是否正确
2. 文件名匹配阈值配置（`match_threshold`）
3. 查看日志中的详细匹配原因

### PDF 总结超时

系统支持自动恢复机制：
- 即使脚本超时，只要 MD 文件已生成，会继续处理
- 检查 `download/` 目录下的 MD 文件是否有效

### 上传失败

检查：
1. 对应服务的环境变量是否正确配置
2. 服务是否可访问
3. 查看各子系统的详细错误日志

### 定时任务未执行（cron 停摆）

**现象**：到点没有收到推送，`logs/` 下当天也没有生成报告。

**1. 先确认任务是否真的启动过**

cron 会把 `main.py` 的全部输出追加到 `logs/cron.log`：

```bash
ls -la logs/cron.log logs/$(date +%F).md download/$(date +%F)/
```

若 `cron.log` 最后写入时间停留在几天前，且当天报告、`download/日期/` 目录都不存在，说明脚本根本没被拉起 —— 问题在 cron 侧，不是本模块的下载/总结逻辑。

**2. 确认 crontab 与 cron 服务状态**

```bash
crontab -l
systemctl status cron --no-pager
```

**3. 确认 cron 是否真的在执行作业**

每条作业启动时系统日志都会有一条 `CMD` 记录（`main.py` 的记录在每天 07:00 前后）：

```bash
sudo journalctl -u cron --since "-3 days" | grep "CMD" | tail
```

若连 root 的 `debian-sa1`（每 10 分钟一次）都停了，说明是整个 cron 停摆，而不是单个任务的问题。

**4. 判断 cron 是否“活着但不干活”**

典型症状：进程在、每分钟照常醒来做配置检查，却不再触发任何作业，也不报错。用 strace 观察 1~2 分钟即可区分：

```bash
sudo strace -f -tt -e trace=clone,execve,openat,newfstatat,clock_nanosleep -p $(pgrep -x cron)
```

只有 `openat`/`newfstatat` 配置检查和 `clock_nanosleep(60)` 心跳、没有任何 `clone`/`execve`，就是这个状态。它**不会自行恢复**（cron 仅在配置文件 mtime 变化时才重载），重启即可：

```bash
sudo systemctl restart cron
# 重启后 10 分钟内应出现 root 的 debian-sa1 记录，用来确认调度恢复
sudo journalctl -u cron --since "-15 min" | tail
```

> 已知触发原因之一：根磁盘 I/O 异常（内核日志出现 `ataX.00 ... frozen`、`I/O error, dev sdX, sector ...`）会让 cron 内存中的作业表失效。因此恢复调度后还要顺带检查磁盘健康，见下一节。

### 僵留进程（Xvfb / PDF 下载脚本）

`xvfb-run` 拉起浏览器后，若下载脚本卡死或被强杀，`Xvfb` 与 `wanfang_pdf_download.py` 会变成 `PPID=1` 的孤儿进程长期驻留，占用 `DISPLAY :99`、内存和浏览器资源：

```bash
# 查找（重点看运行时长，正常单篇任务不会跑几小时以上）
ps -eo pid,ppid,lstart,etime,cmd | grep -E "Xvfb|xvfb-run|_pdf_download|run-driver" | grep -v grep
```

清理前务必确认当前没有正在进行的处理任务，避免误杀正常作业：

```bash
ps -eo pid,cmd | grep main.py | grep -v grep   # 应为空

sudo kill -TERM <pid> ...                      # 先 TERM；仍不退出再 kill -KILL
```

收尾：

```bash
# 清理残留的临时目录（Xvfb 退出会自行回收 /tmp/.X11-unix/X99 socket）
ls -ld /tmp/xvfb-run.*
sudo rm -rf /tmp/xvfb-run.XXXXXX

# 确认 cron 的 cgroup 里只剩主进程
systemctl status cron --no-pager | sed -n '/CGroup/,$p'
```

## 部署检查清单

首次部署或重新部署时，按以下顺序执行：

### 1. 环境检查
```bash
# 确认虚拟环境存在
ls -la /opt/lis-rss-daily/lis-rss/bin/python

# 确认 Python 版本
/opt/lis-rss-daily/lis-rss/bin/python --version
```

### 2. 安装 Python 依赖
```bash
/opt/lis-rss-daily/lis-rss/bin/pip install camoufox[geoip] pymupdf pyperclip aiohttp
```

### 3. 安装系统依赖
```bash
apt-get install xclip
```

### 4. 为运行用户安装浏览器
```bash
# 安装 Playwright 浏览器
HOME=/root /opt/lis-rss-daily/lis-rss/bin/python -m playwright install chromium

# 初始化 Camoufox 浏览器（跳过 UBO 插件）
HOME=/root /opt/lis-rss-daily/lis-rss/bin/python -c 'from camoufox.sync_api import Camoufox; from camoufox.addons import DefaultAddons; Camoufox(headless=True, geoip=False, exclude_addons=[DefaultAddons.UBO])'
```

### 5. 修复目录权限
```bash
chown -R root:root /opt/lis-rss-daily/scripts/paper-pdf-summary/download/
chown -R root:root /opt/lis-rss-daily/scripts/paper-pdf-summary/logs/
chown -R root:root /opt/lis-rss-daily/scripts/paper-pdf-summary/pdf-download/cnki_session/
chown -R root:root /opt/lis-rss-daily/scripts/paper-pdf-summary/summary-update/hiagent-rag-upload/
```

### 6. 安装 cron 定时任务
```bash
# 重复执行不会产生重复行
( crontab -l 2>/dev/null | grep -v 'paper-pdf-summary' ; echo '0 7 * * * cd /opt/lis-rss-daily/scripts/paper-pdf-summary && /opt/lis-rss-daily/lis-rss/bin/python main.py >> /opt/lis-rss-daily/scripts/paper-pdf-summary/logs/cron.log 2>&1' ) | crontab -
crontab -l
```

### 7. 测试运行
```bash
# 测试单篇论文处理
cd /opt/lis-rss-daily/scripts/paper-pdf-summary && /opt/lis-rss-daily/lis-rss/bin/python main.py --title '测试论文标题'
```

### 8. 验证结果
- 检查 `download/` 目录是否有 PDF 文件
- 检查 `logs/` 目录是否有当日日志
- 检查 LIS-RSS 系统是否有 AI 总结更新
- 检查 Memos 是否有新笔记

## 技术栈

- **Python 3.12+**：PDF 下载、总结和上传核心逻辑
- **Node.js**：Telegram Bot（undici ProxyAgent）
- **Playwright**：浏览器自动化
- **Camoufox**：反检测浏览器
- **PyYAML**：配置文件解析
- **Asyncio**：异步并行处理

## 开发

### 添加新的 PDF 下载源

1. 在 `pdf-download/` 目录创建新的下载脚本
2. 在 `config/config.yaml` 中添加到 `priority_scripts`

### 添加新的上传子系统

1. 在 `summary-update/` 创建新的上传模块
2. 在 `utils/summary_uploader.py` 添加新的上传函数
3. 在 `config/config.yaml` 中配置启用


## 维护

### 常见任务

**清理旧日志**：
```bash
find logs/ -name "*.md" -mtime +30 -delete
```

**清理下载文件**：
```bash
find download/ -type f -mtime +7 -delete
```

**备份配置**：
```bash
tar -czf config-backup-$(date +%Y%m%d).tar.gz config/
```

### 日志轮转

`logs/cron.log` 使用系统 logrotate 轮转：每日执行，保留 14 份并压缩，单个文件超过 20MB 时提前轮转（防止异常刷屏把日志撑大）。

```bash
# 安装（首次部署或配置更新后）
sudo cp deploy/paper-pdf-summary-logrotate /etc/logrotate.d/paper-pdf-summary

# 校验配置（-d 只检查，不实际轮转）
sudo logrotate -d /etc/logrotate.d/paper-pdf-summary

# 手动立即轮转
sudo logrotate -f /etc/logrotate.d/paper-pdf-summary
```

- 轮转生成的新日志为 `0664 root:root`，cron 作业（root 用户）可直接写入
- 归档文件为 `logs/cron.log.N.gz`，编号越大越旧；`logs/` 下的每日报告（`*.md` / `*.json`）不参与轮转，按需用上面的「清理旧日志」命令处理
- 依赖系统 `logrotate.timer`，可用 `systemctl status logrotate.timer` 查看下次执行时间
