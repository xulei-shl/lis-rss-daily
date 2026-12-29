/**
 * 每日总结语音播放器组件
 * 纯原生 Vanilla JS，零外部依赖，使用设计系统 token 适配亮/暗色主题
 */
(function (window) {
  'use strict';

  const ICONS = {
    play: '<svg viewBox="0 0 24 24" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>',
    pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="4" width="4" height="16"></rect><rect x="14" y="4" width="4" height="16"></rect></svg>',
    sound: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path></svg>',
    mute: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><line x1="23" y1="9" x2="17" y2="15"></line><line x1="17" y1="9" x2="23" y2="15"></line></svg>',
    share: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="18" cy="5" r="3"></circle><circle cx="6" cy="12" r="3"></circle><circle cx="18" cy="19" r="3"></circle><path d="m8.59 13.51 6.83 3.98"></path><path d="m15.41 6.51-6.82 3.98"></path></svg>',
  };

  function audioUrl(date, type) {
    return `/api/daily-summary/${encodeURIComponent(date)}/audio?type=${encodeURIComponent(type)}`;
  }

  function generateUrl(date, type) {
    return `/api/daily-summary/${encodeURIComponent(date)}/audio/generate?type=${encodeURIComponent(type)}`;
  }

  function sharePath(date, type) {
    return `/share/daily-summary/${encodeURIComponent(date)}/${encodeURIComponent(type)}`;
  }

  function formatTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
    const total = Math.floor(seconds);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h
      ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
      : `${m}:${String(s).padStart(2, '0')}`;
  }

  function createSummaryAudioPlayer(container) {
    const root = typeof container === 'string' ? document.querySelector(container) : container;
    if (!root) return null;
    if (root._summaryAudioPlayer) return root._summaryAudioPlayer;

    root.classList.add('summary-audio');
    root.hidden = true;
    root.innerHTML = `
      <audio class="summary-audio-native" preload="metadata"></audio>
      <button type="button" class="audio-play-btn" aria-label="播放语音" title="播放">${ICONS.play}</button>
      <input type="range" class="audio-progress" min="0" max="100" step="0.1" value="0" aria-label="播放进度">
      <span class="audio-time">0:00 / 0:00</span>
      <div class="audio-volume">
        <button type="button" class="audio-volume-btn" aria-label="静音" title="静音">${ICONS.sound}</button>
        <input type="range" class="audio-volume-range" min="0" max="1" step="0.05" value="1" aria-label="音量">
      </div>
      <a class="audio-share-link" hidden target="_blank" rel="noopener" aria-label="打开公开分享页" title="打开公开分享页">${ICONS.share}<span>分享</span></a>
      <span class="audio-error" hidden>音频加载失败</span>
    `;

    const audio = root.querySelector('audio');
    const playBtn = root.querySelector('.audio-play-btn');
    const progress = root.querySelector('.audio-progress');
    const timeEl = root.querySelector('.audio-time');
    const volumeBtn = root.querySelector('.audio-volume-btn');
    const volumeRange = root.querySelector('.audio-volume-range');
    const shareLink = root.querySelector('.audio-share-link');
    const errorEl = root.querySelector('.audio-error');

    let seq = 0;
    let seeking = false;
    let generating = false;

    function setProgress(pct) {
      progress.value = String(pct);
      progress.style.setProperty('--audio-progress', `${pct}%`);
    }

    function updateProgress() {
      const duration = audio.duration;
      const pct = Number.isFinite(duration) && duration > 0
        ? (audio.currentTime / duration) * 100
        : 0;
      if (!seeking) setProgress(pct);
      timeEl.textContent = `${formatTime(audio.currentTime)} / ${formatTime(duration)}`;
    }

    function updatePlayState() {
      playBtn.innerHTML = audio.paused ? ICONS.play : ICONS.pause;
      playBtn.setAttribute('aria-label', audio.paused ? '播放语音' : '暂停语音');
      playBtn.title = audio.paused ? '播放' : '暂停';
    }

    function updateVolume() {
      const muted = audio.muted || audio.volume === 0;
      volumeBtn.innerHTML = muted ? ICONS.mute : ICONS.sound;
      volumeBtn.setAttribute('aria-label', muted ? '取消静音' : '静音');
      volumeBtn.title = muted ? '取消静音' : '静音';
      const vol = muted ? 0 : audio.volume;
      volumeRange.value = String(vol);
      volumeRange.style.setProperty('--audio-progress', `${vol * 100}%`);
    }

    function reset() {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      errorEl.hidden = true;
      seeking = false;
      setProgress(0);
      timeEl.textContent = '0:00 / 0:00';
      root.hidden = true;
      shareLink.hidden = true;
      shareLink.removeAttribute('href');
      updatePlayState();
    }

    playBtn.addEventListener('click', () => {
      if (!audio.src) return;
      if (audio.paused) {
        audio.play().catch(() => {});
      } else {
        audio.pause();
      }
    });

    progress.addEventListener('input', () => {
      seeking = true;
      const pct = Number(progress.value);
      progress.style.setProperty('--audio-progress', `${pct}%`);
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        timeEl.textContent = `${formatTime((pct / 100) * audio.duration)} / ${formatTime(audio.duration)}`;
      }
    });

    progress.addEventListener('change', () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        audio.currentTime = (Number(progress.value) / 100) * audio.duration;
      }
      seeking = false;
    });

    volumeBtn.addEventListener('click', () => {
      audio.muted = !audio.muted;
      updateVolume();
    });

    volumeRange.addEventListener('input', () => {
      audio.volume = Number(volumeRange.value);
      audio.muted = audio.volume === 0;
    });

    audio.addEventListener('timeupdate', updateProgress);
    audio.addEventListener('loadedmetadata', updateProgress);
    audio.addEventListener('durationchange', updateProgress);
    audio.addEventListener('play', updatePlayState);
    audio.addEventListener('pause', updatePlayState);
    audio.addEventListener('ended', updatePlayState);
    audio.addEventListener('volumechange', updateVolume);
    audio.addEventListener('error', () => {
      errorEl.hidden = false;
      seeking = false;
      setProgress(0);
      timeEl.textContent = '0:00 / 0:00';
    });

    const api = {
      hasSource: () => Boolean(audio.getAttribute('src')),
      isGenerating: () => generating,
      pause: () => audio.pause(),
      clear: () => {
        seq++;
        reset();
      },
      async load(date, type, bust = false) {
        const mySeq = ++seq;
        reset();
        if (!date || !type) return false;
        const url = audioUrl(date, type) + (bust ? '&v=' + Date.now() : '');
        try {
          const res = await fetch(url, { method: 'HEAD', cache: 'no-store' });
          if (mySeq !== seq) return false;
          if (!res.ok) return false;
          audio.src = url;
          shareLink.href = sharePath(date, type);
          shareLink.hidden = false;
          root.hidden = false;
          return true;
        } catch (_) {
          return false;
        }
      },
      async generate(date, type, actionBtn) {
        if (!date || !type) return false;
        if (window.isReadOnly) {
          window.toast?.info('语音版尚未生成');
          return false;
        }
        if (generating) return false;
        generating = true;
        if (actionBtn) actionBtn.disabled = true;
        try {
          window.toast?.info('正在生成语音版，请稍候…');
          const res = await fetch(generateUrl(date, type), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || '语音生成失败');
          const ok = await api.load(date, type, true);
          if (!ok) throw new Error('语音加载失败');
          window.toast?.success('语音版已生成');
          return true;
        } catch (err) {
          window.toast?.error(err.message || '语音生成失败');
          return false;
        } finally {
          generating = false;
          if (actionBtn) actionBtn.disabled = false;
        }
      },
      play() {
        if (!audio.src) return;
        root.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        audio.play().catch(() => {});
      },
    };

    updatePlayState();
    updateVolume();
    root._summaryAudioPlayer = api;
    return api;
  }

  window.SummaryAudio = {
    create: createSummaryAudioPlayer,
    audioUrl,
    generateUrl,
    sharePath,
  };
})(window);
