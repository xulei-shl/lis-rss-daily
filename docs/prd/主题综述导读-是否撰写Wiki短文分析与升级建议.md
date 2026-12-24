# 主题综述导读：是否撰写 Wiki 短文的分析与升级建议

| 属性 | 内容 |
| --- | --- |
| 分析日期 | 2026-12-24 |
| 修订日期 | 2026-12-24（v2） |
| 修订记录 | v2 统一“复现概念”与“关系端点”口径、撤销两处现状误判、将摘要压回 3 个区块、补齐 DDL/调度/导出兼容/测试/灰度/埋点；v1 结论与取证数据保留但修正口径 |
| 适用模块 | `clusters` 主题洞察模块 · Tab 1「综述与洞察」·「主题综述导读」 |
| 相关代码 | `src/public/js/cluster-detail/tab-synthesis.js`、`src/public/js/cluster-detail/index.js`、`src/public/js/cluster-detail/toc.js`、`src/topic-cluster/document-renderer.js`、`src/config/default-prompts/cluster_analysis_synthesis.md`、`src/topic-cluster/query.ts`、`src/topic-cluster/llm/analysis.ts`、`src/topic-cluster/service/analysis-runner.ts`、`src/db.ts`、`sql/063_*.sql`（新增） |
| 相关下游 | LIS-WIKI（`F:/Github/lis-wiki` 为同机独立项目：`data/lis_wiki.db`、`src/web/routers/wiki.py`、`src/web/queries.py`、`frontend/src/App.tsx`；约定见 `scripts/lis-wiki/`、`docs/lis-wiki-脚本/LIS-RSS同步脚本需求.md`） |
| 依据说明 | 结论来自静态代码阅读、`data/rss-tracker.db` 与 `F:/Github/lis-wiki/data/lis_wiki.db` 只读快照（2026-12-24，`cluster_topic_sets` active 版本 = 1）跨库统计，未实际运行流水线或调用 LLM。文中所有数字均可由本节“口径定义”复算；后续数据变化时以同一 SQL 重跑对账 |

---

## 一、结论

**不建议按字面含义为每个主题新增一篇独立的 LLM「Wiki 短文」；建议把当前「主题综述导读」重构成“3 区块入口卡”，由 `clusters` 现有已校验证据拼装主体，并只读消费 LIS-WIKI 的概念层作为折叠增强，且只对证据足够的主题输出完整入口。**

具体边界：

1. **不支持**在现有导读下再叠加一层自由生成的主题简介。那会成为页面上的第 5 份摘要，重复、漂移且缺少证据约束。
2. **支持**将「主题综述导读」直接替换为 3 个区块的入口卡：导语与速览事实、证据化共识与争议（原地升级现有双栏看板为唯一展示处）、可折叠的“概念索引”（核心复现概念 + 跨主题连接概念 + 异常关系证据）。替换而非叠加，其余既有模块只放锚点、不复制内容。
3. **支持**将 LIS-WIKI 的概念词条、概念定义、提及证据与受控关系以只读方式接入概念索引；概念必须按统一口径分层，关系只展示异常类且强制 `quote_verified = 1`。
4. **不支持**把 `clusters` 的主题 Markdown/JSON 导出并写入 LIS-WIKI 概念库或 SAG 概念索引。LIS-WIKI 是稳定的概念知识层，而 `clusters` 主题是动态分区（周度重算、`is_dirty`、归档与 remap），写进去会破坏其知识边界并制造第二套真相。

**一句话结论**：真正的 Wiki 词条沉淀留在 LIS-WIKI 概念层；`clusters` 负责动态主题的“可回链入口”，并**反向只读利用** LIS-WIKI 概念层增强入口，而不是向 LIS-WIKI 输出主题正文。

---

## 二、现状事实

### 2.1 当前「主题综述导读」只是三个字段的拼接

`src/public/js/cluster-detail/tab-synthesis.js:16` 的 `renderSummary()` 只渲染：

- `analysis.overview`
- `analysis.trend.summary`（演变动向研判）
- `analysis.historySummary`（溯源考证）

其中 `overview` 在默认提示词 `src/config/default-prompts/cluster_analysis_synthesis.md` 中被定义为：

> `"overview": "120~180 字列表卡摘要，兼容旧前端，必填"`

它同时被列表卡片（`src/topic-cluster/query.ts` 的 `listTopicCards` / `toTopicCard`）消费。`renderSummary()` 在三个字段都为空时直接返回空字符串，因此 9 个 `insufficient_data` 主题的摘要区没有任何“样本不足”说明。

**共识/争议的现状（修正 v1 误判）**：

- 当前页面**只在** `renderConsensusDualView()`（`tab-synthesis.js:542`）一处展示共识/争议；唯一入口 `cluster-detail/index.js` 依次渲染 `renderSummary → renderReviews → renderInsights → renderConsensusDualView`。**不存在“共识同页展示两遍”**，`renderSummary()` 从未渲染共识。
- `renderConsensusDualView()` 读取 `analysis.consensus / analysis.controversies`（纯字符串数组）；带依据的版本在 `analysis.synthesis.consensus / controversies`（`EvidenceText[]`）。但前者不是独立事实源：`src/topic-cluster/llm/analysis.ts:591-593` 直接从 `phaseA.synthesis` 派生 `consensus / controversies / historySummary`。两者是同一来源的两种投影，**丢失的是证据字段，不是两份互相矛盾的数据**。
- 数据快照（41 个 `ok` 主题）：共 96 条 consensus、10 条 controversies、41 条 historicalStages。三者的 `basisArticleIds` **100% 存在且 ID 均在本主题成员内**；但 `quotes` **全部为空（0/147）**。因此共识/争议增强只能承诺“每条带依据文献回链（`basisArticleIds`）”，不能承诺“每条带引文”；`quotes` 仅在将来非空时条件渲染。
- 另有 1 个主题只有 1 条共识、32/41 个主题没有争议、6/41 个主题的 historicalStages 为“证据不足：…”（无 `basisArticleIds`）。

### 2.2 数据快照（2026-12-24，`data/rss-tracker.db`）

| 指标 | 数值 |
| --- | --- |
| 主题数 | 50（active 版本 1） |
| 有 `overview`（`analysisStatus = ok`） | 41 |
| `insufficient_data` 主题 | 9：4 个 5 篇（#55/#59/#63/#79）+ 5 个 3 篇（#51/#52/#53/#68/#83） |
| 摘要区为空的主题 | 9（同上） |
| 主题 `linked_count` 中位数 / 均值 | 14 / 39.1 |
| 少于 10 篇的主题 | 20 / 50 |
| 当前 `is_dirty` 主题 | 24 / 50 |
| 分层基数（`ok` 主题） | ≥8 篇 36 个；6–7 篇 5 个；加上 9 个样本不足 = 50 |
| 子群综述总数 / `status = ok` | 324 / 197（覆盖 50/50 个主题，每主题中位数 3、最多 8；`citations` 197/197 非空、均值 4.5 篇，`representative_ids_json` 197/197 非空） |
| 主题多维研判有效数（`cluster_insight_reports.status = ok`） | 17（关联 17 个主题；其余 33 个主题无） |
| 研究空白记录 | 2,707 条（其中 active 961 条） |
| 主题 HTML 版本快照 | 173 份 |
| 分析成功主题的文本长度均值 | overview 122 字（66–174）/ trend 99 字 / history 85 字 |
| 文献多归属 | 1,003 篇已归属文献中 951 篇（94.8%）同时属于 2 个主题 |
| 高重叠示例 | 主题 #1 与 #5 共享 74 篇；#1 与 #8 共享 39 篇 |

