// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * MwriNative.secure — web side of the MwriSecure plugin (contract §3.3 and §6).
 *
 * Mirrors the web app's session token (`localStorage["mwri_d1_session_token"]`) into the native
 * EncryptedSharedPreferences store so that it survives a WebView data wipe, restores it on boot
 * before the app bundles read it, and exposes the biometric gate.
 *
 * Rules this file lives by:
 *  - plain ES5 IIFE, no imports, no bundler: it is concatenated into www/native-bridge.js;
 *  - nothing at all happens when `window.Capacitor` is absent (the website keeps its exact
 *    behaviour, no globals, no prototype patches);
 *  - nothing here blocks the page: every native call is an async promise, failures are logged
 *    (never thrown), and the only write into localStorage is synchronous and trivial;
 *  - the token is never logged, never put in an event detail, never sent anywhere but the plugin.
 *
 * Boot ordering
 * -------------
 * `scripts/sync-web.mjs` concatenates `native-bridge/{index,secure,player,download}.js` into
 * `www/native-bridge.js` and injects `<script src="native-bridge.js" defer>` immediately before the
 * first deferred site bundle (`js/api.min.js`). Deferred scripts run in document order, so this
 * IIFE — and therefore the first `getToken()` — executes before `js/auth.min.js`, but the native
 * round-trip itself is still asynchronous: the restore cannot be *proven* to land before
 * `auth.min.js` constructs AuthManager. The shim therefore does all of the following:
 *   (a) polls up to 2 s for the plugin if the bridge is not ready yet,
 *   (b) writes the token into localStorage as soon as it arrives (so `auth.min.js` either reads it
 *       directly or the app picks it up on the next read),
 *   (c) dispatches `auth:change` so the app re-syncs its UI,
 *   (d) repairs a live `window.authManager` that booted with an empty token by setting
 *       `authManager.sessionToken` and re-running `syncCloudSession()` (which re-establishes the
 *       HttpOnly cookie from the Bearer token), and
 *   (e) retries on `pageshow` / `visibilitychange` when the WebView was kept alive.
 *
 * Mirroring policy (deliberate, see mirrorRemove below)
 * -----------------------------------------------------
 * `auth.js` deletes `mwri_d1_session_token` right after `/api/auth/me` establishes the HttpOnly
 * cookie. That delete is not a logout, so the encrypted copy is kept as the durable backup. A real
 * logout (or a 401) removes `cinemahub_active_session` as well, and that clears the backup.
 */
