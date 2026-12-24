// ============================================
// 主题洞察详情页 - Tab 1: 综述与洞察
// 包含：主题宏观导读、子群深度综述、主题内综合研判、共识与分歧双栏看板
// ============================================

import {
  escapeHtml,
  formatDateTime,
  formatMonth,
  formatDate,
  renderInlineNoticeChip,
  countInsufficientReviewSections,
  getTopicEntryTier,
  sendUiEvent,
  ENTRY_FULL_MIN_ARTICLES,
  ENTRY_ANALYSIS_MIN_ARTICLES,
  GAP_STATE_LABELS,
  GAP_SCOPE_LABELS,
  BASIS_LABELS
} from './utils.js';

function truncatePlainText(value, maxLength) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (text.length <= maxLength) return text;
  return text.slice(0, maxLength) + '…';
}

function safeHttpUrl(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : '';
}

function renderEntryCitation(id, articleIndex, eventAttrs) {
  const num = Number(id);
  if (!Number.isInteger(num) || num <= 0) return '';
  const article = articleIndex && articleIndex[num];
  const title = article && article.title ? article.title : '#' + num;
  return (
    '<a class="cluster-cite-pill cluster-entry-cite" href="/articles/' + num +
    '" target="_blank" rel="noopener" title="' + escapeHtml(title) + '" ' +
    (eventAttrs || '') + ' data-article-id="' + num + '">' +
      '<span class="cite-hash">#</span>' + num +
    '</a>'
  );
}

function collectConsensusEvidence(detail, kind) {
  const analysis = (detail && detail.analysis) || {};
  const synthesis = analysis.synthesis || {};
  const evidenceList = kind === 'consensus' ? synthesis.consensus : synthesis.controversies;
  if (Array.isArray(evidenceList) && evidenceList.length > 0) {
    return evidenceList
      .map((item) => {
        const ids = item && Array.isArray(item.basisArticleIds)
          ? item.basisArticleIds
          : item && Array.isArray(item.basis_article_ids)
            ? item.basis_article_ids
            : [];
        return {
          text: item && item.text ? String(item.text) : '',
          basisArticleIds: ids,
          quotes: item && Array.isArray(item.quotes)
            ? item.quotes.filter((quote) => typeof quote === 'string' && quote.trim())
            : [],
          insufficient: Boolean(item && item.insufficient),
          source: kind
        };
      })
      .filter((item) => item.text);
  }
  const fallback = kind === 'consensus' ? analysis.consensus : analysis.controversies;
  if (!Array.isArray(fallback)) return [];
  return fallback
    .filter((text) => typeof text === 'string' && text.trim())
    .map((text) => ({
      text,
      basisArticleIds: [],
      quotes: [],
      insufficient: false,
      source: kind
    }));
}

function renderConsensusList(items, emptyText, articleIndex) {
  if (!items || items.length === 0) {
    return '<div class="cluster-empty-inline">' + escapeHtml(emptyText) + '</div>';
  }
  return (
    '<ul class="cluster-ledger-list cluster-entry-consensus-list">' +
      items
        .map((item) => {
          const cites = (item.basisArticleIds || [])
            .map((id) =>
              renderEntryCitation(
                id,
                articleIndex,
                'data-entry-event="entry_citation_click" data-source="' + escapeHtml(item.source) + '"'
              )
            )
            .filter(Boolean)
            .join(' ');
          const quotesHtml = (item.quotes || []).length
            ? '<div class="cluster-entry-quotes">' +
              item.quotes
                .map((quote) => '<blockquote class="cluster-entry-quote">“' + escapeHtml(quote) + '”</blockquote>')
                .join('') +
              '</div>'
            : '';
          const insufficientHtml = item.insufficient
            ? '<span class="cluster-tag cluster-tag-subtle cluster-entry-insufficient-tag">证据不足</span>'
            : '';
          const metaHtml =
            cites || insufficientHtml || quotesHtml
              ? '<div class="cluster-entry-consensus-meta">' +
                insufficientHtml +
                (cites ? '<span class="cluster-entry-cite-group">' + cites + '</span>' : '') +
                quotesHtml +
                '</div>'
              : '';
          return (
            '<li class="cluster-entry-consensus-item">' +
              '<div class="cluster-consensus-text">' + escapeHtml(item.text) + '</div>' +
              metaHtml +
            '</li>'
          );
        })
        .join('') +
    '</ul>'
  );
}

/**
 * 证据化共识与争议（页面唯一展示处）。
 * 优先读取 analysis.synthesis.consensus / controversies（带 basisArticleIds / quotes / insufficient）；
 * 旧数据回退 analysis.consensus / controversies 字符串数组。
 */
export function renderConsensusDualView(detail, articleIndex = {}) {
  const analysis = detail && detail.analysis;
  if (!analysis) return '';
  const consensusItems = collectConsensusEvidence(detail, 'consensus');
  const controversyItems = collectConsensusEvidence(detail, 'controversy');
  if (consensusItems.length === 0 && controversyItems.length === 0) return '';

  return (
    '<div class="cluster-entry-block cluster-entry-consensus" id="cluster-consensus-section" data-toc-target="true" data-toc-panel="synthesis">' +
      '<div class="cluster-entry-block-head">' +
        '<h3 class="cluster-entry-block-title">学术共识与边界分歧</h3>' +
      '</div>' +
      '<div class="cluster-consensus-grid">' +
        '<div class="consensus-panel is-agreed">' +
          '<div class="consensus-panel-header">' +
            '<svg class="consensus-icon icon-agreed" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="10"/><polyline points="9 12 12 15 16 10"/></svg>' +
            '<h4 class="consensus-panel-title">现有学术共识</h4>' +
            '<span class="consensus-count-pill tabular-num">' + consensusItems.length + '</span>' +
          '</div>' +
          renderConsensusList(consensusItems, '暂无明确收敛的学术共识', articleIndex) +
        '</div>' +
        '<div class="consensus-panel is-controversial">' +
          '<div class="consensus-panel-header">' +
            '<svg class="consensus-icon icon-controversial" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>' +
            '<h4 class="consensus-panel-title">主要分歧与条件张力</h4>' +
            '<span class="consensus-count-pill tabular-num">' + controversyItems.length + '</span>' +
          '</div>' +
          renderConsensusList(controversyItems, '暂未探测到显著的条件性争论', articleIndex) +
        '</div>' +
      '</div>' +
    '</div>'
  );
}

