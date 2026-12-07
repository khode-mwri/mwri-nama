#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix - https://mwri.app

/**
 * Standalone-app regression test - `node tools/test-standalone-app.mjs`
 *
 * The Android shell now loads its UI from the APK (no `server.url`), so its page
 * origin is the Capacitor WebView origin (`https://localhost`) and the API stays
 * on https://mwri.app. Three things have to hold, and this file proves all of
 * them without a device and without a network:
 *
 *   A. Frontend shim (`js/config.js`)
 *      - on the website every `/api/...` path stays RELATIVE (byte-identical
 *        behaviour for browsers), non-API paths are never rewritten;
 *      - inside the app the same path becomes `https://mwri.app/api/...`.
 *
 *   B. Attestation transport (`app/native-bridge/client.js`)
 *      - the `X-Mwri-App` header is attached to `/api/*` calls that go to the
 *        page's own origin AND to the configured API host (the cross-origin app
 *        case). Without the second branch every app request arrives
 *        attestation-less and the Worker refuses it;
 *      - nothing else is touched (static assets, media, third-party `/api/*`);
 *      - in a plain browser (no Capacitor) the file returns before patching
 *        anything, so `window.fetch` keeps its identity.
 *
 *   C. Worker guard (private backend `khode-mwri/mwri-core`)
 *      - a browser request behaves EXACTLY as before (Origin/Referer
 *        https://mwri.app or Sec-Fetch-Site: same-origin pass, curl does not,
 *        http://localhost:8787 dev keeps working);
 *      - the Capacitor origin is refused unless `X-Mwri-App` verifies;
 *      - it is accepted when it verifies;
 *      - with no APP_SIGNATURE_SHA256 bound the app origin is refused
 *        (fail-closed) while browsers keep the documented fail-open behaviour;
 *      - the CORS preflight for the app origin is answered, and
 *        `X-Mwri-App` is in Access-Control-Allow-Headers (or its first request
 *        could never leave the WebView);
 *      - `_worker.js` wires the gate before any D1 work, for every `/api/*`.
 *
 * The backend half is SKIPPED (exit 0) in a clone that only holds the public
 * site, exactly like tools/test-guard.mjs. Point MWRI_CORE_DIR at the private
 * checkout to run it anyway:
 *
 *   MWRI_CORE_DIR=../mwri-core node tools/test-standalone-app.mjs
 *
 * Dependency-free: Node built-ins plus `node:vm` to evaluate the two browser
 * files against a fake window. No network access, no Worker runtime.
 *
 * Exit code 0 = all PASS (or skipped), 1 = at least one FAIL.
 */

import { readFileSync, existsSync } from 'node:fs';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

/* -------------------------------------------------------------------------- */
/* Harness                                                                     */
/* -------------------------------------------------------------------------- */

let passed = 0;
let skipped = 0;
const failures = [];

function ok(name) {
    passed += 1;
    console.log(`  PASS  ${name}`);
}

function fail(name, detail) {
    failures.push(`${name}${detail ? ` - ${detail}` : ''}`);
    console.log(`  FAIL  ${name}${detail ? ` - ${detail}` : ''}`);
}

async function test(name, fn) {
    try {
        await fn();
        ok(name);
    } catch (e) {
        fail(name, e && e.message ? e.message : String(e));
    }
}

function assert(cond, message) {
    if (!cond) throw new Error(message);
}

