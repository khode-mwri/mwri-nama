/**
 * Common Helper Functions & Sanitizers
 */

export const DISPOSABLE_EMAIL_DOMAINS = [
    'tempmail.com', '10minutemail.com', 'guerrillamail.com', 'throwawaymail.com',
    'mailinator.com', 'trashmail.com', 'fakeinbox.com', 'yopmail.com', 'temp-mail.org',
    'dispostable.com', 'getairmail.com', 'mohmal.com', 'burnermail.io'
];

/**
 * Convert Persian and Arabic numerals to standard English digits
 */
export function toEngDigits(str) {
    return (str || '')
        .replace(/[۰-۹]/g, d => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d))
        .replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));
}

/**
 * Normalize Iranian mobile phone number to standard 11-digit 09xxxxxxxxx
 */
export function normalizePhone(raw) {
    if (!raw) return '';
    let digits = toEngDigits(raw).replace(/[\s\-()]/g, '');
    digits = digits.replace(/^(\+98|0098|98)/, '0');
    if (/^9\d{9}$/.test(digits)) digits = '0' + digits;
    return digits;
}

export function isIranianPhone(raw) {
    const p = normalizePhone(raw);
    return /^09\d{9}$/.test(p);
}

/**
 * Clean movie or series title for TMDB / External metadata searching
 */
export function cleanTitleForSearch(rawTitle) {
    if (!rawTitle) return '';
    let title = rawTitle.trim();

    // 1. If English is inside parentheses: e.g. "قیام عثمان (Kurulus Osman)" -> "Kurulus Osman"
    const enParenMatch = title.match(/\(([A-Za-z0-9\s:.-]+)\)/);
    if (enParenMatch && enParenMatch[1].trim().length > 2) {
        return enParenMatch[1].trim();
    }

    // 2. If Persian is inside parentheses: e.g. "Fall 2 Deadpoint (سقوط 2 نقطه مرگ)" -> remove parentheses
    title = title.replace(/\([^)]*[\u0600-\u06FF\uFB8A\u067E\u0686\u06AF][^)]*\)/g, '').trim();

    // 3. If slashed: e.g. "نام فارسی / English Name"
    if (title.includes('/')) {
        const parts = title.split('/');
        const enPart = parts.find(p => /[A-Za-z]/.test(p));
        if (enPart) return enPart.trim();
    }

    // 4. Extract English portion if mixed
    const enOnly = title.replace(/[\u0600-\u06FF\uFB8A\u067E\u0686\u06AF\u200C]/g, '').replace(/[()]/g, '').trim();
    if (enOnly.length >= 2) {
        return enOnly.replace(/\s+/g, ' ').trim();
    }

    return title;
}

/* ------------------------------------------------------------------------- */
/* Screener / cam copy detection                                              */
/* ------------------------------------------------------------------------- */

/**
 * Release-name tokens that mean "this is not the clean print".
 * A token only counts when it is a **separate token** in the filename, so
 * `Camila`, `Scrubs`, `TCB` or `hdtv` never match.
 */
const SCREENER_TOKENS = ['dvdscr', 'hdts', 'cam', 'ts', 'tc', 'scr'];

/**
 * Persian equivalent: «پرده» / «پردهای» (= screener copy, literally "curtain").
 * All common spellings are kept: with ZWNJ, without ZWNJ, and space-separated
 * («پرده ای» is tokenized as «پرده»). A ZWNJ stays *inside* the token, so
 * unrelated words such as «پرده‌برداری» do not match.
 */
const SCREENER_TOKENS_FA = ['پرده', 'پرده\u200cای', 'پردهای'];

/**
 * Suffix appended to the human-readable quality label for screener copies.
 * Clean files keep exactly the old label: other code compares those strings.
 * The Persian word uses a ZWNJ («پردهای»), the correct Persian spelling.
 */
const SCREENER_LABEL_SUFFIX = ' • 🎥 نسخه پرده\u200cای';

/**
 * Normalize a filename for token matching:
 * - malformed `%` escapes are tolerated (fall back to the raw text),
 * - Persian spelling variants (Arabic ي/ى/ك) are folded,
 * - everything is lower-cased.
 * A ZWNJ is deliberately kept: it is part of Persian words, not a delimiter.
 */