**分层结论**：36 个主题满足完整入口门槛（`analysisStatus = ok` 且 `linked_count >= 8`）；5 个 `ok` 主题（6–7 篇）使用简版事实卡；9 个 `insufficient_data` 主题使用样本不足卡。197 篇有效综述覆盖全部 50 个主题，故“有效综述 >= 1”是恒真条件，**不再作为门槛**。

### 2.3 LIS-WIKI 概念层快照（跨库统计，只读）

#### 2.3.1 概念口径定义（v2 统一）

| 名称 | 定义 | 用途 |
| --- | --- | --- |
| 全库复现概念 | active 且 `concepts.mention_count >= 2` | 概念层候选池 |
| **核心复现概念** | 本主题 `localMentionCount >= 2`（`concept_mentions` 按本主题 active 成员文献去重计篇数） | 概念索引 Tier A；可称“主题内跨文献复现概念” |
| **跨主题连接概念** | 全库 `mention_count >= 2` 且本主题 `localMentionCount == 1` | 概念索引 Tier B；必须显式标注“本主题 1 篇 / 全库 N 篇” |
| 主题内复现概念（合计） | 核心 ∩ 连接 = 本主题出现过的全库复现概念（local >= 1 且全库 >= 2） | 仅用于降级判断“主题是否有任何复现概念”；不得用它排序核心概念 |
| 关系端点集合 | 本主题全部 active 成员文献中至少被提及 1 次的 active 概念 | 关系线索校验范围；**不等于**概念索引导出集合 |
| 关系展示门 | 两端均在端点集合内，且至少一端是本主题的核心或连接概念（即主题内复现概念），且类型属于 `TENSION / CONTRADICTS / REVEALS_GAP`，且至少一条 `quote_verified = 1` 证据 | 关系线索是否渲染 |

> v1 错把“主题内复现概念（合计）”的统计（7/23/61 等）直接当作“核心复现概念”的展示口径。v2 明确拆分：核心 30 个主题存在、20 个主题为 0；连接概念仅 13 个主题存在；两者合计为 0 的才是 7 个主题。

#### 2.3.2 统计表

| 指标 | 数值 |
| --- | --- |
| active 概念数 | 3,489（其中全库仅 1 篇提及：3,341，占 95.8%） |
| 全库复现概念（`mention_count >= 2`） | 148 |
| 进入 `clusters` 语料的 distinct 概念 | 2,520 |
| 进入 `clusters` 语料的复现概念 | 137（其中 136 个横跨多个主题） |
| 主题内核心复现概念（local >= 2） | 30 个主题 ≥1 个；**20 个主题为 0**（#17/#29/#35/#39/#40/#51/#52/#55/#59/#60/#61/#62/#63/#66/#68/#77/#78/#79/#82/#83）；≥5 个的 9 个主题（#1 28、#2 17、#5 13、#9 13、#4 12、#8 10、#23 9、#11 5、#13 5）；#1 有 28 个 |
| 主题内跨主题连接概念（全库 >= 2 且本地 1） | 仅在 20 个“无核心”主题中的 13 个存在（#29 3、#35 1、#39 7、#40 6、#51 1、#52 1、#60 2、#61 1、#62 1、#63 1、#68 5、#79 1、#82 1）；其中完整入口 6 个（#29/#35/#39/#40/#62/#82）、简版事实卡 2 个（#60/#61）、样本不足 5 个（#51/#52/#63/#68/#79）；其余 7 个主题为 0；大主题如 #8 有 26 个、#5 有 18 个（这些主题同时有核心概念） |
| 主题内复现概念（合计，用于降级判断） | 7 个主题为 0（#17/#55/#59/#66/#77/#78/#83）；≥5 个的 23 个；#1 61、#8 36、#5 31 |
| 主题内无任何复现概念的主题 | 7 个（#17、#55、#59、#66、#77、#78、#83） |
| `cluster` 已归属文献 | 1,003 篇 |
| 已进入 `article_tasks` | 898 篇（89.5%：merged 863 / extracted 13 / pending 6 / awaiting_pdf 13 / failed 3） |
| 已有 active 概念提及 | 872 篇（86.9%） |
| 覆盖最低主题 | #77（22%，2/9）、#78（33%，2/6）、#25 / #65（57%）；<50% 仅 #77/#78，且两者已在 7 个零复现主题中（该阈值是防御规则，当前无额外命中） |
| 197 篇有效综述依据文献 ID（3,984 个） | 91.2% 已进入 Wiki，89.0% 已抽取概念 |
| 主题多维研判依据文献 ID（507 个） | 92.3% 已进入 Wiki |
| active 空白依据文献 ID（1,836 个） | 89.9% 已进入 Wiki，87.7% 已抽取概念 |
| 概念合并记录 | 197 个 merged 概念；195 条 `llm_pair` 合并日志（91 批）+ 2 条 manual；7,542 条 active 概念别名 |
| merged 概念上的残留 mention | 49 条；按 `merged_into_id` 归并后可恢复 21 条 mention 对（3,740 → 3,761，文章覆盖仍为 872/1,003），**不可直接丢弃** |
| 最近一次 Wiki 同步任务 | #49（2026-12-23，finished 04:27:49）：succeeded，pending_articles_count 15，new_concepts 40，updated_concepts 173，exported_md_count 296；关系对 4,917 中已评估 1,945、pending 2,972 |

#### 2.3.3 概念关系统计与可见量（v2 新增口径核验）

| 指标 | 数值 |
| --- | --- |
| 概念关系总边数 / 带已验证引文的边 | 3,224 / 2,752（证据 3,731 条，已验证 3,122 条，83.7%；已验证引文长度 8–248 字，均值 59.7，无空引文） |
| 主题内已验证关系边（去重边，至少在一个主题内两端均被提及） | 1,776 条，覆盖 49/50 个主题 |
| 主题内已验证边展开到主题维度（主题-边对） | 3,297 对 |
| 主题内边类型分布（1,776 去重边） | `PART_OF` 596、`ASSOCIATED_WITH` 524、`CAUSES` 409、`QUALIFIES` 84、`EXTENDS` 57、`REVEALS_GAP` 41、`SUBSUMES` 23、`TEMPORAL_EVOLUTION` 20、`TENSION` 15、`CONTINUES` 4、`CONTRADICTS` 3 |
| 异常类主题内边（去重边 / 主题-边对 / 主题数） | 59 条 / 109 对 / 27 个主题：`REVEALS_GAP` 41 / 77、`TENSION` 15 / 26、`CONTRADICTS` 3 / 6；`TRADE_OFF` 0、`CORROBORATES` 全库 1（主题内已验证边中未出现） |
| 异常类主题-边对端点分布 | 两端均为全库复现概念：0 对；至少一端为核心：12 对（8 个主题）；97/109 对两端均为单篇概念；**若要求两端都出现在展示的 Top 10 概念中，异常类可见量为 0** |
| 结构/机制类（不含 `ASSOCIATED_WITH`）端点限制对比 | 两端为展示 Top 10 时：21 个主题 / 33 条边；两端允许为本主题任意提及概念时：2,206 主题-边对 |
| 按 v2 关系展示门（至少一端为本主题核心或连接概念） | **14 个主题 / 23 对**（#1/#2/#5/#6/#7/#8/#9/#11/#12/#13/#16/#18/#22/#23）；#1 有 8 对、#13 有 14 对 |
| `concept_relations.evidence_count` 与已验证证据行数不一致的边 | 586 / 3,224（异常类 4 / 109 对）；展示“N 条证据”必须由证据行实时计数，不能信该字段 |
| 跨主题概念间已验证边 / 至少一端不在 `clusters` 概念集合的已验证边 | 175 / 801 |
| 复现概念词条正文 | 148 个复现概念平均 `content_md` 1,732 字（最大 4,093），`short_definition` 均非空（30–153 字，均值 67.5） |

