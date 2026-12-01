/**
 * CORS and Security Headers Configuration
 * Hardened CORS policy: Authenticated/sensitive endpoints restrict Access-Control-Allow-Origin
 * to trusted origins (https://mwri.app) and enable Access-Control-Allow-Credentials.
 */

const ALLOWED_ORIGINS = [
    'https://mwri.app',
    'https://mwri-nama.mmdproiran.workers.dev'
];

/**
 * Check if the request origin matches allowed domains or localhost
 */
export function isAllowedOrigin(origin) {
    if (!origin) return false;
    try {
        const url = new URL(origin);
        // Allow official domains
        if (ALLOWED_ORIGINS.includes(url.origin)) return true;
        // Allow local development ports
        if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') return true;
    } catch (e) {}
    return false;
}

/**
 * Check if the URL path represents an authenticated or sensitive API endpoint
 */
export function isSensitivePath(pathname) {
    return (
        pathname.startsWith('/api/auth/') ||
        pathname.startsWith('/api/admin/') ||
        pathname.startsWith('/api/user/') ||
        pathname.startsWith('/api/comments') ||
        pathname.startsWith('/api/pay/')
    );
}

/**
 * Media types whose bytes are text and therefore must be decoded as UTF-8 by every
 * client — not only browsers. Cloudflare's static-asset layer (and several
 * upstream APIs) send a bare `text/html` / `text/css` / `application/json` with no
 * `charset` parameter; curl, PowerShell, scrapers and AI agents then fall back to
 * Latin-1, so the UTF-8 bytes of Persian text are shown as accented Latin letters
 * (the site-wide mojibake incident). The server must always label its text.
 */
const TEXT_MEDIA_TYPE_RE = /^(?:text\/[a-z0-9.+-]+|application\/(?:json|ld\+json|javascript|xml|xhtml\+xml|rss\+xml|atom\+xml)|image\/svg\+xml)$/i;

/**
 * The one place where the UTF-8 label of a text response is spelled out.
 *
 * Every handler that builds a body by hand must take its `Content-Type` from
 * here instead of typing the string again, so `text/html`, `text/plain`,
 * `application/json` and `text/vtt` can never be sent without `charset=utf-8`
 * (an unlabelled `text/html` makes curl/PowerShell/scrapers decode the Persian
 * page as Latin-1 — the site-wide mojibake incident). Responses that are copied
 * from somewhere else (static assets, upstream APIs) are covered by
 * `ensureUtf8Charset()` below, which `applySecurityHeaders()` always applies.
 */
export const UTF8_CONTENT_TYPES = Object.freeze({
    html: 'text/html; charset=utf-8',
    text: 'text/plain; charset=utf-8',
    json: 'application/json; charset=utf-8',
    vtt: 'text/vtt; charset=utf-8'
});

/**
 * Add `charset=utf-8` to a text-like `Content-Type` that lacks it. Idempotent:
 * a value that already declares a charset (any case/spacing) is left untouched,
 * and binary types (video/*, image/png, …) are never modified.
 */
export function ensureUtf8Charset(headers) {
    if (!headers || typeof headers.get !== 'function' || typeof headers.set !== 'function') return headers;
    const value = headers.get('Content-Type');
    if (!value) return headers;

    const parts = String(value).split(';');
    const mediaType = (parts[0] || '').trim();
    if (!mediaType || !TEXT_MEDIA_TYPE_RE.test(mediaType)) return headers;
    if (parts.slice(1).some(part => /^\s*charset\s*=/i.test(part))) return headers;

    headers.set('Content-Type', `${mediaType}; charset=utf-8`);
    return headers;
}

/**
 * Apply general HTTP security headers
 */
export function applySecurityHeaders(headers, isHtml = false) {
    headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('X-Frame-Options', 'SAMEORIGIN');
    headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');

    if (isHtml) {
        headers.set(
            'Content-Security-Policy',
            "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob: https:; " +
            "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://static.cloudflareinsights.com https://cdn.jsdelivr.net; " +
            "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
            "font-src 'self' data: https://fonts.gstatic.com; " +
            "img-src 'self' data: blob: https:; " +
            "media-src 'self' blob: https: http:; " +
            "connect-src 'self' https: wss:;"
        );
    }

    // Every text response that goes through this helper gets an explicit UTF-8
    // label (html/css/js/json/txt/vtt/svg), so non-browser clients cannot decode
    // Persian as Latin-1. Binary types are untouched.
    ensureUtf8Charset(headers);
}

