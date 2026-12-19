// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * MwriFlix — playback diagnostics & honest error labelling.
 *
 * Why this exists:
 * The built-in banner blames MKV for every playback failure. In practice the
 * dominant cause is different: the media origins only answer Iranian IPs, so
 * `/api/stream` reaches them through the Worker's Iranian relay. When that relay
 * is down (or the origin hangs) `/api/stream` answers 502 with the origin's own
 * Persian message, and a relay that is simply slow on the first byte can time
 * out too. `/api/stream` also needs a logged-in session and answers 401
 * (Persian JSON) otherwise.
 *
 * This file does not try to make unsupported files play. It inspects the request
 * the player actually made and relabels the banner with the real reason plus the
 * actions that can work (log in / retry when the relay is down / download the
 * file / watch it in the app).
 *
 * Fixed 1405/09: this used to HEAD `player.currentSource`, i.e. the raw catalog
 * URL. Every catalog URL is `http://<iran-only host>`, so from an https page that
 * request is either mixed content (MIXED) or a cross-origin CORS failure
 * (NETWORK): the UNREACHABLE case this file was written for could never be
 * reached. It now probes the same same-origin `/api/stream?url=…` request the
 * <video> element used (Range: bytes=0-1, response body aborted), so the proxy's
 * status code and Persian error body are what get reported.
 *
 * Loaded after player.min.js and app.min.js; patches window.mxPlayer.onError.
 */
