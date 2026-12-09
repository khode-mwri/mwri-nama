#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * Harness for the app's image path: js/app.js + js/config.js + js/posters.js.
 *
 * The owner's screenshots (2026-12-09) showed a hero with no backdrop, a
 * torn-image glyph in its top-right corner, and an empty detail backdrop while
 * every poster rendered. The cause was measured against the deployed Worker:
 *
 *   GET /api/img?url=…   Referer: https://mwri.app/   -> 200 image/jpeg
 *   GET /api/img?url=…   Origin:  https://localhost   -> 403 {error:"…invalid app…"}
 *
 * The app's page origin is `https://localhost` (the APK loads the bundled www),
 * and a header cannot be attached to an <img> or a CSS background. So the only
 * way an image can reach the screen inside the app is the attested `fetch()`.
 *
 * This harness proves the three behaviours that fix the screenshots:
 *
 *   1. every URL the app hands to the DOM is ABSOLUTE — TMDB artwork goes
 *      through `https://mwri.app/api/img?url=…`, the provider host (reachable
 *      from Iran without the proxy) is used directly, and a bare `/api/img`
 *      string is never produced;
 *   2. a failing image hides itself instead of leaving the WebView's torn-image
 *      glyph (and a fallback URL is tried exactly once first);
 *   3. a card keeps its catalogue poster when the TMDB upgrade cannot be
 *      displayed (404 / refused fetch).
 *
 * Run:  node tools/test-app-images.mjs
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { setTimeout as sleep } from 'node:timers/promises';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const CONFIG = readFileSync(path.join(repoRoot, 'js', 'config.js'), 'utf8');
const APP = readFileSync(path.join(repoRoot, 'js', 'app.js'), 'utf8');
const POSTERS = readFileSync(path.join(repoRoot, 'js', 'posters.js'), 'utf8');

const API = 'https://mwri.app';
const PROVIDER = 'https://server-hi-speed-iran.info/uploads/cache';
const PROVIDER_POSTER = `${PROVIDER}/poster_thumb/uploads/jpg/aa1.jpg`;
const PROVIDER_COVER = `${PROVIDER}/cover_thumb/uploads/jpg/aa1c.jpg`;
const TMDB_BACKDROP = 'https://image.tmdb.org/t/p/w1280/8ZTVqvKDQ8emSGUEMjsS4yHAwrp.jpg';

/* ===========================================================================
 * Assertion kit
 * =========================================================================== */

const results = [];
let failures = 0;

