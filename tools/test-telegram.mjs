#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * tools/test-telegram.mjs — dependency-free harness for the Telegram content pipeline.
 *
 * Why: the channel is produced by a cron Worker that posts straight into production, so
 * every rule that decides *what* gets posted (photo quality gate, caption escaping,
 * 1024-char clamping, 429/400 recovery, one-post-per-slot) needs a test that runs in
 * milliseconds with no network and no Telegram credentials.
 *
 * What is stubbed
 *   - `globalThis.fetch`: TMDB search, the content provider API, `image.tmdb.org`,
 *     Gemini and the Bot API all answer from in-process fakes. Every call is recorded.
 *   - `env.DB`: a minimal in-memory D1 that understands exactly the statements the
 *     module issues (locks, telegram_posts, telegram_news, telegram_movie_slots).
 *   - `Date.now`: frozen only inside the autopilot/slot test, so the Tehran 12:00 slot
 *     is deterministic.
 *
 * Covered rules
 *   1. the photo chain prefers the largest TMDB asset (backdrop `original`, then w1280),
 *   2. it falls back to the TMDB poster (`original`, then w780) when no backdrop works,
 *   3. a portrait layout prefers the poster,
 *   4. a provider thumbnail (300–500 px `poster_thumb`) is only used when TMDB has no
 *      asset at all, and that choice is logged as `photo_source=provider_thumb`,
 *   5. `image.tmdb.org` is probed tolerantly (any `image/*`, with or without
 *      `content-length`), while unknown hosts keep the strict gate,
 *   6. it rejects `.webp`, non-image content types, 0-byte and >10 MB bodies and
 *      lazy-load/1×1 placeholders,
 *   7. every interpolated value is HTML-escaped (`&`, `<`, `>`),
 *   8. captions clamp to <= 1024 chars without cutting a tag (and re-close the tags),
 *   9. a Telegram 400 falls back to a text-only post (and then to plain text),
 *  10. a 429 waits exactly the advertised `retry_after`,
 *  11. the same movie slot never posts twice.
 *
 * Run:  node tools/test-telegram.mjs      (exit code 1 when anything FAILs)
 */

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/*
 * The server half (src/, _worker.js) is proprietary and lives in the private
 * repository `khode-mwri/mwri-core`; this repository publishes the site only, so
 * a plain clone has no src/ and this suite has nothing to import. Skip (exit 0)
 * instead of failing `npm run check`. To run it for real, use a tree that holds
 * both halves — `./deploy.sh --dry-run` in mwri-core builds one in `site/` — and
 * run `node tools/test-telegram.mjs` from there.
 */
if (!existsSync(fileURLToPath(new URL('../src/', import.meta.url)))) {
    console.log('SKIP  test-telegram: no src/ in this checkout — the backend is private (khode-mwri/mwri-core).');
    process.exit(0);
}

const {
    CAPTION_LIMIT,
    escapeHtml,
    trimAtWordBoundary,
    clampHtml,
    buildMovieCaption,
    buildNewsCaption,
    resolveBestPhoto,
    resolveMoviePhoto,
    sendTelegramPost,
    sendCuratedItemToTelegram,
    processHollywoodNews,
    handleScheduledAutopilot,
    resetPhotoProbeCache
} = await import('../src/telegram/index.js');

/* -------------------------------------------------------------------------- */
/* Tiny test runner                                                           */
/* -------------------------------------------------------------------------- */

let passed = 0;
const failures = [];

