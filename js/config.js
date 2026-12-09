// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * MwriFlix — runtime configuration and the app's transport shim.
 *
 * Why this exists
 * ---------------
 * The Android shell used to load the live website (`server.url` in
 * capacitor.config.json), so the app died whenever the site did and every request
 * was same-origin by accident. The app now loads its bundled `www/` from the APK,
 * which means the pages' own origin is `https://localhost`: a relative `/api/...`
 * would resolve there and fail.
 *
 * Instead of rewriting the 40+ call sites (and every future one), this file patches
 * the two transport entry points the app uses — `window.fetch` and the
 * `HTMLMediaElement.src` setter — so a same-origin `/api/...` path becomes the
 * absolute API URL **only inside the app**. In a browser the whole file is a no-op.
 *
 * Nothing here trusts the app: the Worker still verifies the `X-Mwri-App`
 * attestation header (app/native-bridge/client.js) for every request.
 */
(function () {
    'use strict';

    var API_BASE = 'https://mwri.app';

    function detectNative() {
        try {
            if (window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform()) {
                return true;
            }
        } catch (e) { /* ignore */ }
        try {
            if (window.location.protocol === 'capacitor:') return true;
            // The app's WebView serves the bundle from https://localhost. A browser on
            // that hostname is a local dev server, so require a second signal: either the
            // native bridge (injected at document start) or Capacitor's own global.
            if (window.location.hostname === 'localhost') {
                if (window.MwriNative) return true;
                if (window.Capacitor) return true;
            }
        } catch (e) { /* ignore */ }
        return false;
    }

    var isNative = detectNative();

    /** True for the API paths this shim is allowed to rewrite. */
    function isApiPath(value) {
        return typeof value === 'string' && value.charAt(0) === '/' && value.indexOf('/api/') === 0;
    }

    function resolve(path) {
        if (!isNative || !isApiPath(path)) return path;
        return API_BASE + path;
    }

    window.MWRI_CONFIG = {
        isNative: isNative,
        apiBase: isNative ? API_BASE : '',
        siteBase: API_BASE
    };

    /** Public helper for code that wants to be explicit instead of relying on the shim. */
    window.mwriApi = function (path) {
        return resolve(path);
    };

    /* -----------------------------------------------------------------------
     * Images: the one transport an <img> cannot use, and what to do about it
     *
     * Measured against the deployed Worker (2026-12-09):
     *
     *   GET /api/img?url=…   Referer: https://mwri.app/      -> 200 image/jpeg
     *   GET /api/img?url=…   Origin:  https://localhost      -> 403
     *        {"error":"این نسخه از برنامه معتبر نیست…"}
     *   GET /api/img?url=… ×45 from one IP                   -> 34 × 200, then 429
     *        (RATE_LIMIT_CONFIG['tmdb-backdrop'] = 30/min, shared by the hero,
     *         the detail backdrop and every poster upgrade)
     *
     * So an image request made by the APK has two ways to die: it is judged as
     * the app origin (which needs the `X-Mwri-App` attestation header that an
     * `<img src>` or a CSS `background-image` physically cannot carry), and the
     * 30/min budget is spent long before a home screen has painted. The
     * native bridge only attaches the header to `fetch()`.
     *
     * Capacitor's WebViewLocalServer makes the bundled case worse: at the app
     * origin an extensionless path is answered with index.html, so `/api/img?…`
     * never even leaves the WebView — it comes back as an HTML document that
     * fails to decode.
     *
     * `mwriImage.load()` therefore fetches the bytes through the attested
     * `fetch()` (which this file rewrites to the API origin) and hands back a
     * `blob:` URL the <img>/CSS can display. In a browser it resolves to the
     * input unchanged, so the website keeps hot-linking the proxy exactly as
     * before. Callers must treat '' as "no bitmap" and keep their fallback —
     * that is what stops a failed image from becoming a torn-image icon.
     * --------------------------------------------------------------------- */

    /** Above this many cached bitmaps, the oldest blob: URLs are revoked. */
    var IMAGE_CACHE_MAX = 60;

    /**
     * `/api/img?…` and `https://mwri.app/api/img?…` both mean "the Worker has to
     * fetch these bytes". Returns the relative form (the one the fetch wrappers
     * know how to route and attest) or ''.
     */
    function apiImagePath(value) {
        if (isApiPath(value)) return value;
        if (typeof value === 'string' && value.indexOf(API_BASE + '/api/') === 0) {
            return value.slice(API_BASE.length);
        }
        return '';
    }

    var imageCache = Object.create(null);
    var imageCacheKeys = [];
    var canBlob = isNative && typeof window.URL === 'function' &&
        typeof window.URL.createObjectURL === 'function' &&
        typeof window.Blob === 'function';

    function rememberImage(key, promise) {
        imageCache[key] = promise;
        imageCacheKeys.push(key);
        while (imageCacheKeys.length > IMAGE_CACHE_MAX) {
            var evicted = imageCacheKeys.shift();
            var dropped = imageCache[evicted];
            delete imageCache[evicted];
            try {
                if (dropped && typeof dropped.then === 'function') {
                    dropped.then(function (blobUrl) {
                        if (blobUrl) window.URL.revokeObjectURL(blobUrl);
                    }, function () {});
                }
            } catch (e) { /* a failed revoke is harmless */ }
        }
    }

    window.mwriImage = {
        isNative: isNative,

        /** Absolute API URL for an image path; unchanged in a browser. */
        url: function (path) {
            return resolve(path);
        },

        /**
         * Displayable URL for an image. A provider-host bitmap is reachable
         * directly and is returned as-is; a proxied `/api/img?…` target is
         * fetched through the attested `fetch()` and resolves to a `blob:` URL.
         * Never rejects: a failure resolves to '' so the caller can fall back
         * instead of painting a broken image.
         */
        load: function (src) {
            if (!src || typeof src !== 'string') return Promise.resolve('');
            var path = apiImagePath(src);
            if (!canBlob || !path) return Promise.resolve(src);

            var cached = imageCache[src];
            if (cached) return cached;

            var task = window
                .fetch(path, { credentials: 'omit' })
                .then(function (response) {
                    if (!response || !response.ok) throw new Error('image: ' + (response && response.status));
                    return response.blob();
                })
                .then(function (blob) {
                    return window.URL.createObjectURL(blob);
                })
                .catch(function () {
                    // Drop the memoised failure so a later slide may retry.
                    delete imageCache[src];
                    var at = imageCacheKeys.indexOf(src);
                    if (at !== -1) imageCacheKeys.splice(at, 1);
                    return '';
                });

            rememberImage(src, task);
            return task;
        }
    };

    if (!isNative) return;

    // 1) fetch
    try {
        var nativeFetch = window.fetch;
        if (typeof nativeFetch === 'function') {
            window.fetch = function (input, init) {
                try {
                    if (isApiPath(input)) {
                        input = API_BASE + input;
                    } else if (input && typeof input === 'object' && typeof input.url === 'string' && isApiPath(new URL(input.url, window.location.href).pathname)) {
                        // A Request object built from a relative path: rebuild it against
                        // the API origin so the browser does not resolve it locally.
                        var u = new URL(input.url, API_BASE);
                        input = new Request(u.toString(), input);
                    }
                } catch (e) { /* fall through with the original input */ }
                return nativeFetch.call(this, input, init);
            };
        }
    } catch (e) { /* keep the original fetch */ }

    // 2) <video src="/api/stream..."> and <img src="/api/img...">
    //    A relative API path is wrong in the app (the page origin is https://localhost),
    //    and leaving it there is what made every poster show a broken image.
    try {
        var proto = window.HTMLMediaElement && window.HTMLMediaElement.prototype;
        var descriptor = proto && Object.getOwnPropertyDescriptor(proto, 'src');
        if (descriptor && typeof descriptor.set === 'function' && typeof descriptor.get === 'function') {
            Object.defineProperty(proto, 'src', {
                configurable: true,
                enumerable: descriptor.enumerable,
                get: function () {
                    return descriptor.get.call(this);
                },
                set: function (value) {
                    descriptor.set.call(this, resolve(value));
                }
            });
        }
    } catch (e) { /* keep the original setter */ }

    try {
        var imgProto = window.HTMLImageElement && window.HTMLImageElement.prototype;
        var imgDescriptor = imgProto && Object.getOwnPropertyDescriptor(imgProto, 'src');
        if (imgDescriptor && typeof imgDescriptor.set === 'function' && typeof imgDescriptor.get === 'function') {
            Object.defineProperty(imgProto, 'src', {
                configurable: true,
                enumerable: imgDescriptor.enumerable,
                get: function () {
                    return imgDescriptor.get.call(this);
                },
                set: function (value) {
                    imgDescriptor.set.call(this, resolve(value));
                }
            });
        }
    } catch (e) { /* keep the original setter */ }

    // 3) setAttribute('src', …) bypasses the property setter above.
    try {
        var setAttribute = window.Element && window.Element.prototype && window.Element.prototype.setAttribute;
        if (typeof setAttribute === 'function') {
            window.Element.prototype.setAttribute = function (name, value) {
                if (typeof name === 'string' && name.toLowerCase() === 'src') {
                    return setAttribute.call(this, name, resolve(value));
                }
                return setAttribute.call(this, name, value);
            };
        }
    } catch (e) { /* keep the original method */ }

    // 4) inline background-image styles (the hero slider, card shells)
    try {
        var styleProto = window.CSSStyleDeclaration && window.CSSStyleDeclaration.prototype;
        var bgDescriptor = styleProto && Object.getOwnPropertyDescriptor(styleProto, 'backgroundImage');
        if (bgDescriptor && typeof bgDescriptor.set === 'function') {
            Object.defineProperty(styleProto, 'backgroundImage', {
                configurable: true,
                enumerable: bgDescriptor.enumerable,
                get: function () {
                    return bgDescriptor.get.call(this);
                },
                set: function (value) {
                    // url("/api/img?...") inside a cssText string
                    var rewritten = typeof value === 'string'
                        ? value.replace(/url\((['"]?)(\/api\/[^'")]+)\1\)/g, function (all, quote, path) {
                            return 'url(' + quote + resolve(path) + quote + ')';
                        })
                        : value;
                    bgDescriptor.set.call(this, rewritten);
                }
            });
        }
    } catch (e) { /* keep the original setter */ }

    // 5) XMLHttpRequest (older code paths)
    try {
        var open = window.XMLHttpRequest && window.XMLHttpRequest.prototype && window.XMLHttpRequest.prototype.open;
        if (typeof open === 'function') {
            window.XMLHttpRequest.prototype.open = function (method, url) {
                var args = Array.prototype.slice.call(arguments);
                args[1] = resolve(url);
                return open.apply(this, args);
            };
        }
    } catch (e) { /* keep the original open */ }
})();
