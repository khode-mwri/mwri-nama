/**
 * Cryptographic and Security Utilities
 * - PBKDF2 Password Hashing with 100,000 iterations & salt
 * - Constant-Time String & Buffer Comparison
 * - Cryptographically Secure 6-Digit OTP Generator
 * - Input Sanitization & HTML Escaping
 */

/**
 * Constant-time comparison between two strings to prevent timing attacks
 */
export function timingSafeEqualStr(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const aLen = a.length;
    const bLen = b.length;
    let diff = aLen ^ bLen;
    for (let i = 0; i < Math.max(aLen, bLen); i++) {
        const charA = a.charCodeAt(i % aLen) || 0;
        const charB = b.charCodeAt(i % bLen) || 0;
        diff |= charA ^ charB;
    }
    return diff === 0;
}

/**
 * Hash password using PBKDF2 with SHA-256 and 100,000 iterations
 * Output format: pbkdf2$iterations$saltHex$hashHex
 */
export async function hashPassword(password, iterations = 100000) {
    if (!password || typeof password !== 'string') {
        throw new Error('Password must be a non-empty string');
    }

    const salt = new Uint8Array(16);
    crypto.getRandomValues(salt);
    const saltHex = Array.from(salt).map(b => b.toString(16).padStart(2, '0')).join('');

    const keyMaterial = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(password),
        { name: 'PBKDF2' },
        false,
        ['deriveBits']
    );

    const derivedBits = await crypto.subtle.deriveBits(
        {
            name: 'PBKDF2',
            salt: salt,
            iterations: iterations,
            hash: 'SHA-256'
        },
        keyMaterial,
        256
    );

    const hashHex = Array.from(new Uint8Array(derivedBits)).map(b => b.toString(16).padStart(2, '0')).join('');
    return `pbkdf2$${iterations}$${saltHex}$${hashHex}`;
}

/**
 * Verify password against stored hash with gradual migration from legacy SHA-256
 * Returns { valid: boolean, needsUpgrade: boolean }
 */
export async function verifyPassword(password, storedHash) {
    if (!password || !storedHash) {
        return { valid: false, needsUpgrade: false };
    }

    const cleanStoredHash = String(storedHash).trim();

    // 1. Modern PBKDF2 Hash Check
    if (cleanStoredHash.startsWith('pbkdf2$')) {
        const parts = cleanStoredHash.split('$');
        if (parts.length !== 4) {
            return { valid: false, needsUpgrade: false };
        }
        const iterations = parseInt(parts[1], 10) || 100000;
        const saltHex = parts[2];
        const expectedHashHex = parts[3];

        const saltMatch = saltHex.match(/.{1,2}/g);
        if (!saltMatch) return { valid: false, needsUpgrade: false };
        const salt = new Uint8Array(saltMatch.map(byte => parseInt(byte, 16)));

        const keyMaterial = await crypto.subtle.importKey(
            'raw',
            new TextEncoder().encode(password),
            { name: 'PBKDF2' },
            false,
            ['deriveBits']
        );

        const derivedBits = await crypto.subtle.deriveBits(
            {
                name: 'PBKDF2',
                salt: salt,
                iterations: iterations,
                hash: 'SHA-256'
            },
            keyMaterial,
            256
        );

        const actualHashHex = Array.from(new Uint8Array(derivedBits)).map(b => b.toString(16).padStart(2, '0')).join('');
        const valid = timingSafeEqualStr(actualHashHex, expectedHashHex);
        return { valid, needsUpgrade: false };
    }

    // 2. Legacy Raw SHA-256 Check (64 hex characters) for Gradual Migration
    if (/^[a-f0-9]{64}$/i.test(cleanStoredHash)) {
        const msgBuffer = new TextEncoder().encode(password);
        const hashBuffer = await crypto.subtle.digest('SHA-256', msgBuffer);
        const hashArray = Array.from(new Uint8Array(hashBuffer));
        const legacyHash = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');

        const valid = timingSafeEqualStr(legacyHash.toLowerCase(), cleanStoredHash.toLowerCase());
        return { valid, needsUpgrade: valid };
    }

    // 3. Fallback for potential legacy plain string match (auto-upgrades to PBKDF2)
    if (cleanStoredHash === password) {
        return { valid: true, needsUpgrade: true };
    }

    return { valid: false, needsUpgrade: false };
}

