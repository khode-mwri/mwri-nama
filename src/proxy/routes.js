/**
 * Edge Proxy and Media Streaming Routes
 * - Upstream API Proxy with Smart Response Caching
 * - Multi-source Content Aggregator (F2M)
 * - TMDB High-Res Backdrop Fetcher
 * - Subtitle Proxy (VTT Conversion)
 * - Enamad Trust Seal Proxy
 * - Video Streaming Engine with Range / Seek Support & Hotlink Protection
 * - Image CDN Proxy with 1-Year Immutable Caching
 *
 * Pre-public-release hardening (see app/docs/REQUESTS.md#sec-guard):
 * - every scrapeable route goes through the hardened `isAuthorizedClientRequest`
 *   (no "no Origin + no Referer" bypass any more) via its env-aware variant;
 * - /api/proxy only forwards a strict whitelist of upstream path shapes;
 * - /api/stream requires a logged-in session, /api/extra-sources a logged-in
 *   session, /api/probe is admin-only;
 * - per-IP edge rate limits (proxy 120/min, stream 30/min, extra-sources 10/min);
 * - error bodies never echo upstream hosts, URLs or stack traces.
 */

import { isAuthorizedClientRequestWithEnv, validateProxyEndpoint } from '../utils/security.js';
import { ensureUtf8Charset } from '../utils/cors.js';
import { isAllowedStreamUrl, isAllowedImageUrl } from '../utils/helpers.js';
import { getClientIp } from '../auth/rateLimiter.js';
import { getAuthUser } from '../auth/session.js';
import { fetchF2MSources, fetchTmdbBackdrop } from './mediaAggregator.js';

/* ===========================================================================
 * Small response helpers — generic, Persian, never leaking upstream details
 * =========================================================================== */

function apiJson(body, status = 200, extraHeaders = {}) {
    return new Response(JSON.stringify(body), {
        status,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'no-store',
            ...extraHeaders
        }
    });
}

function rateLimitedResponse(result) {
    return apiJson(
        { error: 'تعداد درخواست‌های شما بیش از حد مجاز است. لطفاً کمی بعد دوباره تلاش کنید.' },
        429,
        { 'Retry-After': String(result && result.retryAfterSec ? result.retryAfterSec : 60) }
    );
}

/* ===========================================================================
 * Per-IP rate limiting for the scrapeable proxy endpoints
 * ---------------------------------------------------------------------------
 * `getClientIp()` is reused from src/auth/rateLimiter.js so the key everywhere
 * is the same CF-Connecting-IP value the D1 brute-force limiter uses.
 *
 * The D1 `rate_limits` table is deliberately NOT used for per-request counting
 * here: even the edge-cached /api/proxy would then need one D1 write per
 * request, and a single scraper enumerating the catalog at 120 req/min burns
 * ~170k writes/day (the free-plan quota is 100k), i.e. it would take the site
 * down — a self-DoS. Instead the budget is best-effort at the edge: an
 * in-isolate counter plus a `caches.default` counter shared by isolates in the
 * same PoP. Workers isolates are short-lived and cache eviction is not a lock,
 * so treat this as a speed-bump; the real data protections are the endpoint
 * whitelist plus the session/admin checks. The D1 limiter remains in use for
 * auth endpoints (login/OTP), where a write per attempt is affordable.
 *
 * Budgets can be overridden per environment with
 * RATE_LIMIT_PROXY_PER_MIN, RATE_LIMIT_STREAM_PER_MIN and
 * RATE_LIMIT_EXTRA_SOURCES_PER_MIN (0 disables that bucket).
 * =========================================================================== */

const RATE_WINDOW_MS = 60 * 1000;
const RATE_MEMORY_MAX_ENTRIES = 5000;

const RATE_LIMIT_CONFIG = {
    proxy: { perMinute: 120, envKey: 'RATE_LIMIT_PROXY_PER_MIN' },
    stream: { perMinute: 30, envKey: 'RATE_LIMIT_STREAM_PER_MIN' },
    'extra-sources': { perMinute: 10, envKey: 'RATE_LIMIT_EXTRA_SOURCES_PER_MIN' },
    'sub-proxy': { perMinute: 20, envKey: 'RATE_LIMIT_SUB_PROXY_PER_MIN' },
    'tmdb-backdrop': { perMinute: 30, envKey: 'RATE_LIMIT_TMDB_PER_MIN' }
};