async function test(name, fn) {
    const before = net.telegram.length;
    try {
        await fn();
        passed += 1;
        console.log(`PASS  ${name}`);
    } catch (err) {
        failures.push({ name, message: err && err.message ? err.message : String(err) });
        console.log(`FAIL  ${name}`);
        console.log(`      ${failures[failures.length - 1].message}`);
    } finally {
        if (net.telegram.length === before) {
            // no cross-test leakage of queued Bot API responses
        }
    }
}

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
    if (actual !== expected) {
        throw new Error(`${message} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
    }
}

/* -------------------------------------------------------------------------- */
/* Fake network                                                               */
/* -------------------------------------------------------------------------- */

let telegramSeq = 1000;

const net = {
    calls: [],
    telegram: [],       // [{ method, body }]
    telegramScript: [], // queued responders: ({ method, body }) => Response
    image: {},          // url -> { status, contentType, contentLength } | { HEAD: {...}, GET: {...} }
    tmdbResults: [],
    catalog: [],
    providerItem: null,
    gemini: '',
    rss: null          // { url, xml } — a single live feed for the news path
};

function json(value, status = 200) {
    return new Response(JSON.stringify(value), {
        status,
        headers: { 'content-type': 'application/json' }
    });
}

function imageResponse(url, method) {
    const rule = net.image[url];
    if (!rule) return new Response('', { status: 404 });
    const spec = rule[method] || rule.ALL || rule;
    const headers = {};
    if (spec.contentType) headers['content-type'] = spec.contentType;
    if (spec.contentLength !== undefined && spec.contentLength !== null) {
        headers['content-length'] = String(spec.contentLength);
    }
    return new Response(null, { status: spec.status || 200, headers });
}

async function routeFetch(input, init = {}) {
    const url = typeof input === 'string' ? input : (input && input.url) || String(input);
    const method = String((init && init.method) || 'GET').toUpperCase();
    net.calls.push({ url, method });

    if (url.startsWith('https://api.telegram.org/')) {
        const apiMethod = url.split('/').pop();
        const body = init.body ? JSON.parse(init.body) : null;
        net.telegram.push({ method: apiMethod, body });
        const next = net.telegramScript.shift();
        if (next) return next({ method: apiMethod, body });
        telegramSeq += 1;
        return json({ ok: true, result: { message_id: telegramSeq } });
    }

    if (url.startsWith('https://generativelanguage.googleapis.com/')) {
        return json({ candidates: [{ content: { parts: [{ text: net.gemini }] } }] });
    }

    if (url.startsWith('https://api.themoviedb.org/')) {
        return json({ results: net.tmdbResults });
    }

    if (url.startsWith('https://image.tmdb.org/')) {
        return imageResponse(url, method);
    }

    if (url.includes('upstream.test')) {
        if (url.includes('/by/filtres/')) return json(net.catalog);
        if (/\/(movie|serie)\/[^/]+\//.test(url)) return json(net.providerItem || {});
        return imageResponse(url, method);
    }

    if (net.rss && net.rss.url === url) {
        return new Response(net.rss.xml, { status: 200, headers: { 'content-type': 'application/rss+xml' } });
    }

    // News feeds, article pages and anything else: nothing available.
    return new Response('', { status: 404 });
}

globalThis.fetch = routeFetch;

function resetNetwork(overrides = {}) {
    net.calls = [];
    net.telegram = [];
    net.telegramScript = [];
    net.image = {};
    net.tmdbResults = [];
    net.catalog = [];
    net.providerItem = null;
    net.rss = null;
    net.gemini = 'یک پاراگراف آزمایشی کوتاه که هیچ تگ یا علامتی ندارد.';
    resetPhotoProbeCache();
    Object.assign(net, overrides);
}

/* -------------------------------------------------------------------------- */
/* Fake D1                                                                    */
/* -------------------------------------------------------------------------- */

function makeDb() {
    const state = {
        locks: new Map(),
        posts: [],
        news: [],
        slots: new Map(),
        daily: []
    };

    const normalize = (sql) => String(sql).replace(/\s+/g, ' ').trim();
    const changes = (n) => ({ success: true, meta: { changes: n } });

    function firstOf(sql, binds) {
        if (/^SELECT id FROM users LIMIT 1$/i.test(sql)) return { id: 1 };
        if (/^SELECT COUNT\(\*\) as total FROM/i.test(sql)) return { total: 0 };
        if (/^SELECT created_at FROM telegram_news WHERE datetime\(created_at/i.test(sql)) return null;
        if (/^SELECT title, item_id FROM telegram_movie_slots WHERE slot_key = \?$/i.test(sql)) {
            return state.slots.get(binds[0]) || null;
        }
        if (/^SELECT created_at, title FROM telegram_news/i.test(sql)) return null;
        return null;
    }

    function allOf(sql) {
        if (/^SELECT movie_id, title, persian_title, norm_title FROM telegram_posts$/i.test(sql)) {
            return state.posts.slice();
        }
        if (/^SELECT item_id, title FROM telegram_movie_slots WHERE item_id != "RESERVED"$/i.test(sql)) {
            return Array.from(state.slots.values()).filter((row) => row.item_id !== 'RESERVED');
        }
        if (/^SELECT url, title FROM telegram_news/i.test(sql)) {
            return state.news.slice();
        }
        if (/^SELECT \* FROM telegram_(posts|news|movie_slots)/i.test(sql)) {
            return [];
        }
        return [];
    }

    function runOf(sql, binds) {
        if (/^(CREATE|ALTER|DROP)\b/i.test(sql)) return changes(1);
        if (/^(CREATE|UPDATE users|UPDATE sessions|INSERT OR IGNORE INTO users|INSERT INTO users)/i.test(sql)) return changes(1);

        if (/^DELETE FROM telegram_locks WHERE lock_key = \? AND datetime\(expires_at\) < CURRENT_TIMESTAMP$/i.test(sql)) {
            const key = binds[0];
            const row = state.locks.get(key);
            if (row && Date.parse(row.expires_at) < Date.now()) {
                state.locks.delete(key);
                return changes(1);
            }
            return changes(0);
        }
        if (/^INSERT INTO telegram_locks \(lock_key, expires_at\) VALUES \(\?, \?\)$/i.test(sql)) {
            const key = binds[0];
            if (state.locks.has(key)) throw new Error('UNIQUE constraint failed: telegram_locks.lock_key');
            state.locks.set(key, { lock_key: key, expires_at: binds[1] });
            return changes(1);
        }
        if (/^DELETE FROM telegram_locks WHERE lock_key = \?$/i.test(sql)) {
            return changes(state.locks.delete(binds[0]) ? 1 : 0);
        }

        if (/^INSERT OR IGNORE INTO telegram_news/i.test(sql)) {
            const id = binds[0];
            if (state.news.some((row) => row.id === id)) return changes(0);
            state.news.push({
                id,
                url: binds[1],
                title: binds[2],
                source: binds[3],
                published_at: binds[4],
                created_at: new Date(Date.now()).toISOString()
            });
            return changes(1);
        }
        if (/^INSERT INTO telegram_news/i.test(sql)) {
            const id = binds[0];
            if (state.news.some((row) => row.id === id)) throw new Error('UNIQUE constraint failed: telegram_news.id');
            state.news.push({ id, url: binds[1], title: binds[2], source: binds[3], published_at: binds[4] });
            return changes(1);
        }
        if (/^DELETE FROM telegram_news WHERE id = \?/i.test(sql)) {
            const before = state.news.length;
            state.news = state.news.filter((row) => row.id !== binds[0]);
            return changes(before - state.news.length);
        }

        if (/^INSERT OR IGNORE INTO telegram_movie_slots/i.test(sql)) {
            const key = binds[0];
            if (state.slots.has(key)) return changes(0);
            state.slots.set(key, {
                slot_key: key,
                slot_hour: binds[1],
                type: 'movie',
                item_id: 'RESERVED',
                title: 'در حال پردازش و ارسال...'
            });
            return changes(1);
        }
        if (/^INSERT INTO telegram_movie_slots/i.test(sql)) {
            const key = binds[0];
            if (state.slots.has(key)) throw new Error('UNIQUE constraint failed: telegram_movie_slots.slot_key');
            state.slots.set(key, { slot_key: key, slot_hour: binds[1], type: 'movie', item_id: 'RESERVED', title: '' });
            return changes(1);
        }
        if (/^UPDATE telegram_movie_slots SET item_id = \?, title = \? WHERE slot_key = \?$/i.test(sql)) {
            const row = state.slots.get(binds[2]);
            if (!row) return changes(0);
            row.item_id = binds[0];
            row.title = binds[1];
            return changes(1);
        }
        if (/^DELETE FROM telegram_movie_slots WHERE slot_key = \? AND item_id = "RESERVED"$/i.test(sql)) {
            const row = state.slots.get(binds[0]);
            if (row && row.item_id === 'RESERVED') {
                state.slots.delete(binds[0]);
                return changes(1);
            }
            return changes(0);
        }

        if (/^INSERT OR REPLACE INTO telegram_posts/i.test(sql)) {
            const movieId = String(binds[0]);
            state.posts = state.posts.filter((row) => row.movie_id !== movieId);
            state.posts.push({
                movie_id: movieId,
                title: binds[1],
                persian_title: binds[2],
                norm_title: binds[3]
            });
            return changes(1);
        }
        if (/^INSERT OR REPLACE INTO telegram_daily/i.test(sql)) {
            state.daily.push({ date: binds[0], type: binds[1], item_id: binds[2], title: binds[3] });
            return changes(1);
        }

        return changes(1);
    }

    function builder(rawSql, binds) {
        const sql = normalize(rawSql);
        return {
            sql,
            bind(...args) {
                return builder(rawSql, args);
            },
            async first() {
                return firstOf(sql, binds || []);
            },
            async all() {
                return { success: true, results: allOf(sql, binds || []) };
            },
            async run() {
                return runOf(sql, binds || []);
            }
        };
    }

    return {
        state,
        prepare(rawSql) {
            return builder(rawSql, []);
        }
    };
}

function makeEnv(overrides = {}) {
    return {
        TELEGRAM_BOT_TOKEN: 'test-bot-token',
        GEMINI_API_KEY: 'test-gemini-key',
        UPSTREAM_API_BASE: 'https://upstream.test/api/',
        UPSTREAM_API_KEY: 'test-upstream-key',
        TMDB_API_KEY: 'test-tmdb-key',
        ...overrides
    };
}

const POSTER_URL = 'https://image.tmdb.org/t/p/w780/ps-test-01.jpg';
const POSTER_ORIGINAL_URL = 'https://image.tmdb.org/t/p/original/ps-test-01.jpg';
const BACKDROP_URL = 'https://image.tmdb.org/t/p/w1280/bd-test-01.jpg';
const BACKDROP_ORIGINAL_URL = 'https://image.tmdb.org/t/p/original/bd-test-01.jpg';
const PROVIDER_URL = 'https://upstream.test/uploads/cache/poster_thumb/t-thumb.jpg';

const movieItem = {
    id: 9001,
    title: 'Test Movie',
    year: '2001',
    imdb: '9.0',
    genres: [{ title: 'درام' }],
    description: 'نام فارسی: فیلم تست | ژانر: درام | خلاصه داستان: یک داستان آزمایشی کوتاه برای بررسی خط لوله تلگرام.',
    image: PROVIDER_URL
};

const tmdbHit = [{
    id: 9001,
    title: 'Test Movie',
    release_date: '2001-05-01',
    backdrop_path: '/bd-test-01.jpg',
    poster_path: '/ps-test-01.jpg',
    vote_count: 900
}];

/* -------------------------------------------------------------------------- */
/* 1–3. Photo resolution chain                                                */
/* -------------------------------------------------------------------------- */

async function testPrefersLargestTmdbAsset() {
    resetNetwork({ tmdbResults: tmdbHit });
    // Real measured sizes: TMDB backdrop `original` 193–431 KB / 1475–3000 px wide,
    // `w1280` 105–153 KB / 1280x720. Telegram re-encodes and caps the long edge at
    // ~1280 px, so the original is the one that keeps the most detail.
    net.image[BACKDROP_ORIGINAL_URL] = { status: 200, contentType: 'image/jpeg', contentLength: 271826 };
    net.image[BACKDROP_URL] = { status: 200, contentType: 'image/jpeg', contentLength: 139689 };
    net.image[POSTER_ORIGINAL_URL] = { status: 200, contentType: 'image/jpeg', contentLength: 174241 };
    net.image[PROVIDER_URL] = { status: 200, contentType: 'image/jpeg', contentLength: 20000 };

    const res = await resolveMoviePhoto(makeEnv(), movieItem, 'movie');
    assertEqual(res.source, 'tmdb_backdrop_original', 'the largest backdrop must win');
    assertEqual(res.url, BACKDROP_ORIGINAL_URL, 'backdrop original URL');
    assertEqual(res.attempts.length, 1, 'the first accepted candidate ends the chain');
    assertEqual(res.attempts[0].bytes, 271826, 'reported byte size');
    assertEqual(res.tmdbAsset, true, 'the result is flagged as a TMDB asset');
    assertEqual(res.degraded, false, 'a TMDB asset is never degraded');
    assert(!net.calls.some((c) => c.url === PROVIDER_URL), 'the provider thumbnail must not even be probed');
}

async function testW1280IsTheFallbackForTheOriginal() {
    resetNetwork({ tmdbResults: tmdbHit });
    net.image[BACKDROP_ORIGINAL_URL] = { status: 500 };
    net.image[BACKDROP_URL] = { status: 200, contentType: 'image/jpeg', contentLength: 139689 };

    const res = await resolveMoviePhoto(makeEnv(), movieItem, 'movie');
    assertEqual(res.source, 'tmdb_backdrop_w1280', 'w1280 must back up a failed original');
    assertEqual(res.url, BACKDROP_URL, 'w1280 URL');
    assertEqual(res.attempts[0].reason, 'http-500', 'the failed original is recorded first');
}

async function testPortraitLayoutPrefersThePoster() {
    resetNetwork({ tmdbResults: tmdbHit });
    net.image[BACKDROP_ORIGINAL_URL] = { status: 200, contentType: 'image/jpeg', contentLength: 271826 };
    net.image[POSTER_ORIGINAL_URL] = { status: 200, contentType: 'image/jpeg', contentLength: 174241 };

    const res = await resolveMoviePhoto(makeEnv(), movieItem, 'movie', { layout: 'portrait' });
    assertEqual(res.source, 'tmdb_poster_original', 'a portrait post must take the poster');
    assertEqual(res.url, POSTER_ORIGINAL_URL, 'poster original URL');
    assertEqual(res.layout, 'portrait', 'the layout is reported back');
}

async function testFallsBackWhenProbeFails() {
    resetNetwork({ tmdbResults: tmdbHit });
    net.image[BACKDROP_ORIGINAL_URL] = { status: 500 };
    net.image[BACKDROP_URL] = { status: 500 };
    net.image[POSTER_ORIGINAL_URL] = { status: 500 };
    net.image[POSTER_URL] = { status: 200, contentType: 'image/jpeg', contentLength: 205298 };

    const res = await resolveMoviePhoto(makeEnv(), movieItem, 'movie');
    assertEqual(res.source, 'tmdb_poster_w780', 'poster must be the fallback');
    assertEqual(res.url, POSTER_URL, 'poster URL');
    assertEqual(res.attempts[0].ok, false, 'failed backdrop is recorded');
    assertEqual(res.attempts[0].reason, 'http-500', 'failure reason');
    assertEqual(res.attempts.length, 4, 'every TMDB size is tried before the poster w780 wins');
}

async function testPosterOnlyTmdbNeverFallsToProvider() {
    resetNetwork({
        tmdbResults: [{
            id: 9002,
            title: 'Poster Only Movie',
            release_date: '2001-05-01',
            backdrop_path: null,
            poster_path: '/ps-test-02.jpg',
            vote_count: 900
        }]
    });
    const posterOriginal = 'https://image.tmdb.org/t/p/original/ps-test-02.jpg';
    net.image[posterOriginal] = { status: 200, contentType: 'image/jpeg', contentLength: 300000 };
    net.image[PROVIDER_URL] = { status: 200, contentType: 'image/jpeg', contentLength: 28000 };

    const item = { ...movieItem, title: 'Poster Only Movie' };
    const res = await resolveMoviePhoto(makeEnv(), item, 'movie');
    assertEqual(res.source, 'tmdb_poster_original', 'a backdrop-less title must use its poster, not the provider');
    assertEqual(res.url, posterOriginal, 'poster original URL');
    assert(!net.calls.some((c) => c.url === PROVIDER_URL), 'the provider thumbnail must not be probed');
}

async function testHeadUnsupportedFallsBackToRangedGet() {
    resetNetwork();
    const url = 'https://upstream.test/uploads/cache/poster_thumb/head-405.jpg';
    net.image[url] = {
        HEAD: { status: 405 },
        GET: { status: 206, contentType: 'image/jpeg', contentLength: 2048 }
    };
    const res = await resolveBestPhoto([{ source: 'provider_image', url }]);
    assertEqual(res.url, url, 'a 405 on HEAD must be retried with a ranged GET');
    assertEqual(res.attempts[0].bytes, null, 'a 206 range does not report the object size');
    assert(net.calls.some((c) => c.method === 'GET'), 'the GET fallback must actually be issued');
}

/**
 * The regression that mattered: TMDB sits behind BunnyCDN, and a CDN answer that a
 * strict gate dislikes (no `content-length`, no `content-type`, an `image/avif`
 * variant) used to demote every movie post to the 300–500 px provider thumbnail.
 */
async function testTmdbHostIsProbedTolerantly() {
    resetNetwork();
    const noMeta = 'https://image.tmdb.org/t/p/original/tolerant-no-meta.jpg';
    const noLength = 'https://image.tmdb.org/t/p/w1280/tolerant-no-length.jpg';
    const avif = 'https://image.tmdb.org/t/p/original/tolerant-avif.jpg';
    const tinyButTrusted = 'https://image.tmdb.org/t/p/w300/tolerant-small.jpg';

    net.image[noMeta] = { ALL: { status: 200 } };                                            // no type, no length
    net.image[noLength] = { status: 200, contentType: 'image/jpeg' };                        // no content-length
    net.image[avif] = { status: 200, contentType: 'image/avif' };                            // not JPEG/PNG
    net.image[tinyButTrusted] = { status: 200, contentType: 'image/jpeg', contentLength: 400 }; // below the 1 KB rule

    const res = await resolveBestPhoto([
        { source: 'tmdb_backdrop_original', url: noMeta },
        { source: 'tmdb_backdrop_w1280', url: noLength },
        { source: 'tmdb_poster_original', url: avif },
        { source: 'tmdb_poster_w780', url: tinyButTrusted }
    ]);

    assertEqual(res.url, noMeta, 'a 200 with no content-type and no length is accepted from image.tmdb.org');
    assertEqual(res.attempts[0].ok, true, 'no rejection for the missing metadata');

    // Each rule on its own, with a fresh probe cache.
    resetPhotoProbeCache();
    assertEqual((await resolveBestPhoto([{ source: 'x', url: noLength }])).url, noLength, 'missing content-length is accepted');
    resetPhotoProbeCache();
    assertEqual((await resolveBestPhoto([{ source: 'x', url: avif }])).url, avif, 'any image/* is accepted');
    resetPhotoProbeCache();
    assertEqual((await resolveBestPhoto([{ source: 'x', url: tinyButTrusted }])).url, tinyButTrusted, 'the 1 KB rule does not apply to TMDB');
}

async function testUnknownHostsKeepTheStrictRules() {
    resetNetwork();
    const avif = 'https://upstream.test/uploads/cache/poster_thumb/host-avif.jpg';
    const noType = 'https://upstream.test/uploads/cache/poster_thumb/host-no-type.jpg';
    net.image[avif] = { status: 200, contentType: 'image/avif', contentLength: 40000 };
    net.image[noType] = { ALL: { status: 200 } };

    const res = await resolveBestPhoto([
        { source: 'provider_image', url: avif },
        { source: 'provider_cover', url: noType }
    ]);
    assertEqual(res.url, null, 'an unknown host may not pass with a non-JPEG/PNG body');
    assertEqual(res.attempts[0].reason, 'content-type:image/avif', 'only JPEG/PNG is accepted off TMDB');
    assertEqual(res.attempts[1].reason, 'no-content-type', 'a body with no content type is refused off TMDB');
}

/**
 * The "guaranteed" fallback: TMDB genuinely has nothing for this title (a provider-only
 * release), so the thumbnail is still posted — but the decision is logged, so
 * `wrangler tail` shows `photo_source=provider_thumb` instead of hiding it.
 */
async function testProviderThumbIsUsedAndLoggedWhenTmdbHasNothing() {
    resetNetwork({ catalog: [movieItem], tmdbResults: [] });
    net.image[PROVIDER_URL] = { status: 200, contentType: 'image/jpeg', contentLength: 28000 };

    const logs = [];
    const realLog = console.log;
    console.log = (...args) => { logs.push(args.join(' ')); };
    let res;
    try {
        res = await sendCuratedItemToTelegram(makeEnv({ DB: makeDb() }), 'movie', null);
    } finally {
        console.log = realLog;
    }

    assertEqual(res.success, true, 'the post still goes out');
    assertEqual(res.photo.source, 'provider_thumb', 'the provider thumbnail is tagged, not hidden');
    const photoLine = logs.find((line) => line.includes('stage=photo'));
    assert(!!photoLine, 'every dispatch must log its photo decision');
    assert(photoLine.includes('photo_source=provider_thumb'), `log line must name the source (got: ${photoLine})`);
    assert(photoLine.includes('tmdb_asset=no'), 'the log line records that TMDB had no asset');
    assert(!photoLine.includes('photo_degraded=yes'), 'using the provider when TMDB has nothing is not "degraded"');

    const sent = net.telegram.find((call) => call.method === 'sendPhoto');
    assert(!!sent, 'sendPhoto was used');
    assertEqual(sent.body.photo, PROVIDER_URL, 'the payload carries the provider URL');
}

async function testStrictTmdbNeverSendsAThumbnailOverATmdbAsset() {
    resetNetwork({ tmdbResults: tmdbHit });
    net.image[BACKDROP_ORIGINAL_URL] = { status: 500 };
    net.image[BACKDROP_URL] = { status: 500 };
    net.image[POSTER_ORIGINAL_URL] = { status: 500 };
    net.image[POSTER_URL] = { status: 500 };
    net.image[PROVIDER_URL] = { status: 200, contentType: 'image/jpeg', contentLength: 28000 };

    const strict = await resolveMoviePhoto(makeEnv(), movieItem, 'movie');
    assertEqual(strict.url, null, 'strict mode posts text-only instead of a thumbnail');
    assertEqual(strict.blockedSource, 'tmdb_asset_unusable', 'the reason is machine-readable');
    assert(!net.calls.some((c) => c.url === PROVIDER_URL), 'the provider thumbnail is not even probed');

    // Explicit opt-out: degraded, and visibly so.
    resetPhotoProbeCache();
    const relaxed = await resolveMoviePhoto(makeEnv(), movieItem, 'movie', { strictTmdbAsset: false });
    assertEqual(relaxed.source, 'provider_thumb', 'the opt-out falls back to the provider');
    assertEqual(relaxed.degraded, true, 'and flags the result as degraded');
}

async function testRejectsBadPhotoCandidates() {
    resetNetwork();
    const webp = 'https://upstream.test/uploads/cache/poster_thumb/t.webp';
    const html = 'https://upstream.test/uploads/cache/poster_thumb/fake.jpg';
    const zero = 'https://upstream.test/uploads/cache/poster_thumb/zero.jpg';
    const huge = 'https://upstream.test/uploads/cache/poster_thumb/huge.jpg';
    const tiny = 'https://upstream.test/uploads/cache/poster_thumb/tiny.jpg';
    const good = 'https://upstream.test/uploads/cache/poster_thumb/good.jpeg';

    net.image[html] = { status: 200, contentType: 'text/html', contentLength: 1200 };
    net.image[zero] = { status: 200, contentType: 'image/jpeg', contentLength: 0 };
    net.image[huge] = { status: 200, contentType: 'image/jpeg', contentLength: 11 * 1024 * 1024 };
    net.image[tiny] = { status: 200, contentType: 'image/jpeg', contentLength: 43 };
    net.image[good] = { status: 200, contentType: 'image/jpeg', contentLength: 28000 };

    const res = await resolveBestPhoto([
        { source: 'provider_image', url: webp },
        { source: 'provider_cover', url: 'https://upstream.test/img/pixel.gif' },
        { source: 'html', url: html },
        { source: 'zero', url: zero },
        { source: 'huge', url: huge },
        { source: 'tiny', url: tiny },
        { source: 'provider_cover', url: good }
    ]);

    assertEqual(res.url, good, 'the first acceptable candidate must be chosen');
    assertEqual(res.attempts[0].reason, 'webp-extension', '.webp is rejected without a request');
    assertEqual(res.attempts[1].reason, 'placeholder', '1x1/lazy placeholders are rejected');
    assertEqual(res.attempts[2].reason, 'content-type:text/html', 'non-image content types are rejected');
    assertEqual(res.attempts[3].reason, 'length-zero', '0-byte bodies are rejected');
    assertEqual(res.attempts[4].reason, 'too-large:11534336', 'bodies over 10 MB are rejected');
    assertEqual(res.attempts[5].reason, 'too-small:43', 'sub-1 KB bodies are treated as placeholders');
    assert(!net.calls.some((c) => c.url === webp), 'a .webp URL must not even be probed');
}

/* -------------------------------------------------------------------------- */
/* 4–5. Captions                                                              */
/* -------------------------------------------------------------------------- */

async function testEscapesInterpolatedValues() {
    const caption = buildMovieCaption({
        persianTitle: 'سریع و خشمگین <نسخهٔ اصلی>',
        originalTitle: 'Fast & Furious <Tokyo Drift>',
        year: '2006',
        imdb: '6.0',
        genres: 'اکشن & هیجان',
        kind: 'فیلم سینمایی',
        director: 'Justin Lin',
        audio: 'دوبله فارسی',
        rank: 'رتبه ۱ از ۲۵۰ فیلم برتر تاریخ سینما',
        plot: 'R&D <b>مهم</b> است & باید بررسی شود.'
    });

    assert(caption.includes('&amp;'), 'ampersand must be escaped');
    assert(caption.includes('&lt;Tokyo Drift&gt;'), 'angle brackets in the title must be escaped');
    assert(!/<Tokyo/.test(caption), 'no raw "<Tokyo" may survive');
    assert(!caption.includes('& Furious'), 'no raw ampersand may survive');
    assert(caption.includes('&lt;نسخهٔ اصلی&gt;'), 'the Persian title is escaped too');
    assert(!caption.includes('<b>مهم</b>'), 'plot markup is stripped, never executed');
    assert(!caption.includes('<i>'), 'no arbitrary tag from the model may reach the caption');
    assertEqual(escapeHtml('a & b < c > d'), 'a &amp; b &lt; c &gt; d', 'escapeHtml contract');

    const news = buildNewsCaption({
        headline: 'اکران <b>جدید</b> & فروش میلیونی',
        summary: 'خلاصه <i>خبر</i> با & نمونه و یک <برچسب> ناشناس.',
        source: 'Deadline & Co'
    });

    assert(news.includes('&amp;'), 'news: ampersand must be escaped');
    assert(!news.includes('<b>جدید'), 'news: markup from the model must be stripped, not passed through');
    assert(!news.includes('<i>'), 'news: unknown tags are stripped');
    const newsTags = Array.from(news.matchAll(/<[^>]+>/g), (m) => m[0]);
    assert(
        newsTags.every((tag) => /^<\/?(?:b|blockquote)(?: expandable)?>$/.test(tag)),
        `news: only the template's own tags may remain (got ${newsTags.join(' ') || 'none'})`
    );
    assert(news.includes('📡 منبع: Deadline &amp; Co'), 'news: the source line is escaped');
}

