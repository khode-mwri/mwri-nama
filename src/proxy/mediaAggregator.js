/**
 * Multi-Source Media Aggregator
 * - F2M Content Link Scraper (Movies & Series seasons/episodes, Dubbed vs Subbed)
 * - TMDB Metadata & High-Res Backdrop Fetcher with Relevance Scoring
 */

import { cleanTitleForSearch, parseF2MQuality } from '../utils/helpers.js';

// TMDB key is provisioned as a Worker secret (`wrangler secret put TMDB_API_KEY`) and is
// read from `env` only. This repository is public: never hardcode it again.
let tmdbMissingLogged = false;

function logTmdbMissing() {
    if (tmdbMissingLogged) return;
    tmdbMissingLogged = true;
    console.error('[mediaAggregator] TMDB_API_KEY is not configured; backdrops are disabled.');
}

export async function fetchF2MSources(rawTitle, year, type = 'movie') {
    const q = cleanTitleForSearch(rawTitle);
    if (!q) return { dubbed: [], subbed: [], original: [], seasons: [] };

    let searchEndpoint = `https://f2m.fun/wp-json/wp/v2/posts?search=${encodeURIComponent(q)}&per_page=5`;
    let posts = [];
    try {
        const res = await fetch(searchEndpoint, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
        });
        if (res.ok) posts = await res.json();
    } catch(e) {}

    if (!posts || posts.length === 0) {
        try {
            const fallbackRes = await fetch(`https://film2media.cam/wp-json/wp/v2/posts?search=${encodeURIComponent(q)}&per_page=5`, {
                headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
            });
            if (fallbackRes.ok) posts = await fallbackRes.json();
        } catch(e) {}
    }

    if (!posts || posts.length === 0) return { dubbed: [], subbed: [], original: [], seasons: [] };

    const targetPost = posts[0];
    let html = '';
    try {
        const pageRes = await fetch(targetPost.link, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
        });
        if (pageRes.ok) html = await pageRes.text();
    } catch(e) {
        return { dubbed: [], subbed: [], original: [], seasons: [] };
    }

    const rawLinks = (html.match(/href="([^"]*(?:\.mkv|\.mp4)[^"]*)"/gi) || [])
        .map(h => h.replace(/href="|"/g, ''));

    if (type === 'serie') {
        const seasonsMap = new Map();
        for (const link of rawLinks) {
            const filename = link.split('/').pop() || '';
            const seMatch = filename.match(/[Ss](\d+)[Ee](\d+)/) || link.match(/\/S(\d+)\/.*[Ee](\d+)/i);
            if (!seMatch) continue;

            const sNum = parseInt(seMatch[1], 10);
            const eNum = parseInt(seMatch[2], 10);

            if (!seasonsMap.has(sNum)) seasonsMap.set(sNum, new Map());
            const epMap = seasonsMap.get(sNum);
            if (!epMap.has(eNum)) epMap.set(eNum, []);

            const isDub = link.includes('/DUB/') || link.includes('/BluDUB/') || /farsi.*dub|dubbed|دوبله/i.test(link);
            const isSub = !isDub && (link.includes('/SUB/') || /hardsub|softsub|subbed|farsi.*sub|sub|زیرنویس/i.test(link));
            const qualityLabel = parseF2MQuality(link);

            let label = qualityLabel;
            if (isDub) label += ' (دوبله فارسی)';
            else if (isSub) label += ' (زیرنویس چسبیده)';

            epMap.get(eNum).push({
                quality: label,
                url: link,
                isDubbed: isDub,
                isSubbed: isSub
            });
        }

        const seasons = [];
        const sortedSeasonNums = Array.from(seasonsMap.keys()).sort((a, b) => a - b);
        for (const sNum of sortedSeasonNums) {
            const epMap = seasonsMap.get(sNum);
            const sortedEpNums = Array.from(epMap.keys()).sort((a, b) => a - b);
            const episodes = sortedEpNums.map(eNum => ({
                title: `قسمت ${eNum}`,
                episodeNumber: eNum,
                sources: epMap.get(eNum)
            }));
            seasons.push({
                title: `فصل ${sNum}`,
                seasonNumber: sNum,
                episodes
            });
        }
        return { dubbed: [], subbed: [], original: [], seasons, sourceTitle: targetPost.title?.rendered };
    }

    const dubbed = [];
    const subbed = [];
    const original = [];

    for (const link of rawLinks) {
        const isDub = link.includes('/DUB/') || link.includes('/BluDUB/') || /farsi.*dub|dubbed|دوبله/i.test(link);
        const isSub = !isDub && (link.includes('/SUB/') || /hardsub|softsub|subbed|farsi.*sub|sub|زیرنویس/i.test(link));
        const qualityLabel = parseF2MQuality(link);

        const sourceObj = {
            quality: isDub ? `${qualityLabel} (دوبله فارسی)` : (isSub ? `${qualityLabel} (زیرنویس چسبیده)` : qualityLabel),
            url: link,
            isDubbed: isDub,
            isSubbed: isSub
        };

        if (isDub) dubbed.push(sourceObj);
        else if (isSub) subbed.push(sourceObj);
        else original.push(sourceObj);
    }

    return { dubbed, subbed, original, seasons: [], sourceTitle: targetPost.title?.rendered };
}

