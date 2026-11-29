/**
 * D1-Backed Rate Limiting & Brute-Force Protection
 */

/**
 * Get Client IP Address from Cloudflare Request
 */
export function getClientIp(request) {
    if (!request) return 'unknown';
    return (
        request.headers.get('CF-Connecting-IP') ||
        request.headers.get('x-real-ip') ||
        request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
        'unknown'
    );
}

/**
 * Check if the requested action is rate-limited
 * Returns { allowed: boolean, retryAfterSec?: number, error?: string }
 */
export async function checkRateLimit(db, action, key, maxAttempts = 5, windowMinutes = 15, lockMinutes = 15) {
    if (!db) return { allowed: true };

    try {
        const record = await db.prepare(
            'SELECT attempts, first_attempt_at, last_attempt_at, locked_until FROM rate_limits WHERE action = ? AND key = ?'
        ).bind(action, key).first();

        if (!record) {
            return { allowed: true };
        }

        const now = Date.now();

        // Check if currently locked
        if (record.locked_until) {
            const lockTime = new Date(record.locked_until).getTime();
            if (now < lockTime) {
                const retryAfterSec = Math.max(1, Math.ceil((lockTime - now) / 1000));
                const remainingMinutes = Math.ceil(retryAfterSec / 60);
                return {
                    allowed: false,
                    retryAfterSec,
                    error: `تعداد تلاش‌های ناموفق بیش از حد مجاز بوده است. لطفاً ${remainingMinutes} دقیقه دیگر مجدداً تلاش نمایید.`
                };
            } else {
                // Lock expired: reset record
                await db.prepare('DELETE FROM rate_limits WHERE action = ? AND key = ?').bind(action, key).run();
                return { allowed: true };
            }
        }

        // Check window expiration
        const firstAttemptTime = new Date(record.first_attempt_at).getTime();
        const windowMs = windowMinutes * 60 * 1000;
        if (now - firstAttemptTime > windowMs) {
            // Window has passed, clear old attempts
            await db.prepare('DELETE FROM rate_limits WHERE action = ? AND key = ?').bind(action, key).run();
            return { allowed: true };
        }

        // Check attempt threshold
        if (record.attempts >= maxAttempts) {
            const lockUntilDate = new Date(now + lockMinutes * 60 * 1000).toISOString();
            await db.prepare(
                'UPDATE rate_limits SET locked_until = ?, last_attempt_at = CURRENT_TIMESTAMP WHERE action = ? AND key = ?'
            ).bind(lockUntilDate, action, key).run();

            return {
                allowed: false,
                retryAfterSec: lockMinutes * 60,
                error: `تعداد تلاش‌های ناموفق بیش از حد مجاز (${maxAttempts} بار) بود. دسترسی شما به این بخش به مدت ${lockMinutes} دقیقه موقتاً مسدود شد.`
            };
        }

        return { allowed: true };
    } catch (e) {
        console.warn('Rate limit check error:', e);
        // Fail-open on database failure to avoid locking out legitimate users if D1 is having transient issues
        return { allowed: true };
    }
}

/**
 * Record a failed attempt towards the rate limit
 */
export async function recordFailedAttempt(db, action, key, maxAttempts = 5, lockMinutes = 15) {
    if (!db) return;
    try {
        await db.prepare(`
            INSERT INTO rate_limits (action, key, attempts, first_attempt_at, last_attempt_at)
            VALUES (?, ?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
            ON CONFLICT(action, key) DO UPDATE SET
                attempts = attempts + 1,
                last_attempt_at = CURRENT_TIMESTAMP,
                locked_until = CASE 
                    WHEN attempts + 1 >= ? THEN datetime('now', '+' || ? || ' minutes')
                    ELSE locked_until 
                END
        `).bind(action, key, maxAttempts, lockMinutes).run();
    } catch (e) {
        console.warn('Record failed attempt error:', e);
    }
}

/**
 * Clear rate limit record on successful action (e.g. successful login)
 */
export async function clearRateLimit(db, action, key) {
    if (!db) return;
    try {
        await db.prepare('DELETE FROM rate_limits WHERE action = ? AND key = ?').bind(action, key).run();
    } catch (e) {
        console.warn('Clear rate limit error:', e);
    }
}

/**
 * Purge stale rate limit rows (called by background cron)
 */
export async function purgeStaleRateLimits(db) {
    if (!db) return;
    try {
        await db.prepare(`
            DELETE FROM rate_limits 
            WHERE (locked_until IS NOT NULL AND datetime(locked_until) < CURRENT_TIMESTAMP)
               OR (locked_until IS NULL AND datetime(last_attempt_at, '+2 hours') < CURRENT_TIMESTAMP)
        `).run();
    } catch (e) {
        console.warn('Purge rate limits error:', e);
    }
}
