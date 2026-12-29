// ============================================
// DAILY SUMMARY PANEL
// ============================================

(function() {
  'use strict';

  const dailySummaryPanel = document.getElementById('dailySummaryPanel');
  const summaryPanelHeader = document.getElementById('summaryPanelHeader');
  const summaryPanelContent = document.getElementById('summaryPanelContent');
  const panelChevron = document.getElementById('panelChevron');
  const refreshBtn = document.getElementById('refreshBtn');
  const historyBtn = document.getElementById('historyBtn');
  const generateBtn = document.getElementById('generateBtn');
  const historyModal = document.getElementById('historyModal');
  const closeHistoryModal = document.getElementById('closeHistoryModal');

  // Tab elements
  const tabJournal = document.getElementById('tabJournal');
  const tabBlogNews = document.getElementById('tabBlogNews');
  const tabInsights = document.getElementById('tabInsights');
  const journalBadge = document.getElementById('journalBadge');
  const blogNewsBadge = document.getElementById('blogNewsBadge');
  const insightsBadge = document.getElementById('insightsBadge');
  const emptyMessage = document.getElementById('emptyMessage');
  const summaryAudioPlayer = window.SummaryAudio ? window.SummaryAudio.create('#summaryAudio') : null;

  // Current state
  let currentSummaryType = 'journal';
  let currentAudioDate = '';
  let currentAudioType = 'journal';
  let summaryCache = {
    journal: null,
    blog_news: null,
    insights: null
  };

  // Toggle panel expansion
  summaryPanelHeader.addEventListener('click', () => {
    dailySummaryPanel.classList.toggle('expanded');
    // Load summary on first expand if not loaded
    if (dailySummaryPanel.classList.contains('expanded') && !summaryPanelContent.dataset.loaded) {
      loadTodaySummary(currentSummaryType);
      summaryPanelContent.dataset.loaded = 'true';
    }
  });

  // Tab switching
  document.querySelectorAll('.summary-tab').forEach(tab => {
    tab.addEventListener('click', async (e) => {
      e.stopPropagation();
      const type = tab.dataset.type;
      if (type === currentSummaryType) return;

      // Update tab styles
      document.querySelectorAll('.summary-tab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');

      currentSummaryType = type;

      // Update empty message based on user role and type
      const typeMessages = {
        journal: { admin: '点击下方按钮生成今日期刊总结', guest: '暂无今日期刊总结' },
        blog_news: { admin: '点击下方按钮生成今日博客资讯总结', guest: '暂无今日博客资讯总结' },
        insights: { admin: '点击下方按钮生成洞察报告', guest: '暂无洞察报告' }
      };
      const messages = typeMessages[type] || typeMessages.journal;

      if (emptyMessage) {
        emptyMessage.textContent = window.isReadOnly ? messages.guest : messages.admin;
      }
      const guestMessageEl = document.getElementById('emptyMessageGuest');
      if (guestMessageEl) {
        guestMessageEl.textContent = messages.guest;
      }

      // Load summary for this type
      await loadTodaySummary(type);
    });
  });

  // Refresh button
  if (refreshBtn) {
    refreshBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      // Clear cache for current type
      summaryCache[currentSummaryType] = null;
      await loadTodaySummary(currentSummaryType);
    });
  }

  // History button
  if (historyBtn) {
    historyBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openHistoryModal();
    });
  }

  // Generate button (admin only)
  if (generateBtn) {
    generateBtn.addEventListener('click', async () => {
      // Check if user has read-only permission
      if (window.isReadOnly) {
        if (window.toast) {
          window.toast.error('当前用户无生成总结的权限');
        }
        return;
      }
      await generateDailySummary(currentSummaryType);
    });
  }

  // Close history modal
  if (closeHistoryModal) {
    closeHistoryModal.addEventListener('click', () => {
      historyModal.classList.remove('active');
    });
  }

  historyModal.addEventListener('click', (e) => {
    if (e.target === historyModal) {
      historyModal.classList.remove('active');
    }
  });

  // Load today's summary
  async function loadTodaySummary(type = currentSummaryType) {
    showSummaryLoading();

    try {
      let data;
      
      if (type === 'insights') {
        // Insights uses a different API endpoint
        const res = await fetch('/api/daily-summary/insights/latest');
        if (res.status === 404) {
          showSummaryEmpty();
          return;
        }
        if (!res.ok) {
          throw new Error('Failed to load insights');
        }
        data = await res.json();
      } else {
        const res = await fetch(`/api/daily-summary/today?type=${type}`);

        if (res.status === 404) {
          showSummaryEmpty();
          return;
        }

        if (!res.ok) {
          throw new Error('Failed to load summary');
        }

        data = await res.json();
      }
      
      // Cache the result
      summaryCache[type] = data;
      
      // Update badge
      updateTypeBadge(type, data.article_count);
      
      showSummaryResult(data.summary_date, data.article_count, data.summary_content, data.created_at, data.summary_type, {
        audioAvailable: data.audioAvailable,
        shareUrl: data.shareUrl,
      });
    } catch (err) {
      console.error('Failed to load summary:', err);
      showSummaryError('加载失败，请重试');
    }
  }

  // Generate new summary
  async function generateDailySummary(type = currentSummaryType) {
    showSummaryLoading();

    try {
      let data;
      
      if (type === 'insights') {
        const res = await fetch('/api/daily-summary/insights/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({})
        });
        if (!res.ok) {
          throw new Error('Failed to generate insights');
        }
        data = await res.json();
      } else {
        const res = await fetch('/api/daily-summary/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ limit: 30, type: type })
        });

        if (!res.ok) {
          throw new Error('Failed to generate summary');
        }

        data = await res.json();
      }
      
      // Cache the result
      summaryCache[type] = data;
      
      // Update badge
      updateTypeBadge(type, data.totalArticles);
      
      showSummaryResult(data.date, data.totalArticles, data.summary, data.generatedAt, data.type, {
        audioAvailable: false,
      });
    } catch (err) {
      console.error('Failed to generate summary:', err);
      showSummaryError('生成失败，请重试');
    }
  }

  // Update type badge
  function updateTypeBadge(type, count) {
    let badge;
    if (type === 'journal') {
      badge = journalBadge;
    } else if (type === 'blog_news') {
      badge = blogNewsBadge;
    } else if (type === 'insights') {
      badge = insightsBadge;
    }
    
    if (badge) {
      if (count > 0) {
        badge.textContent = count;
        badge.style.display = 'inline';
      } else {
        badge.style.display = 'none';
      }
    }
  }

  // Show loading state
  function showSummaryLoading() {
    summaryAudioPlayer?.clear();
    document.getElementById('summaryLoading').style.display = 'flex';
    document.getElementById('summaryEmpty').style.display = 'none';
    document.getElementById('summaryResult').style.display = 'none';
    document.getElementById('summaryError').style.display = 'none';
  }

  // Show empty state
  function showSummaryEmpty() {
    summaryAudioPlayer?.clear();
    document.getElementById('summaryLoading').style.display = 'none';
    document.getElementById('summaryEmpty').style.display = 'block';
    document.getElementById('summaryResult').style.display = 'none';
    document.getElementById('summaryError').style.display = 'none';
  }

  // Show result state
  async function showSummaryResult(date, articleCount, summary, generatedAt, summaryType, meta = {}) {
    const targetType = summaryType || currentSummaryType;
    currentAudioDate = date;
    currentAudioType = targetType;
    const audioAvailable = meta.audioAvailable === true;
    const shareHref = meta.shareUrl || (window.SummaryAudio && window.SummaryAudio.sharePath
      ? window.SummaryAudio.sharePath(date, targetType)
      : `/share/daily-summary/${encodeURIComponent(date)}/${encodeURIComponent(targetType)}`);
    document.getElementById('summaryLoading').style.display = 'none';
    document.getElementById('summaryEmpty').style.display = 'none';
    document.getElementById('summaryError').style.display = 'none';
    document.getElementById('summaryResult').style.display = 'block';

    // Type label
    const typeLabels = {
      journal: '期刊精选',
      blog_news: '博客资讯',
      all: '综合',
      search: '搜索总结',
      journal_all: '全部期刊',
      insights: '洞察报告'
    };
    const typeLabel = typeLabels[summaryType] || '综合';

    // Render meta with action buttons
    document.getElementById('summaryMeta').innerHTML = `
      <div class="summary-meta-item">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect>
          <line x1="16" y1="2" x2="16" y2="6"></line>
          <line x1="8" y1="2" x2="8" y2="6"></line>
          <line x1="3" y1="10" x2="21" y2="10"></line>
        </svg>
        <span>${date}</span>
      </div>
      <div class="summary-meta-item">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
        </svg>
        <span>${articleCount} 篇文章</span>
      </div>
      <div class="summary-meta-item summary-type-badge">
        <span class="badge-${summaryType}">${typeLabel}</span>
      </div>
      <div class="summary-meta-item">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <circle cx="12" cy="12" r="10"></circle>
          <polyline points="12 6 12 12 16 14"></polyline>
        </svg>
        <span>生成于 ${window.timeUtils ? window.timeUtils.formatTimeOfDay(generatedAt) : new Date(generatedAt).toLocaleTimeString('zh-CN')}</span>
      </div>
      <button class="summary-meta-action" id="copySummaryBtn" title="复制内容">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
        </svg>
        <span>复制</span>
      </button>
      <button class="summary-meta-action" id="downloadSummaryBtn" title="下载内容">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
          <polyline points="7 10 12 15 17 10"></polyline>
          <line x1="12" y1="15" x2="12" y2="3"></line>
        </svg>
        <span>下载</span>
      </button>
      ${!window.isReadOnly ? `
      <button class="summary-meta-action" id="regenerateBtn" title="重新生成">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M23 4v6h-6"></path>
          <path d="M1 20v-6h6"></path>
          <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path>
        </svg>
        <span>重生成</span>
      </button>
      ` : ''}
      <button class="summary-meta-action" id="speechAudioBtn" title="${audioAvailable ? '语音版已生成，可在下方播放' : '生成语音版'}"${audioAvailable ? ' disabled' : ''}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon>
          <path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path>
        </svg>
        <span>${audioAvailable ? '语音已生成' : '语音'}</span>
      </button>
      <a class="summary-meta-action" id="shareSummaryBtn" href="${escapeAttr(shareHref)}" target="_blank" rel="noopener" title="打开公开分享页">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="18" cy="5" r="3"></circle>
          <circle cx="6" cy="12" r="3"></circle>
          <circle cx="18" cy="19" r="3"></circle>
          <path d="m8.59 13.51 6.83 3.98"></path>
          <path d="m15.41 6.51-6.82 3.98"></path>
        </svg>
        <span>分享</span>
      </a>
    `;

    // Re-attach event listeners to new buttons
    attachButtonListeners();

    // Render summary content
    const summaryHtml = renderMarkdown(summary);
    document.getElementById('summaryText').innerHTML = summaryHtml;

    // Setup themed audio player if voice version exists
    const audioLoad = summaryAudioPlayer?.load(currentAudioDate, currentAudioType);
    if (audioLoad) {
      audioLoad.then(loaded => {
        if (!loaded) return;
        if (currentAudioDate !== date || currentAudioType !== targetType) return;
        const btn = document.getElementById('speechAudioBtn');
        if (btn) setAudioButtonState(btn, true);
      });
    }

    // Load and render articles list
    await loadAndRenderArticlesList(date, summaryType, summary);
  }

  // Attach event listeners to action buttons
  function attachButtonListeners() {
    const copyBtn = document.getElementById('copySummaryBtn');
    const downloadBtn = document.getElementById('downloadSummaryBtn');
    const regenerateBtn = document.getElementById('regenerateBtn');
    const speechAudioBtn = document.getElementById('speechAudioBtn');

    if (copyBtn) {
      copyBtn.onclick = async () => {
        const summaryTextEl = document.getElementById('summaryText');
        const textToCopy = summaryTextEl.dataset.fullContent || summaryTextEl.innerText;
        try {
          await navigator.clipboard.writeText(textToCopy);
          window.toast.success('已复制到剪贴板');
        } catch (err) {
          console.error('Failed to copy:', err);
          window.toast.error('复制失败，请重试');
        }
      };
    }

    if (downloadBtn) {
      downloadBtn.onclick = () => {
        const summaryTextEl = document.getElementById('summaryText');
        const textToDownload = summaryTextEl.dataset.fullContent || summaryTextEl.innerText;
        const date = document.querySelector('.summary-meta-item span')?.textContent || 'summary';
        const filename = `daily-summary-${date}.md`;

        const blob = new Blob([textToDownload], { type: 'text/markdown' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      };
    }

    if (regenerateBtn) {
      regenerateBtn.onclick = async () => {
        await generateDailySummary(currentSummaryType);
      };
    }

    if (speechAudioBtn) {
      speechAudioBtn.onclick = () => handleSpeechAudio(currentAudioDate, currentAudioType, speechAudioBtn);
    }
  }

  // 已有音频时置灰语音按钮，避免重复生成
  function setAudioButtonState(button, hasAudio) {
    if (!button) return;
    button.disabled = hasAudio;
    const label = button.querySelector('span');
    if (label) label.textContent = hasAudio ? '语音已生成' : '语音';
    button.title = hasAudio ? '语音版已生成，可在下方播放' : '生成语音版';
  }

  // 语音版播放与生成入口
  async function handleSpeechAudio(date, type, button) {
    if (!summaryAudioPlayer || !date || !type) return;
    if (summaryAudioPlayer.hasSource()) {
      summaryAudioPlayer.play();
      return;
    }
    const ok = await summaryAudioPlayer.generate(date, type, button);
    if (ok) {
      setAudioButtonState(button, true);
      summaryAudioPlayer.play();
    }
  }

  // Show error state
  function showSummaryError(message) {
    summaryAudioPlayer?.clear();
    document.getElementById('summaryLoading').style.display = 'none';
    document.getElementById('summaryEmpty').style.display = 'none';
    document.getElementById('summaryResult').style.display = 'none';
    const errorEl = document.getElementById('summaryError');
    errorEl.style.display = 'block';
    errorEl.textContent = message;
  }

  // Simple Markdown renderer
  function renderMarkdown(text) {
    if (!text) return '';

    let html = escapeHtml(text);

    // Headers
    html = html.replace(/^### (.*$)/gim, '<h3>$1</h3>');
    html = html.replace(/^## (.*$)/gim, '<h2>$1</h2>');
    html = html.replace(/^# (.*$)/gim, '<h1>$1</h1>');

    // Lists
    html = html.replace(/^- (.*$)/gim, '<li>$1</li>');
    html = html.replace(/(<li>.*<\/li>)/s, '<ul>$1</ul>');

    // Bold
    html = html.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>');

    // Paragraphs
    html = html.split('\n\n').map(p => {
      if (p.startsWith('<h') || p.startsWith('<ul')) return p;
      if (!p.trim()) return '';
      return '<p>' + p.replace(/\n/g, '<br>') + '</p>';
    }).join('');

    return html;
  }

  // Utility function to escape HTML
  function escapeHtml(str) {
    if (!str) return '';
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }

  function escapeAttr(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  // Open history modal
  async function openHistoryModal() {
    historyModal.classList.add('active');
    const historyList = document.getElementById('historyList');
    historyList.innerHTML = '<div class="loading">加载中...</div>';

    try {
      const res = await fetch('/api/daily-summary/history?limit=10');
      if (!res.ok) throw new Error('Failed to load history');

      const data = await res.json();
      const history = data.history || [];

      if (history.length === 0) {
        historyList.innerHTML = '<div class="history-empty">暂无历史记录</div>';
        return;
      }

      // Type labels
      const typeLabels = {
        journal: '期刊',
        blog_news: '博客资讯',
        all: '综合',
        search: '搜索',
        journal_all: '全部期刊',
        insights: '洞察报告'
      };

      historyList.innerHTML = history.map(item => `
        <div class="history-item" onclick="window.dailySummary.viewHistorySummary('${item.summary_date}', '${item.summary_type}')">
          <div class="history-item-header">
            <span class="history-date">${item.summary_date}</span>
            <span class="history-type badge-${item.summary_type}">${typeLabels[item.summary_type] || '综合'}</span>
          </div>
          <div class="history-meta">${item.article_count} 篇章 · ${formatDate(item.created_at)}</div>
        </div>
      `).join('') + `
        <div class="history-more">
          <a href="/history">查看全部历史 →</a>
        </div>
      `;
    } catch (err) {
      console.error('Failed to load history:', err);
      historyList.innerHTML = '<div class="history-empty">加载失败</div>';
    }
  }

  // Format date helper (shared with home page)
  function formatDate(dateStr) {
    if (!dateStr) return '';
    if (window.timeUtils && typeof window.timeUtils.formatRelativeTime === 'function') {
      return window.timeUtils.formatRelativeTime(dateStr);
    }
    const date = new Date(dateStr + 'Z');
    const now = new Date();
    const diff = now - date;

    if (diff < 60000) return '刚刚';
    if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
    if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;

    return date.toLocaleDateString('zh-CN', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'Asia/Shanghai'
    });
  }

  // View history summary
  async function viewHistorySummary(date, type) {
    historyModal.classList.remove('active');

    // Switch to the correct tab
    const targetType = type || 'journal';
    if (targetType !== currentSummaryType) {
      document.querySelectorAll('.summary-tab').forEach(t => t.classList.remove('active'));
      let targetTab;
      if (targetType === 'journal') {
        targetTab = tabJournal;
      } else if (targetType === 'blog_news') {
        targetTab = tabBlogNews;
      } else if (targetType === 'insights') {
        targetTab = tabInsights;
      }
      if (targetTab) targetTab.classList.add('active');
      currentSummaryType = targetType;
    }

    // Expand panel and load the specific date
    dailySummaryPanel.classList.add('expanded');
    showSummaryLoading();

    try {
      const res = await fetch(`/api/daily-summary/${date}?type=${targetType}`);
      if (!res.ok) throw new Error('Failed to load summary');

      const data = await res.json();
      showSummaryResult(data.summary_date, data.article_count, data.summary_content, data.created_at, data.summary_type, {
        audioAvailable: data.audioAvailable,
        shareUrl: data.shareUrl,
      });
    } catch (err) {
      console.error('Failed to load summary:', err);
      showSummaryError('加载失败，请重试');
    }
  }

  // Load and render articles list
  async function loadAndRenderArticlesList(date, summaryType, summary) {
    try {
      const res = await fetch(`/api/daily-summary/${date}/articles?type=${summaryType}`);
      if (!res.ok) return;

      const articlesData = await res.json();
      renderArticlesList(articlesData, summary, summaryType);
    } catch (err) {
      console.error('Failed to load articles:', err);
    }
  }

  // Render articles list
  function renderArticlesList(articlesData, summary, summaryType) {
    const summaryText = document.getElementById('summaryText');
    const articlesHtml = buildArticlesListHtml(articlesData, summaryType);

    // Append articles list after summary
    summaryText.innerHTML += articlesHtml;

    // Store full content for copy/download
    summaryText.dataset.fullContent = summary + '\n\n' + buildArticlesListText(articlesData, summaryType);
  }

  // Build articles list HTML
  function buildArticlesListHtml(articlesData, summaryType) {
    // Filter sections based on summary type
    const showSections = summaryType === 'journal' 
      ? ['journal']
      : summaryType === 'blog_news'
      ? ['blog', 'news', 'email']
      : ['journal', 'blog', 'news', 'email'];

    const typeLabels = {
      journal: '期刊精选',
      blog: '博客推荐',
      news: '资讯动态',
      email: '邮件订阅'
    };

    let html = '<div class="summary-articles-section">';

    for (const type of showSections) {
      const articleList = articlesData[type] || [];
      if (articleList.length === 0) continue;

      const label = typeLabels[type];
      html += `
        <div class="articles-subsection">
          <h4 class="articles-subsection-title">${label}</h4>
          <ul class="articles-list">
            ${articleList.map(article => `
              <li class="articles-list-item">
                <a href="${escapeHtml(article.url)}" target="_blank" rel="noopener" class="article-link">
                  ${escapeHtml(article.title)}
                </a>
                <span class="article-source">${escapeHtml(article.source_name)}</span>
              </li>
            `).join('')}
          </ul>
        </div>
      `;
    }

    html += '</div>';
    return html;
  }

  // Build articles list text for copy/download
  function buildArticlesListText(articlesData, summaryType) {
    // Filter sections based on summary type
    const showSections = summaryType === 'journal' 
      ? ['journal']
      : summaryType === 'blog_news'
      ? ['blog', 'news', 'email']
      : ['journal', 'blog', 'news', 'email'];

    const typeLabels = {
      journal: '期刊精选',
      blog: '博客推荐',
      news: '资讯动态',
      email: '邮件订阅'
    };

    let text = '## 文章列表\n\n';

    for (const type of showSections) {
      const articleList = articlesData[type] || [];
      if (articleList.length === 0) continue;

      const label = typeLabels[type];
      text += `### ${label}\n`;
      articleList.forEach((article, index) => {
        text += `${index + 1}. [${article.title}](${article.url}) - ${article.source_name}\n`;
      });
      text += '\n';
    }

    return text;
  }

  // Export for external access (e.g., history item onclick)
  window.dailySummary = {
    viewHistorySummary
  };

})();
