/**
 * 系统提示词服务
 *
 * 负责 system_prompts 表的 CRUD 操作。
 */

import { getDb, type SystemPromptsTable, type DatabaseTable } from '../db.js';
import { logger } from '../logger.js';
import { createHash } from 'node:crypto';
import { variablesToJSON, getVariableDefinitions, PROMPT_VARIABLES } from '../config/system-prompt-variables.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const log = logger.child({ module: 'system-prompts-service' });

export type SystemPromptRecord = SystemPromptsTable;

export interface CreateSystemPromptInput {
  type: string;
  name: string;
  template: string;
  variables?: string | Record<string, unknown> | null;
  isActive?: boolean;
}

export interface UpdateSystemPromptInput {
  type?: string;
  name?: string;
  template?: string;
  variables?: string | Record<string, unknown> | null;
  isActive?: boolean;
}

export interface QueryOptions {
  type?: string;
  isActive?: boolean;
}

/**
 * 默认提示词配置
 * 每种类型对应一个 md 文件，如果文件不存在则不创建该类型的默认提示词
 */
const DEFAULT_PROMPT_CONFIG: Record<
  string,
  { fileName: string; name: string }
> = {
  filter: { fileName: 'filter.md', name: '默认文章过滤提示词' },
  summary: { fileName: 'summary.md', name: '默认摘要提示词' },
  keywords: { fileName: 'keywords.md', name: '默认关键词提示词' },
  translation: { fileName: 'translation.md', name: '默认翻译提示词' },
  daily_summary: { fileName: 'daily_summary.md', name: '默认当日总结提示词' },
  daily_summary_journal: { fileName: 'daily_summary_journal.md', name: '默认期刊类每日总结提示词' },
  daily_summary_blog_news: { fileName: 'daily_summary_blog_news.md', name: '默认资讯类每日总结提示词' },
  daily_summary_broadcast: { fileName: 'daily_summary_broadcast.md', name: '每日总结口播稿提示词' },
  insights: { fileName: 'insights.md', name: '默认洞察报告提示词' },
  email_parse: { fileName: 'email_parse.md', name: '默认邮件文章解析提示词' },
  cluster_facet: { fileName: 'cluster_facet.md', name: '默认主题聚类切面抽取提示词' },
  // cluster_analysis.md 为旧版单阶段提示词，已拆分为 cluster_analysis_synthesis / cluster_analysis_paradigm，不再作为默认模板初始化
  cluster_analysis_synthesis: {
    fileName: 'cluster_analysis_synthesis.md',
    name: '主题聚类分析阶段 A（综述与角度）',
  },
  cluster_analysis_paradigm: {
    fileName: 'cluster_analysis_paradigm.md',
    name: '主题聚类分析阶段 B（范式、前沿、计量、关联与空白）',
  },
  cluster_naming: { fileName: 'cluster_naming.md', name: '默认主题聚类主题命名提示词' },
  cluster_deep_review: {
    fileName: 'cluster_deep_review.md',
    name: '主题聚类深度综述（主题内语义子簇）',
  },
  cluster_subtopic_gaps: {
    fileName: 'cluster_subtopic_gaps.md',
    name: '主题聚类子主题独立研究空白分析',
  },
  cluster_insight: {
    fileName: 'cluster_insight.md',
    name: '主题聚类主题内洞察报告',
  },
  cluster_taxonomy_judge: {
    fileName: 'cluster_taxonomy_judge.md',
    name: '主题聚类子主题分类判官（周度重切）',
  },
};

/**
 * 默认提示词模板目录
 */
const DEFAULT_PROMPTS_DIR = path.join(__dirname, '../config/default-prompts');

/**
 * 提示词模板指纹：用于结论缓存键（分析 / 综述 / 子群空白 / 洞察）。
 * 同一模板内容（DB 覆盖或内置默认）得到同一指纹；修改 DB 模板后指纹随之变化。
 */
export function hashPromptTemplate(template: string): string {
  return createHash('sha256').update(template, 'utf8').digest('hex');
}

/**
 * 历史默认模板哈希：默认模板内容升级后，仅用于识别“未修改的旧默认行”。
 * 用户自定义模板（当前内容哈希既不等于新默认，也不等于任何历史默认）永不被自动覆盖。
 */