关键解读：

- 概念层不是主题摘要的重复：137 个语料内复现概念中 136 个横跨多个主题（如 `人智协同` 覆盖 16 个主题、`AI素养教育` / `认知外包` 各覆盖 7 个、`AI素养` 覆盖 6 个），可充当跨主题连接组织。
- 概念层高度原子化：95.8% 的 active 概念只出现 1 篇文献；20 个主题没有本地核心复现概念；因此概念索引必须分层、限额，并显式区分“核心”和“连接概念”，不能把单篇概念包装成主题核心概念。
- 关系层规模够用但质量不均：结构/机制类多为单篇局部构念；异常类仅 59 条主题内边、27 个主题有命中；在 v2 展示门下 14 个主题、23 对可用。若把端点限制在概念索引展示项，异常类为 0——因此关系卡片必须自带两端概念名与链接，**不能假设端点已在概念索引中**，结构类本期不展示。
- LIS-WIKI 已知概念归并风险：`lis-wiki/docs/升级文档/概念身份归并错误合并问题与升级建议.md` 记录了批内分组使用通用别名桥接导致 5 个不同概念被错并为「研究方法四维模型」的案例；接入只能取 `status = 'active'` 的概念，merged 的提及按 `merged_into_id` 映射到 active 目标，关系边强制 `quote_verified = 1`。
- 本地快照中 `wiki_concepts/` 目录不可作为可靠正文来源（仅见 `.staging` 锁目录）；DB 才是事实源，导入与展示以 `lis_wiki.db` 为准。

### 2.4 内容层已经足够厚

页面当前已有四层内容：

1. 主题综述导读（overview + trend + history）
2. 子群深度综述（每主题 1–8 篇，含研究问题、理论基础、方法、发现、争议、局限、议程）
3. 主题多维研判（跨子群收敛、张力、空白成熟度、研究议程；当前仅 17 个主题有）
4. 学术共识与边界分歧（双栏看板，当前页面唯一共识展示处）

Tab 3 另有研究空白账本与关联主题；页底有历史版本文件（173 份）。再新增一篇独立摘要短文边际信息量很低；但把**概念索引 + 带已校验引文的异常关系线索**作为折叠增强接入，是现有四层都没有的增量信息。

---

## 三、为什么不建议“每个主题一篇独立 Wiki 短文”，也不建议写回 LIS-WIKI

### 3.1 证据门槛不支持“每个主题”

9 个主题不足 6 篇（`insufficient_data`），20 个主题不足 10 篇。对 3–5 篇文献强行撰写百科式短文，只会产生空泛常识或 LLM 臆造。模块既有原则是“样本不足显式降级”，不应在这里破例。

### 3.2 主题边界漂移且高度重叠

- 24/50 个主题当前处于 `is_dirty`，周度重算会更新边界与内容；主题还会归档与 remap（`cluster_topic_remap`）。
- 94.8% 的已归属文献同时属于两个主题，主题 #1 与 #5 共享 74 篇。
- 若每个主题各写一篇短文，会得到大量重叠甚至互相矛盾的“百科文章”；Wiki 所依赖的清晰稳定边界并不存在。

### 3.3 自动 LLM 短文与 Wiki 的承诺冲突

Wiki 词条隐含稳定 URL、可引用、版本/修订记录、负责主体。当前 `overview` 是随 `input_hash` 重算覆盖的自由文本，没有逐句证据，也没有人工校订入口。`cluster_topic_documents` 的 HTML 快照只是导出物，不是可 diff 的词条正文。把它命名为 Wiki 会让读者用百科标准审视它。

### 3.4 与 LIS-WIKI 的边界：不应写入主题正文，而应读取概念层

LIS-WIKI 是**概念（concept）粒度**的知识层：可归并、可溯源、带受控关系、面向知识沉淀与概念检索；`clusters` 是**主题（topic）粒度**的动态分区，由文献聚类生成，面向跟踪与阅读。

如果进一步把 `clusters` 的每主题 Wiki 短文/JSON 写入 LIS-WIKI（尤其是进入 SAG 概念索引），会把动态主题内容混入稳定概念语料，破坏概念-only 检索工具的先验并制造第二套知识层。**正确方向是 `clusters` 只读消费 LIS-WIKI 概念层，而不是 `clusters` 向 LIS-WIKI 输出主题正文。** 若未来需要跨系统关联，只允许传输结构化的 topic→concept 投影（用于反向链接/统计），不传主题正文。

---

## 四、推荐方案：3 区块入口卡 + 折叠概念索引

核心原则：**拼装优先，生成最少；替换而非叠加；有证据才出现；概念层只读接入；口径先统一。**

### 4.1 三个区块（摘要区只允许这 3 块）

| 区块 | 内容 | 数据来源 | 新增 LLM 调用 |
| --- | --- | --- | --- |
| **① 导语与速览事实** | 导语复用 `analysis.overview`（暂不改语义；P3 可选新增 `entry_lead`，缺失时回退 overview）；一行规则事实：已关联 N 篇 · 时间跨度 起始–结束 · X 个子课题（有效综述数） · Y 条 active 研究空白；一行“先读 3 篇”（取综述 `citations` 前 3，不足用 `representativeIds` 补齐）+ 文字锚点“查看全部研究空白 → Tab 3”“查看全部关联主题 → Tab 3” | `analysis.overview`、`detail.metrics/firstEventDate/lastEventDate`、`detail.reviews`、`detail.gaps` | 否 |
| **② 证据化共识与争议** | **唯一展示处**：原地升级 `renderConsensusDualView()` 的文案与渲染，将其纳入入口卡或由 `renderSummary()` 统一输出；每条共识/争议展示正文 + `basisArticleIds` 文献引用按钮（tooltip 显示标题，链接 `/articles/:id`）；`quotes` 仅非空时渲染；忽略 `insufficient` 文本或显示“证据不足”标签；无争议时保留现有空态文案“暂未探测到显著的条件性争论”。同步移除原独立位置与旧 TOC 项，确保页面只出现一次 | `analysis.synthesis.consensus / controversies`（`basisArticleIds`、`quotes`、`insufficient`） | 否 |
| **③ 概念索引（默认折叠）** | 展开后分三小节：A. 核心复现概念（最多 6 个）；B. 跨主题连接概念（最多 4 个；无核心时最多 6 个并显示“本主题暂无核心复现概念，以下为跨主题连接概念”）；每个概念展示规范名 + 截断 `short_definition`（≤60 字，省略号）+ “本主题 X 篇 / 全库 Y 篇” + 跳转 LIS-WIKI 概念页。C. 研究张力与空白线索（异常关系证据卡，最多 2 条；见 4.3 规则）。底部显示“概念覆盖 X/Y (Z%) · 同步于 日期”。主题内无任何复现概念时不渲染本区块（不显示空壳） | LIS-WIKI 只读投影 `cluster_wiki_*` ∩ 本主题 `article_topic_links` | 否 |

