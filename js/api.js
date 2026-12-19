// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * CinemaHub API Client
 * Seamlessly connects to upstream movie & serie database with intelligent caching and proxy support.
 */

const API_CONFIG = {
    CACHE_EXPIRY_MS: 30 * 60 * 1000 // 30 minutes cache in sessionStorage
};

/**
 * fetch() with a hard timeout. Several call sites used a bare fetch on the detail
 * page's critical path; on a filtered connection those never settle, so the page sat
 * on its spinner forever instead of showing what it already had.
 */
async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
    const controller = new AbortController();
    const timer = setTimeout(() => {
        try {
            controller.abort('timeout');
        } catch (e) { /* nothing to do */ }
    }, timeoutMs);
    try {
        return await fetch(url, { ...options, signal: options.signal || controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

class CinemaAPI {
    constructor() {
        this.memoryCache = new Map();
    }

    /**
     * Build standard endpoint for edge proxy
     */
    buildProxyUrl(endpoint, queryParams = {}) {
        let clean = endpoint.trim().replace(/^\/+|\/+$/g, '');
        let queryString = new URLSearchParams(queryParams).toString();
        const full = queryString ? `${clean}?${queryString}` : clean;
        return `/api/proxy?endpoint=${encodeURIComponent(full)}`;
    }

    /**
     * Core fetcher with Cloudflare Edge Proxy and intelligent caching
     */
    async request(endpoint, queryParams = {}, { signal, forceRefresh = false } = {}) {
        const proxyUrl = this.buildProxyUrl(endpoint, queryParams);
        const cacheKey = `cinemahub_cache_${proxyUrl}`;

        // 1. Memory & Session Storage Cache Check
        if (!forceRefresh) {
            if (this.memoryCache.has(cacheKey)) {
                return this.memoryCache.get(cacheKey);
            }
            try {
                const cachedRaw = sessionStorage.getItem(cacheKey);
                if (cachedRaw) {
                    const parsed = JSON.parse(cachedRaw);
                    if (Date.now() - parsed.timestamp < API_CONFIG.CACHE_EXPIRY_MS) {
                        this.memoryCache.set(cacheKey, parsed.data);
                        return parsed.data;
                    }
                }
            } catch (e) {
                // Storage quota exceeded or disabled, continue
            }
        }

        const targets = [
            { url: proxyUrl, timeout: 12000 },
            { url: `${proxyUrl}&retry=1`, timeout: 15000 }
        ];

        let lastError = null;
        for (const target of targets) {
            try {
                const controller = new AbortController();
                const timeoutId = setTimeout(() => controller.abort(), target.timeout);
                const fetchSignal = signal || controller.signal;

                const res = await fetch(target.url, { signal: fetchSignal });
                clearTimeout(timeoutId);
                if (!res.ok) continue;

                let data = await res.json();

                // If response comes wrapped as string or { contents: '...' }
                if (data && typeof data === 'object' && 'contents' in data) {
                    data = typeof data.contents === 'string' ? JSON.parse(data.contents) : data.contents;
                }

                if (data) {
                    // Save to caches
                    this.memoryCache.set(cacheKey, data);
                    try {
                        sessionStorage.setItem(cacheKey, JSON.stringify({ timestamp: Date.now(), data }));
                    } catch (e) {}
                    return data;
                }
            } catch (err) {
                if (err.name === 'AbortError' && signal && signal.aborted) throw err;
                lastError = err;
            }
        }

        console.error(`[CinemaAPI] All fetch attempts failed for: ${endpoint}`, lastError);
        return null;
    }

    /**
     * Get Latest Movies
     */
    async getLatestMovies(offset = 0, count = 20) {
        return await this.request(`movie/by/filtres/0/created/${offset}`, { count }) || [];
    }

    /**
     * Get Latest Series
     */
    async getLatestSeries(offset = 0, count = 20) {
        return await this.request(`serie/by/filtres/0/created/${offset}`, { count }) || [];
    }

    /**
     * Get IMDb Top 250 Movies
     */
    async getTop250(offset = 0, count = 20) {
        // Genre ID 32 is "250 برتر تاریخ" in this database
        return await this.request(`movie/by/filtres/32/imdb/${offset}`, { count }) || [];
    }

    /**
     * Get All IMDb Top 250 Movies across all pages
     */
    async getFullTop250() {
        const cacheKey = 'cinemahub_cache_full_top250_all';
        if (this.memoryCache.has(cacheKey)) {
            return this.memoryCache.get(cacheKey);
        }

        try {
            // Fetch pages 0 to 5 in parallel to retrieve the full archive
            const pages = [0, 1, 2, 3, 4, 5];
            const pageResults = await Promise.all(
                pages.map(p => this.request(`movie/by/filtres/32/imdb/${p}`))
            );

            const seen = new Set();
            const seenTitles = new Set();
            const allItems = [];
            pageResults.flat().forEach(item => {
                if (item && item.id && !seen.has(String(item.id))) {
                    const cleanTitle = (item.title || '').trim().toLowerCase().replace(/[^a-z0-9\u0600-\u06FF]/g, '');
                    if (cleanTitle && seenTitles.has(cleanTitle)) return;
                    if (cleanTitle) seenTitles.add(cleanTitle);
                    seen.add(String(item.id));
                    allItems.push(item);
                }
            });

            allItems.sort((a, b) => (parseFloat(b.imdb) || 0) - (parseFloat(a.imdb) || 0));
            this.memoryCache.set(cacheKey, allItems);
            return allItems;
        } catch (e) {
            console.error('Error fetching full top 250:', e);
            return await this.getTop250(0) || [];
        }
    }

    /**
     * Get Editor's Choice (پیشنهاد سردبیر)
     */
    async getEditorPicks(offset = 0, count = 12) {
        // Genre ID 22 is "پیشنهاد سردبیر"
        const [movies, series] = await Promise.all([
            this.request(`movie/by/filtres/22/imdb/${offset}`, { count: Math.ceil(count / 2) }),
            this.request(`serie/by/filtres/22/imdb/${offset}`, { count: Math.ceil(count / 2) })
        ]);
        const list = [...(movies || []).map(m => ({ ...m, type: 'movie' })), ...(series || []).map(s => ({ ...s, type: 'serie' }))];
        return list.sort((a, b) => (parseFloat(b.imdb) || 0) - (parseFloat(a.imdb) || 0));
    }

    /**
     * Get All Genres
     */
    async getAllGenres() {
        return await this.request('genre/all') || [];
    }

    /**
     * Filter Content by Genre
     */
    async getByGenre(type = 'movie', genreId, order = 'created', offset = 0, count = 20) {
        const endpoint = `${type}/by/filtres/${genreId}/${order}/${offset}`;
        return await this.request(endpoint, { count }) || [];
    }

    /**
     * Search movies & series
     */
    async search(query, signal) {
        const raw = String(query == null ? '' : query).trim();
        if (raw.length < 2) return [];
        // The upstream /search/<term> route splits the path on '/', so a term
        // like "AC/DC" lands on its 404 admin page (HTML, not JSON) and the
        // search looks empty. Backslashes are rejected by the edge proxy for
        // the same reason. Fold path separators into spaces before encoding.
        const cleaned = raw.replace(/[\\/]+/g, ' ').replace(/\s+/g, ' ').trim();
        if (cleaned.length < 2) return [];
        const res = await this.request(`search/${encodeURIComponent(cleaned)}`, {}, { signal, forceRefresh: true });
        return res && res.posters ? res.posters : [];
    }

    /**
     * Get Seasons and Episodes for a Serie
     */
    async getSerieSeasons(serieId) {
        return await this.request(`season/by/serie/${serieId}`) || [];
    }

    /**
     * Get Multi-Source content (Dubbed, Softsub, and Extra Episode qualities)
     */
    async getExtraSources(title, year = '', type = 'movie') {
        if (!title) return { dubbed: [], subbed: [], original: [], seasons: [] };
        try {
            const url = `/api/extra-sources?title=${encodeURIComponent(title)}&year=${encodeURIComponent(year || '')}&type=${encodeURIComponent(type || 'movie')}`;
            const res = await fetchWithTimeout(url, { headers: { 'Accept': 'application/json' } }, 8000);
            if (res.ok) {
                return await res.json();
            }
        } catch (e) {
            console.warn('Extra sources fetch failed:', e);
        }
        return { dubbed: [], subbed: [], original: [], seasons: [] };
    }

    /**
     * Get TMDB high-resolution horizontal backdrop banner
     */
    async getTmdbBackdrop(title, year = '', type = 'movie') {
        if (!title) return null;
        try {
            const url = `/api/tmdb-backdrop?title=${encodeURIComponent(title)}&year=${encodeURIComponent(year || '')}&type=${encodeURIComponent(type || 'movie')}`;
            const res = await fetchWithTimeout(url, { headers: { 'Accept': 'application/json' } }, 8000);
            if (res.ok) {
                const data = await res.json();
                return data && data.backdrop ? data : null;
            }
        } catch (e) {
            console.warn('TMDB backdrop fetch failed:', e);
        }
        return null;
    }
}

// Global instance
window.cinemaApi = new CinemaAPI();