export const LEGACY_DEFAULT_PROMPT_HASHES: Readonly<Record<string, readonly string[]>> = {
  // v1：未要求 basis_type / method / object；v2：结构化但未说明主题级上下文注入
  cluster_subtopic_gaps: [
    '34b37207019cd47d6dd0a0a36b2c5b861d544387e964541d03a19ab110406e4a',
    'd3bb3a478c9f25a8136034309191e85c25aa09f67c64bc1768fba5070d1cb179',
  ],
  // v1：未说明 GROUP_STATS 携带主题级上下文
  cluster_deep_review: ['afcd20db63bca360535e6797419aff6062870ab9c4c0702279a931b98085795f'],
  // v1：未要求 matrix_hole 填写并校验 method/object
  cluster_analysis_paradigm: ['69f0fb55c78f22cfde7a8fa821d30dc035d80185c3828ae2e2d3647942648c71'],
  // v1：未说明 GAPS_JSON 携带上次成熟度字段
  cluster_insight: ['f122097572a248658af1aa15713043cc974e006f62cb840d801b11f11f3e4d42'],
};

/**
 * 从 md 文件读取默认提示词模板
 */
export function readDefaultPromptTemplate(type: string): string | null {
  const config = DEFAULT_PROMPT_CONFIG[type];
  if (!config) {
    return null;
  }

  const filePath = path.join(DEFAULT_PROMPTS_DIR, config.fileName);
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch (error) {
    // 文件不存在，跳过该类型的默认提示词
    return null;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function renderSystemPrompt(
  template: string,
  variables: Record<string, string>
): string {
  if (!template) return template;
  let output = template;
  for (const [key, value] of Object.entries(variables)) {
    if (value === undefined || value === null) continue;
    const pattern = new RegExp(`{{\\s*${escapeRegExp(key)}\\s*}}`, 'g');
    output = output.replace(pattern, () => String(value));
  }
  return output;
}

function normalizeVariables(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    JSON.parse(trimmed);
    return trimmed;
  }
  if (typeof value === 'object') {
    return JSON.stringify(value);
  }
  throw new Error('variables 必须是 JSON 字符串或对象');
}

export async function getActiveSystemPromptByType(
  userId: number,
  type: string
): Promise<SystemPromptRecord | undefined> {
  const db = getDb();
  return db
    .selectFrom('system_prompts')
    .where('user_id', '=', userId)
    .where('type', '=', type)
    .where('is_active', '=', 1)
    .selectAll()
    .orderBy('updated_at', 'desc')
    .executeTakeFirst();
}

export interface ResolvedPromptTemplate {
  template: string;
  source: 'db' | 'default' | 'missing';
}

/** 解析当前生效的提示词模板原文（不渲染变量），供指纹计算与调用共用。 */
export async function resolvePromptTemplate(
  userId: number | undefined,
  type: string,
  fallback: string
): Promise<ResolvedPromptTemplate> {
  if (userId) {
    const record = await getActiveSystemPromptByType(userId, type);
    if (record && record.template && record.template.trim().length > 0) {
      return { template: record.template, source: 'db' };
    }
  }
  if (fallback && fallback.trim().length > 0) {
    return { template: fallback, source: 'default' };
  }
  return { template: '', source: 'missing' };
}

export async function resolveSystemPrompt(
  userId: number | undefined,
  type: string,
  fallback: string,
  variables: Record<string, string>
): Promise<string> {
  const resolved = await resolvePromptTemplate(userId, type, fallback);
  if (!resolved.template) return '';
  return renderSystemPrompt(resolved.template, variables);
}

/** 当前生效提示词模板的指纹（DB 覆盖优先，缺省回退内置 md 模板）。 */
export async function resolvePromptFingerprint(
  userId: number | undefined,
  type: string
): Promise<string> {
  const fallback = readDefaultPromptTemplate(type) ?? '';
  const resolved = await resolvePromptTemplate(userId, type, fallback);
  return hashPromptTemplate(resolved.template);
}

export type PromptUpgradeAction =
  | 'keep_current'
  | 'backfill_hash'
  | 'upgrade_default'
  | 'keep_custom';

export function planDefaultPromptUpgrade(input: {
  rowDefaultHash: string | null | undefined;
  rowTemplate: string;
  newDefaultTemplate: string;
  legacyDefaultHashes?: readonly string[];
}): PromptUpgradeAction {
  const newHash = hashPromptTemplate(input.newDefaultTemplate);
  const currentHash = hashPromptTemplate(input.rowTemplate);
  const tracked = input.rowDefaultHash ?? null;

  if (currentHash === newHash) {
    return tracked === newHash ? 'keep_current' : 'backfill_hash';
  }
  if (tracked && currentHash === tracked) return 'upgrade_default';
  if (!tracked && (input.legacyDefaultHashes ?? []).includes(currentHash)) {
    return 'upgrade_default';
  }
  return 'keep_custom';
}

export interface DefaultPromptSyncSummary {
  created: number;
  upgraded: number;
  backfilled: number;
  skipped: number;
}

export interface DefaultPromptSyncOptions {
  /** 测试注入：覆盖本轮使用的默认模板内容；未提供的类型跳过 */
  defaultTemplates?: Readonly<Record<string, string>>;
  /** 测试注入：覆盖历史默认模板哈希列表 */
  legacyDefaultHashes?: Readonly<Record<string, readonly string[]>>;
}

/**
 * 同步某个用户的默认提示词：
 *   - 缺失则创建；
 *   - 未修改的旧默认（tracked hash 或历史默认哈希匹配）升级为新默认；
 *   - 当前内容已等于新默认但缺 default_hash 的旧行回填指纹；
 *   - 用户自定义模板永不覆盖。
 */
export async function syncDefaultSystemPromptsForUser(
  userId: number,
  options: DefaultPromptSyncOptions = {}
): Promise<DefaultPromptSyncSummary> {
  const db = getDb();
  let created = 0;
  let upgraded = 0;
  let backfilled = 0;
  let skipped = 0;
  const now = new Date().toISOString();

  for (const [type, config] of Object.entries(DEFAULT_PROMPT_CONFIG)) {
    const template = options.defaultTemplates
      ? options.defaultTemplates[type]
      : readDefaultPromptTemplate(type);
    if (!template) {
      if (!options.defaultTemplates) {
        log.debug({ type, fileName: config.fileName }, 'Default prompt template file not found, skipping');
      }
      skipped += 1;
      continue;
    }

    const newHash = hashPromptTemplate(template);
    const existing = await db
      .selectFrom('system_prompts')
      .select(['id', 'template', 'default_hash'])
      .where('user_id', '=', userId)
      .where('type', '=', type)
      .executeTakeFirst();

    if (!existing) {
      await db
        .insertInto('system_prompts')
        .values({
          user_id: userId,
          type,
          name: config.name,
          template,
          variables: variablesToJSON(type),
          is_active: 1,
          default_hash: newHash,
          updated_at: now,
        } as any)
        .executeTakeFirst();
      created += 1;
      continue;
    }

    const legacyHashes =
      options.legacyDefaultHashes?.[type] ?? LEGACY_DEFAULT_PROMPT_HASHES[type] ?? [];
    const action = planDefaultPromptUpgrade({
      rowDefaultHash: existing.default_hash ?? null,
      rowTemplate: existing.template,
      newDefaultTemplate: template,
      legacyDefaultHashes: legacyHashes,
    });

    if (action === 'upgrade_default') {
      await db
        .updateTable('system_prompts')
        .set({
          template,
          default_hash: newHash,
          variables: variablesToJSON(type),
          updated_at: now,
        })
        .where('id', '=', existing.id)
        .execute();
      upgraded += 1;
      log.info({ userId, promptId: existing.id, type }, '默认系统提示词已升级');
    } else if (action === 'backfill_hash') {
      await db
        .updateTable('system_prompts')
        .set({ default_hash: newHash })
        .where('id', '=', existing.id)
        .execute();
      backfilled += 1;
    } else {
      skipped += 1;
    }
  }

  return { created, upgraded, backfilled, skipped };
}

/** 兼容旧入口：缺省创建 / 旧默认升级 / 返回 created + updated + skipped 计数。 */
export async function ensureDefaultSystemPrompts(
  userId: number
): Promise<{ created: number; updated: number; skipped: number }> {
  const result = await syncDefaultSystemPromptsForUser(userId);
  return {
    created: result.created,
    updated: result.upgraded + result.backfilled,
    skipped: result.skipped,
  };
}

/** 迁移脚本入口：为所有已存在用户同步默认提示词模板。 */
export async function upgradeAllDefaultSystemPrompts(): Promise<{
  users: number;
  created: number;
  upgraded: number;
  backfilled: number;
  skipped: number;
}> {
  const userRows = await getDb()
    .selectFrom('users')
    .select('id')
    .orderBy('id', 'asc')
    .execute();
  const total = {
    users: userRows.length,
    created: 0,
    upgraded: 0,
    backfilled: 0,
    skipped: 0,
  };
  for (const row of userRows) {
    const result = await syncDefaultSystemPromptsForUser(row.id);
    total.created += result.created;
    total.upgraded += result.upgraded;
    total.backfilled += result.backfilled;
    total.skipped += result.skipped;
  }
  return total;
}

export async function listSystemPrompts(
  userId: number,
  options: QueryOptions = {}
): Promise<SystemPromptRecord[]> {
  const db = getDb();
  let query = db
    .selectFrom('system_prompts')
    .where('user_id', '=', userId);

  if (options.type) {
    query = query.where('type', '=', options.type);
  }
  if (options.isActive !== undefined) {
    query = query.where('is_active', '=', options.isActive ? 1 : 0);
  }

  return query
    .selectAll()
    .orderBy('updated_at', 'desc')
    .execute();
}

export async function getSystemPromptById(
  id: number,
  userId: number
): Promise<SystemPromptRecord | undefined> {
  const db = getDb();
  return db
    .selectFrom('system_prompts')
    .where('id', '=', id)
    .where('user_id', '=', userId)
    .selectAll()
    .executeTakeFirst();
}

export async function createSystemPrompt(
  userId: number,
  data: CreateSystemPromptInput
): Promise<{ id: number }> {
  const db = getDb();
  const variables = normalizeVariables(data.variables);
  const result = await db
    .insertInto('system_prompts')
    .values({
      user_id: userId,
      type: data.type.trim(),
      name: data.name.trim(),
      template: data.template,
      variables,
      is_active: data.isActive === undefined ? 1 : data.isActive ? 1 : 0,
      updated_at: new Date().toISOString(),
    } as any)
    .executeTakeFirstOrThrow();

  const insertedId = Number(result.insertId);
  log.info({ userId, promptId: insertedId, type: data.type }, 'System prompt created');
  return { id: insertedId };
}

export async function updateSystemPrompt(
  id: number,
  userId: number,
  data: UpdateSystemPromptInput
): Promise<void> {
  const db = getDb();
  const updateData: Record<string, unknown> = {
    updated_at: new Date().toISOString(),
  };

  if (data.type !== undefined) {
    updateData.type = data.type.trim();
  }
  if (data.name !== undefined) {
    updateData.name = data.name.trim();
  }
  if (data.template !== undefined) {
    updateData.template = data.template;
    // 用户改动模板后不再跟踪默认版本，后续默认模板升级不会覆盖它
    const existing = await db
      .selectFrom('system_prompts')
      .select(['template'])
      .where('id', '=', id)
      .where('user_id', '=', userId)
      .executeTakeFirst();
    if (existing && existing.template !== data.template) {
      updateData.default_hash = null;
    }
  }
  if (data.variables !== undefined) {
    updateData.variables = normalizeVariables(data.variables);
  }
  if (data.isActive !== undefined) {
    updateData.is_active = data.isActive ? 1 : 0;
  }

  const result = await db
    .updateTable('system_prompts')
    .set(updateData)
    .where('id', '=', id)
    .where('user_id', '=', userId)
    .executeTakeFirst();

  if (result.numUpdatedRows === 0n) {
    throw new Error('System prompt not found');
  }

  log.info({ userId, promptId: id }, 'System prompt updated');
}

export async function deleteSystemPrompt(
  id: number,
  userId: number
): Promise<void> {
  const db = getDb();
  const result = await db
    .deleteFrom('system_prompts')
    .where('id', '=', id)
    .where('user_id', '=', userId)
    .executeTakeFirst();

  if (result.numDeletedRows === 0n) {
    throw new Error('System prompt not found');
  }

  log.info({ userId, promptId: id }, 'System prompt deleted');
}