function equal(actual, expected, message) {
    if (actual !== expected) {
        throw new Error(`${message || 'values differ'}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
}

/* -------------------------------------------------------------------------- */
/* Fake browser environment                                                    */
/* -------------------------------------------------------------------------- */

const DIGEST = 'a'.repeat(64);
const VERSION = '8.5';

/**
 * A window good enough for js/config.js and native-bridge/client.js.
 * `fetch` is a spy that records the arguments it would send.
 */
function makeWindow(href, extra = {}) {
    const calls = [];
    const url = new URL(href);
    const win = {
        location: {
            href: url.href,
            protocol: url.protocol,
            hostname: url.hostname,
            host: url.host,
            origin: url.origin,
            pathname: url.pathname
        },
        console: {
            log() {},
            warn() {},
            error() {}
        },
        setTimeout,
        clearTimeout
    };
    win.fetch = function spyFetch(input, init) {
        calls.push({ input, init });
        return Promise.resolve({ ok: true, status: 200, url: String(input) });
    };
    win.__fetchCalls = calls;
    win.__nativeFetch = win.fetch;
    Object.assign(win, extra);
    return win;
}

/** Evaluate a browser script (an IIFE) against `win`. */
function runScript(relPath, win) {
    const code = readFileSync(path.join(repoRoot, relPath), 'utf8');
    const sandbox = {
        window: win,
        self: win,
        document: { addEventListener() {} },
        console: win.console,
        URL,
        Request,
        Headers,
        Response,
        Promise,
        Object,
        Array,
        String,
        Number,
        JSON,
        Math,
        setTimeout,
        clearTimeout,
        navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14) MwriFlixApp/' + VERSION }
    };
    sandbox.globalThis = sandbox;
    const context = vm.createContext(sandbox);
    vm.runInContext(code, context, { filename: relPath });
    return win;
}

/* -------------------------------------------------------------------------- */
/* A. js/config.js                                                             */
/* -------------------------------------------------------------------------- */

const CONFIG = 'js/config.js';

if (!existsSync(path.join(repoRoot, CONFIG))) {
    console.log(`SKIP  ${CONFIG} is missing - the lead owns that file; nothing to prove.`);
    process.exit(0);
}

await test('config: website keeps relative /api paths and exposes no app base', () => {
    const win = runScript(CONFIG, makeWindow('https://mwri.app/'));
    equal(win.MWRI_CONFIG.isNative, false, 'MWRI_CONFIG.isNative');
    equal(win.MWRI_CONFIG.apiBase, '', 'MWRI_CONFIG.apiBase on the site');
    equal(typeof win.mwriApi, 'function', 'window.mwriApi must be global');
    equal(win.mwriApi('/api/proxy?endpoint=movie%2F1'), '/api/proxy?endpoint=movie%2F1', 'mwriApi() on the site');
});

await test('config: website fetch() receives the untouched relative path', async () => {
    const win = runScript(CONFIG, makeWindow('https://mwri.app/'));
    await win.fetch('/api/proxy?endpoint=x', { headers: { Accept: 'application/json' } });
    equal(win.__fetchCalls.length, 1, 'one fetch');
    equal(win.__fetchCalls[0].input, '/api/proxy?endpoint=x', 'relative path must stay relative');
});

await test('config: app (https://localhost + Capacitor) makes the API base absolute', async () => {
    const win = makeWindow('https://localhost/', { Capacitor: { isNativePlatform: () => true } });
    runScript(CONFIG, win);
    equal(win.MWRI_CONFIG.isNative, true, 'MWRI_CONFIG.isNative in the app');
    equal(win.MWRI_CONFIG.apiBase, 'https://mwri.app', 'MWRI_CONFIG.apiBase in the app');
    equal(win.mwriApi('/api/auth/me'), 'https://mwri.app/api/auth/me', 'mwriApi() in the app');
    await win.fetch('/api/extra-sources?title=x');
    equal(
        win.__fetchCalls[0].input,
        'https://mwri.app/api/extra-sources?title=x',
        'app fetch() must go to the API host'
    );
});

await test('config: a non-API path is never rewritten in the app', () => {
    const win = makeWindow('https://localhost/', { Capacitor: { isNativePlatform: () => true } });
    runScript(CONFIG, win);
    equal(win.mwriApi('/js/app.min.js'), '/js/app.min.js', 'assets stay local');
    equal(win.mwriApi('https://example.com/api/x'), 'https://example.com/api/x', 'absolute URLs untouched');
});

/* -------------------------------------------------------------------------- */
/* B. app/native-bridge/client.js                                              */
/* -------------------------------------------------------------------------- */

const BRIDGE = 'app/native-bridge/client.js';

function appBridgeWindow(href, digest = DIGEST) {
    return makeWindow(href, {
        Capacitor: {
            isNativePlatform: () => true,
            Plugins: {
                MwriClient: {
                    getAttestation: () => Promise.resolve({ signatureSha256: digest, versionName: VERSION })
                }
            }
        },
        MwriNative: { isNative: true },
        MWRI_CONFIG: { isNative: true, apiBase: 'https://mwri.app', siteBase: 'https://mwri.app' }
    });
}

function headerOf(call, name) {
    const init = call && call.init;
    if (!init || !init.headers) return null;
    const headers = init.headers;
    if (typeof headers.get === 'function') return headers.get(name);
    return null;
}

await test('bridge: app page gets X-Mwri-App on a relative /api call', async () => {
    const win = runScript(BRIDGE, appBridgeWindow('https://localhost/'));
    await win.fetch('/api/proxy?endpoint=genre%2Fall');
    equal(win.__fetchCalls.length, 1, 'one fetch');
    equal(headerOf(win.__fetchCalls[0], 'X-Mwri-App'), `${DIGEST}.${VERSION}`, 'attestation header');
});

await test('bridge: app page gets X-Mwri-App on an ALREADY ABSOLUTE API call', async () => {
    // This is the ordering case that matters: js/config.js may have rewritten the
    // path (or a caller passed an absolute URL) before this shim saw it.
    const win = runScript(BRIDGE, appBridgeWindow('https://localhost/'));
    await win.fetch('https://mwri.app/api/stream?url=https%3A%2F%2Fx');
    equal(headerOf(win.__fetchCalls[0], 'X-Mwri-App'), `${DIGEST}.${VERSION}`, 'attestation header on the API host');
});

await test('bridge: attestation is NOT sent to third parties or static assets', async () => {
    const win = runScript(BRIDGE, appBridgeWindow('https://localhost/'));
    await win.fetch('https://mwri.app/js/app.min.js');
    await win.fetch('https://cdn.example.com/api/telemetry');
    await win.fetch('https://cdn.example.com/movie.mp4');
    for (const call of win.__fetchCalls) {
        equal(headerOf(call, 'X-Mwri-App'), null, `no header for ${call.input}`);
    }
});

await test('bridge: a plain browser is left byte-identical (fetch identity kept)', () => {
    const win = makeWindow('https://mwri.app/');
    const before = win.fetch;
    runScript(BRIDGE, win);
    equal(win.fetch, before, 'window.fetch must not be replaced without Capacitor');
});

await test('bridge: an unusable/unsigned plugin sends no header (fail-quiet)', async () => {
    const win = runScript(BRIDGE, appBridgeWindow('https://localhost/', 'not-a-digest'));
    await win.fetch('/api/proxy?endpoint=x');
    equal(headerOf(win.__fetchCalls[0], 'X-Mwri-App'), null, 'malformed digest must never be sent');
});

/* ---- media element: the same claim cannot travel in a header -------------- */

/** A stand-in for HTMLMediaElement: enough of the `src` contract to patch it. */
function makeMediaClass() {
    const values = new WeakMap();
    function Media() {}
    Object.defineProperty(Media.prototype, 'src', {
        configurable: true,
        enumerable: true,
        get() {
            return values.get(this) || '';
        },
        set(value) {
            values.set(this, value);
        }
    });
    Media.prototype.setAttribute = function setAttribute(name, value) {
        if (String(name).toLowerCase() === 'src') values.set(this, value);
    };
    return Media;
}

await test('media: <video src="/api/stream..."> gets the claim appended (config, then bridge)', () => {
    const Media = makeMediaClass();
    const win = makeWindow('https://localhost/', { Capacitor: { isNativePlatform: () => true } });
    win.HTMLMediaElement = Media;
    win.XMLHttpRequest = function XMLHttpRequest() {};
    win.XMLHttpRequest.prototype.open = function open() {};
    runScript(CONFIG, win);
    win.Capacitor.Plugins = { MwriClient: { getAttestation: () => Promise.resolve({ signatureSha256: DIGEST, versionName: VERSION }) } };
    win.MwriNative = { isNative: true };
    win.MWRI_CONFIG = { isNative: true, apiBase: 'https://mwri.app', siteBase: 'https://mwri.app' };
    runScript(BRIDGE, win);
    return new Promise((resolve) => {
        // Let the attestation round-trip (warmed in start()) settle.
        win.MwriNative.client.headerValue().then(() => {
            const video = new Media();
            video.src = '/api/stream?url=https%3A%2F%2Fx&token=t';
            equal(
                video.src,
                `https://mwri.app/api/stream?url=https%3A%2F%2Fx&token=t&mwri-app=${DIGEST}.${VERSION}`,
                'media URL must be absolute and carry the claim'
            );
            const cdn = new Media();
            cdn.src = 'https://cdn.example.com/movie.mp4';
            equal(cdn.src, 'https://cdn.example.com/movie.mp4', 'third-party media untouched');
            resolve();
        });
    });
});

