# LIS-RSS → LIS-WIKI 同步脚本

把 LIS-RSS 中符合同步集合的文献（元数据 + PDF）增量写入 LIS-WIKI 的
`lis_wiki.db.article_tasks`，供 wiki 每 5 天流水线消费。

同步集合按 `article_id` 取并集，天然不会重复：

- **无条件白名单期刊文章**：命中 `scripts/lis-wiki/journals_list.yaml`，不论
  `ai_summary` 是否有值；
- **摘要白名单期刊文章**：命中 `scripts/lis-wiki/journals_summary_list.yaml`，
  **且** `ai_summary` 非空时才同步。

设计契约见 `docs/lis-wiki-脚本/LIS-RSS同步脚本需求.md`。本脚本只写
`article_tasks`，不写 `sync_jobs`、`concepts` 等其它表。

## 数据来源与边界

```
paper-pdf-summary/pdf_staging/
├── daily/2026-11-26/12345.pdf   # 每日 cron 自动产生，进入 wiki
├── api/2026-11-26/12347.pdf     # 手动/API 总结收件箱，按同一同步集合入库或自动清理
├── history/12346.pdf            # 可选，历史 PDF 补下载脚本可放这里
└── manual/...                   # 遗留目录，明确忽略
```

- **每日 cron 与成功写库的手动/API 总结都会进入 LIS-WIKI**：每日 cron 的 PDF
  进入 `daily/`；手动 `--title --id` 与 API `/process`（有效 `id`）的 PDF 进入
  `api/` 收件箱。两条路径都必须在 LIS-RSS 数据库提交成功（`ai_summary` 已落库）
  后才归档；未写库、LIS-RSS 推送关闭或没有 `id` 的 PDF 仍由 `paper-pdf-summary`
  立即删除。
- 同步脚本对 `api/` 收件箱按同一同步集合判定：命中则入库并删除暂存 PDF；
  被策略确定性拒绝（黑名单 / 不在同步集合 / 上游无此文章）的 PDF 自动清理，
  无需人工删除。
- 期刊白名单分为两份：无条件白名单 `scripts/lis-wiki/journals_list.yaml`（命中即同步，
  不论 `ai_summary`）；摘要白名单 `scripts/lis-wiki/journals_summary_list.yaml`
  （命中且 `ai_summary` 非空才同步）。
- 每日同步对 `daily/` 仍以暂存 PDF 为驱动；如果某篇 PDF 既不在无条件白名单，
  又不满足「摘要白名单 + `ai_summary` 非空」，会跳过并保留源文件（`out_of_scope`）；
  `api/` 收件箱中的同类拒绝文件会自动清理并计入 `cleaned`，避免无人值守堆积。
- 同步脚本按 `str(articles.id).strip()` 作为 `article_tasks.article_id`，不截断、
  不改写前导字符。
- PDF 先复制到 wiki 目标目录的临时文件，校验大小和 SHA-256 后 `os.replace`
  原子落盘，再提交数据库；数据库提交成功后才删除暂存源文件。

## 目录规则

以 `SYNC_ANCHOR_DATE=1970-01-01` 为锚点，每 5 天一个周期：

```
period_index = (date - anchor).days // 5
period_start = anchor + timedelta(days=period_index * 5)
folder       = period_start.strftime("%Y-%m-%d")
```

例如 `2026-11-26` 落在 `2026-11-23/`。目标文件为
`<WIKI_PDF_ROOT>/<folder>/<safe_article_id>.pdf`，数据库中保存相对路径
`<folder>/<safe_article_id>.pdf`。

历史补录时，如果 PDF 来自 `pdf_staging/history/`，目标目录使用
`<WIKI_PDF_ROOT>/history/`，相对路径为 `history/<safe_article_id>.pdf`。

## 配置

```bash
cd /opt/lis-rss-daily/scripts/lis-wiki
cp .env.example .env
```

关键项：