async function testClampsWithoutBreakingTags() {
    // Pure text budget: the cut lands on a word boundary, never mid-word.
    const plain = 'کلمه '.repeat(600);
    const clipped = trimAtWordBoundary(plain, 300);
    assert(clipped.length <= 300, 'trimAtWordBoundary respects the budget');
    assert(clipped.endsWith('…'), 'trim adds an ellipsis');
    assert(clipped.endsWith('کلمه…'), 'the cut lands after a whole word');

    // A raw mid-tag cut: the wrapper must be re-closed, never sliced.
    const raw = `<b>${'X'.repeat(2000)}</b>`;
    const out = clampHtml(raw, CAPTION_LIMIT);
    assert(out.length <= CAPTION_LIMIT, `clamped length ${out.length} must be <= ${CAPTION_LIMIT}`);
    assert(out.startsWith('<b>'), 'the opening tag is kept');
    assert(out.endsWith('…</b>'), 'the open tag is re-closed after the ellipsis');
    assert(!/<[^>]*$/.test(out), 'no tag may be cut in half');
    assertEqual((out.match(/<b>/g) || []).length, (out.match(/<\/b>/g) || []).length, 'tags stay balanced');

    // A realistic movie caption with a runaway plot paragraph.
    const big = buildMovieCaption({
        persianTitle: 'فیلم بلند',
        originalTitle: 'A Very Long Title',
        year: '2024',
        imdb: '8.4',
        genres: 'درام • هیجان‌انگیز',
        kind: 'فیلم سینمایی',
        director: 'Someone',
        audio: 'زیرنویس فارسی چسبیده SoftSub',
        rank: 'رتبه ۳ از ۲۵۰ فیلم برتر تاریخ سینما',
        plot: 'داستان '.repeat(500)
    });
    assert(big.length <= CAPTION_LIMIT, `caption length ${big.length} must be <= ${CAPTION_LIMIT}`);
    assert(!/<[^>]*$/.test(big), 'the caption must not end inside a tag');
    assertEqual((big.match(/<blockquote/g) || []).length, (big.match(/<\/blockquote>/g) || []).length, 'blockquote closed');
    assert(big.includes('📝 <b>خلاصه داستان:</b>'), 'the plot blockquote survives clamping');

    // Property check: for every budget the clamp must stay well-formed (this is what
    // Telegram rejects: an unterminated or half-sliced tag).
    for (let max = 240; max <= CAPTION_LIMIT; max += 17) {
        const out = clampHtml(big, max);
        assert(out.length <= max, `length ${out.length} must be <= ${max}`);
        assert(!/<[^>]*$/.test(out), `unterminated tag at max=${max}`);
        const opens = Array.from(out.matchAll(/<(?:b|blockquote)(?: expandable)?>/g)).length;
        const closes = Array.from(out.matchAll(/<\/(?:b|blockquote)>/g)).length;
        assertEqual(opens, closes, `balanced tags at max=${max}`);
    }
}