**不再新增为摘要区块的内容**：子课题地图（改为一行文字锚点指向下方子群综述，或直接依赖 TOC）、未决问题 Top 3（只保留计数与 Tab 3 锚点）、关联主题（Tab 3 已有唯一模块，只给锚点）、入门必读（并入 ① 的一行“先读 3 篇”）、版本信息（页头与页底版本文件已有，摘要的同步时间仅用于概念区）。避免与现有 4 层内容及 Tab 3 重复。

**首屏预算**：1440×900 下，折叠态摘要区总高度不超过 720px，且首条子群综述可从首屏滚动到达（摘要区 + 页头合计不超过 1.5 屏）；375px 宽度下无横向溢出。

### 4.2 分层输出

| 层级 | 条件 | 数量（当前快照） | 展示 |
| --- | --- | --- | --- |
| 完整入口 | `analysisStatus === 'ok'` 且 `linked_count >= 8` | 36 | ① + ② + ③（③ 按概念规则条件渲染） |
| 简版事实卡 | `analysisStatus === 'ok'` 且 `linked_count` 为 6–7 | 5 | 名称、关键词、篇数、时间跨度、最新综述链接、基础统计；不生成结论；不展示③（概念索引仅完整入口展示） |
| 样本不足卡 | `insufficient_data` | 9 | 明确写“当前 N 篇，低于分析阈值 6 篇”，不生成结论；不展示③；下方既有子群综述/空白等模块保持现状 |

概念模块独立降级规则（按 2.3.1 口径）：

- 主题内无任何复现概念（核心 + 连接 = 0，共 7 个：#17、#55、#59、#66、#77、#78、#83）：不渲染③，不显示任何概念/关系空壳。
- 无核心但有连接概念（13 个）：仅在**完整入口**中渲染③的连接概念子区（6 个：#29/#35/#39/#40/#62/#82），并带“本主题暂无核心复现概念”提示；不把连接概念标成核心。其余 7 个（简版 #60/#61、样本不足 #51/#52/#63/#68/#79）按 4.2 分层不展示③。
- **完整入口 36 个的③分布**：28 个有核心概念（正常显示核心+连接子区）、6 个仅连接概念、2 个无任何复现概念（#17/#77，不渲染③）。
- 主题概念覆盖率 < 50%：显示“概念覆盖不足”提示并隐藏关系线索；当前仅 #77（22%）与 #78（33%）命中，两者均已在零复现列表中（规则为数据变化后的防御规则）。
- 关系展示门不通过（不在这 14 个主题内）：不渲染“研究张力与空白线索”子区，不显示空壳。
- 投影同步过期（`syncedAt` 距当前 > 7 天，可配置）或最近同步失败：显示“同步于 X（已过期）”或“同步失败，沿用上次快照”警示；仍展示上一版概念索引，但隐藏关系线索；同时触发告警。

### 4.3 概念层读取规则（零 LLM，确定性）

`clusters` 侧新增只读投影表与同步任务（见 4.4），并在 `getTopicDetail()`（`src/topic-cluster/query.ts:379`）中返回新增可选字段：

```ts
interface TopicConceptItem {
  conceptId: string;
  slug: string;
  canonicalName: string;
  shortDefinition: string;
  category: string | null;
  tier: 'core' | 'connector';
  localMentionCount: number;    // 本主题 active 成员文献中提及该概念的篇数
  globalMentionCount: number;
  articleIds: number[];         // 本主题内提及该概念的文献 id
  crossTopicCount: number;      // 该概念出现的主题数（用于后续跨主题导航）
  wikiUrl: string;              // 由 WIKI_BASE_URL + '/concepts/' + encodeURIComponent(slug) 生成
}

interface TopicConceptRelationItem {
  edgeId: string;
  relationType: 'TENSION' | 'CONTRADICTS' | 'REVEALS_GAP';
  relationLabel: string;
  source: { conceptId: string; slug: string; canonicalName: string; shortDefinition: string; wikiUrl: string; isRepeatInTopic: boolean };
  target: { conceptId: string; slug: string; canonicalName: string; shortDefinition: string; wikiUrl: string; isRepeatInTopic: boolean };
  verifiedEvidenceCount: number; // 实时统计 quote_verified = 1 的证据行数，不读 evidence_count
  evidences: Array<{ articleId: number; quote: string }>; // 仅 quote_verified = 1；按主题最多 2 条
}

interface TopicConceptCoverage {
  coveredArticles: number;      // 本主题成员中至少提及 1 个 active 概念的篇数
  linkedArticles: number;       // 本主题成员总数
  syncedAt: string | null;
  syncJobId: number | null;
  isStale: boolean;
}
```

确定性规则：

1. **有效数据与身份归并**：只取 `concepts.status = 'active'`；`concept_mentions` 中指向 merged 概念的记录必须沿 `merged_into_id` 映射到 active 目标后保留（当前可恢复 21 对，禁止直接丢弃）；`article_topic_links` 必须过滤当前 `set_version = active`；跨库 `article_id` 为 TEXT vs INTEGER，投影落库时统一转 INTEGER。
2. **概念分层与排序**：
   - 核心复现概念：`localMentionCount >= 2`，按 `localMentionCount` 降序、`globalMentionCount` 降序、`slug` 升序，最多 6 个。
   - 跨主题连接概念：`globalMentionCount >= 2` 且 `localMentionCount == 1`，按 `globalMentionCount` 降序、`slug` 升序，最多 4 个（核心为 0 时最多 6 个）。
   - 两种分层**不得混排**；连接概念必须显示“本主题 1 篇 / 全库 Y 篇”。
3. **关系端点与展示门**：
   - 端点集合 = 本主题全部 active 成员文献中至少被提及 1 次的 active 概念；**不要求端点出现在概念索引中**。
   - 只保留 `TENSION / CONTRADICTS / REVEALS_GAP` 三类；本期不展示 `PART_OF / ASSOCIATED_WITH / CAUSES / QUALIFIES / EXTENDS / SUBSUMES / TEMPORAL_EVOLUTION / CONTINUES / CORROBORATES / TRADE_OFF`（原因见 2.3.3：结构类在展示约束下 21 主题/33 边、无角标展示意义；异常类才是入口读者需要的“争议/空白线索”）。
   - 展示门：两端都在端点集合内，且至少一端是本主题的核心或连接概念（即主题内复现概念）；至少存在 1 条 `quote_verified = 1` 的证据。基线产量：14 个主题 / 23 个主题-边对。
   - 排序：至少一端为核心优先 → `verifiedEvidenceCount` 降序 → 两端 `globalMentionCount` 较大者降序 → `edge_id` 升序；每主题最多 2 条。
   - 每条关系卡必须自带 source/target 的规范名、短定义（截断）、Wiki 链接；从已验证证据中取最多 2 条 `{articleId, quote}` 展示引文并回链 `/articles/:id`。