| 变量 | 说明 |
| --- | --- |
| `LIS_RSS_DB_PATH` | 上游 `rss-tracker.db`，只读打开 |
| `WIKI_DB_PATH` | 下游 `lis_wiki.db` |
| `WIKI_PDF_ROOT` | 必须与 LIS-WIKI 的 `SOURCE_PDF_DIR` 一致 |
| `SYNC_STAGING_ROOT` | 默认 `scripts/paper-pdf-summary/pdf_staging` |
| `JOURNALS_LIST_PATH` | 无条件白名单，默认 `scripts/lis-wiki/journals_list.yaml` |
| `SUMMARY_JOURNALS_LIST_PATH` | 摘要白名单，默认 `scripts/lis-wiki/journals_summary_list.yaml` |
| `SYNC_ANCHOR_DATE` | 5 天周期锚点，上线后不要修改 |
| `SYNC_BATCH_SIZE` | 每个 daily 日期目录每轮最多写入的篇数，默认 3 |
| `BACKFILL_BATCH_SIZE` | 历史补录单批条数，默认 200 |
| `SYNC_DELETE_SOURCE_AFTER_SUCCESS` | 提交成功后删除暂存 PDF，默认 `true` |

环境变量优先于 `.env`。

## 使用

### 每日增量（默认）

```bash
/opt/lis-rss-daily/lis-rss/bin/python sync_to_wiki.py
```

不带 `--date` 时（定时任务的默认调用方式）会补扫 `pdf_staging/daily/` 与
`pdf_staging/api/` 下所有仍有 PDF 的历史日期目录，再处理今天；每个日期目录按文件名
顺序最多处理 `SYNC_BATCH_SIZE` 个需要写入的 PDF（已同步无变化的文件不占配额）。
因此无论手动/API 总结在一天中的哪个时刻完成（即使晚于当日最后一次 cron），
后续任意一次定时运行都能补扫并流转，不会永久留在当天目录。只处理今天可加
`--no-catch-up`。

无条件白名单文章有 PDF 时会正常入库，即使 `ai_summary` 为空；摘要白名单文章
需 `ai_summary` 非空才入库；不满足任一条件的 PDF 在 `daily/` 跳过并保留源文件，
在 `api/` 收件箱则自动清理。

手动补某一天：

```bash
/opt/lis-rss-daily/lis-rss/bin/python sync_to_wiki.py --date 2026-11-26
```

`--date` 只处理该日期目录，不会补扫其它日期。

只同步指定 ID（从 `--date` 对应的 `daily/` 或 `api/` 目录读取，优先 daily）：

```bash
/opt/lis-rss-daily/lis-rss/bin/python sync_to_wiki.py --date 2026-11-26 --ids 12345,12346
```

### 历史全量补录

先 dry-run 检查，再正式执行：

```bash
/opt/lis-rss-daily/lis-rss/bin/python sync_to_wiki.py --backfill-history --dry-run
/opt/lis-rss-daily/lis-rss/bin/python sync_to_wiki.py --backfill-history
```

扫描同步集合（无条件白名单 ∪（摘要白名单 ∩ 有摘要））：

- 无条件白名单文章：不论 `ai_summary` 是否有值都纳入；
- 摘要白名单文章：只有 `ai_summary` 非空才纳入；
- 两份名单都不命中、或命中摘要白名单但无摘要的文章：不纳入；
- 有暂存 PDF：复制并按 `status='pending'` 入库；
- 无 PDF：`pdf_filename=NULL`、`source_sha256=NULL`、`status='awaiting_pdf'`；
- 暂存索引同时扫描 `daily/`、`api/`、`history/`；补录后自动清理 `api/` 收件箱中被
  黑名单、同步集合拒绝或上游已不存在的 PDF（`cleaned`，上游不存在另计 `failed`）；
  数据库读取失败等瞬时异常保留文件，等后续同步重试。

可调整单批条数：

```bash
/opt/lis-rss-daily/lis-rss/bin/python sync_to_wiki.py --backfill-history --batch-size 500
```

`--backfill-history` 会写 `WIKI_PDF_ROOT/history/`；请避免与 LIS-WIKI 的 `download_history_pdfs.py` 同时运行（两者没有共享锁，重叠时同一目标文件可能被覆盖）。

