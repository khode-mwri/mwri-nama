#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix â€” https://mwri.app

/**
 * Harness for js/posters.js (the raw-loaded catalogueâ†’TMDB poster upgrade).
 *
 * js/posters.js runs in a browser with no imports, so there is no module to
 * import here: this file builds the smallest fake DOM that the script actually
 * touches (window, document, sessionStorage, Image, MutationObserver, fetch),
 * loads the real file into a `vm` context and then drives it through the exact
 * scenarios that matter on the site:
 *
 *   1. a rendered grid of 6 cards â‡’ exactly ONE POST /api/posters with 6 ids
 *   2. the 4 answered cards swap to the TMDB URL, the 2 misses keep the
 *      catalogue thumbnail
 *   3. every answer lands in sessionStorage (`mw_poster_cache_v1`) and a second
 *      render costs zero requests
 *   4. never more than one batch in flight, even under repeated mutations
 *   5. the batch is capped at 30 ids
 *   6. images outside the viewport are skipped
 *   7. a blocked / missing endpoint never throws and never swaps anything
 *   8. window.MwriPosters.upgrade(ids) upgrades a known id and is callable
 *
 * Run:  node tools/test-posters-client.mjs
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { setTimeout as sleep } from 'node:timers/promises';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const SOURCE = path.join(repoRoot, 'js', 'posters.js');
const code = readFileSync(SOURCE, 'utf8');

/**
 * How long to let the script settle before asserting.
 *
 * js/posters.js debounces twice: 200 ms to collect a render/scroll (the
 * MutationObserver path) and another 200 ms for the batch before the request
 * goes out, so a rendered grid reaches the network ~400 ms later. 520 ms gives
 * that chain room plus the preload `onload` of the swapped images.
 */
const SETTLE = 520;

/* ===========================================================================
 * Assertion kit
 * =========================================================================== */

const results = [];
let failures = 0;

function check(name, condition, detail) {
    const ok = Boolean(condition);
    results.push({ name, ok, detail });
    if (ok) {
        console.log(`  âœ“ ${name}`);
    } else {
        failures += 1;
        console.log(`  âœ— ${name}${detail === undefined ? '' : ` â€” ${detail}`}`);
    }
}

function section(title) {
    console.log(`\n${title}`);
}

/* ===========================================================================
 * Fake browser
 * =========================================================================== */

const TMDB = 'https://image.tmdb.org/t/p/w780';
const BACKDROP = 'https://image.tmdb.org/t/p/w1280';
const CATALOGUE_HOST = 'server-hi-speed-iran.info';

const CATALOGUE = [
    { id: '111', title: 'The Shawshank Redemption', year: '1994', type: 'movie', image: `https://${CATALOGUE_HOST}/cache/poster_thumb/aa1.jpg` },
    { id: '222', title: 'Joker', year: '2019', type: 'movie', image: `https://${CATALOGUE_HOST}/cache/poster_thumb/bb2.jpg` },
    { id: '333', title: 'The Godfather Part II', year: '1974', type: 'movie', image: `https://${CATALOGUE_HOST}/cache/poster_thumb/cc3.jpg` },
    { id: '444', title: 'Breaking Bad', year: '2008', type: 'serie', image: `https://${CATALOGUE_HOST}/cache/poster_thumb/dd4.jpg` },
    { id: '555', title: 'Unfindable Thing', year: '2001', type: 'movie', image: `https://${CATALOGUE_HOST}/cache/poster_thumb/ee5.jpg` },
    { id: '666', title: 'Another Missing Title', year: '1999', type: 'movie', image: `https://${CATALOGUE_HOST}/cache/poster_thumb/ff6.jpg` }
];

