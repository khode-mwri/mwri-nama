/**
 * Telegram Channel Automation & Gemini AI Autopilot
 * - AI Cinema Journalism (Hollywood Breaking News Scraper & Summarizer)
 * - Daily Curated Movies & Series Recommendation
 * - 4 Automated Daily Slots (12:00, 16:00, 20:00, 22:00 Tehran Time)
 * - Automated Maintenance (Purge expired sessions & stale rate limits)
 *
 * Media quality pipeline (why it exists):
 * `sendPhoto` does NOT upload anything from the Worker: Telegram's own servers fetch
 * the `photo` URL. So the URL must be (a) public, (b) fast from Telegram's datacenters
 * and (c) actually a large JPEG/PNG. The old code passed the content provider's cached
 * thumbnail (`…/uploads/cache/poster_…`), which Telegram downloaded from a slow
 * Iran-side host and then rendered as a small, soft image. Every photo now goes through
 * `resolveBestPhoto()`: TMDB backdrop w1280 → TMDB poster w780 → provider image/cover →
 * og:image → text-only, and each candidate is HEAD/GET probed (content type + size)
 * before it is used. See `PHOTO_ACCEPTED_TYPES` / `PHOTO_MAX_BYTES` for the exact rules.
 */

import { ensureD1, acquireLock, releaseLock } from '../db/index.js';
import { purgeExpiredSessions } from '../auth/session.js';
import { purgeStaleRateLimits } from '../auth/rateLimiter.js';
import { fetchTmdbBackdrop } from '../proxy/mediaAggregator.js';

// Public channel handle (not a secret).
export const TELEGRAM_CHAT_ID = '@Mwriflix';
export const GEMINI_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];
export const TELEGRAM_API_BASE = 'https://api.telegram.org';

// All credentials and the upstream content host are Worker secrets read from `env` only
// (`wrangler secret put NAME`): TELEGRAM_BOT_TOKEN, GEMINI_API_KEY, UPSTREAM_API_KEY,
// UPSTREAM_API_BASE. This repository is public: never hardcode them again.
const missingConfigLogged = new Set();

function logMissingConfig(name) {
    if (missingConfigLogged.has(name)) return;
    missingConfigLogged.add(name);
    console.error(`[telegram] ${name} is not configured; the related automation is disabled.`);
}

const BOLLYWOOD_REGEX = /\b(bollywood|hindi|tollywood|kollywood|mollywood|sandalwood|mumbai|shah rukh khan|salman khan|aamir khan|deepika padukone|ranveer singh|ranbir kapoor|alia bhatt|akshay kumar|hrithik roshan|priyanka chopra|karan johar|pan-india)\b/i;

export async function callGemini(prompt, env = {}, maxTokens = 1000) {
    const key = env && env.GEMINI_API_KEY;
    if (!key) {
        logMissingConfig('GEMINI_API_KEY');
        throw new Error('سرویس هوش مصنوعی پیکربندی نشده است.');
    }
    for (const model of GEMINI_MODELS) {
        try {
            const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
            const res = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    contents: [{ parts: [{ text: prompt }] }],
                    generationConfig: {
                        temperature: 0.7,
                        maxOutputTokens: maxTokens
                    }
                })
            });
            if (res.ok) {
                const data = await res.json();
                const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
                if (text && text.trim()) return text.trim();
            }
        } catch (e) {
            console.warn(`[Gemini] model ${model} error:`, e.message);
        }
    }
    throw new Error('All Gemini models failed to generate content');
}

/**
 * Read `og:image` (or `twitter:image`) from an article page.
 *
 * Hardened for the photo pipeline:
 *  - time-boxed (a slow news site must never stall a dispatch),
 *  - HTML-entity decoded and made absolute (`//cdn…`, `/img…`) — a relative
 *    `content=` value used to be handed to Telegram verbatim and rejected,
 *  - `data:` / `about:blank` / obvious lazy-load placeholders are dropped instead
 *    of being returned as if they were a real image.
 */