function check(name, condition, detail) {
    const ok = Boolean(condition);
    results.push({ name, ok, detail });
    if (ok) console.log(`  ok   ${name}`);
    else {
        failures += 1;
        console.log(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`);
    }
}

function section(title) {
    console.log(`\n${title}`);
}

/* ===========================================================================
 * Fake browser
 * =========================================================================== */

/** URL with the two blob helpers the loader needs (Node's URL has neither). */
class FakeURL extends URL {
    static createObjectURL(blob) {
        const tag = String((blob && blob.__id) || 'blob');
        return `blob:https://localhost/${tag}`;
    }
    static revokeObjectURL() {}
}

class FakeBlob {
    constructor(parts, options = {}) {
        this.parts = parts;
        this.type = options.type || 'image/jpeg';
        FakeBlob.counter += 1;
        this.__id = `b${FakeBlob.counter}`;
    }
}
FakeBlob.counter = 0;

function makeElement(id) {
    const el = {
        id,
        style: {},
        attributes: {},
        classList: {
            _set: new Set(),
            add(name) { this._set.add(name); },
            remove(name) { this._set.delete(name); },
            contains(name) { return this._set.has(name); }
        },
        textContent: '',
        innerHTML: '',
        dataset: {},
        offsetHeight: 0,
        setAttribute(name, value) {
            el.attributes[name] = String(value);
            if (name === 'src') el.src = String(value);
        },
        getAttribute(name) {
            return Object.prototype.hasOwnProperty.call(el.attributes, name) ? el.attributes[name] : null;
        },
        removeAttribute(name) {
            delete el.attributes[name];
            if (name === 'src') el.src = '';
        },
        addEventListener() {},
        removeEventListener() {},
        appendChild() {},
        querySelectorAll() { return []; }
    };
    return el;
}

/** <img> whose load fails for anything in `failSet`. */
function makeImage(id, failSet) {
    const img = makeElement(id);
    let value = '';
    Object.defineProperty(img, 'src', {
        configurable: true,
        get() { return value; },
        set(next) {
            value = next == null ? '' : String(next);
            if (value) img.attributes.src = value;
            else delete img.attributes.src;
            if (!value) return;
            const failed = failSet.has(value);
            setImmediate(() => {
                if (failed) {
                    if (typeof img.onerror === 'function') img.onerror({ type: 'error' });
                } else if (typeof img.onload === 'function') {
                    img.onload({ type: 'load' });
                }
            });
        }
    });
    return img;
}

/**
 * Sandbox that runs js/config.js and js/app.js the way the APK does:
 * origin https://localhost, Capacitor present, and an `X-Mwri-App`-capable
 * fetch that only answers the Worker's own allow-list.
 */
function createAppSandbox(options = {}) {
    const state = {
        fetches: [],
        bridge: [],
        imageFailSet: new Set(options.imageFailSet || []),
        blobs: [],
        imageLoads: []
    };

    const elements = new Map();
    const heroImg = makeImage('hero-banner-img', state.imageFailSet);
    elements.set('hero-banner-img', heroImg);
    for (const id of [
        'hero-banner', 'hero-title', 'hero-desc', 'hero-imdb', 'hero-year', 'hero-type',
        'hero-dots', 'toast-box', 'modal-hero-bg', 'modal-poster-img', 'modal-title',
        'modal-imdb', 'modal-year', 'modal-duration', 'modal-type-label', 'modal-description'
    ]) {
        elements.set(id, makeElement(id));
    }

    const sandbox = {
        console,
        JSON,
        Math,
        Date,
        Object,
        Array,
        String,
        Number,
        Boolean,
        Error,
        RegExp,
        Promise,
        Set,
        Map,
        Symbol,
        setTimeout,
        clearTimeout,
        setImmediate,
        requestAnimationFrame: (fn) => setImmediate(fn)
    };
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;

    sandbox.URL = FakeURL;
    sandbox.Blob = FakeBlob;
    sandbox.location = options.browser
        ? { href: 'https://mwri.app/', origin: 'https://mwri.app', protocol: 'https:', hostname: 'mwri.app' }
        : { href: 'https://localhost/', origin: 'https://localhost', protocol: 'https:', hostname: 'localhost' };
    sandbox.innerHeight = 900;
    sandbox.scrollY = 0;
    if (!options.browser) {
        sandbox.Capacitor = {
            isNativePlatform: () => true,
            getPlatform: () => 'android'
        };
    }
    sandbox.sessionStorage = {
        _s: new Map(),
        getItem(k) { return this._s.has(String(k)) ? this._s.get(String(k)) : null; },
        setItem(k, v) { this._s.set(String(k), String(v)); },
        removeItem(k) { this._s.delete(String(k)); }
    };
    sandbox.localStorage = sandbox.sessionStorage;
    sandbox.addEventListener = () => {};
    sandbox.removeEventListener = () => {};
    sandbox.dispatchEvent = () => {};

    // The app only ever fetches API paths. `networkFetch` is what leaves the
    // WebView; it records the final URL (which the shim has made absolute).
    const networkFetch = function networkFetch(input) {
        const url = String(input);
        state.fetches.push({ url });
        return new Promise((resolve) => {
            setImmediate(() => {
                if (options.fetchFails) {
                    resolve({ ok: false, status: 403, blob: async () => null });
                    return;
                }
                const blob = new FakeBlob(['bytes'], { type: 'image/jpeg' });
                state.blobs.push(blob);
                resolve({ ok: true, status: 200, blob: async () => blob });
            });
        });
    };
    sandbox.fetch = networkFetch;

    const document = {
        readyState: 'complete',
        body: makeElement('body'),
        documentElement: makeElement('html'),
        listeners: {},
        addEventListener(name, fn) { this.listeners[name] = fn; },
        removeEventListener() {},
        getElementById(id) { return elements.get(id) || null; },
        querySelectorAll() { return []; },
        createElement(tag) { return makeElement(tag); }
    };
    sandbox.document = document;

    vm.createContext(sandbox);
    vm.runInContext(CONFIG, sandbox, { filename: 'js/config.js' });
    vm.runInContext(APP, sandbox, { filename: 'js/app.js' });

    // Emulate native-bridge/client.js wrapping the page's fetch: it looks at the
    // CALLER's argument and attaches X-Mwri-App only for a same-origin `/api` path.
    const shimmedFetch = sandbox.fetch;
    sandbox.fetch = function attestationFetch(input) {
        const url = String(input);
        const attested = url.charAt(0) === '/' && url.indexOf('/api/') === 0;
        state.bridge.push({ url, attested });
        return shimmedFetch.apply(this, arguments);
    };
    // app.js boots on DOMContentLoaded; build the instance directly so the test
    // can drive setHeroBanner without the (unreachable) network feed.
    vm.runInContext('window.__app = new CinemaApp();', sandbox, { filename: 'harness:instance' });

    return { sandbox, state, elements, heroImg, app: sandbox.__app };
}

/* ===========================================================================
 * Scenarios — app.js + config.js
 * =========================================================================== */

async function scenarioHero() {
    section('1. hero backdrop: absolute URL, TMDB through /api/img, provider direct');
    const { sandbox, state, elements, heroImg, app } = createAppSandbox();

    check('the sandbox is seen as the native app', sandbox.MWRI_CONFIG.isNative === true);
    check('an image helper exists', Boolean(sandbox.mwriImage && typeof sandbox.mwriImage.load === 'function'));

    // (a) provider item: the provider host is reachable from Iran, so it is used
    // as-is — no dead /api/img hop from an <img>.
    const providerMovie = {
        id: 7, title: 'Inception', year: '2010', type: 'movie',
        image: PROVIDER_POSTER, cover: PROVIDER_COVER
    };
    app.setHeroBanner(providerMovie);
    await sleep(30);

    const banner = elements.get('hero-banner');
    const providerBg = String(banner.style.backgroundImage || '');
    check(
        'provider hero backdrop is the raw provider URL (absolute, no proxy)',
        providerBg === `url('${PROVIDER_COVER}')`,
        providerBg
    );
    check(
        'no /api/img request is made for a directly reachable provider image',
        state.fetches.length === 0,
        `${state.fetches.length} fetch(es)`
    );
    check(
        'the hero <img> got the same absolute URL',
        String(heroImg.getAttribute('src') || '') === PROVIDER_COVER,
        String(heroImg.getAttribute('src'))
    );

    // (b) TMDB URL: filtered inside Iran, so it MUST go through the proxy — as an
    // absolute URL, because the page origin is https://localhost.
    const tmdbReturned = app.getProxiedImageUrl(TMDB_BACKDROP);
    check(
        'getProxiedImageUrl() returns an absolute /api/img URL for TMDB artwork',
        tmdbReturned === `${API}/api/img?url=${encodeURIComponent(TMDB_BACKDROP)}`,
        tmdbReturned
    );
    check('…and never a bare relative path', !/^\/api\//.test(tmdbReturned), tmdbReturned);

    // (c) the TMDB upgrade lands as a blob: URL, fetched from the attested path.
    const beforeBridge = state.bridge.length;
    const painted = await app.setBackdropImage(banner, heroImg, tmdbReturned);
    const upgradeBridge = state.bridge.slice(beforeBridge);
    check(
        'the TMDB bytes are requested through a relative /api path, so X-Mwri-App is attached',
        upgradeBridge.length === 1 && upgradeBridge[0].attested === true,
        upgradeBridge.map((f) => `${f.url}${f.attested ? ' [attested]' : ''}`).join(' | ')
    );
    const upgradeFetch = state.fetches.slice(-1);
    check(
        '…and the shim then sends it to the API origin absolutely',
        upgradeFetch.length === 1 && upgradeFetch[0].url === tmdbReturned,
        upgradeFetch.map((f) => f.url).join(' | ')
    );
    check('…and the hero is painted from a blob: URL', painted.startsWith('blob:'), painted);
    check(
        'the painted backdrop is that blob: URL',
        String(banner.style.backgroundImage) === `url('${painted}')`,
        String(banner.style.backgroundImage)
    );

    // (d) the hero <img> of the owner's screenshot: when its bitmap cannot be
    // decoded the element hides instead of painting a torn-image glyph.
    const broken = createAppSandbox({ imageFailSet: [PROVIDER_COVER] });
    broken.app.setHeroBanner(providerMovie);
    await sleep(40);
    check(
        'a hero whose image fails is hidden (no torn-icon corner)',
        broken.heroImg.style.visibility === 'hidden',
        broken.heroImg.style.visibility
    );

    // (e) the website must not change: outside the app the proxy stays a relative
    // same-origin path, exactly as before.
    const web = createAppSandbox({ browser: true });
    check('a browser is not treated as the app', web.sandbox.MWRI_CONFIG.isNative === false);
    const webUrl = web.app.getProxiedImageUrl(TMDB_BACKDROP);
    check(
        'in a browser the proxy URL is still relative (/api/img)',
        webUrl === `/api/img?url=${encodeURIComponent(TMDB_BACKDROP)}`,
        webUrl
    );
    check(
        'in a browser the provider URL is proxied exactly as before',
        web.app.getProxiedImageUrl(PROVIDER_COVER) === `/api/img?url=${encodeURIComponent(PROVIDER_COVER)}`,
        web.app.getProxiedImageUrl(PROVIDER_COVER)
    );
    check(
        'in a browser no image is fetched through blob transport',
        (await web.app.resolveImageUrl(tmdbReturned)) === tmdbReturned,
        await web.app.resolveImageUrl(tmdbReturned)
    );
}

async function scenarioHideOnError() {
    section('2. a failing image hides itself (no torn-image glyph)');
    const failing = `${PROVIDER}/poster_thumb/missing.jpg`;
    const good = `${PROVIDER}/poster_thumb/present.jpg`;
    const { sandbox, elements } = createAppSandbox({ imageFailSet: [failing] });
    const app = sandbox.__app;

    const img = makeImage('tested', new Set([failing]));

    // no src at all → hidden, never a torn icon
    app.setImageSource(img, '');
    check('an empty source hides the element immediately', img.style.visibility === 'hidden', img.style.visibility);

    // single failing source → hidden
    app.setImageSource(img, failing);
    check('a failing source is applied first', img.getAttribute('src') === failing, String(img.getAttribute('src')));
    await sleep(20);
    check('after the error the element is hidden', img.style.visibility === 'hidden', img.style.visibility);
    check('and the dead src is gone', !img.getAttribute('src'), String(img.getAttribute('src')));

    // failing source + fallback → fallback is used once, stays visible
    const img2 = makeImage('tested2', new Set([failing]));
    app.setImageSource(img2, failing, good);
    await sleep(20);
    check('a fallback URL replaces the failing source', img2.getAttribute('src') === good, String(img2.getAttribute('src')));
    check('…and the element stays visible', img2.style.visibility !== 'hidden', img2.style.visibility);

    // both fail → hidden (the card keeps its CSS gradient)
    const img3 = makeImage('tested3', new Set([failing, good]));
    app.setImageSource(img3, failing, good);
    await sleep(30);
    check('when the fallback fails too, the element hides', img3.style.visibility === 'hidden', img3.style.visibility);
}

async function scenarioPosterFallback() {
    section('3. a card keeps its catalogue poster when the upgrade cannot be shown');
    const catalogue = [
        { id: '111', title: 'Joker', year: '2019', type: 'movie', image: PROVIDER_POSTER }
    ];
    const state = { fetches: [], images: [] };

    function makeBrowser(mwriImage) {
        const sandbox = {
            console, JSON, Math, Date, Object, Array, String, Number, Boolean, Error,
            RegExp, Promise, Set, Map, URL, setTimeout, clearTimeout, setImmediate
        };
        sandbox.window = sandbox;
        sandbox.self = sandbox;
        sandbox.globalThis = sandbox;
        sandbox.location = { href: 'https://localhost/', protocol: 'https:', hostname: 'localhost' };
        sandbox.innerHeight = 900;
        if (mwriImage) sandbox.mwriImage = mwriImage;
        sandbox.sessionStorage = {
            _s: new Map(),
            getItem(k) { return this._s.has(String(k)) ? this._s.get(String(k)) : null; },
            setItem(k, v) { this._s.set(String(k), String(v)); },
            removeItem(k) { this._s.delete(String(k)); }
        };
        sandbox.addEventListener = () => {};
        sandbox.MutationObserver = function (cb) { state.mutations = cb; };
        sandbox.MutationObserver.prototype.observe = () => {};

        sandbox.Image = function FakeImage() { this.onload = null; this.onerror = null; };
        Object.defineProperty(sandbox.Image.prototype, 'src', {
            get() { return this._src; },
            set(value) {
                this._src = value;
                const self = this;
                setImmediate(() => {
                    // Everything this fake browser is asked to decode fails, which is
                    // what a 404/"fetch refused" upgrade looks like.
                    if (typeof self.onerror === 'function') self.onerror({ type: 'error' });
                });
            }
        });

        sandbox.fetch = (url, init = {}) => {
            state.fetches.push({ url: String(url), method: (init.method || 'GET').toUpperCase() });
            return Promise.resolve({
                ok: true,
                status: 200,
                json: async () => ({ 111: { poster: 'https://image.tmdb.org/t/p/w780/aa1.jpg' } })
            });
        };

        const document = {
            readyState: 'complete',
            body: makeElement('body'),
            documentElement: makeElement('html'),
            addEventListener() {},
            getElementById() { return null; },
            querySelectorAll(selector) { return selector === 'img' ? state.images : []; }
        };
        sandbox.document = document;

        vm.createContext(sandbox);
        vm.runInContext(POSTERS, sandbox, { filename: 'js/posters.js' });
        return sandbox;
    }

    // (a) native app whose image transport refuses the upgrade (fetch 403).
    state.images = [makeImage('card', new Set())];
    state.images[0].src = PROVIDER_POSTER;
    state.images[0].attributes.src = PROVIDER_POSTER;
    const nativeSandbox = makeBrowser({ isNative: true, load: () => Promise.resolve('') });
    nativeSandbox.app = {
        currentContentList: catalogue,
        selectedMovie: null,
        getProxiedImageUrl: (url) => url
    };
    state.mutations();
    await sleep(600);
    check(
        'the upgrade asks /api/posters once',
        state.fetches.filter((f) => f.method === 'POST').length === 1,
        JSON.stringify(state.fetches)
    );
    check(
        'the refused upgrade leaves the catalogue poster in place',
        state.images[0].getAttribute('src') === PROVIDER_POSTER,
        String(state.images[0].getAttribute('src'))
    );
    check(
        '…and nothing was swapped (no torn image either)',
        state.images[0].style.visibility !== 'hidden' || state.images[0].getAttribute('src') !== '',
        String(state.images[0].style.visibility)
    );

    // (b) browser path: the TMDB URL is decoded and fails → original poster returns.
    state.fetches = [];
    state.images = [makeImage('card2', new Set())];
    state.images[0].src = '/api/img?url=' + encodeURIComponent(PROVIDER_POSTER);
    state.images[0].attributes.src = state.images[0].src;
    const webSandbox = makeBrowser(null);
    webSandbox.app = {
        currentContentList: catalogue,
        selectedMovie: null,
        getProxiedImageUrl: (url) => (url.indexOf('image.tmdb.org') !== -1
            ? '/api/img?url=' + encodeURIComponent(url)
            : url)
    };
    state.mutations();
    await sleep(600);
    check(
        'a failed TMDB upgrade falls back to the catalogue poster',
        state.images[0].getAttribute('src') === '/api/img?url=' + encodeURIComponent(PROVIDER_POSTER),
        String(state.images[0].getAttribute('src'))
    );
}

/* ===========================================================================
 * Main
 * =========================================================================== */

async function main() {
    console.log('app image path harness — js/app.js, js/config.js, js/posters.js');
    await scenarioHero();
    await scenarioHideOnError();
    await scenarioPosterFallback();

    console.log(`\n${results.length - failures}/${results.length} checks passed`);
    if (failures > 0) {
        console.log(`${failures} check(s) FAILED`);
        process.exit(1);
    }
    console.log('all checks passed');
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