/**
 * Read a JSON request body without ever exposing the parser's message.
 *
 * `await request.json()` throws on malformed input (`{"error":"… Expected property
 * name … at position 1"}`) and the old handlers turned that into a 500 with the
 * English internals in the body. Every handler must answer 400 with a generic
 * Persian message instead, so the body is read once here and failures are just
 * `{ ok: false }`.
 *
 * @param {Request} request
 * @param {{ allowEmpty?: boolean }} [options] `allowEmpty` treats a missing body as
 *        `{}` (used by admin endpoints whose body is optional); malformed JSON is
 *        still a failure.
 * @returns {Promise<{ ok: true, data: object } | { ok: false }>}
 */
export async function readJsonBody(request, options = {}) {
    const allowEmpty = options && options.allowEmpty === true;

    let text;
    try {
        text = await request.text();
    } catch (e) {
        return { ok: false };
    }

    if (!text || !text.trim()) {
        return allowEmpty ? { ok: true, data: {} } : { ok: false };
    }

    let data;
    try {
        data = JSON.parse(text);
    } catch (e) {
        return { ok: false };
    }

    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
        return { ok: false };
    }

    return { ok: true, data };
}

/** The one generic body used for every malformed request body. */
export const INVALID_BODY_MESSAGE = 'درخواست نامعتبر است.';

/**
 * Create CORS response headers based on request path and origin
 */
export function createCorsHeaders(request) {
    const headers = new Headers();
    if (!request) {
        headers.set('Access-Control-Allow-Origin', '*');
        return headers;
    }

    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    const sensitive = isSensitivePath(url.pathname);

    if (sensitive) {
        if (origin && isAllowedOrigin(origin)) {
            headers.set('Access-Control-Allow-Origin', origin);
            headers.set('Access-Control-Allow-Credentials', 'true');
            headers.set('Vary', 'Origin');
        } else {
            // Default to primary site for sensitive operations
            headers.set('Access-Control-Allow-Origin', 'https://mwri.app');
            headers.set('Access-Control-Allow-Credentials', 'true');
            headers.set('Vary', 'Origin');
        }
    } else {
        // Public routes (proxy, stream, tmdb-backdrop, enamad-logo) allow wildcard
        headers.set('Access-Control-Allow-Origin', '*');
    }

    headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Session-Token, Range');
    headers.set('Access-Control-Max-Age', '86400');

    return headers;
}

/**
 * Handle preflight OPTIONS requests
 */
export function handleCorsPreflight(request) {
    const corsHeaders = createCorsHeaders(request);
    return new Response(null, {
        status: 204,
        headers: corsHeaders
    });
}

/**
 * Standard JSON Response with proper CORS and Security Headers
 */
export function jsonResponse(data, status = 200, request = null, extraHeaders = {}) {
    if (typeof status === 'object' && status !== null) {
        extraHeaders = request || {};
        request = status;
        status = 200;
    }
    const corsHeaders = createCorsHeaders(request);
    corsHeaders.set('Content-Type', UTF8_CONTENT_TYPES.json);

    // Merge extra headers (e.g. Set-Cookie, Cache-Control)
    if (extraHeaders instanceof Headers) {
        for (const [key, value] of extraHeaders.entries()) {
            corsHeaders.append(key, value);
        }
    } else if (typeof extraHeaders === 'object' && extraHeaders !== null) {
        for (const [key, value] of Object.entries(extraHeaders)) {
            if (Array.isArray(value)) {
                value.forEach(v => corsHeaders.append(key, v));
            } else {
                corsHeaders.set(key, value);
            }
        }
    }

    applySecurityHeaders(corsHeaders, false);

    return new Response(JSON.stringify(data), {
        status,
        headers: corsHeaders
    });
}
