/**
 * MwriFlix - Modular Cloudflare Worker
 * Modern, Secure Streaming Platform Backend
 */

import { ensureD1 } from './src/db/index.js';
import { handleCorsPreflight, applySecurityHeaders, jsonResponse, UTF8_CONTENT_TYPES } from './src/utils/cors.js';
import { escapeHtml } from './src/utils/security.js';
import { 
    handleSendOtp, 
    handleVerifyOtp, 
    handleRegister, 
    handleLogin, 
    handleResetPasswordSendCode, 
    handleResetPasswordConfirm, 
    handleLogout, 
    handleMe, 
    handleToggleList,
    handleLinkSendOtp,
    handleLinkVerify
} from './src/auth/routes.js';
import { 
    handleGetComments, 
    handlePostComment, 
    handlePurgeComments 
} from './src/comments/routes.js';
import { 
    handleValidateDiscount, 
    handlePayRequest, 
    handlePayCallback 
} from './src/payments/routes.js';
import { handleAdminRoute } from './src/admin/routes.js';
import { handleProxyRoute } from './src/proxy/routes.js';
import { handleScheduledAutopilot } from './src/telegram/index.js';

/* ===========================================================================
 * "Worker handles HTML first"
 * ---------------------------------------------------------------------------
 * `wrangler.json` sets `assets.run_worker_first: true`, so EVERY request now
 * reaches this module before the static-asset layer. Before that flag the
 * asset layer answered `GET /` on its own (`POST /` even returned the asset
 * layer's 405), which made the SSR block in step 9 dead code and shipped HTML
 * with a bare `Content-Type: text/html` (no charset -> Latin-1 mojibake).
 *
 * Request flow with `run_worker_first`:
 *   GET|HEAD /            -> worker -> ASSETS(/index.html) -> SSR -> 200 html
 *   GET|HEAD /index.html  -> same (the asset layer may 3xx to `/`, one hop)
 *   GET /js/*.css|js|...  -> worker -> ASSETS(path) -> passthrough (caching
 *                            rules below, unchanged: `?v=` stays immutable)
 *   /api/*, /21615998.txt -> handler routes below (unchanged)
 *   anything else         -> ASSETS(path) (404s keep the asset body)
 * =========================================================================== */

/** Paths that render the single-page shell (everything else is an asset). */
const HTML_PAGE_PATHS = new Set(['/', '/index.html']);

/** Extra hops allowed when the asset layer answers an HTML request with 3xx. */
const HTML_FETCH_MAX_HOPS = 3;

/** Per-movie metadata is resolved against the upstream catalogue, bounded. */
const MOVIE_RESOLVE_DEADLINE_MS = 1500;
const MOVIE_RESOLVE_FETCH_TIMEOUT_MS = 800;
const UPSTREAM_CATALOG_TTL_SECONDS = 900;
const MOVIE_TITLE_TTL_SECONDS = 21600;
const MOVIE_TITLE_MISS_TTL_SECONDS = 300;
const MOVIE_TITLE_MAX_LENGTH = 120;
const MOVIE_ID_MAX_LENGTH = 12;
/** Sentinel stored in the edge cache for "this id has no known title". */
const MOVIE_TITLE_MISS = '__mwri_unknown_title__';

/** Per-tab titles: `?tab=` values the site really generates (js/app.js). */
const TAB_TITLES = {
    movies: 'فیلم‌ها | دانلود و تماشای آنلاین جدیدترین فیلم‌های سینمایی | موری فلیکس',
    series: 'سریال‌ها | تماشا و دانلود جدیدترین سریال‌های روز دنیا | موری فلیکس',
    genres: 'ژانرها و دسته‌بندی‌های سینمایی | موری فلیکس',
    'user-lists': 'لیست‌های من | موری فلیکس'
};

/** Last-resort page: never an empty body and never a 500 for a page view. */
const HTML_FALLBACK_PAGE = `<!DOCTYPE html>
<html lang="fa" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>موری فلیکس | در حال بارگذاری</title>
</head>
<body style="background:#0a0c13;color:#fff;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0">
<main style="text-align:center;padding:2rem;max-width:32rem">
<h1 style="font-size:1.25rem;margin:0 0 .75rem">صفحه در حال حاضر در دسترس نیست</h1>
<p style="opacity:.8;margin:0">لطفاً چند لحظه بعد دوباره تلاش کنید.</p>
</main>
</body>
</html>`;

