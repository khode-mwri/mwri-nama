// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * MwriNative.client — app attestation header for the API calls of the shell.
 *
 * What it is for
 * --------------
 * The app source is GPLv3, so anyone may rebuild and repackage the shell. A
 * repackaged APK is signed with a different key, so the SHA-256 of its signing
 * certificate differs from ours. `MwriClient.getAttestation()` (Kotlin-free
 * Java, `app/android/.../client/`) reports that fingerprint, and this shim puts
 * it on every API call the shell makes — same-origin when the page is served by
 * the site, and cross-origin when the page is served from the APK:
 *
 *     X-Mwri-App: <signatureSha256>.<versionName>
 *
 * The Worker's `verifyAppAttestation()` (mwri-core/src/utils/security.js) then
 * decides whether that build may use `/api/stream`, `/api/extra-sources` and
 * `/api/auth/*`. Fail-open by contract: when the Worker has no
 * `APP_SIGNATURE_SHA256` bound, nothing changes for anybody.
 *
 * Rules this file lives by
 * ------------------------
 *  - plain ES5 IIFE, no imports, no bundler: `scripts/sync-web.mjs`
 *    concatenates it into `www/native-bridge.js` right after `index.js`, so it
 *    runs at document start, BEFORE the site bundles and before the site makes
 *    its first /api call;
 *  - nothing at all happens on the website: no `window.Capacitor` ⇒ return, so
 *    `fetch` stays byte-for-byte the original function;
 *  - the header is added ONLY to `http(s)` (or the WebView's own non-http
 *    scheme) requests whose path is `/api` or `/api/...` AND whose origin is
 *    either the page's own origin or the API host the shell talks to
 *    (`window.MWRI_CONFIG.siteBase` / `appApiBase` / `apiBase`, default
 *    https://mwri.app). Media, fonts, static files and every third-party URL
 *    are untouched;
 *  - the header is added ONLY when the plugin reports a well-formed signature;
 *    a missing plugin, a thrown call, a timed-out call or a null value mean the
 *    request goes out exactly as the site wrote it (the server stays fail-open,
 *    so a broken bridge degrades into the old behaviour instead of bricking the
 *    app);
 *  - the patch never throws and never changes the arguments it forwards: it
 *    only adds one header, keeping whatever the caller already set (a caller's
 *    own X-Mwri-App always wins);
 *  - the attestation round-trip happens once and is cached for the lifetime of
 *    the document. The very first API call may therefore leave before the value
 *    is known: it goes out headerless (fail-open) instead of being delayed for
 *    more than ATTESTATION_TIMEOUT_MS.
 *
 * Reads and writes nothing: no localStorage, no cookies, no logs containing the
 * value (the fingerprint is public anyway — it is in the APK certificate — but
 * there is no reason to spray it into console logs).
 */
(function () {
  'use strict';

  var HEADER_NAME = 'X-Mwri-App';
  /**
   * Query carrier for the same claim. A `<video src="/api/stream?...">` request
   * cannot set a header, and inside the standalone APK it is cross-origin
   * (`Referer: https://localhost/`, no `Origin`), so the Worker would refuse it
   * without one. Appended to media URLs only; GET/HEAD only on the server side.
   */
  var ATTESTATION_QUERY = 'mwri-app';
  var API_PATH_PREFIX = '/api';
  /** Last-resort API host when the page did not load js/config.js. */
  var DEFAULT_API_BASE = 'https://mwri.app';
  /**
   * How long a request may wait for the attestation round-trip before it is
   * sent without the header. A WebView <-> Capacitor bridge call is normally a
   * few milliseconds; anything slower means something is wrong and the user
   * should not wait for it.
   */
  var ATTESTATION_TIMEOUT_MS = 1200;
  /** Give up on an unusable plugin after this many attempts (per document). */
  var MAX_ATTESTATION_ATTEMPTS = 3;

  var TAG = '[MwriClient]';

  // The website has no Capacitor at all: leave the page byte-for-byte alone.
  if (!window.Capacitor) return;
  // A Capacitor "web" build (no native runtime) must not be patched either.
  if (window.MwriNative && window.MwriNative.isNative === false) return;

  var MwriNative = (window.MwriNative = window.MwriNative || {});
  // Injected twice (document-start registration + the onPageLoaded fallback in
  // MainActivity): keep the first installation.
  if (MwriNative.client && MwriNative.client.installed) return;

  // Captured before the site bundles execute: this is the pristine fetch.
  var nativeFetch = window.fetch;

  /** undefined = not known yet, null = unavailable (give up), string = ready. */
  var cachedHeader;
  var pending = null;
  var attempts = 0;
  var installed = false;

  // -------------------------------------------------------------------------------------------
  // Logging (never the header value, never a token)
  // -------------------------------------------------------------------------------------------

  function logFailure(what, error) {
    try {
      var detail = error && error.message ? error.message : error;
      if (typeof MwriNative.warn === 'function') {
        MwriNative.warn('client: ' + what + ' failed', detail);
      } else if (window.console && typeof window.console.warn === 'function') {
        window.console.warn(TAG, what + ' failed', detail);
      }
    } catch (ignored) {
      /* a log line must never break the page */
    }
  }

  // -------------------------------------------------------------------------------------------
  // Plugin plumbing
  // -------------------------------------------------------------------------------------------

  function plugin() {
    try {
      var cap = window.Capacitor;
      if (!cap) return null;
      var candidate = cap.Plugins ? cap.Plugins.MwriClient : null;
      if (!candidate && typeof cap.registerPlugin === 'function') {
        // Defensive path for runtimes that do not pre-populate Capacitor.Plugins.
        if (typeof cap.isPluginAvailable !== 'function' || cap.isPluginAvailable('MwriClient')) {
          candidate = cap.registerPlugin('MwriClient');
        }
      }
      return candidate || null;
    } catch (e) {
      logFailure('plugin lookup', e);
      return null;
    }
  }

  /** Promise-based plugin call; rejects (never throws) when the method is absent. */
  function callNative(method) {
    var target = plugin();
    if (!target || typeof target[method] !== 'function') {
      return Promise.reject(new Error('MwriClient.' + method + ' is unavailable'));
    }
    try {
      return Promise.resolve(target[method]({}));
    } catch (e) {
      return Promise.reject(e);
    }
  }

  /**
   * `<signatureSha256>.<versionName>` from the plugin result, or null.
   *
   * Only a 64-char hex digest is accepted: sending a malformed value would turn
   * every API call into a 403 as soon as the server gate is enforced, so a bad
   * value is treated exactly like "no value".
   */
  function buildHeader(result) {
    if (!result) return null;
    var signature = typeof result.signatureSha256 === 'string'
      ? result.signatureSha256.replace(/^\s+|\s+$/g, '').toLowerCase()
      : '';
    if (!/^[0-9a-f]{64}$/.test(signature)) return null;

    var version = typeof result.versionName === 'string' ? result.versionName : '';
    // The server only ever looks at the digest; keep the suffix to a safe,
    // separator-free charset so a weird versionName cannot smuggle anything.
    version = version.replace(/[^A-Za-z0-9._+-]/g, '').slice(0, 32);
    return version ? signature + '.' + version : signature;
  }

  function loadAttestation() {
    attempts += 1;
    pending = callNative('getAttestation').then(
      function (result) {
        var header = buildHeader(result);
        if (header) {
          cachedHeader = header;
          pending = null;
        } else if (attempts >= MAX_ATTESTATION_ATTEMPTS) {
          // The plugin answers but has no usable signature (unsigned debug
          // build, broken keystore): stop asking for this document.
          cachedHeader = null;
          pending = null;
        } else {
          // Let the next API call try again.
          pending = null;
        }
        return header;
      },
      function (error) {
        logFailure('getAttestation', error);
        if (attempts >= MAX_ATTESTATION_ATTEMPTS) cachedHeader = null;
        pending = null;
        return null;
      }
    );
    return pending;
  }

  /** Resolves to the header value, or null when it is not (yet) available. */
  function headerForRequest() {
    if (cachedHeader !== undefined) return Promise.resolve(cachedHeader);
    var request = pending || loadAttestation();

    var deadline = new Promise(function (resolve) {
      try {
        window.setTimeout(function () {
          resolve(null);
        }, ATTESTATION_TIMEOUT_MS);
      } catch (e) {
        resolve(null);
      }
    });

    // The deadline never cancels the round-trip: it only stops this request from
    // waiting. A late answer still populates the cache for the next call.
    return Promise.race([request, deadline]);
  }

  // -------------------------------------------------------------------------------------------
  // Request classification + argument rewriting
  // -------------------------------------------------------------------------------------------

  function urlOf(input) {
    try {
      if (typeof input === 'string') return input;
      // Request objects and URL objects both expose .url / .href.
      if (input && typeof input.url === 'string') return input.url;
      if (input && typeof input.href === 'string') return input.href;
    } catch (e) {
      /* fall through */
    }
    return null;
  }

  /**
   * The API host the shell talks to, as an origin. Read from the shell's config
   * (`js/config.js` defines `window.MWRI_CONFIG`), so the URL set lives in one
   * place; the literal is only the last resort for a page that loads this shim
   * without the config file. Returns '' when nothing usable is available, which
   * makes the API-host branch below simply not match.
   */
  function configuredApiOrigin() {
    try {
      var cfg = window.MWRI_CONFIG;
      if (cfg && typeof cfg === 'object') {
        var raw = cfg.siteBase || cfg.appApiBase || cfg.apiBase || '';
        if (typeof raw === 'string' && raw.trim()) {
          var base = window.location && window.location.href ? window.location.href : undefined;
          return new URL(raw.trim(), base).origin;
        }
      }
    } catch (e) {
      /* fall through to the documented default */
    }
    try {
      return new URL(DEFAULT_API_BASE).origin;
    } catch (e) {
      return '';
    }
  }

  /** True for the path shape `/api` or `/api/...` — never `/apix`, never `/x/api`. */
  function isApiPathName(path) {
    if (typeof path !== 'string' || path.length === 0) return false;
    return path === API_PATH_PREFIX || path.indexOf(API_PATH_PREFIX + '/') === 0;
  }

  /**
   * True only for the `/api/*` requests the shell must attest.
   *
   * Two origins qualify:
   *  1. the page's own origin — the app used to load https://mwri.app, and a
   *     `web` build of Capacitor still does, so that case must keep working;
   *  2. the configured API host — this is the standalone-APK case: the page is
   *     served from the bundle (`https://localhost`) and js/config.js rewrites
   *     every `/api/*` path to https://mwri.app, which makes the request
   *     cross-origin. Without this branch the attestation header would never be
   *     sent and the Worker's guard would refuse the app.
   *
   * Everything else (media on a third-party CDN, fonts, static files, an
   * unrelated `https://evil.example/api/x`) is left byte-for-byte alone.
   */
  function isAttestedApiRequest(input) {
    var raw = urlOf(input);
    if (!raw) return false;
    try {
      var base = window.location && window.location.href ? window.location.href : undefined;
      var resolved = new URL(raw, base);
      if (!isApiPathName(resolved.pathname || '')) return false;

      var pageOrigin = window.location && window.location.origin ? window.location.origin : '';
      // (1) Same origin. Checked before the protocol test because a Capacitor
      // build on another platform serves the page from a non-http scheme, and
      // those calls are still "the shell talking to itself".
      if (pageOrigin && resolved.origin === pageOrigin) return true;

      // (2) The configured API host, http(s) only.
      if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') return false;
      var apiOrigin = configuredApiOrigin();
      return !!apiOrigin && resolved.origin === apiOrigin;
    } catch (e) {
      return false;
    }
  }

  /** A copy of `init` with the header merged in; null when it cannot be merged. */
  function initWithHeader(init, header) {
    var next = {};
    if (init && typeof init === 'object') {
      for (var key in init) {
        if (Object.prototype.hasOwnProperty.call(init, key)) next[key] = init[key];
      }
    }
    var headers;
    try {
      headers = new Headers(next.headers || undefined);
    } catch (e) {
      return null;
    }
    if (!headers.has(HEADER_NAME)) headers.set(HEADER_NAME, header);
    next.headers = headers;
    return next;
  }

  /**
   * Arguments for the real fetch. Handles the two shapes the site and the shell
   * actually use: a URL string plus an optional init, and a Request object.
   * Returns null when the request cannot be rewritten safely; the caller then
   * sends the original arguments untouched.
   */
  function argsWithHeader(args, header) {
    var input = args[0];
    var init = args.length > 1 ? args[1] : undefined;

    if (typeof input === 'string' || (input && typeof input.href === 'string' && typeof input.clone !== 'function')) {
      var nextInit = initWithHeader(init, header);
      if (!nextInit) return null;
      return [input, nextInit];
    }

    if (input && typeof input === 'object' && typeof input.clone === 'function') {
      try {
        var base = init && typeof init === 'object' ? new Request(input, init) : input;
        var headers = new Headers(base.headers);
        if (headers.has(HEADER_NAME)) return [base];
        headers.set(HEADER_NAME, header);
        return [new Request(base, { headers: headers })];
      } catch (e) {
        // A consumed/locked body cannot be cloned: never break the call.
        return null;
      }
    }

    return null;
  }

  // -------------------------------------------------------------------------------------------
  // Media element patch: the same claim as a query parameter
  // -------------------------------------------------------------------------------------------

  /**
   * `value` with `mwri-app=<digest>` appended, when it is an `/api/*` URL that
   * belongs to the shell (the page's own origin or the API host). Anything else
   * — a CDN video, a poster, a blob: URL — is returned untouched.
   */
  function withAttestationQuery(value, header) {
    try {
      if (typeof value !== 'string' || !value) return value;
      if (value.indexOf(ATTESTATION_QUERY + '=') !== -1) return value;
      var base = window.location && window.location.href ? window.location.href : undefined;
      var resolved = new URL(value, base);
      if (!isApiPathName(resolved.pathname || '')) return value;

      var pageOrigin = window.location && window.location.origin ? window.location.origin : '';
      var apiOrigin = configuredApiOrigin();
      var ownsUrl = (pageOrigin && resolved.origin === pageOrigin)
        || (apiOrigin && resolved.origin === apiOrigin);
      if (!ownsUrl) return value;

      var separator = value.indexOf('?') === -1 ? '?' : '&';
      return value + separator + ATTESTATION_QUERY + '=' + encodeURIComponent(header);
    } catch (e) {
      return value;
    }
  }

  /**
   * Patch `HTMLMediaElement.src` and `setAttribute('src', ...)` so that
   * `/api/stream?...` (and any other `/api/*` media URL) carries the claim.
   *
   * Ordering note: `js/config.js` patches the same setter to make the path
   * absolute. Which wrapper is outer depends on script order, and both orders
   * work: the inner one resolves the URL (relative -> https://mwri.app) and the
   * outer one appends the parameter to whichever form it receives.
   *
   * Synchronous by design. The value is warmed once at document start
   * (`start()` calls headerForRequest()), so by the time a user presses play it
   * is always cached; a request that somehow precedes it goes out without the
   * claim — the same fail-quiet behaviour as the fetch patch.
   */
  function installMediaPatch() {
    var proto = window.HTMLMediaElement && window.HTMLMediaElement.prototype;
    if (!proto) return;

    try {
      var descriptor = Object.getOwnPropertyDescriptor(proto, 'src');
      if (descriptor && typeof descriptor.get === 'function' && typeof descriptor.set === 'function') {
        Object.defineProperty(proto, 'src', {
          configurable: true,
          enumerable: descriptor.enumerable,
          get: function () {
            return descriptor.get.call(this);
          },
          set: function (value) {
            var next = (typeof cachedHeader === 'string' && cachedHeader)
              ? withAttestationQuery(value, cachedHeader)
              : value;
            return descriptor.set.call(this, next);
          }
        });
      }
    } catch (e) {
      logFailure('media src patch', e);
    }

    try {
      var setAttribute = proto.setAttribute;
      if (typeof setAttribute === 'function') {
        proto.setAttribute = function (name, value) {
          var attribute = String(name || '').toLowerCase();
          var next = value;
          if (attribute === 'src' && typeof cachedHeader === 'string' && cachedHeader) {
            next = withAttestationQuery(value, cachedHeader);
          }
          return setAttribute.call(this, name, next);
        };
      }
    } catch (e) {
      logFailure('media setAttribute patch', e);
    }
  }

  // -------------------------------------------------------------------------------------------
  // The fetch patch
  // -------------------------------------------------------------------------------------------

  function install() {
    if (installed || typeof nativeFetch !== 'function') return;
    installed = true;

    // Idempotent API reads survive a quota/rate-limit blip (HTTP 429), a 5xx
    // from the edge, or a dropped connection on Iranian ISPs: up to two
    // retries with backoff, honouring Retry-After (capped). Writes are never
    // retried — replaying a payment/auth POST could double-submit it.
    function requestMethod(args) {
      try {
        if (args[1] && typeof args[1].method === 'string') return args[1].method.toUpperCase();
        if (args[0] && typeof args[0].method === 'string') return args[0].method.toUpperCase();
      } catch (e) { /* fall through */ }
      return 'GET';
    }

    function retryDelayMs(response, attempt) {
      try {
        var retryAfter = response && response.headers && response.headers.get('Retry-After');
        var seconds = retryAfter ? parseInt(retryAfter, 10) : NaN;
        if (isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, 8000);
      } catch (e) { /* fall through */ }
      return (attempt === 0 ? 800 : 2000) + Math.floor(Math.random() * 400);
    }

    function fetchWithRetry(args, header, attempt) {
      var nextArgs = null;
      if (header) {
        try { nextArgs = argsWithHeader(args, header); } catch (e) { nextArgs = null; }
      }
      var method = requestMethod(args);
      var idempotent = method === 'GET' || method === 'HEAD';
      return nativeFetch.apply(window, nextArgs || args).then(
        function (response) {
          var status = response && response.status;
          if (idempotent && attempt < 2 && (status === 429 || status >= 500)) {
            return new Promise(function (resolve) {
              window.setTimeout(resolve, retryDelayMs(response, attempt));
            }).then(function () { return fetchWithRetry(args, header, attempt + 1); });
          }
          return response;
        },
        function (error) {
          if (idempotent && attempt < 2) {
            return new Promise(function (resolve) {
              window.setTimeout(resolve, retryDelayMs(null, attempt));
            }).then(function () { return fetchWithRetry(args, header, attempt + 1); });
          }
          throw error;
        }
      );
    }

    window.fetch = function fetch(input, init) {
      var args = Array.prototype.slice.call(arguments);
      if (!isAttestedApiRequest(input)) {
        // Not an API call: forward every argument, exactly as the caller wrote it.
        return nativeFetch.apply(window, args);
      }
      return headerForRequest().then(
        function (header) { return fetchWithRetry(args, header, 0); },
        function () {
          // headerForRequest() never rejects; this is pure defence.
          return fetchWithRetry(args, null, 0);
        }
      );
    };

    MwriNative.client.installed = true;

    // The media element cannot send headers: same claim, query transport.
    installMediaPatch();
  }

  // -------------------------------------------------------------------------------------------
  // Public facade: window.MwriNative.client
  // -------------------------------------------------------------------------------------------

  MwriNative.client = {
    installed: false,
    headerName: HEADER_NAME,
    /** Re-reads the attestation from the native plugin (rarely needed). */
    refresh: function refresh() {
      cachedHeader = undefined;
      attempts = 0;
      pending = null;
      return headerForRequest();
    },
    /** The value that would be sent, or null. `{signatureSha256, versionName, androidIdHash}` stays native. */
    headerValue: function headerValue() {
      return headerForRequest();
    },
    /** Raw plugin call, for diagnostics. Never includes the raw ANDROID_ID. */
    getAttestation: function getAttestation() {
      return callNative('getAttestation');
    }
  };

  // -------------------------------------------------------------------------------------------
  // Boot: patch synchronously when Capacitor is already up (the normal
  // document-start path, where index.js ran just before this file), otherwise
  // wait for index.js to settle its readiness flag.
  // -------------------------------------------------------------------------------------------

  function isNativeRuntime() {
    if (MwriNative && MwriNative.isNative === true) return true;
    if (MwriNative && MwriNative.isNative === false) return false;
    try {
      var cap = window.Capacitor;
      if (!cap) return false;
      if (typeof cap.isNativePlatform === 'function') return !!cap.isNativePlatform();
      if (typeof cap.isNative === 'boolean') return !!cap.isNative;
    } catch (e) {
      return false;
    }
    return false;
  }

  function start() {
    if (!isNativeRuntime()) return;
    try {
      install();
      // Warm the cache so the first real API call usually already has a value.
      headerForRequest().catch(function () {});
    } catch (e) {
      logFailure('install', e);
    }
  }

  var ready = window.MwriNativeReady;
  if (ready && ready.ready !== true && typeof ready.then === 'function') {
    ready.then(function () {
      start();
    });
  } else {
    start();
  }
})();