await test('media: the opposite script order (bridge, then config) also works', () => {
    const Media = makeMediaClass();
    const win = makeWindow('https://localhost/');
    win.HTMLMediaElement = Media;
    win.XMLHttpRequest = function XMLHttpRequest() {};
    win.XMLHttpRequest.prototype.open = function open() {};
    win.Capacitor = {
        isNativePlatform: () => true,
        Plugins: { MwriClient: { getAttestation: () => Promise.resolve({ signatureSha256: DIGEST, versionName: VERSION }) } }
    };
    win.MwriNative = { isNative: true };
    win.MWRI_CONFIG = { isNative: true, apiBase: 'https://mwri.app', siteBase: 'https://mwri.app' };
    runScript(BRIDGE, win);
    return win.MwriNative.client.headerValue().then(() => {
        runScript(CONFIG, win); // config sees isNative (Capacitor) and wraps the bridge's setter
        const video = new Media();
        video.src = '/api/stream?url=x';
        equal(
            video.src,
            `https://mwri.app/api/stream?url=x&mwri-app=${DIGEST}.${VERSION}`,
            'either load order must produce the same URL'
        );
    });
});

/* -------------------------------------------------------------------------- */
/* Static check: every /api literal must start a string (that is what the      */
/* shim rewrites). `api/comments` or a concatenated "/ap" + "i/..." would slip */
/* past js/config.js and 404 against the WebView origin.                       */
/* -------------------------------------------------------------------------- */