/** Only GET/HEAD on the shell path renders (and rewrites) the HTML document. */
function isPageNavigation(request, url) {
    if (request.method !== 'GET' && request.method !== 'HEAD') return false;
    return HTML_PAGE_PATHS.has(url.pathname);
}

function getEdgeCache() {
    try {
        return typeof caches !== 'undefined' && caches && caches.default ? caches.default : null;
    } catch (e) {
        return null;
    }
}

/** Run `promise` in the background when possible; never let it reject loudly. */
function deferred(ctx, promise) {
    if (!promise || typeof promise.then !== 'function') return;
    const settled = promise.catch(() => {});
    if (ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(settled);
    }
}

function fetchWithTimeout(resource, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => {
        try {
            controller.abort();
        } catch (e) {
            /* nothing to do */
        }
    }, timeoutMs);
    return fetch(resource, { signal: controller.signal }).finally(() => clearTimeout(timer));
}

/** Same-zone URL so `caches.default` accepts the value as a cache key. */
function edgeCacheKey(url, path) {
    return new URL(path, url.origin).toString();
}

/**
 * Upstream catalogue endpoint for the N-th page of the `created` filter.
 * Mirrors what js/api.js requests through /api/proxy (getLatestMovies /
 * getLatestSeries) and what src/telegram/index.js calls directly, so the
 * credentials stay the ones in Worker secrets — no hardcoded host or key.
 */
function upstreamCatalogEndpoint(env, type, page) {
    const rawBase = env && typeof env.UPSTREAM_API_BASE === 'string' ? env.UPSTREAM_API_BASE.trim() : '';
    const apiKey = env && typeof env.UPSTREAM_API_KEY === 'string' ? env.UPSTREAM_API_KEY.trim() : '';
    if (!rawBase || !apiKey) return '';

    let base;
    try {
        base = new URL(rawBase);
    } catch (e) {
        return '';
    }
    if (base.protocol !== 'https:' || base.username || base.password) return '';

    const baseWithSlash = rawBase.endsWith('/') ? rawBase : `${rawBase}/`;
    const safeType = type === 'serie' ? 'serie' : 'movie';
    const safePage = Number.isInteger(page) && page >= 0 ? page : 0;
    return `${baseWithSlash}${safeType}/by/filtres/0/created/${safePage}/${encodeURIComponent(apiKey)}/`;
}

/** Reduce an upstream catalogue page to `[[id, title], ...]` for caching. */
function normaliseCatalogList(data) {
    const list = Array.isArray(data) ? data : (data && Array.isArray(data.posters) ? data.posters : null);
    if (!list) return null;

    const slim = [];
    for (const item of list) {
        if (!item || item.id === undefined || item.id === null) continue;
        if (typeof item.title !== 'string') continue;
        const title = item.title.trim();
        if (!title) continue;
        slim.push([String(item.id), title.slice(0, MOVIE_TITLE_MAX_LENGTH)]);
    }
    return slim;
}

async function fetchCatalogTitles(env, ctx, url, type, page) {
    const cache = getEdgeCache();
    const key = cache ? edgeCacheKey(url, `/__mwri_meta/catalog/${type}/${page}`) : '';

    if (cache && key) {
        try {
            const hit = await cache.match(key);
            if (hit) {
                const cached = await hit.json();
                if (Array.isArray(cached)) return cached;
            }
        } catch (e) {
            /* treat a broken cache entry as a miss */
        }
    }

    const endpoint = upstreamCatalogEndpoint(env, type, page);
    if (!endpoint) return null;

    let data;
    try {
        const response = await fetchWithTimeout(endpoint, MOVIE_RESOLVE_FETCH_TIMEOUT_MS);
        if (!response.ok) return null;
        data = await response.json();
    } catch (e) {
        return null;
    }

    const slim = normaliseCatalogList(data);
    if (!slim) return null;

    if (cache && key) {
        deferred(ctx, cache.put(key, new Response(JSON.stringify(slim), {
            headers: {
                'Content-Type': UTF8_CONTENT_TYPES.json,
                'Cache-Control': `public, max-age=${UPSTREAM_CATALOG_TTL_SECONDS}`
            }
        })));
    }
    return slim;
}

