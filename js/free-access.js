// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/*!
 * mwri.app — temporary free access campaign, 1405/10/30 (ends 2027-01-20T23:59:59+03:30).
 * Total no-op once the window closes. ES5, no imports, no network, no console output.
 * Gate: app.js:3589 checkSubscriptionAccess -> auth.js:548 hasActiveSubscription.
 * Rows: app.js:2891 / app.js:3321 (.source-item), player.js:960 (.mx-sub-quality-item).
 * Paid CTAs: app.js:745 (#profile-buy-sub-btn -> openSubscriptionModal),
 * app.js:786 (#sub-pay-online-btn -> handleOnlineSubscriptionPayment), app.js:765
 * (.sub-plan-card), app.js:771/776 (discount box), index.html:960-977 checkout actions.
 * The banner is session-aware: guests get the «ثبت‌نام کنید یا وارد شوید» variant whose
 * click opens the site login modal (app.js:603-606 #open-auth-btn), members keep the
 * campaign copy whose click scrolls to the movie list.
 */
(function () {
  'use strict';

  var FREE_UNTIL = 1800476999000; /* Date.UTC(2027, 0, 20, 20, 29, 59) = 30 Dey 1405 23:59:59 Tehran */
  var BANNER_TEXT = '🎁 تا ۳۰ دی، همهٔ فیلم‌ها و سریال‌ها برای همه رایگان است — بدون نیاز به اشتراک';
  /* shown instead of BANNER_TEXT while window.authManager reports nobody is signed in:
     playback is gated on isLoggedIn() (app.js:3652), so «برای همه رایگان» alone would lie */
  var GUEST_TEXT = '🎁 تا ۳۰ دی رایگان است — برای تماشا رایگان ثبت‌نام کنید یا وارد شوید';
  /* Persian toast for every paid control that is neutralised during the campaign */
  var TOAST_TEXT = 'در دورهٔ رایگان نیازی به خرید اشتراک نیست — تا ۳۰ دی همه‌چیز آزاد است';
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

  /* z-index:95 above .mobile-bottom-nav(90, style.css:3188), below .modal-backdrop(1000, style.css:1659).
     Compact single-line pill. On phones it floats 8px above the 66px bottom nav; the body gets
     .mwri-free-bar-visible (padding-bottom) so the footer can still scroll clear of the bar. */
  var CSS =
    '#mwri-free-bar{position:fixed;left:0;right:0;bottom:0;z-index:95;display:flex;align-items:center;gap:8px;min-height:44px;' +
    'padding:5px 14px calc(5px + env(safe-area-inset-bottom,0px));direction:rtl;font-size:12.5px;font-weight:600;line-height:1.5;' +
    'color:#fff;text-align:right;cursor:pointer;background:#160b10;background-image:linear-gradient(90deg,#5a0a10,#c90812 50%,#5a0a10)}' +
    '#mwri-free-bar .mwri-free-bar-text{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
    '#mwri-free-bar .mwri-free-bar-cta{display:none;align-items:center;justify-content:center;flex:0 0 auto;height:32px;padding:0 14px;' +
    'border:0;border-radius:999px;background:#fff;color:#b20710;font-family:inherit;font-size:12.5px;font-weight:800;line-height:1;' +
    'white-space:nowrap;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.25);touch-action:manipulation}' +
    '#mwri-free-bar[data-mwri-free-guest="1"] .mwri-free-bar-cta{display:inline-flex}' +
    '#mwri-free-bar .mwri-free-bar-close{flex:0 0 auto;width:36px;height:36px;padding:0;border:0;border-radius:50%;background:rgba(0,0,0,.32);' +
    'color:#fff;font-family:inherit;font-size:15px;line-height:1;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;' +
    'touch-action:manipulation;transition:transform .15s ease,background-color .15s ease}' +
    '#mwri-free-bar .mwri-free-bar-close:active{transform:scale(.94)}' +
    'body.mwri-free-bar-visible{padding-bottom:66px}' +
    '@media(hover:hover){#mwri-free-bar .mwri-free-bar-close:hover{background:rgba(255,255,255,.18)}}' +
    '@media(max-width:768px){' +
    '#mwri-free-bar{left:10px;right:10px;bottom:calc(74px + env(safe-area-inset-bottom,0px));min-height:46px;padding:6px 12px;border-radius:14px;' +
    'background:rgba(18,12,18,.96);background-image:linear-gradient(135deg,rgba(40,14,20,.98),rgba(15,13,20,.98));' +
    'border:1px solid rgba(229,9,20,.38);box-shadow:0 10px 28px rgba(0,0,0,.55),inset 0 1px 0 rgba(255,255,255,.05)}' +
    'body.mwri-free-bar-visible{padding-bottom:64px}' +
    '}' +
    '@media(max-width:360px){#mwri-free-bar{font-size:12px;padding:6px 10px}#mwri-free-bar .mwri-free-bar-cta{padding:0 11px}}' +
    '#mwri-free-bar .mwri-free-bar-text:focus-visible,#mwri-free-bar .mwri-free-bar-cta:focus-visible,#mwri-free-bar .mwri-free-bar-close:focus-visible{outline:2px solid #fff;outline-offset:2px;border-radius:6px}' +
    '.mwri-screener-badge{display:inline-block;margin:0 6px;padding:1px 6px;border-radius:6px;font-size:11px;font-weight:700;' +
    'white-space:nowrap;color:#ffd9c7;background:rgba(229,9,20,.18);border:1px solid rgba(255,103,31,.6)}' +
    'body.mwri-free-active #sub-pay-online-btn,body.mwri-free-active #sub-checkout-actions,' +
    'body.mwri-free-active .sub-checkout-actions{display:none!important}';

  var barEl, barText, styleEl, observer, scanTimer, unlockTimer, expiryTimer, tries = 0;
  var toastTimer, subWatch, intercepting = false;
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
    barText = null;
    if (document.body && document.body.classList) document.body.classList.remove('mwri-free-bar-visible');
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
  /* null while auth.min.js has not booted yet (index.html:1464 loads it before this file),
     otherwise the real session state; app.js gates playback on the same isLoggedIn() */
  function isLoggedIn() {
    var am = window.authManager;
    if (!am) return null;
    try {
      if (typeof am.isLoggedIn === 'function') return !!am.isLoggedIn();
      return !!am.currentUser;
    } catch (e) { return null; }
  }
  function guestMode() { return isLoggedIn() === false; }
  function isActiveModal(modalId) {
    var m = modalId ? id(modalId) : null;
    if (!m) return false;
    try { if (m.classList && m.classList.contains) return m.classList.contains('active'); } catch (e) {}
    return (' ' + String(m.className || '') + ' ').indexOf(' active ') > -1;
  }
  /* the site's own login opener: app.js:603-606 binds #open-auth-btn -> openAuthModal('login'),
     so clicking that button is exactly what a visitor gets from the header today. If app.js
     has not bound it yet (or the button was re-rendered), window.app.openAuthModal is the same
     entry point the header button calls; openAuthModal('signup') is what app.js:3653 uses for a
     «برای تماشا ... وارد شوید» prompt, but the login tab also offers «ثبت‌نام». */
  function openLogin() {
    var btn = id('open-auth-btn');
    if (btn && btn.click) {
      try { btn.click(); } catch (e) {}
      if (isActiveModal('auth-modal')) return;
    }
    var app = window.app;
    if (app && typeof app.openAuthModal === 'function') {
      try { app.openAuthModal('login'); } catch (e2) {}
    }
  }
  function barAction() {
    if (!isActive()) return;
    if (guestMode()) openLogin(); /* playback needs a session -> send guests to the login modal */
    else scrollToMovies();
  }
  function barLabel(guest) {
    return (guest ? GUEST_TEXT : BANNER_TEXT) + (guest ? ' — ورود یا ثبت‌نام' : ' — نمایش فهرست فیلم‌ها');
  }
  /* copy follows the session; called on build and on every `auth:change` (auth.js:143) so the
     text flips after login/logout without a reload */
  function syncBar() {
    if (!barEl || !barText) return;
    var guest = guestMode();
    barText.textContent = guest ? GUEST_TEXT : BANNER_TEXT;
    barText.setAttribute('aria-label', barLabel(guest));
    if (barEl.setAttribute) barEl.setAttribute('data-mwri-free-guest', guest ? '1' : '0');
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
    /* the bar scrolls to the movie list (members) or opens the login modal (guests); make
       that action keyboard reachable too (the bar itself stays role="status", so screen
       readers still announce the message) */
    text.setAttribute('role', 'button');
    text.setAttribute('tabindex', '0');
    text.setAttribute('aria-label', barLabel(false));
    text.addEventListener('keydown', function (ev) {
      if (!ev) return;
      if (ev.key === 'Enter' || ev.key === ' ' || ev.key === 'Spacebar') {
        if (ev.preventDefault) ev.preventDefault();
        if (ev.stopPropagation) ev.stopPropagation();
        barAction();
      }
    });
    /* guest-only «ورود» pill: shown by the CSS rule on [data-mwri-free-guest="1"]
       (toggled in syncBar); members only see the campaign text. The click opens the
       login modal for guests via the same barAction() the bar itself uses. */
    var cta = document.createElement('button');
    cta.type = 'button';
    cta.className = 'mwri-free-bar-cta';
    cta.textContent = 'ورود';
    cta.setAttribute('aria-label', 'ورود یا ثبت‌نام');
    cta.addEventListener('click', function (ev) {
      if (ev && ev.stopPropagation) ev.stopPropagation();
      barAction();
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
    bar.addEventListener('click', barAction);
    bar.appendChild(text);
    bar.appendChild(cta);
    bar.appendChild(close);
    document.body.appendChild(bar);
    if (document.body.classList) document.body.classList.add('mwri-free-bar-visible');
    barEl = bar;
    barText = text;
    syncBar();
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

  /* 3b. click interception — relabelling alone is not enough: the button still opened the
     paid-plans modal (app.js:745-751 #profile-buy-sub-btn -> closeProfileModal() +
     openSubscriptionModal()) and, behind it, the bank gateway (app.js:786-788
     #sub-pay-online-btn -> handleOnlineSubscriptionPayment()). A capture-phase listener on
     document runs before any listener bound to the button (app.js binds on the element at
     boot and never re-binds), so the paid flow never starts; nothing on the button or its
     owner is mutated, and cleanup() simply removes this listener.

     Paid entry points covered (all inside the campaign window):
       #profile-buy-sub-btn      app.js:745   opens the paid-plans modal
       #sub-pay-online-btn       app.js:786   starts the online (Shaparak) gateway
       .sub-plan-card            app.js:765   picks a paid plan
       #sub-apply-discount-btn   app.js:771   discount box (paid checkout only)
       #sub-discount-input       app.js:776   discount box input (same checkout)
       #sub-checkout-actions     index.html:960 wrapper of the two checkout buttons
       #sub-checkout-telegram-btn index.html:977 card-to-card / crypto via Telegram
     */
  var PAID_IDS = {
    'profile-buy-sub-btn': 1, 'sub-pay-online-btn': 1, 'sub-apply-discount-btn': 1,
    'sub-discount-input': 1, 'sub-checkout-actions': 1, 'sub-checkout-telegram-btn': 1
  };
  function hasClass(el, cls) {
    try {
      if (el.classList && el.classList.contains) return el.classList.contains(cls);
    } catch (e) {}
    return (' ' + String((el && el.className) || '') + ' ').indexOf(' ' + cls + ' ') > -1;
  }
  function isPaidControl(node) {
    for (var n = node; n && n.nodeType === 1; n = n.parentNode) {
      if (n.id && PAID_IDS[n.id]) return true;
      if (hasClass(n, 'sub-plan-card')) return true;
    }
    return false;
  }
  function toast(msg) {
    var app = window.app;
    if (app && typeof app.showToast === 'function') {
      try { app.showToast(msg); return; } catch (e) {}
    }
    /* app.js not booted yet: drive the same #toast-box by hand (index.html:1251) */
    var box = id('toast-box');
    if (!box) return;
    box.textContent = msg;
    try { if (box.classList) box.classList.add('show'); } catch (e2) {}
    if (toastTimer) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () {
      toastTimer = null;
      try { if (box.classList) box.classList.remove('show'); } catch (e3) {}
    }, 3000);
  }
  function paidClickCapture(ev) {
    if (!isActive()) return; /* window closed -> original handlers run untouched */
    var node = ev && ev.target;
    if (node && node.nodeType === 3 && node.parentNode) node = node.parentNode; /* text node */
    if (!node || !isPaidControl(node)) return;
    if (ev.preventDefault) ev.preventDefault();
    if (ev.stopPropagation) ev.stopPropagation();
    if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
    toast(TOAST_TEXT);
  }
  /* second line of defence: app.js reopens the plans modal by itself after a successful
     signup/login (app.js:4567 and app.js:4833 -> setTimeout(openSubscriptionModal, 500)),
     which no click ever passes through, so a modal that becomes visible while the campaign
     runs is closed again (and the campaign toast explains why). */
  function closePlansModal() {
    var modal = id('subscription-modal');
    if (!modal || !hasClass(modal, 'active')) return false;
    try {
      if (modal.classList && modal.classList.remove) modal.classList.remove('active');
      else modal.className = String(modal.className || '').replace(/\bactive\b/g, '');
      /* only release the scroll lock when nothing else is open (e.g. the auth modal) */
      var stillOpen = $('.modal-backdrop.active');
      if (stillOpen.length === 0 && document.body && document.body.classList) {
        document.body.classList.remove('modal-open');
      }
    } catch (e) { return false; }
    toast(TOAST_TEXT);
    return true;
  }
  function startModalGuard() {
    if (subWatch || !window.MutationObserver) return;
    var modal = id('subscription-modal');
    if (!modal) return;
    try {
      subWatch = new window.MutationObserver(function () {
        if (!isActive()) { stopModalGuard(); cleanup(); return; }
        closePlansModal();
      });
      subWatch.observe(modal, { attributes: true, attributeFilter: ['class'] });
    } catch (e) { subWatch = null; }
  }
  function stopModalGuard() {
    if (subWatch) { try { subWatch.disconnect(); } catch (e) {} }
    subWatch = null;
  }
  function startInterception() {
    if (intercepting) return;
    intercepting = true;
    if (document.addEventListener) document.addEventListener('click', paidClickCapture, true);
    if (window.addEventListener) window.addEventListener('auth:change', onAuthChange);
    startModalGuard();
    closePlansModal(); /* app.js may have opened it before this script ran */
  }
  function stopInterception() {
    if (!intercepting) return;
    intercepting = false;
    try { if (document.removeEventListener) document.removeEventListener('click', paidClickCapture, true); } catch (e) {}
    try { if (window.removeEventListener) window.removeEventListener('auth:change', onAuthChange); } catch (e2) {}
    stopModalGuard();
    if (toastTimer) { try { window.clearTimeout(toastTimer); } catch (e3) {} }
    toastTimer = null;
    var box = id('toast-box');
    try { if (box && box.classList) box.classList.remove('show'); } catch (e4) {}
  }
  function onAuthChange() {
    if (!isActive()) { cleanup(); return; }
    syncBar(); /* guests <-> members: flip the banner copy in place, no reload */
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
      stopInterception(); /* capture listener + auth:change listener + modal guard go away */
      if (unlockTimer) window.clearInterval(unlockTimer);
      if (scanTimer) window.clearTimeout(scanTimer);
      if (expiryTimer) window.clearTimeout(expiryTimer);
      if (observer) observer.disconnect();
      removeBar();
      if (styleEl && styleEl.parentNode) styleEl.parentNode.removeChild(styleEl);
      var body = document.body;
      if (body) {
        body.className = String(body.className || '').replace(/\bmwri-free-active\b/g, '');
        if (body.classList) body.classList.remove('mwri-free-bar-visible');
      }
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
    unlockTimer = scanTimer = expiryTimer = observer = styleEl = barEl = barText = null;
    subWatch = null;
    intercepting = false;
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
      startInterception(); /* paid CTAs -> campaign toast, banner follows the session */
      /* flip back the moment the window closes (chained timers: see scheduleExpiry) */
      scheduleExpiry();
    } catch (e) {}
  }

  startUnlock();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else window.setTimeout(init, 0);
})();