### 调试

```bash
# 不写文件、不写数据库、不删除源文件
... sync_to_wiki.py --dry-run

# 正常写入，但保留暂存 PDF
... sync_to_wiki.py --keep-source

# 详细日志
... sync_to_wiki.py --verbose
```

## 定时任务

每日摘要任务 07:00 启动，`max_runtime_minutes=180`，最后一篇可能到 10:15 左右
结束。建议 10:30 同步一次，12:00 再兜底一次；为了让白天/晚间完成的手动 API 总结
当天尽快流转，建议再安排 18:00、22:00 两次（不带 `--date`，自动补扫）：

```cron
30 10 * * * cd /opt/lis-rss-daily/scripts/lis-wiki && /opt/lis-rss-daily/lis-rss/bin/python sync_to_wiki.py >> sync.log 2>&1
0 12 * * * cd /opt/lis-rss-daily/scripts/lis-wiki && /opt/lis-rss-daily/lis-rss/bin/python sync_to_wiki.py >> sync.log 2>&1
0 13 * * * cd /opt/lis-rss-daily/scripts/lis-wiki && /opt/lis-rss-daily/lis-rss/bin/python sync_to_wiki.py --backfill-history >> sync.log 2>&1
0 18 * * * cd /opt/lis-rss-daily/scripts/lis-wiki && /opt/lis-rss-daily/lis-rss/bin/python sync_to_wiki.py >> sync.log 2>&1
0 22 * * * cd /opt/lis-rss-daily/scripts/lis-wiki && /opt/lis-rss-daily/lis-rss/bin/python sync_to_wiki.py >> sync.log 2>&1
```

12:00 及之后的重复执行是幂等的，并会继续补扫当天以及之前仍未清空的 `daily/` 与
`api/` 目录。即使不加 18:00/22:00 两条，次日 10:30 的补扫也会兜底，不会遗漏。

13:00 的 `--backfill-history` 用于兜底：每日增量同步只处理有暂存 PDF 的文章，
命中白名单但尚未下载 PDF 的新增文章不会被每日任务迁移。该任务全量扫描同步集合，
把这类文章以 `status='awaiting_pdf'`（`pdf_filename=NULL`）补入库，保证没有遗漏。
它幂等、耗时极短（约 0.1s），已入库无变化的记录会被跳过。请避免与 LIS-WIKI 的
`download_history_pdfs.py` 同时运行（两者无共享锁，重叠时同一目标文件可能被覆盖）。

## 状态与字段保护

UPSERT 严格使用需求文档的 `COALESCE` + `CASE`：

- `pdf_filename`、`source_sha256` 为空时不会擦除已有 PDF 信息；
- `ai_summary` 允许为 `NULL`；无条件白名单文章没有摘要时按 `NULL` 写入，`ai_summary_sha256` 也为 `NULL`；
- 仅当原状态为 `awaiting_pdf` 且本次补齐 PDF 时，才自动推进为 `pending`；
- 绝不覆盖 `parsed`、`extracted`、`merged`、`failed` 状态；
- 绝不写 `parser_version`、`parsed_md_path`、`raw_extracted_json` 等流水线缓存列；
- 元数据无变化且不是首次补 PDF 时跳过 UPDATE，不刷新 `updated_at`。

## 退出码

- `0`：本次没有失败（允许无文件、允许跳过无变化记录）；
- `1`：至少一篇失败（源文件保留，便于重跑）；
- `2`：配置或参数错误。

## 测试

```bash
cd /opt/lis-rss-daily
/opt/lis-rss-daily/lis-rss/bin/python -m unittest discover -s scripts/lis-wiki/tests -v
```

测试使用临时目录和临时 SQLite 数据库，不会触碰生产库。

## 反向只读概念投影（LIS-WIKI → LIS-RSS）

`sync_from_wiki.py` 把 LIS-WIKI 的概念层投影到 LIS-RSS 的 `rss-tracker.db`
（`sql/063_add_cluster_wiki_projection.sql` 创建的 `cluster_wiki_*` 表），供主题洞察页
「概念索引 / 研究张力与空白线索」只读消费。**脚本只读 `lis_wiki.db`，不写入任何 Wiki 表**。