/**
 * Best-effort `movie id -> title` resolution for the per-movie SSR tags.
 *
 * Real links never need this: js/app.js pushes `?m=<id>&title=<title>&type=...`
 * and sitemap.xml lists the same shape. A hand-written or crawler-only
 * `/?m=<id>` has no title, so the newest catalogue pages are scanned instead
 * (id 36269 is on page 0 today). Everything is edge-cached and time-boxed; an
 * upstream outage simply yields the generic movie title, never a slow page.
 */
async function resolveMovieTitle(env, ctx, url, movieId, typeHint) {
    const cache = getEdgeCache();
    const key = cache ? edgeCacheKey(url, `/__mwri_meta/title/${movieId}`) : '';

    if (cache && key) {
        try {
            const hit = await cache.match(key);
            if (hit) {
                const cached = (await hit.text()).trim();
                if (cached) return cached === MOVIE_TITLE_MISS ? '' : cached;
            }
        } catch (e) {
            /* treat a broken cache entry as a miss */
        }
    }

    const deadline = Date.now() + MOVIE_RESOLVE_DEADLINE_MS;
    const types = typeHint === 'serie' ? ['serie', 'movie'] : ['movie', 'serie'];
    let resolved = '';

    for (const type of types) {
        for (const page of [0, 1]) {
            if (Date.now() > deadline) break;
            const list = await fetchCatalogTitles(env, ctx, url, type, page);
            if (!list || list.length === 0) break;
            const match = list.find(pair => pair && pair[0] === movieId && pair[1]);
            if (match) {
                resolved = match[1];
                break;
            }
        }
        if (resolved) break;
    }

    if (cache && key) {
        deferred(ctx, cache.put(key, new Response(resolved || MOVIE_TITLE_MISS, {
            headers: {
                'Content-Type': UTF8_CONTENT_TYPES.text,
                'Cache-Control': `public, max-age=${resolved ? MOVIE_TITLE_TTL_SECONDS : MOVIE_TITLE_MISS_TTL_SECONDS}`
            }
        })));
    }
    return resolved;
}

/**
 * Decode `?title=` defensively.
 *
 * The value has already been percent-decoded once by `searchParams`; links that
 * are encoded twice (old shares, the Telegram bot) still need a second pass.
 * That second pass used to run unconditionally and threw on malformed input
 * (`?title=%E0%A4%A`), blanking the title and the whole movie page. Rules now:
 *  - only attempt a second decode when the value actually holds an escape
 *    (`%` + two hex digits), so a real title such as "100% Pure" is untouched;
 *  - a value whose escapes are broken is dropped (the generic movie title or
 *    the upstream lookup is used instead) rather than echoed back as garbage;
 *  - a value whose escapes decode fine but whose codepoints are invalid UTF-8
 *    (`%E0%A4%A`) is dropped the same way.
 */
function decodeTitleParam(raw) {
    const value = String(raw === null || raw === undefined ? '' : raw).trim();
    if (!value) return '';

    let decoded = value;
    if (/%[0-9a-fA-F]{2}/.test(value)) {
        try {
            decoded = decodeURIComponent(value);
        } catch (e) {
            return '';
        }
    }

    // Lone surrogates / replacement characters mean the escapes decoded to
    // something that was never UTF-8 text: do not put that in a <title>.
    if (/[\uFFFD\uD800-\uDFFF]/.test(decoded)) return '';

    return decoded.trim().slice(0, MOVIE_TITLE_MAX_LENGTH);
}

function escapeMetaAttribute(value) {
    return escapeHtml(String(value === null || value === undefined ? '' : value));
}

/**
 * Which SSR variant a page URL renders. The metadata depends only on these two
 * values, so they are also the ETag variance (see `pageEtag`).
 */
