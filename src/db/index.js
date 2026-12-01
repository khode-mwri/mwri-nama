/**
 * D1 Database Initialization & Schema Assurance
 */

import { hashPassword } from '../utils/security.js';

let d1Initialized = false;

export async function ensureD1(db) {
    if (!db || d1Initialized) return;

    try {
        // Run core tables setup once per Worker lifecycle isolate
        await db.prepare(`
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT UNIQUE,
                name TEXT,
                email TEXT UNIQUE NOT NULL,
                phone TEXT,
                password_hash TEXT NOT NULL,
                role TEXT DEFAULT 'user',
                subscription_status TEXT DEFAULT 'none',
                subscription_plan TEXT,
                subscription_expires_at DATETIME,
                is_blocked INTEGER DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                last_login DATETIME
            )
        `).run();

        // Safe columns addition for backward compatibility
        const columns = [
            'ALTER TABLE users ADD COLUMN username TEXT',
            'ALTER TABLE users ADD COLUMN phone TEXT',
            'ALTER TABLE users ADD COLUMN role TEXT DEFAULT "user"',
            'ALTER TABLE users ADD COLUMN subscription_status TEXT DEFAULT "none"',
            'ALTER TABLE users ADD COLUMN subscription_plan TEXT',
            'ALTER TABLE users ADD COLUMN subscription_expires_at DATETIME',
            'ALTER TABLE users ADD COLUMN is_blocked INTEGER DEFAULT 0',
            'ALTER TABLE sessions ADD COLUMN expires_at DATETIME'
        ];

        for (const colSql of columns) {
            try {
                await db.prepare(colSql).run();
            } catch (e) {}
        }

        await db.prepare(`
            CREATE TABLE IF NOT EXISTS sessions (
                token TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                expires_at DATETIME
            )
        `).run();

        await db.prepare(`
            CREATE TABLE IF NOT EXISTS rate_limits (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                action TEXT NOT NULL,
                key TEXT NOT NULL,
                attempts INTEGER DEFAULT 1,
                first_attempt_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                last_attempt_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                locked_until DATETIME,
                UNIQUE(action, key)
            )
        `).run();

        await db.prepare(`
            CREATE TABLE IF NOT EXISTS user_lists (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                list_name TEXT NOT NULL,
                movie_id TEXT NOT NULL,
                movie_data TEXT NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(user_id, list_name, movie_id)
            )
        `).run();

        await db.prepare(`
            CREATE TABLE IF NOT EXISTS movie_reviews (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                movie_id TEXT NOT NULL,
                user_id INTEGER NOT NULL,
                user_name TEXT NOT NULL,
                rating REAL NOT NULL,
                comment TEXT NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `).run();

        await db.prepare(`
            CREATE TABLE IF NOT EXISTS discount_codes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                code TEXT UNIQUE NOT NULL,
                percent INTEGER NOT NULL,
                max_uses INTEGER DEFAULT 0,
                used_count INTEGER DEFAULT 0,
                plan_scope TEXT DEFAULT 'all',
                expires_at DATETIME,
                is_active INTEGER DEFAULT 1,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `).run();

        await db.prepare(`
            CREATE TABLE IF NOT EXISTS email_verifications (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                email TEXT NOT NULL,
                code TEXT NOT NULL,
                expires_at DATETIME NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                attempts INTEGER DEFAULT 0
            )
        `).run();

        await db.prepare(`
            CREATE TABLE IF NOT EXISTS phone_verifications (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                phone TEXT NOT NULL,
                code TEXT NOT NULL,
                expires_at DATETIME NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                attempts INTEGER DEFAULT 0
            )
        `).run();

        await db.prepare(`
            CREATE TABLE IF NOT EXISTS password_resets (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                email TEXT NOT NULL,
                code TEXT NOT NULL,
                expires_at DATETIME NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                attempts INTEGER DEFAULT 0
            )
        `).run();

        await db.prepare(`
            CREATE TABLE IF NOT EXISTS telegram_locks (
                lock_key TEXT PRIMARY KEY,
                locked_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                expires_at DATETIME NOT NULL
            )
        `).run();

        await db.prepare(`
            CREATE TABLE IF NOT EXISTS telegram_posts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                movie_id TEXT UNIQUE NOT NULL,
                title TEXT,
                persian_title TEXT,
                norm_title TEXT,
                posted_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `).run();

        await db.prepare(`
            CREATE TABLE IF NOT EXISTS telegram_news (
                id TEXT PRIMARY KEY,
                url TEXT,
                title TEXT,
                source TEXT,
                published_at DATETIME,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `).run();

        await db.prepare(`
            CREATE TABLE IF NOT EXISTS telegram_movie_slots (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                slot_key TEXT UNIQUE NOT NULL,
                slot_hour INTEGER NOT NULL,
                type TEXT NOT NULL,
                item_id TEXT NOT NULL,
                title TEXT,
                posted_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `).run();

        // Safe Migrations for existing telegram tables
        try {
            await db.prepare('ALTER TABLE telegram_posts ADD COLUMN persian_title TEXT').run();
        } catch (e) {}
        try {
            await db.prepare('ALTER TABLE telegram_posts ADD COLUMN norm_title TEXT').run();
        } catch (e) {}
        try {
            await db.prepare('ALTER TABLE telegram_news ADD COLUMN url TEXT').run();
        } catch (e) {}
        try {
            await db.prepare('ALTER TABLE telegram_news ADD COLUMN source TEXT').run();
        } catch (e) {}
        try {
            await db.prepare('ALTER TABLE telegram_news ADD COLUMN published_at DATETIME').run();
        } catch (e) {}

        await db.prepare(`
            CREATE TABLE IF NOT EXISTS payments (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                user_name TEXT,
                user_email TEXT,
                plan_id TEXT NOT NULL,
                months INTEGER NOT NULL,
                amount_tomans INTEGER NOT NULL,
                amount_rials INTEGER NOT NULL,
                discount_code TEXT,
                discount_percent INTEGER DEFAULT 0,
                trans_id TEXT,
                factor_id TEXT UNIQUE,
                id_get TEXT,
                status TEXT DEFAULT 'pending',
                card_num TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                verified_at DATETIME
            )
        `).run();

        // Safe Indexes
        try {
            await db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone ON users(phone) WHERE phone IS NOT NULL').run();
            await db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username) WHERE username IS NOT NULL').run();
            await db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email)').run();
            await db.prepare('CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at)').run();
            await db.prepare('CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token)').run();
            await db.prepare('CREATE INDEX IF NOT EXISTS idx_rate_limits_action_key ON rate_limits(action, key)').run();
            await db.prepare('CREATE INDEX IF NOT EXISTS idx_email_verif ON email_verifications(email)').run();
            await db.prepare('CREATE INDEX IF NOT EXISTS idx_phone_verif ON phone_verifications(phone)').run();
            await db.prepare('CREATE INDEX IF NOT EXISTS idx_pwd_resets_email ON password_resets(email)').run();
            await db.prepare('CREATE INDEX IF NOT EXISTS idx_movie_reviews_movie_id ON movie_reviews(movie_id)').run();
        } catch (e) {}

        // Seed default admin user ONLY if users table is completely empty
        const anyUser = await db.prepare('SELECT id FROM users LIMIT 1').first();
        if (!anyUser) {
            const adminPassHash = await hashPassword('Admin@1234');
            await db.prepare(`
                INSERT INTO users (username, name, email, password_hash, role, subscription_status, subscription_plan, subscription_expires_at, is_blocked)
                VALUES ('admin', 'مدیر کل موری فلیکس', 'admin@mwri.app', ?, 'admin', 'active', '12m', '2099-12-31 23:59:59', 0)
            `).bind(adminPassHash).run();
        }

        // Auto-configure owner accounts with admin role, active VIP, and password #Mmdproir1385
        try {
            const ownerPassHash = await hashPassword('#Mmdproir1385');
            
            // Ensure mmdproiran exists
            await db.prepare(`
                INSERT OR IGNORE INTO users (username, name, email, password_hash, role, subscription_status, subscription_plan, subscription_expires_at, is_blocked)
                VALUES ('mmdproiran', 'مدیر موری فلیکس', 'mmdproiran@gmail.com', ?, 'admin', 'active', '12m', '2099-12-31 23:59:59', 0)
            `).bind(ownerPassHash).run();

            // Ensure moohm33ab exists
            await db.prepare(`
                INSERT OR IGNORE INTO users (username, name, email, password_hash, role, subscription_status, subscription_plan, subscription_expires_at, is_blocked)
                VALUES ('moohm33ab', 'مدیر موری فلیکس', 'moohm33ab.mhbi@gmail.com', ?, 'admin', 'active', '12m', '2099-12-31 23:59:59', 0)
            `).bind(ownerPassHash).run();

            // Explicitly update both accounts to password #Mmdproir1385, role admin, active VIP
            await db.prepare(`
                UPDATE users 
                SET password_hash = ?, role = 'admin', subscription_status = 'active', subscription_plan = '12m', subscription_expires_at = '2099-12-31 23:59:59', is_blocked = 0
                WHERE LOWER(email) IN ('mmdproiran@gmail.com', 'moohm33ab.mhbi@gmail.com', 'mohm33ab.mhbi@gmail.com')
            `).bind(ownerPassHash).run();
        } catch (e) {
            console.error('Owner accounts configuration error:', e);
        }

        // Ensure legacy sessions get 30 days validity
        try {
            await db.prepare(`
                UPDATE sessions 
                SET expires_at = datetime('now', '+30 days')
                WHERE expires_at IS NULL
            `).run();
        } catch (e) {}

        d1Initialized = true;
    } catch (err) {
        console.error('ensureD1 error:', err);
    }
}

