/**
 * 主题洞察版本文件生成。
 *
 * 每轮「分析 → 综述 → 洞察」成功后调用：对每个本轮有内容的主题
 * 读取一次完整详情，渲染成自包含 HTML 写入 data/cluster-documents/，
 * 并在 cluster_topic_documents 记一行元数据（版本号按主题递增）。
 *
 * 内容哈希用于幂等：同一主题内容没有实质变化时不会重复产出文件。
 * 每个主题只保留最近若干份，生成新版本时自动清理超出的旧版本（含磁盘文件）。
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../../config.js';
import { logger } from '../../logger.js';
import type { ClusterTopicDocumentsSelection } from '../../db.js';
import { CLUSTER_CONFIG } from '../config.js';
import { getTopicDetail, type TopicDetail } from '../query.js';
import {
  deleteTopicDocument,
  getLatestTopicDocument,
  insertTopicDocument,
  listTopicDocuments,
} from '../repo/documents.js';
import { renderClusterDocumentHtml } from '../document-renderer.js';

const log = logger.child({ module: 'topic-cluster/document-generator' });

// 渲染模板版本：模板/样式变化时递增，使旧文件在下次生成时被新版本取代。
const DOCUMENT_RENDERER_VERSION = 5;

// 每个主题最多保留的历史版本数；超出部分在下次生成新版本时自动清理。
const MAX_DOCUMENTS_PER_TOPIC = 10;

// 必须为绝对路径：写文件与 res.sendFile 都在此基础上定位。
const DOCUMENTS_DIR = path.resolve(path.dirname(config.databasePath), 'cluster-documents');

export function getTopicDocumentFilePath(filename: string): string {
  return path.join(DOCUMENTS_DIR, path.basename(filename));
}

/**
 * 清理该主题超出保留上限的旧版本：按版本号从新到旧保留前 N 份。
 * 同时删除磁盘 HTML 与元数据行，避免留下孤儿文件。
 */
async function pruneTopicDocuments(topicId: number): Promise<number> {
  const documents = await listTopicDocuments(topicId);
  const stale = documents.slice(MAX_DOCUMENTS_PER_TOPIC);
  for (const doc of stale) {
    fs.rmSync(getTopicDocumentFilePath(doc.filename), { force: true });
    await deleteTopicDocument(doc.id);
  }
  if (stale.length > 0) {
    log.info(
      { topicId, removed: stale.length, kept: MAX_DOCUMENTS_PER_TOPIC },
      '已清理超出保留上限的旧版本文件'
    );
  }
  return stale.length;
}

