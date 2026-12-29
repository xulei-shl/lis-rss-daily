/**
 * 每日总结公开分享页：音频播放器与分享操作
 * 纯原生 Vanilla JS，零外部依赖；无 JS 时回退到浏览器原生 audio 控件。
 */
(function () {
  'use strict';

  var ICONS = {
    play: '<svg viewBox="0 0 24 24" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>',
    pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="4" width="4" height="16"></rect><rect x="14" y="4" width="4" height="16"></rect></svg>',
    sound: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path></svg>',
    mute: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><line x1="23" y1="9" x2="17" y2="15"></line><line x1="17" y1="9" x2="23" y2="15"></line></svg>',
    back15: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"></path><path d="M3 3v5h5"></path><text x="12" y="15.5" text-anchor="middle" font-size="7.5" font-weight="700" fill="currentColor" stroke="none">15</text></svg>',
    forward15: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-3-6.7L21 8"></path><path d="M21 3v5h-5"></path><text x="12" y="15.5" text-anchor="middle" font-size="7.5" font-weight="700" fill="currentColor" stroke="none">15</text></svg>'
  };

  function formatTime(seconds) {
    if (!isFinite(seconds) || seconds < 0) return '0:00';
    var total = Math.floor(seconds);
    var h = Math.floor(total / 3600);
    var m = Math.floor((total % 3600) / 60);
    var s = total % 60;
    if (h > 0) return h + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
    return m + ':' + String(s).padStart(2, '0');
  }

  function initPlayer() {
    var container = document.getElementById('shareAudio');
    if (!container) return;

    var src = container.getAttribute('data-src');
    if (!src) return;

    var initialDuration = parseFloat(container.getAttribute('data-duration') || '0');
    container.innerHTML = [
      '<div class="share-player">',
      '  <audio preload="metadata"></audio>',
      '  <div class="share-player-main">',
      '    <button type="button" class="share-play-button" aria-label="播放语音" title="播放">' + ICONS.play + '</button>',
      '    <div class="share-progress-block">',
      '      <input type="range" class="share-progress" min="0" max="100" step="0.1" value="0" aria-label="播放进度">',
      '      <div class="share-time-row">',
      '        <span class="share-time" data-current>0:00</span>',
      '        <span class="share-time-sep" aria-hidden="true">/</span>',
      '        <span class="share-time" data-duration>' + formatTime(initialDuration) + '</span>',
      '      </div>',
      '    </div>',
      '  </div>',
      '  <div class="share-player-secondary">',
      '    <div class="share-transport">',
      '      <button type="button" class="share-icon-button" data-skip="-15" aria-label="后退 15 秒" title="后退 15 秒">' + ICONS.back15 + '</button>',
      '      <button type="button" class="share-icon-button" data-skip="15" aria-label="前进 15 秒" title="前进 15 秒">' + ICONS.forward15 + '</button>',
      '    </div>',
      '    <div class="share-toolbelt">',
      '      <button type="button" class="share-pill-button share-speed" aria-label="播放速度：1 倍" title="切换播放速度">1×</button>',
      '      <button type="button" class="share-icon-button share-mute" aria-label="静音" title="静音">' + ICONS.sound + '</button>',
      '    </div>',
      '  </div>',
      '  <p class="share-audio-message" role="alert" hidden></p>',
      '</div>'
    ].join('');

    var audio = container.querySelector('audio');
    audio.src = src;
    audio.preload = 'metadata';

    var playBtn = container.querySelector('.share-play-button');
    var progress = container.querySelector('.share-progress');
    var currentEl = container.querySelector('[data-current]');
    var durationEl = container.querySelector('[data-duration]');
    var speedBtn = container.querySelector('.share-speed');
    var muteBtn = container.querySelector('.share-mute');
    var messageEl = container.querySelector('.share-audio-message');
    var metaDurationEl = document.getElementById('shareMetaDuration');

    var totalDuration = isFinite(initialDuration) && initialDuration > 0 ? initialDuration : 0;
    var seeking = false;
    var speeds = [1, 1.25, 1.5, 2];
    var speedIndex = 0;

    function updateTotalDuration(seconds) {
      if (isFinite(seconds) && seconds > 0) {
        totalDuration = seconds;
        durationEl.textContent = formatTime(totalDuration);
        if (metaDurationEl) metaDurationEl.textContent = formatTime(totalDuration);
      }
    }

    function setProgress(pct) {
      var safePct = Math.min(100, Math.max(0, pct));
      progress.value = String(safePct);
      progress.style.setProperty('--share-progress', safePct + '%');
      progress.setAttribute('aria-valuetext', formatTime((safePct / 100) * totalDuration));
    }

    function updateProgress() {
      if (!seeking) {
        var pct = totalDuration > 0 ? (audio.currentTime / totalDuration) * 100 : 0;
        setProgress(pct);
      }
      currentEl.textContent = formatTime(audio.currentTime);
    }

    function updatePlayState() {
      var paused = audio.paused || audio.ended;
      playBtn.innerHTML = paused ? ICONS.play : ICONS.pause;
      playBtn.setAttribute('aria-label', paused ? '播放语音' : '暂停语音');
      playBtn.setAttribute('title', paused ? '播放' : '暂停');
    }

    function updateMuteState() {
      var muted = audio.muted || audio.volume === 0;
      muteBtn.innerHTML = muted ? ICONS.mute : ICONS.sound;
      muteBtn.setAttribute('aria-label', muted ? '取消静音' : '静音');
      muteBtn.setAttribute('title', muted ? '取消静音' : '静音');
    }

    function showMessage(text) {
      messageEl.textContent = text;
      messageEl.hidden = false;
    }

    function hideMessage() {
      messageEl.hidden = true;
      messageEl.textContent = '';
    }

    function togglePlay() {
      if (audio.paused || audio.ended) {
        if (audio.ended && totalDuration > 0) audio.currentTime = 0;
        hideMessage();
        var playPromise = audio.play();
        if (playPromise && typeof playPromise.catch === 'function') {
          playPromise.catch(function () {
            showMessage('无法播放音频，请稍后重试。');
          });
        }
      } else {
        audio.pause();
      }
    }

    playBtn.addEventListener('click', togglePlay);

    progress.addEventListener('input', function () {
      seeking = true;
      var pct = Number(progress.value) || 0;
      setProgress(pct);
      currentEl.textContent = formatTime((pct / 100) * totalDuration);
    });

    progress.addEventListener('change', function () {
      if (totalDuration > 0) {
        audio.currentTime = (Number(progress.value) / 100) * totalDuration;
      }
      seeking = false;
    });

    var skipButtons = container.querySelectorAll('[data-skip]');
    for (var i = 0; i < skipButtons.length; i++) {
      skipButtons[i].addEventListener('click', function (event) {
        var delta = Number(event.currentTarget.getAttribute('data-skip')) || 0;
        if (!totalDuration) return;
        var next = audio.currentTime + delta;
        audio.currentTime = Math.min(totalDuration, Math.max(0, next));
        updateProgress();
      });
    }

    speedBtn.addEventListener('click', function () {
      speedIndex = (speedIndex + 1) % speeds.length;
      var speed = speeds[speedIndex];
      audio.playbackRate = speed;
      speedBtn.textContent = speed + '×';
      speedBtn.setAttribute('aria-label', '播放速度：' + speed + ' 倍');
    });

    muteBtn.addEventListener('click', function () {
      audio.muted = !audio.muted;
      updateMuteState();
    });

    audio.addEventListener('loadedmetadata', function () {
      updateTotalDuration(audio.duration);
      updateProgress();
    });
    audio.addEventListener('durationchange', function () {
      updateTotalDuration(audio.duration);
      updateProgress();
    });
    audio.addEventListener('timeupdate', updateProgress);
    audio.addEventListener('play', updatePlayState);
    audio.addEventListener('pause', updatePlayState);
    audio.addEventListener('ended', updatePlayState);
    audio.addEventListener('volumechange', updateMuteState);
    audio.addEventListener('canplay', hideMessage);
    audio.addEventListener('error', function () {
      showMessage('音频加载失败，请检查网络后刷新页面重试。');
      updatePlayState();
    });

    if ('mediaSession' in navigator && typeof window.MediaMetadata === 'function') {
      try {
        navigator.mediaSession.metadata = new window.MediaMetadata({
          title: document.title,
          artist: 'LIS-RSS'
        });
      } catch (e) {
        // Media Session 不可用时忽略，不影响播放
      }
    }

    updatePlayState();
    updateMuteState();
    updateTotalDuration(audio.duration);
    updateProgress();
  }

  function getShareUrl() {
    return window.location.href.split('#')[0];
  }

  function legacyCopy(text) {
    var textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '-1000px';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    var ok = false;
    try {
      ok = document.execCommand('copy');
    } catch (e) {
      ok = false;
    }
    document.body.removeChild(textarea);
    if (!ok) throw new Error('copy failed');
  }

  function initActions() {
    var copyBtn = document.getElementById('shareCopyLink');
    var nativeBtn = document.getElementById('shareNativeButton');
    var statusEl = document.getElementById('shareActionStatus');
    var statusTimer = null;

    function setStatus(text, isError) {
      if (!statusEl) return;
      if (statusTimer) {
        clearTimeout(statusTimer);
        statusTimer = null;
      }
      statusEl.textContent = text;
      statusEl.classList.toggle('is-error', Boolean(isError));
      if (!isError && text) {
        statusTimer = setTimeout(function () {
          statusEl.textContent = '';
        }, 2600);
      }
    }

    if (copyBtn) {
      copyBtn.addEventListener('click', function () {
        var url = getShareUrl();
        var copyTask;
        if (navigator.clipboard && window.isSecureContext) {
          copyTask = Promise.resolve().then(function () {
            return navigator.clipboard.writeText(url);
          });
        } else {
          copyTask = Promise.resolve().then(function () {
            legacyCopy(url);
          });
        }
        copyTask
          .then(function () {
            setStatus('分享链接已复制', false);
          })
          .catch(function () {
            setStatus('复制失败，请手动复制地址栏链接', true);
          });
      });
    }

    if (nativeBtn && typeof navigator.share === 'function') {
      nativeBtn.hidden = false;
      nativeBtn.addEventListener('click', function () {
        navigator.share({
          title: document.title,
          url: getShareUrl()
        }).then(function () {
          setStatus('已打开分享', false);
        }).catch(function (error) {
          if (error && error.name === 'AbortError') return;
          setStatus('分享不可用，请复制链接', true);
        });
      });
    }
  }

  initPlayer();
  initActions();
})();