function normalizeScreenerName(raw) {
    let name = raw;
    try {
        name = decodeURIComponent(name);
    } catch (e) {
        // Malformed escape sequence: keep the raw text.
    }
    name = name
        .replace(/[\u064a\u0649]/g, 'ی')
        .replace(/\u0643/g, 'ک')
        .toLowerCase();
    return name;
}

/**
 * Split a normalized name into tokens. Every non-alphanumeric character
 * (`.`, `_`, `-`, space, brackets, parentheses, ...) is a delimiter, and the
 * Persian letter range plus ZWNJ is kept inside tokens so «پرده‌ای» survives as
 * one token while «پرده‌برداری» is a single, different token.
 */
function tokenizeScreenerName(name) {
    return name
        .split(/[^a-z0-9\u0600-\u06ff\u200c]+/)
        .map(token => token.replace(/^\u200c+|\u200c+$/g, ''))
        .filter(Boolean);
}

/**
 * Detect whether a source URL or filename points at a cam/screener copy
 * (a release that appeared before the clean print).
 *
 * @param {string|null|undefined} urlOrName Source URL or bare filename.
 * @returns {{ isScreener: boolean, kind: 'cam'|'ts'|'hdts'|'tc'|'scr'|'dvdscr'|null }}
 *
 * Matches (token, case-insensitive): `Movie.2023.1080p.CAM.x264.mkv`,
 * `Movie.2023.HDTS.mkv`, `Movie.2023.x264-TS.mkv`, `Movie.2023.DVDScr.mkv`,
 * `Movie.2023.TC.mkv`, `فیلم.1080p.پرده‌ای.mkv`.
 *
 * Does not match: `Camila.2023.mkv`, `Scrubs.S01E01.mkv`, `Movie.TCB.mkv`,
 * `Movie.2023.1080p.HDTV.mkv`, nor `1080p.HC.mkv` (HC is hardcoded subs, not a
 * screener token).
 */
export function detectScreenerSource(urlOrName) {
    const negative = { isScreener: false, kind: null };
    if (typeof urlOrName !== 'string' || urlOrName.trim() === '') return negative;

    // URL-level query/fragment, then percent-decoding (encoded names are common
    // in catalog links: e.g. `...%43AM.mkv` is still a CAM copy).
    const withoutQuery = urlOrName.split('#')[0].split('?')[0];
    const normalized = normalizeScreenerName(withoutQuery);
    const filename = normalized.split('/').pop() || normalized;

    const tokens = tokenizeScreenerName(filename);
    if (tokens.length === 0) return negative;

    const seen = new Set(tokens);
    for (const persianToken of SCREENER_TOKENS_FA) {
        if (seen.has(persianToken)) return { isScreener: true, kind: 'scr' };
    }
    for (const kind of SCREENER_TOKENS) {
        if (seen.has(kind)) return { isScreener: true, kind };
    }
    return negative;
}

/**
 * Parse video quality label from URL or filename.
 *
 * Clean files keep the historical labels unchanged (`4K 2160p`,
 * `1080p Full HD`, `720p HD`, `480p SD`, `کیفیت استاندارد`) because the
 * frontend and the aggregator compare them. Cam/screener copies keep the same
 * base label plus a clearly visible suffix, e.g.
 * `1080p Full HD • 🎥 نسخه پردهای`.
 */
export function parseF2MQuality(url) {
    const raw = typeof url === 'string' ? url : (url == null ? '' : String(url));
    const filename = raw.split('/').pop() || '';
    let res = 'کیفیت استاندارد';
    if (filename.includes('2160p') || filename.includes('4K')) res = '4K 2160p';
    else if (filename.includes('1080p')) res = '1080p Full HD';
    else if (filename.includes('720p')) res = '720p HD';
    else if (filename.includes('480p')) res = '480p SD';
    if (detectScreenerSource(filename).isScreener) res += SCREENER_LABEL_SUFFIX;
    return res;
}

/**
 * NOTE: the client-request guard used to live here and returned `true` whenever
 * the request carried neither an Origin nor a Referer, which let any curl/scraper
 * through. It now lives in src/utils/security.js as
 * `isAuthorizedClientRequest` / `isAuthorizedClientRequestWithEnv` (no bypass).
 * Do not reintroduce it here: src/proxy/routes.js imports the hardened version.
 */