function renderEntryFacts(detail) {
  const linked = Number(detail.linkedCount || 0);
  const reviews = detail.reviews || [];
  const gapsCount = (detail.gaps || []).length;
  const hasRange = Boolean(detail.firstEventDate || detail.lastEventDate);
  const range = hasRange
    ? escapeHtml(formatMonth(detail.firstEventDate)) + ' ~ ' + escapeHtml(formatMonth(detail.lastEventDate))
    : '时间跨度未知';
  return (
    '<div class="cluster-entry-facts" aria-label="速览事实">' +
      '<span class="cluster-entry-fact">已关联 <strong class="tabular-num">' + linked + '</strong> 篇</span>' +
      '<span class="cluster-entry-fact">时间跨度 ' + range + '</span>' +
      '<span class="cluster-entry-fact"><strong class="tabular-num">' + reviews.length + '</strong> 个子课题综述</span>' +
      '<span class="cluster-entry-fact"><strong class="tabular-num">' + gapsCount + '</strong> 条研究空白</span>' +
    '</div>'
  );
}

function pickReadFirstArticleIds(detail) {
  const ids = [];
  const push = (value) => {
    const num = Number(value);
    if (Number.isInteger(num) && num > 0 && !ids.includes(num)) ids.push(num);
  };
  const reviews = detail.reviews || [];
  for (const review of reviews) {
    for (const id of review.citations || []) {
      push(id);
      if (ids.length >= 3) break;
    }
    if (ids.length >= 3) break;
  }
  if (ids.length < 3) {
    for (const review of reviews) {
      for (const id of review.representativeIds || []) {
        push(id);
        if (ids.length >= 3) break;
      }
      if (ids.length >= 3) break;
    }
  }
  return ids.slice(0, 3);
}

function renderEntryHistory(analysis, articleIndex) {
  const synthesis = analysis.synthesis || {};
  const stage = synthesis.historicalStages;
  let text = '';
  let basisIds = [];
  let quotes = [];
  let insufficient = false;
  if (stage && typeof stage === 'object' && stage.text) {
    text = String(stage.text);
    basisIds = Array.isArray(stage.basisArticleIds) ? stage.basisArticleIds : [];
    quotes = Array.isArray(stage.quotes)
      ? stage.quotes.filter((quote) => typeof quote === 'string' && quote.trim())
      : [];
    insufficient = Boolean(stage.insufficient) || basisIds.length === 0;
  } else if (typeof analysis.historySummary === 'string' && analysis.historySummary.trim()) {
    text = analysis.historySummary;
  }
  if (!text) return '';
  const cites = basisIds
    .map((id) => renderEntryCitation(id, articleIndex, ''))
    .filter(Boolean)
    .join(' ');
  const quotesHtml = quotes.length
    ? '<div class="cluster-entry-quotes">' +
      quotes
        .map((quote) => '<blockquote class="cluster-entry-quote">“' + escapeHtml(quote) + '”</blockquote>')
        .join('') +
      '</div>'
    : '';
  const insufficientHtml = insufficient
    ? '<span class="cluster-tag cluster-tag-subtle cluster-entry-insufficient-tag">证据不足</span>'
    : '';
  return (
    '<div class="cluster-entry-history">' +
      '<span class="cluster-entry-history-label">研究历史分期：</span>' +
      insufficientHtml +
      '<span class="cluster-entry-history-text">' + escapeHtml(text) + '</span>' +
      (cites ? '<span class="cluster-entry-cite-group">' + cites + '</span>' : '') +
      quotesHtml +
    '</div>'
  );
}

function renderEntryLead(detail, articleIndex) {
  const analysis = detail.analysis || {};
  const leadText =
    typeof analysis.entryLead === 'string' && analysis.entryLead.trim()
      ? analysis.entryLead
      : analysis.overview || '';
  const readIds = pickReadFirstArticleIds(detail);
  const readFirst = readIds.length
    ? '<div class="cluster-entry-readfirst">' +
      '<span class="cluster-entry-readfirst-label">先读 3 篇：</span>' +
      readIds
        .map((id) => renderEntryCitation(id, articleIndex, 'data-entry-event="entry_reading_click"'))
        .join(' ') +
      '</div>'
    : '';
  const reviews = detail.reviews || [];
  const anchors = [];
  if (reviews.length > 0) {
    anchors.push(
      '<a class="cluster-entry-anchor" href="#clusterReviewsSection" data-entry-event="entry_anchor_click" data-target="reviews">查看子群深度综述 ↓</a>'
    );
  }
  anchors.push(
    '<a class="cluster-entry-anchor" href="#matrix" data-entry-event="entry_anchor_click" data-target="gaps">查看全部研究空白 → Tab 3</a>'
  );
  anchors.push(
    '<a class="cluster-entry-anchor" href="#matrix" data-entry-event="entry_anchor_click" data-target="adjacent">查看全部关联主题 → Tab 3</a>'
  );
  return (
    '<div class="cluster-entry-lead-block">' +
      (leadText ? '<div class="cluster-overview-prose">' + escapeHtml(leadText) + '</div>' : '') +
      renderEntryHistory(analysis, articleIndex) +
      renderEntryFacts(detail) +
      readFirst +
      '<div class="cluster-entry-anchors">' + anchors.join('') + '</div>' +
    '</div>'
  );
}