4. **不展示**：全量单篇概念、全量关系图、未验证边、无已验证边的关系、无数据时的空壳模块、`content_md` 正文（只跳转 Wiki）。
5. **覆盖率与同步提示**：`coveredArticles / linkedArticles` 与 `syncedAt / syncJobId / isStale` 来自投影元信息；前端在区块底部展示“概念覆盖 86.9% (872/1,003) · 同步于 2026-12-23”。
6. **安全与链接**：来自 Wiki 的 `canonicalName / shortDefinition / quote` 必须 `escapeHtml`；`wikiUrl` 由服务端基于配置的 `WIKI_BASE_URL` 生成并做 `http(s)` 白名单校验；slug 必须 `encodeURIComponent`；外链加 `target="_blank" rel="noopener"`；不在 `clusters` 存储或渲染 `content_md` / 关系 `reason` 原文（只作内部备注，不直接展示，除非后续单独评审）。

### 4.4 跨库集成：只读物化投影

**不在请求路径中直接联查 `lis_wiki.db`**（避免锁/WAL、路径、schema 迁移、延迟与故障耦合）。LIS-WIKI 与本项目同机部署（`scripts/lis-wiki/.env.example` 中 `WIKI_DB_PATH=/opt/lis-wiki/data/lis_wiki.db`，需求文档确认同机）。

**同步任务**（新增 `scripts/lis-wiki/sync_from_wiki.py`，与现有 `sync_to_wiki.py` 方向相反）：

- 以只读方式打开 `lis_wiki.db`（`sqlite3 URI mode=ro` + `PRAGMA query_only=ON`），读取：
  - active `concepts`：`id / slug / canonical_name / short_definition / category / mention_count / updated_at`（不复制 `content_md`）；
  - `concept_mentions`：`concept_id / article_id`，merged 概念按 `merged_into_id` 映射到 active 目标（校验无链环）后写入，不复制 `evidence_quotes_json` / `body_sections_json` 等大字段；
  - 已验证关系：`concept_relations` 中至少有一条 `quote_verified = 1` 证据的边（`edge_id / source_concept_id / target_concept_id / relation_type / updated_at`，不复制 `reason`）+ `concept_relation_evidences` 中 `quote_verified = 1` 的行（`edge_id / article_id / quote`）；全部边都投影（当前 2,752 条已验证边、3,122 条已验证证据），查询侧再按类型与展示门过滤；
  - 同步元信息：最近一次成功 `sync_jobs` 的 `id / finished_at`，以及源库指纹（`schema_migrations` 最大版本 + 各表行数/最大 `updated_at` 的组合）。
- 支持 `--dry-run`（只打印对账统计，不写目标库）；源库指纹未变时跳过写入（幂等）。
- **原子写入**：在单个 SQLite 事务内对 `cluster_wiki_*` 表执行 DELETE + INSERT（或写入临时表后重命名），成功后更新 `cluster_wiki_sync_meta`；失败整体回滚，保留上一版投影与 `synced_at`，退出码非 0 并复用现有通知机制显式告警。
- **对账日志**：写入 `stats_json` 并可打印对账断言：active 概念 3,489、全库复现 148、语料复现 137、覆盖文章 872/1,003、merged 恢复 21 对、已验证边 2,752、已验证证据 3,122；与快照基线不一致时记录差异并告警（不阻断，除非结构错误）。
- **调度与锁**：新增独立 cron（建议在 Wiki 5 天流水线完成后与每日固定时刻各跑一次，如 `30 */6 * * *`，具体时间按 Wiki 流水线完成窗口调整），与 `sync_to_wiki.py` 使用独立文件锁（如 `scripts/lis-wiki/.sync-from-wiki.lock`）；运维文档补充部署条目。
- **配置**：`WIKI_DB_PATH` 复用 `scripts/lis-wiki/.env` 约定；LIS-RSS 配置新增 `WIKI_BASE_URL`（LIS-WIKI 前台路由已确认为 `/concepts/:slug`，`frontend/src/App.tsx`；API `/api/concepts/{slug}` 公共只读；merged 词条 Wiki 侧保留归档快照页，但我们只链接 active 目标）。

**DDL**（新增 `sql/063_add_cluster_wiki_projection.sql`，当前最新迁移为 `062_add_gap_maturity.sql`；并在 `src/db.ts` 的 Kysely `Database` 接口登记以下表类型）：

```sql
-- 只读物化投影：由 scripts/lis-wiki/sync_from_wiki.py 全量原子刷新，可按源库重建
CREATE TABLE IF NOT EXISTS cluster_wiki_concepts (
  concept_id TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  canonical_name TEXT NOT NULL,
  short_definition TEXT NOT NULL DEFAULT '',
  category TEXT,
  global_mention_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS cluster_wiki_mentions (
  concept_id TEXT NOT NULL,
  article_id INTEGER NOT NULL,
  PRIMARY KEY (concept_id, article_id)
);
CREATE INDEX IF NOT EXISTS idx_cluster_wiki_mentions_article ON cluster_wiki_mentions(article_id);
CREATE INDEX IF NOT EXISTS idx_cluster_wiki_mentions_concept ON cluster_wiki_mentions(concept_id);

CREATE TABLE IF NOT EXISTS cluster_wiki_relations (
  edge_id TEXT PRIMARY KEY,
  source_concept_id TEXT NOT NULL,
  target_concept_id TEXT NOT NULL,
  relation_type TEXT NOT NULL,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_cluster_wiki_relations_source ON cluster_wiki_relations(source_concept_id);
CREATE INDEX IF NOT EXISTS idx_cluster_wiki_relations_target ON cluster_wiki_relations(target_concept_id);
CREATE INDEX IF NOT EXISTS idx_cluster_wiki_relations_type ON cluster_wiki_relations(relation_type);

CREATE TABLE IF NOT EXISTS cluster_wiki_relation_evidences (
  edge_id TEXT NOT NULL,
  article_id INTEGER NOT NULL,
  quote TEXT NOT NULL,
  PRIMARY KEY (edge_id, article_id, quote)
);
CREATE INDEX IF NOT EXISTS idx_cluster_wiki_evidences_edge ON cluster_wiki_relation_evidences(edge_id);

CREATE TABLE IF NOT EXISTS cluster_wiki_sync_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  source_db_fingerprint TEXT NOT NULL,
  wiki_sync_job_id INTEGER,
  wiki_updated_at TEXT,
  synced_at TEXT NOT NULL,
  stats_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'failed'))
);
```

读取实现：`getTopicDetail()` 内按当前主题一次查询聚合（`cluster_wiki_mentions JOIN article_topic_links` 过滤 `set_version = active` 与当前 `topic_id`，按 `concept_id` 分组得到本地篇数；再取相关概念、关系与证据），避免 N+1；`cluster_wiki_*` 表均为派生快照，可随时从 `lis_wiki.db` 重建，不进入 `cluster_*` 写入路径。

**失败与陈旧处理**：同步失败保留上一版并在 `cluster_wiki_sync_meta.status` 记录失败状态/日志；读取端用 `synced_at` 判断 `isStale`（> 7 天，配置可调）；前端显示同步时间与过期告警；`stats_json` 记录对账数据供运维审计。

### 4.5 实施路径

**P0 — 入口卡 3 区块重构（零 Token，立即见效）**