function pageVariant(url) {
    const rawMovieId = url.searchParams.get('m') || url.searchParams.get('movie');
    const movieId = rawMovieId
        ? String(rawMovieId).replace(/[^0-9]/g, '').slice(0, MOVIE_ID_MAX_LENGTH)
        : '';
    const tabParam = String(url.searchParams.get('tab') || '').trim().toLowerCase();
    return { movieId, tabParam };
}

/** 32-bit FNV-1a: a short, stable, dependency-free hash for the ETag. */
function fnv1aHex(value) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < value.length; i++) {
        hash ^= value.charCodeAt(i);
        hash = (hash + ((hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24))) >>> 0;
    }
    return hash.toString(16).padStart(8, '0');
}

/**
 * Weak ETag for one SSR variant of the shell.
 *
 * The asset layer used to send the browser an ETag for index.html; SSR makes
 * the body URL-dependent, so the asset's validator can no longer be reused as
 * is. This derives one from the asset validator (so a deploy invalidates it)
 * plus the two values the SSR block actually changes, which keeps conditional
 * GETs cheap for repeat navigations.
 */
function pageEtag(assetResponse, variant) {
    const base = assetResponse.headers.get('etag') || assetResponse.headers.get('last-modified');
    if (!base) return '';
    const suffix = variant.movieId
        ? `m=${variant.movieId}`
        : (TAB_TITLES[variant.tabParam] ? `tab=${variant.tabParam}` : 'home');
    return `W/"${fnv1aHex(`ssr|${base}|${suffix}`)}"`;
}

/** True when the client already holds exactly this variant. */
function etagMatches(request, etag) {
    if (!etag) return false;
    const header = request.headers.get('If-None-Match');
    if (!header) return false;
    return header.split(',').some(part => part.trim() === etag);
}

/**
 * Apply the per-movie / per-tab SSR metadata to the shell HTML.
 * Every interpolation below is HTML-escaped or digits-only: `m`, `movie`,
 * `title` and `tab` all come from the (shareable) query string.
 */
async function applyPageMetadata(env, ctx, url, html) {
    const variant = pageVariant(url);
    const movieId = variant.movieId;
    const tabParam = variant.tabParam;

    if (movieId) {
        const typeParam = String(url.searchParams.get('type') || '').toLowerCase();
        const typeHint = typeParam === 'serie' || typeParam === 'series' ? 'serie' : 'movie';
        const pageUrl = `https://mwri.app/?m=${movieId}`;

        let label = escapeMetaAttribute(decodeTitleParam(url.searchParams.get('title')));
        if (!label) {
            label = escapeMetaAttribute(await resolveMovieTitle(env, ctx, url, movieId, typeHint));
        }

        const subject = label ? `فیلم ${label}` : 'فیلم و سریال';
        const heading = label ? `دانلود و تماشای آنلاین فیلم ${label}` : 'دانلود و تماشای آنلاین فیلم و سریال';
        const titleText = `دانلود و تماشای ${subject} با زیرنویس و دوبله فارسی | موری فلیکس`;
        const description = `دانلود رایگان و تماشای آنلاین ${subject} با بالاترین کیفیت، لینک مستقیم، پخش آنلاین بدون قطعی و زیرنویس فارسی در موری فلیکس (MwriFlix).`;
        const shareTitle = label ? `${label} | موری فلیکس` : 'موری فلیکس | تماشا و دانلود فیلم و سریال';

        html = html
            .replace(/<title>[^<]*<\/title>/i, `<title>${titleText}</title>`)
            .replace(/<meta name="description" content="[^"]*">/i, `<meta name="description" content="${description}">`)
            .replace(/<link rel="canonical"[^>]*>/i, `<link rel="canonical" href="${pageUrl}">`)
            .replace(/<meta property="og:title"[^>]*>/i, `<meta property="og:title" content="${shareTitle}">`)
            .replace(/<meta property="og:url"[^>]*>/i, `<meta property="og:url" content="${pageUrl}">`)
            .replace(/<meta property="og:description"[^>]*>/i, `<meta property="og:description" content="${description}">`)
            .replace(/<meta name="twitter:title"[^>]*>/i, `<meta name="twitter:title" content="${shareTitle}">`)
            .replace(/<meta name="twitter:description"[^>]*>/i, `<meta name="twitter:description" content="${description}">`);

        const crawlerArticle = `
    <noscript>
        <article class="seo-movie-prerender" style="padding: 2rem; color: #fff; max-width: 800px; margin: auto;">
            <h1>${heading}</h1>
            <p>مرجع دانلود فیلم و سریال موری فلیکس با لینک مستقیم، بالاترین کیفیت، بدون سانسور و با زیرنویس فارسی چسبیده.</p>
            <p>کانال رسمی تلگرام: <a href="https://t.me/Mwriflix">https://t.me/Mwriflix</a></p>
        </article>
    </noscript>`;
        if (html.includes('</main>')) {
            html = html.replace('</main>', `${crawlerArticle}\n    </main>`);
        }

        return html;
    }

    if (tabParam) {
        const tabMeta = TAB_TITLES[String(tabParam).trim().toLowerCase()];
        if (tabMeta) {
            html = html
                .replace(/<title>[^<]*<\/title>/i, `<title>${tabMeta}</title>`)
                .replace(/<meta property="og:title"[^>]*>/i, `<meta property="og:title" content="${escapeMetaAttribute(tabMeta)}">`);
        }
    }

    return html;
}

