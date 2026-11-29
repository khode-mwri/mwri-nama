/**
 * MwriNative core shim (injected into the WebView before the site bundles).
 *
 * Exists ONLY inside the Android app. On the website every other shim and the
 * site itself must behave exactly as before, so everything here is opt-in and
 * guarded by `isNative`.
 */
(function () {
  'use strict';

  var cap = window.Capacitor;
  var isNative = !!(cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform());

  var MwriNative = (window.MwriNative = window.MwriNative || {});

  MwriNative.isNative = isNative;
  MwriNative.platform = isNative && typeof cap.getPlatform === 'function' ? cap.getPlatform() : 'web';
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
})();