/** 清理失败不影响生成结果，仅记录日志。 */
async function pruneTopicDocumentsSafely(topicId: number): Promise<void> {
  try {
    await pruneTopicDocuments(topicId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn({ topicId, error: message }, '旧版本文件清理失败');
  }
}

export interface DocumentGenerationSummary {
  generated: number;
  skipped: number;
  failed: number;
  documents: ClusterTopicDocumentsSelection[];
}

/**
 * 为主题生成一份版本文件。
 *
 * @returns 新生成的文档；内容未变化、主题不存在或分析失败时返回 null。
 */
export type DocumentGenerationSource = 'auto' | 'manual';

export function formatDocumentVersion(version: number): string {
  if (version >= 1000) {
    const major = Math.floor(version / 1000);
    const minor = version % 1000;
    return `${major}.${minor}`;
  }
  return String(version);
}

export async function generateTopicDocument(
  topicId: number,
  options?: { source?: DocumentGenerationSource }
): Promise<ClusterTopicDocumentsSelection | null> {
  const source = options?.source ?? 'manual';
  const detail = await getTopicDetail(String(topicId));
  if (!detail) return null;
  if (detail.analysisStatus === 'missing' || detail.analysisStatus === 'failed') {
    return null;
  }

  const contentHash = computeContentHash(detail);
  const latest = await getLatestTopicDocument(topicId);
  if (latest && latest.content_hash === contentHash) {
    // 内容未变化也借这次调用收敛存量：下次生成时把超限旧版本清掉。
    await pruneTopicDocumentsSafely(topicId);
    return null;
  }

  // 版本号：主版本号随「主题自动更新」递增并把次版本归零；
  // 手动生成只递增次版本号（v1.0 → v1.1 → v1.2；下次自动 → v2.0）。
  const latestEncoded = latest?.version ?? 0;
  const isEncoded = latestEncoded >= 1000;
  const latestMajor = isEncoded ? Math.floor(latestEncoded / 1000) : 0;
  const latestMinor = isEncoded ? latestEncoded % 1000 : 0;
  let major: number;
  let minor: number;
  if (source === 'auto') {
    major = (latestMajor || 0) + 1;
    minor = 0;
  } else {
    major = latestMajor || 1;
    minor = latestMinor + 1;
  }
  const version = major * 1000 + minor;
  const versionLabel = `${major}.${minor}`;
  const createdAt = new Date();
  const generatedAtLabel = createdAt.toLocaleString('zh-CN', {
    timeZone: config.defaultTimezone || 'Asia/Shanghai',
    hour12: false,
  });
  const filename = buildFilename(detail.slug, versionLabel, createdAt);

  const html = renderClusterDocumentHtml(detail, { version: versionLabel, generatedAtLabel });
  fs.mkdirSync(DOCUMENTS_DIR, { recursive: true });
  fs.writeFileSync(getTopicDocumentFilePath(filename), html, 'utf-8');

  const id = await insertTopicDocument({
    userId: CLUSTER_CONFIG.userId,
    setVersion: detail.setVersion,
    topicId: detail.id,
    version,
    filename,
    sizeBytes: Buffer.byteLength(html, 'utf-8'),
    contentHash,
  });

  // 新版本已落库后再裁剪旧版本。
  await pruneTopicDocumentsSafely(topicId);

  return {
    id,
    user_id: CLUSTER_CONFIG.userId,
    set_version: detail.setVersion,
    topic_id: detail.id,
    version,
    filename,
    size_bytes: Buffer.byteLength(html, 'utf-8'),
    content_hash: contentHash,
    created_at: createdAt.toISOString(),
  };
}

/** 批量生成；单个主题失败不影响其他主题。 */
export async function generateTopicDocuments(
  topicIds: Iterable<number>,
  options?: { source?: DocumentGenerationSource }
): Promise<DocumentGenerationSummary> {
  const uniqueIds = [...new Set(topicIds)];
  const summary: DocumentGenerationSummary = {
    generated: 0,
    skipped: 0,
    failed: 0,
    documents: [],
  };

  for (const topicId of uniqueIds) {
    try {
      const document = await generateTopicDocument(topicId, { source: options?.source ?? 'auto' });
      if (document) {
        summary.generated += 1;
        summary.documents.push(document);
      } else {
        summary.skipped += 1;
      }
    } catch (error) {
      summary.failed += 1;
      const message = error instanceof Error ? error.message : String(error);
      log.warn({ topicId, error: message }, '主题洞察版本文件生成失败');
    }
  }

  if (summary.generated > 0 || summary.failed > 0) {
    log.info(
      { generated: summary.generated, skipped: summary.skipped, failed: summary.failed },
      '主题洞察版本文件生成完成'
    );
  }

  return summary;
}

/** 内容哈希只覆盖会进入文件的内容，避免 runLogs / 更新时间造成伪变化。 */
function computeContentHash(detail: TopicDetail): string {
  const content = {
    rendererVersion: DOCUMENT_RENDERER_VERSION,
    name: detail.name,
    keywords: detail.keywords,
    status: detail.status,
    linkedCount: detail.linkedCount,
    primaryCount: detail.primaryCount,
    firstEventDate: detail.firstEventDate,
    lastEventDate: detail.lastEventDate,
    analysisStatus: detail.analysisStatus,
    analysis: detail.analysis,
    matrix: detail.matrix,
    angles: detail.angles,
    looseArticles: detail.looseArticles,
    metrics: detail.metrics,
    adjacent: detail.adjacent,
    reviews: detail.reviews,
    insights: detail.insights,
    evidenceArticles: detail.evidenceArticles,
    wikiConceptsEnabled: detail.wikiConceptsEnabled,
    concepts: detail.concepts,
    conceptRelations: detail.conceptRelations,
    conceptCoverage: detail.conceptCoverage
      ? {
          coveredArticles: detail.conceptCoverage.coveredArticles,
          linkedArticles: detail.conceptCoverage.linkedArticles,
          syncStatus: detail.conceptCoverage.syncStatus,
          isStale: detail.conceptCoverage.isStale,
        }
      : null,
  };
  return createHash('sha256').update(JSON.stringify(content)).digest('hex');
}

function buildFilename(slug: string, version: string | number, createdAt: Date): string {
  // 文件名使用与页面一致的本地时区，避免用户看到的生成时间与文件名不一致。
  const local = new Intl.DateTimeFormat('sv-SE', {
    timeZone: config.defaultTimezone || 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(createdAt);
  const stamp = local.replace(/[-:]/g, '').replace(' ', '-');
  const safeSlug = slug.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'topic';
  return `${safeSlug}-v${version}-${stamp}.html`;
}
