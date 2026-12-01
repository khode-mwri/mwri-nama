#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * Guard regression test — `node tools/test-guard.mjs`
 *
 * Proves the hardening of the public Worker API:
 *   - a curl/AI-scraper request (no Origin, no Referer, no Sec-Fetch-*) is REJECTED;
 *   - real browser / Android WebView requests (Sec-Fetch-Site: same-origin, or
 *     Origin/Referer https://mwri.app) are ACCEPTED;
 *   - the `X-Mwri-Client` HMAC escape hatch works only when CLIENT_SIGNING_KEY is set;
 *   - /api/proxy only forwards whitelisted upstream shapes (no `..`, no unknown paths);
 *   - /api/proxy, /api/stream, /api/extra-sources, /api/probe enforce their session /
 *     admin / rate-limit rules, with generic Persian error bodies.
 *
 * Dependency-free: only Node built-ins (`node:assert` is not even needed; plain
 * checks are used so a failure prints the offending value instead of throwing).
 * No network access: `fetch` and `caches.default` are replaced by in-process fakes.
 *
 * Requires Node >= 22.7 (ESM syntax detection in `.js` files), matching the
 * "Node 22, ESM" target. Run from the repository root.
 *
 * Exit code 0 = all PASS, 1 = at least one FAIL.
 */

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/*
 * The server half (src/, _worker.js) is proprietary and lives in the private
 * repository `khode-mwri/mwri-core`; this repository publishes the site only, so
 * a plain clone has no src/ and this suite has nothing to import. Skip (exit 0)
 * instead of failing `npm run check`. To run it for real, use a tree that holds
 * both halves — `./deploy.sh --dry-run` in mwri-core builds one in `site/` — and
 * run `node tools/test-guard.mjs` from there.
 */
if (!existsSync(fileURLToPath(new URL('../src/', import.meta.url)))) {
    console.log('SKIP  test-guard: no src/ in this checkout — the backend is private (khode-mwri/mwri-core).');
    process.exit(0);
}

const {
    isAuthorizedClientRequest,
    isAuthorizedClientRequestWithEnv,
    validateProxyEndpoint
} = await import('../src/utils/security.js');
const { handleProxyRoute } = await import('../src/proxy/routes.js');

/* -------------------------------------------------------------------------- */
/* Harness                                                                    */
/* -------------------------------------------------------------------------- */

let passed = 0;
const failures = [];

async function test(name, fn) {
    try {
        await fn();
        passed += 1;
        console.log(`PASS  ${name}`);
    } catch (err) {
        failures.push({ name, message: err && err.message ? err.message : String(err) });
        console.log(`FAIL  ${name}`);
        console.log(`      ${failures[failures.length - 1].message}`);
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
/* Fake Cloudflare environment                                                */
/* -------------------------------------------------------------------------- */

const SITE = 'https://mwri.app';

/** Build a Request-like object the Worker code can consume. */
function makeRequest(path, headers = {}, method = 'GET') {
    return {
        url: `${SITE}${path}`,
        method,
        headers: new Headers(headers)
    };
}

function makeCtx() {
    const pending = [];
    return {
        pending,
        waitUntil(promise) {
            pending.push(promise);
        }
    };
}

function makeCache({ hits = new Map() } = {}) {
    return {
        hooks: { hits },
        async match(request) {
            const key = typeof request === 'string' ? request : request.url;
            return hits.get(key);
        },
        async put(request, response) {
            const key = typeof request === 'string' ? request : request.url;
            hits.set(key, response);
        }
    };
}

/** Install a fake edge cache + a fake network for the duration of the process. */
function installFakes() {
    globalThis.caches = { default: makeCache() };
    globalThis.fetch = async (input) => {
        const target = typeof input === 'string' ? input : input && input.url ? input.url : String(input);
        if (target.includes('f2m.fun') || target.includes('film2media.cam')) {
            return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (target.startsWith('https://server-hi-speed-iran.info/')) {
            return new Response(JSON.stringify([{ id: 1, title: 'upstream-ok' }]), {
                status: 200,
                headers: { 'Content-Type': 'application/json' }
            });
        }
        if (/\.(mp4|mkv|webm)(\?|$)/i.test(target)) {
            return new Response('FAKEVIDEO', {
                status: 200,
                headers: { 'Content-Type': 'video/mp4', 'Content-Length': '9', 'Accept-Ranges': 'bytes' }
            });
        }
        return new Response('', { status: 404 });
    };
}

/** Minimal D1 fake: enough for getAuthUser(request, env.DB). */
function makeDb(row) {
    return {
        prepare() {
            return {
                bind() {
                    return {
                        async first() {
                            return row;
                        },
                        async run() {
                            return { success: true };
                        }
                    };
                }
            };
        }
    };
}

const LOGGED_IN_USER = {
    id: 1,
    username: 'viewer',
    role: 'user',
    subscription_status: 'active',
    is_blocked: 0
};

const ADMIN_USER = { ...LOGGED_IN_USER, id: 2, username: 'root', role: 'admin' };

/** Run one proxy route with fakes installed. */
async function callRoute(path, headers, env = {}, method = 'GET') {
    const request = makeRequest(path, headers, method);
    const ctx = makeCtx();
    const response = await handleProxyRoute(request, env, ctx);
    // Let deferred cache writes settle so no dangling rejection escapes.
    await Promise.all(ctx.pending.map(p => Promise.resolve(p).catch(() => {})));
    return response;
}

const SAME_ORIGIN = { 'Sec-Fetch-Site': 'same-origin' };
const CURL_LIKE = { 'User-Agent': 'curl/8.5.0' };

function computeHmac(secret, message) {
    // Uses WebCrypto exactly like src/utils/security.js: no node:crypto import.
    return (async () => {
        const enc = new TextEncoder();
        const key = await crypto.subtle.importKey(
            'raw',
            enc.encode(secret),
            { name: 'HMAC', hash: 'SHA-256' },
            false,
            ['sign']
        );
        const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
        return Array.from(sig).map(b => b.toString(16).padStart(2, '0')).join('');
    })();
}

installFakes();

/* -------------------------------------------------------------------------- */
/* 1. Client guard — the curl/AI-scraper bypass must be gone                  */
/* -------------------------------------------------------------------------- */

await test('guard: curl-like request (no Origin/Referer/Sec-Fetch) is rejected', () => {
    assertEqual(isAuthorizedClientRequest(makeRequest('/api/proxy?endpoint=movie/1', CURL_LIKE)), false, 'curl must be rejected');
});

await test('guard: request with only a User-Agent and Accept is rejected', () => {
    const req = makeRequest('/api/stream?url=x', { 'User-Agent': 'python-requests/2.32', 'Accept': '*/*' });
    assertEqual(isAuthorizedClientRequest(req), false, 'bare HTTP client must be rejected');
});

await test('guard: bare request with no headers at all is rejected', () => {
    assertEqual(isAuthorizedClientRequest(makeRequest('/api/proxy?endpoint=genre/all')), false, 'no headers must be rejected');
});

await test('guard: Sec-Fetch-Site same-origin is accepted (browser/WebView, same page)', () => {
    assertEqual(isAuthorizedClientRequest(makeRequest('/api/stream?url=x', SAME_ORIGIN)), true, 'same-origin must pass');
});

await test('guard: Sec-Fetch-Site none is accepted (user-initiated navigation)', () => {
    assertEqual(isAuthorizedClientRequest(makeRequest('/api/stream?url=x', { 'Sec-Fetch-Site': 'none' })), true, 'none must pass');
});

await test('guard: Origin https://mwri.app is accepted', () => {
    assertEqual(isAuthorizedClientRequest(makeRequest('/api/proxy', { Origin: 'https://mwri.app' })), true, 'site origin must pass');
});

await test('guard: Referer https://mwri.app/... is accepted', () => {
    assertEqual(isAuthorizedClientRequest(makeRequest('/api/proxy', { Referer: 'https://mwri.app/?m=42' })), true, 'site referer must pass');
});

await test('guard: subdomain and workers.dev origins are accepted', () => {
    assertEqual(isAuthorizedClientRequest(makeRequest('/api/proxy', { Origin: 'https://cdn.mwri.app' })), true, '*.mwri.app must pass');
    assertEqual(isAuthorizedClientRequest(makeRequest('/api/proxy', { Origin: 'https://mwri-nama.mmdproiran.workers.dev' })), true, '*.workers.dev must pass');
});

await test('guard: local dev origins are accepted', () => {
    assertEqual(isAuthorizedClientRequest(makeRequest('/api/proxy', { Origin: 'http://localhost:8788' })), true, 'localhost must pass');
    assertEqual(isAuthorizedClientRequest(makeRequest('/api/proxy', { Origin: 'http://127.0.0.1:8788' })), true, '127.0.0.1 must pass');
});

await test('guard: foreign Origin is rejected', () => {
    assertEqual(isAuthorizedClientRequest(makeRequest('/api/proxy', { Origin: 'https://evil.example' })), false, 'foreign origin must be rejected');
});

await test('guard: look-alike Referer host is rejected (suffix spoof)', () => {
    assertEqual(isAuthorizedClientRequest(makeRequest('/api/proxy', { Referer: 'https://mwri.app.evil.example/x' })), false, 'suffix spoof must be rejected');
    assertEqual(isAuthorizedClientRequest(makeRequest('/api/proxy', { Referer: 'https://evil.example/mwri.app' })), false, 'path spoof must be rejected');
});

await test('guard: cross-site / same-site fetch metadata without trusted origin is rejected', () => {
    assertEqual(isAuthorizedClientRequest(makeRequest('/api/proxy', { 'Sec-Fetch-Site': 'cross-site' })), false, 'cross-site must be rejected');
    assertEqual(isAuthorizedClientRequest(makeRequest('/api/proxy', { 'Sec-Fetch-Site': 'same-site' })), false, 'same-site must be rejected');
});

await test('guard: Sec-Fetch-Site is documented as spoofable (spoofed header passes — controls are elsewhere)', () => {
    // This is not a bug in the guard: the header is client-controlled. The data
    // protections are validateProxyEndpoint + session/admin + rate limits.
    assertEqual(isAuthorizedClientRequest(makeRequest('/api/proxy', { 'Sec-Fetch-Site': 'same-origin' })), true, 'spoofed header passes by design');
});

/* -------------------------------------------------------------------------- */
/* 2. Escape hatch — X-Mwri-Client HMAC                                       */
/* -------------------------------------------------------------------------- */

await test('hmac: header is ignored when CLIENT_SIGNING_KEY is unset (fail closed)', async () => {
    const message = 'mwri-client' + Math.floor(Date.now() / 86400000);
    const header = await computeHmac('any-secret', message);
    const req = makeRequest('/api/proxy', { 'X-Mwri-Client': header });
    assertEqual(await isAuthorizedClientRequestWithEnv(req, {}), false, 'no secret => header must be ignored');
    assertEqual(await isAuthorizedClientRequestWithEnv(req, undefined), false, 'no env => header must be ignored');
});

await test('hmac: correct daily HMAC is accepted when CLIENT_SIGNING_KEY is set', async () => {
    const secret = 'unit-test-signing-key';
    const env = { CLIENT_SIGNING_KEY: secret };
    const message = 'mwri-client' + Math.floor(Date.now() / 86400000);
    const header = await computeHmac(secret, message);
    const req = makeRequest('/api/proxy', { 'X-Mwri-Client': header });
    assertEqual(await isAuthorizedClientRequestWithEnv(req, env), true, 'valid HMAC must pass');
});

await test('hmac: wrong secret / wrong day / malformed value are rejected', async () => {
    const env = { CLIENT_SIGNING_KEY: 'unit-test-signing-key' };
    const today = 'mwri-client' + Math.floor(Date.now() / 86400000);
    const yesterday = 'mwri-client' + Math.floor(Date.now() / 86400000) - 1;

    const wrongSecret = await computeHmac('attacker-key', today);
    assertEqual(await isAuthorizedClientRequestWithEnv(makeRequest('/api/proxy', { 'X-Mwri-Client': wrongSecret }), env), false, 'wrong secret must fail');

    const stale = await computeHmac('unit-test-signing-key', yesterday);
    assertEqual(await isAuthorizedClientRequestWithEnv(makeRequest('/api/proxy', { 'X-Mwri-Client': stale }), env), false, 'stale day must fail');

    assertEqual(await isAuthorizedClientRequestWithEnv(makeRequest('/api/proxy', { 'X-Mwri-Client': 'not-a-hmac' }), env), false, 'malformed value must fail');
});

/* -------------------------------------------------------------------------- */
/* 3. validateProxyEndpoint — strict upstream whitelist                       */
/* -------------------------------------------------------------------------- */

const VALID_ENDPOINTS = [
    // exactly what js/api.js requests today
    'movie/by/filtres/0/created/0',
    'serie/by/filtres/0/created/0',
    'movie/by/filtres/32/imdb/5',
    'serie/by/filtres/22/imdb/1',
    'movie/by/filtres/13/created/0?count=18',
    'serie/by/filtres/31/created/0?count=12',
    'season/by/serie/42',
    'genre/all',
    'search/spider-man',
    'search/%D8%A7%D9%81%D8%B3%D8%A7%D9%86%D9%87', // Persian query, twice-encoded
    'movie/12345',
    'serie/999'
];

const INVALID_ENDPOINTS = [
    ['', 'empty value'],
    ['/movie/1', 'leading slash'],
    ['movie/1/', 'trailing slash'],
    ['movie//1', 'double slash'],
    ['movie/../serie/1', 'literal traversal'],
    ['movie/by/filtres/../created/0', 'traversal inside filtres'],
    ['movie/%2e%2e/%2e%2e/etc', 'percent-encoded traversal'],
    ['movie/1%5c..%2fetc', 'encoded backslash'],
    ['movie/1%00', 'encoded NUL'],
    ['admin/users', 'unknown upstream area'],
    ['movie/by/filtres/0/created/0/extra', 'extra path segment'],
    ['search/a/b', 'extra segment in search'],
    ['search/', 'empty search query'],
    ['search/' + 'a'.repeat(81), 'over-long search query'],
    ['movie/1?debug=1', 'unknown query parameter'],
    ['movie/by/filtres/0/created/0?count=abc', 'non-numeric count'],
    ['a'.repeat(201), 'over-long endpoint'],
    [null, 'non-string'],
    [123, 'non-string number']
];

await test('endpoint whitelist: every shape the frontend uses is accepted', () => {
    for (const endpoint of VALID_ENDPOINTS) {
        assert(validateProxyEndpoint(endpoint) === true, `expected accepted: ${endpoint}`);
    }
});

await test('endpoint whitelist: unknown paths, traversal, control chars and over-long values are rejected', () => {
    for (const [endpoint, label] of INVALID_ENDPOINTS) {
        assert(validateProxyEndpoint(endpoint) === false, `expected rejected (${label}): ${JSON.stringify(endpoint)}`);
    }
});

/* -------------------------------------------------------------------------- */
/* 4. Route enforcement                                                       */
/* -------------------------------------------------------------------------- */

const UPSTREAM_ENV = {
    UPSTREAM_API_BASE: 'https://server-hi-speed-iran.info/api/',
    UPSTREAM_API_KEY: 'test-upstream-key'
};

await test('/api/proxy: curl-like request is rejected with 403', async () => {
    const res = await callRoute('/api/proxy?endpoint=movie/by/filtres/0/created/0', CURL_LIKE, UPSTREAM_ENV);
    assertEqual(res.status, 403, 'curl must be blocked');
});

await test('/api/proxy: same-origin traversal endpoint is rejected with 400', async () => {
    const res = await callRoute('/api/proxy?endpoint=' + encodeURIComponent('movie/../../serie/1'), SAME_ORIGIN, UPSTREAM_ENV);
    assertEqual(res.status, 400, 'traversal must be a 400');
    const body = await res.json();
    assert(typeof body.error === 'string' && body.error.length > 0, 'must return a generic error');
});

await test('/api/proxy: same-origin valid endpoint is forwarded (200)', async () => {
    const res = await callRoute('/api/proxy?endpoint=' + encodeURIComponent('movie/by/filtres/0/created/0?count=18'), SAME_ORIGIN, UPSTREAM_ENV);
    assertEqual(res.status, 200, 'valid proxy call must succeed');
    const body = await res.json();
    assert(Array.isArray(body) && body[0].title === 'upstream-ok', 'upstream body must be forwarded');
});

await test('/api/proxy: missing upstream credentials fail closed with 503 (no hardcoded fallback)', async () => {
    const res = await callRoute('/api/proxy?endpoint=' + encodeURIComponent('genre/all'), SAME_ORIGIN, {});
    assertEqual(res.status, 503, 'missing env secrets must be a 503');
    const body = await res.json();
    assert(!/server-hi-speed|f2m|http/i.test(JSON.stringify(body)), 'error body must not leak upstream host');
});

await test('/api/proxy: upstream failure body is generic (no URL/stack trace)', async () => {
    const originalFetch = globalThis.fetch;
    const originalConsoleError = console.error;
    // The route logs a generic line server-side; keep the test output clean.
    console.error = () => {};
    globalThis.fetch = async () => {
        throw new Error('getaddrinfo ENOTFOUND server-hi-speed-iran.info');
    };
    try {
        const res = await callRoute('/api/proxy?endpoint=' + encodeURIComponent('genre/all'), SAME_ORIGIN, UPSTREAM_ENV);
        assertEqual(res.status, 502, 'upstream failure must be a 502');
        const body = await res.json();
        const text = JSON.stringify(body);
        assert(!text.includes('ENOTFOUND'), 'must not leak the underlying error');
        assert(!text.includes('server-hi-speed'), 'must not leak the upstream host');
    } finally {
        globalThis.fetch = originalFetch;
        console.error = originalConsoleError;
    }
});

await test('/api/stream: curl-like request is rejected with 403', async () => {
    const res = await callRoute('/api/stream?url=' + encodeURIComponent('https://dl150m.info/movie/1.mp4'), CURL_LIKE, {});
    assertEqual(res.status, 403, 'curl must be blocked');
});

await test('/api/stream: same-origin without a session is rejected with 401 + Persian message', async () => {
    const res = await callRoute('/api/stream?url=' + encodeURIComponent('https://dl150m.info/movie/1.mp4'), SAME_ORIGIN, {});
    assertEqual(res.status, 401, 'anonymous stream must be 401');
    const body = await res.json();
    assert(/وارد/.test(body.error), '401 body must be the Persian login message');
});

await test('/api/stream: logged-in player request (query ?token=) is served', async () => {
    const env = { DB: makeDb(LOGGED_IN_USER) };
    const path = '/api/stream?url=' + encodeURIComponent('https://dl150m.info/movie/1.mp4') + '&token=session-abc';
    const res = await callRoute(path, SAME_ORIGIN, env);
    assertEqual(res.status, 200, 'logged-in playback must still work');
    assertEqual(res.headers.get('Content-Type'), 'video/mp4', 'must be served as video');
    assertEqual(await res.text(), 'FAKEVIDEO', 'media bytes must pass through');
});

await test('/api/stream: HEAD still works for logged-in users', async () => {
    const env = { DB: makeDb(LOGGED_IN_USER) };
    const path = '/api/stream?url=' + encodeURIComponent('https://dl150m.info/movie/1.mp4') + '&token=session-abc';
    const res = await callRoute(path, SAME_ORIGIN, env, 'HEAD');
    assertEqual(res.status, 200, 'HEAD must still work');
});

await test('/api/extra-sources: anonymous request is rejected with 401 + Persian message', async () => {
    const res = await callRoute('/api/extra-sources?title=Test&year=2024&type=movie', SAME_ORIGIN, {});
    assertEqual(res.status, 401, 'anonymous extra-sources must be 401');
    const body = await res.json();
    assert(/وارد/.test(body.error), '401 body must be the Persian login message');
});

await test('/api/extra-sources: logged-in request works and keeps the JSON shape', async () => {
    const env = { DB: makeDb(LOGGED_IN_USER) };
    const res = await callRoute('/api/extra-sources?title=Test&year=2024&type=movie', {
        'Sec-Fetch-Site': 'same-origin',
        Authorization: 'Bearer session-abc'
    }, env);
    assertEqual(res.status, 200, 'logged-in extra-sources must be 200');
    const body = await res.json();
    assert(Array.isArray(body.dubbed) && Array.isArray(body.subbed) && Array.isArray(body.original), 'JSON shape must be kept');
});

await test('/api/probe: anonymous and non-admin requests are rejected with 403', async () => {
    const anon = await callRoute('/api/probe?url=https://dl150m.info/x', CURL_LIKE, {});
    assertEqual(anon.status, 403, 'anonymous probe must be 403');

    const user = await callRoute('/api/probe?url=https://dl150m.info/x', {
        'Sec-Fetch-Site': 'same-origin',
        Authorization: 'Bearer session-abc'
    }, { DB: makeDb(LOGGED_IN_USER) });
    assertEqual(user.status, 403, 'non-admin probe must be 403');
});

await test('/api/probe: admin gets an inert response (no probe implementation ships)', async () => {
    const res = await callRoute('/api/probe?url=https://dl150m.info/x', {
        'Sec-Fetch-Site': 'same-origin',
        Authorization: 'Bearer session-abc'
    }, { DB: makeDb(ADMIN_USER) });
    assertEqual(res.status, 404, 'admin probe must be inert');
});

await test('rate limit: /api/proxy honours the per-IP budget (override 3/min)', async () => {
    const env = { ...UPSTREAM_ENV, RATE_LIMIT_PROXY_PER_MIN: '3' };
    const headers = { 'Sec-Fetch-Site': 'same-origin', 'CF-Connecting-IP': '198.51.100.42' };
    const path = '/api/proxy?endpoint=' + encodeURIComponent('genre/all');
    const statuses = [];
    for (let i = 0; i < 4; i++) {
        const res = await callRoute(path, headers, env);
        statuses.push(res.status);
    }
    assertEqual(JSON.stringify(statuses), JSON.stringify([200, 200, 200, 429]), '4th request must be rate limited');
});

await test('rate limit: /api/stream honours the per-IP budget (override 2/min)', async () => {
    const env = { DB: makeDb(LOGGED_IN_USER), RATE_LIMIT_STREAM_PER_MIN: '2' };
    const headers = { 'Sec-Fetch-Site': 'same-origin', 'CF-Connecting-IP': '198.51.100.43' };
    const path = '/api/stream?url=' + encodeURIComponent('https://dl150m.info/movie/1.mp4') + '&token=session-abc';
    const statuses = [];
    for (let i = 0; i < 3; i++) {
        const res = await callRoute(path, headers, env);
        statuses.push(res.status);
    }
    assertEqual(JSON.stringify(statuses), JSON.stringify([200, 200, 429]), '3rd request must be rate limited');
});

/* -------------------------------------------------------------------------- */
/* Summary                                                                    */
/* -------------------------------------------------------------------------- */

console.log('');
console.log(`${passed} passed, ${failures.length} failed`);

if (failures.length > 0) {
    console.log('');
    for (const failure of failures) {
        console.log(`FAILED: ${failure.name}`);
        console.log(`        ${failure.message}`);
    }
    process.exit(1);
}

console.log('All guard checks passed.');