function renderConciseFactCard(detail, articleIndex) {
  const keywords = (detail.keywords || [])
    .slice(0, 8)
    .map((word) => '<span class="cluster-tag">' + escapeHtml(word) + '</span>')
    .join('');
  const reviews = detail.reviews || [];
  const latestReview = reviews.length
    ? '<a class="cluster-entry-latest-review" href="#cluster-review-1">查看最新子群综述：' +
      escapeHtml(reviews[0].title || '子群综述 #1') + ' →</a>'
    : '';
  const historyHtml = renderEntryHistory(detail.analysis || {}, articleIndex);
  return (
    '<div class="cluster-entry-concise" data-entry-tier="concise">' +
      '<div class="cluster-entry-concise-head">' +
        '<span class="cluster-tag cluster-tag-subtle">简版事实卡</span>' +
        '<h3 class="cluster-entry-concise-name">' + escapeHtml(detail.name || '') + '</h3>' +
      '</div>' +
      (keywords ? '<div class="cluster-entry-keywords">' + keywords + '</div>' : '') +
      renderEntryFacts(detail) +
      historyHtml +
      latestReview +
      '<p class="cluster-entry-hint">该主题当前关联 ' + Number(detail.linkedCount || 0) + ' 篇文献（完整入口门槛为 ' + ENTRY_FULL_MIN_ARTICLES + ' 篇），仅展示事实信息与已有证据条目，不生成新的主题导语结论。</p>' +
    '</div>'
  );
}

function renderInsufficientCard(detail) {
  const linked = Number(detail.linkedCount || 0);
  return (
    '<div class="cluster-entry-insufficient" data-entry-tier="insufficient">' +
      '<div class="cluster-entry-insufficient-title">样本不足，暂不生成主题综述</div>' +
      '<p class="cluster-entry-insufficient-text">当前 ' + linked + ' 篇，低于分析阈值 ' + ENTRY_ANALYSIS_MIN_ARTICLES + ' 篇。系统保留下方子群综述、研究空白等已有模块，待文献积累达到阈值后再生成主题导读。</p>' +
      renderEntryFacts(detail) +
    '</div>'
  );
}

function renderConceptLink(concept, tier) {
  const name = (concept && concept.canonicalName) || '';
  const url = safeHttpUrl(concept && concept.wikiUrl);
  if (url) {
    return (
      '<a class="cluster-concept-link" href="' + escapeHtml(url) + '" target="_blank" rel="noopener" data-entry-event="entry_concept_click" data-concept-id="' +
      escapeHtml((concept && concept.conceptId) || '') + '" data-tier="' + escapeHtml(tier) + '">' +
      escapeHtml(name) +
      '</a>'
    );
  }
  return '<span class="cluster-concept-name">' + escapeHtml(name) + '</span>';
}

function renderConceptItem(item, tier) {
  const local = Number(item.localMentionCount || 0);
  const global = Number(item.globalMentionCount || 0);
  const definition = truncatePlainText(item.shortDefinition, 60);
  return (
    '<li class="cluster-concept-item">' +
      '<div class="cluster-concept-head">' +
        renderConceptLink(item, tier) +
        '<span class="cluster-tag cluster-tag-subtle cluster-concept-tier">' + (tier === 'core' ? '核心' : '连接') + '</span>' +
        '<span class="cluster-concept-count tabular-num">本主题 ' + local + ' 篇 / 全库 ' + global + ' 篇</span>' +
      '</div>' +
      (definition ? '<div class="cluster-concept-def">' + escapeHtml(definition) + '</div>' : '') +
    '</li>'
  );
}

function renderRelationCard(relation) {
  const source = relation.source || {};
  const target = relation.target || {};
  const sourceDef = truncatePlainText(source.shortDefinition, 50);
  const targetDef = truncatePlainText(target.shortDefinition, 50);
  const evidenceCount = Number(relation.verifiedEvidenceCount || 0);
  const evidences = (relation.evidences || [])
    .slice(0, 2)
    .map((evidence) => {
      const aid = Number(evidence.articleId);
      const quoteHtml = evidence.quote
        ? '<span class="cluster-relation-quote">“' + escapeHtml(evidence.quote) + '”</span>'
        : '';
      const linkHtml =
        Number.isInteger(aid) && aid > 0
          ? '<a class="cluster-cite-pill cluster-entry-cite" href="/articles/' + aid +
            '" target="_blank" rel="noopener" title="查看证据文献 #' + aid +
            '" data-entry-event="entry_relation_quote_click" data-edge-id="' +
            escapeHtml(relation.edgeId || '') + '" data-article-id="' + aid + '">' +
            '<span class="cite-hash">#</span>' + aid + '</a>'
          : '';
      return '<li class="cluster-relation-evidence-item">' + quoteHtml + linkHtml + '</li>';
    })
    .join('');
  return (
    '<div class="cluster-relation-card">' +
      '<div class="cluster-relation-head">' +
        '<span class="cluster-relation-type">' + escapeHtml(relation.relationLabel || relation.relationType || '关系线索') + '</span>' +
        '<span class="cluster-relation-endpoints">' +
          renderConceptLink(source, 'relation') +
          '<span class="cluster-relation-arrow" aria-hidden="true">→</span>' +
          renderConceptLink(target, 'relation') +
        '</span>' +
        '<span class="cluster-relation-count tabular-num">' + evidenceCount + ' 条已验证证据</span>' +
      '</div>' +
      (sourceDef || targetDef
        ? '<div class="cluster-relation-defs">' +
          (sourceDef
            ? '<div class="cluster-relation-def"><span class="cluster-relation-def-name">' + escapeHtml(source.canonicalName || '') + '：</span>' + escapeHtml(sourceDef) + '</div>'
            : '') +
          (targetDef
            ? '<div class="cluster-relation-def"><span class="cluster-relation-def-name">' + escapeHtml(target.canonicalName || '') + '：</span>' + escapeHtml(targetDef) + '</div>'
            : '') +
          '</div>'
        : '') +
      (evidences ? '<ul class="cluster-relation-evidences">' + evidences + '</ul>' : '') +
    '</div>'
  );
}

