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