/** Answer map the fake /api/posters returns (4 of 6, like the real endpoint). */
const ANSWERS = {
    111: { poster: `${TMDB}/aa1.jpg`, backdrop: `${BACKDROP}/aa1b.jpg` },
    222: { poster: `${TMDB}/bb2.jpg`, backdrop: `${BACKDROP}/bb2b.jpg` },
    333: { poster: `${TMDB}/cc3.jpg`, backdrop: `${BACKDROP}/cc3b.jpg` },
    444: { poster: `${TMDB}/dd4.jpg`, backdrop: `${BACKDROP}/dd4b.jpg` }
};

function proxy(url) {
    return '/api/img?url=' + encodeURIComponent(url);
}

function makeImg(item, options = {}) {
    const attrs = {};
    const img = {
        src: item ? proxy(item.image) : '',
        currentSrc: '',
        loading: '',
        onerror: null,
        width: 300,
        height: 450,
        getAttribute(name) {
            if (name === 'src') return img.src;
            return attrs[name] === undefined ? null : attrs[name];
        },
        setAttribute(name, value) {
            if (name === 'src') img.src = value;
            attrs[name] = value;
            if (name === 'data-item-id') attrs['data-item-id'] = String(value);
        },
        closest() {
            return null; // today's app.js renders no data-item-id on cards
        },
        getBoundingClientRect() {
            return options.rect || { top: 100, bottom: 550, width: 300, height: 450 };
        }
    };
    img.currentSrc = img.src;
    if (options.itemId) img.setAttribute('data-item-id', options.itemId);
    return img;
}

/**
 * A fresh sandbox with a fake browser. Returns handles the tests drive.
 */
function createBrowser(options = {}) {
    const storage = new Map();
    const state = {
        fetches: [],
        inFlight: 0,
        maxInFlight: 0,
        imageLoads: 0,
        imageFails: new Set(options.imageFails || []),
        respondWith: options.respondWith === undefined ? ANSWERS : options.respondWith,
        fetchShouldFail: Boolean(options.fetchShouldFail),
        fetchDelayMs: options.fetchDelayMs || 0,
        images: [],
        mutations: []
    };

    const sessionStorage = {
        getItem(key) {
            return storage.has(String(key)) ? storage.get(String(key)) : null;
        },
        setItem(key, value) {
            storage.set(String(key), String(value));
        },
        removeItem(key) {
            storage.delete(String(key));
        }
    };

    function FakeImage() {
        this.onload = null;
        this.onerror = null;
        this._src = '';
    }
    Object.defineProperty(FakeImage.prototype, 'src', {
        get() {
            return this._src;
        },
        set(value) {
            this._src = value;
            const self = this;
            setImmediate(() => {
                state.imageLoads += 1;
                if (state.imageFails.has(value)) {
                    if (typeof self.onerror === 'function') self.onerror({ type: 'error' });
                } else if (typeof self.onload === 'function') {
                    self.onload({ type: 'load' });
                }
            });
        }
    });

    function FakeMutationObserver(callback) {
        this.callback = callback;
        state.mutations.push(callback);
    }
    FakeMutationObserver.prototype.observe = function observe() {};
    FakeMutationObserver.prototype.disconnect = function disconnect() {};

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
        URL,
        setTimeout,
        clearTimeout,
        setImmediate
    };
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;

    sandbox.location = { href: 'https://mwri.app/', protocol: 'https:' };
    sandbox.innerHeight = 900;
    sandbox.sessionStorage = sessionStorage;
    sandbox.Image = FakeImage;
    sandbox.MutationObserver = FakeMutationObserver;
    sandbox.addEventListener = function addEventListener() {};
    sandbox.fetch = function fakeFetch(url, init = {}) {
        const record = {
            url: String(url),
            method: (init.method || 'GET').toUpperCase(),
            body: init.body ? String(init.body) : ''
        };
        state.fetches.push(record);
        state.inFlight += 1;
        state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
        return new Promise((resolve, reject) => {
            const finish = () => {
                state.inFlight -= 1;
                if (state.fetchShouldFail) {
                    reject(new TypeError('Failed to fetch'));
                    return;
                }
                resolve({
                    ok: true,
                    status: 200,
                    json: async () => state.respondWith
                });
            };
            if (state.fetchDelayMs > 0) setTimeout(finish, state.fetchDelayMs);
            else setImmediate(finish);
        });
    };

    const document = {
        readyState: 'complete',
        body: { nodeType: 1 },
        documentElement: { nodeType: 1 },
        addEventListener() {},
        getElementById(id) {
            return id === 'main-cards-grid' ? { nodeType: 1 } : null;
        },
        querySelectorAll(selector) {
            if (selector === 'img') return state.images;
            return [];
        }
    };
    sandbox.document = document;

    vm.createContext(sandbox);
    vm.runInContext(code, sandbox, { filename: 'js/posters.js' });

    return { sandbox, state, storage, document, makeImg };
}

