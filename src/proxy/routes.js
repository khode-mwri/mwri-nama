/**
 * Edge Proxy and Media Streaming Routes
 * - Upstream API Proxy with Smart Response Caching
 * - Multi-source Content Aggregator (F2M)
 * - TMDB High-Res Backdrop Fetcher
 * - Subtitle Proxy (VTT Conversion)
 * - Enamad Trust Seal Proxy
 * - Video Streaming Engine with Range / Seek Support & Hotlink Protection
 * - Image CDN Proxy with 1-Year Immutable Caching
 */

import { isAuthorizedClientRequest, isAllowedStreamUrl, isAllowedImageUrl } from '../utils/helpers.js';
import { fetchF2MSources, fetchTmdbBackdrop } from './mediaAggregator.js';

const API_BASE = 'https://server-hi-speed-iran.info/api/';
const API_KEY = 'REDACTED_UPSTREAM_API_KEY';

export async function handleProxyRoute(request, env, ctx) {
    const url = new URL(request.url);

if (url.pathname.startsWith('/api/proxy')) {
            if (!isAuthorizedClientRequest(request)) {
                return new Response(JSON.stringify({ error: 'Access Denied: Hotlinking or scraping not permitted' }), {
                    status: 403,
                    headers: { 'Content-Type': 'application/json' }
                });
            }

            const endpoint = url.searchParams.get('endpoint');
            if (!endpoint) {
                return new Response(JSON.stringify({ error: 'Missing endpoint parameter' }), {
                    status: 400,
                    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
                });
            }

            // Split into path and query string correctly so API key is placed before query parameters
            const [rawPath, rawQuery] = endpoint.split('?');
            let cleanPath = rawPath.replace(/^\/+|\/+$/g, '');
            let targetUrl = `${API_BASE}${cleanPath}`;
            if (!targetUrl.includes(API_KEY)) {
                targetUrl = `${targetUrl}/${API_KEY}/`;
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
                        'Referer': 'https://server-hi-speed-iran.info/'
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
                        ctx.waitUntil(cache.put(cacheKey, response.clone()));
                    }
                } catch (err) {
                    return new Response(JSON.stringify({ error: 'Failed to fetch upstream API', details: err.message }), {
                        status: 502,
                        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
                    });
                }
            }

            return response;
        }

        // Handle Multi-Source Content Aggregator: /api/extra-sources?title=...&year=...&type=movie|serie
        if (url.pathname.startsWith('/api/extra-sources')) {
            const rawTitle = url.searchParams.get('title');
            const year = url.searchParams.get('year') || '';
            const type = url.searchParams.get('type') || 'movie';

            if (!rawTitle) {
                return new Response(JSON.stringify({ error: 'Missing title parameter' }), {
                    status: 400,
                    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' }
                });
            }

            // Edge Caching: Check cache first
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
                ctx.waitUntil(cache.put(cacheKey, resp.clone()));
                return resp;
            } catch (err) {
                return new Response(JSON.stringify({ error: 'Failed to fetch extra sources', details: err.message, dubbed: [], subbed: [], original: [], seasons: [] }), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' }
                });
            }
        }

        // Subtitle Proxy to bypass CORS: /api/sub-proxy?url=...
        if (url.pathname.startsWith('/api/sub-proxy')) {
            const targetUrl = url.searchParams.get('url');
            if (!targetUrl) {
                return new Response('Missing url parameter', { status: 400 });
            }
            try {
                const subRes = await fetch(targetUrl, {
                    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
                });
                const text = await subRes.text();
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
                const data = await fetchTmdbBackdrop(rawTitle, year, type);
                const resp = new Response(JSON.stringify(data), {
                    status: 200,
                    headers: {
                        'Content-Type': 'application/json; charset=utf-8',
                        'Access-Control-Allow-Origin': '*',
                        'Access-Control-Allow-Methods': 'GET, OPTIONS',
                        'Cache-Control': 'public, max-age=604800, s-maxage=604800'
                    }
                });
                ctx.waitUntil(cache.put(cacheKey, resp.clone()));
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
        // Serves upstream HTTP video over HTTPS with native Range seeking to eliminate Mixed Content errors
        if (url.pathname.startsWith('/api/stream')) {
            if (!isAuthorizedClientRequest(request)) {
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
                streamHeaders.set('Accept-Ranges', 'bytes');
                streamHeaders.set('Cache-Control', 'no-cache, no-store, must-revalidate');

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
                return new Response('Failed to stream media: ' + err.message, { status: 502 });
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
                    ctx.waitUntil(cache.put(cacheKey, upgradedResponse.clone()));
                    return upgradedResponse;
                }
                return cached;
            }

            try {
                const imgRes = await fetch(imgUrl, {
                    headers: {
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                        'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
                        'Referer': 'https://server-hi-speed-iran.info/'
                    }
                });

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

                ctx.waitUntil(cache.put(cacheKey, response.clone()));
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