function renderConceptIndex(detail) {
  if (detail.wikiConceptsEnabled === false) return '';
  const concepts = Array.isArray(detail.concepts) ? detail.concepts : [];
  const coverage = detail.conceptCoverage;
  if (concepts.length === 0 || !coverage) return '';
  const core = concepts.filter((item) => item && item.tier === 'core');
  const connectors = concepts.filter((item) => item && item.tier === 'connector');
  if (core.length === 0 && connectors.length === 0) return '';

  const linked = Number(coverage.linkedArticles || 0);
  const covered = Number(coverage.coveredArticles || 0);
  const pct = linked > 0 ? ((covered * 100) / linked).toFixed(1) : '0.0';
  const coverageLow = linked > 0 && covered / linked < 0.5;
  const syncFailed = coverage.syncStatus === 'failed';
  const isStale = Boolean(coverage.isStale);
  const hideRelations = coverageLow || syncFailed || isStale;
  const relations = Array.isArray(detail.conceptRelations) ? detail.conceptRelations : [];
  const syncedLabel = coverage.syncedAt ? formatDate(coverage.syncedAt) : '尚未同步';

  const notices = [];
  if (syncFailed) {
    notices.push('同步失败，沿用上次快照（同步于 ' + escapeHtml(syncedLabel) + '）；关系线索已隐藏。');
  } else if (isStale) {
    notices.push('概念数据已过期（同步于 ' + escapeHtml(syncedLabel) + '）；关系线索已隐藏。');
  }
  if (coverageLow) {
    notices.push('概念覆盖不足（' + covered + '/' + linked + '，' + pct + '%），仅展示已覆盖概念，关系线索已隐藏。');
  }
  const noticesHtml = notices.length
    ? notices.map((text) => '<div class="cluster-entry-notice cluster-entry-notice-warn">' + text + '</div>').join('')
    : '';

  const coreHtml = core.length
    ? '<div class="cluster-concept-section">' +
      '<div class="cluster-concept-section-title">核心复现概念<span class="cluster-concept-section-hint">本主题多篇文献共同提及</span></div>' +
      '<ul class="cluster-concept-list">' + core.map((item) => renderConceptItem(item, 'core')).join('') + '</ul>' +
      '</div>'
    : '';
  const connectorHtml = connectors.length
    ? '<div class="cluster-concept-section">' +
      '<div class="cluster-concept-section-title">跨主题连接概念<span class="cluster-concept-section-hint">全库多篇提及、本主题仅 1 篇</span></div>' +
      (core.length === 0
        ? '<div class="cluster-entry-notice">本主题暂无核心复现概念，以下为跨主题连接概念</div>'
        : '') +
      '<ul class="cluster-concept-list">' + connectors.map((item) => renderConceptItem(item, 'connector')).join('') + '</ul>' +
      '</div>'
    : '';
  const relationsVisible = relations.length > 0 && !hideRelations;
  const relationsHtml = relationsVisible
    ? '<div class="cluster-concept-section cluster-relation-section">' +
      '<div class="cluster-concept-section-title">研究张力与空白线索<span class="cluster-concept-section-hint">仅展示已校验引文的异常关系，最多 ' + 2 + ' 条</span></div>' +
      '<div class="cluster-relation-list">' + relations.slice(0, 2).map((relation) => renderRelationCard(relation)).join('') + '</div>' +
      '</div>'
    : '';

  const badges =
    (core.length ? '<span class="cluster-tag cluster-tag-subtle">核心 ' + core.length + '</span>' : '') +
    (connectors.length ? '<span class="cluster-tag cluster-tag-subtle">连接 ' + connectors.length + '</span>' : '') +
    (relationsVisible ? '<span class="cluster-tag cluster-tag-subtle">张力线索 ' + Math.min(relations.length, 2) + '</span>' : '');

  return (
    '<details class="cluster-concept-index" id="cluster-concept-index" data-toc-target="true" data-toc-panel="synthesis">' +
      '<summary class="cluster-concept-summary">' +
        '<span class="cluster-concept-summary-main">' +
          '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.93 4.93l2.12 2.12M16.95 16.95l2.12 2.12M2 12h3M19 12h3M4.93 19.07l2.12-2.12M16.95 7.05l2.12-2.12"/></svg>' +
          '<span class="cluster-concept-title">概念索引</span>' +
          badges +
        '</span>' +
        '<span class="cluster-accordion-hint"><span class="hint-collapsed">展开概念索引 ↓</span><span class="hint-expanded">收起概念索引 ↑</span></span>' +
      '</summary>' +
      '<div class="cluster-concept-body">' +
        noticesHtml +
        coreHtml +
        connectorHtml +
        relationsHtml +
        '<div class="cluster-concept-footer tabular-num">概念覆盖 ' + covered + '/' + linked + ' (' + pct + '%) · 同步于 ' + escapeHtml(syncedLabel) + '</div>' +
      '</div>' +
    '</details>'
  );
}

