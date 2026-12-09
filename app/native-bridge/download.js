// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/*
 * MwriFlix native bridge — offline download interception (NATIVE-CONTRACT §3.2).
 *
 * Plain ES5 IIFE: no imports, no bundler, concatenated by scripts/sync-web.mjs
 * into www/native-bridge.js and injected at the end of <body>.
 *
 * Behaviour:
 *   - on the website (no Capacitor, or a web platform) this file installs
 *     nothing and defines nothing;
 *   - inside the app it captures clicks on <a href="…mkv|mp4|m4v|avi|webm">,
 *     hands the URL to the native MwriDownload plugin and suppresses the
 *     WebView's own navigation;
 *   - if the native call rejects, the normal browser behaviour is restored;
 *   - inside the app it also adds one small fixed «دانلودها» button (bottom-left,
 *     above the site's bottom nav, below its modals) that opens the native
 *     download manager through MwriDownload#openManager. It is not a nav item and
 *     the site can drop it at any time with MwriNative.download.removeButton().
 */
(function () {
  'use strict';

  /* Contract §3.2 media allow-pattern; the fragment is stripped before testing. */
  var MEDIA_RE = /\.(mkv|mp4|m4v|avi|webm)(\?|$)/i;
  var VIDEO_EXT_RE = /\.(mkv|mp4|m4v|avi|webm|mov|ts|m2ts|flv|wmv)$/i;
  var AUDIO_EXT_RE = /\.(mp3|m4a|aac|flac|ogg|opus)$/i;
  var MAX_TITLE = 160;
  var MAX_DEPTH = 6;

  var installed = false;
  var api = null;
  var plugin = null;

  function noop() {
  }

  function log(message, error) {
    if (window.console && typeof window.console.warn === 'function') {
      window.console.warn('[mwri-download] ' + message, error || '');
    }
  }

  /* -------------------------------------------------------------- platform */

  function getCapacitor() {
    var cap = window.Capacitor;
    if (!cap) {
      return null;
    }
    var isNative = false;
    try {
      if (typeof cap.isNativePlatform === 'function') {
        isNative = cap.isNativePlatform();
      } else if (typeof cap.getPlatform === 'function') {
        isNative = cap.getPlatform() !== 'web';
      } else {
        isNative = !!cap.isNative;
      }
    } catch (error) {
      isNative = false;
    }
    return isNative ? cap : null;
  }

  function getPlugin(cap) {
    try {
      if (cap.Plugins && cap.Plugins.MwriDownload) {
        return cap.Plugins.MwriDownload;
      }
    } catch (error) {
      /* fall through to registerPlugin */
    }
    try {
      if (typeof cap.registerPlugin === 'function') {
        return cap.registerPlugin('MwriDownload');
      }
    } catch (error) {
      /* no plugin available */
    }
    return null;
  }

  /* ---------------------------------------------------------------- helpers */

  function str(value) {
    return value == null ? '' : String(value);
  }

  function clean(text) {
    var value = str(text).replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
    return value.length > MAX_TITLE ? value.slice(0, MAX_TITLE) : value;
  }

  function absoluteUrl(href) {
    try {
      return new URL(href, window.location.href).href;
    } catch (error) {
      try {
        var anchor = document.createElement('a');
        anchor.href = href;
        return anchor.href;
      } catch (error2) {
        return null;
      }
    }
  }

  function isMediaUrl(url) {
    if (!url) {
      return false;
    }
    return MEDIA_RE.test(String(url).split('#')[0]);
  }

  function closestAnchor(node) {
    if (!node) {
      return null;
    }
    var element = node.nodeType === 1 ? node : node.parentElement;
    if (!element) {
      return null;
    }
    if (element.closest) {
      try {
        return element.closest('a[href]');
      } catch (error) {
        return null;
      }
    }
    while (element) {
      if (element.tagName && element.tagName.toLowerCase() === 'a'
          && element.getAttribute && element.getAttribute('href')) {
        return element;
      }
      element = element.parentElement;
    }
    return null;
  }

  function attrOf(element, names) {
    if (!element || !element.getAttribute) {
      return '';
    }
    for (var i = 0; i < names.length; i++) {
      var value = element.getAttribute(names[i]);
      if (value) {
        var trimmed = clean(value);
        if (trimmed) {
          return trimmed;
        }
      }
    }
    return '';
  }

  function queryFirst(root, selector) {
    if (!root || typeof root.querySelector !== 'function') {
      return null;
    }
    try {
      return root.querySelector(selector);
    } catch (error) {
      return null;
    }
  }

  function findTitle(anchor) {
    var element = anchor;
    for (var depth = 0; element && depth < MAX_DEPTH; depth++, element = element.parentElement) {
      var own = attrOf(element, ['data-title', 'data-movie-title', 'data-name']);
      if (own) {
        return own;
      }
      var heading = queryFirst(element, 'h1,h2,h3,h4,h5');
      if (heading) {
        var headingText = clean(heading.textContent);
        if (headingText) {
          return headingText;
        }
      }
      var titled = queryFirst(element, '[data-title],[data-movie-title]');
      if (titled) {
        var titledText = attrOf(titled, ['data-title', 'data-movie-title']);
        if (titledText) {
          return titledText;
        }
      }
      var image = queryFirst(element, 'img[alt]');
      if (image) {
        var alt = clean(image.getAttribute('alt'));
        if (alt && alt.length > 2) {
          return alt;
        }
      }
    }
    var fallback = attrOf(anchor, ['title', 'data-title']);
    if (fallback) {
      return fallback;
    }
    var documentTitle = clean(document.title || '');
    if (documentTitle) {
      return documentTitle;
    }
    return 'MwriFlix';
  }

  function findMovieId(anchor) {
    var element = anchor;
    for (var depth = 0; element && depth < MAX_DEPTH; depth++, element = element.parentElement) {
      var value = attrOf(element, ['data-movie-id', 'data-movie', 'data-id', 'data-post-id']);
      if (value && /^[A-Za-z0-9_-]{1,64}$/.test(value)) {
        return value;
      }
    }
    try {
      var search = new URLSearchParams(window.location.search || '');
      var keys = ['movieId', 'movie', 'id', 'mid'];
      for (var i = 0; i < keys.length; i++) {
        var fromQuery = search.get(keys[i]);
        if (fromQuery && /^[A-Za-z0-9_-]{1,64}$/.test(fromQuery)) {
          return fromQuery;
        }
      }
      var match = (window.location.pathname || '').match(/\/(?:movie|film|series|watch)\/([A-Za-z0-9_-]{1,64})/);
      if (match) {
        return match[1];
      }
    } catch (error) {
      /* URLSearchParams unavailable: no movie id */
    }
    return '';
  }

  function findPoster(anchor) {
    var element = anchor;
    for (var depth = 0; element && depth < MAX_DEPTH; depth++, element = element.parentElement) {
      var image = queryFirst(element, 'img[src],[data-src],[data-poster]');
      if (!image) {
        continue;
      }
      var raw = image.getAttribute('data-poster')
        || image.getAttribute('data-src')
        || image.getAttribute('src');
      if (!raw) {
        continue;
      }
      var absolute = absoluteUrl(raw);
      if (absolute && absolute.indexOf('data:') !== 0) {
        return absolute;
      }
    }
    return '';
  }

  function findQuality(anchor) {
    var element = anchor;
    for (var depth = 0; element && depth < MAX_DEPTH; depth++, element = element.parentElement) {
      var explicit = attrOf(element, ['data-quality', 'data-res', 'data-resolution']);
      if (explicit && /^[0-9]{3,4}p$/i.test(explicit)) {
        return explicit.toLowerCase();
      }
      var text = clean(element.textContent);
      var match = text ? text.match(/\b([0-9]{3,4})p\b/i) : null;
      if (match) {
        return match[1] + 'p';
      }
    }
    return '';
  }

  function guessKind(url) {
    var withoutHash = String(url).split('#')[0].split('?')[0];
    if (VIDEO_EXT_RE.test(withoutHash)) {
      return 'video';
    }
    if (AUDIO_EXT_RE.test(withoutHash)) {
      return 'audio';
    }
    return 'file';
  }

  function buildPayload(url, anchor) {
    var payload = { url: url, title: findTitle(anchor), kind: guessKind(url) };
    var movieId = findMovieId(anchor);
    if (movieId) {
      payload.movieId = movieId;
    }
    var poster = findPoster(anchor);
    if (poster) {
      payload.posterUrl = poster;
    }
    var quality = findQuality(anchor);
    if (quality) {
      payload.quality = quality;
    }
    return payload;
  }

  function emit(name, detail) {
    try {
      if (typeof window.CustomEvent !== 'function') {
        return;
      }
      document.dispatchEvent(new CustomEvent(name, { detail: detail, bubbles: true }));
    } catch (error) {
      /* cosmetic only */
    }
  }

  /* -------------------------------------------------------------------- api */

  function call(method, args) {
    return new Promise(function (resolve, reject) {
      var result;
      try {
        result = plugin[method](args || {});
      } catch (error) {
        reject(error);
        return;
      }
      if (result && typeof result.then === 'function') {
        result.then(resolve, reject);
        return;
      }
      resolve(result);
    });
  }

  function withId(value) {
    if (value && typeof value === 'object') {
      return { id: str(value.id) };
    }
    return { id: str(value) };
  }

  function normalizeEnqueue(options) {
    if (typeof options === 'string') {
      return { url: options };
    }
    var source = options || {};
    var payload = { url: str(source.url) };
    var copy = ['title', 'movieId', 'posterUrl', 'quality', 'kind'];
    for (var i = 0; i < copy.length; i++) {
      var value = source[copy[i]];
      if (value != null && str(value) !== '') {
        payload[copy[i]] = str(value);
      }
    }
    if (source.wifiOnly === true) {
      payload.wifiOnly = true;
    }
    return payload;
  }

  function removeHandle(handle) {
    if (!handle) {
      return;
    }
    try {
      if (typeof handle.remove === 'function') {
        handle.remove();
      }
    } catch (error) {
      /* listener already gone */
    }
  }

  function subscribe(callback) {
    if (typeof callback !== 'function' || !plugin) {
      return noop;
    }
    var listener = null;
    var cancelled = false;

    function handler(event) {
      if (cancelled) {
        return;
      }
      try {
        callback(event);
      } catch (error) {
        log('progress listener threw', error);
      }
    }

    try {
      var maybe = plugin.addListener('downloadProgress', handler);
      if (maybe && typeof maybe.then === 'function') {
        maybe.then(function (handle) {
          if (cancelled) {
            removeHandle(handle);
            return;
          }
          listener = handle;
        }, noop);
      } else if (maybe) {
        listener = maybe;
      }
    } catch (error) {
      log('could not subscribe to downloadProgress', error);
      return noop;
    }

    return function unsubscribe() {
      cancelled = true;
      removeHandle(listener);
      listener = null;
    };
  }

  function openManager() {
    return call('openManager', {});
  }

  function buildApi() {
    return {
      enqueue: function (options) {
        return call('enqueue', normalizeEnqueue(options));
      },
      list: function () {
        return call('list', {});
      },
      pause: function (id) {
        return call('pause', withId(id));
      },
      resume: function (id) {
        return call('resume', withId(id));
      },
      cancel: function (id) {
        return call('cancel', withId(id));
      },
      remove: function (id) {
        return call('remove', withId(id));
      },
      openFile: function (id) {
        return call('openFile', withId(id));
      },
      /** Opens the native «دانلودهای من» screen. */
      openManager: function () {
        return openManager();
      },
      /** Drops the floating button for good (the site's own downloads page can call this). */
      removeButton: function () {
        removeLauncher(true);
      },
      onProgress: function (callback) {
        return subscribe(callback);
      }
    };
  }

  /* -------------------------------------------------------------- intercept */

  function handleDownload(event, url, anchor) {
    if (!plugin || !api) {
      return;
    }
    var payload = buildPayload(url, anchor);
    var promise;
    try {
      promise = api.enqueue(payload);
    } catch (error) {
      // The native call was never issued: let the browser do its thing.
      log('enqueue could not be issued', error);
      return;
    }

    // The call is in flight — suppress the WebView's own navigation now.
    if (event.preventDefault) {
      event.preventDefault();
    }
    if (event.stopPropagation) {
      event.stopPropagation();
    }

    promise.then(function () {
      emit('mwri:downloadqueued', { url: url, title: payload.title });
    }, function (error) {
      // Native refused (not enough permission, plugin unavailable, bad URL):
      // restore the normal browser behaviour instead of dead-ending the click.
      log('native enqueue rejected, falling back to the browser', error);
      emit('mwri:downloadfailed', { url: url, title: payload.title });
      try {
        window.location.assign(url);
      } catch (assignError) {
        /* nothing else we can do */
      }
    });
  }

  function onClick(event) {
    if (!event || event.defaultPrevented) {
      return;
    }
    if (typeof event.button === 'number' && event.button !== 0) {
      return;
    }
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    var anchor = closestAnchor(event.target);
    if (!anchor) {
      return;
    }
    var href = anchor.getAttribute ? anchor.getAttribute('href') : '';
    if (!href) {
      return;
    }
    var trimmed = str(href).replace(/^\s+|\s+$/g, '');
    if (!trimmed || trimmed.charAt(0) === '#') {
      return;
    }
    if (/^(javascript|mailto|tel|data|blob|about):/i.test(trimmed)) {
      return;
    }
    var absolute = absoluteUrl(trimmed);
    if (!isMediaUrl(absolute)) {
      return;
    }
    handleDownload(event, absolute, anchor);
  }

  /* ------------------------------------------------------ manager launcher */

  /*
   * A small fixed «دانلودها» pill that opens the native download manager.
   *
   * Placement (site CSS in /style.css):
   *   .mobile-bottom-nav  position:fixed; height:64px; z-index:90
   *   .modal-backdrop     z-index:1000   (details / trailer / auth modals)
   * so the pill sits 76px above the bottom edge (64 + 12, plus the device's
   * safe-area inset) with z-index 95: above the nav bar, below every modal, and
   * it never overlaps the nav because it is fixed higher up. The site's own
   * downloads page can remove it any time with
   * `window.MwriNative.download.removeButton()`.
   */
  var LAUNCHER_ID = 'mwri-downloads-fab';
  var LAUNCHER_STYLE = [
    'position:fixed',
    'left:12px',
    'bottom:calc(76px + env(safe-area-inset-bottom, 0px))',
    'z-index:95',
    'display:inline-block',
    'height:36px',
    'line-height:34px',
    'padding:0 14px',
    'border-radius:18px',
    'border:1px solid rgba(255,255,255,0.16)',
    'background:rgba(20,24,34,0.92)',
    'color:#f2f4f8',
    'font-family:inherit',
    'font-size:12px',
    'font-weight:600',
    'white-space:nowrap',
    'cursor:pointer',
    'box-shadow:0 6px 18px rgba(0,0,0,0.38)',
    '-webkit-backdrop-filter:blur(8px)',
    'backdrop-filter:blur(8px)',
    'transition:opacity 120ms ease',
    'opacity:1',
    '-webkit-tap-highlight-color:transparent',
    'user-select:none',
    '-webkit-user-select:none'
  ].join(';');

  var launcherInstalled = false;

/**
 * A fixed pill always floats above content, which is wrong on a detail page (it
 * covered the genre chips in the owner's screenshot) and pointless while a modal or
 * the player is open. Visibility follows the route: only the feed shows it.
 */
var launcherObserver = null;
function syncLauncherVisibility() {
    var node = null;
    try {
        node = document.getElementById(LAUNCHER_ID);
    } catch (error) {
        node = null;
    }
    if (!node) return;
    var hidden = false;
    try {
        // detail view, any open modal, the player, or a body-level flag the site sets
        hidden = !!document.querySelector(
            '#movie-details-view:not([hidden]), .movie-page-content .movie-page-hero, body.modal-open, .modal-backdrop.active, #video-player-modal.active, #video-player-modal.show'
        );
    } catch (error) {
        hidden = false;
    }
    node.style.opacity = hidden ? '0' : '1';
    node.style.pointerEvents = hidden ? 'none' : 'auto';
    node.setAttribute('aria-hidden', hidden ? 'true' : 'false');
}

/** Re-evaluate on route changes without polling the whole DOM. */
function watchLauncherVisibility() {
    if (launcherObserver) return;
    try {
        launcherObserver = new MutationObserver(syncLauncherVisibility);
        launcherObserver.observe(document.body, {
            subtree: true,
            attributes: true,
            attributeFilter: ['class', 'hidden', 'style']
        });
    } catch (error) {
        launcherObserver = null;
    }
    try {
        window.addEventListener('popstate', syncLauncherVisibility);
        window.addEventListener('hashchange', syncLauncherVisibility);
    } catch (error) {
        /* older WebView */
    }
    syncLauncherVisibility();
}
  /** Set when the site (or a future downloads page) asks for the button to go. */
  var launcherRemovedBySite = false;

  function removeLauncher(sticky) {
    if (sticky) {
      launcherRemovedBySite = true;
    }
    launcherInstalled = false;
    var node = null;
    try {
      node = document.getElementById(LAUNCHER_ID);
    } catch (error) {
      node = null;
    }
    if (node && node.parentNode) {
      try {
        node.parentNode.removeChild(node);
      } catch (error) {
        /* the site already removed it */
      }
    }
  }

  function installLauncher() {
    if (launcherInstalled || launcherRemovedBySite) {
      return false;
    }
    if (!document.body) {
      return false;
    }
    // Document-start injection runs in subframes too; the shell has no iframes,
    // but a button inside one must never be created.
    try {
      if (window.top !== window.self) {
        return false;
      }
    } catch (error) {
      return false;
    }
    var existing = null;
    try {
      existing = document.getElementById(LAUNCHER_ID);
    } catch (error) {
      existing = null;
    }
    if (existing) {
      launcherInstalled = true;
        watchLauncherVisibility();
      return true;
    }

    var button = document.createElement('button');
    button.id = LAUNCHER_ID;
    button.type = 'button';
    button.setAttribute('data-mwri', 'downloads-fab');
    button.setAttribute('aria-label', 'دانلودها');
    button.style.cssText = LAUNCHER_STYLE;
    button.textContent = '⬇  دانلودها';
    button.addEventListener('click', function (event) {
      if (event && event.preventDefault) {
        event.preventDefault();
      }
      if (event && event.stopPropagation) {
        event.stopPropagation();
      }
      openManager().then(function () {
        emit('mwri:downloadmanageropened', {});
      }, function (error) {
        // Nothing to fall back to: the manager only exists in the app.
        log('the download manager did not open', error);
      });
    }, false);

    try {
      document.body.appendChild(button);
    } catch (error) {
      log('could not add the downloads button', error);
      return false;
    }
    launcherInstalled = true;
    return true;
  }

  /* ---------------------------------------------------------------- install */

  function install() {
    if (installed) {
      return true;
    }
    var cap = getCapacitor();
    if (!cap) {
      return false;
    }
    plugin = getPlugin(cap);
    if (!plugin) {
      return false;
    }
    installed = true;
    api = buildApi();
    window.MwriNative = window.MwriNative || {};
    window.MwriNative.download = api;
    // Capture phase, so the site's own click handlers cannot navigate first.
    document.addEventListener('click', onClick, true);
    // The manager button needs <body>; the retries below cover a document-start
    // run where the document has no body yet.
    installLauncher();
    emit('mwri:downloadready', {});
    return true;
  }

  // The Capacitor runtime is injected slightly after this shim (both are
  // document-start scripts) and <body> may not exist yet, so the install is
  // retried on the document lifecycle events and once on a short timer. Every
  // step is idempotent; if Capacitor never appears this shim stays inert.
  var retry = function () {
    if (install()) {
      installLauncher();
    }
  };

  install();
  document.addEventListener('DOMContentLoaded', retry, false);
  window.addEventListener('load', retry, false);
  try {
    window.setTimeout(retry, 400);
  } catch (error) {
    /* no timers available: the two events above are enough */
  }
}());