/* -------------------------------------------------------------------------- */
/* 6–7. Telegram error handling                                               */
/* -------------------------------------------------------------------------- */

async function testRetriesTextOnlyOn400() {
    resetNetwork();
    net.telegramScript = [
        () => json({ ok: false, error_code: 400, description: 'Bad Request: wrong file identifier/HTTP URL specified' }),
        () => json({ ok: true, result: { message_id: 4242 } })
    ];

    const res = await sendTelegramPost({
        botToken: 'test-bot-token',
        caption: '<b>سلام دنیا</b>',
        photoUrl: BACKDROP_URL
    });

    assertEqual(res.ok, true, 'the text-only retry must succeed');
    assertEqual(res.sentAs, 'text_after_photo_failure', 'sentAs marker');
    assertEqual(net.telegram.length, 2, 'exactly two Bot API calls');
    assertEqual(net.telegram[0].method, 'sendPhoto', 'first attempt is sendPhoto');
    assertEqual(net.telegram[1].method, 'sendMessage', 'second attempt is sendMessage');
    assertEqual(net.telegram[1].body.text, '<b>سلام دنیا</b>', 'the HTML caption is reused verbatim');
    assert(net.telegram[1].body.parse_mode === 'HTML', 'parse_mode is kept on the text retry');
}