export function renderSummary(detail, articleIndex = {}) {
  if (!detail) return '';
  const tier = getTopicEntryTier(detail);
  const blocks = [];

  if (tier === 'full') {
    blocks.push(renderEntryLead(detail, articleIndex));
    blocks.push(renderConsensusDualView(detail, articleIndex));
    blocks.push(renderConceptIndex(detail));
  } else if (tier === 'concise') {
    blocks.push(renderConciseFactCard(detail, articleIndex));
    blocks.push(renderConsensusDualView(detail, articleIndex));
  } else {
    blocks.push(renderInsufficientCard(detail));
  }

  return (
    '<section class="cluster-section cluster-summary-dossier" id="cluster-summary-dossier" data-toc-target="true" data-toc-panel="synthesis" data-entry-tier="' + tier + '">' +
      '<div class="cluster-section-header">' +
        '<h2 class="cluster-section-title">' +
          '<svg class="section-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><polyline points="10 9 9 9 8 9"/></svg>' +
          '<span>主题综述导读</span>' +
        '</h2>' +
      '</div>' +
      '<div class="cluster-summary-body cluster-entry-body">' + blocks.filter(Boolean).join('') + '</div>' +
    '</section>'
  );
}


export function renderReviews(detail, articleIndex) {
  const reviews = detail.reviews || [];
  if (reviews.length === 0) return '';

  const items = reviews
    .map((review, idx) => {
      const sectionsList = review.sections || [];
      const sections = sectionsList
        .map((section) => {
          const evidence = (section.basisArticleIds || [])
            .slice(0, 8)
            .map((id) => {
              const article = articleIndex[id];
              const title = article ? article.title : '#' + id;
              return (
                '<a class="cluster-cite-pill" href="/articles/' + id +
                '" target="_blank" rel="noopener" title="' + escapeHtml(title) + '">' +
                  '<span class="cite-hash">#</span>' + id +
                '</a>'
              );
            })
            .join(' ');

          const insufficientChip = section.insufficient
            ? renderInlineNoticeChip({
                tone: 'warn',
                shortText: '证据不足',
                fullText: '该论证章节暂无直接支撑文献，系统仅保留原文声明而未补写结论。',
                extraClass: 'cluster-sub-notice'
              })
            : '';

          return (
            '<div class="cluster-review-section"' +
              (section.insufficient ? ' data-insufficient="true"' : '') + '>' +
              '<div class="cluster-review-section-head">' +
                '<div class="cluster-review-section-label">' + escapeHtml(section.label) + '</div>' +
                insufficientChip +
              '</div>' +
              '<div class="cluster-review-section-text">' + escapeHtml(section.text) + '</div>' +
              (evidence ? '<div class="cluster-evidence"><span class="evidence-label">证据文献：</span>' + evidence + '</div>' : '') +
            '</div>'
          );
        })
        .join('');

      const uniqueArticleIds = new Set();
      sectionsList.forEach((s) => {
        (s.basisArticleIds || []).forEach((id) => uniqueArticleIds.add(id));
      });
      const evidenceCount = uniqueArticleIds.size;
      const isOpen = idx === 0;

      const detailsHtml = sectionsList.length > 0
        ? '<details class="cluster-accordion cluster-review-details"' + (isOpen ? ' open' : '') + '>' +
            '<summary class="cluster-accordion-summary">' +
              '<span class="cluster-accordion-summary-main">' +
                '<svg class="accordion-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>' +
                '<span class="accordion-title">论证章节与引用依据</span>' +
                '<span class="cluster-tag cluster-tag-subtle">' + sectionsList.length + ' 节</span>' +
                (evidenceCount > 0 ? '<span class="cluster-tag cluster-tag-subtle">' + evidenceCount + ' 篇引用</span>' : '') +
              '</span>' +
              '<span class="cluster-accordion-hint">' +
                '<span class="hint-collapsed">展开论据 ↓</span>' +
                '<span class="hint-expanded">收起论据 ↑</span>' +
              '</span>' +
            '</summary>' +
            '<div class="cluster-accordion-body">' +
              sections +
            '</div>' +
          '</details>'
        : '';

      const reviewGaps = Array.isArray(review.gaps) ? review.gaps : [];

      const gapsHtml = reviewGaps.length > 0
        ? '<div class="cluster-review-gaps">' +
            '<div class="cluster-review-gaps-head">' +
              '<svg class="cluster-review-gaps-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
                '<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>' +
              '</svg>' +
              '<span class="cluster-review-gaps-title">本分面局限与研究空白 (' + reviewGaps.length + ')</span>' +
            '</div>' +
            '<div class="cluster-review-gaps-list">' +
              reviewGaps.map((gap, gIdx) => renderSubtopicGap(gap, idx, gIdx, articleIndex)).join('') +
            '</div>' +
          '</div>'
        : '';

      return (
        '<article class="cluster-review-entry" id="cluster-review-' + (idx + 1) + '" data-toc-target="true" data-toc-panel="synthesis">' +
          '<div class="cluster-review-head">' +
            '<div class="cluster-review-meta">' +
              '<span class="cluster-tag cluster-tag-accent">' + review.memberCount + ' 篇文献支撑</span>' +
              '<span class="cluster-tag cluster-tag-subtle">子群综述 v' + review.version + '</span>' +
              '<span class="cluster-meta-time">更新于 ' + escapeHtml(formatDateTime(review.updatedAt)) + '</span>' +
            '</div>' +
            '<h3 class="cluster-review-title">' + escapeHtml(review.title) + '</h3>' +
          '</div>' +
          (review.abstract
            ? '<div class="cluster-review-abstract">' + escapeHtml(review.abstract) + '</div>'
            : '') +
          detailsHtml +
          gapsHtml +
        '</article>'
      );
    })
    .join('');

  const insufficientTotal = countInsufficientReviewSections(detail);
  const insufficientHeaderChip = insufficientTotal > 0
    ? renderInlineNoticeChip({
        tone: 'warn',
        shortText: '含 ' + insufficientTotal + ' 处证据不足',
        fullText: '子群综述中共有 ' + insufficientTotal + ' 处论证章节暂无直接文献支撑，已按原文声明保留空白。',
        extraClass: 'cluster-section-notice'
      })
    : '';
  const toggleAllBtn = reviews.length > 1
    ? '<button type="button" class="cluster-btn-subtle" id="clusterReviewsToggleAll" aria-expanded="false">' +
        '全部展开' +
      '</button>'
    : '';
  const headerActions = (insufficientHeaderChip || toggleAllBtn)
    ? '<div class="cluster-section-actions">' + insufficientHeaderChip + toggleAllBtn + '</div>'
    : '';

  return (
    '<section class="cluster-section" id="clusterReviewsSection">' +
      '<div class="cluster-section-header">' +
        '<h2 class="cluster-section-title">' +
          '<svg class="section-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>' +
          '<span>子群深度综述 (' + reviews.length + ')</span>' +
        '</h2>' +
        headerActions +
      '</div>' +
      '<div class="cluster-reviews-container">' + items + '</div>' +
    '</section>'
  );
}