/**
 * Classify every `/api/` occurrence in `text` as 'comment', 'string-start'
 * (the literal opens the string, so js/config.js can rewrite it) or 'other'.
 *
 * A tiny tokenizer, not a byte heuristic: the first version of this check
 * flagged 14 doc-comment mentions ("POST /api/posters") and would have been
 * either noisy or, worse, silently ignored.
 */
function classifyApiLiterals(text) {
    const found = [];
    let i = 0;
    const n = text.length;
    while (i < n) {
        const c = text[i];
        const next = text[i + 1];
        if (c === '/' && next === '/') {
            const start = i;
            while (i < n && text[i] !== '\n') i += 1;
            collect(text, start, i, 'comment', found);
            continue;
        }
        if (c === '/' && next === '*') {
            const start = i;
            i += 2;
            while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
            i = Math.min(n, i + 2);
            collect(text, start, i, 'comment', found);
            continue;
        }
        if (c === '"' || c === "'" || c === '`') {
            const quote = c;
            const start = i;
            i += 1;
            while (i < n) {
                if (text[i] === '\\') { i += 2; continue; }
                if (text[i] === quote) { i += 1; break; }
                i += 1;
            }
            const inner = { start: start + 1, end: i - 1 };
            for (let k = start; k < i; k += 1) {
                if (text.startsWith('/api/', k)) {
                    found.push({ index: k, kind: k === inner.start ? 'string-start' : 'other' });
                }
            }
            continue;
        }
        if (text.startsWith('/api/', i)) {
            found.push({ index: i, kind: 'other' });
            i += 5;
            continue;
        }
        i += 1;
    }
    return found;
}

function collect(text, start, end, kind, out) {
    const slice = text.slice(start, end);
    let index = slice.indexOf('/api/');
    while (index !== -1) {
        out.push({ index: start + index, kind });
        index = slice.indexOf('/api/', index + 1);
    }
}

