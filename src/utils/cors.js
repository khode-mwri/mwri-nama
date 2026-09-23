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
}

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
    corsHeaders.set('Content-Type', 'application/json; charset=utf-8');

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