/** action|ip|windowId -> { count, expiresAt } (per isolate, best effort) */
const rateMemory = new Map();

function getRateBudget(env, action) {
    const config = RATE_LIMIT_CONFIG[action];
    if (!config) return 0;
    let budget = config.perMinute;
    if (env) {
        const override = env[config.envKey];
        if (override !== undefined && override !== null && override !== '') {
            const parsed = Number.parseInt(String(override), 10);
            if (Number.isFinite(parsed) && parsed >= 0) budget = parsed;
        }
    }
    return budget;
}

function pruneRateMemory(now) {
    if (rateMemory.size <= RATE_MEMORY_MAX_ENTRIES) return;
    for (const [key, entry] of rateMemory) {
        if (entry.expiresAt <= now) rateMemory.delete(key);
    }
    // Map keeps insertion order: drop the oldest buckets until under the cap.
    while (rateMemory.size > RATE_MEMORY_MAX_ENTRIES) {
        const oldest = rateMemory.keys().next();
        if (oldest.done) break;
        rateMemory.delete(oldest.value);
    }
}

function getEdgeCache() {
    try {
        return typeof caches !== 'undefined' && caches && caches.default ? caches.default : null;
    } catch (e) {
        return null;
    }
}

/**
 * Increment the per-PoP counter in `caches.default`. Returns false once the
 * budget for this window is used up. Read-modify-write is not atomic across
 * isolates; that is why this is documented as best effort.
 */
async function bumpEdgeRateCounter(request, action, ip, windowId, limit, ctx) {
    const cache = getEdgeCache();
    if (!cache) return true;
    let origin;
    try {
        origin = new URL(request.url).origin;
    } catch (e) {
        return true;
    }
    const cacheKey = new Request(
        `${origin}/__mwri_rate_limit/${action}/${windowId}/${encodeURIComponent(ip)}`,
        { method: 'GET' }
    );
    try {
        const hit = await cache.match(cacheKey);
        const previous = hit ? Number.parseInt(await hit.text(), 10) : 0;
        const count = Number.isFinite(previous) && previous > 0 ? previous : 0;
        if (count >= limit) return false;
        const counterResponse = new Response(String(count + 1), {
            headers: {
                'Content-Type': 'text/plain',
                'Cache-Control': `public, max-age=${Math.ceil(RATE_WINDOW_MS / 1000)}`
            }
        });
        const putPromise = cache.put(cacheKey, counterResponse);
        if (ctx && typeof ctx.waitUntil === 'function') {
            ctx.waitUntil(putPromise);
        } else {
            await putPromise;
        }
        return true;
    } catch (e) {
        // Best effort only: never fail a user request because the counter broke.
        return true;
    }
}

/** Largest subtitle we are willing to pull through the edge. */
const MAX_SUBTITLE_BYTES = 2 * 1024 * 1024;

/**
 * SSRF guard for the subtitle proxy.
 *
 * /api/sub-proxy has to accept a user-supplied URL (people paste subtitle links
 * from arbitrary hosts), so it cannot use a host allow-list. It must instead
 * refuse anything that could reach the network the Worker runs in: loopback,
 * RFC1918, CGNAT, link-local, cloud metadata, .local/.internal names, embedded
 * credentials and non-http(s) schemes.
 */