- 修改 `renderSummary()`：输出 ①、② 两块（③ 在 P1 接入后位于同一 section 内，默认折叠）；① 使用 `overview` + 规则事实 + 先读 3 篇 + 锚点；② 原地升级 `renderConsensusDualView()` 为带 `basisArticleIds` 引用按钮的唯一共识/争议区块，并同步更新 `cluster-detail/index.js` 与 `document-renderer.js` 的渲染调用与 `toc.js` 章节项，确保页面只出现一次共识/争议区块，不复制共识正文到其他区块。
- 为 9 个 `insufficient_data` 主题输出样本不足卡（现有 `renderSummary()` 直接空返回）；为 5 个 6–7 篇 `ok` 主题输出简版事实卡。
- 复用现有 `cluster-cite-pill` 等样式；新增样式只改 `src/public/css/pages/clusters/tabs/tab-synthesis.css`（`cluster-detail.css` 已 `@import`，无需改 bundle；`document-renderer.js` 的 `CSS_FILES` 已内联该文件）。
- 验收：36/5/9 分层；DOM 中共识/争议仅 1 处；所有 96+10 条共识/争议的 `basisArticleIds` 均渲染为 `/articles/:id` 引用按钮且 ID 属于主题成员；6/41 证据不足历史分期显示标签；`document-renderer.js` 生成 HTML 正常；无 XSS。

**P1 — LIS-WIKI 概念层只读投影 + 概念索引（零 Token）**

- 新增 `sql/063_add_cluster_wiki_projection.sql` 与 `src/db.ts` 表类型；新增 `scripts/lis-wiki/sync_from_wiki.py`（只读源库、merged 映射、指纹幂等、事务原子替换、失败回滚 + 告警、`--dry-run`、对账日志）与 cron/锁配置；新增 `WIKI_BASE_URL` 配置。
- 扩展 `getTopicDetail()` 返回 `concepts / conceptRelations / conceptCoverage` 可选字段（仅当投影存在时返回）；`query.ts` 中用 SQL 完成本地篇数聚合，不把全量概念拉到内存。
- 前端实现 ③ 概念索引：核心/连接两层、Top 限额、短定义截断、Wiki 外链、覆盖率/同步时间；折叠区默认收起；无任何复现概念的 7 个主题不渲染。
- 验证：对账脚本断言 3,489 active 概念 / 148 全库复现 / 137 语料复现 / 872 of 1,003 / 898 篇任务状态 / merged 恢复 21 对；主题级断言：#1 核心 28 + 连接 33、#17 零重复、#29 仅 3 个连接、#77 覆盖 22%、#78 覆盖 33%；确认主题详情查询 p95 增幅 ≤ 50ms。
- 验收：完整入口 36 个中 28 个显示核心概念、6 个仅显示连接概念（#29/#35/#39/#40/#62/#82）、2 个不渲染③（#17/#77）；另有 2 个简版（#60/#61）与 5 个样本不足（#51/#52/#63/#68/#79）虽然有连接概念但不展示③；连接概念均带“本主题 1 篇 / 全库 Y 篇”；覆盖率与同步提示正确；同步失败/过期降级可见。

**P2 — 异常关系证据接入**

- 基于 P1 投影，按 4.3 规则 3 返回并渲染“研究张力与空白线索”：仅 `TENSION / CONTRADICTS / REVEALS_GAP`，展示门“至少一端为重复概念”，每主题最多 2 条，带已校验引文与文章回链；卡片自带两端概念名/短定义/ Wiki 链接（端点不要求在概念索引里）。
- 证据条数由证据行统计，不读 `evidence_count`；无展示门通过的主题不渲染子区。
- 验证：基线 14 个主题 / 23 对可见（#1 从 8 对中按规则取 2 条，#13 从 14 对中取 2 条）；断言异常展示门外的主题（如 #17、#66、#83、#77、#78）不出现关系子区；抽检每条展示边 `quote_verified = 1` 且 `article_id` 可解析；无 XSS。
- 结构/机制类关系本期不展示；如需上线，另写 PRD 明确端点允许范围与展示价值后再评估。

**P3 — 可选增强（需埋点数据支持后再决定）**

- `entry_lead`：作为**新增可选字段**写入 `cluster_analysis_synthesis.md`（不改变 `overview` 语义），读取端缺失时回退 `overview`；仅随主题自然变脏时生成，**不做全量强制重算**（提示词指纹会改变 `inputHash`，强制重算等于 41 个主题的完整 LLM 回归，不属于“少量输出 Token”）。注意当前 `system_prompts` 表没有 `cluster_analysis_synthesis` 行（走默认文件）；如线上存在自定义覆盖，需要走提示词治理流程而非只改文件。
- 若埋点证明概念索引有正向增益，再评估将 Top 概念/异常关系作为补充证据注入阶段 A 提示词（占用上下文预算，需 token 预算与回归，不新增调用阶段）；不把主题正文写入 LIS-WIKI 概念库或 SAG 索引；跨系统只允许输出结构化 topic→concept 投影（主题名、主题版本、概念 slug、统计数），由 Wiki 侧独立展示。
- LIS-WIKI 侧概念误合并修复是长期依赖；在修复完成前，`clusters` 通过“只取 active、merged 映射、只展示已验证异常关系、只展示复现概念”降低风险暴露。

### 4.6 导出兼容、TOC 与样式

- `src/topic-cluster/document-renderer.js` 直接 import `renderSummary / renderConsensusDualView / renderReviews / renderInsights` 等纯字符串函数生成 HTML 快照，并手工内联 `src/public/css/pages/clusters/tabs/tab-synthesis.css` 等 CSS 文件。因此：
  - 新的 3 区块渲染必须保持纯字符串、无 DOM/浏览器 API 依赖，可直接被 Node 端调用；
  - `renderConsensusDualView` 迁移/合并进入口后，`document-renderer.js` 与 `cluster-detail/index.js` 必须同步修改调用，避免重复输出或遗漏；
  - 新增 CSS 只写 `src/public/css/pages/clusters/tabs/tab-synthesis.css`（页面已通过 `cluster-detail.css` `@import`，导出器 `CSS_FILES` 已包含该文件）；不要新增独立 CSS 入口；
  - 导出器不做客户端事件绑定；若新模块需要折叠交互，导出 HTML 应使用原生 `<details>` 或默认展开可读形式。
- `toc.js` 的章节计数与锚点需同步更新：共识/争议计数仍取 `analysis.consensus / controversies`，但锚点指向新的唯一区块；新增概念索引仅在区块存在时生成 TOC 项（可折叠）。
- 历史 173 份 `cluster_topic_documents` 快照不回溯改写；新生成版本必须包含 3 区块并通过 Node 端渲染测试。

### 4.7 测试计划

按仓库现有 `scripts/test-*.ts` 风格补充测试脚本（不引入新测试框架）：

