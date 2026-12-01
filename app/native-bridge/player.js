// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/* =============================================================================
 * MwriFlix native bridge — player shim  (contract §3.1)
 *
 * Plain ES5, no imports, no bundler: `scripts/sync-web.mjs` concatenates this file
 * into www/native-bridge.js right after native-bridge/index.js.
 *
 * Responsibilities
 *   1. Replace window.mxPlayer.play() so the site opens the native ExoPlayer screen
 *      instead of the <video> modal — but only inside the Capacitor app.
 *   2. Keep localStorage["mwri_progress_<movieId>"] in sync with native playback so
 *      the web UI (resume banner, "continue watching") keeps working.
 *   3. Always fall back to the original web player when the native call fails, so
 *      playback never dead-ends — EXCEPT for plain http:// sources (and sources the
 *      native player already failed on once): the page is https, so the browser
 *      blocks those as mixed content and the web player can only show a dead-end
 *      banner. Those sources are native-only, and if the native screen cannot take
 *      them the user is told to download the file instead.
 *   4. Expose window.MwriNative.player = { open, close, setSpeed, isPlaying }.
 *   5. Mark the page root with data-mwri-native so the site's CSS/JS can tell it is
 *      running inside the app shell.
 *
 * On the website (no Capacitor) this file returns immediately and touches nothing.
 * ========================================================================== */