/**
 * Generate cryptographically secure 6-digit OTP code using crypto.getRandomValues
 */
export function generateSecureOtp(digits = 6) {
    const range = Math.pow(10, digits) - Math.pow(10, digits - 1); // 900,000 for 6 digits
    const min = Math.pow(10, digits - 1); // 100,000
    const maxUint32 = 0xFFFFFFFF;
    const limit = maxUint32 - (maxUint32 % range);

    const buffer = new Uint32Array(1);
    let val;
    do {
        crypto.getRandomValues(buffer);
        val = buffer[0];
    } while (val >= limit);

    const code = (min + (val % range)).toString();
    return code;
}

/**
 * Sanitize and escape user text content to eliminate XSS risks
 */
export function escapeHtml(str) {
    if (!str || typeof str !== 'string') return '';
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

/**
 * Sanitize plain comment input: remove control chars, limit length, escape HTML
 */
export function sanitizeCommentInput(rawText, maxLength = 1000) {
    if (!rawText || typeof rawText !== 'string') return '';
    // Trim and normalize whitespace
    let clean = rawText.trim().replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    // Enforce max length
    if (clean.length > maxLength) {
        clean = clean.substring(0, maxLength);
    }
    return escapeHtml(clean);
}

/* ===========================================================================
 * Client Authorisation Guard & Upstream Endpoint Whitelist
 * ---------------------------------------------------------------------------
 * Threat model (pre-public-repo hardening): the site URL gets pasted into AI
 * agents / scrapers, which then curl the public API. The legacy
 * `isAuthorizedClientRequest` in src/utils/helpers.js returned `true` whenever
 * BOTH the Origin and the Referer header were absent — which is exactly what
 * curl, python-requests and most AI agents send — so every one of them got a
 * free pass to /api/proxy, /api/stream and /api/extra-sources.
 *
 * The hardened guard below has no such bypass:
 *   accepted  ⇐  `Sec-Fetch-Site: same-origin | none`     (browser metadata)
 *   accepted  ⇐  Origin/Referer host is trusted           (mwri.app,
 *                                                          *.mwri.app,
 *                                                          *.workers.dev,
 *                                                          localhost, 127.0.0.1)
 *   accepted  ⇐  `X-Mwri-Client` HMAC, only through
 *                `isAuthorizedClientRequestWithEnv()` and only when the Worker
 *                has a CLIENT_SIGNING_KEY secret bound (see below).
 *   rejected  ⇐  everything else.
 *
 * Stated openly: `Sec-Fetch-Site` is client-controlled and a determined
 * attacker can forge it, so it is a convenience check for real browsers, not a
 * security boundary. The controls that actually protect data are
 * `validateProxyEndpoint()` (only known upstream path shapes), the session /
 * admin checks and the per-IP rate limits enforced in src/proxy/routes.js.
 * =========================================================================== */

/** Hostnames whose Origin/Referer the site trusts. Keep in sync with the app's origin. */
const TRUSTED_CLIENT_HOSTS = ['mwri.app', 'localhost', '127.0.0.1'];

/** Maximum length of an upstream `/api/proxy?endpoint=` value (defence in depth). */
const PROXY_ENDPOINT_MAX_LENGTH = 200;

/** Client escape-hatch header / HMAC context. See isAuthorizedClientRequestWithEnv(). */
const CLIENT_ESCAPE_HATCH_HEADER = 'X-Mwri-Client';
const CLIENT_ESCAPE_HATCH_CONTEXT = 'mwri-client';

/**
 * True when `urlStr` parses as an http(s) URL whose host is one of the trusted
 * client origins. This is the same trusted set the legacy helper used, minus
 * the "no Origin and no Referer" bypass.
 */
export function isTrustedClientOrigin(urlStr) {
    if (typeof urlStr !== 'string') return false;
    if (urlStr.length === 0 || urlStr.length > 2048) return false;
    try {
        const parsed = new URL(urlStr);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
        const hostname = parsed.hostname.toLowerCase();
        if (TRUSTED_CLIENT_HOSTS.includes(hostname)) return true;
        if (hostname.endsWith('.mwri.app')) return true;
        if (hostname.endsWith('.workers.dev')) return true;
        return false;
    } catch (e) {
        return false;
    }
}

/**
 * True when the browser's Fetch Metadata says the request came from this same
 * origin (sub-resource, e.g. the player fetching /api/stream) or from a
 * user-initiated navigation (`none`, e.g. opening a media URL directly).
 */
function hasSameOriginFetchMetadata(request) {
    try {
        const site = request.headers.get('Sec-Fetch-Site');
        return site === 'same-origin' || site === 'none';
    } catch (e) {
        return false;
    }
}

/**
 * Hardened client guard (synchronous, no secrets). Replaces the old helper for
 * every security-sensitive route: a request with no Origin, no Referer and no
 * `Sec-Fetch-Site` header — i.e. curl / an AI scraper — is REJECTED.
 */
export function isAuthorizedClientRequest(request) {
    if (!request || typeof request.headers?.get !== 'function') return false;

    if (hasSameOriginFetchMetadata(request)) return true;

    try {
        const referer = request.headers.get('Referer');
        if (referer && isTrustedClientOrigin(referer)) return true;

        const origin = request.headers.get('Origin');
        if (origin && isTrustedClientOrigin(origin)) return true;
    } catch (e) {
        return false;
    }

    return false;
}

/** Hex-encode a byte buffer (lowercase, no separators). */
function bytesToHex(buffer) {
    let out = '';
    const bytes = new Uint8Array(buffer);
    for (let i = 0; i < bytes.length; i++) {
        out += bytes[i].toString(16).padStart(2, '0');
    }
    return out;
}

/**
 * The daily message that `X-Mwri-Client` signs:
 *   HMAC_SHA256(secret, "mwri-client" + floor(Date.now() / 86400000))
 * Exported so tooling/tests can reproduce it without guessing the format.
 */
export function clientEscapeHatchMessage(nowMs = Date.now()) {
    return CLIENT_ESCAPE_HATCH_CONTEXT + Math.floor(Number(nowMs) / 86400000);
}

async function hmacSha256Hex(secret, message) {
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
        'raw',
        encoder.encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
    );
    const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
    return bytesToHex(signature);
}