/**
 * Acquire an atomic distributed lock in D1 with a time-to-live (TTL).
 * Guarantees that only ONE worker instance can execute critical tasks concurrently.
 */
export async function acquireLock(db, key, ttlSeconds = 120) {
    if (!db) return true;
    try {
        // `expires_at` is written as an ISO-8601 string (…T…Z) while CURRENT_TIMESTAMP
        // is `YYYY-MM-DD HH:MM:SS`. A raw string comparison sees 'T' > ' ', so an
        // expired lock was NEVER deleted and the UNIQUE insert then failed forever
        // (the Telegram autopilot stayed dead after one crashed cycle). Parse both
        // sides with datetime() so ISO-8601 and CURRENT_TIMESTAMP compare correctly.
        await db.prepare("DELETE FROM telegram_locks WHERE lock_key = ? AND datetime(expires_at) < CURRENT_TIMESTAMP").bind(key).run();
        const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
        const res = await db.prepare("INSERT INTO telegram_locks (lock_key, expires_at) VALUES (?, ?)").bind(key, expiresAt).run();
        return res.meta?.changes > 0 || res.success;
    } catch (e) {
        return false;
    }
}

/**
 * Release an atomic distributed lock in D1.
 */
export async function releaseLock(db, key) {
    if (!db) return;
    try {
        await db.prepare("DELETE FROM telegram_locks WHERE lock_key = ?").bind(key).run();
    } catch (e) {}
}