async function testFallsBackToPlainTextWhenHtmlIsRejected() {
    resetNetwork();
    net.telegramScript = [
        () => json({ ok: false, error_code: 400, description: 'Bad Request: can\'t parse entities' }),
        () => json({ ok: false, error_code: 400, description: 'Bad Request: can\'t parse entities' }),
        () => json({ ok: true, result: { message_id: 5150 } })
    ];

    const res = await sendTelegramPost({
        botToken: 'test-bot-token',
        caption: '<b>تیتر</b>\n\nمتن ساده',
        photoUrl: BACKDROP_URL
    });

    assertEqual(res.ok, true, 'plain-text fallback must succeed');
    assertEqual(res.sentAs, 'plain_text', 'sentAs marker');
    const last = net.telegram[net.telegram.length - 1];
    assertEqual(last.method, 'sendMessage', 'last attempt is sendMessage');
    assert(last.body.parse_mode === undefined, 'plain fallback sends no parse_mode');
    assert(!last.body.text.includes('<b>'), 'tags are stripped in the plain fallback');
}

async function testHonoursRetryAfter() {
    resetNetwork();
    net.telegramScript = [
        () => json({ ok: false, error_code: 429, parameters: { retry_after: 1 }, description: 'Too Many Requests: retry after 1' }),
        () => json({ ok: true, result: { message_id: 6161 } })
    ];

    const startedAt = Date.now();
    const res = await sendTelegramPost({ botToken: 'test-bot-token', caption: 'متن ساده' });
    const waited = Date.now() - startedAt;

    assertEqual(res.ok, true, 'the post must succeed after the wait');
    assertEqual(net.telegram.length, 2, 'exactly one retry');
    assert(waited >= 950, `must wait ~retry_after (waited ${waited}ms)`);
    assert(waited < 15000, `must not wait longer than the cap (waited ${waited}ms)`);
}