- **渲染夹具**：覆盖 #1（完整、核心+连接、关系展示门通过）、#17（9 篇、无重复概念）、#77（9 篇、零重复、低覆盖 22%）、#78（6 篇、简版+零重复）、#83（3 篇、样本不足、关系被门过滤）、#51（3 篇样本不足）；断言区块存在/不存在、概念 tier 标签、覆盖率文案、无空壳。
- **口径断言**：从两份 snapshots 复算并断言 30/20/13/7 主题分布、#1 核心 28 / 连接 33、#1 核心 Top 列表、#29 仅连接、基线 14 主题 / 23 对关系、`evidence_count` 不参与展示计数、merged 映射 +21 mention 对。
- **安全与链接**：向夹具注入 `<script>` 名称/定义/引文，断言全部转义；断言 `rel="noopener"`、中文 slug 编码、`WIKI_BASE_URL` 白名单、无 `javascript:` 链接。
- **导出兼容**：Node 端调用 `renderClusterDocumentHtml` 对夹具生成 HTML，断言 3 区块存在、不抛错且与页面渲染函数同源；`pnpm run typecheck` 通过。
- **投影同步**：`--dry-run` 不改库、指纹不变跳过、事务失败保留旧数据、锁并发互斥、对账 stats 与基线一致；只读打开源库不产生 WAL 写入；断言 `getTopicDetail` 在无投影/投影过期/投影损坏时正确降级且不抛 500。
- **性能**：在 1,003 篇 / 50 主题快照上测 `getTopicDetail` API p95，新增查询增幅 ≤ 50ms。

### 4.8 灰度与回滚

- **阶段 0（预演）**：在部署机对 `lis_wiki.db` 跑 `sync_from_wiki.py --dry-run`，打印对账结果；与本文基线核对（3,489 / 148 / 137 / 872 / 2,752 / 3,122 / 898 / +21）。
- **阶段 1（只建表与同步，不改 UI）**：执行 `sql/063` 迁移（`scripts/migrate.ts` 会先自动备份 `rss-tracker.db`）；上线 cron 同步任务，观察 2–3 个周期成功、失败告警与陈旧标识正常；此时 `getTopicDetail` 新增字段可返回但前端忽略，无用户可见变化。
- **阶段 2（前端灰度）**：先以小范围开关（如 `CLUSTER_WIKI_UI_ENABLED` 配置，默认关闭，验证后开启）或内部访问验证 3 区块与概念索引；确认无回归后全量开启。开关关闭时前端不请求/不渲染 ③（接口字段仍可返回），P0 的 3 区块重构独立于投影，可在 P1 之前单独上线。
- **回滚**：前端回滚到上一版本静态资源即可恢复旧导读；投影表为纯派生数据，必要时 `DROP TABLE cluster_wiki_*` 并从 `lis_wiki.db` 重建，不影响 `cluster_*` 业务表；迁移脚本执行前已有自动备份。
- **变更联动**：主题 remap / 归档后，投影数据不失效（以 `article_topic_links` active 版本实时聚合）；Wiki 侧概念合并后，下一次同步会重新映射 merged mentions 与 active 概念集合。

### 4.9 埋点与 P3 决策指标

当前没有任何“阅读反馈”采集，P3 无法被数据回答。最小埋点方案（复用前端现有事件/日志通道或新增轻量 `POST /api/cluster-topics/:slug/ui-events`，字段匿名聚合）：

- 事件：`entry_citation_click`（topicId, articleId, source=consensus|controversy）、`entry_reading_click`（先读 3 篇）、`concept_index_toggle`（topicId, expanded）、`entry_concept_click`（conceptId, tier）、`entry_relation_quote_click`（edgeId, articleId）、`entry_anchor_click`（target=reviews|gaps|adjacent）。
- Wiki 外链统一追加 `?from=clusters&topic=<slug>`（Wiki 忽略未知 query，不影响页面；便于 Wiki 侧归因分析）。
- P3 决策建议指标（上线后观察 2–4 周，阈值按实际流量校准）：概念索引展开率、入口区引用点击率、概念外链点击率、摘要到子群综述到达率；只有在相对基线（P0 上线前/关闭概念索引时）有正向增益时，才考虑 `entry_lead` 或阶段 A 注入，否则保持现状或回退 ③。

---

## 五、验收标准（可度量）

1. **分层与入口**：36 个主题显示完整入口（①+②+③按条件），5 个显示简版事实卡，9 个显示样本不足卡；任何主题不出现空白摘要区或空壳概念区。
2. **3 区块与去重**：摘要区只含 3 个区块；DOM 中“共识/争议”只剩 1 处（唯一区块），子课题地图、未决问题 Top3、关联主题、版本信息不再在摘要中复制内容，仅允许文字锚点；1440×900 下折叠态摘要区高度 ≤ 720px，首条子群综述可在 1.5 屏内到达；375px 宽度无横向溢出。
3. **证据回链**：96 条 consensus + 10 条 controversies 全部渲染 `basisArticleIds` 引用按钮，程序校验 100% ID 存在于 `articles` 且属于当前主题成员，`href=/articles/:id` 可解析；`quotes` 当前为空则不渲染空引号元素；6/41 个证据不足的历史分期显示“证据不足”提示；不出现“每条带引文”文案。
4. **概念口径**：核心 = 本主题 `localMentionCount >= 2`，连接 = 全库 `mention_count >= 2` 且本地 1；基线断言：50 个主题中 30 个有核心、20 个无核心、13 个仅连接（完整入口 6 + 简版 2 + 样本不足 5）、7 个无任何复现概念（#17/#55/#59/#66/#77/#78/#83）；完整入口 36 个中 28 个有核心、6 个仅连接（#29/#35/#39/#40/#62/#82）、2 个不渲染 ③（#17/#77）；#1 核心 28 / 连接 33，展示核心 ≤6、连接 ≤4；连接概念必须标注“本主题 1 篇 / 全库 Y 篇”；7 个零复现主题不渲染 ③。
5. **关系线索**：仅展示 `TENSION / CONTRADICTS / REVEALS_GAP`，全部满足 `quote_verified = 1`，至少一端为本主题核心或连接概念，每主题 ≤2 条，卡片自带两端概念名与 Wiki 链接；基线 14 个主题 / 23 对可见（#1 从 8 对取 2、#13 从 14 对取 2）；证据条数由证据行实时统计；不展示结构类/未验证边/无空壳。
6. **覆盖率与同步**：③ 底部展示“概念覆盖 X/Y (Z%) · 同步于 日期”；覆盖率 <50% 或同步超过 7 天/同步失败时显示降级或过期提示并隐藏关系线索（当前 <50% 仅 #77/#78，均已在零复现列表，规则为防御性）；同步失败保留上一版并触发告警。
7. **成本与缓存**：P0/P1/P2 不修改 `cluster_analysis_synthesis` 提示词、不新增 LLM 调用阶段；P3 若新增 `entry_lead` 不改变 `overview` 契约且只在 `is_dirty` 主题生成，不强制重算 41 个主题。
8. **导出与性能**：新生成的 HTML 版本文件包含 3 区块且 Node 端渲染无异常；TOC 锚点与计数正确；外链编码/XSS 测试通过；`getTopicDetail` p95 增幅 ≤ 50ms。
9. **对账**：同步脚本 `stats_json` 与基线对账（3,489 active 概念 / 148 全库复现 / 137 语料复现 / 872 of 1,003 覆盖 / 898 篇任务状态 / 2,752 已验证边 / 3,122 已验证证据 / merged 恢复 21 对）一致或有显式差异报告；不把主题正文写入 LIS-WIKI 或 SAG 索引。
10. **埋点就绪**：4.9 所列事件已上报且可按事件聚合查询，能支撑 P3 的继续/回退决策。