/**
 * Fetch the SPA shell from the asset binding.
 * `/` is served as `index.html` by the asset layer, while `/index.html` may
 * answer with a 3xx under `html_handling`. The hop limit plus the `seen` set
 * guarantee this can never bounce between here and the asset layer.
 */
async function fetchHtmlFromAssets(env, url) {
    const initial = [url.pathname, '/index.html', '/'];
    const queue = [];
    for (const path of initial) {
        const target = new URL(path, url.origin).toString();
        if (!queue.includes(target)) queue.push(target);
    }

    const seen = new Set();
    for (let hop = 0; hop < HTML_FETCH_MAX_HOPS && queue.length > 0; hop++) {
        const target = queue.shift();
        if (seen.has(target)) continue;
        seen.add(target);

        let response;
        try {
            response = await env.ASSETS.fetch(new Request(target, {
                method: 'GET',
                headers: { 'Accept': 'text/html' }
            }));
        } catch (e) {
            continue;
        }
        if (!response) continue;

        if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get('Location');
            try {
                if (response.body) await response.body.cancel();
            } catch (e) {
                /* nothing to do */
            }
            if (!location) continue;
            let redirectUrl;
            try {
                redirectUrl = new URL(location, url);
            } catch (e) {
                continue;
            }
            if (redirectUrl.origin !== url.origin) continue;
            const next = new URL(redirectUrl.pathname, url.origin).toString();
            if (!seen.has(next) && !queue.includes(next)) queue.unshift(next);
            continue;
        }

        if (response.ok) return response;

        try {
            if (response.body) await response.body.cancel();
        } catch (e) {
            /* nothing to do */
        }
    }
    return null;
}

/** A real HTML page (never empty, never a 500) when the shell cannot be read. */
function htmlFallbackResponse(request) {
    const headers = new Headers();
    headers.set('Content-Type', UTF8_CONTENT_TYPES.html);
    headers.set('Cache-Control', 'no-store');
    headers.set('Retry-After', '30');
    applySecurityHeaders(headers, true);

    const isHead = request && request.method === 'HEAD';
    return new Response(isHead ? null : HTML_FALLBACK_PAGE, {
        status: 503,
        statusText: 'Service Unavailable',
        headers
    });
}

/** Text response for non-page fallthrough when the asset binding is missing. */
function serviceUnavailableResponse() {
    const headers = new Headers();
    headers.set('Content-Type', UTF8_CONTENT_TYPES.text);
    headers.set('Cache-Control', 'no-store');
    applySecurityHeaders(headers, false);
    return new Response('سرویس ایستا در دسترس نیست.', { status: 503, headers });
}