/**
 * Validate media stream URL (SSRF prevention and domain whitelist)
 */
export function isAllowedStreamUrl(rawUrl) {
    try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return false;
        }
        const hostname = parsed.hostname.toLowerCase();

        // 1. Strictly block private IPs, loopback, link-local, cloud metadata
        if (
            hostname === 'localhost' ||
            hostname === '127.0.0.1' ||
            hostname === '0.0.0.0' ||
            hostname === '169.254.169.254' ||
            hostname.endsWith('.local') ||
            hostname.endsWith('.internal') ||
            /^10\./.test(hostname) ||
            /^192\.168\./.test(hostname) ||
            /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(hostname) ||
            /^127\./.test(hostname) ||
            hostname.includes(':')
        ) {
            return false;
        }

        // 2. Media server domain whitelist
        //
        // The content provider rotates its CDN hostnames. This list went stale once
        // and `/api/stream` answered 403 for ~97% of the catalog (the catalog had
        // moved to dlserver1010/9090/8080.info, gapfilm.ir, findpics.ir, uploding.sbs)
        // even for logged-in users — a silent "can't play anything" outage.
        //
        // Keep this list in sync with reality: `node tools/report-media-hosts.mjs`
        // prints every host currently used by the catalog, so a provider migration
        // can be spotted and added here instead of being discovered by users.
        const allowedMediaDomains = [
            // current families (verified 2026-12)
            'dlserver1010.info',
            'dlserver9090.info',
            'dlserver8080.info',
            'dlserver7070.info',
            'gapfilm.ir',
            'findpics.ir',
            'uploding.sbs',
            // legacy families still referenced by older catalog entries
            'giftmond.ir',
            'dl150m.info',
            'dl175m.info',
            'cdnhost.lol',
            'freeverss.online',
            'abrtech.top',
            'server-hi-speed-iran.info'
        ];

        // The provider also uses numbered variants of the same family
        // (e.g. node146.dlserver9090.info, peer.tct.149.dlserver1010.info), which the
        // suffix list above already covers; this pattern covers future numbers.
        const mediaFamilyPattern = /\.(?:dlserver\d{4}\.info|dlserver\.\w+)$/;

        const isWhitelisted =
            allowedMediaDomains.some((d) => hostname === d || hostname.endsWith('.' + d)) ||
            mediaFamilyPattern.test(hostname);
        if (!isWhitelisted) {
            return false;
        }

        // 3. Media extension verification
        const pathname = parsed.pathname.toLowerCase();
        const validMediaExts = ['.mp4', '.mkv', '.webm', '.avi', '.ts', '.m3u8', '.mp3', '.aac', '.m4a', '.mov', '.flv'];
        const hasValidExt = validMediaExts.some(ext => pathname.endsWith(ext) || pathname.includes(ext + '?') || pathname.includes(ext + '&') || pathname.includes(ext + '/'));
        if (!hasValidExt) {
            return false;
        }

        return true;
    } catch (e) {
        return false;
    }
}

/**
 * Validate image URL for proxy (SSRF prevention and domain whitelist)
 */
export function isAllowedImageUrl(rawUrl) {
    try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return false;
        }
        const hostname = parsed.hostname.toLowerCase();

        if (
            hostname === 'localhost' ||
            hostname === '127.0.0.1' ||
            hostname === '0.0.0.0' ||
            hostname === '169.254.169.254' ||
            hostname.endsWith('.local') ||
            hostname.endsWith('.internal') ||
            /^10\./.test(hostname) ||
            /^192\.168\./.test(hostname) ||
            /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(hostname) ||
            /^127\./.test(hostname) ||
            hostname.includes(':')
        ) {
            return false;
        }

        const allowedImageDomains = [
            'server-hi-speed-iran.info',
            'tmdb.org',
            'themoviedb.org',
            'image.tmdb.org',
            'placehold.co'
        ];

        return allowedImageDomains.some(d => hostname === d || hostname.endsWith('.' + d));
    } catch (e) {
        return false;
    }
}