function renderSubtopicGap(gap, rIdx, gIdx, articleIndex) {
  const evidenceIds = gap.evidenceArticleIds || [];
  const evidenceArticles = evidenceIds.map((id, aIdx) => {
    const article = articleIndex[id];
    return {
      id,
      index: aIdx + 1,
      title: article && article.title ? article.title : '#' + id,
    };
  });

  const drawerId = 'review-' + (rIdx + 1) + '-gap-evidence-' + (gIdx + 1);
  let evidence = '';

  if (evidenceArticles.length === 1) {
    const single = evidenceArticles[0];
    const tip = '依据文献：\n' + single.title + '\n(点击在新标签页打开详情)';
    evidence =
      '<a class="cluster-cite-pill" href="/articles/' + single.id +
      '" target="_blank" rel="noopener" title="' + escapeHtml(tip) + '">' +
        '<span>依据 1 篇文献</span>' +
        '<svg class="cite-pill-icon" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
          '<line x1="7" y1="17" x2="17" y2="7"></line>' +
          '<polyline points="7 7 17 7 17 17"></polyline>' +
        '</svg>' +
      '</a>';
  } else if (evidenceArticles.length > 1) {
    const tipLines = evidenceArticles.map((a) => a.index + '. ' + a.title).join('\n');
    const tip = '依据 ' + evidenceArticles.length + ' 篇文献：\n' + tipLines + '\n(点击展开/收起文献清单)';
    evidence =
      '<button type="button" class="cluster-cite-pill cluster-cite-toggle" aria-expanded="false" ' +
        'aria-controls="' + drawerId + '" title="' + escapeHtml(tip) + '">' +
        '<span>依据 ' + evidenceArticles.length + ' 篇文献</span>' +
        '<svg class="cite-chevron" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
          '<polyline points="6 9 12 15 18 9"></polyline>' +
        '</svg>' +
      '</button>';
  }

  const drawerHtml = evidenceArticles.length > 1
    ? '<div class="cluster-gap-evidence-drawer" id="' + drawerId + '" hidden>' +
        '<div class="cluster-gap-evidence-head">' +
          '<div class="cluster-gap-evidence-lead">' +
            '<svg class="cluster-gap-evidence-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
              '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/>' +
              '<path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>' +
            '</svg>' +
            '<span class="cluster-gap-evidence-label">依据文献清单 (' + evidenceArticles.length + ' 篇)</span>' +
          '</div>' +
          '<span class="cluster-gap-evidence-hint">点击可直达单篇文献详情</span>' +
        '</div>' +
        '<div class="cluster-gap-evidence-list">' +
          evidenceArticles
            .map((a) => (
              '<a class="cluster-gap-evidence-item" href="/articles/' + a.id + '" target="_blank" rel="noopener" title="' + escapeHtml(a.title) + '">' +
                '<span class="cluster-gap-evidence-num">' + a.index + '.</span>' +
                '<span class="cluster-gap-evidence-badge"><span class="cite-hash">#</span>' + a.id + '</span>' +
                '<span class="cluster-gap-evidence-title">' + escapeHtml(a.title) + '</span>' +
                '<svg class="cluster-gap-evidence-arrow" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
                  '<line x1="7" y1="17" x2="17" y2="7"></line>' +
                  '<polyline points="7 7 17 7 17 17"></polyline>' +
                '</svg>' +
              '</a>'
            ))
            .join('') +
        '</div>' +
      '</div>'
    : '';

  const basisKey = gap.basis || 'limitation';
  const scopeLabel = GAP_SCOPE_LABELS[gap.scope] || (gap.scope === 'subtopic' ? '子课题级' : '主题级');
  const methodObject = gap.method && gap.object
    ? '<span class="cluster-tag cluster-tag-subtle cluster-gap-method-object">' +
        escapeHtml(gap.method) + ' <span class="hole-cross">×</span> ' + escapeHtml(gap.object) +
      '</span>'
    : '';
  const maturityBadge = gap.maturityState
    ? '<span class="gap-state-tag gap-state-' + escapeHtml(gap.maturityState) + '" title="' +
        escapeHtml(gap.maturityReason || '') + '">' +
        escapeHtml(GAP_STATE_LABELS[gap.maturityState] || gap.maturityState) +
      '</span>'
    : '';
  const basisBadge = '<span class="cluster-gap-basis-badge basis-' + basisKey + '">' +
    escapeHtml(BASIS_LABELS[gap.basis] || gap.basis) +
  '</span>' +
  '<span class="cluster-tag cluster-tag-subtle cluster-gap-scope">' + escapeHtml(scopeLabel) + '</span>' +
  methodObject + maturityBadge;

  return (
    '<div class="cluster-gap-entry">' +
      '<div class="cluster-gap-header">' +
        basisBadge +
        (evidence ? '<div class="cluster-evidence">' + evidence + '</div>' : '') +
      '</div>' +
      '<div class="cluster-gap-text">' + escapeHtml(gap.gap) + '</div>' +
      drawerHtml +
    '</div>'
  );
}