/** HTML page navigation: shell from ASSETS -> SSR metadata -> UTF-8 HTML. */
async function handlePageRequest(request, env, ctx, url) {
    if (!env.ASSETS) return htmlFallbackResponse(request);

    const variant = pageVariant(url);
    const assetResponse = await fetchHtmlFromAssets(env, url);
    if (!assetResponse) return htmlFallbackResponse(request);

    const headers = new Headers();
    headers.set('Content-Type', UTF8_CONTENT_TYPES.html);
    // Per-URL metadata (movie/tab) must never be cached as the home page.
    headers.set('Cache-Control', 'public, max-age=0, must-revalidate');

    const etag = pageEtag(assetResponse, variant);
    if (etag) headers.set('ETag', etag);
    applySecurityHeaders(headers, true);

    // `max-age=0` means the browser revalidates on every navigation; hand it a
    // 304 instead of the whole shell so repeat visits stay cheap (the asset
    // layer used to do this for us before the worker ran first).
    if (etagMatches(request, etag)) {
        try {
            if (assetResponse.body) await assetResponse.body.cancel();
        } catch (e) {
            /* nothing to do */
        }
        return new Response(null, { status: 304, statusText: 'Not Modified', headers });
    }

    let html;
    try {
        html = await assetResponse.text();
    } catch (e) {
        html = '';
    }
    if (!html || !html.trim()) return htmlFallbackResponse(request);

    try {
        html = await applyPageMetadata(env, ctx, url, html);
    } catch (e) {
        // The SSR metadata step is decoration; a failure must never blank the
        // page, so the untouched shell is still served below.
        console.error('HTML SSR metadata step failed');
    }

    const isHead = request.method === 'HEAD';
    return new Response(isHead ? null : html, {
        status: 200,
        statusText: 'OK',
        headers
    });
}