/**
 * Render `items` as cards the way app.js does (grid.innerHTML='' + append), on an
 * already-created browser, and let the MutationObserver see the change.
 */
function renderCards(browser, items, options = {}) {
    browser.sandbox.app = {
        currentContentList: items,
        selectedMovie: null,
        getProxiedImageUrl: proxy
    };
    browser.state.images = items.map((item) =>
        browser.makeImg(item, { rect: options.rect ? options.rect(item) : undefined })
    );
    fireMutation(browser);
    return browser.state.images;
}

function fireMutation(browser) {
    for (const callback of browser.state.mutations) {
        try {
            callback();
        } catch (e) {
            throw new Error(`mutation callback threw: ${e && e.message}`);
        }
    }
}

function postedIds(browser) {
    const out = [];
    for (const record of browser.state.fetches) {
        if (record.method !== 'POST' || !record.body) continue;
        try {
            const payload = JSON.parse(record.body);
            for (const item of payload.items || []) out.push(String(item.id));
        } catch (e) {
            /* not our payload */
        }
    }
    return out;
}

/* ===========================================================================
 * Scenarios
 * =========================================================================== */

async function main() {
    /* --------------------------------------------------------------------- */
    section('1. a rendered grid triggers exactly one batched request');
    /* --------------------------------------------------------------------- */
    const browser = createBrowser();
    renderCards(browser, CATALOGUE);
    check('window.MwriPosters is exposed', Boolean(browser.sandbox.MwriPosters && typeof browser.sandbox.MwriPosters.upgrade === 'function'));
    await sleep(SETTLE); // > the 200 ms debounce

    check('exactly one request was made', browser.state.fetches.length === 1, `${browser.state.fetches.length} requests`);
    const only = browser.state.fetches[0] || { url: '', method: '' };
    check('the request is a POST to /api/posters', only.method === 'POST' && /\/api\/posters$/.test(only.url), `${only.method} ${only.url}`);
    check(
        'all 6 card ids are in the batch',
        postedIds(browser).sort().join(',') === '111,222,333,444,555,666',
        postedIds(browser).join(',')
    );
    check(
        'each item carries the metadata TMDB needs (title/year/type)',
        (function () {
            const payload = JSON.parse(only.body || '{}');
            const first = (payload.items || [])[0] || {};
            return Boolean(first.id && first.title && first.year && first.type);
        })(),
        only.body
    );

    /* --------------------------------------------------------------------- */
    section('2. the swap: TMDB URL for the 4 answered cards, thumbnail kept for the 2 misses');
    /* --------------------------------------------------------------------- */
    await sleep(60); // let the preload Image fire onload
    const cards = browser.state.images;
    const expectedSrc = proxy(`${TMDB}/aa1.jpg`);
    check('answered card points at the proxied TMDB poster', cards[0].getAttribute('src') === expectedSrc, cards[0].getAttribute('src'));
    check('answered card asks for lazy loading', cards[0].loading === 'lazy', cards[0].loading);
    check('all four answered cards were swapped', cards.slice(0, 4).every((img) => /image\.tmdb\.org/.test(decodeURIComponent(String(img.getAttribute('src'))))), cards.map((c) => c.getAttribute('src')).join(' | '));
    check(
        'the two unanswered cards keep their catalogue thumbnail',
        String(cards[4].getAttribute('src')).includes(encodeURIComponent(CATALOGUE_HOST)) &&
            String(cards[5].getAttribute('src')).includes(encodeURIComponent(CATALOGUE_HOST)),
        `${cards[4].getAttribute('src')} | ${cards[5].getAttribute('src')}`
    );
    check('the TMDB URL is routed through /api/img (TMDB is blocked in Iran)', String(cards[0].getAttribute('src')).startsWith('/api/img?url='));

    /* --------------------------------------------------------------------- */
    section('3. sessionStorage cache: 4 positives + 2 negatives, and a re-render costs nothing');
    /* --------------------------------------------------------------------- */
    const rawStore = browser.storage.get('mw_poster_cache_v1');
    check('answers were written to sessionStorage', Boolean(rawStore), 'no mw_poster_cache_v1 entry');
    let store = null;
    try {
        store = rawStore ? JSON.parse(rawStore) : null;
    } catch (e) {
        store = null;
    }
    check('the store is versioned', Boolean(store && store.v === 1), rawStore && rawStore.slice(0, 60));
    const items = (store && store.items) || {};
    check('4 posters cached', Object.keys(items).filter((id) => items[id].p).length === 4, JSON.stringify(Object.keys(items)));
    check('2 negative answers cached', Object.keys(items).filter((id) => !items[id].p).length === 2, JSON.stringify(Object.keys(items)));

    const before = browser.state.fetches.length;
    fireMutation(browser); // the grid re-renders: same cards, new <img> elements
    browser.state.images = renderCards(browser, CATALOGUE);
    fireMutation(browser);
    await sleep(SETTLE);
    check('a re-render served from sessionStorage makes no request', browser.state.fetches.length === before, `${browser.state.fetches.length - before} extra request(s)`);
    await sleep(60);
    check(
        're-rendered cards are upgraded instantly from the cache',
        String(browser.state.images[0].getAttribute('src')) === expectedSrc,
        browser.state.images[0].getAttribute('src')
    );

    /* --------------------------------------------------------------------- */
    section('4. one batch in flight at a time');
    /* --------------------------------------------------------------------- */
    {
        const slow = createBrowser({ fetchDelayMs: 120 });
        renderCards(slow, CATALOGUE);
        await sleep(SETTLE);
        fireMutation(slow);
        slow.state.images = renderCards(slow, CATALOGUE.slice(0, 3));
        fireMutation(slow);
        await sleep(SETTLE);
        fireMutation(slow);
        await sleep(SETTLE);
        check('never more than one batch in flight', slow.state.maxInFlight <= 1, `max ${slow.state.maxInFlight}`);
        check('the requests that were made are all POST batches', slow.state.fetches.every((r) => r.method === 'POST' && /\/api\/posters$/.test(r.url)), JSON.stringify(slow.state.fetches.map((r) => r.url)));
    }

    /* --------------------------------------------------------------------- */
    section('5. the batch is capped at 30 ids');
    /* --------------------------------------------------------------------- */
    {
        const big = createBrowser();
        const many = [];
        for (let i = 0; i < 90; i += 1) {
            many.push({
                id: String(7000 + i),
                title: `Title ${i}`,
                year: '2020',
                type: 'movie',
                image: `https://${CATALOGUE_HOST}/cache/poster_thumb/x${i}.jpg`
            });
        }
        renderCards(big, many);
        await sleep(SETTLE);
        const ids = postedIds(big);
        check('the first batch carries at most 30 ids', ids.length <= 30, `${ids.length} ids`);
        check('the first batch is not empty', ids.length > 0, `${ids.length} ids`);
        check('ids are unique inside a batch', new Set(ids).size === ids.length, `${ids.length} ids / ${new Set(ids).size} unique`);
    }

    /* --------------------------------------------------------------------- */
    section('6. off-screen cards are skipped (only near-viewport images are upgraded)');
    /* --------------------------------------------------------------------- */
    {
        const offscreen = createBrowser();
        renderCards(offscreen, CATALOGUE, {
            rect: (item) => (item.id === '111' ? { top: 100, bottom: 550, width: 300, height: 450 } : { top: 9000, bottom: 9450, width: 300, height: 450 })
        });
        await sleep(SETTLE);
        check(
            'only the near-viewport card is in the batch',
            postedIds(offscreen).join(',') === '111',
            postedIds(offscreen).join(',')
        );
    }

    /* --------------------------------------------------------------------- */
    section('7. a broken endpoint never throws and never swaps');
    /* --------------------------------------------------------------------- */
    {
        const broken = createBrowser({ fetchShouldFail: true });
        const images = renderCards(broken, CATALOGUE);
        const original = images.map((img) => img.getAttribute('src'));
        let thrown = null;
        process.once('unhandledRejection', (error) => {
            thrown = error;
        });
        await sleep(SETTLE);
        fireMutation(broken);
        await sleep(SETTLE);
        check('no unhandled rejection escaped js/posters.js', thrown === null, thrown && String(thrown));
        check(
            'all catalogue thumbnails are untouched',
            images.every((img, index) => img.getAttribute('src') === original[index]),
            images.map((img) => img.getAttribute('src')).join(' | ')
        );
        const backoff = broken.sandbox.MwriPosters._state.backoffUntil;
        check('a failed batch arms the backoff instead of retry-looping', backoff > Date.now(), `backoffUntil=${backoff}`);
    }

    /* --------------------------------------------------------------------- */
    section('8. window.MwriPosters.upgrade(ids) for the player / details page');
    /* --------------------------------------------------------------------- */
    {
        const detail = createBrowser();
        renderCards(detail, CATALOGUE);
        await sleep(SETTLE);
        const before = detail.state.fetches.length;
        let returned = null;
        try {
            returned = detail.sandbox.MwriPosters.upgrade(['111']);
        } catch (e) {
            returned = `threw: ${e && e.message}`;
        }
        check('upgrade() is callable and reports success', returned !== false && returned !== null && String(returned).indexOf('threw') === -1, String(returned));
        await sleep(SETTLE);
        check('upgrade() of an already-cached id makes no request', detail.state.fetches.length === before, `${detail.state.fetches.length - before} request(s)`);

        const fresh = createBrowser();
        renderCards(fresh, CATALOGUE.slice(0, 1));
        const freshBefore = fresh.state.fetches.length;
        // The details page knows the item metadata, so it passes it along.
        fresh.sandbox.MwriPosters.upgrade([{ id: '999', title: 'Some Movie', year: '2010', type: 'movie' }]);
        await sleep(SETTLE);
        check('upgrade({id,title,year,type}) enqueues a batch', fresh.state.fetches.length - freshBefore === 1, `${fresh.state.fetches.length - freshBefore} request(s)`);
        check('the enqueued id is the requested one', postedIds(fresh).indexOf('999') !== -1, postedIds(fresh).join(','));
        check('upgrade([]) returns false rather than throwing', fresh.sandbox.MwriPosters.upgrade([]) === false);
    }

    /* --------------------------------------------------------------------- */
    const failed = results.filter((row) => !row.ok);
    console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
    if (failed.length) {
        console.error('\nFAILED:');
        for (const row of failed) console.error(`  âœ— ${row.name}${row.detail === undefined ? '' : ` â€” ${row.detail}`}`);
        process.exitCode = 1;
        return;
    }
    console.log('âœ“ js/posters.js OK');
}

main().catch((error) => {
    console.error('\nharness crashed:', error && error.stack ? error.stack : error);
    process.exitCode = 1;
});
