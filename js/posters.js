// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * MwriFlix — catalogue thumbnails → real TMDB posters.
 *
 * Why this exists:
 * The upstream catalogue publishes thumbnails only (185x278 … 300x445 px,
 * 11-29 KB). Every card on the site is therefore blurry, no matter what the CSS
 * asks for. The server (`/api/posters`, see mwri-core/src/proxy/posters.js)
 * resolves the real TMDB artwork per item and caches it in D1; this file is the
 * browser side of that cache:
 *
 *   1. watch the card grid (MutationObserver + 200 ms debounce) and, on scroll,
 *      collect the images that are near the viewport;
 *   2. resolve each image to its catalogue id — from `data-item-id` when the app
 *      renders it, otherwise by matching the (proxied) image URL against the
 *      item list the app already holds (`window.app.currentContentList`);
 *   3. ask `/api/posters` ONCE per batch of <= 30 ids, strictly one request in
 *      flight at a time;
 *   4. swap `img.src` to the TMDB URL that comes back, preloading it first so the
 *      card never flashes empty, and fall back to the original thumbnail if the
 *      new image fails;
 *   5. remember every answer in sessionStorage (`mw_poster_cache_v1`, ~600
 *      entries) so scrolling back is instant and the next render costs nothing.
 *
 * Design constraints, all deliberate:
 *   - The TMDB image host is filtered inside Iran, so the swap points at the
 *     same same-origin `/api/img?url=…` proxy the rest of the site uses
 *     (reuses `window.app.getProxiedImageUrl` when it exists).
 *   - Nothing here may ever break the page: every entry point is wrapped, and the
 *     failure mode of the whole file is "the catalogue thumbnails stay".
 *   - ES5 syntax only (this file is loaded raw, not minified, exactly like
 *     js/player-compat.js), no module imports.
 *
 * Public API (for the player / details page):
 *   window.MwriPosters.upgrade(ids)   ids: [id, …] or [{ id, title, year, type }]
 *                                     → upgrades every card/detail image whose id
 *                                       is known already; returns false only when
 *                                       the input is unusable.
 *   window.MwriPosters.refresh()      force a rescan (after manual DOM work).
 *
 * API contract used here:
 *   POST /api/posters  {"items":[{ id, title, year, type }]}
 *        → 200 {"<id>": { "poster": "https://image.tmdb.org/t/p/w780/…",
 *                         "backdrop": "https://image.tmdb.org/t/p/w1280/…" }}
 *        Ids the server has no artwork for are absent from the map.
 *   GET  /api/posters?ids=1,2,3 → the same map, cache hits only (no TMDB call).
 */