/* -------------------------------------------------------------------------- */
/* 8. One post per slot + dry run                                             */
/* -------------------------------------------------------------------------- */

function freezeTehranNoon() {
    const realNow = Date.now;
    const fixed = Date.UTC(2026, 0, 1, 9, 0, 0); // Tehran = UTC+3:30 → 12:30 → slot 12
    Date.now = () => fixed;
    return () => { Date.now = realNow; };
}

async function testNeverPostsTwiceForTheSameSlot() {
    resetNetwork({ catalog: [movieItem], tmdbResults: [] });
    net.image[PROVIDER_URL] = { status: 200, contentType: 'image/jpeg', contentLength: 28000 };

    const db = makeDb();
    const env = makeEnv({ DB: db });
    const restore = freezeTehranNoon();
    try {
        const first = await handleScheduledAutopilot(env);
        assertEqual(first.slotResult.posted, true, 'first cycle posts the slot');

        const sendsAfterFirst = net.telegram.filter((call) => call.method === 'sendPhoto').length;
        assertEqual(sendsAfterFirst, 1, 'exactly one photo post');

        const second = await handleScheduledAutopilot(env);
        assertEqual(second.slotResult.alreadyPosted, true, 'the second cycle must see the slot as taken');
        assertEqual(net.telegram.filter((call) => call.method === 'sendPhoto').length, 1, 'no duplicate photo post');
        assertEqual(db.state.posts.length, 1, 'telegram_posts holds exactly one row');
        assertEqual(db.state.slots.size, 1, 'exactly one slot row');
        assertEqual(db.state.slots.get('2026-01-01_slot_12').item_id, '9001', 'the slot records the posted movie');
    } finally {
        restore();
    }
}

