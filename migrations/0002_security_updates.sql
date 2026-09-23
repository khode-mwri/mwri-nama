-- =============================================================================
-- Migration: 0002_security_updates.sql
-- Description: Add session expiration, rate limiting table, and performance/security indexes
-- =============================================================================

-- 1. Ensure sessions has expires_at column & index
-- Note: In SQLite, if column already exists this might fail in manual execution, so safe creation:
-- ALTER TABLE sessions ADD COLUMN expires_at DATETIME;
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_sessions_token_lookup ON sessions(token);

-- 2. Create Rate Limits Table for Brute-force & Flooding Prevention
CREATE TABLE IF NOT EXISTS rate_limits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action TEXT NOT NULL,
    key TEXT NOT NULL,
    attempts INTEGER DEFAULT 1,
    first_attempt_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    last_attempt_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    locked_until DATETIME,
    UNIQUE(action, key)
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_action_key ON rate_limits(action, key);
CREATE INDEX IF NOT EXISTS idx_rate_limits_locked ON rate_limits(locked_until);

-- 3. Ensure Strict Unique Constraints and Fast Indexes on Users
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_unique ON users(username) WHERE username IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_unique ON users(email);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone_unique ON users(phone) WHERE phone IS NOT NULL;
