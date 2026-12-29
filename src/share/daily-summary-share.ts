/**
 * 每日总结公开分享链接
 *
 * 分享页不依赖登录态：链接只编码日期与总结类型，固定读取调度任务所属用户的
 * 每日总结，避免通过 URL 访问其他用户数据。
 */

import { config } from '../config.js';
import type { SummaryType } from '../api/daily-summary-repository.js';

export const SHARE_SUMMARY_TYPES: readonly SummaryType[] = [
  'journal',
  'blog_news',
  'all',
  'journal_all',
  'search',
  'insights',
];

const SHARE_SUMMARY_TYPE_SET = new Set<string>(SHARE_SUMMARY_TYPES);

export const SHARE_SUMMARY_TYPE_LABELS: Record<SummaryType, string> = {
  journal: '期刊精选',
  blog_news: '博客资讯',
  all: '综合总结',
  journal_all: '全部期刊',
  search: '搜索总结',
  insights: '洞察报告',
};

export const SHARE_SUMMARY_TYPE_DESCRIPTIONS: Record<SummaryType, string> = {
  journal: '今日通过筛选的期刊文献要点回顾，适合通勤或休息时快速收听。',
  blog_news: '今日博客与资讯动态精选，帮你快速了解领域最新进展。',
  all: '今日全部来源文献的综合总结，一网打尽重点内容。',
  journal_all: '今日全部期刊文章汇总，包含未通过筛选的文献，信息更完整。',
  search: '围绕检索主题生成的每日总结语音版。',
  insights: '近期研究洞察报告语音版，梳理领域趋势与重点方向。',
};

export function isShareSummaryType(value: unknown): value is SummaryType {
  return typeof value === 'string' && SHARE_SUMMARY_TYPE_SET.has(value);
}

/** 支持单日 YYYY-MM-DD 与洞察区间 YYYY-MM-DD~YYYY-MM-DD。 */
export function isValidShareDate(value: unknown): value is string {
  return typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}(?:~\d{4}-\d{2}-\d{2})?$/.test(value);
}

export function buildDailySummarySharePath(date: string, type: SummaryType): string {
  return `/share/daily-summary/${encodeURIComponent(date)}/${encodeURIComponent(type)}`;
}

export function buildDailySummaryShareUrl(
  date: string,
  type: SummaryType,
  baseUrl: string = config.publicBaseUrl
): string {
  const base = (baseUrl || '').replace(/\/+$/, '');
  return `${base}${buildDailySummarySharePath(date, type)}`;
}