async function testDryRunBuildsPayloadWithoutSending() {    resetNetwork({ catalog: [movieItem], tmdbResults: tmdbHit });
    net.image[BACKDROP_ORIGINAL_URL] = { status: 200, contentType: 'image/jpeg', contentLength: 271826 };
    net.image[BACKDROP_URL] = { status: 200, contentType: 'image/jpeg', contentLength: 386653 };

    const db = makeDb();
    const env = makeEnv({ DB: db });
    const res = await sendCuratedItemToTelegram(env, 'movie', null, { dryRun: true });

    assertEqual(res.dryRun, true, 'dry run flag');
    assertEqual(res.method, 'sendPhoto', 'the payload method');
    assertEqual(res.payload.parse_mode, 'HTML', 'parse_mode is part of the payload');
    assertEqual(res.payload.photo, BACKDROP_ORIGINAL_URL, 'the resolved photo is the largest TMDB asset');
    assertEqual(res.payload.chat_id, '@Mwriflix', 'the channel is correct');
    assert(res.caption.length <= CAPTION_LIMIT, 'caption fits the limit');
    assertEqual(res.captionLength, res.payload.caption.length, 'captionLength matches the payload');
    assertEqual(net.telegram.length, 0, 'a dry run must not call Telegram at all');
    assertEqual(db.state.posts.length, 0, 'a dry run must not write telegram_posts');
    assert(res.photo.attempts.length >= 1, 'the resolution attempts are reported');
    assertEqual(res.photo.bytes, 271826, 'the dry run reports the asset size the owner can verify');
    assertEqual(res.photo.tmdbAsset, true, 'the dry run reports that a TMDB asset was used');
    assertEqual(res.photo.degraded, false, 'and that nothing was degraded');
}

