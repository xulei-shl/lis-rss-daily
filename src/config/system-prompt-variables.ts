/**
 * 系统提示词变量定义
 *
 * 这是系统提示词变量的单一数据源（Single Source of Truth）。
 *
 * - 后端：用于默认模板初始化和运行时验证
 * - 前端：通过 API 获取，用于 UI 提示和变量说明
 *
 * 新增变量时：
 * 1. 在对应类型的 variables 中添加变量定义
 * 2. 在 filter.ts 或 agent.ts 中传入变量值
 * 3. 前端会自动显示新变量
 */

/**
 * 变量描述接口
 */
export interface VariableDescription {
  /** 变量说明（中文） */
  description: string;
  /** 数据来源说明 */
  source?: string;
  /** 是否必需 */
  required?: boolean;
}

/**
 * 按类型分组的变量定义
 */
export const PROMPT_VARIABLES: Record<string, Record<string, VariableDescription>> = {
  /**
   * filter 类型变量 - 文章过滤
   */
  filter: {
    TOPIC_DOMAINS: {
      description: '主题领域列表',
      source: '从 topic_domains 和 topic_keywords 表动态构建',
      required: true,
    },
    ARTICLE_TITLE: {
      description: '文章标题',
      source: 'articles.title',
      required: true,
    },
    ARTICLE_URL: {
      description: '文章链接',
      source: 'articles.url',
      required: false,
    },
    ARTICLE_CONTENT: {
      description: '正文内容（截取前 2000 字符）',
      source: 'articles.markdown_content || articles.content',
      required: false,
    },
    SOURCE_TYPE: {
      description: 'RSS 源类型（journal/blog/news）',
      source: 'rss_sources.source_type（通过 articles.rss_source_id 关联）',
      required: false,
    },
  },

  /**
   * summary 类型变量 - 文章摘要
   */
  summary: {
    ARTICLE_TITLE: {
      description: '文章标题',
      source: 'articles.title',
      required: true,
    },
    ARTICLE_CONTENT: {
      description: '正文内容（截取前 3000 字符）',
      source: 'articles.markdown_content || articles.summary',
      required: true,
    },
  },

  /**
   * keywords 类型变量 - 关键词提取
   */
  keywords: {
    ARTICLE_TITLE: {
      description: '文章标题',
      source: 'articles.title',
      required: true,
    },
    ARTICLE_CONTENT: {
      description: '正文内容（截取前 1200 字符）',
      source: 'articles.markdown_content',
      required: true,
    },
    ARTICLE_URL: {
      description: '文章链接',
      source: 'articles.url',
      required: false,
    },
  },

  /**
   * translation 类型变量 - 中英翻译
   */
  translation: {
    ARTICLE_TITLE: {
      description: '文章标题',
      source: 'articles.title',
      required: false,
    },
    ARTICLE_CONTENT: {
      description: '正文内容（截取前 3000 字符）',
      source: 'articles.markdown_content || articles.content',
      required: false,
    },
  },

  /**
   * analysis 类型变量 - 文章分析（预留，暂未实现）
   */
  analysis: {
    ARTICLE_TITLE: {
      description: '文章标题',
      source: '预留',
      required: true,
    },
    ARTICLE_SOURCE: {
      description: '文章来源',
      source: '预留',
      required: false,
    },
    ARTICLE_AUTHOR: {
      description: '文章作者',
      source: '预留',
      required: false,
    },
    PUBLISHED_DATE: {
      description: '发布日期',
      source: '预留',
      required: false,
    },
    ARTICLE_CONTENT: {
      description: '正文内容',
      source: '预留',
      required: true,
    },
  },

  /**
   * daily_summary 类型变量 - 当日总结
   */
  daily_summary: {
    ARTICLES_LIST: {
      description: '文章列表（标题、摘要、来源）',
      source: '从 articles 表动态构建，按源类型优先级排序',
      required: true,
    },
    DATE_RANGE: {
      description: '日期范围',
      source: 'YYYY-MM-DD 格式',
      required: true,
    },
    SUMMARY_LENGTH: {
      description: '期望的摘要长度',
      source: '默认 800-1000 字',
      required: false,
    },
  },

  /**
   * daily_summary_journal 类型变量 - 期刊类每日总结（全部期刊 / 通过期刊）
   */
  daily_summary_journal: {
    ARTICLES_LIST: {
      description: '文章列表（标题、摘要、来源）',
      source: '从 articles 表动态构建，按源类型优先级排序',
      required: true,
    },
    DATE_RANGE: {
      description: '日期范围',
      source: 'YYYY-MM-DD 格式',
      required: true,
    },
    SUMMARY_LENGTH: {
      description: '期望的摘要长度',
      source: '默认 800-1000 字',
      required: false,
    },
  },

  /**
   * daily_summary_blog_news 类型变量 - 资讯类每日总结
   */
  daily_summary_blog_news: {
    ARTICLES_LIST: {
      description: '文章列表（标题、摘要、来源）',
      source: '从 articles 表动态构建，按源类型优先级排序',
      required: true,
    },
    DATE_RANGE: {
      description: '日期范围',
      source: 'YYYY-MM-DD 格式',
      required: true,
    },
    SUMMARY_LENGTH: {
      description: '期望的摘要长度',
      source: '默认 800-1000 字',
      required: false,
    },
  },

  /**
   * insights 类型变量 - 洞察总结
   */
  insights: {
    ARTICLES_LIST: {
      description: '文章列表（标题、摘要、来源）',
      source: '从 articles 表动态构建',
      required: true,
    },
    DATE_RANGE: {
      description: '日期范围',
      source: 'YYYY-MM-DD 格式',
      required: true,
    },
  },

  /**
   * cluster_facet 类型变量 - 主题聚类切面抽取
   */
  cluster_facet: {
    ARTICLE_TITLE: {
      description: '文章标题',
      source: 'articles.title',
      required: true,
    },
    AI_SUMMARY: {
      description: '全文总结（可能被截断）',
      source: 'articles.ai_summary',
      required: true,
    },
    METHOD_VOCAB: {
      description: '规范研究方法词表（method 字段只能取自此表）',
      source: 'src/topic-cluster/domain/vocab.ts 的 FACET_METHODS',
      required: true,
    },
    OBJECT_VOCAB: {
      description: '规范研究对象词表（study_object 的通用类别只能取自此表）',
      source: 'src/topic-cluster/domain/vocab.ts 的 FACET_OBJECTS',
      required: true,
    },
  },

  /**
   * cluster_analysis 类型变量 - 主题多维分析
   */
  cluster_analysis: {
    TOPIC_NAME: {
      description: '主题名称',
      source: 'cluster_topics.name',
      required: true,
    },
    TOPIC_KEYWORDS: {
      description: '主题关键词（逗号分隔）',
      source: 'cluster_topics.keywords',
      required: true,
    },
    TOPIC_STATS: {
      description: '主题概览统计与规则计算的替代指标',
      source: '规则计算（周期指标/方法分布）',
      required: true,
    },
    THREADS_JSON: {
      description: '已完成时间排序与串联的角度/线索结构化清单',
      source: '规则计算（簇内分群与串链）',
      required: true,
    },
    MATRIX_SUMMARY: {
      description: 'method × study_object 覆盖矩阵与空缺格',
      source: '规则聚合',
      required: true,
    },
  },

  /**
   * cluster_analysis_synthesis 类型变量 - 阶段 A
   */
  cluster_analysis_synthesis: {
    TOPIC_NAME: {
      description: '主题名称',
      source: 'cluster_topics.name',
      required: true,
    },
    TOPIC_KEYWORDS: {
      description: '主题关键词（逗号分隔）',
      source: 'cluster_topics.keywords',
      required: true,
    },
    TOPIC_STATS: {
      description: '月度序列、漂移、熵与样本充足性',
      source: '规则计算（周期指标）',
      required: true,
    },
    THREADS_JSON: {
      description: '角度骨架 + 代表文献证据包',
      source: '规则计算（分群/串链）+ 切面/全文总结',
      required: true,
    },
    MATRIX_SUMMARY: {
      description: 'method × study_object 覆盖矩阵与空缺格',
      source: '规则聚合',
      required: true,
    },
    CHANGE_CONTEXT: {
      description: '上次综述摘要与本轮新增文献',
      source: 'cluster_topic_analysis + article_topic_links',
      required: true,
    },
  },

  /**
   * cluster_analysis_paradigm 类型变量 - 阶段 B
   */
  cluster_analysis_paradigm: {
    TOPIC_NAME: {
      description: '主题名称',
      source: 'cluster_topics.name',
      required: true,
    },
    TOPIC_KEYWORDS: {
      description: '主题关键词（逗号分隔）',
      source: 'cluster_topics.keywords',
      required: true,
    },
    TOPIC_STATS: {
      description: '月度序列、漂移、熵与样本充足性',
      source: '规则计算（周期指标）',
      required: true,
    },
    THREADS_JSON: {
      description: '角度骨架 + 代表文献证据包 + 语义相关主题候选',
      source: '规则计算（分群/串链）+ 切面/全文总结 + 主题向量检索',
      required: true,
    },
    MATRIX_SUMMARY: {
      description: 'method × study_object 覆盖矩阵与空缺格',
      source: '规则聚合',
      required: true,
    },
    SYNTHESIS_SUMMARY: {
      description: '阶段 A 已生成的理论/对象/方法综述摘要',
      source: '阶段 A 输出',
      required: true,
    },
  },

  /**
   * cluster_deep_review 类型变量 - 主题内深度综述
   */
  cluster_deep_review: {
    TOPIC_NAME: {
      description: '所属主题名称',
      source: 'cluster_topics.name',
      required: true,
    },
    TOPIC_KEYWORDS: {
      description: '主题关键词（逗号分隔）',
      source: 'cluster_topics.keywords',
      required: true,
    },
    GROUP_STATS: {
      description: '子簇文献数、时间范围、主要方法与对象，并附加全主题矩阵/时效/主题级空白上下文',
      source: '规则计算（二次聚类）+ 主题级上下文',
      required: true,
    },
    EVIDENCE_JSON: {
      description: '子簇证据包（切面 + 原文短句 + 全文总结节选）',
      source: 'article_cluster_facets + articles.ai_summary',
      required: true,
    },
    PREVIOUS_REVIEW: {
      description: '上一次综述的标题与摘要（增量续写用）',
      source: 'cluster_topic_reviews',
      required: true,
    },
    NEW_ARTICLE_IDS: {
      description: '本次新增文献 id',
      source: 'article_topic_links 差量',
      required: true,
    },
  },

  /**
   * cluster_subtopic_gaps 类型变量 - 子主题独立研究空白分析
   */
  cluster_subtopic_gaps: {
    TOPIC_NAME: {
      description: '所属主题名称',
      source: 'cluster_topics.name',
      required: true,
    },
    TOPIC_KEYWORDS: {
      description: '主题关键词（逗号分隔）',
      source: 'cluster_topics.keywords',
      required: true,
    },
    SUBTOPIC_STATS: {
      description: '子课题规模、时间范围、局部方法×对象分布与空缺格，并附加全主题矩阵/时效/已有空白摘要',
      source: '规则计算（局部矩阵与频次）+ 主题级上下文',
      required: true,
    },
    REVIEW_CONTEXT: {
      description: '本子课题深度综述标题、摘要与分歧摘要',
      source: 'cluster_topic_reviews',
      required: true,
    },
    MEMBERS_JSON: {
      description: '本子课题全量成员轻量切面（研究问题/方法/对象/发现/局限）',
      source: 'article_cluster_facets + articles.title',
      required: true,
    },
  },

  /**
   * cluster_insight 类型变量 - 主题内洞察
   */
  cluster_insight: {
    REPORT_SCOPE: {
      description: '元簇覆盖的主题范围',
      source: '规则计算（二次聚类）',
      required: true,
    },
    REVIEWS_JSON: {
      description: '成员综述（标题、摘要、主题与核心小节摘要）',
      source: 'cluster_topic_reviews',
      required: true,
    },
    GAPS_JSON: {
      description: '成员研究空白（文本、依据、来源范围、所属子课题、方法/对象与上次成熟度）',
      source: 'cluster_topic_gaps',
      required: true,
    },
    PREVIOUS_REPORT: {
      description: '上一次洞察报告的标题与核心判断（增量用）',
      source: 'cluster_insight_reports',
      required: true,
    },
    CHANGE_CONTEXT: {
      description: '本次新增综述/空白节点',
      source: '二次聚类差量',
      required: true,
    },
  },

  /**
   * cluster_taxonomy_judge 类型变量 - 周度子主题分类判官
   */
  cluster_taxonomy_judge: {
    TOPIC_NAME: {
      description: '所属主题名称',
      source: 'cluster_topics.name',
      required: true,
    },
    TOPIC_KEYWORDS: {
      description: '主题关键词（逗号分隔）',
      source: 'cluster_topics.keywords',
      required: true,
    },
    SUBTOPICS_JSON: {
      description: '候选子主题（含全部成员 id 与代表文献切面）',
      source: '规则聚类 + article_cluster_facets + articles.title',
      required: true,
    },
  },

  /**
   * cluster_naming 类型变量 - 主题命名
   */
  cluster_naming: {
    FACETS_JSON: {
      description: '簇内文献切面列表',
      source: 'article_cluster_facets.facet_json',
      required: true,
    },
  },

  /**
   * email_parse 类型变量 - 邮件文章解析
   */
  email_parse: {
    EMAIL_SUBJECT: {
      description: '邮件主题',
      source: 'email.subject',
      required: true,
    },
    EMAIL_CONTENT: {
      description: '邮件正文（HTML 或纯文本）',
      source: 'email.html || email.text',
      required: true,
    },
    EMAIL_FROM: {
      description: '发件人地址',
      source: 'email.from',
      required: false,
    },
  },
};