await test('static: every /api literal in code starts its string literal', () => {
    const dir = path.join(repoRoot, 'js');
    const bad = [];
    let inCode = 0;
    let inComments = 0;
    for (const name of readdirSync(dir)) {
        if (!name.endsWith('.js')) continue;
        const text = readFileSync(path.join(dir, name), 'utf8');
        for (const hit of classifyApiLiterals(text)) {
            if (hit.kind === 'comment') {
                inComments += 1;
                continue;
            }
            inCode += 1;
            if (hit.kind !== 'string-start') {
                bad.push(`${name}: ...${text.slice(Math.max(0, hit.index - 16), hit.index + 16)}...`);
            }
        }
    }
    assert(inCode > 0, 'no /api/ literal in code at all - did the scan break?');
    equal(bad.length, 0, `literals the shim cannot rewrite (${inCode} code, ${inComments} comment): ${bad.join(' | ')}`);
});

/* -------------------------------------------------------------------------- */
/* C. Worker guard (needs the private backend)                                 */
/* -------------------------------------------------------------------------- */

function resolveBackend() {
    const candidates = [];
    if (process.env.MWRI_CORE_DIR) candidates.push(path.resolve(process.env.MWRI_CORE_DIR, 'src'));
    candidates.push(path.join(repoRoot, 'src'));
    candidates.push(path.resolve(repoRoot, '..', 'mwri-core', 'src'));
    for (const dir of candidates) {
        if (existsSync(path.join(dir, 'utils', 'security.js'))) return dir;
    }
    return null;
}