投影规则：

- 只取 `concepts.status = 'active'`；merged 提及沿 `merged_into_id` 解析到 active 目标后保留；
- `global_mention_count` 统一使用**映射后全库 distinct article 数**（与主题内 local 篇数同源）；
- 关系只投影至少 1 条 `quote_verified = 1` 证据的边，证据只投影已验证行；
- 展示侧再按主题做「核心 local>=2 / 连接 global>=2 且 local=1」分层与异常关系展示门（`TENSION / CONTRADICTS / REVEALS_GAP`）；
- 源库指纹包含表行数、更新时间与内容哈希（引文原地改写也会触发重写）；指纹一致且目标行数一致时跳过写入；
- 若 `sync_jobs` 存在未完成 job，或 `<WIKI_DB_PATH 所在目录>/.pipeline.lock` 当前被流水线进程持有（非阻塞探测文件锁；锁文件本身可能常驻），跳过本轮写入并保留上一版；
- 写入在单事务内全量原子替换；失败回滚并保留上一版投影、`synced_at` 与 `source_db_fingerprint`，同时在 `cluster_wiki_sync_meta` 记录 `status='failed'`、`last_attempt_at`、`last_error`（不改写旧投影）。

配置项（沿用 `scripts/lis-wiki/.env`）：

| 变量 | 说明 |
| --- | --- |
| `WIKI_DB_PATH` | LIS-WIKI 源库（只读打开） |
| `LIS_RSS_DB_PATH` | LIS-RSS 目标库（只写 `cluster_wiki_*`） |
| `SYNC_FROM_WIKI_ENABLED` | 反向投影总开关，默认 `true` |
| `SYNC_FROM_WIKI_LOCK_PATH` | 反向投影独立文件锁，默认 `scripts/lis-wiki/.sync-from-wiki.lock` |
| `WIKI_PIPELINE_LOCK_PATH` | Wiki 流水线锁文件，默认 `wiki_db.parent/.pipeline.lock` |

执行：

```bash
cd /opt/lis-rss-daily/scripts/lis-wiki
# 只读预演（不写库、不建锁）
/opt/lis-rss-daily/lis-rss/bin/python sync_from_wiki.py --dry-run
# 正式同步（失败退出码非 0，并写入失败状态）
/opt/lis-rss-daily/lis-rss/bin/python sync_from_wiki.py
# 强制重写（忽略源库指纹，仍需通过流水线运行中检查）
/opt/lis-rss-daily/lis-rss/bin/python sync_from_wiki.py --force
```

对账输出 `stats_json` 包含 active/merged 概念、全库复现概念（映射后与 Wiki 上报两套口径及差异数）、映射后 mention 对、merged 恢复数、已验证边/证据、语料覆盖、`article_tasks` 状态分布与对账提示；结构性不一致会直接失败，数据变化类差异只记录提示。

失败状态可查询：

```sql
SELECT status, synced_at, last_attempt_at, last_error, wiki_sync_job_id
FROM cluster_wiki_sync_meta WHERE id = 1;
```

建议 cron（Wiki 流水线 04:00 启动，通常 30 分钟内完成；排在 05:30 之后并每 6 小时兜底一次，与 `sync_to_wiki.py` 独立锁）：

```cron
30 5,11,17,23 * * * cd /opt/lis-rss-daily/scripts/lis-wiki && /opt/lis-rss-daily/lis-rss/bin/python sync_from_wiki.py >> sync-from-wiki.log 2>&1
```

> 部署顺序：先 `pnpm run db:migrate`（063 建表/升级失败状态列 + 064 埋点表），再打开 `CLUSTER_WIKI_UI_ENABLED` 与 `WIKI_BASE_URL`（LIS-RSS `.env`），最后配置上述 cron。

测试：

```bash
python -m pytest scripts/lis-wiki/tests/test_sync_from_wiki.py -q
```