export function scoreTmdbCandidate(cand, query, targetYear, targetType) {
    const qNorm = query.toLowerCase().replace(/[^a-z0-9]/g, '');
    const titleNorm = (cand.title || cand.name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const origTitleNorm = (cand.original_title || cand.original_name || '').toLowerCase().replace(/[^a-z0-9]/g, '');

    let score = 0;
    // A title with only a poster is still useful: the Telegram poster chain falls
    // back to the w780 poster, and the movie page can use it as a still. Rejecting
    // it outright (as before) made those titles fall all the way back to the
    // provider's 20 KB thumbnail.
    if (!cand.backdrop_path && !cand.poster_path) return -1000;
    if (cand.backdrop_path) score += 50;
    else score += 10;

    if (titleNorm === qNorm || origTitleNorm === qNorm) {
        score += 200;
    } else if (titleNorm.startsWith(qNorm) || origTitleNorm.startsWith(qNorm)) {
        score += 80;
        const lenDiff = Math.abs(titleNorm.length - qNorm.length);
        score -= Math.min(lenDiff * 3, 60);
    } else if (titleNorm.includes(qNorm) || origTitleNorm.includes(qNorm)) {
        score += 40;
        const lenDiff = Math.abs(titleNorm.length - qNorm.length);
        score -= Math.min(lenDiff * 4, 80);
    }

    if (targetType) {
        const isSerie = targetType === 'serie' || targetType === 'tv';
        const candIsTv = cand.media_type === 'tv' || (!cand.title && !!cand.name);
        if (isSerie === candIsTv) score += 60;
        else score -= 60;
    }

    const candDate = cand.release_date || cand.first_air_date || '';
    const candYear = parseInt(candDate.substring(0, 4));
    const tYear = parseInt(targetYear);
    if (candYear && tYear) {
        const diff = Math.abs(candYear - tYear);
        if (diff === 0) score += 80;
        else if (diff === 1) score += 50;
        else if (diff === 2) score += 20;
        else if (diff > 5) score -= Math.min(diff * 5, 80);
    }

    score += Math.min(cand.vote_count || 0, 100) * 0.1;
    return score;
}

export async function fetchTmdbBackdrop(env, rawTitle, year, type) {
    const tmdbApiKey = env && env.TMDB_API_KEY;
    if (!tmdbApiKey) {
        // Posters/backdrops are cosmetic: degrade gracefully instead of failing the request.
        logTmdbMissing();
        return { backdrop: null };
    }

    let q = cleanTitleForSearch(rawTitle);
    if (!q) return { backdrop: null };

    let targetYear = year ? String(year).trim() : '';
    const yearMatch = q.match(/\b(19\d\d|20\d\d)\b/);
    if (yearMatch) {
        if (!targetYear) targetYear = yearMatch[1];
        q = q.replace(/\b(19\d\d|20\d\d)\b/g, '').replace(/[()]/g, '').trim();
    }
    if (!q) return { backdrop: null };

    const isMovie = type === 'movie';
    const isTv = type === 'serie' || type === 'tv';

    const endpoints = [];
    if (isMovie) {
        endpoints.push(`https://api.themoviedb.org/3/search/movie?api_key=${tmdbApiKey}&query=${encodeURIComponent(q)}&include_adult=false${targetYear ? `&year=${targetYear}` : ''}`);
        endpoints.push(`https://api.themoviedb.org/3/search/movie?api_key=${tmdbApiKey}&query=${encodeURIComponent(q)}&include_adult=false`);
    } else if (isTv) {
        endpoints.push(`https://api.themoviedb.org/3/search/tv?api_key=${tmdbApiKey}&query=${encodeURIComponent(q)}&include_adult=false${targetYear ? `&first_air_date_year=${targetYear}` : ''}`);
        endpoints.push(`https://api.themoviedb.org/3/search/tv?api_key=${tmdbApiKey}&query=${encodeURIComponent(q)}&include_adult=false`);
    }
    endpoints.push(`https://api.themoviedb.org/3/search/multi?api_key=${tmdbApiKey}&query=${encodeURIComponent(q)}&include_adult=false`);

    let allResults = [];
    for (const ep of endpoints) {
        try {
            const res = await fetch(ep, {
                headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
            });
            if (res.ok) {
                const data = await res.json();
                if (data.results && data.results.length > 0) {
                    allResults = data.results;
                    break;
                }
            }
        } catch (e) {}
    }

    if (allResults.length === 0) return { backdrop: null };

    const scored = allResults.map(cand => ({
        cand,
        score: scoreTmdbCandidate(cand, q, targetYear, type)
    })).filter(item => item.cand.backdrop_path || item.cand.poster_path);

    if (scored.length === 0) return { backdrop: null };

    scored.sort((a, b) => b.score - a.score);
    const target = scored[0].cand;

    return {
        backdrop: target.backdrop_path ? `https://image.tmdb.org/t/p/w1280${target.backdrop_path}` : null,
        backdrop_original: target.backdrop_path ? `https://image.tmdb.org/t/p/original${target.backdrop_path}` : null,
        poster: target.poster_path ? `https://image.tmdb.org/t/p/w780${target.poster_path}` : null,
        tmdb_id: target.id,
        title: target.title || target.name || q
    };
}
