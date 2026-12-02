// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * MwriFlix — download manager UI (the web site had none).
 *
 * What it does
 * ------------
 *   • Collects every downloadable source of the title currently on screen
 *     (movie detail page) or currently loaded in the player, with quality and
 *     audio labels («دوبله فارسی» / «زیرنویس چسبیده» / «نسخه پرده‌ای»).
 *   • Per row: «کپی لینک» and «دانلود».
 *   • Keeps a history of what the user started (localStorage, 50 entries max,
 *     newest first) with a two-step «پاک کردن تاریخچه».
 *
 * Inside the Android app
 * ----------------------
 * `window.MwriNative.download.enqueue({url,title,movieId,quality})` is the real
 * download queue (app/native-bridge/download.js over the MwriDownload plugin).
 * When it is available the rows render as <button> and hand the file to that
 * queue, then show a Persian confirmation — no browser download is started. On
 * the website the rows are plain <a download rel="noopener noreferrer"> anchors,
 * which is also what the native bridge intercepts, so a button (not an anchor)
 * is used in the app to avoid enqueueing the same file twice.
 *
 * Plain ES5 IIFE: no imports, no build step (loaded directly by index.html, like
 * js/player-compat.js).
 */
(function () {
  'use strict';

  var HISTORY_KEY = 'mwri_dl_history_v1';
  var HISTORY_MAX = 50;
  /* The source list of a title is rendered asynchronously by app.js; when the
     button is pressed before it lands, poll briefly instead of showing "empty". */
  var POLL_MS = 300;
  var POLL_TRIES = 20;
  var CLEAR_ARM_MS = 5000;

  var QUALITY_RANK = {
    '2160p (4K)': 1,
    '1080p': 2,
    '1080p x265': 3,
    '1080p 10bit': 4,
    '720p': 5,
    '720p x265': 6,
    '720p 10bit': 7,
    '480p': 8
  };

  var state = {
    sources: [],
    rows: [],
    query: '',
    movie: null,
    mode: 'movie',
    pollTimer: null,
    pollLeft: 0,
    clearArmed: false,
    clearTimer: null,
    bound: false
  };

  /* ------------------------------------------------------------- primitives */

  function el(id) {
    return document.getElementById(id);
  }

  function str(value) {
    return value == null ? '' : String(value);
  }

  function collapse(value) {
    return str(value).replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
  }

  function esc(value) {
    return str(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function toast(message) {
    if (window.app && typeof window.app.showToast === 'function') {
      window.app.showToast(message);
      return;
    }
    if (window.MwriNative && typeof window.MwriNative.toast === 'function') {
      window.MwriNative.toast(message);
    }
  }

  /** The native download queue is only usable inside the Android app. */
  function nativeQueue() {
    var native = window.MwriNative;
    if (!native || !native.isNative) return null;
    var download = native.download;
    if (!download || typeof download.enqueue !== 'function') return null;
    return download;
  }

  /**
   * The native side ships its own, richer manager screen plus a floating
   * «دانلودها» pill (app/native-bridge/download.js). Inside the app that is the
   * single download surface: every entry point here delegates to it and the pill
   * is removed so the user never sees two buttons for one feature.
   */
  function nativeManager() {
    var native = window.MwriNative;
    if (!native || !native.isNative) return null;
    var download = native.download;
    if (!download || typeof download.openManager !== 'function') return null;
    return download;
  }

  function isNative() {
    return !!nativeQueue() || !!nativeManager();
  }

  /** Opens the app's own download manager; false when we are on the website. */
  function delegateToNative(options) {
    var manager = nativeManager();
    if (!manager) return false;
    try {
      manager.openManager();
      return true;
    } catch (e) {
      return false;
    }
  }

  var removedNativeFab = false;

  /** Drops the native floating pill so only the site's button remains. */
  function hideNativeFab() {
    if (removedNativeFab) return;
    var native = window.MwriNative;
    if (!native || !native.isNative) return;
    var download = native.download;
    if (!download || typeof download.removeButton !== 'function') return;
    try {
      download.removeButton(); // documented as idempotent
      removedNativeFab = true;
    } catch (e) {
      /* older bridge build: nothing to remove */
    }
  }

  function copyText(value, okMessage, failMessage) {
    var text = str(value);
    var done = function () {
      toast(okMessage || 'لینک کپی شد.');
    };
    var legacy = function () {
      try {
        var area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', 'readonly');
        area.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0;';
        document.body.appendChild(area);
        area.select();
        if (area.setSelectionRange) area.setSelectionRange(0, text.length);
        var ok = document.execCommand && document.execCommand('copy');
        area.remove();
        if (ok) done();
        else toast(failMessage || 'کپی لینک ممکن نشد؛ لینک را دستی انتخاب کنید.');
      } catch (e) {
        toast(failMessage || 'کپی لینک ممکن نشد؛ لینک را دستی انتخاب کنید.');
      }
    };
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(text).then(done, legacy);
        return;
      }
    } catch (e) {
      /* fall through */
    }
    legacy();
  }

  /* ---------------------------------------------------------------- sources */

  function audioLabelFor(source) {
    if (!source) return '';
    if (source.isDubbed) return 'دوبله فارسی';
    if (source.isSubbed) return 'زیرنویس چسبیده';
    var blob = str(source.quality) + ' ' + str(source.url);
    if (/دوبله|dubbed/i.test(blob)) return 'دوبله فارسی';
    if (/زیرنویس|hardsub|softsub/i.test(blob)) return 'زیرنویس چسبیده';
    return '';
  }

  function normalizeSource(raw, fallbackTitle) {
    if (!raw) return null;
    var url = str(raw.url || raw.downloadUrl || raw.link);
    if (!url) return null;
    var quality = collapse(raw.quality || raw.label || '') || 'کیفیت اصلی';
    var audio = audioLabelFor(raw);
    return {
      url: url,
      quality: quality,
      audio: audio,
      screener: /پرده/.test(quality + ' ' + url),
      playing: !!raw.playing,
      title: collapse(raw.title || fallbackTitle || ''),
      movieId: str(raw.movieId || (state.movie && state.movie.id) || '')
    };
  }

  function addUnique(out, seen, source) {
    if (!source) return;
    if (seen[source.url]) return;
    seen[source.url] = true;
    out.push(source);
  }

  function rankOf(quality) {
    var rank = QUALITY_RANK[quality];
    if (rank) return rank;
    var match = str(quality).match(/(\d{3,4})p/i);
    if (match) return 20 + (1000 - parseInt(match[1], 10)) / 100;
    return 90;
  }

  function sortSources(list) {
    return list.sort(function (a, b) {
      var diff = rankOf(a.quality) - rankOf(b.quality);
      if (diff !== 0) return diff;
      return str(a.audio).localeCompare(str(b.audio), 'fa');
    });
  }

  /** Sources of the movie currently shown on the detail page, from the DOM. */
  function domSources(container) {
    var out = [];
    if (!container || !container.querySelectorAll) return out;
    var rows = container.querySelectorAll('.source-item');
    var i;
    for (i = 0; i < rows.length; i++) {
      var row = rows[i];
      var trigger = row.querySelector('.btn-play-online[data-url]')
        || row.querySelector('[data-download-url]')
        || row.querySelector('.btn-download-link[data-url]')
        || row.querySelector('[data-url]');
      if (!trigger) continue;
      var url = trigger.getAttribute('data-url');
      if (!url) continue;
      var quality = trigger.getAttribute('data-quality') || '';
      if (!quality) {
        var label = row.querySelector('.source-label');
        var text = collapse(label ? label.textContent : '');
        var match = text.match(/(\d{3,4}p)/i);
        quality = match ? match[1] : text.replace(/🎬|🎙️|💬|🎥|نسخه پرده‌ای|دوبله فارسی|زیرنویس چسبیده/g, '');
      }
      var dub = row.querySelector('.source-badge-dubbed');
      var sub = row.querySelector('.source-badge-subbed');
      var episode = row.closest ? row.closest('.episode-accordion') : null;
      var episodeTitle = '';
      if (episode) {
        var head = episode.querySelector('.episode-header-title');
        episodeTitle = collapse(head ? head.textContent : '');
      }
      var source = normalizeSource({
        url: url,
        quality: collapse(quality) || 'کیفیت اصلی',
        isDubbed: !!dub,
        isSubbed: !!sub,
        title: episodeTitle
      }, episodeTitle);
      if (source) source.audio = audioLabelFor({ url: url, quality: source.quality, isDubbed: !!dub, isSubbed: !!sub });
      out.push(source);
    }
    return out;
  }

  function currentTitle(movie) {
    if (!movie) return '';
    try {
      if (window.app && typeof window.app.getItemTitles === 'function') {
        var titles = window.app.getItemTitles(movie);
        if (titles && titles.main) return collapse(titles.main);
      }
    } catch (e) {}
    if (movie.title) return collapse(movie.title);
    var heading = el('modal-title');
    return collapse(heading ? heading.textContent : '');
  }

  /** Everything we can prove is downloadable for the title on screen. */
  function collectPageContext() {
    var movie = null;
    try {
      if (window.app && window.app.selectedMovie) movie = window.app.selectedMovie;
    } catch (e) {}
    var title = currentTitle(movie) || collapse(document.title);
    // normalizeSource() falls back to the active movie for the id it sends to the
    // native queue, so publish the context before normalising anything.
    state.movie = movie || null;
    state.movieTitle = title;
    var out = [];
    var seen = {};

    // 1. Raw catalog sources (cover every audio category, not just the visible tab)
    if (movie && movie.sources && movie.sources.length) {
      var i;
      for (i = 0; i < movie.sources.length; i++) {
        var raw = movie.sources[i];
        var quality = collapse(raw.quality || raw.label || '');
        var isDub = !!raw.isDubbed;
        var isSub = !!raw.isSubbed;
        try {
          if (window.app && typeof window.app.detectSourceAudio === 'function') {
            var audio = window.app.detectSourceAudio(raw.quality, raw.url);
            if (audio) {
              isDub = !!audio.isDubbed || isDub;
              isSub = (!!audio.isSubbed && !isDub) || isSub;
            }
          }
          if (window.app && typeof window.app.detectSourceQuality === 'function') {
            quality = collapse(window.app.detectSourceQuality(raw.quality, raw.url)) || quality;
          }
        } catch (e) {}
        addUnique(out, seen, normalizeSource({
          url: raw.url,
          quality: quality || raw.quality || 'کیفیت اصلی',
          isDubbed: isDub,
          isSubbed: isSub,
          title: title
        }, title));
      }
    }

    // 2. Rendered rows: the truth the user sees (enhanced labels, episodes)
    var rendered = domSources(el('modal-sources-container'));
    var j;
    for (j = 0; j < rendered.length; j++) {
      var item = rendered[j];
      if (!item.title) item.title = title;
      addUnique(out, seen, item);
    }

    return { movie: movie, sources: sortSources(out), title: title };
  }

  function collectPlayerContext() {
    var player = window.mxPlayer;
    if (!player || typeof player.isOpen !== 'function' || !player.isOpen()) return null;
    var movie = player.currentMovie || null;
    var title = currentTitle(movie);
    state.movie = movie;
    state.movieTitle = title;
    var out = [];
    var seen = {};
    var list = player.availableSources || [];
    var i;
    for (i = 0; i < list.length; i++) {
      addUnique(out, seen, normalizeSource({
        url: list[i].url,
        quality: list[i].quality,
        isDubbed: list[i].isDubbed,
        isSubbed: list[i].isSubbed,
        title: title
      }, title));
    }
    // The source that is playing right now must be offered too — it may be the
    // only 1080p the user can actually download.
    if (player.currentSource) {
      addUnique(out, seen, normalizeSource({
        url: player.currentSource,
        quality: player.currentQuality || 'کیفیت فعلی',
        title: title
      }, title));
      var k;
      for (k = 0; k < out.length; k++) {
        if (out[k].url === player.currentSource) out[k].playing = true;
      }
    }
    return { movie: movie, sources: sortSources(out), title: title };
  }

  /* ---------------------------------------------------------------- history */

  function readHistory() {
    var list = [];
    try {
      var raw = window.localStorage.getItem(HISTORY_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (Object.prototype.toString.call(parsed) === '[object Array]') list = parsed;
      }
    } catch (e) {
      list = [];
    }
    var clean = [];
    var i;
    for (i = 0; i < list.length && clean.length < HISTORY_MAX; i++) {
      var entry = list[i];
      if (!entry || !entry.url) continue;
      clean.push({
        url: str(entry.url),
        title: str(entry.title || ''),
        quality: str(entry.quality || ''),
        audio: str(entry.audio || ''),
        movieId: str(entry.movieId || ''),
        kind: entry.kind === 'native' ? 'native' : 'web',
        at: Number(entry.at) || 0
      });
    }
    return clean;
  }

  function writeHistory(list) {
    try {
      window.localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, HISTORY_MAX)));
    } catch (e) {}
  }

  /** Records a started download (newest first, one entry per URL). */
  function pushHistory(entry) {
    if (!entry || !entry.url) return readHistory();
    var list = readHistory();
    var url = str(entry.url);
    var kept = [];
    var i;
    for (i = 0; i < list.length; i++) {
      if (list[i].url !== url) kept.push(list[i]);
    }
    kept.unshift({
      url: url,
      title: str(entry.title || ''),
      quality: str(entry.quality || ''),
      audio: str(entry.audio || ''),
      movieId: str(entry.movieId || ''),
      kind: entry.kind === 'native' ? 'native' : 'web',
      at: Date.now()
    });
    var capped = kept.slice(0, HISTORY_MAX);
    writeHistory(capped);
    renderHistory();
    updateHistoryCount();
    return capped;
  }

  function clearHistory() {
    try {
      window.localStorage.removeItem(HISTORY_KEY);
    } catch (e) {}
    renderHistory();
    updateHistoryCount();
  }

  function formatDate(at) {
    if (!at) return '';
    try {
      return new Date(at).toLocaleDateString('fa-IR', { year: 'numeric', month: 'long', day: 'numeric' });
    } catch (e) {
      try {
        return new Date(at).toISOString().slice(0, 10);
      } catch (e2) {
        return '';
      }
    }
  }

  /* ------------------------------------------------------------------ render */

  function setState(kind, message) {
    var list = el('mwri-dl-list');
    if (!list) return;
    if (kind === 'loading') {
      list.innerHTML =
        '<div class="mwri-dl-state mwri-dl-loading">' +
        '<span class="mwri-dl-spinner" aria-hidden="true"></span>' +
        '<span>' + esc(message || 'در حال آماده‌سازی فهرست لینک‌های دانلود…') + '</span>' +
        '</div>';
      return;
    }
    list.innerHTML = '<div class="mwri-dl-state">' + esc(message || '') + '</div>';
  }

  function rowHtml(source) {
    var audioBadge = source.audio
      ? '<span class="mwri-dl-badge ' + (source.audio === 'دوبله فارسی' ? 'mwri-dl-badge-dub' : 'mwri-dl-badge-sub') + '">' +
        esc(source.audio) + '</span>'
      : '';
    var screenerBadge = source.screener
      ? '<span class="mwri-dl-badge mwri-dl-badge-screener">نسخه پرده‌ای</span>'
      : '';
    var playingBadge = source.playing
      ? '<span class="mwri-dl-badge mwri-dl-badge-playing">در حال پخش</span>'
      : '';
    var downloadAction;
    if (nativeQueue()) {
      downloadAction =
        '<button type="button" class="mwri-dl-btn mwri-dl-btn-dl" data-dl-action="download">' +
        '<span aria-hidden="true">⬇</span> دانلود' +
        '</button>';
    } else {
      downloadAction =
        '<a class="mwri-dl-btn mwri-dl-btn-dl" data-dl-action="download" href="' + esc(source.url) + '"' +
        ' download rel="noopener noreferrer" target="_blank">' +
        '<span aria-hidden="true">⬇</span> دانلود' +
        '</a>';
    }
    return (
      '<div class="mwri-dl-row" data-dl-url="' + esc(source.url) + '" data-dl-quality="' + esc(source.quality) + '">' +
      '<div class="mwri-dl-row-main">' +
      '<span class="mwri-dl-quality">' + esc(source.quality) + '</span>' +
      audioBadge + screenerBadge + playingBadge +
      (source.title && source.title !== state.movieTitle
        ? '<span class="mwri-dl-row-sub">' + esc(source.title) + '</span>'
        : '') +
      '</div>' +
      '<div class="mwri-dl-row-actions">' +
      '<button type="button" class="mwri-dl-btn mwri-dl-btn-copy" data-dl-action="copy">' +
      '<span aria-hidden="true">📋</span> کپی لینک' +
      '</button>' +
      downloadAction +
      '</div>' +
      '</div>'
    );
  }

  function matchesQuery(source) {
    if (!state.query) return true;
    var haystack = (source.quality + ' ' + source.audio + ' ' + source.title + ' ' + source.url).toLowerCase();
    return haystack.indexOf(state.query) !== -1;
  }

  function renderList() {
    var list = el('mwri-dl-list');
    if (!list) return;
    if (!state.rows.length) {
      setState('empty', 'لینکی برای دانلود پیدا نشد. کمی بعد دوباره تلاش کنید.');
      return;
    }
    var visible = [];
    var i;
    for (i = 0; i < state.rows.length; i++) {
      if (matchesQuery(state.rows[i])) visible.push(state.rows[i]);
    }
    if (!visible.length) {
      setState('empty', 'لینکی با این عبارت پیدا نشد. عبارت دیگری را امتحان کنید.');
      return;
    }
    var html = '';
    for (i = 0; i < visible.length; i++) html += rowHtml(visible[i]);
    list.innerHTML = html;
  }

  function renderHistory() {
    var box = el('mwri-dl-history');
    if (!box) return;
    var history = readHistory();
    if (!history.length) {
      box.innerHTML =
        '<div class="mwri-dl-state mwri-dl-history-empty">هنوز دانلودی شروع نکرده‌اید. با دکمهٔ «دانلود» فهرست بالا، اولین فایل را انتخاب کنید.</div>';
      return;
    }
    var html = '';
    var i;
    for (i = 0; i < history.length; i++) {
      var item = history[i];
      var meta = [];
      if (item.quality) meta.push(item.quality);
      if (item.audio) meta.push(item.audio);
      if (item.kind === 'native') meta.push('صف اپلیکیشن');
      var date = formatDate(item.at);
      if (date) meta.push(date);
      html +=
        '<div class="mwri-dl-history-item">' +
        '<div class="mwri-dl-history-main">' +
        '<span class="mwri-dl-history-title">' + esc(item.title || 'بدون عنوان') + '</span>' +
        '<span class="mwri-dl-history-meta">' + esc(meta.join(' • ')) + '</span>' +
        '</div>' +
        '<div class="mwri-dl-history-actions">' +
        '<button type="button" class="mwri-dl-btn mwri-dl-btn-copy" data-dl-history-action="copy" data-dl-url="' + esc(item.url) + '">کپی لینک</button>' +
        '<a class="mwri-dl-btn" data-dl-history-action="open" href="' + esc(item.url) + '" download rel="noopener noreferrer" target="_blank">دانلود دوباره</a>' +
        '</div>' +
        '</div>';
    }
    box.innerHTML = html;
  }

  function updateHistoryCount() {
    var count = readHistory().length;
    var badges = [el('mwri-dl-count'), el('mwri-dl-count-inline')];
    var i;
    for (i = 0; i < badges.length; i++) {
      var badge = badges[i];
      if (!badge) continue;
      badge.textContent = count ? String(count) : '';
      if (count) badge.removeAttribute('hidden');
      else badge.setAttribute('hidden', 'hidden');
    }
  }

  function renderSubtitle() {
    var box = el('mwri-dl-subtitle');
    if (!box) return;
    var title = state.movieTitle || 'این عنوان';
    var count = state.rows.length;
    if (!count) {
      box.textContent = 'برای «' + title + '» هنوز لینکی ثبت نشده است.';
      return;
    }
    box.textContent = 'همهٔ کیفیت‌های دانلود «' + title + '» — ' + count + ' لینک';
  }

  function render() {
    renderSubtitle();
    renderList();
    updateSwapNote();
  }

  function updateSwapNote() {
    var note = el('mwri-dl-native-note');
    if (!note) return;
    if (isNative()) {
      note.textContent = 'دانلودها به صف دانلود اپلیکیشن موری‌فلیکس اضافه می‌شوند و در پس‌زمینه ادامه پیدا می‌کنند.';
      note.removeAttribute('hidden');
    } else {
      note.setAttribute('hidden', 'hidden');
    }
  }

  /* ------------------------------------------------------------------- open */

  function stopPolling() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
    state.pollLeft = 0;
  }

  function applyContext(context) {
    state.movie = context.movie || null;
    state.movieTitle = context.title || '';
    state.rows = context.sources || [];
  }

  function renderWhenReady() {
    applyContext(collectPageContext());
    if (state.rows.length) {
      stopPolling();
      render();
      return true;
    }
    return false;
  }

  function startPolling() {
    stopPolling();
    state.pollLeft = POLL_TRIES;
    setState('loading', '');
    state.pollTimer = setInterval(function () {
      state.pollLeft -= 1;
      if (renderWhenReady() || state.pollLeft <= 0) {
        stopPolling();
        if (!state.rows.length) {
          setState('empty', 'برای این عنوان هیچ لینک دانلودی روی سرور ثبت نشده است. کمی بعد دوباره تلاش کنید یا نسخهٔ دیگری را از فهرست کیفیت‌ها انتخاب کنید.');
          renderSubtitle();
        }
      }
    }, POLL_MS);
  }

  function openModal(options) {
    var opts = options || {};
    // The app's own floating pill must never compete with this UI; the guard is
    // idempotent, so calling it on every open also covers a bridge that finished
    // installing after our first bind().
    hideNativeFab();
    // Inside the app there is exactly one download surface: the native manager.
    if (opts.forceWeb !== true && delegateToNative(opts)) return true;
    var modal = el('mwri-dl-modal');
    if (!modal) return false;

    var context;
    if (opts.movie || opts.sources) {
      var title = currentTitle(opts.movie) || collapse(opts.movie && opts.movie.title) || 'این عنوان';
      // Publish before normalising: normalizeSource() reads the active movie for
      // the id that goes to the native queue.
      state.movie = opts.movie || null;
      state.movieTitle = title;
      context = { movie: opts.movie || null, title: title, sources: [] };
      var provided = opts.sources || [];
      var out = [];
      var seen = {};
      var i;
      for (i = 0; i < provided.length; i++) {
        var normalized = normalizeSource(provided[i], title);
        if (normalized && opts.currentUrl && normalized.url === opts.currentUrl) normalized.playing = true;
        addUnique(out, seen, normalized);
      }
      context.sources = sortSources(out);
    } else {
      var player = collectPlayerContext();
      context = player || collectPageContext();
    }

    applyContext(context);
    state.query = '';
    state.clearArmed = false;

    var search = el('mwri-dl-search');
    if (search) {
      search.value = '';
      if (state.rows.length > 12) search.removeAttribute('hidden');
      else search.setAttribute('hidden', 'hidden');
    }
    resetClearButton();

    modal.classList.add('active');
    modal.setAttribute('aria-hidden', 'false');
    var playerModal = el('video-player-modal');
    var overPlayer = !!(playerModal && playerModal.classList.contains('active'));
    if (!overPlayer) {
      document.body.classList.add('modal-open');
    } else {
      // Opened from the player: a full-screen sheet over a playing video is
      // confusing (audio with no picture), so pause it. It is not resumed
      // automatically — the user presses play when they are done.
      try {
        if (window.mxPlayer && window.mxPlayer.video && !window.mxPlayer.video.paused) {
          window.mxPlayer.video.pause();
        }
      } catch (e) {}
    }

    renderHistory();
    updateHistoryCount();

    if (state.rows.length) {
      stopPolling();
      render();
    } else if (opts.movie || opts.sources) {
      setState('empty', 'برای این عنوان هیچ لینک دانلودی پیدا نشد.');
      renderSubtitle();
    } else {
      startPolling();
    }

    if (opts.focus === 'history') {
      var historyBox = el('mwri-dl-history');
      if (historyBox && historyBox.scrollIntoView) historyBox.scrollIntoView({ block: 'start' });
    }
    return true;
  }

  function closeModal() {
    var modal = el('mwri-dl-modal');
    if (!modal || !modal.classList.contains('active')) return;
    stopPolling();
    modal.classList.remove('active');
    modal.setAttribute('aria-hidden', 'true');
    var playerModal = el('video-player-modal');
    if (!playerModal || !playerModal.classList.contains('active')) {
      document.body.classList.remove('modal-open');
    }
  }

  function resetClearButton() {
    var btn = el('mwri-dl-clear');
    if (!btn) return;
    clearTimeout(state.clearTimer);
    state.clearArmed = false;
    btn.textContent = 'پاک کردن تاریخچه';
    btn.classList.remove('armed');
  }

  /* ----------------------------------------------------------------- clicks */

  function findSource(url) {
    var i;
    for (i = 0; i < state.rows.length; i++) {
      if (state.rows[i].url === url) return state.rows[i];
    }
    return null;
  }

  function startDownload(source, button) {
    if (!source || !source.url) return;
    var queue = nativeQueue();
    if (queue) {
      var payload = {
        url: source.url,
        title: source.title || state.movieTitle || 'MwriFlix',
        movieId: str(source.movieId || (state.movie && state.movie.id) || ''),
        quality: source.quality
      };
      var markQueued = function () {
        pushHistory({
          url: source.url,
          title: payload.title,
          quality: source.quality,
          audio: source.audio,
          movieId: payload.movieId,
          kind: 'native'
        });
        toast('«' + (payload.title || 'فایل') + '» به صف دانلود اپلیکیشن اضافه شد.');
        if (button && button.tagName === 'BUTTON') {
          var restore = button.innerHTML;
          button.textContent = 'در صف دانلود ✓';
          button.disabled = true;
          setTimeout(function () {
            button.innerHTML = restore;
            button.disabled = false;
          }, 4000);
        }
      };
      try {
        var result = queue.enqueue(payload);
        if (result && typeof result.then === 'function') {
          result.then(markQueued, function () {
            toast('افزودن به صف دانلود اپلیکیشن ممکن نشد؛ دانلود در مرورگر آغاز می‌شود.');
            openInBrowser(source);
          });
        } else {
          markQueued();
        }
      } catch (e) {
        toast('افزودن به صف دانلود اپلیکیشن ممکن نشد؛ دانلود در مرورگر آغاز می‌شود.');
        openInBrowser(source);
      }
      return;
    }
    // Website: the anchor rendered by rowHtml() performs the download itself.
  }

  /** Last resort (native queue refused): open the file in a new tab. */
  function openInBrowser(source) {
    pushHistory({
      url: source.url,
      title: source.title || state.movieTitle || '',
      quality: source.quality,
      audio: source.audio,
      movieId: str(source.movieId || (state.movie && state.movie.id) || ''),
      kind: 'web'
    });
    try {
      var win = window.open(source.url, '_blank', 'noopener,noreferrer');
      if (win && win.focus) win.focus();
    } catch (e) {
      window.location.href = source.url;
    }
  }

  function handleListClick(event) {
    var node = event.target;
    while (node && node !== event.currentTarget) {
      if (node.getAttribute && node.getAttribute('data-dl-action')) break;
      node = node.parentNode;
    }
    if (!node || node === event.currentTarget) return;
    var action = node.getAttribute('data-dl-action');
    var row = node.closest ? node.closest('.mwri-dl-row') : null;
    var url = row ? row.getAttribute('data-dl-url') : '';
    var source = findSource(url);
    if (!source) return;

    if (action === 'copy') {
      event.preventDefault();
      copyText(source.url, 'لینک دانلود کپی شد. می‌توانید آن را در VLC یا دانلود‌منیجر وارد کنید.');
      return;
    }
    if (action === 'download') {
      if (nativeQueue()) {
        event.preventDefault();
        startDownload(source, node);
        return;
      }
      // Website: the anchor itself performs the download (download + target=_blank
      // + rel="noopener noreferrer"); inside the app the native bridge would also
      // intercept it, which is why the app renders a <button> instead.
      pushHistory({
        url: source.url,
        title: source.title || state.movieTitle || '',
        quality: source.quality,
        audio: source.audio,
        movieId: str(source.movieId || (state.movie && state.movie.id) || ''),
        kind: 'web'
      });
    }
  }

  function handleHistoryClick(event) {
    var node = event.target;
    while (node && node !== event.currentTarget) {
      if (node.getAttribute && node.getAttribute('data-dl-history-action')) break;
      node = node.parentNode;
    }
    if (!node || node === event.currentTarget) return;
    if (node.getAttribute('data-dl-history-action') === 'copy') {
      event.preventDefault();
      copyText(node.getAttribute('data-dl-url'), 'لینک دانلود کپی شد.');
    }
  }

  function handleClearClick(event) {
    event.preventDefault();
    var btn = el('mwri-dl-clear');
    if (!btn) return;
    if (!state.clearArmed) {
      // No window.confirm(): the Capacitor WebView ignores dialogs, so a
      // confirmed clear could never run inside the app.
      state.clearArmed = true;
      btn.classList.add('armed');
      btn.textContent = 'مطمئنید؟ برای پاک کردن دوباره بزنید';
      clearTimeout(state.clearTimer);
      state.clearTimer = setTimeout(resetClearButton, CLEAR_ARM_MS);
      return;
    }
    resetClearButton();
    clearHistory();
    toast('تاریخچهٔ دانلود پاک شد.');
  }

  function onKeydown(event) {
    var modal = el('mwri-dl-modal');
    if (!modal || !modal.classList.contains('active')) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeModal();
      return;
    }
    // The player listens for space/arrows on document; while this modal is up
    // they belong to the modal (typing in the search box, scrolling).
    event.stopPropagation();
  }

  /* ------------------------------------------------------------------- init */

  function bind() {
    if (state.bound) return;
    state.bound = true;

    var openBtn = el('mwri-dl-open-btn');
    if (openBtn) {
      openBtn.addEventListener('click', function (event) {
        event.preventDefault();
        openModal({});
      });
    }
    var historyBtn = el('mwri-dl-history-btn');
    if (historyBtn) {
      historyBtn.addEventListener('click', function (event) {
        event.preventDefault();
        openModal({ focus: 'history' });
      });
    }
    var playerBtn = el('mx-dl-btn');
    if (playerBtn) {
      playerBtn.addEventListener('click', function (event) {
        event.preventDefault();
        event.stopPropagation();
        openForPlayer();
      });
    }
    var closeBtn = el('mwri-dl-close-btn');
    if (closeBtn) {
      closeBtn.addEventListener('click', function (event) {
        event.preventDefault();
        closeModal();
      });
    }
    var modal = el('mwri-dl-modal');
    if (modal) {
      modal.addEventListener('click', function (event) {
        if (event.target === modal) closeModal();
      });
    }
    // Capture phase on document: the player's Escape/space handler is a bubble
    // listener on document, so stopping propagation here keeps the modal's keys
    // from also pausing or seeking the video behind it.
    document.addEventListener('keydown', onKeydown, true);
    var list = el('mwri-dl-list');
    if (list) list.addEventListener('click', handleListClick);
    var historyBox = el('mwri-dl-history');
    if (historyBox) historyBox.addEventListener('click', handleHistoryClick);
    var clearBtn = el('mwri-dl-clear');
    if (clearBtn) clearBtn.addEventListener('click', handleClearClick);
    var search = el('mwri-dl-search');
    if (search) {
      search.addEventListener('input', function () {
        state.query = collapse(search.value).toLowerCase();
        renderList();
      });
    }
    updateHistoryCount();
    updateSwapNote();
    hideNativeFab();
    // A download started from the player/app may finish later; keep the badge fresh.
    document.addEventListener('mwri:downloadqueued', function () {
      updateHistoryCount();
    });
    // The native bridge resolves its readiness asynchronously (poll for up to 4s
    // at document start). Re-check once it settles so the pill is removed and the
    // buttons below switch to the native hand-off in the app.
    try {
      if (window.MwriNativeReady && typeof window.MwriNativeReady.then === 'function') {
        window.MwriNativeReady.then(function () {
          hideNativeFab();
          updateSwapNote();
        });
      }
    } catch (e) {}
    var onNativeReady = function () {
      hideNativeFab();
      updateSwapNote();
    };
    try {
      window.addEventListener('mwrinativeready', onNativeReady, false);
    } catch (e) {}
  }

  function openForPlayer() {
    if (delegateToNative()) return true;
    var context = collectPlayerContext();
    if (!context) return openModal({});
    return openModal({ movie: context.movie, sources: context.sources });
  }

  window.mwriDownloads = {
    open: openModal,
    openForPlayer: openForPlayer,
    close: closeModal,
    history: readHistory,
    clearHistory: clearHistory,
    /** @private — used by the harness and by any in-page "download started" hook. */
    _pushHistory: pushHistory
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bind);
  } else {
    bind();
  }
})();