function isSafeOutboundUrl(rawUrl) {
    if (typeof rawUrl !== 'string') return false;
    const value = rawUrl.trim();
    if (!value || value.length > 2048) return false;

    let parsed;
    try {
        parsed = new URL(value);
    } catch (e) {
        return false;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;

    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return false;

    if (host === 'localhost' || host.endsWith('.localhost')) return false;
    if (host.endsWith('.local') || host.endsWith('.internal')) return false;
    if (host === 'metadata' || host === 'metadata.google.internal') return false;
    if (host === '169.254.169.254') return false;

    const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (v4) {
        const nums = v4.slice(1).map((n) => Number(n));
        if (nums.some((n) => !Number.isInteger(n) || n > 255)) return false;
        const [a, b] = nums;
        if (a === 0 || a === 10 || a === 127) return false;
        if (a === 169 && b === 254) return false;
        if (a === 172 && b >= 16 && b <= 31) return false;
        if (a === 192 && b === 168) return false;
        if (a === 100 && b >= 64 && b <= 127) return false;
    }

    if (host.includes(':')) {
        if (host === '::' || host === '::1') return false;
        if (host.startsWith('fe80') || host.startsWith('fc') || host.startsWith('fd')) return false;
    }

    return true;
}

/**
 * Check one action budget for the client IP.
 * Returns { allowed: boolean, retryAfterSec?: number }.
 */
async function checkClientRateLimit(request, env, ctx, action) {
    const limit = getRateBudget(env, action);
    if (limit <= 0) return { allowed: true };

    const ip = getClientIp(request);
    if (!ip || ip === 'unknown') {
        // Local `wrangler dev` / non-Cloudflare clients have no CF-Connecting-IP.
        return { allowed: true };
    }

    const now = Date.now();
    const windowId = Math.floor(now / RATE_WINDOW_MS);
    const retryAfterSec = Math.max(1, Math.ceil(((windowId + 1) * RATE_WINDOW_MS - now) / 1000));
    const memoryKey = `${action}|${ip}|${windowId}`;

    const existing = rateMemory.get(memoryKey);
    if (existing && existing.expiresAt > now) {
        if (existing.count >= limit) return { allowed: false, retryAfterSec };
        existing.count += 1;
    } else {
        rateMemory.set(memoryKey, {
            count: 1,
            expiresAt: (windowId + 1) * RATE_WINDOW_MS
        });
        pruneRateMemory(now);
    }

    const edgeAllowed = await bumpEdgeRateCounter(request, action, ip, windowId, limit, ctx);
    if (!edgeAllowed) return { allowed: false, retryAfterSec };

    return { allowed: true };
}

/* ===========================================================================
 * Session / admin helpers (reuse src/auth/session.js — no duplicated SQL)
 * =========================================================================== */

/**
 * Resolve the logged-in user for a request. Returns null when there is no valid
 * session, no D1 binding, or the lookup itself fails (fail closed).
 */
async function requireLoggedInUser(request, env) {
    if (!env || !env.DB) return null;
    try {
        const user = await getAuthUser(request, env.DB);
        return user || null;
    } catch (e) {
        return null;
    }
}

/** Resolve the requesting user only when they carry `role === 'admin'`. */
async function requireAdminUser(request, env) {
    const user = await requireLoggedInUser(request, env);
    return user && user.role === 'admin' ? user : null;
}

/**
 * Validate + normalise the configured upstream API base. The credentials come
 * from Worker secrets now, so a typo must fail closed (503) instead of silently
 * pointing the proxy at some other host.
 */
function normalizeUpstreamApiBase(rawBase) {
    if (typeof rawBase !== 'string' || rawBase.trim().length === 0) return '';
    let parsed;
    try {
        parsed = new URL(rawBase.trim());
    } catch (e) {
        return '';
    }
    if (parsed.protocol !== 'https:') return '';
    if (parsed.username || parsed.password) return '';
    if (parsed.search || parsed.hash) return '';
    const hostname = parsed.hostname.toLowerCase();
    if (
        hostname === 'localhost' ||
        hostname === '127.0.0.1' ||
        hostname === '0.0.0.0' ||
        hostname.endsWith('.local') ||
        hostname.endsWith('.internal') ||
        /^10\./.test(hostname) ||
        /^192\.168\./.test(hostname) ||
        /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(hostname) ||
        /^127\./.test(hostname)
    ) {
        return '';
    }
    let pathname = parsed.pathname || '/';
    if (!pathname.endsWith('/')) pathname += '/';
    return `${parsed.origin}${pathname}`;
}

/** Run `promise` via ctx.waitUntil when available, otherwise await it. */
function defer(ctx, promise) {
    if (ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(promise);
        return;
    }
    promise.catch(() => {});
}

/**
 * Origin of the configured upstream API host, for outbound Referer hints.
 * Returns '' when the base is unset/invalid — callers then omit the header
 * rather than falling back to a hardcoded hostname.
 */
function upstreamOrigin(env) {
    const base = normalizeUpstreamApiBase(env && env.UPSTREAM_API_BASE);
    if (!base) return '';
    try {
        return new URL(base).origin;
    } catch (e) {
        return '';
    }
}

export async function handleProxyRoute(request, env, ctx) {
    const url = new URL(request.url);

    /* -----------------------------------------------------------------------
     * /api/probe — debug tool, ADMIN ONLY
     * There is no probe handler in this codebase today and _worker.js does not
     * dispatch /api/probe (verified by grep + git history), so nothing is
     * exposed at the moment. This gate exists so that if a probe is ever
     * (re)introduced it can never be reachable by anonymous scrapers, and it
     * is recorded in app/docs/REQUESTS.md#sec-guard.
     * --------------------------------------------------------------------- */
    if (url.pathname === '/api/probe' || url.pathname.startsWith('/api/probe/')) {
        const probeUser = await requireAdminUser(request, env);
        if (!probeUser) {
            return apiJson({ error: 'دسترسی به این بخش فقط برای مدیران مجاز است.' }, 403);
        }
        // No probe implementation ships: keep the endpoint inert for admins too.
        return apiJson({ error: 'این ابزار در دسترس نیست.' }, 404);
    }

    // Handle Upstream API Proxy: /api/proxy?endpoint=...
    if (url.pathname.startsWith('/api/proxy')) {
        if (!(await isAuthorizedClientRequestWithEnv(request, env))) {
            return apiJson({ error: 'Access Denied: Hotlinking or scraping not permitted' }, 403);
        }

        const proxyRate = await checkClientRateLimit(request, env, ctx, 'proxy');
        if (!proxyRate.allowed) return rateLimitedResponse(proxyRate);

        const endpoint = url.searchParams.get('endpoint');
        if (!endpoint) {
            return apiJson({ error: 'Missing endpoint parameter' }, 400);
        }
        if (!validateProxyEndpoint(endpoint)) {
            // Never echo the rejected value back: it is attacker-controlled.
            return apiJson({ error: 'پارامتر endpoint نامعتبر است.' }, 400);
        }

        const upstreamApiBase = normalizeUpstreamApiBase(env && env.UPSTREAM_API_BASE);
        const upstreamApiKey = env && typeof env.UPSTREAM_API_KEY === 'string' ? env.UPSTREAM_API_KEY.trim() : '';
        if (!upstreamApiBase || !upstreamApiKey) {
            // Fail closed: never fall back to a hardcoded host or key.
            return apiJson({ error: 'سرویس محتوای بالادست پیکربندی نشده است.' }, 503);
        }

        // Split into path and query string correctly so API key is placed before query parameters
        const [rawPath, rawQuery] = endpoint.split('?');
        let cleanPath = rawPath.replace(/^\/+|\/+$/g, '');
        let targetUrl = `${upstreamApiBase}${cleanPath}`;
        if (!targetUrl.includes(upstreamApiKey)) {
            targetUrl = `${targetUrl}/${upstreamApiKey}/`;
        } else if (!targetUrl.endsWith('/')) {
            targetUrl = `${targetUrl}/`;
        }
        if (rawQuery) {
            targetUrl += `?${rawQuery}`;
        }

        // Edge Caching: Check cache first using normalized URL on this zone
        const cache = caches.default;
        const cacheUrl = new URL(request.url);
        cacheUrl.search = `?endpoint=${encodeURIComponent(endpoint)}`;
        const cacheKey = new Request(cacheUrl.toString(), { method: 'GET' });
        let response = await cache.match(cacheKey);

        if (!response) {
            try {
                const fetchHeaders = {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                    'Accept': 'application/json, text/plain, */*',
                    // Same referer the upstream used to receive (its site root).
                    'Referer': new URL(upstreamApiBase).origin + '/'
                };

                let upstreamResponse;
                try {
                    upstreamResponse = await fetch(targetUrl, { headers: fetchHeaders });
                } catch (firstErr) {
                    // Quick retry once on upstream connection glitch across borders
                    upstreamResponse = await fetch(targetUrl, { headers: fetchHeaders });
                }

                // Clone and add CORS headers
                const newHeaders = new Headers(upstreamResponse.headers);
                newHeaders.set('Access-Control-Allow-Origin', '*');
                newHeaders.set('Access-Control-Allow-Methods', 'GET, OPTIONS, HEAD');
                newHeaders.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, Range, X-Session-Token');
                newHeaders.set('Cache-Control', 'public, max-age=3600, s-maxage=3600');

                // Upstream APIs usually send `application/json` without a charset;
                // label it UTF-8 so non-browser clients decode Persian titles right.
                ensureUtf8Charset(newHeaders);

                const contentType = upstreamResponse.headers.get('content-type') || '';
                if (contentType.includes('application/json')) {
                    let text = await upstreamResponse.text();
                    if (text.includes('29625') || text.includes('بروز رسانی') || text.includes('بروزرسانی') || text.includes('ملودی باکس')) {
                        try {
                            let parsed = JSON.parse(text);
                            const isGarbage = (item) => {
                                if (!item) return true;
                                if ([29625, 34646, 34645].includes(Number(item.id))) return true;
                                const t = String(item.title || '');
                                if (t.toLowerCase() === 'open windows') return false;
                                if (t.includes('ویندوز') || t.includes('بروز رسانی') || t.includes('بروزرسانی') || t.includes('ملودی باکس') || t.includes('هورتون')) return true;
                                return false;
                            };
                            if (Array.isArray(parsed)) {
                                parsed = parsed.filter(item => !isGarbage(item));
                                text = JSON.stringify(parsed);
                            } else if (parsed && Array.isArray(parsed.posters)) {
                                parsed.posters = parsed.posters.filter(item => !isGarbage(item));
                                text = JSON.stringify(parsed);
                            }
                        } catch(e) {}
                    }

                    response = new Response(text, {
                        status: upstreamResponse.status,
                        statusText: upstreamResponse.statusText,
                        headers: newHeaders
                    });
                } else {
                    response = new Response(upstreamResponse.body, {
                        status: upstreamResponse.status,
                        statusText: upstreamResponse.statusText,
                        headers: newHeaders
                    });
                }

                if (upstreamResponse.ok) {
                    defer(ctx, cache.put(cacheKey, response.clone()));
                }
            } catch (err) {
                // Generic body: no upstream URL, hostname or stack trace.
                console.error('Upstream API proxy request failed');
                return apiJson({ error: 'خطا در دریافت اطلاعات از سرور. لطفاً دوباره تلاش کنید.' }, 502);
            }
        }

        return response;
    }

    // Handle Multi-Source Content Aggregator: /api/extra-sources?title=...&year=...&type=movie|serie
    // Requires a logged-in user (the scraped .mkv/.mp4 source list is a VIP-ish asset).
    if (url.pathname.startsWith('/api/extra-sources')) {
        const extraRate = await checkClientRateLimit(request, env, ctx, 'extra-sources');
        if (!extraRate.allowed) return rateLimitedResponse(extraRate);

        const extraUser = await requireLoggedInUser(request, env);
        if (!extraUser) {
            return apiJson({ error: 'برای دسترسی به منابع اضافی باید وارد حساب کاربری خود شوید.' }, 401);
        }

        const rawTitle = url.searchParams.get('title');
        const year = url.searchParams.get('year') || '';
        const type = url.searchParams.get('type') || 'movie';

        if (!rawTitle) {
            return apiJson({ error: 'Missing title parameter' }, 400);
        }

        // Edge Caching: check cache first (only for already-authorised users)
        const cache = caches.default;
        const cacheKey = new Request(url.toString(), request);
        let cachedResp = await cache.match(cacheKey);
        if (cachedResp) {
            return cachedResp;
        }

        try {
            const results = await fetchF2MSources(rawTitle, year, type);
            const resp = new Response(JSON.stringify(results), {
                status: 200,
                headers: {
                    'Content-Type': 'application/json; charset=utf-8',
                    'Access-Control-Allow-Origin': '*',
                    'Access-Control-Allow-Methods': 'GET, OPTIONS',
                    'Cache-Control': 'public, max-age=86400, s-maxage=86400'
                }
            });
            defer(ctx, cache.put(cacheKey, resp.clone()));
            return resp;
        } catch (err) {
            // Same JSON shape the frontend expects, but no error details.
            return new Response(JSON.stringify({ error: 'Failed to fetch extra sources', dubbed: [], subbed: [], original: [], seasons: [] }), {
                status: 200,
                headers: { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' }
            });
        }
    }

    // Subtitle Proxy to bypass CORS: /api/sub-proxy?url=...
    if (url.pathname.startsWith('/api/sub-proxy')) {
        // This route fetches an arbitrary URL on behalf of the caller, so it is the
        // most attractive SSRF target in the app; gate it like every other route.
        if (!(await isAuthorizedClientRequestWithEnv(request, env))) {
            return new Response('Access Denied', { status: 403 });
        }

        const subRate = await checkClientRateLimit(request, env, ctx, 'sub-proxy');
        if (!subRate.allowed) return rateLimitedResponse(subRate);

        const targetUrl = url.searchParams.get('url');
        if (!targetUrl) {
            return new Response('Missing url parameter', { status: 400 });
        }
        if (!isSafeOutboundUrl(targetUrl)) {
            return new Response('Access Denied: host or resource not permitted', { status: 403 });
        }
        try {
            const subRes = await fetch(targetUrl, {
                headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
                redirect: 'follow'
            });
            if (!subRes.ok) {
                return new Response('Failed to fetch subtitle', { status: 502 });
            }
            // A redirect can land anywhere; re-validate the final URL.
            if (!isSafeOutboundUrl(subRes.url)) {
                return new Response('Access Denied: host or resource not permitted', { status: 403 });
            }
            const declaredLength = Number(subRes.headers.get('content-length') || 0);
            if (declaredLength > MAX_SUBTITLE_BYTES) {
                return new Response('Subtitle too large', { status: 413 });
            }
            const text = (await subRes.text()).slice(0, MAX_SUBTITLE_BYTES);
            let vttText = text;
            if (!text.trim().startsWith('WEBVTT')) {
                vttText = 'WEBVTT\n\n' + text.replace(/(\d+:\d+:\d+),(\d+)/g, '$1.$2');
            }
            return new Response(vttText, {
                status: 200,
                headers: {
                    'Content-Type': 'text/vtt; charset=utf-8',
                    'Access-Control-Allow-Origin': '*',
                    'Cache-Control': 'public, max-age=86400'
                }
            });
        } catch (e) {
            return new Response('Failed to fetch subtitle', {
                status: 502,
                headers: { 'Access-Control-Allow-Origin': '*' }
            });
        }
    }

    // Handle TMDB Backdrop Service: /api/tmdb-backdrop?title=...&year=...&type=...
    if (url.pathname.startsWith('/api/tmdb-backdrop')) {
        // Without this, anyone could drive our TMDB quota from a curl loop.
        if (!(await isAuthorizedClientRequestWithEnv(request, env))) {
            return apiJson({ backdrop: null }, 403);
        }
        const tmdbRate = await checkClientRateLimit(request, env, ctx, 'tmdb-backdrop');
        if (!tmdbRate.allowed) return rateLimitedResponse(tmdbRate);

        const rawTitle = url.searchParams.get('title');
        const year = url.searchParams.get('year') || '';
        const type = url.searchParams.get('type') || '';

        if (!rawTitle) {
            return new Response(JSON.stringify({ backdrop: null }), {
                status: 200,
                headers: { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' }
            });
        }

        // Edge Caching: Check cache first (7 days cache)
        const cache = caches.default;
        const cacheKey = new Request(url.toString(), request);
        let cachedResp = await cache.match(cacheKey);
        if (cachedResp) {
            return cachedResp;
        }

        try {
            const data = await fetchTmdbBackdrop(env, rawTitle, year, type);
            const resp = new Response(JSON.stringify(data), {
                status: 200,
                headers: {
                    'Content-Type': 'application/json; charset=utf-8',
                    'Access-Control-Allow-Origin': '*',
                    'Access-Control-Allow-Methods': 'GET, OPTIONS',
                    'Cache-Control': 'public, max-age=604800, s-maxage=604800'
                }
            });
            defer(ctx, cache.put(cacheKey, resp.clone()));
            return resp;
        } catch(e) {
            return new Response(JSON.stringify({ backdrop: null }), {
                status: 200,
                headers: { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' }
            });
        }
    }

    // Handle Enamad Trust Seal Logo Proxy: /api/enamad-logo
    if (url.pathname === '/api/enamad-logo') {
        const enamadUrl = 'https://trustseal.enamad.ir/logo.aspx?id=7627116&Code=Zzl85GkqffodB3PLGLCCtUBChjeqWm8j';
        try {
            const upstream = await fetch(enamadUrl, {
                headers: {
                    'Referer': 'https://mwri.app/',
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
                }
            });
            if (upstream.ok) {
                const buf = await upstream.arrayBuffer();
                return new Response(buf, {
                    status: 200,
                    headers: {
                        'Content-Type': upstream.headers.get('content-type') || 'image/png',
                        'Access-Control-Allow-Origin': '*',
                        'Cache-Control': 'public, max-age=86400, s-maxage=604800'
                    }
                });
            }
        } catch (e) {}
        // Fallback: redirect or serve local static image
        return Response.redirect(new URL('/enamad-logo.png', url).toString(), 302);
    }

    // Handle Video & Media Stream Proxy: /api/stream?url=...
    // Serves upstream HTTP video over HTTPS with native Range seeking to eliminate Mixed Content errors.
    // Auth: client guard + a valid session (any logged-in user). The site player passes the
    // session as `?token=...` (getSessionToken allows the query token only on /api/stream),
    // as an Authorization: Bearer header, or via the HttpOnly cookie — all kept working.
    if (url.pathname.startsWith('/api/stream')) {
        if (!(await isAuthorizedClientRequestWithEnv(request, env))) {
            return new Response('Access Denied: Stream hotlinking is forbidden', { status: 403 });
        }

        if (request.method === 'OPTIONS') {
            return new Response(null, {
                status: 204,
                headers: {
                    'Access-Control-Allow-Origin': '*',
                    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
                    'Access-Control-Allow-Headers': 'Range, Content-Type, Authorization',
                    'Access-Control-Max-Age': '86400'
                }
            });
        }

        const streamRate = await checkClientRateLimit(request, env, ctx, 'stream');
        if (!streamRate.allowed) return rateLimitedResponse(streamRate);

        const streamUser = await requireLoggedInUser(request, env);
        if (!streamUser) {
            return apiJson({ error: 'برای تماشای آنلاین باید وارد حساب کاربری خود شوید.' }, 401);
        }

        const mediaUrl = url.searchParams.get('url');
        if (!mediaUrl) {
            return new Response('Missing media url', { status: 400 });
        }

        if (!isAllowedStreamUrl(mediaUrl)) {
            return new Response('Access Denied: Host or media resource not permitted', { status: 403 });
        }

        try {
            const forwardHeaders = new Headers();
            const range = request.headers.get('Range');
            if (range) {
                forwardHeaders.set('Range', range);
            }
            forwardHeaders.set('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36');
            forwardHeaders.set('Referer', new URL(mediaUrl).origin + '/');

            const isHead = request.method === 'HEAD';
            const mediaResponse = await fetch(mediaUrl, {
                method: isHead ? 'HEAD' : 'GET',
                headers: forwardHeaders,
                redirect: 'follow',
                cf: {
                    cacheEverything: false,
                    cacheTtl: 0
                }
            });

            const streamHeaders = new Headers(mediaResponse.headers);
            streamHeaders.set('Access-Control-Allow-Origin', '*');
            streamHeaders.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
            streamHeaders.set('Access-Control-Allow-Headers', 'Range, Content-Type, Authorization');
            streamHeaders.set('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
            streamHeaders.set('Cache-Control', 'no-cache, no-store, must-revalidate');

            // Only advertise the media contract when the origin actually served media.
            //
            // An unreachable origin answers with an HTML body (nginx 403) or a
            // Cloudflare 530 page. The old code copied that body but relabelled it as
            // `video/x-matroska` / `video/mp4` and promised `Accept-Ranges: bytes`,
            // so the player received garbage that looked like a media stream and the
            // UI could only say "codec error". Fail honestly instead: a short generic
            // text body, no media headers, no upstream URL or host.
            const isMediaOk = mediaResponse.status === 200 || mediaResponse.status === 206;

            if (!isMediaOk) {
                // Drain the upstream body so the connection can be reused.
                try {
                    await mediaResponse.body?.cancel();
                } catch (e) {
                    /* nothing to do */
                }
                return apiJson(
                    {
                        error:
                            'پخش این رسانه در حال حاضر امکان‌پذیر نیست (پاسخ نامعتبر از سرور محتوا).'
                    },
                    502
                );
            }

            streamHeaders.set('Accept-Ranges', 'bytes');

            // Eliminate 'attachment' so browsers stream video inline rather than downloading
            streamHeaders.delete('content-disposition');
            streamHeaders.set('Content-Disposition', 'inline');

            // Detect appropriate MIME type
            const lowerUrl = mediaUrl.toLowerCase();
            if (lowerUrl.includes('.mp4')) {
                streamHeaders.set('Content-Type', 'video/mp4');
            } else if (lowerUrl.includes('.mkv')) {
                streamHeaders.set('Content-Type', 'video/x-matroska');
            } else if (lowerUrl.includes('.webm')) {
                streamHeaders.set('Content-Type', 'video/webm');
            } else if (!streamHeaders.has('Content-Type')) {
                streamHeaders.set('Content-Type', 'video/mp4');
            }

            if (isHead) {
                return new Response(null, {
                    status: mediaResponse.status,
                    statusText: mediaResponse.statusText,
                    headers: streamHeaders
                });
            }

            return new Response(mediaResponse.body, {
                status: mediaResponse.status,
                statusText: mediaResponse.statusText,
                headers: streamHeaders
            });
        } catch (err) {
            // Generic body: no upstream URL, hostname or stack trace.
            return apiJson({ error: 'پخش این رسانه در حال حاضر امکان‌پذیر نیست.' }, 502);
        }
    }

    // Handle Edge Image Proxy: /api/img?url=...
    // Provides global CDN edge caching and CORS for movie posters on foreign IPs and VPNs
    if (url.pathname.startsWith('/api/img')) {
        const imgUrl = url.searchParams.get('url');
        if (!imgUrl) {
            return new Response('Missing image url', { status: 400 });
        }

        if (!isAllowedImageUrl(imgUrl)) {
            return new Response('Access Denied: Image host not permitted', { status: 403 });
        }

        const cache = caches.default;
        const cacheUrl = new URL(request.url);
        cacheUrl.search = `?url=${encodeURIComponent(imgUrl)}`;
        const cacheKey = new Request(cacheUrl.toString(), { method: 'GET' });
        let cached = await cache.match(cacheKey);
        if (cached) {
            const cc = cached.headers.get('Cache-Control') || '';
            // If existing cached item has legacy short TTL (e.g. 7 days), upgrade to 1-year immutable cache
            if (!cc.includes('31536000')) {
                const upgradeHeaders = new Headers(cached.headers);
                upgradeHeaders.set('Access-Control-Allow-Origin', '*');
                upgradeHeaders.set('Cache-Control', 'public, max-age=31536000, s-maxage=31536000, immutable');
                const upgradedResponse = new Response(cached.body, {
                    status: cached.status,
                    statusText: cached.statusText,
                    headers: upgradeHeaders
                });
                defer(ctx, cache.put(cacheKey, upgradedResponse.clone()));
                return upgradedResponse;
            }
            return cached;
        }

        try {
            const imgHeaders = {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8'
            };
            // The upstream image host wants a Referer; derive it from configuration
            // instead of hardcoding the content hostname in the public repo.
            const imgReferer = upstreamOrigin(env);
            if (imgReferer) imgHeaders['Referer'] = imgReferer + '/';

            const imgRes = await fetch(imgUrl, { headers: imgHeaders });

            if (!imgRes.ok) {
                return Response.redirect('https://placehold.co/300x450/111420/ffffff?text=No+Image', 302);
            }

            const headers = new Headers(imgRes.headers);
            headers.set('Access-Control-Allow-Origin', '*');
            headers.set('Access-Control-Allow-Methods', 'GET, OPTIONS, HEAD');
            headers.set('Cache-Control', 'public, max-age=31536000, s-maxage=31536000, immutable'); // 1 year edge CDN & browser cache

            const response = new Response(imgRes.body, {
                status: 200,
                headers
            });

            defer(ctx, cache.put(cacheKey, response.clone()));
            return response;
        } catch (err) {
            return Response.redirect('https://placehold.co/300x450/111420/ffffff?text=No+Image', 302);
        }
    }

    // =====================================================================
    // Cloudflare D1 SQL Cloud Database Authentication, Subscriptions & Admin
    // =====================================================================
    return null;
}