(function () {
  'use strict';

  // Landing page for the Android app (uses the site itself when the page exists).
  var APP_LANDING = '/app';

  // One probe per source per few seconds: the video 'error' event fires twice
  // (proxy attempt + direct fallback) for a single failure.
  var PROBE_CACHE_MS = 4000;
  // A dead media origin can leave /api/stream waiting on the upstream fetch for
  // ~30s; the banner must not stay on "line broken" that long.
  var PROBE_TIMEOUT_MS = 6000;
  var probeCache = {};

  function ready(fn) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', fn, false);
    } else {
      fn();
    }
  }

  function isMixedContent(url) {
    return window.location.protocol === 'https:' && /^http:\/\//i.test(url || '');
  }

  function shortMessage(text) {
    if (!text) return '';
    var value = String(text).replace(/\s+/g, ' ').trim();
    if (!value) return '';
    return value.length > 160 ? value.slice(0, 160) + '…' : value;
  }

  /**
   * Extract a *useful* sentence from an error body: the JSON `{error}` message,
   * otherwise the body with HTML tags stripped. Non-Persian noise (Cloudflare
   * "error code: 1016", an nginx 403 page) is dropped rather than pasted into a
   * Persian banner.
   */
  function messageFromBody(body) {
    var raw = String(body || '');
    if (!raw) return '';

    var text = '';
    try {
      var parsed = JSON.parse(raw);
      if (parsed && typeof parsed.error === 'string') text = parsed.error;
    } catch (e) {}
    if (!text) {
      text = raw.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ');
    }
    text = shortMessage(text);
    return /[\u0600-\u06FF]/.test(text) ? text : '';
  }

  /** The source URL as the player received it (raw catalog URL, http://…). */
  function playerSource(player) {
    var src = (player && player.currentSource) || '';
    if (src) return String(src);
    var video = player && player.video;
    var current = (video && video.src) || '';
    return /^blob:/i.test(current) ? '' : current;
  }

  /**
   * Same-origin URL for the stream request the <video> element made.
   * js/player.js passes the session as `?token=` because the media element cannot
   * send an Authorization header; repeating that here keeps the probe's auth
   * identical to the playback attempt.
   */
  function streamProbeUrl(source) {
    if (!/^https?:\/\//i.test(source || '')) return '';
    var token = '';
    try {
      token = (window.authManager && window.authManager.sessionToken) || '';
    } catch (e) {}
    var url = '/api/stream?url=' + encodeURIComponent(source);
    return token ? url + '&token=' + encodeURIComponent(token) : url;
  }

  function categorize(status, contentType, body) {
    var raw = String(body || '').replace(/\s+/g, ' ').trim();

    if (status === 401) return { code: 'LOGIN', detail: messageFromBody(body) };
    // The server's subscription gate: the free period is over and the user has
    // no active subscription. The body carries the Persian explanation.
    if (status === 402) return { code: 'SUBSCRIPTION', detail: messageFromBody(body) };
    if (status === 429) return { code: 'RATELIMIT', detail: messageFromBody(body) };
    // Our own guard answers plain text "Access Denied: …" (hotlink / host not on
    // the media whitelist). An origin's own 403 (nginx) is forwarded with the media
    // Content-Type and is really the reachability problem, so it is not BLOCKED.
    if (status === 403 && /^access denied/i.test(raw)) return { code: 'BLOCKED', detail: messageFromBody(body) };
    if (status >= 200 && status < 300) {
      if (contentType.indexOf('matroska') !== -1) return { code: 'MKV', detail: contentType };
      return { code: 'CODEC', detail: contentType || 'HTTP ' + status };
    }
    // Everything else is the Iranian relay/origin failing behind the proxy: our 502
    // JSON, the origin's nginx 403, or Cloudflare's 522/530 pages.
    return { code: 'UNREACHABLE', detail: messageFromBody(body) };
  }

  /**
   * Resolves to one of:
   *   LOGIN        – /api/stream answered 401: no session (player needs a login)
   *   SUBSCRIPTION – /api/stream answered 402: free period over, no active plan
   *   RATELIMIT    – /api/stream answered 429: per-IP stream budget hit
   *   BLOCKED      – /api/stream answered 403: host/hotlink guard refused it
   *   UNREACHABLE  – the proxy answered an error (502 = relay/origin unreachable)
   *   MKV          – reachable, but served as Matroska
   *   CODEC        – reachable and playable in theory, browser refused the codec
   *   MIXED        – http:// source on an https:// page the browser blocks
   *   NETWORK      – the probe request itself failed
   *   UNKNOWN      – nothing to inspect
   */
  function diagnose(source, videoErrorCode) {
    // MEDIA_ERR_DECODE: the source was fine, the browser failed mid-decode.
    if (videoErrorCode === 3) return Promise.resolve({ code: 'CODEC', detail: '' });

    var probeUrl = streamProbeUrl(source);
    if (probeUrl) return probeStream(probeUrl);

    if (isMixedContent(source)) return Promise.resolve({ code: 'MIXED', detail: '' });
    if (!source) return Promise.resolve({ code: 'UNKNOWN', detail: '' });
    return Promise.resolve({ code: 'NETWORK', detail: shortMessage(source) });
  }

  /**
   * GET (not HEAD): a HEAD response never carries a body, and the interesting part
   * of a failing answer is the message. `Range: bytes=0-1` keeps a *working* media
   * request to two bytes and the body of a successful response is aborted at once.
   * A 6s timeout covers the case where the relay/origin hangs the Worker's subrequest.
   */
  function probeStream(probeUrl) {
    var now = Date.now();
    var hit = probeCache[probeUrl];
    if (hit && now - hit.at < PROBE_CACHE_MS) return hit.promise;

    var controller = null;
    var timedOut = false;
    try {
      if (typeof AbortController === 'function') controller = new AbortController();
    } catch (e) {}

    var timer = setTimeout(function () {
      timedOut = true;
      if (controller) {
        try { controller.abort(); } catch (e) {}
      }
    }, PROBE_TIMEOUT_MS);

    var promise = fetch(probeUrl, {
      method: 'GET',
      headers: { Range: 'bytes=0-1' },
      cache: 'no-store',
      credentials: 'same-origin',
      signal: controller ? controller.signal : undefined
    })
      .then(function (res) {
        clearTimeout(timer);
        var contentType = (res.headers.get('content-type') || '').toLowerCase();
        if (res.status >= 200 && res.status < 300) {
          if (controller) {
            try { controller.abort(); } catch (e) {} // never download the actual media
          }
          return categorize(res.status, contentType, '');
        }
        return res.text().then(
          function (body) {
            return categorize(res.status, contentType, body);
          },
          function () {
            return categorize(res.status, contentType, '');
          }
        );
      })
      .catch(function (err) {
        clearTimeout(timer);
        // Aborted by our own timeout: the Worker is stuck on the Iranian relay/origin.
        if (timedOut || (err && err.name === 'AbortError')) return { code: 'UNREACHABLE', detail: '' };
        return { code: 'NETWORK', detail: (err && err.message) || '' };
      });

    probeCache[probeUrl] = { at: now, promise: promise };
    // The cache exists to dedupe the double `error` event of one failure; a long
    // session across many titles would otherwise keep an entry per URL forever.
    if (Object.keys(probeCache).length > 40) probeCache = {};
    return promise;
  }

  var TEXTS = {
    LOGIN: {
      title: '⚠️ برای تماشای آنلاین باید وارد حساب کاربری خود شوید',
      body: function () {
        return 'پخش آنلاین فقط برای کاربران وارد‌شده فعال است. وارد حساب خود شوید و دوباره دکمهٔ پخش را بزنید؛ همین فایل از طریق «دانلود مستقیم» هم برای شما در دسترس است.';
      }
    },
    RATELIMIT: {
      title: '⚠️ تعداد درخواست‌های پخش زیاد شد',
      body: function () {
        return 'برای محافظت از سرور، تعداد درخواست‌های پخش در هر دقیقه محدود است. چند لحظه صبر کنید و دوباره تلاش کنید.';
      }
    },
    SUBSCRIPTION: {
      title: '⚠️ اشتراک فعال لازم است',
      body: function (detail) {
        return detail || 'برای تماشای آنلاین اشتراک فعال لازم است.';
      }
    },
    BLOCKED: {
      title: '⚠️ پخش آنلاین این منبع مجاز نیست',
      body: function (detail) {
        return (
          'سرور سایت اجازهٔ پخش آنلاین این فایل را نمی‌دهد' +
          (detail ? ' (' + detail + ')' : '') +
          '. فایل را دانلود کنید یا در اپلیکیشن موری‌فلیکس تماشا کنید.'
        );
      }
    },
    UNREACHABLE: {
      title: '⚠️ رلهٔ ایران در این لحظه جواب نداد',
      body: function (detail) {
        return (
          'سرور میزبان این فیلم فقط به IP ایران پاسخ می‌دهد؛ رلهٔ ایران در این لحظه جواب نداد. ' +
          'چند لحظه بعد دوباره امتحان کنید یا از اپلیکیشن موری‌فلیکس استفاده کنید.' +
          (detail ? ' پاسخ سرور: «' + detail + '»' : '') +
          ' فایل برای شما در دسترس است: آن را دانلود کنید یا در اپ تماشا کنید.'
        );
      }
    },
    MIXED: {
      title: '⚠️ مرورگر پخش مستقیم این فایل را مسدود کرده است',
      body: function () {
        return 'این منبع روی HTTP سرو می‌شود و مرورگرها اجازهٔ بارگذاری محتوای ناامن در صفحهٔ امن (HTTPS) را نمی‌دهند. برای تماشای بدون مشکل از اپلیکیشن استفاده کنید یا فایل را دانلود کنید.';
      }
    },
    MKV: {
      title: '⚠️ فرمت MKV در مرورگر پشتیبانی نمی‌شود',
      body: function () {
        return 'فایل سالم است، ولی مرورگرها این کانتینر را پخش نمی‌کنند. در اپلیکیشن موری‌فلیکس همین فایل با کیفیت کامل و بدون تبدیل پخش می‌شود.';
      }
    },
    CODEC: {
      title: '⚠️ کدک این فایل در مرورگر پشتیبانی نمی‌شود',
      body: function (detail) {
        return (
          'کدک ویدئو یا صدای این فایل (مثلاً HEVC یا AC-3) در مرورگر قابل پخش نیست.' +
          (detail ? ' نوع فایل: ' + detail : '') +
          ' در اپلیکیشن به‌صورت بومی پخش می‌شود.'
        );
      }
    },
    NETWORK: {
      title: '⚠️ اتصال به منبع قطع شد',
      body: function (detail) {
        return 'درخواست به منبع پخش ناموفق بود' + (detail ? ' (' + detail + ')' : '') + '. اتصال اینترنت را بررسی کنید و دوباره تلاش کنید.';
      }
    },
    UNKNOWN: {
      title: '⚠️ خطا در پخش',
      body: function () {
        return 'منبع پخش مشخص نشد. صفحه را بازخوانی کنید یا فایل را دانلود کنید.';
      }
    }
  };

  function addAppCta() {
    var wrap = document.getElementById('mx-error-actions-wrap');
    if (!wrap || wrap.querySelector('[data-mwri-app-cta]')) return;
    var link = document.createElement('a');
    link.href = APP_LANDING;
    link.className = 'btn-primary';
    link.setAttribute('data-mwri-app-cta', '1');
    link.style.cssText = 'font-size: .8rem; padding: .4rem 1rem; text-decoration: none;';
    link.textContent = '📲 نصب اپلیکیشن و پخش بدون مشکل';
    wrap.insertBefore(link, wrap.firstChild);
  }

  /**
   * «تلاش دوباره» is rendered hidden by player.js showErrorBanner() and revealed
   * only for UNREACHABLE: a broken file / missing login is not helped by asking
   * the relay again. When shown it goes first, ahead of the app CTA that
   * addAppCta() inserts at the front of the same row.
   */
  function setRetryVisible(visible) {
    var retryBtn = document.getElementById('mx-error-retry-btn');
    if (!retryBtn) return;
    retryBtn.style.display = visible ? 'inline-flex' : 'none';
    if (!visible) return;
    var wrap = document.getElementById('mx-error-actions-wrap');
    if (wrap && wrap.firstChild !== retryBtn) wrap.insertBefore(retryBtn, wrap.firstChild);
  }

  function applyLabel(info) {
    var banner = document.getElementById('mx-error-banner');
    if (!banner) return;

    var text = TEXTS[info.code] || TEXTS.UNKNOWN;
    var titleEl = banner.querySelector('div');
    var bodyEl = banner.querySelector('p');

    if (titleEl) titleEl.textContent = text.title;
    if (bodyEl) bodyEl.textContent = text.body(info.detail);

    if (info.code !== 'NETWORK') addAppCta();
    setRetryVisible(info.code === 'UNREACHABLE');
  }

  /**
   * Shown for the few seconds the probe needs (a dead Iranian origin can hold the
   * Worker's subrequest for ~6s). Without it the banner kept the player's default
   * "this file is MKV" claim, which is wrong for the dominant cause and makes the
   * user look for a codec problem that does not exist.
   */
  function applyPendingLabel() {
    var banner = document.getElementById('mx-error-banner');
    if (!banner) return;
    var titleEl = banner.querySelector('div');
    var bodyEl = banner.querySelector('p');
    if (titleEl) titleEl.textContent = '⚠️ پخش آنلاین این فایل ممکن نشد';
    if (bodyEl) bodyEl.textContent = 'در حال بررسی علت با سرور سایت… چند لحظه صبر کنید.';
    setRetryVisible(false);
  }

  function patchPlayer() {
    var player = window.mxPlayer;
    if (!player || typeof player.onError !== 'function') return false;
    if (player.__mwriDiagnosticsPatched) return true;
    player.__mwriDiagnosticsPatched = true;

    var originalOnError = player.onError.bind(player);

    player.onError = function (event) {
      try {
        originalOnError(event);
      } catch (e) {
        /* the original banner is best-effort */
      }

      // A late 'error' after the player closed must not fire a probe (or relabel).
      if (typeof player.isOpen === 'function' && !player.isOpen()) return;
      // Immediate web MKV banner: the teardown of a previous stream is not a
      // failure to probe; /api/stream was never requested.
      if (player.suppressErrorEvents) return;

      var video = player.video;
      var errCode = 0;
      try {
        errCode = (video && video.error && video.error.code) || 0;
      } catch (e) {}

      // Replace the player's codec guess immediately; the probe result (Persian
      // reason + working actions) lands a few seconds later.
      applyPendingLabel();

      diagnose(playerSource(player), errCode)
        .then(applyLabel)
        .catch(function () {});
    };

    return true;
  }

  // player.js uses this for the immediate "MKV cannot play in a browser" banner
  // (no /api/stream attempt), so the user gets the same honest Persian label and
  // actions as the old post-failure path. Exposed read-only for diagnostics/tests.
  window.MwriPlayerCompat = {
    applyLabel: applyLabel,
    setRetryVisible: setRetryVisible,
    categorize: categorize
  };

  ready(function () {
    if (patchPlayer()) return;
    // player.min.js creates window.mxPlayer on load; retry briefly if the order changes.
    var attempts = 0;
    var timer = setInterval(function () {
      attempts += 1;
      if (patchPlayer() || attempts > 10) clearInterval(timer);
    }, 300);
  });
})();
