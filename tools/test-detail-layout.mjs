#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * Harness for the movie-detail layout defects the owner screenshotted on the
 * Android build (1084x2412 captures of «شوالیه تاریکی»):
 *
 *   1. a full-width red «▶ پخش تریلر» bar sitting on top of the
 *      «عناوین پیشنهادی و مشابه» heading — the poster CTA had no containing
 *      block, so it anchored to `.movie-page-content` (the whole page);
 *   2. a long empty black band under that bar (leftover tail padding plus a
 *      reserved height that no longer held content);
 *   3. the similar-titles heading clipped at the red accent bar on RTL narrow
 *      screens (a flex child that could not shrink, plus absolute leftover);
 *   4. the native «⬇ دانلودها» pill floating over the content because the page
 *      tail reserved nothing for the fixed bottom chrome.
 *
 * js/app.js runs in a browser with no imports, so there is no module to import:
 * this file builds the smallest fake DOM the detail render actually touches and
 * loads the real file into a `vm` context. The assertions then drive the real
 * `CinemaApp` methods (`mountDetailTrailerButton`, `openMovieDetails`,
 * `loadRelatedMovies`) and read the real `style.css` / `index.html`, so a
 * regression in any of them fails here instead of on the owner's phone.
 *
 * Run:  node tools/test-detail-layout.mjs
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

const APP_FILE = path.join(repoRoot, 'js', 'app.js');
const CSS_FILE = path.join(repoRoot, 'style.css');
const HTML_FILE = path.join(repoRoot, 'index.html');

const appSource = readFileSync(APP_FILE, 'utf8');
const cssSource = readFileSync(CSS_FILE, 'utf8');
const htmlSource = readFileSync(HTML_FILE, 'utf8');

/* ===========================================================================
 * Assertion kit
 * =========================================================================== */

const results = [];
let failures = 0;

function check(name, condition, detail) {
    const ok = Boolean(condition);
    results.push({ name, ok, detail });
    if (ok) {
        console.log(`  ✓ ${name}`);
    } else {
        failures += 1;
        console.log(`  ✗ ${name}${detail === undefined ? '' : ` — ${detail}`}`);
    }
}

function section(title) {
    console.log(`\n${title}`);
}

/* ===========================================================================
 * style.css queries
 *
 * The sheets here are hand-written CSS (no nesting, no @layer), so a "selector
 * then a declaration block" regex is enough: collect every declaration block
 * whose selector list contains the exact selector, in source order. The last
 * value of a property is what the cascade ends up with for equal specificity.
 * =========================================================================== */

