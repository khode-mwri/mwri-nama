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
 * it on every same-origin API call:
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
 *  - the header is added ONLY to same-origin `http(s)` requests whose path is
 *    `/api` or `/api/...`. Cross-origin requests, media, fonts, static files
 *    and every third-party URL are untouched;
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
  var API_PATH_PREFIX = '/api';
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

  /** True only for same-origin http(s) `/api` and `/api/...` targets. */
  function isSameOriginApiRequest(input) {
    var raw = urlOf(input);
    if (!raw) return false;
    try {
      var base = window.location && window.location.href ? window.location.href : undefined;
      var resolved = new URL(raw, base);
      if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') return false;
      var origin = window.location && window.location.origin ? window.location.origin : resolved.origin;
      if (resolved.origin !== origin) return false;
      var path = resolved.pathname || '';
      return path === API_PATH_PREFIX || path.indexOf(API_PATH_PREFIX + '/') === 0;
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
  // The fetch patch
  // -------------------------------------------------------------------------------------------

  function install() {
    if (installed || typeof nativeFetch !== 'function') return;
    installed = true;

    window.fetch = function fetch(input, init) {
      var args = Array.prototype.slice.call(arguments);
      if (!isSameOriginApiRequest(input)) {
        // Not an API call: forward every argument, exactly as the caller wrote it.
        return nativeFetch.apply(window, args);
      }
      return headerForRequest().then(
        function (header) {
          if (!header) return nativeFetch.apply(window, args);
          var nextArgs;
          try {
            nextArgs = argsWithHeader(args, header);
          } catch (e) {
            nextArgs = null;
          }
          return nativeFetch.apply(window, nextArgs || args);
        },
        function () {
          // headerForRequest() never rejects; this is pure defence.
          return nativeFetch.apply(window, args);
        }
      );
    };

    MwriNative.client.installed = true;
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