(function () {
    'use strict';

    var LOG_PREFIX = '[mwri-native-player]';
    var PROGRESS_PREFIX = 'mwri_progress_';
    var MIN_SAVE_SECONDS = 5;      // same "don't persist the first seconds" rule as player.js
    var NEAR_END_RATIO = 0.95;     // player.js ignores resume points this close to the end
    var RESUME_MIN_SECONDS = 15;   // player.js only offers to resume beyond 15s
    var PATCH_POLL_MS = 150;
    var PATCH_POLL_LIMIT = 140;    // ~21s of retries while the site builds its player

    // Shown when the native player rejected a source that the web player cannot save either
    // (plain http:// media on this https page, or a source that already failed once).
    var WEB_UNAVAILABLE_MESSAGE = 'پخش در اپ ممکن نشد — فایل را دانلود کنید';

    // Page-root marker so the site's CSS/JS can tell it is running inside the Android shell.
    var MARKER_ATTR = 'data-mwri-native';

    // Sources the native player already failed on. They must not be handed back to the web
    // player later in the session (see WEB_UNAVAILABLE_MESSAGE above).
    var failedSources = {};        // normalised url -> true

    // --- Bail out completely outside the native app -------------------------------

    if (typeof window === 'undefined' || !window || typeof document === 'undefined') {
        return;
    }

    var Cap = window.Capacitor;
    if (!Cap) {
        return;
    }

    var nativePlatform = false;
    try {
        nativePlatform = typeof Cap.isNativePlatform === 'function'
            ? !!Cap.isNativePlatform()
            : !!Cap.isNative;
    } catch (e) {
        nativePlatform = false;
    }
    if (!nativePlatform) {
        return;
    }

    // index.js (loaded before this shim) creates window.MwriNative. Stay defensive anyway.
    if (!window.MwriNative || typeof window.MwriNative !== 'object') {
        window.MwriNative = {};
    }
    var MwriNative = window.MwriNative;
    if (MwriNative.isNative !== true) {
        MwriNative.isNative = true;
    }

    // Tell the site (CSS/JS) that this is the app shell. Re-applied by bootstrap() once the
    // document element exists.
    markPageRoot();

    // --- Tiny utilities -----------------------------------------------------------

    function log() {
        try {
            console.log.apply(console, [LOG_PREFIX].concat(Array.prototype.slice.call(arguments)));
        } catch (e) { /* logging must never throw */ }
    }

    function warn() {
        try {
            console.warn.apply(console, [LOG_PREFIX].concat(Array.prototype.slice.call(arguments)));
        } catch (e) { /* logging must never throw */ }
    }

    function noop() { /* intentional */ }

    function num(value, fallback) {
        var parsed = typeof value === 'number' ? value : parseFloat(value);
        return (typeof parsed === 'number' && isFinite(parsed)) ? parsed : fallback;
    }

    function asString(value) {
        return (value === null || value === undefined) ? '' : String(value);
    }

    /** Plain http:// media can only play in the native player: the page itself is https. */
    function isHttpUrl(url) {
        return /^http:\/\//i.test(asString(url).trim());
    }

    function sourceKey(url) {
        return asString(url).trim();
    }

    function markSourceFailed(url) {
        var key = sourceKey(url);
        if (!key) {
            return;
        }
        if (failedSources[key] === true) {
            return;
        }
        failedSources[key] = true;
        log('source marked as failed for the native-only path', key);
    }

    function hasSourceFailed(url) {
        var key = sourceKey(url);
        return !!key && failedSources[key] === true;
    }

    /**
     * Page-root marker (`html[data-mwri-native]`). documentElement may not exist yet at
     * document-start, so every caller is guarded and bootstrap() sets it again.
     */
    function markPageRoot() {
        try {
            if (document.documentElement) {
                document.documentElement.setAttribute(MARKER_ATTR, '1');
            }
        } catch (e) {
            /* the marker must never break the page */
        }
    }

    function toast(message) {
        if (!message) {
            return;
        }
        try {
            if (window.app && typeof window.app.showToast === 'function') {
                window.app.showToast(message);
                return;
            }
        } catch (e) {
            warn('showToast failed', e);
        }
        log(message);
    }

    // --- Capacitor plugin access ---------------------------------------------------

    var cachedPlugin = null;

    function resolvePlugin() {
        if (cachedPlugin) {
            return cachedPlugin;
        }
        var cap = window.Capacitor;
        if (!cap) {
            return null;
        }
        try {
            if (cap.Plugins && cap.Plugins.MwriPlayer) {
                cachedPlugin = cap.Plugins.MwriPlayer;
                return cachedPlugin;
            }
        } catch (e) {
            warn('Capacitor.Plugins access failed', e);
        }
        if (typeof cap.registerPlugin === 'function') {
            try {
                cachedPlugin = cap.registerPlugin('MwriPlayer');
            } catch (e2) {
                warn('registerPlugin(MwriPlayer) failed', e2);
                cachedPlugin = null;
            }
        }
        return cachedPlugin;
    }

    function callNative(method, payload) {
        var plugin = resolvePlugin();
        if (!plugin || typeof plugin[method] !== 'function') {
            return Promise.reject(new Error('MwriPlayer.' + method + ' is unavailable'));
        }
        try {
            var result = plugin[method](payload || {});
            if (result && typeof result.then === 'function') {
                return result;
            }
            return Promise.resolve(result);
        } catch (e) {
            warn('MwriPlayer.' + method + ' threw', e);
            return Promise.reject(e);
        }
    }

    // --- Progress persistence (shared with the web player) --------------------------

    function progressKey(movieId) {
        return PROGRESS_PREFIX + asString(movieId);
    }

    function readProgress(movieId) {
        if (movieId === null || movieId === undefined || movieId === '') {
            return null;
        }
        try {
            var raw = window.localStorage.getItem(progressKey(movieId));
            if (!raw) {
                return null;
            }
            var data = JSON.parse(raw);
            if (!data || typeof data.currentTime !== 'number' || !isFinite(data.currentTime) || data.currentTime <= 0) {
                return null;
            }
            return data;
        } catch (e) {
            warn('readProgress failed', e);
            return null;
        }
    }

    function writeProgress(movieId, positionSec, durationSec) {
        if (movieId === null || movieId === undefined || movieId === '') {
            return;
        }
        var position = num(positionSec, 0);
        var duration = num(durationSec, 0);
        if (position < MIN_SAVE_SECONDS) {
            return;
        }
        if (duration > 0 && position >= duration * NEAR_END_RATIO) {
            // Effectively finished: the web player deletes the key on 'ended'.
            clearProgress(movieId);
            return;
        }
        try {
            window.localStorage.setItem(progressKey(movieId), JSON.stringify({
                currentTime: Math.floor(position),
                duration: Math.floor(duration),
                updatedAt: Date.now()
            }));
        } catch (e) {
            warn('writeProgress failed', e);
        }
    }

    function clearProgress(movieId) {
        if (movieId === null || movieId === undefined || movieId === '') {
            return;
        }
        try {
            window.localStorage.removeItem(progressKey(movieId));
        } catch (e) {
            warn('clearProgress failed', e);
        }
    }

    function resumePositionFor(movieId) {
        var data = readProgress(movieId);
        if (!data) {
            return 0;
        }
        if (data.currentTime <= RESUME_MIN_SECONDS) {
            return 0;
        }
        var duration = num(data.duration, 0);
        if (duration > 0 && data.currentTime >= duration * NEAR_END_RATIO) {
            return 0;
        }
        return Math.floor(data.currentTime);
    }

    // --- Session state ------------------------------------------------------------

    var active = null;          // { movie, url, quality, sources, movieId, title, opened, fallbackDone }
    var activeMovieId = '';
    var lastPositionSec = 0;
    var lastDurationSec = 0;
    var listening = false;
    var listeners = [];
    var sessionToken = 0;

    function isCurrentSession(movieId) {
        if (!active) {
            return false;
        }
        if (movieId === null || movieId === undefined || movieId === '') {
            return true;
        }
        return !active.movieId || asString(active.movieId) === asString(movieId);
    }

    function removeListeners() {
        sessionToken += 1;
        var pending = listeners;
        listeners = [];
        listening = false;
        for (var i = 0; i < pending.length; i++) {
            safeRemove(pending[i]);
        }
    }

    function safeRemove(handle) {
        try {
            if (handle && typeof handle.remove === 'function') {
                var result = handle.remove();
                if (result && typeof result.then === 'function') {
                    result.then(noop, noop);
                }
            }
        } catch (e) {
            warn('listener removal failed', e);
        }
    }

    function attachListeners() {
        if (listening) {
            return;
        }
        var plugin = resolvePlugin();
        if (!plugin || typeof plugin.addListener !== 'function') {
            warn('MwriPlayer.addListener is unavailable; native events will not reach the page');
            return;
        }
        listening = true;
        var token = sessionToken;

        function on(eventName, handler) {
            try {
                var promise = plugin.addListener(eventName, function (payload) {
                    try {
                        handler(payload || {});
                    } catch (e) {
                        warn('handler for ' + eventName + ' failed', e);
                    }
                });
                if (promise && typeof promise.then === 'function') {
                    promise.then(function (handle) {
                        if (token !== sessionToken) {
                            safeRemove(handle);
                        } else {
                            listeners.push(handle);
                        }
                    }, function (error) {
                        warn('addListener(' + eventName + ') failed', error);
                    });
                } else if (promise) {
                    listeners.push(promise);
                }
            } catch (e) {
                warn('addListener(' + eventName + ') threw', e);
            }
        }

        on('playerProgress', handleProgress);
        on('playerEnded', handleEnded);
        on('playerClosed', handleClosed);
        on('playerError', handleError);
        on('playerReady', handleReady);
    }

    function finishSession() {
        active = null;
        activeMovieId = '';
        lastPositionSec = 0;
        lastDurationSec = 0;
        removeListeners();
    }

    // --- Native events -------------------------------------------------------------

    function handleProgress(payload) {
        var movieId = asString(payload.movieId) || activeMovieId;
        var position = num(payload.position, undefined);
        if (position === undefined) {
            position = num(payload.positionMs, 0) / 1000;
        }
        var duration = num(payload.duration, undefined);
        if (duration === undefined) {
            duration = num(payload.durationMs, 0) / 1000;
        }
        lastPositionSec = position;
        lastDurationSec = duration;
        writeProgress(movieId, position, duration);
    }

    function handleReady(payload) {
        if (payload.audioUnsupported) {
            toast('صدای این فایل در این دستگاه پشتیبانی نمی‌شود؛ پخش بی‌صدا ادامه می‌یابد.');
        }
        log('native player ready', payload.videoCodec || '?', payload.audioCodec || '?');
    }

    function handleEnded(payload) {
        var movieId = asString(payload.movieId) || activeMovieId;
        clearProgress(movieId);
        if (isCurrentSession(payload.movieId)) {
            finishSession();
        }
    }

    function handleClosed(payload) {
        var movieId = asString(payload.movieId) || activeMovieId;
        var position = num(payload.position, undefined);
        if (position === undefined) {
            position = num(payload.positionMs, 0) / 1000;
        }
        var duration = num(payload.duration, undefined);
        if (duration === undefined) {
            duration = num(payload.durationMs, 0) / 1000;
        }
        var ended = !!payload.ended;

        if (ended || (duration > 0 && position >= duration * NEAR_END_RATIO)) {
            clearProgress(movieId);
        } else if (position > 0) {
            writeProgress(movieId, position, duration);
        }
        if (isCurrentSession(payload.movieId)) {
            finishSession();
        }
    }

    function handleError(payload) {
        var code = asString(payload.code) || 'UNKNOWN';
        var message = asString(payload.message) || 'خطای پخش';

        if (!isCurrentSession(payload.movieId)) {
            warn('stale playerError ignored', code, message);
            return;
        }
        warn('native playback failed', code, message);

        // Persist where we got to so a retry (native or web) can resume there.
        if (active && active.movieId && lastPositionSec > MIN_SAVE_SECONDS) {
            writeProgress(active.movieId, lastPositionSec, lastDurationSec);
        }

        markSourceFailed(active ? active.url : '');

        if (active && active.nativeOnly) {
            // The source is plain http:// (the browser blocks it on this https page) or the native
            // player already failed on it: the web player is not a fallback that can work.
            warn('web fallback suppressed for a native-only source');
            toast(WEB_UNAVAILABLE_MESSAGE);
            finishSession();
            return;
        }

        fallbackToWeb(code, message);
    }

    // --- Fallback to the web player -------------------------------------------------

    var originalPlay = null;
    var originalThis = null;

    function fallbackMessage(code) {
        if (code === 'CODEC') {
            return 'این فرمت در پلیر داخلی پشتیبانی نمی‌شود؛ پخش با پلیر وب ادامه می‌یابد.';
        }
        if (code === 'NETWORK') {
            return 'اتصال به سرور پخش برقرار نشد؛ پخش با پلیر وب ادامه می‌یابد.';
        }
        return 'پخش در پلیر داخلی ممکن نشد؛ پخش با پلیر وب ادامه می‌یابد.';
    }

    function fallbackToWeb(code, message) {
        var session = active;
        if (!session) {
            warn('no active session to fall back from');
            return;
        }
        if (session.nativeOnly) {
            // Mixed content / previously failed source: the web player would only show the
            // "مرورگر پخش مستقیم را مسدود کرد" banner. Tell the user what actually works.
            warn('web fallback suppressed for a native-only source', code, message);
            toast(WEB_UNAVAILABLE_MESSAGE);
            finishSession();
            return;
        }
        if (session.fallbackDone) {
            log('fallback already handled for this session');
            return;
        }
        session.fallbackDone = true;

        if (typeof originalPlay !== 'function') {
            warn('original mxPlayer.play is unavailable; cannot fall back', code, message);
            finishSession();
            return;
        }

        toast(fallbackMessage(code));
        var args = [session.movie, session.url, session.quality, session.sources];
        // The native screen is done; release the session before the web player takes over.
        finishSession();
        try {
            originalPlay.apply(originalThis || window.mxPlayer || window, args);
        } catch (e) {
            warn('web player fallback failed', e);
            toast('پخش این فیلم در حال حاضر ممکن نیست.');
        }
    }

    // --- Argument handling ---------------------------------------------------------

    function movieKey(movie) {
        if (!movie || typeof movie !== 'object') {
            return '';
        }
        if (movie.id !== null && movie.id !== undefined && movie.id !== '') {
            return asString(movie.id);
        }
        if (movie.movieId !== null && movie.movieId !== undefined && movie.movieId !== '') {
            return asString(movie.movieId);
        }
        return '';
    }

    function titleFor(movie) {
        if (!movie || typeof movie !== 'object') {
            return '';
        }
        try {
            if (window.app && typeof window.app.getItemTitles === 'function') {
                var titles = window.app.getItemTitles(movie);
                if (titles && titles.main) {
                    return asString(titles.main);
                }
            }
        } catch (e) {
            warn('getItemTitles failed', e);
        }
        return asString(movie.title);
    }

    function subtitleFor(movie) {
        if (!movie || typeof movie !== 'object') {
            return '';
        }
        var candidates = ['subtitleUrl', 'subtitle_url', 'subtitle'];
        for (var i = 0; i < candidates.length; i++) {
            var value = movie[candidates[i]];
            if (typeof value === 'string' && value) {
                return value;
            }
        }
        return '';
    }

    function normaliseSources(allSources) {
        var out = [];
        if (!allSources || !allSources.length) {
            return out;
        }
        for (var i = 0; i < allSources.length; i++) {
            var source = allSources[i];
            if (!source || typeof source !== 'object') {
                continue;
            }
            var url = typeof source.url === 'string' ? source.url : '';
            if (!url) {
                continue;
            }
            out.push({
                quality: asString(source.quality),
                url: url
            });
        }
        return out;
    }

    function buildSession(movie, url, quality, allSources) {
        if (!movie || typeof movie !== 'object') {
            return null;
        }
        if (typeof url !== 'string' || !url) {
            return null;
        }
        var httpSource = isHttpUrl(url);
        return {
            movie: movie,
            url: url,
            quality: typeof quality === 'string' ? quality : asString(quality),
            sources: normaliseSources(allSources),
            movieId: movieKey(movie),
            title: titleFor(movie),
            subtitleUrl: subtitleFor(movie),
            opened: false,
            fallbackDone: false,
            // "Native only" sources never reach the web player: plain http:// media would be
            // blocked as mixed content, and a source that failed natively once already proved
            // the web player is not the answer.
            httpSource: httpSource,
            nativeOnly: httpSource || hasSourceFailed(url),
            nativeOpened: false
        };
    }

    function openNativePlayer(session) {
        var options = {
            url: session.url,
            title: session.title,
            quality: session.quality,
            sources: session.sources
        };
        if (session.movieId) {
            options.movieId = session.movieId;
        }
        if (session.subtitleUrl) {
            options.subtitleUrl = session.subtitleUrl;
        }
        var resumePosition = resumePositionFor(session.movieId);
        if (resumePosition > 0) {
            options.startPositionSec = resumePosition;
        }

        attachListeners();
        return callNative('open', options).then(function (result) {
            // Resolving counts as "the native player took the request", even for a partial
            // result (audioUnsupported / timedOut): after this point a native-only source must
            // never be handed back to the web player.
            session.nativeOpened = true;
            if (active === session) {
                session.opened = true;
            }
            if (result && result.audioUnsupported) {
                toast('صدای این فایل در این دستگاه پشتیبانی نمی‌شود؛ پخش بی‌صدا ادامه می‌یابد.');
            }
            log('native player opened', session.movieId || '(no id)',
                session.httpSource ? '(http source)' : '');
            return result;
        }, function (error) {
            var code = (error && error.code) ? asString(error.code) : 'UNKNOWN';
            warn('native open failed', code, error && error.message);
            markSourceFailed(session.url);

            if (session.nativeOnly) {
                // The web player cannot play this source (mixed content / known failure), so do
                // not send the user into the "مرورگر پخش مستقیم را مسدود کرد" dead end.
                if (active === session) {
                    session.fallbackDone = true;
                    toast(WEB_UNAVAILABLE_MESSAGE);
                    finishSession();
                } else {
                    log('native-only session was replaced; no fallback needed');
                }
                throw error;
            }

            fallbackToWeb(code, error && error.message);
            throw error;
        });
    }

    // --- mxPlayer.play interception ------------------------------------------------

    var patchTarget = null;

    function nativeAvailable() {
        if (!window.MwriNative || window.MwriNative.isNative !== true) {
            return false;
        }
        return !!resolvePlugin();
    }

    function patchPlay(playerArg) {
        var player = playerArg || window.mxPlayer;
        if (!player || typeof player.play !== 'function') {
            return false;
        }
        if (player.play.__mwriNativePatched) {
            return true;
        }

        originalPlay = player.play;
        originalThis = player;
        patchTarget = player;

        var patched = function (movie, url, quality, allSources) {
            var nativeOnly = isHttpUrl(url) || hasSourceFailed(url);

            if (!nativeAvailable() && !nativeOnly) {
                // No native plugin (unexpected, but never lose playback): use the web player.
                return originalPlay.apply(originalThis, [movie, url, quality, allSources]);
            }
            var session = buildSession(movie, url, quality, allSources);
            if (!session) {
                // Unusable payload: never lose the request to a strict guard.
                return originalPlay.apply(originalThis, [movie, url, quality, allSources]);
            }
            if (active && !active.fallbackDone) {
                // A previous session is still attached to the native screen; drop it.
                warn('replacing an open native session');
                finishSession();
            }
            active = session;
            activeMovieId = session.movieId;
            lastPositionSec = 0;
            lastDurationSec = 0;

            if (session.nativeOnly) {
                log('native-only source: the web player is skipped',
                    session.httpSource ? 'http://' : 'source failed natively before');
            }

            openNativePlayer(session).catch(noop); // rejection already toasts / falls back
            return undefined;
        };

        patched.__mwriNativePatched = true;
        try {
            player.play = patched;
        } catch (e) {
            warn('cannot patch mxPlayer.play', e);
            return false;
        }
        markPageRoot();
        log('mxPlayer.play intercepted for the native player');
        return true;
    }

    /**
     * The site creates window.mxPlayer when its own bundle finishes. Polling every 150 ms is
     * enough most of the time, but a click in the gap lets the web player open first (and the
     * mixed-content banner is then already on screen). This trap patches the instance at the
     * moment the site assigns it; polling stays as the engine-compatibility fallback.
     */
    function trapPlayerAssignment() {
        if (window.mxPlayer) {
            return patchPlay(window.mxPlayer);
        }
        try {
            var stored = window.mxPlayer;
            Object.defineProperty(window, 'mxPlayer', {
                configurable: true,
                enumerable: true,
                get: function () { return stored; },
                set: function (value) {
                    stored = value;
                    markPageRoot();
                    try {
                        patchPlay(value);
                    } catch (e) {
                        warn('cannot patch mxPlayer on assignment', e);
                    }
                }
            });
            log('window.mxPlayer assignment trapped; the native player wins the first click too');
            return false;
        } catch (e) {
            warn('cannot trap window.mxPlayer; falling back to polling', e);
            return false;
        }
    }

    function bootstrap() {
        markPageRoot();
        if (trapPlayerAssignment()) {
            return;
        }
        var attempts = 0;
        var timer = window.setInterval(function () {
            attempts += 1;
            if (patchPlay()) {
                window.clearInterval(timer);
                return;
            }
            if (attempts >= PATCH_POLL_LIMIT) {
                window.clearInterval(timer);
                warn('mxPlayer.play never appeared; the native player stays inactive');
            }
        }, PATCH_POLL_MS);
        // Also retry once the page is fully loaded (app.js may build the player late).
        if (typeof window.addEventListener === 'function') {
            window.addEventListener('load', function () {
                markPageRoot();
                if (patchPlay()) {
                    window.clearInterval(timer);
                }
            });
        }
    }

    // --- Public API: window.MwriNative.player --------------------------------------

    var playerApi = (MwriNative.player && typeof MwriNative.player === 'object') ? MwriNative.player : {};

    playerApi.open = function (options) {
        var opts = options || {};
        if (!opts.url) {
            return Promise.reject(new Error('MwriNative.player.open: "url" is required'));
        }
        attachListeners();
        return callNative('open', opts);
    };

    playerApi.close = function () {
        return callNative('close').then(function (result) {
            return result || { closed: true };
        });
    };

    playerApi.setSpeed = function (speed) {
        var value = num(speed, 1);
        return callNative('setSpeed', { speed: value });
    };

    playerApi.isPlaying = function () {
        return callNative('isPlaying').then(function (result) {
            return !!(result && result.playing);
        });
    };

    playerApi.isNative = true;
    MwriNative.player = playerApi;

    if (typeof document !== 'undefined') {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', bootstrap);
        } else {
            bootstrap();
        }
    }
})();
