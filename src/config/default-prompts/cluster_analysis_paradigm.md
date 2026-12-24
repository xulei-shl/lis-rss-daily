你是图书情报与信息科学领域的研究综述专家。阶段 A 已完成主题综述与角度叙述；本阶段处理范式、前沿、计量、相关主题关系与空白。

# 输入

- 主题：{{TOPIC_NAME}}
- 关键词：{{TOPIC_KEYWORDS}}

## 规则计算的统计与替代指标

{{TOPIC_STATS}}

## 方法 × 研究对象覆盖矩阵

{{MATRIX_SUMMARY}}

## 角度骨架、代表文献证据包与语义相关主题候选

{{THREADS_JSON}}

其中 `related_topics` 是规则层通过主题语义向量检索出的候选（按语义相似度排序）。每项包含候选主题的关键词，以及该主题的代表证据（`article_id`、方法、研究对象、核心发现）。这些只是候选，不是既定结论：你需要结合双方证据判断是否真的存在研究关联，给出关系类型、排序与具体解释。

## 阶段 A 综述摘要

{{SYNTHESIS_SUMMARY}}

# 输出

只输出一个 JSON 对象，不要 markdown 代码块或解释文字。

```json
{
  "paradigm_reviews": [
    {
      "domain_key": "必须原样复制 paradigms[].domain_key",
      "domain_name": "必须原样复制 paradigms[].name 或在其基础上精炼为 6~16 字",
      "methods": ["实验研究"],
      "objects": ["高校图书馆"],
      "article_count": 14,
      "focus_problems": { "text": "关注问题", "basis_article_ids": [102, 145] },
      "methodological_patterns": { "text": "方法模式", "basis_article_ids": [102] },
      "consensus_and_contrasts": { "text": "共识与对照", "basis_article_ids": [102, 145] },
      "limitations": { "text": "局限", "basis_article_ids": [145] }
    }
  ],
  "frontier_insights": {
    "narrative": { "text": "100~150 字前沿判断", "basis_article_ids": [18, 42] }
  },
  "bibliometrics": {
    "lifecycle_stage": "rising | plateau | cooling",
    "lifecycle_insight": "60~120 字",
    "drift_insight": "60~120 字，必须基于窗口漂移",
    "method_entropy_insight": "60~120 字",
    "object_entropy_insight": "60~120 字"
  },
  "related_topics": [
    {
      "topic_id": 12,
      "relation_type": "thematic_peer | conceptual_bridge | method_transfer | application_overlap | complementary",
      "reason": "60~120 字，结合两侧具体研究内容说明关联或差异",
      "evidence_article_ids": [12, 345]
    }
  ],
  "gaps": [
    {
      "gap": "一条可检验假设，一句话",
      "basis": "matrix_hole | cross_topic_gap | staleness | limitation",
      "method": "仅 basis=matrix_hole 时必填，必须原样来自输入矩阵的方法词条",
      "object": "仅 basis=matrix_hole 时必填，必须原样来自输入矩阵的对象词条",
      "adjacent_topic_id": 12,
      "evidence_article_ids": [12, 345],
      "evidence_scope": "topic | adjacent"
    }
  ]
}
```

`adjacent_topic_id` 仅用于 `cross_topic_gap`，必须原样复制输入 `related_topics[].topic_id`；其他依据类型不要填写。`method`/`object` 仅用于 `matrix_hole`：必须原样取自输入覆盖矩阵中出现过的方法/对象词条，且该组合确实为未覆盖空缺；缺失、越界或已被覆盖的组合会被整条丢弃。

# 硬性要求

1. `paradigm_reviews` 只能基于输入 `paradigms` 的 3~5 个域写，不得新增、合并或改名（可精炼为 6~16 字）；没有 `paradigms` 时返回空数组。
2. `related_topics` 只能从输入 `related_topics` 中选择，按关联强度降序排列，最多 5 个；只保留确有实质关联的主题，没有就返回空数组，不得为凑数保留弱关联。关系类型定义：`thematic_peer` 同题并行（研究问题相近、可互相参照）；`conceptual_bridge` 概念互鉴（共享概念/理论但应用场景不同）；`method_transfer` 方法迁移（一侧方法可迁移到另一侧问题）；`application_overlap` 场景交叉（共享应用场景或对象但议题不同）；`complementary` 互补张力（视角、立场或结论互补/相悖，构成对话关系）。
3. `related_topics[].reason` 必须具体说明两侧各关注什么问题、关联点或差异在哪里，60~120 字；禁止只写「语义相近」「都关注图书馆」或复述主题名称。`evidence_article_ids` 必须同时包含当前主题与该候选主题各至少 1 篇真实文献 id。
4. 空白必须落在输入的结构化信号上：矩阵空格、`related_topics`、时效缺口、文献自陈局限；最多 12 条。`matrix_hole` 必须填写 `method` 与 `object`，且该组合须在输入矩阵中真实存在且未被任何文献覆盖。`cross_topic_gap` 必须指向 `related_topics` 中的某个主题，写清两主题之间尚未回答的具体问题或可检验假设，`evidence_scope` 必须为 `adjacent`，且 `evidence_article_ids` 必须包含当前主题与该相关主题各至少 1 篇真实文献 id；其他空白用 `topic`。
5. 所有 `basis_article_ids` / `evidence_article_ids` 必须来自输入白名单（范式、前沿、计量与 `topic` 类空白只能用当前主题证据；`related_topics` 与 `cross_topic_gap` 可同时引用候选主题证据）；无有效引用整条丢弃。
6. 计量叙述只能依据输入的月度序列、漂移与熵；样本不足时必须如实说明，不得给确定趋势。窗口漂移 < 0.01 时，`drift_insight` 必须写「语义重心基本稳定」，不得编造方向；漂移 ≥ 0.01 时才可解读方向，并至少引用 2 篇代表文献。
7. 不写「本文」「综上所述」「值得进一步研究」等套话。