/** Static assets (css/js/fonts/images/manifest/robots/404s) stay untouched. */
async function handleAssetRequest(request, env, url) {
    if (!env.ASSETS) return serviceUnavailableResponse();

    let assetResponse;
    try {
        assetResponse = await env.ASSETS.fetch(request);
    } catch (e) {
        return serviceUnavailableResponse();
    }

    const assetHeaders = new Headers(assetResponse.headers);
    const contentType = (assetHeaders.get('Content-Type') || '').toLowerCase();
    const isHtml = contentType.includes('text/html');
    applySecurityHeaders(assetHeaders, isHtml);

    if (url.pathname.startsWith('/fonts/')) {
        assetHeaders.set('Cache-Control', 'public, max-age=31536000, s-maxage=31536000, immutable');
    } else if (/\.(?:jpg|jpeg|png|webp|svg|ico)$/i.test(url.pathname)) {
        assetHeaders.set('Cache-Control', 'public, max-age=31536000, s-maxage=31536000, immutable');
    } else if (/\.(?:css|js)$/i.test(url.pathname)) {
        if (url.searchParams.has('v')) {
            assetHeaders.set('Cache-Control', 'public, max-age=31536000, s-maxage=31536000, immutable');
        } else {
            assetHeaders.set('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400');
        }
    } else if (isHtml && !assetResponse.ok) {
        // An asset-layer HTML 404 page: never cache a "not found" as a page.
        assetHeaders.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    }

    return new Response(assetResponse.body, {
        status: assetResponse.status,
        statusText: assetResponse.statusText,
        headers: assetHeaders
    });
}

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);

        // 1. Enamad Verification File (Must be empty text)
        if (url.pathname === '/21615998.txt' || url.pathname.endsWith('/21615998.txt')) {
            return new Response('', {
                status: 200,
                headers: {
                    'Content-Type': UTF8_CONTENT_TYPES.text,
                    'Access-Control-Allow-Origin': '*',
                    'Cache-Control': 'no-cache, no-store, must-revalidate'
                }
            });
        }

        // 2. CORS Preflight
        if (request.method === 'OPTIONS') {
            return handleCorsPreflight(request);
        }

        // 3. Proxy & Streaming Engine Routes
        if (
            url.pathname.startsWith('/api/proxy') ||
            url.pathname.startsWith('/api/extra-sources') ||
            url.pathname.startsWith('/api/sub-proxy') ||
            url.pathname.startsWith('/api/tmdb-backdrop') ||
            url.pathname === '/api/enamad-logo' ||
            url.pathname.startsWith('/api/stream') ||
            url.pathname.startsWith('/api/img')
        ) {
            const proxyResp = await handleProxyRoute(request, env, ctx);
            if (proxyResp) return proxyResp;
        }

        // 4. Database Initialization for API Routes
        if (
            url.pathname.startsWith('/api/auth') ||
            url.pathname.startsWith('/api/user') ||
            url.pathname.startsWith('/api/comments') ||
            url.pathname.startsWith('/api/discounts') ||
            url.pathname.startsWith('/api/pay') ||
            url.pathname.startsWith('/api/admin')
        ) {
            if (!env.DB) {
                return jsonResponse({ error: 'D1 Database not bound to Worker (env.DB is undefined)' }, 503, request);
            }
            await ensureD1(env.DB);
        }

        // 5. Auth & Account Routes
        if (url.pathname === '/api/auth/send-otp' && request.method === 'POST') {
            return handleSendOtp(request, env);
        }
        if (url.pathname === '/api/auth/verify-otp' && request.method === 'POST') {
            return handleVerifyOtp(request, env);
        }
        if (url.pathname === '/api/auth/register' && request.method === 'POST') {
            return handleRegister(request, env);
        }
        if (url.pathname === '/api/auth/login' && request.method === 'POST') {
            return handleLogin(request, env);
        }
        if (url.pathname === '/api/auth/reset-password/send-code' && request.method === 'POST') {
            return handleResetPasswordSendCode(request, env);
        }
        if (url.pathname === '/api/auth/reset-password/confirm' && request.method === 'POST') {
            return handleResetPasswordConfirm(request, env);
        }
        if (url.pathname === '/api/auth/logout' && request.method === 'POST') {
            return handleLogout(request, env);
        }
        if (url.pathname === '/api/auth/me' && request.method === 'GET') {
            return handleMe(request, env);
        }
        if (url.pathname === '/api/user/lists/toggle' && request.method === 'POST') {
            return handleToggleList(request, env);
        }
        if (url.pathname === '/api/user/link/send-otp' && request.method === 'POST') {
            return handleLinkSendOtp(request, env);
        }
        if (url.pathname === '/api/user/link/verify' && request.method === 'POST') {
            return handleLinkVerify(request, env);
        }

        // 6. Comments & Reviews Routes
        if (url.pathname === '/api/comments/purge' && request.method === 'POST') {
            return handlePurgeComments(request, env);
        }
        if (url.pathname === '/api/comments' || url.pathname.startsWith('/api/comments')) {
            if (request.method === 'GET') return handleGetComments(request, env);
            if (request.method === 'POST') return handlePostComment(request, env);
        }

        // 7. Payment & Discount Routes
        if (url.pathname === '/api/discounts/validate' && request.method === 'POST') {
            return handleValidateDiscount(request, env);
        }
        if (url.pathname === '/api/pay/request' && request.method === 'POST') {
            return handlePayRequest(request, env);
        }
        if (url.pathname === '/api/pay/callback') {
            return handlePayCallback(request, env);
        }

        // 8. Admin Routes
        if (url.pathname.startsWith('/api/admin')) {
            return handleAdminRoute(request, env);
        }

        // 9. HTML page navigations: with `run_worker_first` the asset layer no
        // longer answers `GET /` on its own, so the shell is fetched from the
        // ASSETS binding, the per-movie/per-tab SSR metadata is applied, and the
        // response is labelled `text/html; charset=utf-8`.
        if (isPageNavigation(request, url)) {
            return await handlePageRequest(request, env, ctx, url);
        }

        // 10. Everything else is a static asset (css/js/fonts/images/manifest/
        // robots.txt/sitemap.xml, plus asset-layer 404s). It is served straight
        // from ASSETS with the immutable / `?v=` caching rules and never goes
        // through the SSR path.
        return await handleAssetRequest(request, env, url);
    },

    async scheduled(event, env, ctx) {
        ctx.waitUntil(handleScheduledAutopilot(env));
    }
};