const backendSrc = resolveBackend();
if (!backendSrc) {
    console.log('\nSKIP  backend guard tests: no src/utils/security.js found.');
    console.log('      The Worker lives in the private repo khode-mwri/mwri-core.');
    console.log('      Run with MWRI_CORE_DIR=<path to mwri-core> to include them.');
} else {
    console.log(`\nbackend: ${backendSrc}`);
    const securityUrl = new URL(`file://${path.join(backendSrc, 'utils', 'security.js').replace(/\\/g, '/')}`).href;
    const corsUrl = new URL(`file://${path.join(backendSrc, 'utils', 'cors.js').replace(/\\/g, '/')}`).href;
    const workerPath = path.resolve(backendSrc, '..', '_worker.js');
    const security = await import(securityUrl);
    const cors = await import(corsUrl);

    const boundEnv = { APP_SIGNATURE_SHA256: DIGEST };
    const unboundEnv = {};

    const req = (headers, url = 'https://mwri.app/api/proxy?endpoint=genre%2Fall', method = 'GET') =>
        new Request(url, { method, headers });

    /* ---- a. browsers behave exactly as today ------------------------------ */

    await test('guard/browser: Origin https://mwri.app is accepted (unchanged)', async () => {
        equal(await security.isAuthorizedClientRequestWithEnv(req({ Origin: 'https://mwri.app' }), unboundEnv), true);
        equal(await security.isAuthorizedClientRequest(req({ Origin: 'https://mwri.app' })), true);
    });

    await test('guard/browser: Sec-Fetch-Site same-origin is accepted (unchanged)', async () => {
        equal(await security.isAuthorizedClientRequestWithEnv(req({ 'Sec-Fetch-Site': 'same-origin' }), unboundEnv), true);
    });

    await test('guard/browser: Referer https://mwri.app/... is accepted (unchanged)', async () => {
        equal(await security.isAuthorizedClientRequestWithEnv(req({ Referer: 'https://mwri.app/?m=12' }), unboundEnv), true);
    });

    await test('guard/browser: local dev Origin http://localhost:8787 still accepted', async () => {
        equal(await security.isAuthorizedClientRequestWithEnv(req({ Origin: 'http://localhost:8787' }), unboundEnv), true);
        equal(security.isTrustedClientOrigin('http://localhost:8787'), true, 'dev port is a browser origin');
    });

    await test('guard/browser: a curl-style request is still refused', async () => {
        equal(await security.isAuthorizedClientRequestWithEnv(req({}), unboundEnv), false);
        equal(await security.isAuthorizedClientRequest(req({ 'User-Agent': 'curl/8.5.0' })), false);
    });

    await test('guard/browser: an unrelated Origin is still refused', async () => {
        equal(await security.isAuthorizedClientRequestWithEnv(req({ Origin: 'https://evil.example' }), unboundEnv), false);
    });

    /* ---- b. app origin without a valid attestation is refused ------------- */

    for (const origin of ['https://localhost', 'capacitor://localhost']) {
        await test(`guard/app: ${origin} without X-Mwri-App is REFUSED`, async () => {
            equal(security.isCapacitorAppOrigin(origin), true, 'recognised as the app origin');
            equal(security.isTrustedClientOrigin(origin), false, 'must not be browser-trusted');
            equal(await security.isAuthorizedClientRequestWithEnv(req({ Origin: origin }), boundEnv), false);
            equal(await security.isAuthorizedClientRequestWithEnv(req({ Origin: origin }), unboundEnv), false, 'fail-closed when unbound');
            equal(await security.isAuthorizedClientRequest(req({ Origin: origin })), false, 'sync guard has no secret: refuse');
        });

        await test(`guard/app: ${origin} with a WRONG or malformed digest is REFUSED`, async () => {
            equal(await security.isAuthorizedClientRequestWithEnv(req({ Origin: origin, 'X-Mwri-App': 'b'.repeat(64) }), boundEnv), false);
            equal(await security.isAuthorizedClientRequestWithEnv(req({ Origin: origin, 'X-Mwri-App': 'garbage' }), boundEnv), false);
            equal(await security.isAuthorizedClientRequestWithEnv(req({ Origin: origin, 'X-Mwri-App': '' }), boundEnv), false);
        });

        await test(`guard/app: ${origin} via Referer only is also REFUSED without attestation`, async () => {
            equal(await security.isAuthorizedClientRequestWithEnv(req({ Referer: origin + '/' }), boundEnv), false);
        });
    }

    await test('guard/app: the X-Mwri-Client escape hatch does not admit the app origin', async () => {
        const secret = 'client-secret';
        // Reproduce today's HMAC message so the value is genuinely valid.
        const msg = security.clientEscapeHatchMessage();
        const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
        const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg));
        const hex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('');
        equal(
            await security.isAuthorizedClientRequestWithEnv(req({ 'X-Mwri-Client': hex }), { CLIENT_SIGNING_KEY: secret }),
            true,
            'the escape hatch itself still works for a browser-less automated client'
        );
        equal(
            await security.isAuthorizedClientRequestWithEnv(
                req({ Origin: 'https://localhost', 'X-Mwri-Client': hex }),
                { CLIENT_SIGNING_KEY: secret, APP_SIGNATURE_SHA256: DIGEST }
            ),
            false,
            'the app origin needs the app attestation, not the client HMAC'
        );
    });

    /* ---- c. app origin with a valid attestation is accepted --------------- */

    for (const origin of ['https://localhost', 'capacitor://localhost']) {
        await test(`guard/app: ${origin} with a valid signature is ACCEPTED`, async () => {
            equal(await security.isAuthorizedClientRequestWithEnv(req({ Origin: origin, 'X-Mwri-App': DIGEST }), boundEnv), true);
            equal(await security.isAuthorizedClientRequestWithEnv(req({ Origin: origin, 'X-Mwri-App': `${DIGEST}.${VERSION}` }), boundEnv), true);
        });
    }

    await test('guard/app: verifyAppOriginRequest() returns null for browsers, 403 for a forged app request', async () => {
        equal(security.verifyAppOriginRequest(req({ Origin: 'https://mwri.app' }), boundEnv), null, 'browser untouched');
        equal(security.verifyAppOriginRequest(req({ 'Sec-Fetch-Site': 'same-origin' }), boundEnv), null, 'browser untouched');
        const denied = security.verifyAppOriginRequest(req({ Origin: 'https://localhost' }), boundEnv);
        assert(denied && typeof denied.status === 'number', 'a Response must be returned');
        equal(denied.status, 403, 'status');
        const body = await denied.text();
        assert(body.includes('error'), 'generic JSON error body');
        assert(!body.includes(DIGEST), 'the body must never leak the expected digest');
        equal(security.verifyAppOriginRequest(req({ Origin: 'https://localhost', 'X-Mwri-App': DIGEST }), boundEnv), null);
    });

    /* ---- c2. media requests: same claim, query transport ------------------ */

    const streamUrl = (suffix = '') => `https://mwri.app/api/stream?url=https%3A%2F%2Fx&token=t${suffix}`;

    await test('guard/app: a media GET carrying ?mwri-app=<digest> is ACCEPTED', async () => {
        equal(await security.isAuthorizedClientRequestWithEnv(req({ Referer: 'https://localhost/' }, streamUrl(`&mwri-app=${DIGEST}`)), boundEnv), true);
        // A <video> request has no Origin header and no custom headers.
        equal(security.verifyAppOriginRequest(req({ Referer: 'https://localhost/' }, streamUrl(`&mwri-app=${DIGEST}`)), boundEnv), null);
    });

    await test('guard/app: a media GET WITHOUT the claim stays REFUSED', async () => {
        equal(await security.isAuthorizedClientRequestWithEnv(req({ Referer: 'https://localhost/' }, streamUrl()), boundEnv), false);
        const denied = security.verifyAppOriginRequest(req({ Referer: 'https://localhost/' }, streamUrl()), boundEnv);
        equal(denied && denied.status, 403, 'stream without the claim');
    });

    await test('guard/app: a WRONG ?mwri-app value is refused', async () => {
        equal(await security.isAuthorizedClientRequestWithEnv(req({ Referer: 'https://localhost/' }, streamUrl(`&mwri-app=${'b'.repeat(64)}`)), boundEnv), false);
    });

    await test('gate: the query claim also satisfies verifyAppAttestation() on a gated path', async () => {
        // APP_GATE=on refuses the app shell UA without an attestation; the media
        // request must not be collateral damage.
        const gateEnv = { APP_SIGNATURE_SHA256: DIGEST, APP_GATE: 'on' };
        const ua = { 'User-Agent': `Mozilla/5.0 (Linux; Android 14) MwriFlixApp/${VERSION}`, Referer: 'https://localhost/' };
        const withoutClaim = security.verifyAppAttestation(req(ua, streamUrl()), gateEnv);
        assert(withoutClaim && withoutClaim.status === 403, 'headerless app-like media request must be refused under APP_GATE=on');
        equal(security.verifyAppAttestation(req(ua, streamUrl(`&mwri-app=${DIGEST}`)), gateEnv), null, 'the query claim must satisfy the gate');
        const forged = security.verifyAppAttestation(req(ua, streamUrl(`&mwri-app=${'b'.repeat(64)}`)), gateEnv);
        assert(forged && forged.status === 403, 'a forged query claim must be refused');
    });

    await test('gate: browsers keep the fail-open path (no claim, no APP_GATE)', async () => {
        equal(security.verifyAppAttestation(req({ Referer: 'https://mwri.app/' }, streamUrl()), { APP_SIGNATURE_SHA256: DIGEST }), null);
    });

    /* ---- d. CORS preflight ------------------------------------------------ */

    await test('cors: the app preflight is answered and allows X-Mwri-App', async () => {
        const preflight = cors.handleCorsPreflight(
            new Request('https://mwri.app/api/auth/me', {
                method: 'OPTIONS',
                headers: {
                    Origin: 'https://localhost',
                    'Access-Control-Request-Method': 'POST',
                    'Access-Control-Request-Headers': 'x-mwri-app, content-type'
                }
            })
        );
        equal(preflight.status, 204, 'preflight status');
        equal(preflight.headers.get('Access-Control-Allow-Origin'), 'https://localhost', 'ACAO must echo the app origin');
        equal(preflight.headers.get('Access-Control-Allow-Credentials'), 'true', 'credentials allowed for the app origin');
        const allowed = (preflight.headers.get('Access-Control-Allow-Headers') || '').toLowerCase();
        assert(allowed.includes('x-mwri-app'), `X-Mwri-App missing from Allow-Headers: ${allowed}`);
        assert(allowed.includes('content-type'), `Content-Type missing from Allow-Headers: ${allowed}`);
        const methods = (preflight.headers.get('Access-Control-Allow-Methods') || '').toUpperCase();
        assert(methods.includes('POST'), 'POST must stay allowed');
    });

    await test('cors: public routes keep the wildcard and the capacitor scheme echoes', async () => {
        const proxy = cors.handleCorsPreflight(
            new Request('https://mwri.app/api/proxy?endpoint=genre%2Fall', {
                method: 'OPTIONS',
                headers: { Origin: 'capacitor://localhost' }
            })
        );
        equal(proxy.headers.get('Access-Control-Allow-Origin'), '*', 'public route stays wildcard');
        const sensitive = cors.handleCorsPreflight(
            new Request('https://mwri.app/api/comments', {
                method: 'OPTIONS',
                headers: { Origin: 'capacitor://localhost' }
            })
        );
        equal(sensitive.headers.get('Access-Control-Allow-Origin'), 'capacitor://localhost', 'capacitor scheme echoed');
    });

    await test('cors: a browser origin still gets today\'s CORS answer', () => {
        const preflight = cors.handleCorsPreflight(
            new Request('https://mwri.app/api/auth/me', {
                method: 'OPTIONS',
                headers: { Origin: 'https://mwri.app' }
            })
        );
        equal(preflight.headers.get('Access-Control-Allow-Origin'), 'https://mwri.app');
        equal(preflight.headers.get('Access-Control-Allow-Credentials'), 'true');
    });

    /* ---- e. _worker.js wiring (gate runs before any D1 work) -------------- */

    if (!existsSync(workerPath)) {
        console.log('  SKIP  _worker.js not found next to src/');
    } else {
        const worker = (await import(new URL(`file://${workerPath.replace(/\\/g, '/')}`).href)).default;
        const ctx = { waitUntil() {} };
        const call = (headers, url = 'https://mwri.app/api/comments') =>
            worker.fetch(new Request(url, { headers }), boundEnv, ctx);

        await test('worker: app origin without attestation is 403 on a route with no other guard', async () => {
            const res = await call({ Origin: 'https://localhost' });
            equal(res.status, 403, 'status');
        });

        await test('worker: the same route with a valid attestation passes the gate', async () => {
            const res = await call({ Origin: 'https://localhost', 'X-Mwri-App': `${DIGEST}.${VERSION}` });
            assert(res.status !== 403, `still refused (${res.status}) - the gate did not accept the app`);
        });

        await test('worker: an ordinary browser request behaves as before', async () => {
            const withOrigin = await call({ Origin: 'https://mwri.app' });
            const withFetchMeta = await call({ 'Sec-Fetch-Site': 'same-origin' });
            assert(withOrigin.status !== 403, `browser Origin refused (${withOrigin.status})`);
            assert(withFetchMeta.status !== 403, `browser Sec-Fetch-Site refused (${withFetchMeta.status})`);
        });

        await test('worker: the app preflight reaches the CORS layer, not the gate', async () => {
            const res = await worker.fetch(
                new Request('https://mwri.app/api/proxy?endpoint=genre%2Fall', {
                    method: 'OPTIONS',
                    headers: {
                        Origin: 'https://localhost',
                        'Access-Control-Request-Method': 'GET',
                        'Access-Control-Request-Headers': 'x-mwri-app'
                    }
                }),
                boundEnv,
                ctx
            );
            equal(res.status, 204, 'preflight status');
            equal(res.headers.get('Access-Control-Allow-Origin'), '*', 'proxy preflight keeps the wildcard');
        });
    }
}

/* -------------------------------------------------------------------------- */
/* Report                                                                      */
/* -------------------------------------------------------------------------- */

console.log('');
if (failures.length) {
    console.error(`FAILED - ${failures.length} problem(s), ${passed} passed:`);
    for (const f of failures) console.error(`  x ${f}`);
    process.exit(1);
}
console.log(`OK - ${passed} checks passed${skipped ? `, ${skipped} skipped` : ''}.`);
process.exit(0);