/* -------------------------------------------------------------------------- */
/* 10. News dispatcher end-to-end (dry run)                                   */
/* -------------------------------------------------------------------------- */

async function testNewsDryRunEndToEnd() {
    const published = new Date(Date.now() - 45 * 60 * 1000).toUTCString();
    const xml = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Deadline</title>` +
        `<item><title><![CDATA[Zendaya Joins Christopher Nolan's Next Epic]]></title>` +
        `<link>https://news.test/nolan-zendaya</link>` +
        `<pubDate>${published}</pubDate>` +
        `<description><![CDATA[The actress will star alongside a new ensemble in Nolan's follow-up project, which begins shooting this spring.]]></description>` +
        `</item></channel></rss>`;

    resetNetwork({
        rss: { url: 'https://deadline.com/feed/', xml },
        gemini: 'زندایا به پروژهٔ تازهٔ کریستوفر نولان پیوست <b>رسمی</b> شد.\n\n فیلمبرداری این پروژهٔ پرحاشیه از بهار آغاز می‌شود و R&D هم تأیید کرده است.'
    });

    const db = makeDb();
    const env = makeEnv({ DB: db });
    const result = await processHollywoodNews(env, true, { dryRun: true });

    assertEqual(result.dryRun, true, 'the news dry run must not post');
    assertEqual(result.method, 'sendMessage', 'no usable og:image means a text post');
    assertEqual(result.payload.chat_id, '@Mwriflix', 'channel');
    assert(result.caption.length <= CAPTION_LIMIT, 'news caption fits the limit');
    assert(result.caption.includes('📡 منبع: Deadline'), 'the source line is present');
    assert(result.caption.includes('&amp;'), 'the ampersand in the model output is escaped');
    assert(!result.caption.includes('<b>رسمی</b>'), 'model markup never reaches the caption');
    const tags = Array.from(result.caption.matchAll(/<[^>]+>/g), (m) => m[0]);
    assert(
        tags.every((tag) => /^<\/?(?:b|blockquote)(?: expandable)?>$/.test(tag)),
        `only template tags may remain (got ${tags.join(' ') || 'none'})`
    );
    assertEqual(net.telegram.length, 0, 'a news dry run must not call Telegram');
    assertEqual(db.state.news.length, 0, 'a news dry run must not reserve the story in D1');
}



console.log('telegram pipeline harness\n');

await test('1. photo chain: the largest TMDB asset wins (backdrop original)', testPrefersLargestTmdbAsset);
await test('1b. photo chain: w1280 backs up an unavailable original', testW1280IsTheFallbackForTheOriginal);
await test('1c. photo chain: a portrait layout prefers the poster', testPortraitLayoutPrefersThePoster);
await test('2. photo chain: falls back to TMDB poster w780 when every backdrop probe fails', testFallsBackWhenProbeFails);
await test('2b. photo chain: poster-only TMDB never falls back to the provider thumb', testPosterOnlyTmdbNeverFallsToProvider);
await test('2c. photo chain: HEAD 405 is retried with a ranged GET', testHeadUnsupportedFallsBackToRangedGet);
await test('2d. photo chain: image.tmdb.org is probed tolerantly (no type / no length / any image/*)', testTmdbHostIsProbedTolerantly);
await test('2e. photo chain: unknown hosts keep the strict gate', testUnknownHostsKeepTheStrictRules);
await test('2f. photo chain: provider thumb is used AND logged when TMDB has nothing', testProviderThumbIsUsedAndLoggedWhenTmdbHasNothing);
await test('2g. photo chain: strict TMDB never sends a thumbnail over an existing TMDB asset', testStrictTmdbNeverSendsAThumbnailOverATmdbAsset);
await test('3. photo chain: rejects .webp, non-image, 0 B, >10 MB and placeholders', testRejectsBadPhotoCandidates);
await test('4. captions: every interpolated value is HTML-escaped', testEscapesInterpolatedValues);
await test('5. captions: clamp to <=1024 chars without cutting tags', testClampsWithoutBreakingTags);
await test('6. telegram: 400 on sendPhoto retries once as text-only', testRetriesTextOnlyOn400);
await test('6b. telegram: a second 400 falls back to plain text', testFallsBackToPlainTextWhenHtmlIsRejected);
await test('7. telegram: 429 waits the advertised retry_after', testHonoursRetryAfter);
await test('8. slots: the same movie slot never posts twice', testNeverPostsTwiceForTheSameSlot);
await test('9. dry run: builds the payload and posts nothing', testDryRunBuildsPayloadWithoutSending);
await test('10. news: dry run builds an escaped caption end-to-end', testNewsDryRunEndToEnd);

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
    for (const failure of failures) console.log(`  FAIL ${failure.name}: ${failure.message}`);
    process.exit(1);
}
