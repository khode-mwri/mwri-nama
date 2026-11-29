/**
 * MwriFlix — playback diagnostics & honest error labelling.
 *
 * Why this exists:
 * The built-in banner blames MKV for every playback failure. In practice the
 * dominant cause is different: the media origins only answer Iranian IPs, while
 * the Cloudflare Worker that proxies them runs outside Iran, so `/api/stream`
 * answers 502 with the origin's own Persian message. The browser also refuses
 * http:// media on an https:// page (mixed content). Telling the user "MKV"
 * in those cases sends them to a dead end.
 *
 * This file does not try to make unsupported files play. It inspects the failing
 * source and relabels the banner with the real reason plus the one action that
 * actually works (download the file / watch it in the app).
 *
 * Loaded after player.min.js and app.min.js; patches window.mxPlayer.onError.
 */
(function () {
  'use strict';

  // Landing page for the Android app (uses the site itself when the page exists).
  var APP_LANDING = '/app';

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
   * Resolves to one of:
   *   MIXED        – http:// source on an https:// page (browser blocks it)
   *   UNREACHABLE  – the proxy/origin answered with an error status
   *   MKV          – reachable, but served as Matroska
   *   CODEC        – reachable and playable in theory, browser refused the codec
   *   NETWORK      – the request itself failed
   *   UNKNOWN      – nothing to inspect
   */
  function diagnose(source) {
    if (!source) return Promise.resolve({ code: 'UNKNOWN', detail: '' });

    if (isMixedContent(source)) {
      return Promise.resolve({ code: 'MIXED', detail: '' });
    }

    return fetch(source, { method: 'HEAD', cache: 'no-store', credentials: 'same-origin' })
      .then(function (res) {
        if (res.ok) {
          var contentType = (res.headers.get('content-type') || '').toLowerCase();
          if (contentType.indexOf('matroska') !== -1) {
            return { code: 'MKV', detail: contentType };
          }
          return { code: 'CODEC', detail: contentType || 'HTTP ' + res.status };
        }
        return res.text().then(
          function (body) {
            return { code: 'UNREACHABLE', detail: shortMessage(body) || 'HTTP ' + res.status };
          },
          function () {
            return { code: 'UNREACHABLE', detail: 'HTTP ' + res.status };
          }
        );
      })
      .catch(function (err) {
        return { code: 'NETWORK', detail: (err && err.message) || '' };
      });
  }

  var TEXTS = {
    UNREACHABLE: {
      title: '⚠️ این منبع از سرور سایت قابل دریافت نیست',
      body: function (detail) {
        return (
          'سرور میزبان این فیلم فقط از داخل ایران پاسخ می‌دهد و سایت (که روی Cloudflare اجرا می‌شود) به آن دسترسی ندارد.' +
          (detail ? ' پاسخ سرور: «' + detail + '»' : '') +
          ' فایل برای شما در دسترس است: آن را دانلود کنید یا در اپلیکیشن موری‌فلیکس تماشا کنید.'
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

  function applyLabel(info) {
    var banner = document.getElementById('mx-error-banner');
    if (!banner) return;

    var text = TEXTS[info.code] || TEXTS.UNKNOWN;
    var titleEl = banner.querySelector('div');
    var bodyEl = banner.querySelector('p');

    if (titleEl) titleEl.textContent = text.title;
    if (bodyEl) bodyEl.textContent = text.body(info.detail);

    if (info.code !== 'NETWORK') addAppCta();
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

      var source = player.currentSource || (player.video && player.video.src) || '';

      diagnose(source)
        .then(applyLabel)
        .catch(function () {});
    };

    return true;
  }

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
