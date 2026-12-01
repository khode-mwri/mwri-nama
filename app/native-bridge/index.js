// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * MwriNative core shim (injected into the WebView before the site bundles).
 *
 * Exists ONLY inside the Android app. On the website every other shim and the
 * site itself must behave exactly as before, so everything here is opt-in and
 * guarded by `isNative`.
 *
 * Injection changed with the "load the real origin" fix
 * -----------------------------------------------------
 * The app now navigates to https://mwri.app and MainActivity injects this
 * bundle (assets/public/native-bridge.js, built by `npm run sync:web`) at
 * document start with WebViewCompat.addDocumentStartJavaScript(). Capacitor
 * registers its own document-start runtime first, so `window.Capacitor` is
 * normally already defined when this file runs - but registration order is an
 * implementation detail we do not want to bet the app on.
 *
 * Readiness gate
 * --------------
 * The whole setup therefore runs inside whenCapacitorReady():
 *   - if `window.Capacitor.isNativePlatform` already exists, run immediately
 *     (this is the normal document-start path, so the shims below this file in
 *     the concatenation still see a fully populated window.MwriNative);
 *   - otherwise poll every 20 ms for up to 4 s, and also wake up on
 *     DOMContentLoaded / a one-time `capacitorready` or `capacitor:ready` event;
 *   - on timeout fall back to `isNative = false` (plain website behaviour).
 *
 * `window.MwriNativeReady` is a tiny promise-like flag published synchronously
 * by this file: `.then(cb)`, `.ready`, `.isNative`. The feature shims can poll
 * it when they happen to execute before the gate resolved (old-WebView
 * fallback path, where this file is injected on page load, after the site).
 * It is additive; no existing shim has to use it.
 */