async function extractOgImage(pageUrl, timeoutMs = 6000) {
    if (!pageUrl) return null;
    let html = '';
    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort('og:image timeout'), timeoutMs);
        try {
            const res = await fetch(pageUrl, {
                headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36' },
                signal: controller.signal,
                redirect: 'follow'
            });
            if (!res || !res.ok) return null;
            const type = (res.headers.get('content-type') || '').toLowerCase();
            if (type && !type.includes('html')) return null;
            html = await res.text();
        } finally {
            clearTimeout(timer);
        }
    } catch (e) {
        return null;
    }

    const patterns = [
        /<meta[^>]+property=["']og:image:secure_url["'][^>]*content=["']([^"']+)["']/i,
        /<meta[^>]+content=["']([^"']+)["'][^>]*property=["']og:image:secure_url["']/i,
        /<meta[^>]+property=["']og:image["'][^>]*content=["']([^"']+)["']/i,
        /<meta[^>]+content=["']([^"']+)["'][^>]*property=["']og:image["']/i,
        /<meta[^>]+name=["']twitter:image["'][^>]*content=["']([^"']+)["']/i,
        /<meta[^>]+content=["']([^"']+)["'][^>]*name=["']twitter:image["']/i
    ];

    for (const pattern of patterns) {
        const match = html.match(pattern);
        if (!match || !match[1]) continue;
        const decoded = decodeHtmlEntities(match[1].trim());
        if (!decoded || /^data:/i.test(decoded) || isPlaceholderImageUrl(decoded)) continue;
        try {
            const absolute = new URL(decoded, pageUrl).toString();
            if (/^https?:/i.test(absolute)) return absolute;
        } catch (e) {}
    }
    return null;
}

/* ========================================================================== */
/* Caption text: escaping, word-boundary trimming, 1024-char safe clamping     */
/* ========================================================================== */

// Telegram's caption limit for sendPhoto/sendVideo is 1024 characters; sendMessage is 4096.
export const CAPTION_LIMIT = 1024;
export const MESSAGE_LIMIT = 4096;

/**
 * Escape a value interpolated into a `parse_mode: 'HTML'` caption.
 * Telegram only requires `&`, `<` and `>`; quotes are left alone so the caption
 * budget is not spent on `&quot;` (Telegram would render it as `"` anyway).
 */
export function escapeHtml(value) {
    if (value === null || value === undefined) return '';
    return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Decode the handful of entities that appear inside `content=` attributes. */
function decodeHtmlEntities(value) {
    return String(value ?? '')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#0?39;|&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>');
}

/** Collapse whitespace runs into one space and trim (ZWNJ is preserved). */
export function normalizeSpace(value) {
    return String(value ?? '').replace(/[\s]+/g, ' ').trim();
}

/** Remove every HTML tag — used on model output before it is re-escaped. */
export function stripHtml(value) {
    return normalizeSpace(String(value ?? '').replace(/<[^>]*>/g, ' '));
}

/**
 * Turn model output into caption-safe prose: no tags, no URLs, no hashtags/mentions
 * (the caption templates add their own), single-spaced.
 */
export function sanitizeProse(value) {
    const text = stripHtml(value)
        .replace(/https?:\/\/\S+/gi, ' ')
        .replace(/(^|\s)[@#][\w\u0600-\u06FF_]+/gu, ' ');
    return normalizeSpace(text);
}

/**
 * Trim `value` to at most `max` characters without cutting a word in half.
 * The ellipsis is included in the budget.
 */
export function trimAtWordBoundary(value, max) {
    const text = normalizeSpace(value);
    if (!text) return '';
    if (text.length <= max) return text;
    const budget = Math.max(1, max - 1);
    const slice = text.slice(0, budget);
    const lastGap = slice.search(/\s+\S*$/u);
    let cut = lastGap > 0 ? lastGap : budget;
    cut = Math.max(1, cut);
    const trimmed = slice.slice(0, cut).replace(/[\s,،.;:؛!?…\-]+$/u, '');
    return `${trimmed}…`;
}

/**
 * Clamp an HTML caption to `max` characters **without breaking tags**.
 *
 * Telegram counts the *raw* caption string (tags included) and rejects a caption
 * over the limit; it also rejects malformed HTML. Naively slicing at 1000 chars can
 * therefore cut `<b>` in half or leave a `<blockquote>` open. This walks the string,
 * tracks the open-tag stack, backs the cut off to a safe point (never inside a tag,
 * never inside an HTML entity, never inside a surrogate pair, preferably at a word
 * boundary) and re-closes every tag that is still open at the cut point, so the final
 * string is both well-formed and `<= max`.
 */
export function clampHtml(html, max = CAPTION_LIMIT) {
    const src = String(html ?? '');
    if (max <= 1) return '';
    if (src.length <= max) return src;

    const tagTokens = [];
    const parts = [];
    let last = 0;
    const tagRe = /<\/?([a-zA-Z][a-zA-Z0-9-]*)[^>]*>/g;
    for (const match of src.matchAll(tagRe)) {
        if (match.index > last) {
            parts.push({ tag: null, start: last, end: match.index });
            tagTokens.push(parts[parts.length - 1]);
        }
        const token = {
            tag: match[1].toLowerCase(),
            start: match.index,
            end: match.index + match[0].length,
            closing: match[0].startsWith('</')
        };
        parts.push(token);
        tagTokens.push(token);
        last = match.index + match[0].length;
    }
    if (last < src.length) {
        const token = { tag: null, start: last, end: src.length };
        parts.push(token);
        tagTokens.push(token);
    }

    const openStackAt = (cut) => {
        const stack = [];
        for (const token of tagTokens) {
            if (token.tag === null) continue;
            if (token.start >= cut) break;
            if (token.closing) {
                const index = stack.lastIndexOf(token.tag);
                if (index >= 0) stack.length = index;
            } else if (!token.tag.endsWith('/')) {
                stack.push(token.tag);
            }
        }
        return stack;
    };
    const closersLength = (stack) => stack.reduce((total, name) => total + name.length + 3, 0);

    let cut = src.length;
    for (let guard = 0; guard < 32; guard += 1) {
        const stack = openStackAt(cut);
        const overflow = cut + closersLength(stack) + 1 - max;
        if (overflow <= 0) break;

        let next = cut - overflow;
        const insideTag = tagTokens.find((token) => token.tag !== null && token.start < next && next < token.end);
        if (insideTag) next = insideTag.start;

        const head = src.slice(0, next);
        const lastGap = head.search(/\s+\S*$/u);
        if (lastGap > 0 && next - lastGap < 40) next = lastGap;

        const amp = head.lastIndexOf('&');
        if (amp >= 0 && head.indexOf(';', amp) === -1 && next > amp) next = amp;

        // The word-boundary / entity back-offs above may land inside a tag again
        // (e.g. `<blockquote expandable>` contains a space), so re-check.
        const insideAfterBackOff = tagTokens.find((token) => token.tag !== null && token.start < next && next < token.end);
        if (insideAfterBackOff) next = insideAfterBackOff.start;

        // Never split a surrogate pair (emoji) in half.
        if (next > 0 && next < src.length) {
            const code = src.charCodeAt(next - 1);
            if (code >= 0xd800 && code <= 0xdbff) next -= 1;
        }

        next = Math.max(0, Math.min(next, cut - 1));
        cut = next;
        if (cut <= 0) return '';
    }

    const stack = openStackAt(cut);
    let out = src.slice(0, cut).replace(/[\s,،.;:؛]+$/u, '');
    out += '…';
    for (let index = stack.length - 1; index >= 0; index -= 1) out += `</${stack[index]}>`;
    return out;
}

/** `Some Title!` → `Some_Title` for a Telegram hashtag. */
function hashtagToken(value) {
    return normalizeSpace(value)
        .replace(/[^\p{L}\p{N}_\s-]/gu, '')
        .replace(/[\s-]+/g, '_')
        .replace(/^_+|_+$/g, '');
}

/**
 * The provider description is a one-line field sheet (`نام فارسی: … | ژانر: … | …`),
 * so extracted labels keep a trailing `|`, `-` or `،`. Strip those separators from both
 * ends, otherwise the caption reads «رستگاری در شاوشنک | (1994)».
 */
function cleanLabel(value) {
    return normalizeSpace(value)
        .replace(/^[|\/\\\s،:;•\-–—]+/u, '')
        .replace(/[|\/\\\s،:;•\-–—]+$/u, '');
}

/** Latin digits → Persian digits (used for ranks: «رتبه ۱ از ۲۵۰»). */
export function toPersianDigits(value) {
    return String(value ?? '').replace(/[0-9]/g, (digit) => '۰۱۲۳۴۵۶۷۸۹'[Number(digit)]);
}

/**
 * Build the movie/series caption.
 *
 * Every interpolated value is escaped here — the template itself is the only source
 * of HTML. Layout: title (Persian + original), year, IMDb + genre, rank line, an
 * expandable 2–3 line plot blockquote, crew/audio line, hashtags, channel id.
 */
export function buildMovieCaption(fields = {}) {
    const persianTitle = cleanLabel(fields.persianTitle);
    const originalTitle = cleanLabel(fields.originalTitle);
    const title = persianTitle || originalTitle || 'پیشنهاد ویژه';
    const year = cleanLabel(fields.year);
    const imdb = cleanLabel(fields.imdb);
    const genres = cleanLabel(fields.genres);
    const kind = cleanLabel(fields.kind) || 'فیلم سینمایی';
    const director = cleanLabel(fields.director);
    const stars = cleanLabel(fields.stars);
    const audio = cleanLabel(fields.audio);
    const rank = cleanLabel(fields.rank);
    const plot = trimAtWordBoundary(sanitizeProse(fields.plot), 300);

    const lines = [];
    lines.push(`🎬 <b>${escapeHtml(title)}</b>${year ? ` (${escapeHtml(year)})` : ''}`);
    if (originalTitle && originalTitle !== title) lines.push(`🔤 ${escapeHtml(originalTitle)}`);

    const meta = [];
    if (imdb) meta.push(`⭐️ <b>IMDb ${escapeHtml(imdb)}</b>/10`);
    if (genres) meta.push(`🎭 ${escapeHtml(genres)}`);
    meta.push(`🎞️ ${escapeHtml(kind)}`);
    lines.push(meta.join(' • '));

    if (rank) lines.push(`🏆 ${escapeHtml(rank)}`);
    if (plot) lines.push(`<blockquote expandable>📝 <b>خلاصه داستان:</b>\n${escapeHtml(plot)}</blockquote>`);

    const crew = [];
    if (director) crew.push(`🎬 کارگردان: ${escapeHtml(director)}`);
    if (stars && stars.length <= 70) crew.push(`👥 ${escapeHtml(stars)}`);
    if (audio) crew.push(`🔊 ${escapeHtml(audio)}`);
    if (crew.length) lines.push(crew.join(' • '));

    const tags = [];
    const persianTag = hashtagToken(title);
    if (persianTag) tags.push(`#${persianTag}`);
    const englishTag = originalTitle.replace(/[^A-Za-z0-9]/g, '');
    if (englishTag && englishTag.toLowerCase() !== persianTag.toLowerCase()) tags.push(`#${englishTag}`);
    tags.push(kind.includes('سریال') ? '#پیشنهاد_سریال' : '#پیشنهاد_فیلم');
    if (rank) tags.push('#شاهکار_سینما');
    tags.push('#Mwriflix');
    lines.push(`▫️ ${tags.join(' ')}`);
    lines.push('🆔 @Mwriflix • مرجع فیلم و سریال بدون سانسور');

    return clampHtml(lines.join('\n'), CAPTION_LIMIT);
}

/**
 * Build the news caption: headline + 2–3 line summary + source + hashtag.
 * Same escaping rules as the movie template.
 */
export function buildNewsCaption(fields = {}) {
    const headline = trimAtWordBoundary(sanitizeProse(fields.headline), 110);
    const summary = trimAtWordBoundary(sanitizeProse(fields.summary), 380);
    const source = normalizeSpace(fields.source);

    const lines = [];
    lines.push(`🔥 <b>${escapeHtml(headline || 'خبر تازه سینما')}</b>`);
    if (summary) lines.push('', escapeHtml(summary));
    if (source) lines.push('', `📡 منبع: ${escapeHtml(source)}`);
    lines.push('▫️ #اخبار_سینما #هالیوود #Mwriflix');
    lines.push('🆔 @Mwriflix • مرجع فیلم و سریال بدون سانسور');

    return clampHtml(lines.join('\n'), CAPTION_LIMIT);
}

/* ========================================================================== */
/* Photo pipeline: quality gate, probe cache, resolution chain                 */
/* ========================================================================== */

// Telegram accepts JPEG/PNG for sendPhoto. WebP is rejected, GIF is silently
// converted to MP4 (losing quality), so both are refused here.
export const PHOTO_ACCEPTED_TYPES = new Set(['image/jpeg', 'image/png', 'image/jpg']);
export const PHOTO_MAX_BYTES = 10 * 1024 * 1024;
// Anything under 1 KB is a 1x1 pixel, a spacer or a lazy-load stub — never artwork.
export const PHOTO_MIN_BYTES = 1024;
export const PHOTO_PROBE_TIMEOUT_MS = 4000;
const PHOTO_PROBE_TTL_MS = 6 * 60 * 60 * 1000;
const PHOTO_MEMO_MAX_ENTRIES = 200;
const PHOTO_PROBE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/**
 * Probe results are cached in-process (per isolate) and, where available, in
 * `caches.default`. There is deliberately no KV binding and no new D1 table for this:
 * `wrangler.json` binds only `DB` (D1) and `ASSETS`, and adding a table would need a
 * migration. A 6-hour TTL is enough — image URLs for a given title never change.
 */
const PHOTO_PROBE_MEMO = new Map();

export function resetPhotoProbeCache() {
    PHOTO_PROBE_MEMO.clear();
}

function photoCacheKey(url) {
    // Synthetic key: never fetched from the network, only used as the Cache API key.
    return `https://mwri.app/__tg-photo-probe?u=${encodeURIComponent(url)}`;
}

async function readProbeCache(url) {
    const memo = PHOTO_PROBE_MEMO.get(url);
    if (memo && Date.now() - memo.at < PHOTO_PROBE_TTL_MS) return memo.result;
    try {
        if (typeof caches === 'undefined' || !caches || !caches.default) return null;
        const hit = await caches.default.match(new Request(photoCacheKey(url)));
        if (!hit) return null;
        const data = await hit.json();
        if (!data || typeof data !== 'object' || typeof data.ok !== 'boolean') return null;
        PHOTO_PROBE_MEMO.set(url, { at: Date.now(), result: data });
        return data;
    } catch (e) {
        return null;
    }
}

async function writeProbeCache(url, result) {
    if (PHOTO_PROBE_MEMO.size >= PHOTO_MEMO_MAX_ENTRIES) {
        const oldest = PHOTO_PROBE_MEMO.keys().next();
        if (!oldest.done) PHOTO_PROBE_MEMO.delete(oldest.value);
    }
    PHOTO_PROBE_MEMO.set(url, { at: Date.now(), result });
    try {
        if (typeof caches === 'undefined' || !caches || !caches.default) return;
        await caches.default.put(
            new Request(photoCacheKey(url)),
            new Response(JSON.stringify(result), {
                headers: { 'content-type': 'application/json', 'cache-control': 'max-age=21600' }
            })
        );
    } catch (e) {
        // Cache API is best-effort only.
    }
}

/** `…/poster_thumb/x.webp` — Telegram refuses WebP for sendPhoto. */
function hasWebpExtension(url) {
    try {
        return new URL(url).pathname.toLowerCase().endsWith('.webp');
    } catch (e) {
        return /\.webp(?:$|[?#])/i.test(String(url));
    }
}

/**
 * Lazy-load placeholders, 1×1 pixels and spacers are common in `og:image` tags.
 * They are not real artwork, so they are rejected before Telegram sees them.
 */
export function isPlaceholderImageUrl(url) {
    const text = String(url ?? '');
    if (/^data:/i.test(text)) return true;
    return /(?:^|[/._-])(?:placeholder|placehold|spacer|blank|transparent|pixel|1x1|lazy|loading|no[-_]?image|default[-_]?thumb)(?:[/._-]|$)/i.test(text);
}

async function fetchTimed(url, init, timeoutMs) {
    const controller = new AbortController();
    let timer = null;
    const timeout = new Promise((resolve) => {
        timer = setTimeout(() => {
            try { controller.abort('timeout'); } catch (e) {}
            resolve(null);
        }, timeoutMs);
    });
    try {
        const work = fetch(url, { ...init, signal: controller.signal, redirect: 'follow' }).catch(() => null);
        return await Promise.race([work, timeout]);
    } finally {
        clearTimeout(timer);
    }
}

async function probeCandidateOnce(url) {
    const reject = (reason) => ({ ok: false, reason });

    if (!/^https?:\/\//i.test(String(url ?? ''))) return reject('not-http');
    if (hasWebpExtension(url)) return reject('webp-extension');
    if (isPlaceholderImageUrl(url)) return reject('placeholder');

    let response = await fetchTimed(url, {
        method: 'HEAD',
        headers: { 'User-Agent': PHOTO_PROBE_UA, Accept: 'image/jpeg,image/png,*/*;q=0.5' }
    }, PHOTO_PROBE_TIMEOUT_MS);
    let ranged = false;

    // Some CDNs do not implement HEAD (400/403/405/501) or answer it with no content
    // type; only then is a 2 KB ranged GET worth the round-trip. A real 404/410 on the
    // HEAD is a genuine miss and is rejected without a second request.
    const headStatus = response ? response.status : 0;
    const headHasType = !!(response && response.headers.get('content-type'));
    const getFallbackStatuses = new Set([0, 400, 403, 405, 501]);
    const shouldRetryWithGet = getFallbackStatuses.has(headStatus) || (response && response.ok && !headHasType);
    if (shouldRetryWithGet) {
        response = await fetchTimed(url, {
            method: 'GET',
            headers: { 'User-Agent': PHOTO_PROBE_UA, Accept: 'image/jpeg,image/png,*/*;q=0.5', Range: 'bytes=0-2047' }
        }, PHOTO_PROBE_TIMEOUT_MS);
        ranged = true;
    }

    if (!response) return reject('probe-unreachable');
    if (!response.ok) return reject(`http-${response.status}`);

    const contentType = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!contentType) return reject('no-content-type');
    if (!PHOTO_ACCEPTED_TYPES.has(contentType)) return reject(`content-type:${contentType}`);

    // A 206 partial response does not report the real length, so the size gate only
    // applies when the response covers the whole object.
    const rawLength = response.headers.get('content-length');
    let bytes = null;
    if (rawLength !== null && rawLength !== undefined && rawLength !== '') {
        const parsed = Number(rawLength);
        if (!Number.isFinite(parsed) || parsed < 0) return reject(`length-invalid:${rawLength}`);
        if (parsed === 0) return reject('length-zero');
        if (parsed > PHOTO_MAX_BYTES) return reject(`too-large:${parsed}`);
        // A real poster/backdrop is >= tens of KB; a 1x1 pixel or spacer is a few hundred bytes.
        if (!ranged && parsed < PHOTO_MIN_BYTES) return reject(`too-small:${parsed}`);
        bytes = parsed;
    }
    if (ranged && response.status !== 206 && bytes !== null && bytes > PHOTO_MAX_BYTES) {
        return reject(`too-large:${bytes}`);
    }
    if (ranged && response.status === 206) bytes = null;

    try {
        if (response.body && typeof response.body.cancel === 'function') await response.body.cancel();
    } catch (e) {}

    return { ok: true, contentType, bytes, status: response.status, ranged };
}

/** Probe one URL against the quality gate, with in-isolate + edge caching. */
export async function probePhotoUrl(url) {
    const cached = await readProbeCache(url);
    if (cached) return cached;
    let result;
    try {
        result = await probeCandidateOnce(url);
    } catch (e) {
        result = { ok: false, reason: `probe-error:${(e && e.name) || 'error'}` };
    }
    await writeProbeCache(url, result);
    return result;
}

/**
 * Walk a candidate list best-first and return the first URL that passes the gate.
 * Never throws: on total failure it returns `{ url: null, attempts }` and the caller
 * posts text-only.
 */
export async function resolveBestPhoto(candidates = [], options = {}) {
    const deadline = options.deadline || (Date.now() + 20000);
    const attempts = [];

    for (const candidate of candidates) {
        if (!candidate || !candidate.url) continue;
        const source = candidate.source || 'unknown';
        if (Date.now() > deadline) {
            attempts.push({ source, url: candidate.url, ok: false, reason: 'deadline' });
            continue;
        }
        const probe = await probePhotoUrl(candidate.url);
        attempts.push({
            source,
            url: candidate.url,
            ok: probe.ok === true,
            reason: probe.reason || null,
            contentType: probe.contentType || null,
            bytes: probe.bytes ?? null
        });
        if (probe.ok) {
            return { url: candidate.url, source, contentType: probe.contentType || null, bytes: probe.bytes ?? null, attempts };
        }
    }
    return { url: null, source: null, attempts };
}

/**
 * Movie/series chain — best first, every step verified:
 *   1. TMDB backdrop w1280 (16:9, cinematic — the look the channel wants)
 *   2. TMDB poster w780 (portrait, used when no backdrop exists)
 *   3. provider `image` / `cover` / `poster` (cached thumbnails: last resort only)
 *   4. `og:image` of the provider page, when the payload links to one
 *   5. text-only post (no photo)
 */
export async function resolveMoviePhoto(env, item, type = 'movie', options = {}) {
    const candidates = [];
    let tmdb = null;
    try {
        tmdb = await fetchTmdbBackdrop(env, item && item.title, item && item.year, type === 'movie' ? 'movie' : 'serie');
    } catch (e) {
        tmdb = null;
    }
    if (tmdb && tmdb.backdrop) candidates.push({ source: 'tmdb_backdrop_w1280', url: tmdb.backdrop });
    if (tmdb && tmdb.poster) candidates.push({ source: 'tmdb_poster_w780', url: tmdb.poster });

    for (const field of ['image', 'cover', 'poster']) {
        if (item && typeof item[field] === 'string' && item[field]) {
            candidates.push({ source: `provider_${field}`, url: item[field] });
        }
    }

    const pageUrl = item && (item.link || item.page_url || item.url);
    if (pageUrl && /^https?:\/\//i.test(pageUrl)) {
        const og = await extractOgImage(pageUrl);
        if (og) candidates.push({ source: 'og_image', url: og });
    }

    return resolveBestPhoto(candidates, options);
}

/**
 * News chain: RSS `media:content`/enclosure → article `og:image` → text-only.
 * Both steps are probed, which kills the 1×1 / lazy placeholder problem.
 */
export async function resolveNewsPhoto(item, options = {}) {
    const candidates = [];
    if (item && item.imageUrl) candidates.push({ source: 'rss_media', url: item.imageUrl });
    const og = item && item.link ? await extractOgImage(item.link) : null;
    if (og && (!item.imageUrl || og !== item.imageUrl)) candidates.push({ source: 'og_image', url: og });
    return resolveBestPhoto(candidates, options);
}

/* ========================================================================== */
/* Telegram API: retry/backoff, HTML→text fallback, one structured log line     */
/* ========================================================================== */

const TG_MAX_ATTEMPTS = 3;
const TG_MAX_RETRY_WAIT_MS = 30000;

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** One-line error text: no bot token, no URLs, no newlines, capped. */
function summarizeTelegramError(value) {
    let text = String(value ?? '').replace(/\s+/g, ' ').trim();
    text = text.replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot<redacted>');
    text = text.replace(/https?:\/\/\S+/gi, '<url>');
    return text.length > 140 ? `${text.slice(0, 140)}…` : text;
}

function hostOf(url) {
    try {
        return new URL(url).host;
    } catch (e) {
        return 'invalid-url';
    }
}

/**
 * A single structured log line per Telegram attempt. Never the token, never the
 * caption body — only lengths, hosts, codes and a short error description.
 */
function logTelegramAttempt(entry) {
    const fields = Object.entries(entry)
        .filter(([, value]) => value !== undefined && value !== null && value !== '')
        .map(([key, value]) => `${key}=${value}`);
    console.log(`[telegram] ${fields.join(' ')}`);
}

/**
 * POST to the Bot API with 429/`retry_after` handling and one cheap retry on 5xx or
 * a transport error. Returns `{ ok, data, code, description, attempts, method }` and
 * never throws.
 */
export async function callTelegramApi(botToken, method, payload, meta = {}) {
    const url = `${TELEGRAM_API_BASE}/bot${botToken}/${method}`;
    let attempt = 0;

    while (attempt < TG_MAX_ATTEMPTS) {
        attempt += 1;
        const startedAt = Date.now();
        let response = null;
        let data = null;
        let transportError = null;

        try {
            response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            data = await response.json().catch(() => null);
        } catch (e) {
            transportError = e;
        }

        const ok = !!(data && data.ok);
        const code = (data && (data.error_code || (data.ok === false ? 400 : 0))) || (response && response.status) || 0;
        const retryAfter = Number((data && data.parameters && data.parameters.retry_after) ?? (data && data.retry_after) ?? 0);

        logTelegramAttempt({
            ...meta,
            method,
            attempt,
            ok,
            code: code || '-',
            ms: Date.now() - startedAt,
            retry_after: code === 429 && retryAfter ? retryAfter : undefined,
            desc: ok ? undefined : summarizeTelegramError((data && data.description) || (transportError && transportError.message) || 'transport error')
        });

        if (ok) return { ok: true, data, method, attempts: attempt };

        if (code === 429 && attempt < TG_MAX_ATTEMPTS) {
            const waitMs = Math.min(Math.max(retryAfter, 1) * 1000, TG_MAX_RETRY_WAIT_MS);
            await sleep(waitMs);
            continue;
        }
        if ((transportError || code >= 500) && attempt < TG_MAX_ATTEMPTS) {
            await sleep(400 * attempt);
            continue;
        }
        return {
            ok: false,
            data,
            method,
            code,
            description: (data && data.description) || (transportError && transportError.message) || 'telegram request failed',
            attempts: attempt
        };
    }

    return { ok: false, code: 0, description: 'telegram retries exhausted', attempts: attempt, method };
}

function stripReplyMarkup(payload) {
    const copy = { ...payload };
    delete copy.reply_markup;
    return copy;
}

/**
 * Send one post.
 *
 * - with a photo: `sendPhoto`.
 * - on a Telegram 400 (bad HTML entity, photo URL rejected, caption too long) it
 *   retries ONCE as a text-only `sendMessage`; if the HTML itself is the problem it
 *   retries a second time WITHOUT `parse_mode` and with the tags stripped, so the
 *   content still reaches the channel instead of being lost.
 * - never throws; returns `{ ok, sentAs, messageId, ... }`.
 */
export async function sendTelegramPost(options = {}) {
    const botToken = options.botToken;
    const caption = options.caption || '';
    const photoUrl = options.photoUrl || null;
    const meta = options.meta || {};
    const replyMarkup = options.replyMarkup || null;
    const disableNotification = options.disableNotification === true;

    if (!botToken) return { ok: false, sentAs: 'none', description: 'bot token missing' };

    if (photoUrl) {
        const photoPayload = {
            chat_id: TELEGRAM_CHAT_ID,
            photo: photoUrl,
            caption,
            parse_mode: 'HTML'
        };
        if (replyMarkup) photoPayload.reply_markup = replyMarkup;
        if (disableNotification) photoPayload.disable_notification = true;

        const photoAttempt = await callTelegramApi(botToken, 'sendPhoto', photoPayload, { ...meta, photo_host: hostOf(photoUrl), caption_len: caption.length });
        if (photoAttempt.ok) {
            return {
                ok: true,
                sentAs: 'photo',
                messageId: photoAttempt.data && photoAttempt.data.result && photoAttempt.data.result.message_id,
                result: photoAttempt.data && photoAttempt.data.result,
                attempts: photoAttempt.attempts
            };
        }
        if (photoAttempt.code !== 400) return { ok: false, sentAs: 'photo_failed', code: photoAttempt.code, description: photoAttempt.description };

        // 400: the photo or the entities were refused → text-only fallback.
        const textPayload = { chat_id: TELEGRAM_CHAT_ID, text: caption, parse_mode: 'HTML' };
        if (replyMarkup) textPayload.reply_markup = replyMarkup;
        if (disableNotification) textPayload.disable_notification = true;

        const textAttempt = await callTelegramApi(botToken, 'sendMessage', textPayload, { ...meta, fallback: 'text_only', caption_len: caption.length });
        if (textAttempt.ok) {
            return {
                ok: true,
                sentAs: 'text_after_photo_failure',
                messageId: textAttempt.data && textAttempt.data.result && textAttempt.data.result.message_id,
                result: textAttempt.data && textAttempt.data.result,
                attempts: photoAttempt.attempts + textAttempt.attempts
            };
        }
        if (textAttempt.code !== 400) return { ok: false, sentAs: 'text_failed', code: textAttempt.code, description: textAttempt.description };

        const plainPayload = stripReplyMarkup({ chat_id: TELEGRAM_CHAT_ID, text: stripHtml(caption) });
        if (replyMarkup) plainPayload.reply_markup = replyMarkup;
        if (disableNotification) plainPayload.disable_notification = true;
        const plainAttempt = await callTelegramApi(botToken, 'sendMessage', plainPayload, { ...meta, fallback: 'plain_text', caption_len: caption.length });
        if (plainAttempt.ok) {
            return {
                ok: true,
                sentAs: 'plain_text',
                messageId: plainAttempt.data && plainAttempt.data.result && plainAttempt.data.result.message_id,
                result: plainAttempt.data && plainAttempt.data.result,
                attempts: photoAttempt.attempts + textAttempt.attempts + plainAttempt.attempts
            };
        }
        return { ok: false, sentAs: 'plain_failed', code: plainAttempt.code, description: plainAttempt.description };
    }

    const textPayload = { chat_id: TELEGRAM_CHAT_ID, text: caption, parse_mode: 'HTML' };
    if (replyMarkup) textPayload.reply_markup = replyMarkup;
    if (disableNotification) textPayload.disable_notification = true;

    const textAttempt = await callTelegramApi(botToken, 'sendMessage', textPayload, { ...meta, caption_len: caption.length });
    if (textAttempt.ok) {
        return {
            ok: true,
            sentAs: 'text',
            messageId: textAttempt.data && textAttempt.data.result && textAttempt.data.result.message_id,
            result: textAttempt.data && textAttempt.data.result,
            attempts: textAttempt.attempts
        };
    }
    if (textAttempt.code !== 400) return { ok: false, sentAs: 'text_failed', code: textAttempt.code, description: textAttempt.description };

    const plainPayload = { chat_id: TELEGRAM_CHAT_ID, text: stripHtml(caption) };
    if (replyMarkup) plainPayload.reply_markup = replyMarkup;
    if (disableNotification) plainPayload.disable_notification = true;
    const plainAttempt = await callTelegramApi(botToken, 'sendMessage', plainPayload, { ...meta, fallback: 'plain_text', caption_len: caption.length });
    if (plainAttempt.ok) {
        return {
            ok: true,
            sentAs: 'plain_text',
            messageId: plainAttempt.data && plainAttempt.data.result && plainAttempt.data.result.message_id,
            result: plainAttempt.data && plainAttempt.data.result,
            attempts: textAttempt.attempts + plainAttempt.attempts
        };
    }
    return { ok: false, sentAs: 'plain_failed', code: plainAttempt.code, description: plainAttempt.description };
}

/** `TELEGRAM_DRY_RUN=1` (Worker secret/var) or an explicit `{ dryRun: true }` option. */
function isDryRun(env, options) {
    if (options && options.dryRun === true) return true;
    return !!env && String(env.TELEGRAM_DRY_RUN) === '1';
}

/**
 * Pull the plot paragraph out of the provider's description blob.
 * The description is a field sheet ("نام فارسی: … ژانر: … خلاصه داستان: …"), so the
 * plot has to be isolated before it can be used as a caption paragraph.
 */
export function extractPlotFromDescription(description) {
    let text = String(description ?? '');
    const labelled = text.match(/(?:خلاصه\s*(?:داستان|فیلم)?|داستان\s*(?:فیلم|سریال))\s*[:\-–]\s*([\s\S]+)/i);
    if (labelled && labelled[1]) text = labelled[1];
    text = text.replace(/\n\s*(?:ژانر|کارگردان|کارگردانان|سازنده|سازندگان|ستارگان|بازیگران|فرمت|کیفیت|حجم|زبان|رده\s*سن[یي]|محصول|تاریخ|پخش|شبکه|وضعیت|امتیاز)\b[\s\S]*$/i, '');
    return normalizeSpace(stripHtml(text));
}

async function fetchHollywoodNewsFeeds() {
    const feeds = [
        { name: 'Deadline', url: 'https://deadline.com/feed/' },
        { name: 'Variety', url: 'https://variety.com/feed/' },
        { name: 'The Hollywood Reporter', url: 'https://www.hollywoodreporter.com/feed/' },
        { name: 'IndieWire', url: 'https://www.indiewire.com/feed/' }
    ];

    const results = await Promise.allSettled(feeds.map(async f => {
        const res = await fetch(f.url, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36' },
            signal: AbortSignal.timeout(6000)
        });
        if (!res.ok) return [];
        const xml = await res.text();
        const rawItems = xml.split('<item>').slice(1, 25);
        const feedItems = [];

        for (const raw of rawItems) {
            const titleMatch = raw.match(/<title><!\[CDATA\[(.*?)\]\]><\/title>/s) || raw.match(/<title>(.*?)<\/title>/s);
            const linkMatch = raw.match(/<link>(.*?)<\/link>/s);
            const pubMatch = raw.match(/<pubDate>(.*?)<\/pubDate>/s) || raw.match(/<dc:date>(.*?)<\/dc:date>/s);
            const descMatch = raw.match(/<description><!\[CDATA\[(.*?)\]\]><\/description>/s) || raw.match(/<description>(.*?)<\/description>/s);
            const mediaMatch = raw.match(/<media:content[^>]+url=["'](.*?)["']/i) || raw.match(/<enclosure[^>]+url=["'](.*?)["']/i);

            const title = titleMatch ? titleMatch[1]
                .replace(/&#8216;|&#8217;/g, "'")
                .replace(/&#8220;|&#8221;/g, '"')
                .replace(/&amp;|&#038;/g, '&')
                .trim() : '';

            const link = linkMatch ? linkMatch[1].trim() : '';
            const desc = descMatch ? descMatch[1]
                .replace(/<[^>]+>/g, '')
                .replace(/&#8216;|&#8217;/g, "'")
                .replace(/&#8220;|&#8221;/g, '"')
                .replace(/&amp;|&#038;/g, '&')
                .trim() : '';

            let pubDate = null;
            if (pubMatch && pubMatch[1]) {
                const parsed = new Date(pubMatch[1].trim());
                if (!isNaN(parsed.getTime())) pubDate = parsed;
            }

            // CRITICAL: Freshness Filtering - Strictly within the last 20 hours (Today's current news cycle)
            if (!pubDate) continue;
            const nowMs = Date.now();
            const ageMs = nowMs - pubDate.getTime();
            const MAX_AGE_MS = 20 * 60 * 60 * 1000;
            if (ageMs > MAX_AGE_MS || ageMs < -3600000) {
                // Ignore older news (from yesterday or previous days) or invalid future dates
                continue;
            }

            // Strict filter: Exclude Bollywood / Hindi cinema
            if (BOLLYWOOD_REGEX.test(title) || BOLLYWOOD_REGEX.test(desc)) continue;

            // Exclude reviews, previews, box office tables, obituaries, recaps
            if (/\b(review|reviews|preview|previews|box office|weekend box office|obituary|dies at|recap|recaps)\b/i.test(title)) continue;

            // Exclude dry B2B conference / summit speaker rosters
            if (/\b(summit|conference)\b/i.test(title) && /\b(speakers|lineup|joins|unveils|roster)\b/i.test(title)) continue;

            const imageUrl = mediaMatch ? mediaMatch[1].trim() : null;

            if (title && link) {
                feedItems.push({
                    source: f.name,
                    title,
                    link,
                    desc,
                    pubDate,
                    pubTime: pubDate.getTime(),
                    imageUrl
                });
            }
        }
        return feedItems;
    }));

    let allItems = [];
    results.forEach(r => {
        if (r.status === 'fulfilled' && Array.isArray(r.value)) {
            allItems = allItems.concat(r.value);
        }
    });

    // Sort strictly descending by publication time: Newest breaking news first!
    allItems.sort((a, b) => b.pubTime - a.pubTime);

    // Cross-feed deduplication: if multiple feeds covered the same story, keep the freshest
    const deduplicated = [];
    for (const item of allItems) {
        const isDup = deduplicated.some(d => isSimilarStory(item.title, d.title));
        if (!isDup) {
            deduplicated.push(item);
        }
    }

    return deduplicated;
}

const NEWS_STOPWORDS = new Set([
    'this', 'that', 'with', 'from', 'have', 'more', 'says', 'after', 'will', 'about',
    'star', 'stars', 'movie', 'film', 'series', 'season', 'first', 'look', 'new', 'over',
    'into', 'exclusive', 'report', 'confirmed', 'official', 'talks', 'joins', 'cast', 'leads',
    'join', 'joined', 'sets', 'lands', 'eyes', 'adds', 'trailer', 'teaser', 'release', 'date',
    'interview', 'interviews', 'reveals', 'explains', 'details', 'video', 'photos', 'watch',
    'gets', 'given', 'deal', 'deals', 'spotted', 'seen', 'recap', 'review', 'preview'
]);

function stemWord(w) {
    if (!w) return '';
    return w.replace(/(?:ing|ed|es|s|ly|tion|ment)$/, '');
}

function extractNewsKeywords(title) {
    if (!title) return new Set();
    const words = title.toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .map(w => w.trim())
        .filter(w => w.length >= 3 && !NEWS_STOPWORDS.has(w));

    const stemmed = new Set();
    for (const w of words) {
        stemmed.add(w);
        const st = stemWord(w);
        if (st.length >= 3 && !NEWS_STOPWORDS.has(st)) stemmed.add(st);
    }
    return stemmed;
}

function isSimilarStory(titleA, titleB) {
    if (!titleA || !titleB) return false;
    const wordsA = extractNewsKeywords(titleA);
    const wordsB = extractNewsKeywords(titleB);
    if (wordsA.size === 0 || wordsB.size === 0) return false;

    let common = 0;
    for (const w of wordsA) {
        if (wordsB.has(w)) common++;
    }

    const minSize = Math.min(wordsA.size, wordsB.size);
    const overlap = common / minSize;

    // Distinctive single-word entities that define a unique story
    const highEntropyKeywords = [
        'weinstein', 'coachella', 'kardashian', 'deborah', 'kirby', 'cineplex',
        'filder', 'holmes', 'swift', 'travis', 'tarantino', 'nolan', 'spielberg',
        'coppola', 'scorsese', 'zendaya', 'chalamet', 'holland', 'pattinson'
    ];
    const hasSharedEntity = highEntropyKeywords.some(kw => wordsA.has(kw) && wordsB.has(kw));

    return hasSharedEntity || common >= 2 || overlap >= 0.35;
}

export async function processHollywoodNews(env, force = false, options = {}) {
    const botToken = env && env.TELEGRAM_BOT_TOKEN;
    const dryRun = isDryRun(env, options);
    if (!botToken) {
        logMissingConfig('TELEGRAM_BOT_TOKEN');
        return { skipped: true, reason: 'سرویس تلگرام پیکربندی نشده است.' };
    }
    if (!env || !env.GEMINI_API_KEY) {
        logMissingConfig('GEMINI_API_KEY');
        return { skipped: true, reason: 'سرویس هوش مصنوعی پیکربندی نشده است.' };
    }

    if (env.DB) await ensureD1(env.DB);

    // 0. Distributed Atomic Lock: Ensure only ONE worker executes news dispatch at any instant.
    // A dry run never takes the lock: it publishes nothing and must not block a real cycle.
    let hasLock = false;
    if (!dryRun) {
        hasLock = await acquireLock(env.DB, 'tg_news_dispatch', 90);
        if (!hasLock) {
            return { skipped: true, reason: 'پردازش خبر دیگری هم‌اکنون توسط نمونه موازی در حال اجراست.' };
        }
    }

    try {
        // 1. Pacing Control: News must not be posted more frequently than every 20-30 minutes (unless force=true)
        if (env.DB && !force && !dryRun) {
            try {
                const recent = await env.DB.prepare(
                    "SELECT created_at FROM telegram_news WHERE datetime(created_at, '+20 minutes') > CURRENT_TIMESTAMP ORDER BY created_at DESC LIMIT 1"
                ).first();
                if (recent) {
                    return { skipped: true, reason: 'Pacing: کمتر از ۲۰ دقیقه از انتشار آخرین خبر گذشته است. چرخه بعدی بررسی خواهد شد.' };
                }
            } catch (e) {}
        }

        const items = await fetchHollywoodNewsFeeds();
        if (items.length === 0) {
            return {
                skipped: true,
                reason: 'هیچ خبر تازه‌ای در رسانه‌های هالیوود در ساعات اخیر منتشر نشده است یا تمام اخبار بیش از ۲۰ ساعت قدمت دارند.'
            };
        }

        let alreadyPostedLinks = new Set();
        let alreadyPostedTitles = [];
        if (env.DB) {
            try {
                const rows = await env.DB.prepare('SELECT url, title FROM telegram_news ORDER BY created_at DESC LIMIT 300').all();
                (rows.results || []).forEach(r => {
                    if (r.url) alreadyPostedLinks.add(r.url);
                    if (r.title) alreadyPostedTitles.push(r.title);
                });
            } catch (e) {}
        }

        // Since items are sorted descending by pubTime, targetItem will be the absolute newest unposted news
        let targetItem = null;
        for (const item of items) {
            // Direct link check
            if (alreadyPostedLinks.has(item.link)) continue;

            // Cross-source semantic deduplication check
            const isDuplicate = alreadyPostedTitles.some(prevTitle => isSimilarStory(item.title, prevTitle));
            if (isDuplicate) {
                continue;
            }

            targetItem = item;
            break;
        }

        if (!targetItem) {
            return {
                skipped: true,
                reason: 'تمام اخبار داغ و تازه امروز (۲۰ ساعت گذشته) قبلاً در کانال پوشش داده شده‌اند. جهت حفظ به‌روز بودن کانال، خبر قدیمی ارسال نشد.'
            };
        }

        // 2. Atomic Pre-Reservation in D1: reserve the news URL BEFORE calling Gemini or
        // Telegram. `INSERT OR IGNORE` + `meta.changes` is the whole race guard: only the
        // isolate whose insert actually created a row (changes > 0) may post. The old
        // `|| ins.success` treated a statement that wrote nothing as a successful
        // reservation, which is exactly how a second isolate could dispatch the same story.
        let preReserved = false;
        if (env.DB && !dryRun) {
            try {
                const ins = await env.DB.prepare(
                    'INSERT OR IGNORE INTO telegram_news (id, url, title, source, published_at) VALUES (?, ?, ?, ?, ?)'
                ).bind(targetItem.link, targetItem.link, targetItem.title, targetItem.source, targetItem.pubDate ? targetItem.pubDate.toISOString() : null).run();
                preReserved = (ins.meta?.changes ?? 0) > 0;
            } catch (e) {
                return { skipped: true, reason: 'این خبر هم‌اکنون یا قبلاً توسط نمونه دیگری در حال ارسال بوده است.' };
            }
            if (!preReserved) {
                return { skipped: true, reason: 'این خبر هم‌اکنون توسط نمونه دیگری رزرو شده است.' };
            }
        }

        const timeAgoMin = Math.max(1, Math.round((Date.now() - targetItem.pubTime) / 60000));
        const timeAgoStr = timeAgoMin < 60 ? `${timeAgoMin} دقیقه پیش` : `${(timeAgoMin / 60).toFixed(1)} ساعت پیش`;

        const nowTehran = new Date(Date.now() + 3.5 * 3600 * 1000);
        const tehranHour = nowTehran.getUTCHours();
        const currentYear = nowTehran.getUTCFullYear();
        const isQuietHours = tehranHour >= 1 && tehranHour < 8;

        // Rewrite with Gemini, then rebuild the post from data + escaped prose. The model
        // supplies plain text only; the HTML shell (bold headline, source line, hashtags) is
        // built here, so a hallucinated tag or a stray `<` can never break the caption.
        const prompt = `شما یک روزنامه‌نگار ارشد سینمایی برای کانال تلگرام سینمایی @Mwriflix هستید.
این خبر انگلیسی سینمای جهان/هالیوود را به یک پست خبری جذاب، ژورنالی و روان به زبان فارسی تبدیل کنید.

عنوان و متن خبر:
Title: ${targetItem.title}
Content: ${targetItem.desc}
انتشار خبر: ${timeAgoStr} — سال جاری: ${currentYear}

خروجی را دقیقاً در دو بخش و فقط به صورت «متن سادهٔ فارسی» بدهید:
خط ۱: یک تیتر کوتاه و کوبنده (حداکثر ۸۵ کاراکتر).
خط ۲: خالی.
خط ۳ به بعد: ۲ تا ۳ جملهٔ خبری روان، دقیق و هیجان‌انگیز (مجموعاً حداکثر ۳۰۰ کاراکتر).

قوانین سخت:
❌ هیچ تگ HTML، هیچ علامت Markdown (ستاره، شارپ، آندرلاین) و هیچ بولد ننویسید.
❌ سال‌های گذشته (۲۰۲۴، ۲۰۲۳ یا قبل‌تر) را سال این رویداد ننویسید؛ خبر مربوط به ${currentYear} است.
❌ نام رسانه‌های خارجی (Variety، Deadline، هالیوود ریپورتر) و هیچ آدرس اینترنتی را ذکر نکنید.
❌ هشتگ، @mention و قالب‌های کلیشه‌ای مثل «موضوع:» یا «نکته محوری:» اضافه نکنید.
❌ هیچ توضیح اضافه‌ای بیرون از این دو بخش ننویسید.`;

        // The story is already pre-reserved in `telegram_news`. If the rewrite fails
        // (missing/invalid GEMINI_API_KEY, every model failing) the reservation must be
        // released, otherwise the story is recorded as «already posted» forever and the
        // 20-minute pacing check then keeps the channel silent.
        // After the Telegram request has been dispatched the reservation is kept on
        // purpose: a lost response must never turn into a double post.
        let rewrite = '';
        try {
            rewrite = await callGemini(prompt, env, 600);
        } catch (e) {
            if (env.DB && preReserved) {
                try { await env.DB.prepare('DELETE FROM telegram_news WHERE id = ?').bind(targetItem.link).run(); } catch (e2) {}
            }
            console.error(`[telegram] op=news stage=rewrite ok=false desc="${summarizeTelegramError(e && e.message)}"`);
            return { skipped: true, reason: 'تولید متن فارسی خبر ناموفق بود؛ این خبر رزرو نشد و در چرخهٔ بعدی دوباره بررسی می‌شود.' };
        }

        const rewriteLines = String(rewrite).split(/\n+/).map((line) => line.trim()).filter(Boolean);
        let headline = sanitizeProse(rewriteLines.shift() || '') || targetItem.title;
        let summary = sanitizeProse(rewriteLines.join(' ')) || sanitizeProse(targetItem.desc);

        // Anti-hallucination: if the source didn't explicitly mention 2024 or 2023, replace hallucinated past years.
        const rawSource = `${targetItem.title} ${targetItem.desc}`;
        const fixPastYear = (value) => {
            let out = value;
            if (!rawSource.includes('2024')) out = out.replace(/\b2024\b|۲۰۲۴/g, String(currentYear));
            if (!rawSource.includes('2023')) out = out.replace(/\b2023\b|۲۰۲۳/g, String(currentYear));
            return out;
        };
        headline = fixPastYear(headline);
        summary = fixPastYear(summary);

        // Photo chain: RSS media → article og:image → text-only. Each candidate is probed,
        // so a 1×1 pixel or a lazy-load placeholder never reaches the channel.
        let photo = { url: null, source: null, attempts: [] };
        try {
            photo = await resolveNewsPhoto(targetItem, { deadline: Date.now() + 12000 });
        } catch (e) {
            photo = { url: null, source: null, attempts: [] };
        }

        const caption = buildNewsCaption({ headline, summary, source: targetItem.source });

        // The button row for news posts. This used to be a local `const` in this
        // function; the credentials-hardening commit (6b76da5) removed it while
        // leaving both `reply_markup: replyMarkup` references in place, so every
        // news dispatch threw `ReferenceError: replyMarkup is not defined` (and the
        // text-only branch additionally referenced the removed `token`). Keep the
        // definition here and the bot token as `botToken`.
        const replyMarkup = {
            inline_keyboard: [
                [
                    { text: '🍿 تماشای آنلاین فیلم و سریال در موری‌فلیکس', url: 'https://mwri.app' }
                ]
            ]
        };

        const payload = photo.url
            ? { chat_id: TELEGRAM_CHAT_ID, photo: photo.url, caption, parse_mode: 'HTML', reply_markup: replyMarkup, disable_notification: isQuietHours }
            : { chat_id: TELEGRAM_CHAT_ID, text: caption, parse_mode: 'HTML', reply_markup: replyMarkup, disable_notification: isQuietHours };

        if (dryRun) {
            // Dry run: return the exact payload the owner would have sent, and post nothing.
            return {
                dryRun: true,
                method: photo.url ? 'sendPhoto' : 'sendMessage',
                payload,
                caption,
                captionLength: caption.length,
                photo: { url: photo.url, source: photo.source, attempts: photo.attempts },
                news: { ...targetItem, pubDate: targetItem.pubDate?.toISOString(), timeAgo: timeAgoStr }
            };
        }

        const sendRes = await sendTelegramPost({
            botToken,
            caption,
            photoUrl: photo.url,
            replyMarkup,
            disableNotification: isQuietHours,
            meta: { op: 'news', photo_source: photo.source || 'none' }
        });

        if (!sendRes.ok) {
            // Release the reservation so the story can be retried on a later cycle.
            if (env.DB && preReserved) {
                try { await env.DB.prepare('DELETE FROM telegram_news WHERE id = ?').bind(targetItem.link).run(); } catch (e) {}
            }
            return {
                skipped: true,
                failed: true,
                reason: `ارسال خبر به تلگرام ناموفق بود (${sendRes.code || 'network'}).`,
                attempts: sendRes.attempts || 0
            };
        }

        return {
            success: true,
            messageId: sendRes.messageId,
            sentAs: sendRes.sentAs,
            photo: { source: photo.source, url: photo.url },
            news: {
                ...targetItem,
                pubDate: targetItem.pubDate?.toISOString(),
                timeAgo: timeAgoStr
            }
        };
    } finally {
        if (hasLock) await releaseLock(env.DB, 'tg_news_dispatch');
    }
}

function normalizeCinemaTitle(str) {
    if (!str) return '';
    return str.toLowerCase()
        .replace(/(?:دانلود\s+(?:فیلم|سریال)\s*)+/gi, '')
        .replace(/[^a-z0-9\u0600-\u06FF]/g, '')
        .trim();
}

const JUNK_KEYWORDS = [
    'بروز رسانی', 'بروزرسانی', 'نسخه ویندوز', 'ویندوز', 'windows update',
    'کانال تلگرام', 'اپلیکیشن', 'نرم افزار', 'نسخه جدید', 'ملودی باکس',
    'مووی باکس', 'آموزش زبان', 'هورتون', 'پخش زنده', 'تست سیستم', 'صوتی', 'تبلیغ', 'melodi', 'horton'
];

function isJunkCinemaItem(item) {
    if (!item || !item.title) return true;
    const str = (item.title + ' ' + (item.description || '')).toLowerCase();
    if (JUNK_KEYWORDS.some(kw => str.includes(kw))) return true;

    // In IMDb history, no cinema film has a rating above 9.3 (The Shawshank Redemption is #1 with 9.3).
    // In MoboMov API, any score > 9.35 is guaranteed to be an ad (10.0) or video game cutscene (9.4 - 9.8).
    const imdbScore = parseFloat(item.imdb) || 0;
    if (imdbScore > 9.35) return true;

    // Filter out video games and cutscenes
    if (/\b(god of war|uncharted|last of us|spider-man.*game|gta|grand theft auto|red dead|witcher.*game|resident evil.*game|cutscene|کات سین|گیم پلی)\b/i.test(str)) {
        return true;
    }
    return false;
}

/**
 * Fetch and construct the master IMDb Top 250 Cinema Catalog
 * - Fetches all 6 pages of Genre 32 ("250 برتر تاریخ" in API)
 * - Supplements with highest-rated cinema films from filtres/0/imdb (IMDb >= 8.2)
 * - Strictly filters out junk, ads, and video games
 * - Sorts descending by IMDb rating and release year
 */
export async function fetchTop250MovieCatalog(env) {
    const catalogMap = new Map();
    const apiBase = env && env.UPSTREAM_API_BASE;
    const apiKey = env && env.UPSTREAM_API_KEY;
    if (!apiBase || !apiKey) {
        logMissingConfig(!apiBase ? 'UPSTREAM_API_BASE' : 'UPSTREAM_API_KEY');
        return [];
    }

    // 1. Fetch all 6 pages of Genre 32
    const genrePages = [0, 1, 2, 3, 4, 5];
    const genreResponses = await Promise.allSettled(
        genrePages.map(p => fetch(`${apiBase}movie/by/filtres/32/imdb/${p}/${apiKey}/`, {
            headers: { 'User-Agent': 'MwriFlix-Bot/1.0' }
        }))
    );

    for (const r of genreResponses) {
        if (r.status === 'fulfilled' && r.value && r.value.ok) {
            try {
                const list = await r.value.json();
                if (Array.isArray(list)) {
                    for (const m of list) {
                        if (m && m.id && !isJunkCinemaItem(m)) {
                            catalogMap.set(String(m.id), { ...m, isTop250Official: true });
                        }
                    }
                }
            } catch (e) {}
        }
    }

    // 2. Supplement with highest-rated cinema films from filtres/0/imdb (0..6)
    const generalPages = [0, 1, 2, 3, 4, 5, 6];
    const generalResponses = await Promise.allSettled(
        generalPages.map(p => fetch(`${apiBase}movie/by/filtres/0/imdb/${p}/${apiKey}/`, {
            headers: { 'User-Agent': 'MwriFlix-Bot/1.0' }
        }))
    );

    for (const r of generalResponses) {
        if (r.status === 'fulfilled' && r.value && r.value.ok) {
            try {
                const list = await r.value.json();
                if (Array.isArray(list)) {
                    for (const m of list) {
                        if (m && m.id && !isJunkCinemaItem(m) && (!m.type || m.type === 'movie')) {
                            const score = parseFloat(m.imdb) || 0;
                            if (score >= 8.2 && !catalogMap.has(String(m.id))) {
                                catalogMap.set(String(m.id), m);
                            }
                        }
                    }
                }
            } catch (e) {}
        }
    }

    // Sort strictly by IMDb descending, then year descending
    const sorted = Array.from(catalogMap.values()).sort((a, b) => {
        const diff = (parseFloat(b.imdb) || 0) - (parseFloat(a.imdb) || 0);
        if (diff !== 0) return diff;
        return (parseInt(b.year, 10) || 0) - (parseInt(a.year, 10) || 0);
    });

    // Deduplicate by normalized title
    const unique = [];
    const seenTitles = new Set();
    for (const m of sorted) {
        const norm = normalizeCinemaTitle(m.title);
        if (norm && seenTitles.has(norm)) continue;
        if (norm) seenTitles.add(norm);
        unique.push(m);
    }

    return unique;
}

export async function sendCuratedItemToTelegram(env, type = 'movie', targetId = null, options = {}) {
    const apiBase = env && env.UPSTREAM_API_BASE;
    const apiKey = env && env.UPSTREAM_API_KEY;
    const botToken = env && env.TELEGRAM_BOT_TOKEN;
    const dryRun = isDryRun(env, options);
    if (!apiBase || !apiKey || !botToken) {
        logMissingConfig(!apiBase ? 'UPSTREAM_API_BASE' : (!apiKey ? 'UPSTREAM_API_KEY' : 'TELEGRAM_BOT_TOKEN'));
        return { skipped: true, reason: 'سرویس محتوای بالادست یا تلگرام پیکربندی نشده است.' };
    }

    if (env.DB) await ensureD1(env.DB);

    // 0. ONE dispatcher at a time. Until now only the cron slot table was guarded, so a
    // manual "send" from the admin panel could run concurrently with the 10-minute cron:
    // both isolates read `telegram_posts` before either wrote it, both picked the same
    // movie and the channel got it twice. Serialising the whole pick+post critical section
    // removes that race; the D1 row in `telegram_posts` is still the permanent guard.
    let dispatchLock = false;
    if (!dryRun) {
        // 300 s: a dispatch may include three TMDB lookups, up to 15 s of image probing and
        // a Gemini round-trip. The old slot-only guard had no timeout at all, so a slow
        // cycle could overlap the next one; this TTL is comfortably longer than a worst case.
        dispatchLock = await acquireLock(env.DB, 'tg_movie_dispatch', 300);
        if (!dispatchLock) {
            return { skipped: true, reason: 'ارسال دیگری هم‌اکنون در حال اجراست؛ این درخواست تکراری بود.' };
        }
    }

    try {
        return await dispatchCuratedItem(env, type, targetId, { dryRun, apiBase, apiKey, botToken });
    } finally {
        if (dispatchLock) await releaseLock(env.DB, 'tg_movie_dispatch');
    }
}

async function dispatchCuratedItem(env, type, targetId, context) {
    const { dryRun, apiBase, apiKey, botToken } = context;

    // 1. Fetch ALL previously posted IDs and Titles from DB (both posts & slots) to guarantee ZERO duplicate posts
    let alreadyPostedIds = new Set();
    let alreadyPostedTitles = new Set();

    if (env.DB) {
        try {
            const rows = await env.DB.prepare('SELECT movie_id, title, persian_title, norm_title FROM telegram_posts').all();
            (rows.results || []).forEach(r => {
                if (r.movie_id) alreadyPostedIds.add(String(r.movie_id).trim());
                if (r.title) {
                    const norm = normalizeCinemaTitle(r.title);
                    if (norm) alreadyPostedTitles.add(norm);
                }
                if (r.persian_title) {
                    const norm = normalizeCinemaTitle(r.persian_title);
                    if (norm) alreadyPostedTitles.add(norm);
                }
                if (r.norm_title) alreadyPostedTitles.add(r.norm_title);
            });

            const slotRows = await env.DB.prepare('SELECT item_id, title FROM telegram_movie_slots WHERE item_id != "RESERVED"').all();
            (slotRows.results || []).forEach(s => {
                if (s.item_id) alreadyPostedIds.add(String(s.item_id).trim());
                if (s.title) {
                    const norm = normalizeCinemaTitle(s.title);
                    if (norm) alreadyPostedTitles.add(norm);
                }
            });
        } catch (e) {
            console.error('[sendCuratedItemToTelegram db load error]', e);
        }
    }

    let selectedItem = null;
    let selectedRank = null;

    if (type === 'movie') {
        if (targetId) {
            // Target movie requested explicitly by ID
            try {
                const targetRes = await fetch(`${apiBase}movie/${targetId}/${apiKey}/`, { headers: { 'User-Agent': 'MwriFlix-Bot/1.0' } });
                if (targetRes.ok) {
                    selectedItem = await targetRes.json();
                }
            } catch(e) {}
        }

        if (!selectedItem) {
            // Master IMDb Top 250 Sequential Picker
            const top250Catalog = await fetchTop250MovieCatalog(env);

            for (let i = 0; i < top250Catalog.length; i++) {
                const cand = top250Catalog[i];
                const candId = String(cand.id).trim();
                if (alreadyPostedIds.has(candId)) continue;

                const normTitle = normalizeCinemaTitle(cand.title);
                if (normTitle && alreadyPostedTitles.has(normTitle)) continue;

                const descText = cand.description || '';
                const pMatch = descText.match(/(?:نام پارسی سریال|نام فارسی سریال|نام پارسی|نام فارسی)\s*:\s*([^:\n\r]+?)(?=\s*(?:ژانر|محصول|امتیاز|تاریخ|رده سنی|زبان|کارگردان|سازنده|ستارگان|بازیگران|فرمت|کیفیت|حجم|پخش|شبکه|خلاصه)|$)/i);
                const normPersian = pMatch ? normalizeCinemaTitle(pMatch[1]) : '';
                if (normPersian && alreadyPostedTitles.has(normPersian)) continue;

                // Found the next sequential unposted Top 250 masterpiece!
                selectedItem = cand;
                selectedRank = i + 1;
                break;
            }
        }
    } else {
        // Series Curation (Genre 27: Top Series & Genre 31: Updated Series)
        if (targetId) {
            try {
                const targetRes = await fetch(`${apiBase}serie/${targetId}/${apiKey}/`, { headers: { 'User-Agent': 'MwriFlix-Bot/1.0' } });
                if (targetRes.ok) selectedItem = await targetRes.json();
            } catch(e) {}
        }

        if (!selectedItem) {
            const seriesPages = [0, 1, 2, 3];
            const responses = await Promise.allSettled([
                ...seriesPages.map(p => fetch(`${apiBase}serie/by/filtres/27/imdb/${p}/${apiKey}/`, { headers: { 'User-Agent': 'MwriFlix-Bot/1.0' } })),
                ...seriesPages.map(p => fetch(`${apiBase}serie/by/filtres/31/created/${p}/${apiKey}/`, { headers: { 'User-Agent': 'MwriFlix-Bot/1.0' } }))
            ]);

            const seriesItems = [];
            for (const r of responses) {
                if (r.status === 'fulfilled' && r.value && r.value.ok) {
                    try {
                        const list = await r.value.json();
                        if (Array.isArray(list)) seriesItems.push(...list);
                    } catch(e) {}
                }
            }

            for (const cand of seriesItems) {
                if (!cand || !cand.id || isJunkCinemaItem(cand)) continue;
                const candId = String(cand.id).trim();
                if (alreadyPostedIds.has(candId)) continue;
                const normTitle = normalizeCinemaTitle(cand.title);
                if (normTitle && alreadyPostedTitles.has(normTitle)) continue;

                const descText = cand.description || '';
                const pMatch = descText.match(/(?:نام پارسی سریال|نام فارسی سریال|نام پارسی|نام فارسی)\s*:\s*([^:\n\r]+?)(?=\s*(?:ژانر|محصول|امتیاز|تاریخ|رده سنی|زبان|کارگردان|سازنده|ستارگان|بازیگران|فرمت|کیفیت|حجم|پخش|شبکه|خلاصه)|$)/i);
                const normPersian = pMatch ? normalizeCinemaTitle(pMatch[1]) : '';
                if (normPersian && alreadyPostedTitles.has(normPersian)) continue;

                selectedItem = cand;
                break;
            }
        }
    }

    // STRICT ZERO-DUPLICATE GUARD: If every candidate was posted, DO NOT repeat!
    if (!selectedItem) {
        return {
            skipped: true,
            reason: type === 'movie' 
                ? 'تمامی ۲۵۰ فیلم برتر تاریخ سینما قبلاً بدون تکرار در کانال ارسال شده‌اند. جهت تضمین عدم ارسال تکراری، پستی ارسال نشد.' 
                : 'تمام سریال‌های کاندیدا قبلاً در کانال ارسال شده‌اند.'
        };
    }

    const desc = selectedItem.description || '';
    const persianMatch = desc.match(/(?:نام پارسی سریال|نام فارسی سریال|نام پارسی فیلم|نام فارسی فیلم|نام پارسی|نام فارسی)\s*:\s*([^:\n\r]+?)(?=\s*(?:ژانر|محصول|امتیاز|تاریخ|رده سنی|زبان|کارگردان|سازنده|ستارگان|بازیگران|فرمت|کیفیت|حجم|پخش|شبکه|خلاصه)|$)/i);
    const directorMatch = desc.match(/(?:کارگردانان|کارگردان|سازندگان|سازنده)\s*:\s*([^:\n\r]+?)(?=\s*(?:ستارگان|بازیگران|فرمت|کیفیت|حجم|خلاصه|ژانر|محصول|رده سنی)|$)/i);
    const starsMatch = desc.match(/(?:ستارگان|بازیگران)\s*:\s*([^:\n\r]+?)(?=\s*(?:فرمت|کیفیت|حجم|خلاصه|کارگردان|سازنده|پخش|شبکه|وضعیت)|$)/i);
    const countryMatch = desc.match(/(?:محصول کشور|محصول)\s*:\s*([^:\n\r]+?)(?=\s*(?:تاریخ انتشار|سال انتشار|رده سنی|زبان|کارگردان|سازنده|ستارگان|فرمت)|$)/i);

    // `cleanLabel` strips the trailing `|` / `،` that the provider's field sheet leaves
    // behind («نام فارسی: رستگاری در شاوشنک | ژانر: …» → «رستگاری در شاوشنک»).
    const persianName = persianMatch ? cleanLabel(persianMatch[1].trim().replace(/^(?:دانلود\s+(?:فیلم|سریال)\s*)+/i, '')) : '';
    const director = directorMatch ? cleanLabel(directorMatch[1]) : '';
    const stars = starsMatch ? cleanLabel(starsMatch[1]) : '';
    const country = countryMatch ? cleanLabel(countryMatch[1]) : cleanLabel((selectedItem.country && selectedItem.country[0]?.title) || 'آمریکا');

    // Check if dubbing is present
    const hasDubbing = /دوبله|دوزبانه|دو زبانه/i.test(desc);
    const audioStatus = hasDubbing ? 'دوبله فارسی اختصاصی + زیرنویس چسبیده SoftSub' : 'زیرنویس فارسی چسبیده SoftSub';
    const genreText = (selectedItem.genres || []).map(g => g && g.title).filter(Boolean).join(' • ');
    const rankInfo = selectedRank ? `رتبه ${toPersianDigits(selectedRank)} از ۲۵۰ فیلم برتر تاریخ سینما` : '';
    const kind = type === 'movie' ? 'فیلم سینمایی' : 'سریال';
    const plotSource = extractPlotFromDescription(desc) || normalizeSpace(stripHtml(desc));

    // The model writes the plot paragraph ONLY; the caption's HTML shell (title, meta,
    // blockquote wrapper, hashtags) is built locally. That is why no model output can
    // introduce a broken tag or an unescaped `<` any more.
    const plotPrompt = `شما سردبیر ارشد کانال سینمایی @Mwriflix هستید.
یک پاراگراف کوتاه فارسی برای معرفی این ${kind} بنویسید.

اطلاعات اثر:
- عنوان انگلیسی: ${selectedItem.title}
- عنوان فارسی: ${persianName || selectedItem.title}
- سال: ${selectedItem.year || 'نامشخص'} • امتیاز IMDb: ${selectedItem.imdb || 'نامشخص'}
- ژانر: ${genreText || 'درام'}
- کارگردان: ${director || 'نامشخص'}
- خلاصه داستان خام: ${plotSource}

قوانین سخت:
❌ فقط ۲ تا ۳ جملهٔ روان، جذاب و هیجان‌انگیز فارسی بنویسید (مجموعاً حداکثر ۳۰۰ کاراکتر)، بدون مقدمه و بدون نتیجه‌گیری.
❌ هیچ تگ HTML، هیچ علامت Markdown، هیچ ایموجی، هیچ هشتگ و هیچ @mention ننویسید.
❌ هیچ عنوان یا برچسبی مثل «خلاصه داستان:» یا «برشی از آشوب» ننویسید؛ فقط خودِ متن پاراگراف.
❌ داستان را لو ندهید و هیچ آمار ساختگی (Rotten، Meta، فروش، مدت، رده سنی) اضافه نکنید.
❌ نام فیلم یا عنوان فارسی را در متن تکرار نکنید.`;

    // Photo resolution and the plot paragraph are independent, so they run in parallel: a
    // slow image probe must never delay the caption (or the other way round).
    const [photoOutcome, plotOutcome] = await Promise.allSettled([
        resolveMoviePhoto(env, selectedItem, type, { deadline: Date.now() + 15000 }),
        callGemini(plotPrompt, env, 400)
    ]);

    let plot = '';
    if (plotOutcome.status === 'fulfilled') plot = sanitizeProse(plotOutcome.value);
    if (!plot) plot = plotSource;
    plot = trimAtWordBoundary(plot, 300);

    const photo = (photoOutcome.status === 'fulfilled' && photoOutcome.value)
        ? photoOutcome.value
        : { url: null, source: null, attempts: [] };

    const caption = buildMovieCaption({
        persianTitle: persianName || selectedItem.title,
        originalTitle: selectedItem.title,
        year: selectedItem.year,
        imdb: selectedItem.imdb,
        genres: genreText,
        kind,
        director,
        stars,
        audio: audioStatus,
        rank: rankInfo,
        plot
    });

    const webUrl = `https://mwri.app/?m=${selectedItem.id}&title=${encodeURIComponent(selectedItem.title)}&type=${type === 'movie' ? 'movie' : 'tv'}`;
    const replyMarkup = {
        inline_keyboard: [
            [
                { text: '🍿 تماشا و دانلود در موری‌فلیکس', url: webUrl }
            ],
            [
                { text: '✨ ورود به موری‌فلیکس (mwri.app)', url: 'https://mwri.app' },
                { text: '📢 عضویت در کانال', url: 'https://t.me/Mwriflix' }
            ]
        ]
    };

    // The exact request body: shared by the real send and the dry run, so what the owner
    // inspects is byte-for-byte what Telegram would receive.
    const payload = photo.url
        ? { chat_id: TELEGRAM_CHAT_ID, photo: photo.url, caption, parse_mode: 'HTML', reply_markup: replyMarkup }
        : { chat_id: TELEGRAM_CHAT_ID, text: caption, parse_mode: 'HTML', reply_markup: replyMarkup };

    if (dryRun) {
        // Dry run: return the payload as JSON. Telegram is not called and D1 is not written.
        return {
            dryRun: true,
            method: photo.url ? 'sendPhoto' : 'sendMessage',
            payload,
            caption,
            captionLength: caption.length,
            photo: { url: photo.url, source: photo.source, attempts: photo.attempts },
            item: {
                id: selectedItem.id,
                title: selectedItem.title,
                persianName,
                year: selectedItem.year,
                imdb: selectedItem.imdb,
                rank: selectedRank,
                type
            }
        };
    }

    const sendRes = await sendTelegramPost({
        botToken,
        caption,
        photoUrl: photo.url,
        replyMarkup,
        meta: { op: type === 'movie' ? 'movie' : 'series', photo_source: photo.source || 'none' }
    });

    if (!sendRes.ok) {
        // Never throw: a structured failure lets the autopilot roll back the slot and keep
        // the rest of the cycle (news, maintenance) running.
        return {
            skipped: true,
            failed: true,
            reason: `ارسال به تلگرام ناموفق بود (${sendRes.code || 'network'}).`,
            attempts: sendRes.attempts || 0,
            item: { id: selectedItem.id, title: selectedItem.title, persianName, rank: selectedRank, type }
        };
    }

    // Record in D1 with English, Persian, and normalized titles
    if (env.DB) {
        try {
            const normTitle = normalizeCinemaTitle(selectedItem.title);
            await env.DB.prepare(`
                INSERT OR REPLACE INTO telegram_posts (movie_id, title, persian_title, norm_title)
                VALUES (?, ?, ?, ?)
            `).bind(String(selectedItem.id), selectedItem.title, persianName || null, normTitle).run();

            const today = new Date(Date.now() + 3.5 * 3600 * 1000).toISOString().split('T')[0];
            try {
                await env.DB.prepare(
                    'INSERT OR REPLACE INTO telegram_daily (date, type, item_id, title) VALUES (?, ?, ?, ?)'
                ).bind(today, type, String(selectedItem.id), selectedItem.title).run();
            } catch (e) {}
        } catch (e) {
            console.error('[telegram_posts save error]', e);
        }
    }

    return {
        success: true,
        messageId: sendRes.messageId,
        sentAs: sendRes.sentAs,
        photo: { source: photo.source, url: photo.url },
        item: {
            id: selectedItem.id,
            title: selectedItem.title,
            persianName,
            rank: selectedRank,
            type
        }
    };
}

export async function sendDailyMovieToTelegram(env, targetMovieId = null, options = {}) {
    return await sendCuratedItemToTelegram(env, 'movie', targetMovieId, options);
}

export async function sendDailySeriesToTelegram(env, targetSeriesId = null, options = {}) {
    return await sendCuratedItemToTelegram(env, 'series', targetSeriesId, options);
}

export async function handleScheduledAutopilot(env, options = {}) {
    const dryRun = isDryRun(env, options);
    if (env.DB) {
        try {
            await purgeExpiredSessions(env.DB);
            await purgeStaleRateLimits(env.DB);
        } catch (e) {
            console.warn('[Autopilot Maintenance Error]', e);
        }
    }
    if (env.DB) await ensureD1(env.DB);

    // 0. Autopilot Execution Lock: Ensure only one worker instance runs the 10-minute cycle
    const autoLock = await acquireLock(env.DB, 'tg_autopilot_cycle', 90);
    if (!autoLock) {
        return { skipped: true, reason: 'چرخه اتوپایلوت در حال حاضر توسط نمونه موازی دیگری فعال است.' };
    }

    try {
        // 1. Process Hollywood news (checked on 10-minute cron, enforces 20-30 min pacing)
        let newsResult = null;
        try {
            newsResult = await processHollywoodNews(env, false, { dryRun });
        } catch (e) {
            // A failing news dispatch must never abort the movie slots or the maintenance work.
            console.error('[Autopilot News Error]', e);
        }

        // 2. 4 Daily Movie Dispatch Slots (Tehran Time: UTC + 3.5h)
        // Slot 1: 12:00 ظهر (Hour 12)
        // Slot 2: 16:00 بعد از ظهر (Hour 16)
        // Slot 3: 20:00 شب (Hour 20)
        // Slot 4: 22:00 شب (Hour 22)
        let slotResult = null;
        try {
            const nowTehran = new Date(Date.now() + 3.5 * 3600 * 1000);
            const tehranDate = nowTehran.toISOString().split('T')[0];
            const tehranHour = nowTehran.getUTCHours();

            let activeSlotHour = null;
            let slotLabel = '';
            if (tehranHour >= 12 && tehranHour < 16) {
                activeSlotHour = 12;
                slotLabel = '۱۲:۰۰ ظهر';
            } else if (tehranHour >= 16 && tehranHour < 20) {
                activeSlotHour = 16;
                slotLabel = '۱۶:۰۰ بعد از ظهر';
            } else if (tehranHour >= 20 && tehranHour < 22) {
                activeSlotHour = 20;
                slotLabel = '۲۰:۰۰ شب';
            } else if (tehranHour >= 22) {
                activeSlotHour = 22;
                slotLabel = '۲۲:۰۰ شب';
            }

            if (activeSlotHour !== null && env.DB && dryRun) {
                // Dry run: build this slot's exact payload but reserve nothing and send nothing.
                const slotKey = `${tehranDate}_slot_${activeSlotHour}`;
                const preview = await sendCuratedItemToTelegram(env, 'movie', null, { dryRun: true });
                slotResult = { posted: false, dryRun: true, slot: slotKey, slotLabel, preview };
            } else if (activeSlotHour !== null && env.DB) {
                const slotKey = `${tehranDate}_slot_${activeSlotHour}`;

                // Atomic Pre-Reservation in D1 to prevent any race conditions.
                //
                // `INSERT OR IGNORE` + `meta.changes` IS the guard: only the isolate that
                // actually inserted the slot row (changes > 0) may post. The previous code
                // used a plain INSERT (which throws on the UNIQUE index, so that path was
                // serialised by luck) and then accepted `res.success` as a reservation —
                // a statement that wrote nothing still reported success, so "someone else
                // owns this slot" and "I own this slot" were indistinguishable.
                let reserved = false;
                try {
                    const res = await env.DB.prepare(`
                        INSERT OR IGNORE INTO telegram_movie_slots (slot_key, slot_hour, type, item_id, title)
                        VALUES (?, ?, 'movie', 'RESERVED', 'در حال پردازش و ارسال...')
                    `).bind(slotKey, activeSlotHour).run();
                    reserved = (res.meta?.changes ?? 0) > 0;
                } catch (e) {
                    reserved = false;
                }

                if (reserved) {
                    try {
                        const sendRes = await sendCuratedItemToTelegram(env, 'movie', null, { dryRun });
                        if (sendRes && sendRes.success && sendRes.item) {
                            await env.DB.prepare(`
                                UPDATE telegram_movie_slots
                                SET item_id = ?, title = ?
                                WHERE slot_key = ?
                            `).bind(String(sendRes.item.id), sendRes.item.title, slotKey).run();

                            slotResult = {
                                posted: true,
                                slot: slotKey,
                                slotLabel,
                                item: sendRes.item
                            };
                        } else {
                            // Rollback reservation on failure
                            await env.DB.prepare('DELETE FROM telegram_movie_slots WHERE slot_key = ? AND item_id = "RESERVED"').bind(slotKey).run();
                            slotResult = { posted: false, reason: sendRes?.reason || 'عدم یافتن فیلم جدید' };
                        }
                    } catch (sendErr) {
                        await env.DB.prepare('DELETE FROM telegram_movie_slots WHERE slot_key = ? AND item_id = "RESERVED"').bind(slotKey).run();
                        throw sendErr;
                    }
                } else {
                    const existing = await env.DB.prepare('SELECT title, item_id FROM telegram_movie_slots WHERE slot_key = ?').bind(slotKey).first();
                    if (existing && existing.item_id === 'RESERVED') {
                        // A previous isolate reserved this slot and died before finishing. It is
                        // deliberately NOT reclaimed: the only safe assumption is that its
                        // sendPhoto may already have landed, and a double post is worse than a
                        // missed slot. Logged so the owner can see it in `wrangler tail`.
                        console.warn(`[telegram] op=slot slot=${slotKey} state=stale_reserved action=none`);
                        slotResult = { posted: false, alreadyPosted: true, slot: slotKey, item: 'در حال ارسال توسط نمونه دیگر' };
                    } else {
                        slotResult = { posted: false, alreadyPosted: true, slot: slotKey, item: (existing && existing.title) || 'قبلاً ارسال شده' };
                    }
                }
            }
        } catch (e) {
            console.error('[Autopilot Movie Slots Error]', e);
        }

        return { newsResult, slotResult };
    } finally {
        await releaseLock(env.DB, 'tg_autopilot_cycle');
    }
}
