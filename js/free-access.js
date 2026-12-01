/*!
 * mwri.app — temporary free access campaign, 1405/10/30 (ends 2027-01-20T23:59:59+03:30).
 * Total no-op once the window closes. ES5, no imports, no network, no console output.
 * Gate: app.js:3589 checkSubscriptionAccess -> auth.js:548 hasActiveSubscription.
 * Rows: app.js:2891 / app.js:3321 (.source-item), player.js:960 (.mx-sub-quality-item).
 */
(function () {
  'use strict';

  var FREE_UNTIL = 1800476999000; /* Date.UTC(2027, 0, 20, 20, 29, 59) = 30 Dey 1405 23:59:59 Tehran */
  var BANNER_TEXT = '🎁 تا ۳۰ دی، همهٔ فیلم‌ها و سریال‌ها برای همه رایگان است — بدون نیاز به اشتراک';
  var BADGE_TEXT = '🎥 نسخه پرده‌ای (کیفیت پایین)';
  var RELABEL_TEXT = '🎁 رایگان تا ۳۰ دی';
  var DISMISS_KEY = 'mwri_free_access_dismissed_1405_10_30';
  /* Token set mirrors the backend (src/utils/helpers.js SCREENER_TOKENS) and js/app.js
     detectSourceQuality: dvdscr|hdts|screener|cam|ts|tc|scr. `hc` is hardcoded subs (a clean
     release), NOT a screener, so it must not produce a «کیفیت پایین» badge. */
  var SCREENER_RE = /(^|[._\-\s(])(dvdscr|hdts|screener|cam|ts|tc|scr)([._\-\s)]|$)/i;
  var PERSIAN_RE = /پرده/;
  var ROWS = '.source-item, .mx-sub-quality-item';
  var LINKS = 'a[href], [data-url]';

  /* z-index:95 above .mobile-bottom-nav(90, style.css:3188), below .modal-backdrop(1000, style.css:1659) */
  var CSS =
    '#mwri-free-bar{position:fixed;left:0;right:0;bottom:0;z-index:95;padding:6px 30px calc(6px + env(safe-area-inset-bottom));' +
    'direction:rtl;font-size:12px;font-weight:700;color:#fff;text-align:center;cursor:pointer;background:#0b0d12;' +
    'background-image:linear-gradient(90deg,#7a0a10,#E50914 52%,#7a0a10)}' +
    '#mwri-free-bar .mwri-free-bar-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
    '#mwri-free-bar .mwri-free-bar-close{position:absolute;left:4px;top:50%;transform:translateY(-50%);width:22px;height:22px;' +
    'padding:0;border:0;border-radius:50%;background:rgba(0,0,0,.3);color:#fff;font-size:11px;line-height:1;cursor:pointer}' +
    '@media(max-width:768px){#mwri-free-bar{bottom:64px}}' + /* clear the 64px mobile bottom nav */
    /* narrow phones: the 77-code-point message never fits one line, so wrap it to two
       clamped lines instead of clipping the tail behind an ellipsis */
    '@media(max-width:480px){#mwri-free-bar .mwri-free-bar-text{white-space:normal;overflow:hidden;' +
    'text-overflow:clip;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;' +
    'line-height:1.5;max-height:3em}}' +
    '#mwri-free-bar .mwri-free-bar-text:focus-visible{outline:2px solid #fff;outline-offset:2px;border-radius:4px}' +
    '.mwri-screener-badge{display:inline-block;margin:0 6px;padding:1px 6px;border-radius:6px;font-size:11px;font-weight:700;' +
    'white-space:nowrap;color:#ffd9c7;background:rgba(229,9,20,.18);border:1px solid rgba(255,103,31,.6)}' +
    'body.mwri-free-active #sub-pay-online-btn,body.mwri-free-active #sub-checkout-actions,' +
    'body.mwri-free-active .sub-checkout-actions{display:none!important}';

  var barEl, styleEl, observer, scanTimer, unlockTimer, expiryTimer, tries = 0;
  var pH, pP, pO, oH, oP, oO; /* patch bookkeeping: hosts + originals */

  function isActive() { return Date.now() < FREE_UNTIL; }
  function $(sel) { return document.querySelectorAll(sel); }
  function id(sel) { return document.getElementById(sel); }

  window.MwriFreeAccess = { active: isActive(), until: FREE_UNTIL };
  if (!isActive()) return; /* campaign over → do nothing at all */

  /* 1. unlock */
  function wrapped(original) {
    return function () {
      if (!isActive()) return original.apply(this, arguments);
      var self = this || {};
      if (typeof self.isBlocked === 'function' && self.isBlocked()) return false; /* blocked stays blocked */
      var loggedIn = typeof self.isLoggedIn === 'function' ? self.isLoggedIn() : !!self.currentUser;
      return loggedIn ? true : original.apply(this, arguments);
    };
  }

  function tryPatch() {
    var am = window.authManager;
    if (!am || typeof am.hasActiveSubscription !== 'function') return false;
    /* patch the prototype: survives the site re-creating AuthManager instances */
    var proto = Object.getPrototypeOf ? Object.getPrototypeOf(am) : am.__proto__;
    if (proto && proto !== Object.prototype && pH !== proto &&
        Object.prototype.hasOwnProperty.call(proto, 'hasActiveSubscription')) {
      var original = proto.hasActiveSubscription;
      var patched = wrapped(original);
      try {
        proto.hasActiveSubscription = patched;
        pO = original;
        pP = patched;
        pH = proto;
      } catch (e) {} /* frozen prototype: fall through to the own-property path */
    }
    /* ... but the site may define the method as an own property instead */
    if (oH !== am && Object.prototype.hasOwnProperty.call(am, 'hasActiveSubscription')) {
      oO = am.hasActiveSubscription;
      oP = wrapped(oO);
      oH = am;
      try {
        Object.defineProperty(am, 'hasActiveSubscription', {
          configurable: true, enumerable: false, writable: true, value: oP
        });
      } catch (e) { am.hasActiveSubscription = oP; }
    }
    return true;
  }

  /* authManager appears asynchronously (auth.min.js) — poll up to 8s, patch once */
  function startUnlock() {
    if (tryPatch()) return;
    unlockTimer = window.setInterval(function () {
      tries++;
      if (tryPatch() || tries >= 80) {
        window.clearInterval(unlockTimer);
        unlockTimer = null;
      }
    }, 100);
  }

  /* 2. banner */
  function dismissed() {
    try { return window.localStorage && window.localStorage.getItem(DISMISS_KEY) === '1'; } catch (e) { return false; }
  }
  function removeBar() {
    if (barEl && barEl.parentNode) barEl.parentNode.removeChild(barEl);
    barEl = null;
  }
  /* movie list: index.html:294 #home-rows-container, index.html:320 #content-display-section */
  function scrollToMovies() {
    var targets = ['#home-rows-container', '#content-display-section', '.media-row-scroller'];
    for (var i = 0; i < targets.length; i++) {
      var el = document.querySelector(targets[i]);
      if (!el || !el.scrollIntoView) continue;
      try { el.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
      catch (e) { try { el.scrollIntoView(true); } catch (e2) {} }
      return;
    }
  }
  function buildBar() {
    if (!document.body || id('mwri-free-bar')) return;
    var bar = document.createElement('div');
    bar.id = 'mwri-free-bar';
    bar.className = 'mwri-free-bar';
    bar.setAttribute('role', 'status');
    var text = document.createElement('span');
    text.className = 'mwri-free-bar-text';
    text.textContent = BANNER_TEXT;
    /* the bar scrolls to the movie list on click; make that action keyboard reachable too
       (the bar itself stays role="status", so screen readers still announce the message) */
    text.setAttribute('role', 'button');
    text.setAttribute('tabindex', '0');
    text.setAttribute('aria-label', BANNER_TEXT + ' — نمایش فهرست فیلم‌ها');
    text.addEventListener('keydown', function (ev) {
      if (!ev) return;
      if (ev.key === 'Enter' || ev.key === ' ' || ev.key === 'Spacebar') {
        if (ev.preventDefault) ev.preventDefault();
        if (ev.stopPropagation) ev.stopPropagation();
        scrollToMovies();
      }
    });
    var close = document.createElement('button');
    close.type = 'button';
    close.className = 'mwri-free-bar-close';
    close.setAttribute('aria-label', 'بستن پیام');
    close.textContent = '✕';
    close.addEventListener('click', function (ev) {
      if (ev && ev.stopPropagation) ev.stopPropagation();
      try { if (window.localStorage) window.localStorage.setItem(DISMISS_KEY, '1'); } catch (e) {}
      removeBar();
    });
    bar.addEventListener('click', scrollToMovies);
    bar.appendChild(text);
    bar.appendChild(close);
    document.body.appendChild(bar);
    barEl = bar;
  }

  /* 3. paid CTAs */
  function relabel(el) {
    if (!el || el.getAttribute('data-mwri-free-cta')) return;
    el.setAttribute('data-mwri-free-orig', el.textContent || '');
    el.setAttribute('data-mwri-free-cta', '1');
    el.textContent = RELABEL_TEXT;
  }
  function hidePaidCtas() {
    /* index.html:810 #profile-buy-sub-btn, index.html:960 #sub-pay-online-btn */
    relabel(id('profile-buy-sub-btn'));
    relabel(id('sub-pay-online-btn'));
    var nodes = $('button, a, [role="button"]');
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (el.getAttribute('data-mwri-free-cta')) continue;
      var txt = String(el.textContent || '').replace(/\s+/g, ' ').trim();
      if (txt && txt.length <= 40 && /خرید\s*\/\s*تمدید\s*اشتراک|خرید اشتراک|تمدید اشتراک/.test(txt)) relabel(el);
    }
  }

  /* 4. screeners */
  function isScreener(v) { return SCREENER_RE.test(v) || PERSIAN_RE.test(v); }
  function marked(el) {
    for (var n = el; n && n.getAttribute; n = n.parentNode) {
      if (n.getAttribute('data-mwri-screener')) return true;
    }
    return false;
  }
  function makeBadge() {
    var b = document.createElement('span');
    b.className = 'mwri-screener-badge';
    b.setAttribute('data-mwri-screener-badge', '1');
    b.textContent = BADGE_TEXT;
    return b;
  }
  function attr(el, name) { return (el.getAttribute(name) || '') + ' '; }
  function badgeRow(el) {
    if (el.getAttribute('data-mwri-screener') || marked(el)) return;
    var probe = attr(el, 'data-url') + attr(el, 'href') + (el.textContent || '');
    if (!isScreener(probe)) {
      var l = el.querySelector ? el.querySelector('[data-url]') : null; /* rows keep the URL on their buttons */
      if (!l) return;
      if (!isScreener(attr(l, 'data-url') + attr(l, 'href'))) return;
    }
    var host = el.querySelector ? (el.querySelector('.source-label') || el.querySelector('div')) : null;
    (host || el).appendChild(makeBadge());
    el.setAttribute('data-mwri-screener', '1');
  }
  function badgeLink(el) {
    if (el.getAttribute('data-mwri-screener') || marked(el)) return;
    if (!isScreener(attr(el, 'href') + attr(el, 'data-url') + (el.textContent || ''))) return;
    if (el.parentNode && el.parentNode.insertBefore) el.parentNode.insertBefore(makeBadge(), el.nextSibling);
    else if (el.appendChild) el.appendChild(makeBadge());
    else return;
    el.setAttribute('data-mwri-screener', '1');
  }
  function scan() {
    var i, rows = $(ROWS);
    for (i = 0; i < rows.length; i++) badgeRow(rows[i]);
    var links = $(LINKS);
    for (i = 0; i < links.length; i++) badgeLink(links[i]);
  }
  function flush() {
    scanTimer = null;
    if (!isActive()) { cleanup(); return; }
    scan();
    hidePaidCtas();
  }
  function scheduleScan() {
    /* keep scanning even after the window closes: the next DOM update then triggers cleanup() */
    if (scanTimer) return;
    scanTimer = window.setTimeout(flush, 120);
  }
  /* #modal-sources-container (index.html:410) and #mx-sub-qualities-list (index.html:1356) are
     re-rendered with innerHTML, so observe document.body and rescan (debounced) */
  function startObserver() {
    if (!window.MutationObserver || !document.body) return;
    try {
      observer = new window.MutationObserver(function (records) {
        for (var i = 0; i < records.length; i++) {
          if (records[i].addedNodes && records[i].addedNodes.length) { scheduleScan(); return; }
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
    } catch (e) {}
  }

  /* 5. expiry */
  function cleanup() {
    if (isActive()) return;
    try {
      if (unlockTimer) window.clearInterval(unlockTimer);
      if (scanTimer) window.clearTimeout(scanTimer);
      if (expiryTimer) window.clearTimeout(expiryTimer);
      if (observer) observer.disconnect();
      removeBar();
      if (styleEl && styleEl.parentNode) styleEl.parentNode.removeChild(styleEl);
      var body = document.body;
      if (body) body.className = String(body.className || '').replace(/\bmwri-free-active\b/g, '');
      var badges = $('[data-mwri-screener-badge]');
      for (var i = 0; i < badges.length; i++) if (badges[i].parentNode) badges[i].parentNode.removeChild(badges[i]);
      var ctas = $('[data-mwri-free-cta]');
      for (var j = 0; j < ctas.length; j++) {
        var orig = ctas[j].getAttribute('data-mwri-free-orig');
        if (orig !== null) ctas[j].textContent = orig;
        ctas[j].removeAttribute('data-mwri-free-cta');
        ctas[j].removeAttribute('data-mwri-free-orig');
      }
      if (pH && pH.hasActiveSubscription === pP) pH.hasActiveSubscription = pO;
      if (oH && oH.hasActiveSubscription === oP) oH.hasActiveSubscription = oO;
    } catch (e) {}
    unlockTimer = scanTimer = expiryTimer = observer = styleEl = barEl = null;
    pH = pP = pO = oH = oP = oO = null;
    window.MwriFreeAccess.active = false;
  }

  /* A single setTimeout cannot reach 2027-01-20 from today (~50 days away, the cap is ~24.8
     days), so wake up in capped steps and re-arm until the window closes. */
  function scheduleExpiry() {
    var left = FREE_UNTIL - Date.now();
    if (left <= 0) { cleanup(); return; }
    expiryTimer = window.setTimeout(function () {
      expiryTimer = null;
      scheduleExpiry();
    }, Math.min(left + 1000, 6 * 60 * 60 * 1000));
  }

  /* boot */
  function init() {
    try {
      if (document.head && !id('mwri-free-css')) {
        var style = document.createElement('style');
        style.id = 'mwri-free-css';
        style.type = 'text/css';
        style.textContent = CSS;
        document.head.appendChild(style);
        styleEl = style;
      }
      var body = document.body;
      if (body) body.className = String(body.className || '') + ' mwri-free-active';
      if (!dismissed()) buildBar();
      hidePaidCtas();
      scan();
      startObserver();
      /* flip back the moment the window closes (chained timers: see scheduleExpiry) */
      scheduleExpiry();
    } catch (e) {}
  }

  startUnlock();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else window.setTimeout(init, 0);
})();