/**
 * 获取指定类型的变量列表（变量名数组）
 */
export function getVariableNames(type: string): string[] {
  return Object.keys(PROMPT_VARIABLES[type] || {});
}

/**
 * 获取指定类型的变量定义（用于前端展示）
 */
export function getVariableDefinitions(type: string): Record<string, VariableDescription> {
  return PROMPT_VARIABLES[type] || {};
}

/**
 * 将变量定义转换为 JSON 字符串格式（用于数据库存储）
 */
export function variablesToJSON(type: string): string {
  const vars = PROMPT_VARIABLES[type] || {};
  const result: Record<string, string> = {};
  for (const [key, info] of Object.entries(vars)) {
    result[key] = info.description;
  }
  return JSON.stringify(result);
}

/**
 * 验证运行时传入的变量是否包含所有必需变量
 */
export function validateRequiredVariables(
  type: string,
  providedVars: Record<string, unknown>
): { valid: boolean; missing: string[] } {
  const vars = PROMPT_VARIABLES[type] || {};
  const missing: string[] = [];

  for (const [key, info] of Object.entries(vars)) {
    if (info.required && providedVars[key] === undefined) {
      missing.push(key);
    }
  }

  return {
    valid: missing.length === 0,
    missing,
  };
}

/**
 * 任务类型常量（用于 LLM 配置验证）
 * 从 config/types.yaml 动态加载
 */
import { getTaskTypeCodes } from './types-config.js';

const _taskTypes = getTaskTypeCodes();
export const TASK_TYPES = _taskTypes as readonly string[];

/**
 * 任务类型（用于 LLM 配置验证）
 */
export type TaskType = 'filter' | 'summary' | 'keywords' | 'translation' | 'daily_summary' | 'daily_summary_journal' | 'daily_summary_blog_news' | 'analysis' | 'insights' | 'email_parse' | 'cluster_facet' | 'cluster_analysis' | 'cluster_naming' | 'cluster_review' | 'cluster_insight' | 'cluster_judge';