/**
 * Async guard used by the proxy routes because it can consult Worker secrets.
 *
 * Escape hatch: a trusted automated client (e.g. an uptime probe or the native
 * shell) may present
 *     X-Mwri-Client: HMAC_SHA256(CLIENT_SIGNING_KEY, "mwri-client" + floor(Date.now()/86400000))
 * This path exists ONLY when `env.CLIENT_SIGNING_KEY` is bound; when the secret
 * is unset the header is ignored, no secret is invented, and the request falls
 * back to the plain origin check (fail closed). Nothing is ever logged to the
 * client. The HMAC is not accepted by the synchronous `isAuthorizedClientRequest`
 * because that function has no access to `env`.
 */
export async function isAuthorizedClientRequestWithEnv(request, env) {
    if (!request || typeof request.headers?.get !== 'function') return false;

    const secret = env && typeof env.CLIENT_SIGNING_KEY === 'string'
        ? env.CLIENT_SIGNING_KEY.trim()
        : '';

    if (secret) {
        try {
            const provided = request.headers.get(CLIENT_ESCAPE_HATCH_HEADER);
            if (provided && /^[a-f0-9]{64}$/i.test(provided.trim())) {
                const expected = await hmacSha256Hex(secret, clientEscapeHatchMessage());
                if (timingSafeEqualStr(provided.trim().toLowerCase(), expected)) {
                    return true;
                }
            }
        } catch (e) {
            // Fall through to the normal origin check; never surface details.
        }
    }

    return isAuthorizedClientRequest(request);
}

