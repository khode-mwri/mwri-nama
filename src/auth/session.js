/**
 * Session Management & Authentication Helpers
 * - HttpOnly, Secure, SameSite=Lax Cookie Management
 * - Token extraction (restricted query-string token strictly to /api/stream)
 * - Session expiration validation & automatic purge
 */

/**
 * Extract session token securely from Request
 * Token is read from Authorization header, Cookie, or X-Session-Token.
 * Query string (?token=) is STRICTLY restricted to /api/stream for native HTML5 video player.
 */
export function getSessionToken(request) {
    if (!request) return null;

    // 1. Authorization: Bearer <token>
    const authHeader = request.headers.get('Authorization');
    if (authHeader) {
        const match = authHeader.match(/^Bearer\s+(.+)$/i);
        if (match && match[1]) return match[1].trim();
    }

    // 2. Cookie header: token=<token>
    const cookieHeader = request.headers.get('Cookie');
    if (cookieHeader) {
        const cookies = cookieHeader.split(';');
        for (const cookie of cookies) {
            const [name, val] = cookie.trim().split('=');
            if (name === 'token' || name === 'mwri_token' || name === 'session_token') {
                if (val && val.trim()) return decodeURIComponent(val.trim());
            }
        }
    }

    // 3. Custom Header: X-Session-Token
    const customHeader = request.headers.get('X-Session-Token');
    if (customHeader && customHeader.trim()) {
        return customHeader.trim();
    }

    // 4. Query String: ONLY allowed for /api/stream
    try {
        const url = new URL(request.url);
        if (url.pathname.startsWith('/api/stream')) {
            const queryToken = url.searchParams.get('token');
            if (queryToken && queryToken.trim()) {
                return queryToken.trim();
            }
        }
    } catch (e) {}

    return null;
}

/**
 * Build Set-Cookie header string for session token
 */
export function createSessionCookie(token, maxAgeSeconds = 2592000) { // 30 days
    return `token=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

/**
 * Build Set-Cookie header string to clear session token
 */
export function clearSessionCookie() {
    return 'token=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0';
}

/**
 * Create a new session in D1 with a 30-day expiration
 */
export async function createSession(db, userId, daysValid = 30) {
    if (!db || !userId) throw new Error('Database and userId are required to create session');
    const token = crypto.randomUUID();
    await db.prepare(`
        INSERT INTO sessions (token, user_id, expires_at)
        VALUES (?, ?, datetime('now', '+' || ? || ' days'))
    `).bind(token, userId, daysValid).run();

    return token;
}

/**
 * Authenticate current request user against D1 database
 * Validates session expiry and deletes stale sessions
 */
export async function getAuthUser(request, db) {
    const token = getSessionToken(request);
    if (!token) return null;
    if (token === 'mock_admin_token' || token.startsWith('mock_')) return null;
    if (!db) return null;

    const row = await db.prepare(`
        SELECT u.id, u.username, u.name, u.email, u.phone, u.role, 
               u.subscription_status, u.subscription_plan, u.subscription_expires_at, 
               u.is_blocked, s.expires_at AS session_expires_at
        FROM sessions s
        JOIN users u ON s.user_id = u.id
        WHERE s.token = ?
    `).bind(token).first();

    if (!row) return null;

    // Validate Session Expiration
    if (row.session_expires_at) {
        const expTime = new Date(row.session_expires_at).getTime();
        if (Date.now() > expTime) {
            // Expired! Delete session record
            db.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run().catch(() => {});
            return null;
        }
    }

    // Check if subscription has expired
    if (row.subscription_status === 'active' && row.subscription_expires_at) {
        const expiresTime = new Date(row.subscription_expires_at).getTime();
        if (Date.now() > expiresTime) {
            row.subscription_status = 'expired';
            db.prepare("UPDATE users SET subscription_status = 'expired' WHERE id = ?").bind(row.id).run().catch(() => {});
        }
    }

    return row;
}

/**
 * Delete expired sessions from database (called by background cron autopilot)
 */
export async function purgeExpiredSessions(db) {
    if (!db) return;
    try {
        await db.prepare(`
            DELETE FROM sessions 
            WHERE expires_at IS NOT NULL AND datetime(expires_at) < CURRENT_TIMESTAMP
        `).run();
    } catch (e) {
        console.warn('purgeExpiredSessions error:', e);
    }
}