示例（主题 #1）：现状为三段无引用的约 100 字文本；改造后为——① “238 篇已关联 · 2024–2026 · 8 个子课题综述 · 32 条未决问题（active 空白，含子课题）” + 导语 + 先读 3 篇；② 2 条带文献回链的共识 + 空态争议提示（该主题当前 0 条争议）；③ 折叠概念索引：核心 Top 6（人智协同 5/14、人机协同服务模式 4/5、数据与知识双驱动方法 4/4、AI素养 3/10、可信数据空间 3/9、AI素养教育 3/6）+ 连接 Top 4（用户画像 1/5、智能咨询服务 1/4、图书馆专业化 1/3、全民阅读推广服务体系 1/3）+ 研究张力与空白线索 2 条（如 图书馆数据权力 —TENSION→ 用户数字权利，引文+文章 #6113；开放科学服务模式 —TENSION→ 智能知识服务模式，引文+#12899）+ “概念覆盖 86.9% · 同步于 2026-12-23”。全部来自现有已校验数据或只读投影，不新增 Token 成本。（注：未决问题计数取运行时 `detail.gaps.length`，#1 当前为 active 账本 32 条。）

---

## 六、风险与限制

| 风险 | 表现 | 应对 |
| --- | --- | --- |
| 概念口径漂移 | v1 把“主题内复现（合计）”与“本地核心复现”混用，导致 7 vs 20、23 vs 9、61 vs 28 | 以 2.3.1 定义为准；SQL 与渲染测试双向断言；连接概念强制标注“本主题 1 篇 / 全库 Y 篇” |
| 概念原子化 | 3,489 active 概念中 3,341 仅 1 篇提及；20 个主题无本地核心概念，13 个仅连接概念，7 个无任何复现概念 | 双层展示与限额；无核心不冒充核心；7 个主题不渲染概念区 |
| 关系端点口径不一致 | 若要求端点都在展示 Top10，异常类为 0；若放开到任意本地概念则有 27 主题/109 对，97/109 对为单篇概念噪声 | 统一为“端点=本主题任意提及概念，展示门=至少一端是重复概念”，卡片自带两端概念名/链接，每主题最多 2 条；结构类本期不展示 |
| 关系字段不可信 | 586/3,224 条边 `evidence_count` 与已验证证据行数不一致 | 证据数量从 `cluster_wiki_relation_evidences` 实时计数，不读 `evidence_count` |
| 概念误合并 | 已有升级文档记录通用别名桥接导致 5 个概念错并；库内 197 个 merged、91 批 LLM 合并 | 只取 active；merged 提及按 `merged_into_id` 映射而非丢弃；强制 `quote_verified = 1`；待 Wiki 侧修复 |
| 关系不完整 | 4,917 个候选关系对仅 1,945 已评估（pending 2,972） | 同步元信息标注版本与时间；文案不声称“完整知识图谱”；异常类仅展示已验证边 |
| 共识无引文 | 96 consensus + 10 controversies + 41 historicalStages 的 `quotes` 全为空（0/147） | 以 `basisArticleIds` 做文献回链，不承诺引文；`quotes` 非空时条件渲染；6/41 历史分期显式标“证据不足” |
| 提示词变更成本 | 修改提示词改变 `inputHash` 指纹；仅 24/50 主题 dirty，强制重算等于 41 主题 LLM 回归 | 不改 `overview` 语义；P3 的 `entry_lead` 作为可选字段随自然 dirty 生成并回退 overview；不强制全量重算 |
| 覆盖率与新鲜度 | clusters 成员 105 篇不在 Wiki；13 pending/13 extracted/3 failed；Wiki 5 天周期 vs RSS 日更 | 展示覆盖率与同步时间；<50% 或 >7 天降级/告警；同步失败保留上一版 |
| 跨库与部署耦合 | 直接联查 Wiki DB 受路径、WAL、schema 迁移、服务不可用影响 | 只读物化投影到 `rss-tracker.db`，请求路径不跨库；同步脚本 fail-loud + 告警；投影可重建 |
| 页面拥挤与重复 | 原 v1 提出 12 区块且复制共识/未决问题/关联主题，把子群综述推远 | 严格 3 区块 + 锚点；共识唯一展示处；首屏高度预算与移动端检查 |
| 导出兼容 | `document-renderer.js` 复用前端纯渲染函数并内联指定 CSS；改函数签名/引入 DOM 会破坏 173 份快照生成链路 | 保持纯字符串无 DOM；同步更新 index.js 与 document-renderer.js 调用；CSS 只写 `tab-synthesis.css`；Node 端导出测试 |
| 安全与编码 | 跨系统文本（概念名/定义/引文）可能含 HTML；中文 slug 未编码；外链白名单缺失 | 全量 `escapeHtml`；`encodeURIComponent(slug)`；`WIKI_BASE_URL` 白名单校验；`rel="noopener"`；不复制 `content_md` |
| 决策无数据 | P3 想靠“阅读反馈”决策，但没有埋点 | 4.9 最小事件集 + Wiki 外链 `from=clusters` 归因；2–4 周后按相对基线决定去留 |

---

## 七、一句话总结

把「Wiki 短文」理解为“导读的形态”，而不是“第五份内容层”：用 `clusters` 已有证据资产把「主题综述导读」替换为 3 区块入口卡，并以只读、可重建、可降级的投影接入 LIS-WIKI 的**核心/连接双层概念**与**带已校验引文的异常关系线索**；只在证据足够的主题上展开，真正的百科式知识沉淀、概念归并与正文留在 LIS-WIKI。该方案收益最大、风险可控、不增加 Token 成本，也不破坏两边各自的知识层边界。

---

## 八、实施记录（2026-12-24）

- **P0 / P1 / P2 已实现**：入口卡 3 区块与三种分层（简版事实卡不展示导语结论与概念索引，但保留已有证据化共识/历史分期，确保证据回链不丢失）、证据化共识/争议唯一展示处、概念索引（核心/连接分层 + 短定义 + 覆盖率/同步时间）、异常关系线索（每主题 ≤2、仅已验证引文）；页面与导出器同源，TOC 锚点同步更新。
- **P3**：已实现最小埋点（`sql/064_add_cluster_ui_events.sql` + `POST /api/cluster-topics/:slugOrId/ui-events` + 六类前端事件），`entry_lead` 读取端已支持（缺失回退 `overview`）；**默认提示词未改动**，待 2–4 周埋点证明概念索引有正向增益后再评估是否写入 `entry_lead` 或注入阶段 A。
- **灰度与降级**：`CLUSTER_WIKI_UI_ENABLED` 默认关闭；`WIKI_BASE_URL` 为空或非 http(s) 时只展示文本不生成外链；投影缺失/损坏、覆盖 <50%、过期或最近同步失败均降级且不 500。
- **真实快照基线复核（映射后口径）**：分层 36/5/9；完整入口 28 个有核心、7 个仅连接（#17/#29/#35/#39/#40/#62/#82）、1 个零复现（#77）；零复现共 6 个（#55/#59/#66/#77/#78/#83）；关系展示门 14 主题 / 23 对（#1 门内 3 对、#13 1 对，展示上限 2 条后 21 对）；#1 核心 30 / 连接 34。与本文旧基线差异来自 merged 提及映射恢复，详见维护手册 §12.4。
- **回归**：新增 `pnpm run test:topic-synthesis`（20 项）与同步脚本 pytest（12 项），原有 6 组 TS 回归（10/7/9/7/15/57 项）与 `test:topic-remap` 全部通过。