/*
 * Upstream endpoint whitelist for /api/proxy.
 *
 * The accepted shapes are NOT guesses: they are exactly what the frontend in
 * js/api.js requests today —
 *   movie/by/filtres/<genreId>/<order>/<offset>   (getLatestMovies, getTop250,
 *   serie/by/filtres/<genreId>/<order>/<offset>    getEditorPicks, getByGenre)
 *   season/by/serie/<serieId>                     (getSerieSeasons)
 *   genre/all                                     (getAllGenres)
 *   search/<query>                                (search)
 * plus the item-detail shapes movie/<id> and serie/<id>. Anything else — free
 * form upstream paths, admin endpoints, `../`, `//`, encoded traversal — is a
 * scraping attempt and must be rejected (the route answers 400).
 */
const PROXY_PATH_PATTERNS = [
    /^movie\/by\/filtres\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+(?:\/[0-9]+)?$/,
    /^serie\/by\/filtres\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+(?:\/[0-9]+)?$/,
    /^movie\/[0-9]+$/,
    /^serie\/[0-9]+$/,
    /^season\/by\/serie\/[0-9]+$/,
    /^genres?(?:\/[A-Za-z0-9_-]{1,40})?$/
];

/** Only `count=<n>` may be forwarded; the frontend needs nothing else. */
const PROXY_QUERY_PART_PATTERN = /^count=[0-9]{1,3}$/;

/**
 * Validate an `/api/proxy?endpoint=` value.
 *
 * Accepts an optional `?count=<n>` suffix (that is how js/api.js sends the page
 * size). Rejects: non-strings, empty values, values longer than 200 chars,
 * literal or percent-encoded `..`, `//`, backslashes, NULs, unknown path shapes
 * and unknown query parameters.
 *
 * Returns boolean; callers answer 400 without echoing the value back.
 */
export function validateProxyEndpoint(endpoint) {
    if (typeof endpoint !== 'string') return false;
    const value = endpoint.trim();
    if (value.length === 0 || value.length > PROXY_ENDPOINT_MAX_LENGTH) return false;
    if (value.includes('..') || value.includes('//') || value.includes('\\') || value.includes('\0')) {
        return false;
    }

    const queryIndex = value.indexOf('?');
    const rawPath = queryIndex === -1 ? value : value.slice(0, queryIndex);
    const rawQuery = queryIndex === -1 ? '' : value.slice(queryIndex + 1);

    if (rawPath.length === 0) return false;
    if (rawPath.startsWith('/') || rawPath.endsWith('/')) return false;

    if (queryIndex !== -1) {
        if (!rawQuery) return false;
        const parts = rawQuery.split('&');
        if (parts.length > 3) return false;
        for (const part of parts) {
            if (!PROXY_QUERY_PART_PATTERN.test(part)) return false;
        }
    }

    // Decode once more so `%2e%2e%2f` / `%5c` style traversal cannot slip past
    // the literal checks above. `search/<query>` is URL-encoded twice upstream
    // (encodeURIComponent inside js/api.js, then again in buildProxyUrl), so a
    // legitimate title may contain %20/%2F — only traversal markers matter.
    let decodedPath;
    try {
        decodedPath = decodeURIComponent(rawPath);
    } catch (e) {
        return false;
    }
    if (decodedPath.includes('..') || decodedPath.includes('//') || decodedPath.includes('\\') || decodedPath.includes('\0')) {
        return false;
    }
    // `search/<query>` is opaque user text, so an encoded slash/dot there is
    // harmless data; every other path must not carry encoded separators.
    if (!rawPath.startsWith('search/') && /%2e|%2f|%5c|%00/i.test(rawPath)) {
        return false;
    }

    // Search is the only shape that carries user text, so cap the decoded query.
    if (rawPath.startsWith('search/')) {
        const rawQueryText = rawPath.slice('search/'.length);
        let decodedQuery;
        try {
            decodedQuery = decodeURIComponent(rawQueryText);
        } catch (e) {
            return false;
        }
        if (decodedQuery.length < 1 || decodedQuery.length > 80) return false;
        if (!/^search\/[^/]+$/.test(rawPath)) return false;
        return true;
    }

    return PROXY_PATH_PATTERNS.some(pattern => pattern.test(rawPath));
}
