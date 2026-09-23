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

/**
 * Parse video quality label from URL or filename
 */
export function parseF2MQuality(url) {
    const filename = (url || '').split('/').pop() || '';
    let res = 'کیفیت استاندارد';
    if (filename.includes('2160p') || filename.includes('4K')) res = '4K 2160p';
    else if (filename.includes('1080p')) res = '1080p Full HD';
    else if (filename.includes('720p')) res = '720p HD';
    else if (filename.includes('480p')) res = '480p SD';
    return res;
}

/**
 * Verify client request legitimacy to prevent malicious stream hotlinking
 */
export function isAuthorizedClientRequest(request) {
    const referer = request.headers.get('Referer');
    const origin = request.headers.get('Origin');
    const secFetchSite = request.headers.get('Sec-Fetch-Site');

    if (secFetchSite === 'same-origin' || secFetchSite === 'none') {
        return true;
    }

    const isDomainAllowed = (urlStr) => {
        if (!urlStr) return false;
        try {
            const parsed = new URL(urlStr);
            return (
                parsed.hostname === 'mwri.app' ||
                parsed.hostname.endsWith('.mwri.app') ||
                parsed.hostname.endsWith('.workers.dev') ||
                parsed.hostname === 'localhost' ||
                parsed.hostname === '127.0.0.1'
            );
        } catch (e) {
            return false;
        }
    };

    if (referer && isDomainAllowed(referer)) return true;
    if (origin && isDomainAllowed(origin)) return true;

    // Direct browser media requests with no referer are allowed for native video controls
    if (!referer && !origin) return true;

    return false;
}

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
        const allowedMediaDomains = [
            'giftmond.ir',
            'dl150m.info',
            'dl175m.info',
            'cdnhost.lol',
            'freeverss.online',
            'abrtech.top',
            'server-hi-speed-iran.info'
        ];

        const isWhitelisted = allowedMediaDomains.some(d => hostname === d || hostname.endsWith('.' + d));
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