export function bindSynthesisEvents(root, detail) {
  // 0. 入口卡匿名阅读埋点（事件名与 POST /api/cluster-topics/:slugOrId/ui-events 白名单一致）
  const slug = detail && detail.slug ? detail.slug : decodeURIComponent(window.location.pathname.replace(/^\/clusters\//, '').split('/')[0] || '');
  if (slug && root && !root._entryTelemetryBound) {
    root._entryTelemetryBound = true;
    root.addEventListener('click', (e) => {
      const trigger = e.target.closest('[data-entry-event]');
      if (!trigger) return;
      const event = trigger.getAttribute('data-entry-event');
      const payload = { event };
      if (event === 'entry_citation_click') {
        payload.articleId = Number(trigger.getAttribute('data-article-id'));
        payload.source = trigger.getAttribute('data-source') || '';
      } else if (event === 'entry_reading_click' || event === 'entry_relation_quote_click') {
        payload.articleId = Number(trigger.getAttribute('data-article-id'));
        if (event === 'entry_relation_quote_click') payload.edgeId = trigger.getAttribute('data-edge-id') || '';
      } else if (event === 'entry_concept_click') {
        payload.conceptId = trigger.getAttribute('data-concept-id') || '';
        payload.tier = trigger.getAttribute('data-tier') || '';
      } else if (event === 'entry_anchor_click') {
        payload.target = trigger.getAttribute('data-target') || '';
      }
      sendUiEvent(slug, payload);
    });
    root.addEventListener(
      'toggle',
      (e) => {
        const target = e.target;
        if (target && target.classList && target.classList.contains('cluster-concept-index')) {
          sendUiEvent(slug, { event: 'concept_index_toggle', expanded: Boolean(target.open) });
        }
      },
      true
    );
  }

  // 1. 深度综述批量展开/收起
  const reviewToggleBtn = root.querySelector('#clusterReviewsToggleAll');
  if (reviewToggleBtn) {
    const getReviewList = () => Array.from(root.querySelectorAll('.cluster-review-details'));

    const updateReviewBtnText = () => {
      const list = getReviewList();
      if (list.length === 0) return;
      const allOpen = list.every((d) => d.open);
      reviewToggleBtn.textContent = allOpen ? '全部收起' : '全部展开';
      reviewToggleBtn.setAttribute('aria-expanded', allOpen ? 'true' : 'false');
    };

    reviewToggleBtn.addEventListener('click', () => {
      const list = getReviewList();
      if (list.length === 0) return;
      const allOpen = list.every((d) => d.open);
      list.forEach((d) => {
        d.open = !allOpen;
      });
      updateReviewBtnText();
    });

    root.addEventListener(
      'toggle',
      (e) => {
        if (e.target && e.target.classList && e.target.classList.contains('cluster-review-details')) {
          updateReviewBtnText();
        }
      },
      true
    );

    root.addEventListener('cluster:toc-expanded', updateReviewBtnText);
  }

  // 2. 主题洞察批量展开/收起
  const insightToggleBtn = root.querySelector('#clusterInsightsToggleAll');
  if (insightToggleBtn) {
    const getInsightList = () => Array.from(root.querySelectorAll('.cluster-insight-details'));

    const updateInsightBtnText = () => {
      const list = getInsightList();
      if (list.length === 0) return;
      const allOpen = list.every((d) => d.open);
      insightToggleBtn.textContent = allOpen ? '全部收起' : '全部展开';
      insightToggleBtn.setAttribute('aria-expanded', allOpen ? 'true' : 'false');
    };

    insightToggleBtn.addEventListener('click', () => {
      const list = getInsightList();
      if (list.length === 0) return;
      const allOpen = list.every((d) => d.open);
      list.forEach((d) => {
        d.open = !allOpen;
      });
      updateInsightBtnText();
    });

    root.addEventListener(
      'toggle',
      (e) => {
        if (e.target && e.target.classList && e.target.classList.contains('cluster-insight-details')) {
          updateInsightBtnText();
        }
      },
      true
    );

    root.addEventListener('cluster:toc-expanded', updateInsightBtnText);
  }
}

export function renderInsights(detail) {
  const insights = detail.insights || [];
  if (insights.length === 0) return '';

  const items = insights
    .map((report, idx) => {
      const topics = (report.topics || [])
        .map(
          (topic) =>
            '<a class="cluster-tag" href="/clusters/' + encodeURIComponent(topic.slug) + '">' +
            escapeHtml(topic.name) + '</a>'
        )
        .join(' ');

      const refTitles = report.refTitles || {};
      const reviewTitles = refTitles.reviews || {};
      const gapTitles = refTitles.gaps || {};
      const list = (entries) =>
        (entries || []).length
          ? '<ul class="cluster-clean-list">' +
            entries.map((entry) => {
              const refs = []
                .concat((entry.reviewIds || []).map((id) => ({
                  label: '综述 #' + id,
                  title: reviewTitles[id] ? '综述：' + reviewTitles[id] : '',
                })))
                .concat((entry.gapIds || []).map((id) => ({
                  label: '空白 #' + id,
                  title: gapTitles[id] ? '空白：' + gapTitles[id] : '',
                })))
                .map((ref) =>
                  '<span class="cluster-tag cluster-tag-subtle"' +
                  (ref.title ? ' title="' + escapeHtml(ref.title) + '"' : '') + '>' +
                  escapeHtml(ref.label) + '</span>'
                )
                .join(' ');
              return (
                '<li class="cluster-clean-item">' +
                  '<div class="item-text">' + escapeHtml(entry.text) + '</div>' +
                  (refs ? '<div class="item-refs">' + refs + '</div>' : '') +
                '</li>'
              );
            }).join('') +
            '</ul>'
          : '';

      const subBlocks = [];

      if ((report.convergences || []).length) {
        subBlocks.push(
          '<div class="cluster-insight-subgroup">' +
            '<div class="cluster-insight-subgroup-title">' +
              '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/></svg>' +
              '<span>子群间收敛趋势 (' + report.convergences.length + ')</span>' +
            '</div>' +
            list(report.convergences) +
          '</div>'
        );
      }

      if ((report.tensions || []).length) {
        subBlocks.push(
          '<div class="cluster-insight-subgroup">' +
            '<div class="cluster-insight-subgroup-title">' +
              '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M16 16v1a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h11a2 2 0 0 1 2 2v1"/><path d="M18 8h4a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-4"/></svg>' +
              '<span>学术张力与适用边界差异 (' + report.tensions.length + ')</span>' +
            '</div>' +
            list(report.tensions) +
          '</div>'
        );
      }

      if ((report.gapMaturity || []).length) {
        subBlocks.push(
          '<div class="cluster-insight-subgroup">' +
            '<div class="cluster-insight-subgroup-title">' +
              '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>' +
              '<span>研究空白成熟度演进 (' + report.gapMaturity.length + ')</span>' +
            '</div>' +
            '<div class="cluster-gap-rows">' +
              report.gapMaturity
                .map(
                  (item) =>
                    '<div class="cluster-gap-row">' +
                      '<div class="gap-row-head">' +
                        '<span class="gap-state-tag gap-state-' + escapeHtml(item.state || 'unaddressed') + '">' +
                          escapeHtml(GAP_STATE_LABELS[item.state] || item.state) +
                        '</span>' +
                        (item.gapId ? '<span class="cluster-tag cluster-tag-subtle">空白 #' + escapeHtml(item.gapId) + '</span>' : '') +
                        '<span class="gap-row-title">' + escapeHtml(item.gap || '') + '</span>' +
                      '</div>' +
                      (item.reason ? '<div class="gap-row-reason">' + escapeHtml(item.reason) + '</div>' : '') +
                    '</div>'
                )
                .join('') +
            '</div>' +
          '</div>'
        );
      }

      if ((report.agenda || []).length) {
        subBlocks.push(
          '<div class="cluster-insight-subgroup">' +
            '<div class="cluster-insight-subgroup-title">' +
              '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="10"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/></svg>' +
              '<span>未来研究议程建议 (' + report.agenda.length + ')</span>' +
            '</div>' +
            list(report.agenda) +
          '</div>'
        );
      }

      const isOpen = idx === 0;

      const detailsHtml = subBlocks.length > 0
        ? '<details class="cluster-accordion cluster-insight-details"' + (isOpen ? ' open' : '') + '>' +
            '<summary class="cluster-accordion-summary">' +
              '<span class="cluster-accordion-summary-main">' +
                '<svg class="accordion-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>' +
                '<span class="accordion-title">研判细分论述与空白成熟度</span>' +
                '<span class="cluster-tag cluster-tag-subtle">' + subBlocks.length + ' 个研判维度</span>' +
              '</span>' +
              '<span class="cluster-accordion-hint">' +
                '<span class="hint-collapsed">展开研判细节 ↓</span>' +
                '<span class="hint-expanded">收起研判细节 ↑</span>' +
              '</span>' +
            '</summary>' +
            '<div class="cluster-accordion-body">' +
              subBlocks.join('') +
            '</div>' +
          '</details>'
        : '';

      return (
        '<article class="cluster-insight-entry" id="cluster-insight-' + (idx + 1) + '" data-toc-target="true" data-toc-panel="synthesis">' +
          '<div class="cluster-insight-head">' +
            (report.version
              ? '<div class="cluster-review-meta"><span class="cluster-tag cluster-tag-accent">洞察研判报告 v' + report.version + '</span></div>'
              : '') +
            '<h3 class="cluster-insight-title">' + escapeHtml(report.title) + '</h3>' +
          '</div>' +
          (report.thesis
            ? '<div class="cluster-thesis-box">' + escapeHtml(report.thesis) + '</div>'
            : '') +
          (topics ? '<div class="cluster-insight-topics">' + topics + '</div>' : '') +
          detailsHtml +
        '</article>'
      );
    })
    .join('');

  return (
    '<section class="cluster-section" id="clusterInsightsSection">' +
      '<div class="cluster-section-header">' +
        '<h2 class="cluster-section-title">' +
          '<svg class="section-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83"/></svg>' +
          '<span>主题多维研判 (' + insights.length + ')</span>' +
        '</h2>' +
        (insights.length > 1
          ? '<button type="button" class="cluster-btn-subtle" id="clusterInsightsToggleAll" aria-expanded="false">' +
              '全部展开' +
            '</button>'
          : '') +
      '</div>' +
      '<div class="cluster-insights-container">' + items + '</div>' +
    '</section>'
  );
}