const cssNoComments = cssSource.replace(/\/\*[\s\S]*?\*\//g, '');

function cssBlocks(selector) {
    const wanted = selector.trim();
    const blocks = [];
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let match;
    while ((match = re.exec(cssNoComments)) !== null) {
        const selectors = match[1].split(',').map((s) => s.trim());
        if (!selectors.includes(wanted)) continue;
        const decls = {};
        for (const part of match[2].split(';')) {
            const idx = part.indexOf(':');
            if (idx < 0) continue;
            const prop = part.slice(0, idx).trim().toLowerCase();
            const value = part.slice(idx + 1).trim();
            if (prop) decls[prop] = value;
        }
        blocks.push(decls);
    }
    return blocks;
}

/** All values the cascade can see for `prop` on `selector`, in source order. */
function cssValues(selector, prop) {
    const key = prop.toLowerCase();
    return cssBlocks(selector)
        .filter((decls) => Object.prototype.hasOwnProperty.call(decls, key))
        .map((decls) => decls[key]);
}

/** Effective (last) value, or '' when the selector never sets the property. */
function cssValue(selector, prop) {
    const values = cssValues(selector, prop);
    return values.length ? values[values.length - 1] : '';
}

/** True when every block for `selector` that sets `prop` uses `expected`. */
function cssEveryValueIs(selector, prop, test) {
    const values = cssValues(selector, prop);
    return values.length > 0 && values.every((value) => test(value));
}

/* ===========================================================================
 * Fake DOM
 *
 * Only what the detail render touches: a node tree, class list, dataset, inline
 * style, a tiny CSS-selector matcher (`tag`, `#id`, `.class`, compounds) and
 * innerHTML as an opaque string (nothing in this path re-queries parsed HTML).
 * =========================================================================== */

function matchesSimple(el, selector) {
    if (!el || el.nodeType !== 1) return false;
    if (selector === '*') return true;
    const parsed = selector.match(/^([a-zA-Z][a-zA-Z0-9-]*)?((?:[.#][A-Za-z0-9_-]+)*)$/);
    if (!parsed) return false;
    if (parsed[1] && el.tagName !== parsed[1].toUpperCase()) return false;
    const tokens = (parsed[2] || '').match(/[.#][A-Za-z0-9_-]+/g) || [];
    for (const token of tokens) {
        if (token[0] === '#') {
            if (el.id !== token.slice(1)) return false;
        } else if (!el._classes.has(token.slice(1))) {
            return false;
        }
    }
    return true;
}

function matches(el, selector) {
    return String(selector)
        .split(',')
        .some((part) => matchesSimple(el, part.trim()));
}

class FakeElement {
    constructor(tag) {
        this.nodeType = 1;
        this.tagName = String(tag || 'div').toUpperCase();
        this.childNodes = [];
        this.parentNode = null;
        this.id = '';
        this.textContent = '';
        this.title = '';
        this.type = '';
        this.src = '';
        this.href = '';
        this.style = {};
        this.dataset = {};
        this.onerror = null;
        this._attributes = {};
        this._listeners = {};
        this._innerHTML = '';
        this._classes = new Set();
        const classes = this._classes;
        this.classList = {
            add: (...names) => names.filter(Boolean).forEach((name) => classes.add(name)),
            remove: (...names) => names.filter(Boolean).forEach((name) => classes.delete(name)),
            contains: (name) => classes.has(name),
            toggle: (name, force) => {
                const next = force === undefined ? !classes.has(name) : Boolean(force);
                if (next) classes.add(name);
                else classes.delete(name);
                return next;
            }
        };
    }

    get children() {
        return this.childNodes;
    }

    get className() {
        return [...this._classes].join(' ');
    }

    set className(value) {
        this._classes = new Set(String(value || '').split(/\s+/).filter(Boolean));
        const classes = this._classes;
        this.classList = {
            add: (...names) => names.filter(Boolean).forEach((name) => classes.add(name)),
            remove: (...names) => names.filter(Boolean).forEach((name) => classes.delete(name)),
            contains: (name) => classes.has(name),
            toggle: (name, force) => {
                const next = force === undefined ? !classes.has(name) : Boolean(force);
                if (next) classes.add(name);
                else classes.delete(name);
                return next;
            }
        };
    }

    get innerHTML() {
        return this._innerHTML;
    }

    set innerHTML(value) {
        for (const child of this.childNodes) child.parentNode = null;
        this.childNodes = [];
        this._innerHTML = String(value === undefined || value === null ? '' : value);
    }

    appendChild(child) {
        if (!child) return child;
        if (child.parentNode) child.parentNode.removeChildNode(child);
        child.parentNode = this;
        this.childNodes.push(child);
        return child;
    }

    append(...nodes) {
        nodes.forEach((node) => this.appendChild(node));
    }

    insertBefore(child, reference) {
        if (!reference) return this.appendChild(child);
        if (child.parentNode) child.parentNode.removeChildNode(child);
        const index = this.childNodes.indexOf(reference);
        child.parentNode = this;
        this.childNodes.splice(index < 0 ? this.childNodes.length : index, 0, child);
        return child;
    }

    removeChildNode(child) {
        const index = this.childNodes.indexOf(child);
        if (index >= 0) this.childNodes.splice(index, 1);
        child.parentNode = null;
        return child;
    }

    removeChild(child) {
        return this.removeChildNode(child);
    }

    remove() {
        if (this.parentNode) this.parentNode.removeChildNode(this);
    }

    replaceWith(node) {
        const parent = this.parentNode;
        if (!parent) return;
        parent.insertBefore(node, this);
        parent.removeChildNode(this);
    }

    contains(node) {
        let cursor = node;
        while (cursor) {
            if (cursor === this) return true;
            cursor = cursor.parentNode;
        }
        return false;
    }

    closest(selector) {
        let cursor = this;
        while (cursor) {
            if (matches(cursor, selector)) return cursor;
            cursor = cursor.parentNode;
        }
        return null;
    }

    querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
    }

    querySelectorAll(selector) {
        const out = [];
        const walk = (node) => {
            for (const child of node.childNodes) {
                if (matches(child, selector)) out.push(child);
                walk(child);
            }
        };
        walk(this);
        return out;
    }

    getAttribute(name) {
        if (name === 'id') return this.id || null;
        if (name === 'class') return this.className || null;
        const key = String(name);
        return Object.prototype.hasOwnProperty.call(this._attributes, key) ? this._attributes[key] : null;
    }

    setAttribute(name, value) {
        const key = String(name);
        this._attributes[key] = String(value);
        if (key === 'id') this.id = String(value);
        if (key === 'class') this.className = String(value);
        if (key.startsWith('data-')) {
            const camel = key.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
            this.dataset[camel] = String(value);
        }
    }

    removeAttribute(name) {
        const key = String(name);
        delete this._attributes[key];
        if (key === 'id') this.id = '';
    }

    addEventListener(type, handler) {
        const key = String(type);
        (this._listeners[key] = this._listeners[key] || []).push(handler);
    }

    removeEventListener(type, handler) {
        const list = this._listeners[String(type)] || [];
        const index = list.indexOf(handler);
        if (index >= 0) list.splice(index, 1);
    }

    /** Fire a synthetic event (used to prove the CTA wiring still works). */
    dispatch(type, event = {}) {
        const list = (this._listeners[String(type)] || []).slice();
        for (const handler of list) {
            handler({ target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...event });
        }
        return list.length;
    }

    click() {
        return this.dispatch('click');
    }

    focus() {}
    blur() {}

    getBoundingClientRect() {
        return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
    }

    scrollTo() {}
    scrollBy() {}
}

function createBrowser(options = {}) {
    const documentElement = new FakeElement('html');
    const body = new FakeElement('body');
    const detailView = new FakeElement('section');
    documentElement.appendChild(body);

    const findById = (root, id) => {
        let found = null;
        const walk = (node) => {
            if (found) return;
            for (const child of node.childNodes) {
                if (found) return;
                if (child.id === id) {
                    found = child;
                    return;
                }
                walk(child);
            }
        };
        walk(root);
        return found;
    };

    const document = {
        readyState: 'complete',
        title: '',
        documentElement,
        body,
        addEventListener() {},
        removeEventListener() {},
        createElement(tag) {
            return new FakeElement(tag);
        },
        createTextNode(text) {
            return { nodeType: 3, textContent: String(text), parentNode: null };
        },
        getElementById(id) {
            return findById(documentElement, String(id));
        },
        querySelector(selector) {
            return documentElement.querySelector(selector);
        },
        querySelectorAll(selector) {
            return documentElement.querySelectorAll(selector);
        }
    };

    const state = {
        trailerOpens: [],
        relatedItems: options.relatedItems === undefined ? [] : options.relatedItems,
        relatedRejects: Boolean(options.relatedRejects),
        relatedCalls: 0
    };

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
        TypeError,
        RegExp,
        Promise,
        Set,
        Map,
        URL,
        parseInt,
        parseFloat,
        isNaN,
        encodeURIComponent,
        decodeURIComponent,
        setTimeout,
        clearTimeout,
        setImmediate,
        requestAnimationFrame: (fn) => {
            fn(0);
            return 1;
        },
        cancelAnimationFrame() {},
        document
    };

    sandbox.window = sandbox;
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.location = {
        href: 'http://localhost/?m=444&title=The%20Dark%20Knight&type=movie',
        search: '?m=444&title=The%20Dark%20Knight&type=movie',
        pathname: '/',
        protocol: 'http:',
        origin: 'http://localhost'
    };
    sandbox.scrollY = 0;
    sandbox.pageYOffset = 0;
    sandbox.innerHeight = 900;
    sandbox.innerWidth = 412;
    sandbox.addEventListener = function addEventListener() {};
    sandbox.removeEventListener = function removeEventListener() {};
    sandbox.scrollTo = function scrollTo() {};
    sandbox.history = {
        pushState() {},
        replaceState() {},
        state: null
    };
    sandbox.navigator = { clipboard: { writeText: () => Promise.resolve() }, userAgent: 'harness' };
    sandbox.localStorage = {
        getItem: () => null,
        setItem() {},
        removeItem() {}
    };
    sandbox.sessionStorage = {
        getItem: () => null,
        setItem() {},
        removeItem() {}
    };
    sandbox.matchMedia = () => ({
        matches: false,
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {}
    });

    sandbox.authManager = {
        isLoggedIn: () => true,
        isInList: () => false,
        currentUser: { email: 'owner@mwri.app' },
        toggleList: () => Promise.resolve({ added: true }),
        getUserList: () => []
    };

    sandbox.commentsManager = {
        init() {},
        loadMovieComments() {}
    };

    sandbox.trailerManager = {
        init() {},
        open(movie) {
            state.trailerOpens.push(movie && movie.id);
            return Promise.resolve();
        },
        close() {}
    };

    sandbox.cinemaApi = {
        search: async () => [],
        getLatestMovies: async () => [],
        getLatestSeries: async () => [],
        getAllGenres: async () => [],
        getSerieSeasons: async () => [],
        getExtraSources: async () => ({ dubbed: [], subbed: [], original: [], seasons: [] }),
        getTmdbBackdrop: async () => null,
        getByGenre: async () => {
            state.relatedCalls += 1;
            if (state.relatedRejects) throw new Error('upstream down');
            return state.relatedItems;
        }
    };

    vm.createContext(sandbox);
    // The class is declared at the top level of the script; expose it for the tests.
    vm.runInContext(`${appSource}\n;globalThis.__CinemaApp = CinemaApp;`, sandbox, {
        filename: 'js/app.js'
    });

    return { sandbox, document, documentElement, body, detailView, state, findById };
}

/**
 * Build the detail page the way index.html renders it (same ids, same nesting)
 * and attach it to the fake document.
 */
function buildDetailDom(browser) {
    const { document, body, findById } = browser;

    const make = (tag, attrs = {}) => {
        const el = document.createElement(tag);
        if (attrs.id) el.id = attrs.id;
        if (attrs.class) el.className = attrs.class;
        if (attrs.text) el.textContent = attrs.text;
        if (attrs.attrs) {
            for (const [key, value] of Object.entries(attrs.attrs)) el.setAttribute(key, value);
        }
        return el;
    };

    const browsing = make('div', { id: 'main-browsing-area' });
    const userLists = make('section', { id: 'user-lists-view' });
    const detail = make('section', { id: 'movie-details-view', class: 'movie-page-section' });

    const topNav = make('div', { class: 'movie-page-top-nav' });
    topNav.appendChild(make('div', { id: 'movie-nav-title', class: 'movie-page-nav-title' }));

    const hero = make('div', { id: 'modal-hero-bg', class: 'movie-page-hero' });
    const content = make('div', { class: 'movie-page-content' });

    const infoRow = make('div', { class: 'movie-page-info-row' });
    const posterBox = make('div', { class: 'movie-page-poster-box' });
    posterBox.appendChild(make('img', { id: 'modal-poster-img' }));
    posterBox.appendChild(make('button', {
        id: 'poster-play-trailer-btn',
        class: 'poster-play-trailer-btn',
        attrs: { title: 'پخش آنلاین تریلر رسمی' }
    }));

    const infoText = make('div', { class: 'movie-page-info-text' });
    infoText.appendChild(make('h1', { id: 'modal-title', class: 'movie-page-title' }));
    const tags = make('div', { class: 'modal-tags' });
    tags.appendChild(make('span', { id: 'modal-imdb' }));
    tags.appendChild(make('span', { id: 'modal-year' }));
    tags.appendChild(make('span', { id: 'modal-duration' }));
    tags.appendChild(make('span', { id: 'modal-type-label' }));
    infoText.appendChild(tags);

    const actions = make('div', { class: 'modal-actions' });
    actions.appendChild(make('button', { id: 'modal-trailer-btn', class: 'btn-primary' }));
    ['fav', 'watched', 'later'].forEach((suffix) => {
        actions.appendChild(make('button', { id: `btn-${suffix}`, class: 'list-toggle-btn' }));
    });
    infoText.appendChild(actions);

    infoRow.appendChild(posterBox);
    infoRow.appendChild(infoText);

    const synopsis = make('div', { class: 'movie-page-synopsis-box' });
    synopsis.appendChild(make('div', { id: 'modal-description', class: 'movie-description-text' }));

    const downloads = make('div', { class: 'download-section' });
    downloads.appendChild(make('div', { id: 'modal-sources-container', class: 'sources-list' }));

    const comments = make('div', { id: 'movie-comments-section', class: 'movie-comments-section' });

    const related = make('div', { id: 'movie-related-section', class: 'movie-related-section' });
    related.appendChild(make('h2', { class: 'movie-section-title', text: 'عناوین پیشنهادی و مشابه' }));
    const wrapper = make('div', { class: 'media-row-slider-wrapper' });
    const scroller = make('div', { id: 'movie-related-scroller', class: 'media-row-scroller' });
    wrapper.appendChild(scroller);
    related.appendChild(wrapper);

    content.appendChild(infoRow);
    content.appendChild(synopsis);
    content.appendChild(downloads);
    content.appendChild(comments);
    content.appendChild(related);

    detail.appendChild(topNav);
    detail.appendChild(hero);
    detail.appendChild(content);

    body.appendChild(browsing);
    body.appendChild(userLists);
    body.appendChild(detail);

    return {
        browsing,
        detail,
        content,
        posterBox,
        infoRow,
        actions,
        related,
        scroller,
        findById
    };
}

const MOVIE = {
    id: '444',
    title: 'The Dark Knight',
    year: '2008',
    imdb: '9.0',
    type: 'movie',
    image: 'https://cdn.example/poster.jpg',
    cover: 'https://cdn.example/cover.jpg',
    genres: [{ id: 2, title: 'اکشن' }],
    description: 'نام پارسی فیلم: شوالیه تاریکی\nژانر: اکشن\nخلاصه داستان: بتمن با جوکر روبرو می‌شود.',
    sources: []
};

const RELATED = [
    { id: '501', title: 'Related Action One', year: '2007', imdb: '7.9', type: 'movie', image: 'https://cdn.example/1.jpg' },
    { id: '502', title: 'Related Action Two', year: '2006', imdb: '7.4', type: 'movie', image: 'https://cdn.example/2.jpg' }
];

/** Let queued microtasks/macrotasks settle (openMovieDetails does not await the row). */
async function flush(times = 3) {
    for (let i = 0; i < times; i++) {
        await new Promise((resolve) => setImmediate(resolve));
    }
}

/* ===========================================================================
 * Tests
 * =========================================================================== */

async function main() {
    console.log('MwriFlix detail-page layout harness');
    console.log(`  ${APP_FILE}`);
    console.log(`  ${CSS_FILE}`);

    /* ---------------------------------------------------------------- 1 ---- */
    section('1. The trailer CTA never leaves the film\'s own block');

    {
        const browser = createBrowser();
        const dom = buildDetailDom(browser);
        const app = new browser.sandbox.__CinemaApp();

        const mounted = app.mountDetailTrailerButton();
        check('the poster CTA still exists after the mount', Boolean(mounted) && mounted.id === 'poster-play-trailer-btn');
        check(
            'it is a child of the poster box (the film\'s own block)',
            Boolean(mounted) && mounted.parentNode === dom.posterBox,
            mounted ? `parent=${mounted.parentNode && mounted.parentNode.className}` : 'no button'
        );
        check(
            'exactly one CTA exists in the details view',
            dom.detail.querySelectorAll('.poster-play-trailer-btn').length === 1,
            `${dom.detail.querySelectorAll('.poster-play-trailer-btn').length} copy/copies`
        );
        check(
            'the similar-titles row holds no trailer CTA',
            dom.related.querySelectorAll('.poster-play-trailer-btn').length === 0 &&
                dom.related.querySelectorAll('.btn-primary').length === 0
        );
        check(
            'nothing anchors a CTA straight to .movie-page-content',
            dom.content.childNodes.every((node) => !matches(node, '.poster-play-trailer-btn'))
        );

        // The exact failure the owner saw: a stray CTA that had escaped the poster
        // block (as the pre-fix markup did, because the poster box was unpositioned).
        const stray = browser.document.createElement('button');
        stray.id = 'stray-trailer';
        stray.className = 'poster-play-trailer-btn';
        dom.related.insertBefore(stray, dom.related.childNodes[0]);
        app.mountDetailTrailerButton();
        check(
            'a CTA that escaped into the related row is removed',
            dom.related.querySelectorAll('.poster-play-trailer-btn').length === 0
        );
        check(
            'still exactly one CTA, in the poster box',
            dom.detail.querySelectorAll('.poster-play-trailer-btn').length === 1 &&
                dom.posterBox.querySelectorAll('.poster-play-trailer-btn').length === 1
        );

        // Wiring: the click must open the trailer for the selected movie, once.
        app.selectedMovie = MOVIE;
        const clicks = mounted.click();
        check(
            'the CTA is wired to the trailer manager exactly once',
            browser.state.trailerOpens.length === 1 && browser.state.trailerOpens[0] === MOVIE.id,
            `${clicks} listener(s), opens=${JSON.stringify(browser.state.trailerOpens)}`
        );
        app.mountDetailTrailerButton();
        mounted.click();
        check(
            're-mounting does not double-bind the click',
            browser.state.trailerOpens.length === 2,
            `opens=${JSON.stringify(browser.state.trailerOpens)}`
        );
    }

    /* ---------------------------------------------------------------- 2 ---- */
    section('2. Similar-titles row reserves no space before it has cards');

    {
        const browser = createBrowser({ relatedItems: [] });
        const dom = buildDetailDom(browser);
        const app = new browser.sandbox.__CinemaApp();
        dom.related.style.display = 'block';
        await app.loadRelatedMovies(MOVIE);
        check(
            'an empty result hides the whole row (no title-only band)',
            dom.related.style.display === 'none',
            `display=${dom.related.style.display}`
        );
        check('the scroller keeps no placeholder text', dom.scroller.innerHTML === '');
    }

    {
        const browser = createBrowser({ relatedRejects: true });
        const dom = buildDetailDom(browser);
        const app = new browser.sandbox.__CinemaApp();
        dom.related.style.display = 'block';
        await app.loadRelatedMovies(MOVIE);
        check(
            'a failed request hides the row instead of leaving an empty box',
            dom.related.style.display === 'none' && dom.scroller.childNodes.length === 0
        );
    }

    {
        const browser = createBrowser({ relatedItems: RELATED });
        const dom = buildDetailDom(browser);
        const app = new browser.sandbox.__CinemaApp();
        dom.related.style.display = 'none';
        await app.loadRelatedMovies(MOVIE);
        check(
            'a real result reveals the row only after the cards are in the DOM',
            dom.related.style.display === 'block' && dom.scroller.childNodes.length === RELATED.length,
            `display=${dom.related.style.display}, cards=${dom.scroller.childNodes.length}`
        );
    }

    /* ---------------------------------------------------------------- 3 ---- */
    section('3. The details container keeps no leftover height');

    {
        const browser = createBrowser({ relatedItems: RELATED });
        const dom = buildDetailDom(browser);
        const app = new browser.sandbox.__CinemaApp();

        // A stale reserve — what an interrupted progressive render leaves behind.
        dom.detail.style.minHeight = '850px';
        dom.detail.style.height = '850px';
        dom.content.style.minHeight = '840px';

        let renderError = null;
        try {
            await app.openMovieDetails(MOVIE, false);
        } catch (error) {
            renderError = error;
        }
        // openMovieDetails() fires the related row without awaiting it.
        await flush();
        check(
            'openMovieDetails() completes without throwing',
            !renderError,
            renderError && renderError.stack ? renderError.stack.split('\n').slice(0, 3).join(' | ') : ''
        );

        check(
            'openMovieDetails() releases the view\'s inline min-height',
            dom.detail.style.minHeight === '',
            `min-height=${JSON.stringify(dom.detail.style.minHeight)}`
        );
        check(
            'openMovieDetails() releases the view\'s inline height',
            dom.detail.style.height === '',
            `height=${JSON.stringify(dom.detail.style.height)}`
        );
        check(
            'openMovieDetails() releases the content wrapper\'s inline min-height',
            dom.content.style.minHeight === '',
            `min-height=${JSON.stringify(dom.content.style.minHeight)}`
        );
        check(
            'the rendered CTA is mounted by openMovieDetails() as well',
            dom.posterBox.querySelectorAll('.poster-play-trailer-btn').length === 1 &&
                dom.related.querySelectorAll('.poster-play-trailer-btn').length === 0
        );
        check(
            'the row ends up visible with cards after a full render',
            dom.related.style.display === 'block' && dom.scroller.childNodes.length === RELATED.length
        );
    }

    /* ---------------------------------------------------------------- 4 ---- */
    section('4. style.css keeps the CTA contained');

    check(
        '`.movie-page-poster-box` establishes the containing block',
        cssValue('.movie-page-poster-box', 'position') === 'relative',
        `position=${JSON.stringify(cssValue('.movie-page-poster-box', 'position'))}`
    );
    check(
        '`.poster-play-trailer-btn` is still absolutely positioned',
        cssValue('.poster-play-trailer-btn', 'position') === 'absolute'
    );
    check(
        'a stray CTA under `.movie-page-content` is hidden, not floated',
        cssBlocks('.movie-page-content > .poster-play-trailer-btn').some((decls) => decls.display === 'none !important'),
        JSON.stringify(cssBlocks('.movie-page-content > .poster-play-trailer-btn'))
    );
    check(
        'a stray CTA inside the related row is hidden too',
        cssBlocks('.movie-related-section .poster-play-trailer-btn').some((decls) => decls.display === 'none !important')
    );

    /* ---------------------------------------------------------------- 5 ---- */
    section('5. No dead band at the page tail; fixed chrome is reserved');

    const sectionPadding = cssValues('.movie-page-section', 'padding-bottom');
    const effectiveSectionPadding = sectionPadding.length ? sectionPadding[sectionPadding.length - 1] : '';
    check(
        '`.movie-page-section` dropped the 5rem tail padding',
        effectiveSectionPadding !== '' && !/\b5rem\b/.test(effectiveSectionPadding),
        `effective padding-bottom=${JSON.stringify(effectiveSectionPadding)} (all: ${JSON.stringify(sectionPadding)})`
    );
    check(
        'the page tail sizes itself from `--mwri-bottom-chrome`',
        (cssValue('.site-footer', 'padding-bottom') || '').includes('--mwri-bottom-chrome'),
        `padding-bottom=${JSON.stringify(cssValue('.site-footer', 'padding-bottom'))}`
    );
    check(
        'the native downloads pill is reserved (112px = 76px offset + 36px pill)',
        /--mwri-fab-offset:\s*112px/.test(cssNoComments) &&
            /html\.is-native[\s\S]{0,120}--mwri-fab-offset/.test(cssNoComments),
        'no html.is-native rule sets --mwri-fab-offset: 112px'
    );
    check(
        'the mobile bottom nav is reserved with the safe-area inset',
        /--mwri-nav-height:\s*64px/.test(cssNoComments) &&
            /--mwri-safe-bottom:\s*env\(safe-area-inset-bottom/.test(cssNoComments)
    );
    check(
        'the nav and the pill are combined with max(), never added twice',
        /--mwri-bottom-chrome:[\s\S]{0,200}?max\(/.test(cssNoComments),
        'the pill offset already clears the nav; adding both would reserve 64px twice'
    );

    /* ---------------------------------------------------------------- 6 ---- */
    section('6. Long Persian titles wrap instead of running off-screen');

    check(
        '`.movie-page-info-text` can shrink below its content (min-width: 0)',
        cssValue('.movie-page-info-text', 'min-width') === '0'
    );
    check(
        '`.movie-page-title` breaks long words',
        /anywhere|break-word|break-all/.test(cssValue('.movie-page-title', 'overflow-wrap') + ' ' + cssValue('.movie-page-title', 'word-break'))
    );
    check(
        '`.movie-section-title` breaks long words',
        /anywhere|break-word|break-all/.test(
            cssValue('.movie-section-title', 'overflow-wrap') + ' ' + cssValue('.movie-section-title', 'word-break')
        )
    );
    check(
        '`.movie-section-title` is allowed to wrap',
        cssValue('.movie-section-title', 'flex-wrap') === 'wrap' && cssValue('.movie-section-title', 'min-width') === '0'
    );
    check(
        '`.movie-section-title` never forces nowrap',
        cssValues('.movie-section-title', 'white-space').every((value) => !/nowrap/.test(value)),
        JSON.stringify(cssValues('.movie-section-title', 'white-space'))
    );
    const accentBar = cssBlocks('.movie-section-title::before');
    check(
        'the red accent bar cannot be squeezed by the title',
        accentBar.some((decls) => /0\s+0\s+auto|none/.test(decls.flex || '')),
        JSON.stringify(accentBar)
    );
    check(
        'the phone layout keeps the title centred between the poster and the chips',
        cssBlocks('.movie-page-info-row').some((decls) => decls['flex-direction'] === 'column') &&
            cssBlocks('.movie-page-info-row').some((decls) => decls['align-items'] === 'center')
    );

    /* ---------------------------------------------------------------- 7 ---- */
    section('7. index.html markup (read-only here) matches the fix');

    check(
        'the CTA is declared inside `.movie-page-poster-box`',
        /<div class="movie-page-poster-box">[\s\S]{0,600}?id="poster-play-trailer-btn"/.test(htmlSource),
        'poster box does not contain the CTA'
    );
    const relatedMarkupAt = htmlSource.indexOf('<div class="movie-related-section"');
    const ctaMarkupAt = htmlSource.indexOf('id="poster-play-trailer-btn"');
    check(
        'the related row holds no trailer button in the markup',
        relatedMarkupAt > -1 && ctaMarkupAt > -1 && ctaMarkupAt < relatedMarkupAt,
        `related-section@${relatedMarkupAt}, cta@${ctaMarkupAt}`
    );

    /* ---------------------------------------------------------------- end -- */
    const failed = results.filter((row) => !row.ok);
    console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
    if (failed.length) {
        console.error('\nFAILED:');
        for (const row of failed) console.error(`  ✗ ${row.name}${row.detail === undefined ? '' : ` — ${row.detail}`}`);
        process.exitCode = 1;
        return;
    }
    console.log('✓ detail-page layout OK');
}

main().catch((error) => {
    console.error('\nharness crashed:', error && error.stack ? error.stack : error);
    process.exitCode = 1;
});