(function () {
  'use strict';

  var TOKEN_KEY = 'mwri_d1_session_token';
  var SESSION_KEY = 'cinemahub_active_session';
  var TAG = '[MwriSecure]';

  var BOOT_POLL_INTERVAL_MS = 50;
  var BOOT_POLL_DEADLINE_MS = 2000;
  var BOOT_LAST_CHANCE_MS = 5000;

  var capacitor = window.Capacitor;
  // Outside the app there is no Capacitor at all: leave the page byte-for-byte alone.
  if (!capacitor) return;
  // A Capacitor "web" build (no native runtime) must not be patched either.
  if (window.MwriNative && window.MwriNative.isNative === false) return;

  var MwriNative = (window.MwriNative = window.MwriNative || {});
  if (MwriNative.secure) return; // injected twice: keep the first installation.

  // -------------------------------------------------------------------------------------------
  // Logging (never receives the token: callers pass method names and error messages only)
  // -------------------------------------------------------------------------------------------

  function logFailure(what, error) {
    try {
      var detail = error && error.message ? error.message : error;
      if (typeof MwriNative.warn === 'function') {
        MwriNative.warn('secure: ' + what + ' failed', detail);
      } else if (window.console && typeof console.warn === 'function') {
        console.warn(TAG, what + ' failed', detail);
      }
    } catch (ignored) {
      /* a log line must never break the page */
    }
  }

  // -------------------------------------------------------------------------------------------
  // Raw localStorage access (captured before patching, so writes here are never re-mirrored)
  // -------------------------------------------------------------------------------------------

  var storageProto = window.Storage && window.Storage.prototype;
  var nativeSetItem = storageProto && storageProto.setItem;
  var nativeRemoveItem = storageProto && storageProto.removeItem;
  var nativeClear = storageProto && storageProto.clear;
  var nativeGetItem = storageProto && storageProto.getItem;

  function rawGet(key) {
    try {
      if (nativeGetItem) return nativeGetItem.call(window.localStorage, key);
      return window.localStorage.getItem(key);
    } catch (e) {
      return null;
    }
  }

  function rawSet(key, value) {
    try {
      if (nativeSetItem) nativeSetItem.call(window.localStorage, key, value);
      else window.localStorage.setItem(key, value);
    } catch (e) {
      /* private mode / quota: the app's own write would have failed the same way */
    }
  }

  function rawRemove(key) {
    try {
      if (nativeRemoveItem) nativeRemoveItem.call(window.localStorage, key);
      else window.localStorage.removeItem(key);
    } catch (e) {
      /* ignore */
    }
  }

  function hasActiveSession() {
    try {
      return !!rawGet(SESSION_KEY);
    } catch (e) {
      return false;
    }
  }

  // -------------------------------------------------------------------------------------------
  // Plugin access
  // -------------------------------------------------------------------------------------------

  var pluginRef = null;
  var pluginMissing = false;

  function plugin() {
    if (pluginRef) return pluginRef;
    if (pluginMissing) return null;
    try {
      var cap = window.Capacitor;
      if (!cap) {
        pluginMissing = true;
        return null;
      }
      var candidate = cap.Plugins ? cap.Plugins.MwriSecure : null;
      if (!candidate && typeof cap.registerPlugin === 'function') {
        // Defensive fallback for runtimes that do not pre-populate Capacitor.Plugins.
        if (typeof cap.isPluginAvailable !== 'function' || cap.isPluginAvailable('MwriSecure')) {
          candidate = cap.registerPlugin('MwriSecure');
        }
      }
      if (candidate) {
        pluginRef = candidate;
        return candidate;
      }
    } catch (e) {
      logFailure('plugin lookup', e);
    }
    return null;
  }

  /** Promise-based call; rejects (never throws) when the plugin or the method is missing. */
  function callNative(method, options) {
    var target = plugin();
    if (!target || typeof target[method] !== 'function') {
      return Promise.reject(new Error('MwriSecure.' + method + ' is unavailable'));
    }
    try {
      return Promise.resolve(target[method](options || {}));
    } catch (e) {
      return Promise.reject(e);
    }
  }

  // -------------------------------------------------------------------------------------------
  // Auth change dispatch
  // -------------------------------------------------------------------------------------------

  /**
   * Tells the app to re-read its auth state. `detail.user` is deliberately omitted: listeners
   * (app.updateAuthUI, comments) only react to the event, and a `user: null` would look like a
   * logout to any future listener. `source` lets this shim ignore its own events.
   */
  function dispatchAuthChange(reason) {
    try {
      var detail = { source: 'native-secure', reason: reason };
      window.dispatchEvent(new CustomEvent('auth:change', { detail: detail }));
    } catch (e) {
      /* CustomEvent unavailable or a listener threw: the restore itself already happened */
    }
  }

  // -------------------------------------------------------------------------------------------
  // Mirroring: web -> native
  // -------------------------------------------------------------------------------------------

  function mirrorWrite(key, value) {
    if (key !== TOKEN_KEY) return;
    if (typeof value !== 'string' || value === '') {
      // setItem(key, '') is semantically "no token".
      callNative('clearToken', {}).catch(function (e) {
        logFailure('clearToken(storage-empty)', e);
      });
      return;
    }
    callNative('setToken', { token: value }).catch(function (e) {
      logFailure('setToken(storage-write)', e);
    });
  }

  function mirrorRemove(key) {
    if (key === TOKEN_KEY) {
      // `auth.js` removes the key after the cookie is established; that is not a logout, so the
      // encrypted backup must survive. It is dropped together with the session below.
      if (hasActiveSession()) return;
      callNative('clearToken', {}).catch(function (e) {
        logFailure('clearToken(storage-remove)', e);
      });
      return;
    }
    if (key === SESSION_KEY) {
      // Logout / 401: the whole session is gone, so the durable token copy goes too.
      callNative('clearToken', {}).catch(function (e) {
        logFailure('clearToken(session-removed)', e);
      });
    }
  }

  function installStorageMirror() {
    if (!storageProto || typeof nativeSetItem !== 'function' || typeof nativeRemoveItem !== 'function') {
      return;
    }
    storageProto.setItem = function setItem(key, value) {
      var result = nativeSetItem.apply(this, arguments);
      try {
        mirrorWrite(key, value);
      } catch (e) {
        logFailure('mirror(write)', e);
      }
      return result;
    };
    storageProto.removeItem = function removeItem(key) {
      try {
        mirrorRemove(key);
      } catch (e) {
        logFailure('mirror(remove)', e);
      }
      return nativeRemoveItem.apply(this, arguments);
    };
    if (typeof nativeClear === 'function') {
      storageProto.clear = function clear() {
        var result = nativeClear.apply(this, arguments);
        // A full storage wipe is a logout as far as the durable secret is concerned.
        callNative('clearToken', {}).catch(function (e) {
          logFailure('clearToken(storage-clear)', e);
        });
        return result;
      };
    }
  }

  // -------------------------------------------------------------------------------------------
  // Boot restore: native -> web
  // -------------------------------------------------------------------------------------------

  var restoreSettled = false;

  /**
   * A token arrived after `auth.min.js` already constructed AuthManager with an empty value: put
   * it on the live instance and let the app re-establish its cookie-backed session.
   */
  function repairLiveAuthManager(token) {
    try {
      var auth = window.authManager;
      if (!auth || auth.sessionToken) return;
      auth.sessionToken = token;
      if (typeof auth.syncCloudSession === 'function') {
        Promise.resolve(auth.syncCloudSession()).catch(function (e) {
          logFailure('authManager.syncCloudSession', e);
        });
      }
    } catch (e) {
      logFailure('authManager repair', e);
    }
  }

  function restoreToken() {
    if (restoreSettled) return;
    if (!plugin()) return;
    restoreSettled = true;

    var localToken = rawGet(TOKEN_KEY);
    callNative('getToken', {})
      .then(function (state) {
        state = state || {};
        var nativeToken = typeof state.token === 'string' && state.token ? state.token : null;

        if (state.locked === true) {
          // Biometric gate is on: the secret must not reach localStorage until the user unlocks.
          // unlockWithBiometric() below re-runs this restore on success.
          return null;
        }
        if (localToken && !nativeToken) {
          // The WebView still holds the token but the encrypted copy is missing (first boot after
          // an upgrade, or a keystore reset): write it through so the backup exists again.
          return callNative('setToken', { token: localToken }).catch(function (e) {
            logFailure('setToken(boot-write-through)', e);
          });
        }
        if (!localToken && nativeToken) {
          rawSet(TOKEN_KEY, nativeToken);
          repairLiveAuthManager(nativeToken);
          dispatchAuthChange('token-restored');
          return null;
        }
        if (localToken && nativeToken && localToken !== nativeToken) {
          // localStorage is the live session; the encrypted copy is the stale one.
          return callNative('setToken', { token: localToken }).catch(function (e) {
            logFailure('setToken(boot-reconcile)', e);
          });
        }
        return null;
      })
      .catch(function (e) {
        restoreSettled = false; // allow the lifecycle retries below to try again
        logFailure('getToken(boot-restore)', e);
      });
  }

  function restoreWhenReady(deadline) {
    if (restoreSettled) return;
    if (plugin()) {
      restoreToken();
      return;
    }
    if (Date.now() < deadline) {
      window.setTimeout(function () {
        restoreWhenReady(deadline);
      }, BOOT_POLL_INTERVAL_MS);
      return;
    }
    // Busy device: one last chance, plus the lifecycle retries installed further down.
    window.setTimeout(restoreToken, BOOT_LAST_CHANCE_MS);
  }

  // -------------------------------------------------------------------------------------------
  // Public façade: window.MwriNative.secure
  // -------------------------------------------------------------------------------------------

  var secure = {
    storageKeys: { token: TOKEN_KEY, session: SESSION_KEY },

    /** setToken('…') or setToken({token}) -> {ok:true}; mirrors localStorage when it succeeds. */
    setToken: function setToken(tokenOrOptions) {
      var token = typeof tokenOrOptions === 'string' ? tokenOrOptions : tokenOrOptions && tokenOrOptions.token;
      if (typeof token !== 'string' || token.length < 4) {
        return Promise.reject(new Error('MwriSecure.setToken: a token string is required'));
      }
      var trimmed = token.replace(/^\s+|\s+$/g, '');
      return callNative('setToken', { token: trimmed }).then(function (result) {
        try {
          rawSet(TOKEN_KEY, trimmed);
        } catch (e) {
          logFailure('localStorage mirror', e);
        }
        return result;
      });
    },

    /** getToken() -> {token: string|null, locked: boolean}. */
    getToken: function getToken() {
      return callNative('getToken', {});
    },

    /** clearToken() -> {ok:true}; also drops the web session so the UI logs out. */
    clearToken: function clearToken() {
      return callNative('clearToken', {}).then(function (result) {
        rawRemove(TOKEN_KEY);
        rawRemove(SESSION_KEY);
        dispatchAuthChange('token-cleared');
        return result;
      });
    },

    /** isBiometricAvailable() -> {available, enrolled, reason?}. */
    isBiometricAvailable: function isBiometricAvailable() {
      return callNative('isBiometricAvailable', {});
    },

    /**
     * setBiometricGate(true|false) or setBiometricGate({enabled}) -> {ok:true}.
     * Rejects with BIOMETRIC_UNAVAILABLE (cannot be enabled here) or LOCKED (unlock first before
     * turning the gate off while the session is still locked).
     */
    setBiometricGate: function setBiometricGate(enabledOrOptions) {
      var enabled =
        typeof enabledOrOptions === 'boolean'
          ? enabledOrOptions
          : !!(enabledOrOptions && enabledOrOptions.enabled);
      return callNative('setBiometricGate', { enabled: enabled });
    },

    /**
     * unlockWithBiometric() -> {unlocked:true}; rejects with code CANCELED / BIOMETRIC_UNAVAILABLE
     * / BIOMETRIC_LOCKOUT / BIOMETRIC_ERROR / PROMPT_IN_PROGRESS. On success the pending boot
     * restore is re-run so a gated session lands back in localStorage.
     */
    unlockWithBiometric: function unlockWithBiometric() {
      return callNative('unlockWithBiometric', {}).then(function (result) {
        if (restoreSettled) {
          restoreSettled = false;
          restoreToken();
        }
        return result;
      });
    },

    /** True when the plugin is registered and reachable right now. */
    isAvailable: function isAvailable() {
      return !!plugin();
    }
  };

  MwriNative.secure = secure;

  // -------------------------------------------------------------------------------------------
  // Boot sequence
  // -------------------------------------------------------------------------------------------

  installStorageMirror();

  // The web app keeps the token in memory (`authManager.sessionToken`) and only clears the
  // localStorage key, so watch auth changes to mirror tokens that never pass through setItem.
  window.addEventListener(
    'auth:change',
    function (event) {
      try {
        var detail = event && event.detail;
        if (detail && detail.source === 'native-secure') return; // our own event
        var auth = window.authManager;
        if (!auth) return; // nothing to mirror yet
        var token = typeof auth.sessionToken === 'string' && auth.sessionToken ? auth.sessionToken : '';
        if (token) {
          callNative('setToken', { token: token }).catch(function (e) {
            logFailure('setToken(auth-change)', e);
          });
          return;
        }
        if (!hasActiveSession()) {
          callNative('clearToken', {}).catch(function (e) {
            logFailure('clearToken(auth-change-logout)', e);
          });
        }
      } catch (e) {
        logFailure('auth:change handler', e);
      }
    },
    false
  );

  // Resume/bfcache: the WebView may keep the page while the app goes away; a retry costs nothing
  // because restoreToken() is idempotent once it has settled.
  try {
    window.addEventListener('pageshow', restoreToken, false);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) restoreToken();
    }, false);
  } catch (e) {
    logFailure('lifecycle hooks', e);
  }

  // Earliest possible restore: everything above is synchronous, so the getToken() round-trip is
  // already in flight before the deferred app bundles execute.
  restoreWhenReady(Date.now() + BOOT_POLL_DEADLINE_MS);
})();