(function () {
    'use strict';

    /* -----------------------------------------------------------------------
     * Configuration
     * --------------------------------------------------------------------- */

    var ENDPOINT = '/api/posters';
    var STORE_KEY = 'mw_poster_cache_v1';
    var STORE_MAX = 600;          // entries kept in sessionStorage
    var BATCH_MAX = 30;           // mirrors the server-side cap
    var DEBOUNCE_MS = 200;        // render/scroll settle time
    var BACKOFF_MS = 60 * 1000;   // after a failed batch, stay quiet this long
    var VIEWPORT_MARGIN = 2;      // screens above/below still count as "near"

    /** Catalogue host, kept in sync with app.js getProxiedImageUrl(). */
    var CATALOGUE_HOST_PATTERN = /(^|\.)server-hi-speed-iran\.info$/i;

    /**
     * In-app cap on proxied upgrades per rolling minute: the Worker's `/api/img`
     * bucket is 30/min per IP and every proxied bitmap counts against it
     * (RATE_LIMIT_CONFIG['tmdb-backdrop'] = 30 in mwri-core). The hero and the
     * detail backdrop draw from the same bucket, so the poster sweep must leave
     * them room. Website behaviour is untouched (the budget is native-only).
     */
    var NATIVE_UPGRADE_PER_MINUTE = 10;
    var nativeUpgrade = { startedAt: 0, count: 0 };

    function nativeUpgradeBudget() {
        var now = Date.now();
        if (!nativeUpgrade.startedAt || now - nativeUpgrade.startedAt > 60000) {
            nativeUpgrade.startedAt = now;
            nativeUpgrade.count = 0;
        }
        if (nativeUpgrade.count >= NATIVE_UPGRADE_PER_MINUTE) return false;
        nativeUpgrade.count += 1;
        return true;
    }

    /* -----------------------------------------------------------------------
     * State
     * --------------------------------------------------------------------- */

    var state = {
        queue: [],            // [{ id, title, year, type }]
        queued: {},           // id -> true (de-dupe inside the queue)
        inFlightIds: {},      // id -> true (part of the batch currently on the wire)
        tried: {},            // id -> true (asked once this session, no answer)
        inFlight: false,
        timer: 0,
        backoffUntil: 0,
        cacheOnly: false,     // set when POST is unavailable and GET works
        scanning: false,
        observer: null,
        cache: null,
        started: false
    };

    /* -----------------------------------------------------------------------
     * Small helpers (all failure-tolerant)
     * --------------------------------------------------------------------- */

    function noop() {}

    function toArray(value) {
        var out = [];
        if (!value) return out;
        if (value.length === undefined) return [value];
        for (var i = 0; i < value.length; i += 1) out.push(value[i]);
        return out;
    }

    function text(value) {
        return value === undefined || value === null ? '' : String(value);
    }

    /** Current app instance, or null (it is assigned as `window.app`). */
    function app() {
        try {
            return window.app && typeof window.app === 'object' ? window.app : null;
        } catch (e) {
            return null;
        }
    }

    /**
     * "/api/img?url=https%3A%2F%2Fhost%2Fx.jpg" → "https://host/x.jpg".
     * A plain URL is returned unchanged, so both the proxied and the raw form of
     * an image resolve to the same key.
     */
    function catalogKey(src) {
        if (!src) return '';
        var match = /[?&]url=([^&]*)/.exec(src);
        if (match) {
            try {
                return decodeURIComponent(match[1]);
            } catch (e) {
                return match[1];
            }
        }
        return src;
    }

    function withoutProtocol(url) {
        return text(url).replace(/^https?:\/\//i, '');
    }

    function hostOf(url) {
        try {
            return new URL(url, window.location.href).hostname;
        } catch (e) {
            return '';
        }
    }

    function isCatalogueImage(url) {
        var host = hostOf(catalogKey(url));
        if (!host) return false;
        if (CATALOGUE_HOST_PATTERN.test(host)) return true;
        // Anything that is not already TMDB artwork or a placeholder is a
        // candidate; the id lookup below is what actually decides.
        return !/^(image\.tmdb\.org)$/i.test(host);
    }

    /** Route a TMDB URL through the same edge image proxy the site uses. */
    function proxiedImage(url) {
        if (!url) return '';
        try {
            var instance = app();
            if (instance && typeof instance.getProxiedImageUrl === 'function') {
                var proxied = instance.getProxiedImageUrl(url);
                if (proxied) return proxied;
            }
        } catch (e) {}
        // Fallback: TMDB is blocked inside Iran, so proxy it ourselves. The path
        // is made absolute where the shim offers that, because the app's page
        // origin (https://localhost) is not the API origin.
        if (/^https?:\/\/image\.tmdb\.org\//i.test(url)) {
            return (window.mwriApi ? window.mwriApi('/api/img') : '/api/img') + '?url=' + encodeURIComponent(url);
        }
        return url;
    }

    /**
     * The URL to actually put on the <img>.
     *
     * Inside the app a proxied `/api/img?…` target cannot be hot-linked: the
     * Worker only serves it with the `X-Mwri-App` attestation, and a header
     * cannot be attached to an image request (see js/config.js, mwriImage.load).
     * The bytes are therefore fetched and come back as a `blob:` URL. On the
     * website — and for any URL the proxy is not involved in — this resolves to
     * the input unchanged, so nothing changes there.
     *
     * Never rejects: '' means "no displayable bitmap, keep the catalogue thumb".
     */
    function displayTarget(target) {
        try {
            var loader = window.mwriImage;
            if (loader && loader.isNative === true && typeof loader.load === 'function') {
                // One proxied bitmap = one unit of the Worker's 30/min /api/img
                // bucket, which the hero and the detail backdrop share. Measured
                // on 2026-12-09: a 45-request burst answered 34x200 then 429, and
                // a first render asks for ~30 poster upgrades alone — which is
                // exactly what left the hero without a backdrop. The sweep is
                // therefore capped; the remaining cards keep their catalogue
                // thumbnails, which the owner already sees as "fine".
                if (!nativeUpgradeBudget()) return Promise.resolve('');
                return Promise.resolve(loader.load(target)).then(
                    function (display) {
                        return display || '';
                    },
                    function () {
                        return '';
                    }
                );
            }
        } catch (e) {}
        return Promise.resolve(target);
    }

    /* -----------------------------------------------------------------------
     * sessionStorage cache: { v: 1, items: { id: { p, b, t } } }
     * --------------------------------------------------------------------- */

    function loadCache() {
        if (state.cache) return state.cache;
        var store = { v: 1, items: {} };
        try {
            var raw = window.sessionStorage.getItem(STORE_KEY);
            if (raw) {
                var parsed = JSON.parse(raw);
                if (parsed && parsed.v === 1 && parsed.items && typeof parsed.items === 'object') {
                    store = parsed;
                }
            }
        } catch (e) {
            // Private mode / disabled storage: stay in memory for this page view.
        }
        state.cache = store;
        return store;
    }

    function cacheGet(id) {
        var store = loadCache();
        var entry = store.items[id];
        return entry && typeof entry === 'object' ? entry : null;
    }

    function cachePut(id, poster, backdrop) {
        var store = loadCache();
        store.items[id] = { p: poster || null, b: backdrop || null, t: Date.now() };
        pruneCache(store);
    }

    /** Keep the newest STORE_MAX entries (pruning is LRU-by-write-time). */
    function pruneCache(store) {
        var keys = [];
        for (var key in store.items) {
            if (Object.prototype.hasOwnProperty.call(store.items, key)) keys.push(key);
        }
        if (keys.length <= STORE_MAX) return;
        keys.sort(function (a, b) {
            return (store.items[a].t || 0) - (store.items[b].t || 0);
        });
        var excess = keys.length - STORE_MAX;
        for (var i = 0; i < excess; i += 1) delete store.items[keys[i]];
    }

    function saveCache() {
        try {
            var serialized = JSON.stringify(state.cache || loadCache());
            window.sessionStorage.setItem(STORE_KEY, serialized);
        } catch (e) {
            // Quota exceeded: drop the oldest half and try once more.
            try {
                var store = loadCache();
                var keys = [];
                for (var key in store.items) {
                    if (Object.prototype.hasOwnProperty.call(store.items, key)) keys.push(key);
                }
                keys.sort(function (a, b) {
                    return (store.items[a].t || 0) - (store.items[b].t || 0);
                });
                for (var i = 0; i < Math.floor(keys.length / 2); i += 1) delete store.items[keys[i]];
                window.sessionStorage.setItem(STORE_KEY, JSON.stringify(store));
            } catch (e2) {
                // Give up: the page works without the cache.
            }
        }
    }

    /* -----------------------------------------------------------------------
     * Item lookup: id <-> catalogue metadata (from the app's own lists)
     * --------------------------------------------------------------------- */

    /**
     * Build a lookup for the currently rendered list(s):
     *   byUrl : "https://provider/poster.jpg" -> item id
     *   meta  : id -> { title, year, type }
     * Rebuilt on every scan; the lists are small (<= 250 items).
     */
    function buildIndex() {
        var index = { byUrl: {}, meta: {} };
        var instance = app();
        var lists = [];
        if (instance) {
            if (instance.currentContentList) lists.push(instance.currentContentList);
            if (instance.selectedMovie) lists.push([instance.selectedMovie]);
        }
        for (var l = 0; l < lists.length; l += 1) {
            var items = toArray(lists[l]);
            for (var i = 0; i < items.length; i += 1) {
                var item = items[i];
                if (!item || item.id === undefined || item.id === null) continue;
                var id = String(item.id);
                if (!index.meta[id]) {
                    index.meta[id] = {
                        title: text(item.title).trim(),
                        year: text(item.year).trim(),
                        type: text(item.type).trim() || 'movie'
                    };
                }
                var urls = [item.image, item.cover];
                for (var u = 0; u < urls.length; u += 1) {
                    var url = text(urls[u]).trim();
                    if (!url) continue;
                    var key = catalogKey(url);
                    if (key) index.byUrl[key] = id;
                    if (key) index.byUrl[withoutProtocol(key)] = id;
                }
            }
        }
        return index;
    }

    /** Resolve the catalogue id an <img> belongs to, or ''. */
    function itemIdOf(img, index) {
        var id = img.getAttribute('data-item-id');
        if (!id && typeof img.closest === 'function') {
            var holder = img.closest('[data-item-id]');
            if (holder) id = holder.getAttribute('data-item-id');
        }
        if (id) return text(id).trim();

        // No id attribute (today's app.js): match the image URL against the list.
        var candidates = [img.getAttribute('src'), img.currentSrc, img.src];
        for (var i = 0; i < candidates.length; i += 1) {
            var raw = text(candidates[i]);
            if (!raw) continue;
            var key = catalogKey(raw);
            if (key && index.byUrl[key]) return index.byUrl[key];
            var bare = withoutProtocol(key);
            if (bare && index.byUrl[bare]) return index.byUrl[bare];
        }
        return '';
    }

    /* -----------------------------------------------------------------------
     * Image swap
     * --------------------------------------------------------------------- */

    /**
     * Point `img` at `posterUrl` — preloading first, so the card shows the old
     * thumbnail until the new bitmap is decode-ready (no empty flash), then
     * falling back to the original src if the swap fails.
     */
    // One decode per URL: the same film appears in several rows, and every copy
    // used to create its own `new Image()` preload for the identical bitmap.
    var preloaded = {};
    function preloadDisplay(display) {
        if (preloaded[display]) return preloaded[display];
        var task = new Promise(function (resolve) {
            try {
                var preload = new Image();
                preload.onload = function () { resolve(true); };
                preload.onerror = function () { resolve(false); }; // Keep the catalogue thumbnail, silently.
                preload.src = display;
            } catch (e) {
                resolve(false);
            }
        });
        preloaded[display] = task;
        return task;
    }

    function applyToImage(img, posterUrl) {
        if (!img || img.__mwriPosterApplied) return;
        var target = proxiedImage(posterUrl);
        if (!target) return;
        if (img.getAttribute('src') === target) {
            img.__mwriPosterApplied = true;
            return;
        }

        try {
            var original = text(img.getAttribute('src'));
            var previousHandler = img.onerror;

            displayTarget(target).then(function (display) {
                // No displayable bitmap (upgrade 404 / fetch refused): the catalogue
                // thumbnail already on the card stays, and no torn icon appears.
                if (!display) return;

                preloadDisplay(display).then(function (ok) {
                    if (!ok) return;
                    try {
                        img.__mwriPosterOriginal = original;
                        img.__mwriPosterApplied = true;
                        // Lazily-loaded like the catalogue image it replaces.
                        img.loading = 'lazy';
                        img.onerror = function () {
                            // 1st failure: back to the catalogue thumbnail.
                            if (img.__mwriPosterOriginal && img.getAttribute('src') !== img.__mwriPosterOriginal) {
                                img.src = img.__mwriPosterOriginal;
                                return;
                            }
                            // 2nd failure: hand the element back to the app's handler.
                            img.onerror = previousHandler;
                            if (typeof previousHandler === 'function') {
                                try {
                                    previousHandler.call(img, arguments[0]);
                                } catch (e) {}
                            }
                        };
                        img.src = display;
                    } catch (e) {}
                });
            });
        } catch (e) {
            // Never let an image swap break the render pass.
        }
    }

    function applyToId(id, index, imgs) {
        var entry = cacheGet(id);
        if (!entry || !entry.p) return;
        try {
            var nodes = imgs || document.querySelectorAll('img');
            for (var i = 0; i < nodes.length; i += 1) {
                var img = nodes[i];
                if (img.__mwriPosterApplied) continue;
                if (itemIdOf(img, index) === id) applyToImage(img, entry.p);
            }
        } catch (e) {}
    }

    /* -----------------------------------------------------------------------
     * Batching: one request in flight, at most BATCH_MAX ids per request
     * --------------------------------------------------------------------- */

    function enqueue(item) {
        if (!item || !item.id) return;
        // `inFlightIds` is what stops the duplicate POST: once a batch is on the
        // wire its ids leave `queued`, so a scan/render during that window used to
        // re-enqueue the same ids and POST them a second time when the batch landed.
        if (state.queued[item.id] || state.tried[item.id] || state.inFlightIds[item.id]) return;
        state.queued[item.id] = true;
        state.queue.push(item);
    }

    function scheduleFlush() {
        if (state.timer) return;
        state.timer = window.setTimeout(function () {
            state.timer = 0;
            flush();
        }, DEBOUNCE_MS);
    }

    function flush() {
        if (state.inFlight) {
            // Never two batches at once: try again once the current one lands.
            scheduleFlush();
            return;
        }
        if (!state.queue.length) return;
        if (Date.now() < state.backoffUntil) return; // Server unhappy: stay quiet.

        var batch = state.queue.splice(0, BATCH_MAX);
        for (var i = 0; i < batch.length; i += 1) {
            delete state.queued[batch[i].id];
            state.inFlightIds[batch[i].id] = true;
        }
        if (!batch.length) return;

        state.inFlight = true;
        requestBatch(batch)
            .then(function (map) {
                applyResults(batch, map);
            })
            .catch(function () {
                // Endpoint missing/blocked: keep the catalogue images and back off
                // so a broken deploy cannot turn into a request storm.
                state.backoffUntil = Date.now() + BACKOFF_MS;
            })
            .then(function () {
                for (var j = 0; j < batch.length; j += 1) delete state.inFlightIds[batch[j].id];
                state.inFlight = false;
                if (state.queue.length) scheduleFlush();
            });
    }

    function postBatch(batch) {
        var payload = [];
        for (var i = 0; i < batch.length; i += 1) {
            payload.push({
                id: batch[i].id,
                title: batch[i].title || '',
                year: batch[i].year || '',
                type: batch[i].type || 'movie'
            });
        }
        return window
            .fetch(ENDPOINT, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify({ items: payload })
            })
            .then(function (response) {
                if (!response.ok) {
                    var error = new Error('posters: ' + response.status);
                    error.status = response.status;
                    throw error;
                }
                return response.json();
            });
    }

    function getBatch(batch) {
        var ids = [];
        for (var i = 0; i < batch.length; i += 1) ids.push(encodeURIComponent(batch[i].id));
        return window
            .fetch(ENDPOINT + '?ids=' + ids.join(','), {
                method: 'GET',
                headers: { Accept: 'application/json' },
                credentials: 'same-origin'
            })
            .then(function (response) {
                if (!response.ok) throw new Error('posters: ' + response.status);
                return response.json();
            });
    }

    /** Resolve one batch → Promise<map>; degrades to GET when POST is missing. */
    function requestBatch(batch) {
        if (state.cacheOnly) return getBatch(batch);
        return postBatch(batch).then(null, function (error) {
            var status = error && error.status;
            if (status === 404 || status === 405 || status === 501) {
                state.cacheOnly = true;
                return getBatch(batch);
            }
            throw error;
        });
    }

    function applyResults(batch, map) {
        if (!map || typeof map !== 'object') return;
        var index = buildIndex();
        var imgs = null;
        try {
            imgs = document.querySelectorAll('img');
        } catch (e) {
            imgs = null;
        }
        // Group the rendered images by item id once, instead of re-walking every
        // image for every answered id (O(batch x images) DOM reads per POST).
        var imagesById = {};
        if (imgs) {
            for (var n = 0; n < imgs.length; n += 1) {
                var node = imgs[n];
                if (!node || node.__mwriPosterApplied) continue;
                var nodeId = itemIdOf(node, index);
                if (!nodeId) continue;
                if (!imagesById[nodeId]) imagesById[nodeId] = [];
                imagesById[nodeId].push(node);
            }
        }
        for (var i = 0; i < batch.length; i += 1) {
            var id = batch[i].id;
            var entry = map[id];
            if (entry && entry.poster) {
                cachePut(id, entry.poster, entry.backdrop || null);
                var nodes = imagesById[id] || [];
                for (var m = 0; m < nodes.length; m += 1) {
                    if (!nodes[m].__mwriPosterApplied) applyToImage(nodes[m], entry.poster);
                }
                continue;
            }
            // No artwork. Only remember this as a negative when we actually sent a
            // title (i.e. the server really asked TMDB); an id we could not
            // describe must stay retryable for a later batch that has metadata.
            if (batch[i].title) cachePut(id, null, null);
            // Ask at most once per session either way: the server has its own
            // 7-day negative cache, and a scroll loop must not burn the budget.
            state.tried[id] = true;
        }
        saveCache();
    }

    /* -----------------------------------------------------------------------
     * Scanning
     * --------------------------------------------------------------------- */

    function isNearViewport(img) {
        try {
            if (typeof img.getBoundingClientRect !== 'function') return true;
            var rect = img.getBoundingClientRect();
            if (!rect || (!rect.width && !rect.height)) return true; // hidden: let it be
            var height = window.innerHeight || 800;
            var margin = height * VIEWPORT_MARGIN;
            return rect.top < height + margin && rect.bottom > -margin;
        } catch (e) {
            return true;
        }
    }

    function scan() {
        if (state.scanning) return;
        state.scanning = true;
        try {
            if (!document || !document.querySelectorAll) return;
            var index = buildIndex();
            var imgs = document.querySelectorAll('img');
            var requested = false;
            for (var i = 0; i < imgs.length; i += 1) {
                var img = imgs[i];
                if (!img || img.__mwriPosterApplied) continue;
                if (!isNearViewport(img)) continue;

                var src = text(img.getAttribute('src'));
                if (src.indexOf(ENDPOINT) !== -1) continue; // never look at our own fetch
                if (/^data:/i.test(src)) continue;

                var id = itemIdOf(img, index);
                if (!id) continue;
                if (!isCatalogueImage(src) && !img.getAttribute('data-item-id')) continue;

                var cached = cacheGet(id);
                if (cached) {
                    // Cache hit (or a known negative answer): no request needed.
                    if (cached.p) applyToImage(img, cached.p);
                    continue;
                }

                var meta = index.meta[id] || { title: '', year: '', type: 'movie' };
                enqueue({ id: id, title: meta.title, year: meta.year, type: meta.type });
                requested = true;
            }
            if (requested) scheduleFlush();
        } catch (e) {
            // A scan must never break rendering.
        } finally {
            state.scanning = false;
        }
    }

    /* -----------------------------------------------------------------------
     * Wiring: MutationObserver on the grid + scroll/rescan
     * --------------------------------------------------------------------- */

    function debouncedScan() {
        scheduleScan();
    }

    var scanTimer = 0;
    function scheduleScan() {
        if (scanTimer) return;
        scanTimer = window.setTimeout(function () {
            scanTimer = 0;
            scan();
        }, DEBOUNCE_MS);
    }

    function observeGrid() {
        if (state.observer || typeof window.MutationObserver !== 'function') return;
        try {
            state.observer = new window.MutationObserver(debouncedScan);
            // The grid itself is what re-renders (`#main-cards-grid`), but the
            // details view and the user lists build cards elsewhere too, so watch
            // the whole body: the debounce keeps the cost at one cheap scan.
            var target = document.getElementById('main-cards-grid') || document.body;
            if (target) {
                state.observer.observe(target, { childList: true, subtree: true });
            }
            if (target !== document.body && document.body) {
                state.observer.observe(document.body, { childList: true, subtree: true });
            }
        } catch (e) {
            // No observer: the scroll listener and refresh() still work.
        }
    }

    function onScroll() {
        scheduleScan();
    }

    function start() {
        if (state.started) return;
        state.started = true;
        try {
            observeGrid();
            window.addEventListener('scroll', onScroll, { passive: true });
            window.addEventListener('resize', onScroll, { passive: true });
            window.addEventListener('pagehide', saveCache);
        } catch (e) {}
        scan();
    }

    function ready(fn) {
        try {
            if (!document || !document.readyState) return fn();
            if (document.readyState === 'loading') {
                document.addEventListener('DOMContentLoaded', fn, false);
                return;
            }
            fn();
        } catch (e) {
            fn();
        }
    }

    /* -----------------------------------------------------------------------
     * Public API
     * --------------------------------------------------------------------- */

    /**
     * Upgrade specific ids (player / details page). Accepts `[id, …]` or
     * `[{ id, title, year, type }, …]`. Returns false only for unusable input;
     * every failure inside is silent.
     */
    function upgrade(ids) {
        try {
            var list = toArray(ids);
            if (!list.length) return false;
            var index = buildIndex();
            var accepted = 0;
            for (var i = 0; i < list.length; i += 1) {
                var raw = list[i];
                var id = '';
                var meta = null;
                if (raw === undefined || raw === null) continue;
                if (typeof raw === 'object') {
                    id = text(raw.id).trim();
                    meta = {
                        title: text(raw.title).trim(),
                        year: text(raw.year).trim(),
                        type: text(raw.type).trim() || 'movie'
                    };
                } else {
                    id = text(raw).trim();
                }
                if (!id) continue;
                accepted += 1;
                // An explicit upgrade() is the caller's way of asking again for an
                // id this page already tried, so clear the session-wide "tried".
                delete state.tried[id];
                var cached = cacheGet(id);
                if (cached) {
                    if (cached.p) applyToId(id, index);
                    continue;
                }
                var known = meta || index.meta[id];
                if (!known) {
                    // No metadata: GET can still hit the server cache, so queue it
                    // with an empty title (the server omits it when it has no row).
                    known = { title: '', year: '', type: 'movie' };
                }
                enqueue({ id: id, title: known.title, year: known.year, type: known.type });
            }
            if (accepted) {
                scan();
                scheduleFlush();
            }
            return accepted > 0;
        } catch (e) {
            return false;
        }
    }

    function refresh() {
        try {
            scan();
            return true;
        } catch (e) {
            return false;
        }
    }

    try {
        window.MwriPosters = {
            version: '1.0.0',
            upgrade: upgrade,
            refresh: refresh,
            // Exposed for the details page/player and for debugging in the console.
            _state: state
        };
    } catch (e) {
        // If even this fails there is nothing left to do; the page keeps working.
    }

    ready(start);
})();