(function () {
  'use strict';

  // Injected twice (document-start registration + the onPageLoaded fallback in
  // MainActivity, or a re-injection after a config change): keep the first one.
  if (window.MwriNativeReady) return;

  var POLL_INTERVAL_MS = 20;
  var POLL_TIMEOUT_MS = 4000;

  var waiters = [];
  var settled = false;

  function asFunction(value) {
    return typeof value === 'function';
  }

  function fire(callback, value) {
    if (!asFunction(callback)) return;
    try {
      setTimeout(function () {
        try {
          callback(value);
        } catch (e) {
          /* a waiter must never break the page */
        }
      }, 0);
    } catch (e) {
      /* setTimeout unavailable: run synchronously, still guarded */
      try {
        callback(value);
      } catch (ignored) {}
    }
  }

  /**
   * Promise-like readiness flag. Deliberately tiny and ES5: `then` returns the
   * same flag so `Ready.then(fn)` chains read naturally, and `ready` can be
   * polled from a timer without allocating anything.
   */
  var MwriNativeReady = {
    ready: false,
    isNative: false,
    platform: 'web',
    then: function (onReady) {
      if (settled) {
        fire(onReady, window.MwriNative);
      } else if (asFunction(onReady)) {
        waiters.push(onReady);
      }
      return MwriNativeReady;
    },
    catch: function (onRejected) {
      // Readiness never rejects: a timeout is a valid "not native" answer and
      // is reported through the ready flag instead. Exists so that code written
      // against the promise API does not throw when it calls `.catch()`.
      return MwriNativeReady;
    }
  };

  window.MwriNativeReady = MwriNativeReady;

  function settle(MwriNative) {
    if (settled) return;
    settled = true;
    MwriNativeReady.ready = true;
    MwriNativeReady.isNative = !!(MwriNative && MwriNative.isNative);
    MwriNativeReady.platform = (MwriNative && MwriNative.platform) || 'web';
    var pending = waiters;
    waiters = [];
    for (var i = 0; i < pending.length; i++) fire(pending[i], MwriNative);
    dispatchReadyEvent();
  }

  function dispatchReadyEvent() {
    try {
      var detail = { isNative: MwriNativeReady.isNative, platform: MwriNativeReady.platform };
      var event = null;
      if (typeof window.CustomEvent === 'function') {
        event = new window.CustomEvent('mwrinativeready', { detail: detail });
      } else if (document.createEvent) {
        event = document.createEvent('CustomEvent');
        event.initCustomEvent('mwrinativeready', false, false, detail);
      }
      if (event) window.dispatchEvent(event);
    } catch (e) {
      /* the event is a convenience, never a requirement */
    }
  }

  /** Returns the Capacitor runtime object, or null while it is still absent. */
  function findCapacitor() {
    try {
      var cap = window.Capacitor;
      if (!cap) return null;
      // Capacitor 4+ (and the 8.x runtime injected at document start).
      if (typeof cap.isNativePlatform === 'function') return cap;
      // Very old runtimes only exposed the boolean.
      if (typeof cap.isNative === 'boolean') return cap;
      return null;
    } catch (e) {
      return null;
    }
  }

  /** Runs `callback(cap)` as soon as Capacitor exists; null means "timeout". */
  function whenCapacitorReady(callback) {
    var initial = findCapacitor();
    if (initial) {
      callback(initial);
      return;
    }

    var done = false;
    var startedAt = 0;
    var timer = null;

    function cleanup() {
      if (timer !== null) {
        try {
          clearInterval(timer);
        } catch (e) {}
        timer = null;
      }
      try {
        document.removeEventListener('DOMContentLoaded', attempt, false);
        window.removeEventListener('capacitorready', attempt, false);
        window.removeEventListener('capacitor:ready', attempt, false);
      } catch (e) {}
    }

    function finish(cap) {
      if (done) return;
      done = true;
      cleanup();
      callback(cap || null);
    }

    function attempt() {
      if (done) return;
      var cap = findCapacitor();
      if (cap) finish(cap);
    }

    try {
      document.addEventListener('DOMContentLoaded', attempt, false);
      window.addEventListener('capacitorready', attempt, false);
      window.addEventListener('capacitor:ready', attempt, false);
    } catch (e) {}

    startedAt = Date.now();
    try {
      timer = setInterval(function () {
        attempt();
        if (done) return;
        if (Date.now() - startedAt >= POLL_TIMEOUT_MS) finish(null);
      }, POLL_INTERVAL_MS);
    } catch (e) {
      // No timers at all: give the synchronous answer we have right now.
      finish(null);
    }
  }

  /**
   * Defines the public window.MwriNative shape. Called exactly once, after the
   * readiness gate resolved; `cap` is null on the timeout path.
   */
  function install(cap) {
    var isNative = false;
    if (cap) {
      try {
        isNative = typeof cap.isNativePlatform === 'function'
          ? !!cap.isNativePlatform()
          : !!cap.isNative;
      } catch (e) {
        isNative = false;
      }
    }

    var MwriNative = (window.MwriNative = window.MwriNative || {});

    MwriNative.isNative = isNative;
    MwriNative.platform = isNative && cap && typeof cap.getPlatform === 'function'
      ? cap.getPlatform()
      : 'web';
    MwriNative.version = '1.0.0';

    MwriNative.log = function () {
      try {
        var args = Array.prototype.slice.call(arguments);
        args.unshift('[MwriNative]');
        console.log.apply(console, args);
      } catch (e) {
        /* never break the page for a log line */
      }
    };

    MwriNative.warn = function () {
      try {
        var args = Array.prototype.slice.call(arguments);
        args.unshift('[MwriNative]');
        console.warn.apply(console, args);
      } catch (e) {}
    };

    /** Returns a Capacitor plugin instance or null (never throws). */
    MwriNative.plugin = function (name) {
      if (!isNative) return null;
      try {
        return (cap.Plugins && cap.Plugins[name]) || null;
      } catch (e) {
        return null;
      }
    };

    /** Promise-based plugin call that rejects instead of throwing synchronously. */
    MwriNative.call = function (pluginName, method) {
      var options = arguments.length > 2 ? arguments[2] : {};
      var plugin = MwriNative.plugin(pluginName);
      if (!plugin || typeof plugin[method] !== 'function') {
        return Promise.reject(new Error('plugin unavailable: ' + pluginName + '.' + method));
      }
      try {
        return Promise.resolve(plugin[method](options || {}));
      } catch (e) {
        return Promise.reject(e);
      }
    };

    /** Subscribes to a plugin event; returns an unsubscribe function. */
    MwriNative.listen = function (pluginName, eventName, handler) {
      var plugin = MwriNative.plugin(pluginName);
      if (!plugin || typeof plugin.addListener !== 'function') {
        return function () {};
      }
      var handle = null;
      try {
        handle = plugin.addListener(eventName, function (payload) {
          try {
            handler(payload);
          } catch (e) {
            MwriNative.warn('listener threw for ' + eventName, e);
          }
        });
      } catch (e) {
        return function () {};
      }
      return function () {
        try {
          if (handle && typeof handle.remove === 'function') handle.remove();
        } catch (e) {}
      };
    };

    /** Uses the site's own toast so native and web messages look identical. */
    MwriNative.toast = function (message) {
      try {
        if (window.app && typeof window.app.showToast === 'function') {
          window.app.showToast(message);
        }
      } catch (e) {}
    };

    /** Tag the document so CSS can use .is-native when it needs to. */
    function markDocument() {
      try {
        document.documentElement.classList.add(isNative ? 'is-native' : 'is-webview-web');
        if (!isNative) return;
        document.addEventListener(
          'backbutton',
          function (event) {
            try {
              if (window.mxPlayer && typeof window.mxPlayer.isOpen === 'function' && window.mxPlayer.isOpen()) {
                event.preventDefault();
                window.mxPlayer.close(false);
              }
            } catch (e) {}
          },
          false
        );
      } catch (e) {}
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', markDocument, false);
    } else {
      markDocument();
    }

    settle(MwriNative);
  }

  whenCapacitorReady(function (cap) {
    install(cap);
  });
})();
