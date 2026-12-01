/**
 * Authentication and User Account Routes
 * - Hardened PBKDF2 Password Hashing & Constant-Time Verification
 * - Seamless Gradual Migration from Legacy SHA-256
 * - D1-Backed Rate Limiting & Brute-Force Defense
 * - Cryptographically Secure 6-Digit OTP Generator
 * - HttpOnly, Secure, SameSite=Lax Session Cookies with Expiration
 */

import { hashPassword, verifyPassword, generateSecureOtp, timingSafeEqualStr } from '../utils/security.js';
import { jsonResponse, readJsonBody, INVALID_BODY_MESSAGE } from '../utils/cors.js';
import { toEngDigits, normalizePhone, isIranianPhone } from '../utils/helpers.js';
import { createSessionCookie, clearSessionCookie, createSession, getAuthUser, getSessionToken } from './session.js';
import { checkRateLimit, recordFailedAttempt, clearRateLimit, getClientIp } from './rateLimiter.js';
import { sendResendOtpEmail, sendSmsOtp, DISPOSABLE_EMAIL_DOMAINS } from '../utils/notifications.js';

/**
 * Handle POST /api/auth/send-otp
 */
export async function handleSendOtp(request, env) {
    const clientIp = getClientIp(request);
    const rateCheck = await checkRateLimit(env.DB, 'send_otp', clientIp, 5, 15, 15);
    if (!rateCheck.allowed) {
        return jsonResponse({ error: rateCheck.error }, 429, request);
    }

    const parsedBody = await readJsonBody(request);
    if (!parsedBody.ok) {
        return jsonResponse({ error: INVALID_BODY_MESSAGE }, 400, request);
    }

    try {
        const { username, email, phone, identifier, password } = parsedBody.data;
        let cleanUsername = (username || '').trim().toLowerCase();
        let rawTarget = (phone || email || identifier || '').trim();
        const cleanPass = (password || '').trim();

        rawTarget = toEngDigits(rawTarget);
        const isPhone = isIranianPhone(rawTarget);

        if (isPhone) {
            // --- PHONE SMS OTP FLOW ---
            const cleanPhone = normalizePhone(rawTarget);
            if (!cleanPhone || !/^09\d{9}$/.test(cleanPhone)) {
                return jsonResponse({ error: 'فقط شماره‌های همراه معتبر ایران (با فرمت 09123456789) مجاز هستند.' }, 400, request);
            }

            // Anti-flood: 3-minute cooldown
            const recent = await env.DB.prepare(
                "SELECT id, created_at, CAST((strftime('%s', 'now') - strftime('%s', created_at)) AS INTEGER) as elapsed FROM phone_verifications WHERE phone = ? AND datetime(created_at, '+180 seconds') > CURRENT_TIMESTAMP ORDER BY id DESC LIMIT 1"
            ).bind(cleanPhone).first();

            if (recent) {
                const elapsed = Math.max(0, recent.elapsed || 0);
                const remaining = Math.max(1, 180 - elapsed);
                const mins = Math.floor(remaining / 60);
                const secs = remaining % 60;
                const timeText = mins > 0 ? `${mins} دقیقه و ${secs} ثانیه` : `${secs} ثانیه`;
                return jsonResponse({
                    error: `کد تایید اخیراً ارسال شده است. لطفاً ${timeText} دیگر مجدداً تلاش فرمایید.`,
                    retryAfterSeconds: remaining
                }, 429, request);
            }

            // Cryptographically secure 6-digit OTP
            const otpCode = generateSecureOtp(6);

            await env.DB.prepare('DELETE FROM phone_verifications WHERE phone = ?').bind(cleanPhone).run();
            await env.DB.prepare(
                "INSERT INTO phone_verifications (phone, code, expires_at) VALUES (?, ?, datetime('now', '+5 minutes'))"
            ).bind(cleanPhone, otpCode).run();

            const smsResult = await sendSmsOtp(env, cleanPhone, otpCode);

            return jsonResponse({
                success: true,
                message: `کد تایید ۶ رقمی به شماره ${cleanPhone} ارسال شد.`,
                target: cleanPhone,
                type: 'phone',
                cooldown: 180,
                provider: smsResult.provider
            }, 200, request);
        } else {
            // --- EMAIL OTP FLOW ---
            const cleanEmail = rawTarget.toLowerCase();
            const emailRegex = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
            if (!cleanEmail || !emailRegex.test(cleanEmail)) {
                return jsonResponse({ error: 'لطفاً یک آدرس ایمیل / جیمیل معتبر یا شماره موبایل ۱۱ رقمی ایران وارد فرمایید.' }, 400, request);
            }

            const domain = cleanEmail.split('@')[1];
            if (DISPOSABLE_EMAIL_DOMAINS.includes(domain)) {
                return jsonResponse({ error: 'استفاده از ایمیل‌های موقت/یکبارمصرف مجاز نیست. لطفاً از جیمیل واقعی استفاده کنید.' }, 400, request);
            }

            // Only validate username/password if user explicitly provided a password (Registration mode)
            if (cleanPass) {
                if (cleanPass.length < 4) {
                    return jsonResponse({ error: 'رمز عبور باید حداقل ۴ کاراکتر باشد.' }, 400, request);
                }
                if (!cleanUsername || cleanUsername.length < 3 || !/^[a-zA-Z0-9_]+$/.test(cleanUsername)) {
                    return jsonResponse({ error: 'نام کاربری باید حداقل ۳ کاراکتر و فقط شامل حروف انگلیسی، عدد یا زیرخط (_) باشد.' }, 400, request);
                }
            }

            // Anti-flood: 3-minute cooldown
            const recent = await env.DB.prepare(
                "SELECT id, created_at, CAST((strftime('%s', 'now') - strftime('%s', created_at)) AS INTEGER) as elapsed FROM email_verifications WHERE email = ? AND datetime(created_at, '+180 seconds') > CURRENT_TIMESTAMP ORDER BY id DESC LIMIT 1"
            ).bind(cleanEmail).first();

            if (recent) {
                const elapsed = Math.max(0, recent.elapsed || 0);
                const remaining = Math.max(1, 180 - elapsed);
                const mins = Math.floor(remaining / 60);
                const secs = remaining % 60;
                const timeText = mins > 0 ? `${mins} دقیقه و ${secs} ثانیه` : `${secs} ثانیه`;
                return jsonResponse({
                    error: `کد تایید اخیراً ارسال شده است. لطفاً ${timeText} دیگر مجدداً تلاش فرمایید.`,
                    retryAfterSeconds: remaining
                }, 429, request);
            }

            // Cryptographically secure 6-digit OTP
            const otpCode = generateSecureOtp(6);

            await env.DB.prepare('DELETE FROM email_verifications WHERE email = ?').bind(cleanEmail).run();
            await env.DB.prepare(
                "INSERT INTO email_verifications (email, code, expires_at) VALUES (?, ?, datetime('now', '+10 minutes'))"
            ).bind(cleanEmail, otpCode).run();

            const resendApiKey = env.RESEND_API_KEY;
            await sendResendOtpEmail(resendApiKey, cleanEmail, otpCode);

            return jsonResponse({
                success: true,
                message: `کد تایید ۶ رقمی به ایمیل ${cleanEmail} ارسال شد.`,
                target: cleanEmail,
                type: 'email',
                cooldown: 180
            }, 200, request);
        }
    } catch (err) {
        console.error('[auth] send-otp failed:', err);
        return jsonResponse({ error: 'خطا در ارسال کد تایید. لطفاً دوباره تلاش کنید.' }, 500, request);
    }
}

/**
 * Handle POST /api/auth/verify-otp
 */
export async function handleVerifyOtp(request, env) {
    const clientIp = getClientIp(request);
    const rateCheck = await checkRateLimit(env.DB, 'verify_otp', clientIp, 10, 15, 15);
    if (!rateCheck.allowed) {
        return jsonResponse({ error: rateCheck.error }, 429, request);
    }

    const parsedBody = await readJsonBody(request);
    if (!parsedBody.ok) {
        return jsonResponse({ error: INVALID_BODY_MESSAGE }, 400, request);
    }

    try {
        const { username, phone, email, identifier, code, password } = parsedBody.data;
        let cleanUsername = (username || '').trim().toLowerCase();
        let rawTarget = (phone || email || identifier || '').trim();
        let cleanCode = (code || '').trim();
        const cleanPass = (password || '').trim();

        rawTarget = toEngDigits(rawTarget);
        cleanCode = toEngDigits(cleanCode);

        if (!cleanCode || cleanCode.length < 5) {
            return jsonResponse({ error: 'کد تایید وارد شده نامعتبر است.' }, 400, request);
        }

        const isPhone = isIranianPhone(rawTarget);

        if (isPhone) {
            // --- VERIFY PHONE SMS OTP ---
            const cleanPhone = normalizePhone(rawTarget);

            const verif = await env.DB.prepare(
                'SELECT id, code, expires_at, attempts FROM phone_verifications WHERE phone = ? ORDER BY id DESC LIMIT 1'
            ).bind(cleanPhone).first();

            if (!verif) {
                return jsonResponse({ error: 'کد تاییدی برای این شماره یافت نشد یا منقضی شده است.' }, 404, request);
            }

            if (new Date(verif.expires_at).getTime() < Date.now()) {
                await env.DB.prepare('DELETE FROM phone_verifications WHERE phone = ?').bind(cleanPhone).run();
                return jsonResponse({ error: 'کد تایید منقضی شده است. لطفاً مجدداً درخواست ارسال کد دهید.' }, 400, request);
            }

            if (verif.attempts >= 5) {
                await env.DB.prepare('DELETE FROM phone_verifications WHERE phone = ?').bind(cleanPhone).run();
                return jsonResponse({ error: 'تعداد دفعات تلاش اشتباه بیش از حد مجاز بود. لطفاً کد جدید دریافت کنید.' }, 429, request);
            }

            // Constant-time verification
            if (!timingSafeEqualStr(verif.code, cleanCode)) {
                await env.DB.prepare('UPDATE phone_verifications SET attempts = attempts + 1 WHERE id = ?').bind(verif.id).run();
                await recordFailedAttempt(env.DB, 'verify_otp', clientIp);
                return jsonResponse({ error: 'کد تایید وارد شده اشتباه است. لطفاً دوباره بررسی کنید.' }, 400, request);
            }

            // Code valid: purge verification record
            await env.DB.prepare('DELETE FROM phone_verifications WHERE phone = ?').bind(cleanPhone).run();
            await clearRateLimit(env.DB, 'verify_otp', clientIp);

            // Find or register user
            const syntheticEmail = `${cleanPhone}@phone.mwri.app`;
            let userRecord = await env.DB.prepare(
                'SELECT id, username, name, email, phone, role, subscription_status, subscription_plan, subscription_expires_at, is_blocked FROM users WHERE phone = ? OR email = ?'
            ).bind(cleanPhone, syntheticEmail).first();

            if (userRecord) {
                if (userRecord.is_blocked === 1) {
                    return jsonResponse({ error: 'حساب کاربری شما مسدود شده است. لطفاً با پشتیبانی در تلگرام تماس بگیرید.' }, 403, request);
                }
            } else {
                if (!cleanUsername) {
                    cleanUsername = 'user_' + cleanPhone.slice(-6);
                }
                const existingU = await env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(cleanUsername).first();
                if (existingU) {
                    cleanUsername = cleanUsername + '_' + Math.floor(100 + Math.random() * 900);
                }

                const userPass = cleanPass || crypto.randomUUID().slice(0, 16);
                const passHash = await hashPassword(userPass);

                const insertRes = await env.DB.prepare(
                    "INSERT INTO users (username, name, email, phone, password_hash, role, subscription_status, subscription_plan, subscription_expires_at, is_blocked) VALUES (?, ?, ?, ?, ?, 'user', 'none', NULL, NULL, 0)"
                ).bind(cleanUsername, cleanUsername, syntheticEmail, cleanPhone, passHash).run();

                const userId = insertRes.meta.last_row_id;
                userRecord = {
                    id: userId,
                    username: cleanUsername,
                    name: cleanUsername,
                    email: syntheticEmail,
                    phone: cleanPhone,
                    role: 'user',
                    subscription_status: 'none',
                    subscription_plan: null,
                    subscription_expires_at: null,
                    is_blocked: 0
                };
            }

            const token = await createSession(env.DB, userRecord.id, 30);
            const cookieHeader = createSessionCookie(token);

            return jsonResponse({
                success: true,
                user: {
                    id: userRecord.id,
                    username: userRecord.username,
                    name: userRecord.name || userRecord.username,
                    email: userRecord.email,
                    phone: userRecord.phone || cleanPhone,
                    role: userRecord.role || 'user',
                    subscription_status: userRecord.subscription_status || 'none',
                    subscription_plan: userRecord.subscription_plan || null,
                    subscription_expires_at: userRecord.subscription_expires_at || null,
                    is_blocked: userRecord.is_blocked || 0
                },
                token
            }, 200, request, { 'Set-Cookie': cookieHeader });
        } else {
            // --- VERIFY EMAIL OTP ---
            const cleanEmail = rawTarget.toLowerCase();

            const verif = await env.DB.prepare(
                'SELECT id, code, expires_at, attempts FROM email_verifications WHERE email = ? ORDER BY id DESC LIMIT 1'
            ).bind(cleanEmail).first();

            if (!verif) {
                return jsonResponse({ error: 'کد تاییدی برای این ایمیل یافت نشد یا منقضی شده است.' }, 404, request);
            }

            if (new Date(verif.expires_at).getTime() < Date.now()) {
                await env.DB.prepare('DELETE FROM email_verifications WHERE email = ?').bind(cleanEmail).run();
                return jsonResponse({ error: 'کد تایید منقضی شده است. لطفاً مجدداً درخواست ارسال کد دهید.' }, 400, request);
            }

            if (verif.attempts >= 5) {
                await env.DB.prepare('DELETE FROM email_verifications WHERE email = ?').bind(cleanEmail).run();
                return jsonResponse({ error: 'تعداد دفعات تلاش اشتباه بیش از حد مجاز بود. لطفاً مجدداً کد جدید دریافت کنید.' }, 429, request);
            }

            // Constant-time verification
            if (!timingSafeEqualStr(verif.code, cleanCode)) {
                await env.DB.prepare('UPDATE email_verifications SET attempts = attempts + 1 WHERE id = ?').bind(verif.id).run();
                await recordFailedAttempt(env.DB, 'verify_otp', clientIp);
                return jsonResponse({ error: 'کد تایید وارد شده اشتباه است. لطفاً دوباره بررسی کنید.' }, 400, request);
            }

            await env.DB.prepare('DELETE FROM email_verifications WHERE email = ?').bind(cleanEmail).run();
            await clearRateLimit(env.DB, 'verify_otp', clientIp);

            // Find existing user by email
            let userRecord = await env.DB.prepare(
                'SELECT id, username, name, email, phone, role, subscription_status, subscription_plan, subscription_expires_at, is_blocked FROM users WHERE email = ?'
            ).bind(cleanEmail).first();

            if (userRecord) {
                if (userRecord.is_blocked === 1) {
                    return jsonResponse({ error: 'حساب کاربری شما مسدود شده است. لطفاً با پشتیبانی در تلگرام تماس بگیرید.' }, 403, request);
                }
            } else {
                if (!cleanUsername) {
                    cleanUsername = cleanEmail.split('@')[0].replace(/[^a-zA-Z0-9_]/g, '_');
                }
                const existingU = await env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(cleanUsername).first();
                if (existingU) {
                    cleanUsername = cleanUsername + '_' + Math.floor(100 + Math.random() * 900);
                }

                const userPass = cleanPass || crypto.randomUUID().slice(0, 16);
                const passHash = await hashPassword(userPass);

                const insertRes = await env.DB.prepare(
                    "INSERT INTO users (username, name, email, phone, password_hash, role, subscription_status, subscription_plan, subscription_expires_at, is_blocked) VALUES (?, ?, ?, NULL, ?, 'user', 'none', NULL, NULL, 0)"
                ).bind(cleanUsername, cleanUsername, cleanEmail, passHash).run();

                const userId = insertRes.meta.last_row_id;
                userRecord = {
                    id: userId,
                    username: cleanUsername,
                    name: cleanUsername,
                    email: cleanEmail,
                    phone: null,
                    role: 'user',
                    subscription_status: 'none',
                    subscription_plan: null,
                    subscription_expires_at: null,
                    is_blocked: 0
                };
            }

            const token = await createSession(env.DB, userRecord.id, 30);
            const cookieHeader = createSessionCookie(token);

            return jsonResponse({
                success: true,
                user: {
                    id: userRecord.id,
                    username: userRecord.username,
                    name: userRecord.name || userRecord.username,
                    email: userRecord.email,
                    phone: userRecord.phone,
                    role: userRecord.role || 'user',
                    subscription_status: userRecord.subscription_status || 'none',
                    subscription_plan: userRecord.subscription_plan || null,
                    subscription_expires_at: userRecord.subscription_expires_at || null,
                    is_blocked: userRecord.is_blocked || 0
                },
                token
            }, 200, request, { 'Set-Cookie': cookieHeader });
        }
    } catch (err) {
        console.error('[auth] verify-otp failed:', err);
        return jsonResponse({ error: 'خطا در تایید کد. لطفاً دوباره تلاش کنید.' }, 500, request);
    }
}

/**
 * Handle POST /api/auth/register (Direct registration)
 */
export async function handleRegister(request, env) {
    const clientIp = getClientIp(request);
    const rateCheck = await checkRateLimit(env.DB, 'register', clientIp, 5, 60, 60);
    if (!rateCheck.allowed) {
        return jsonResponse({ error: rateCheck.error }, 429, request);
    }

    const parsedBody = await readJsonBody(request);
    if (!parsedBody.ok) {
        return jsonResponse({ error: INVALID_BODY_MESSAGE }, 400, request);
    }

    try {
        const { username, name, email, phone, password } = parsedBody.data;

        let cleanUsername = (username || '').trim().toLowerCase();
        let cleanEmail = (email || '').trim().toLowerCase();
        let rawPhone = (phone || '').trim();
        const cleanPass = (password || '').trim();

        if (!cleanUsername || cleanUsername.length < 3 || !/^[a-zA-Z0-9_]+$/.test(cleanUsername)) {
            return jsonResponse({ error: 'نام کاربری باید حداقل ۳ کاراکتر و فقط شامل حروف انگلیسی، عدد یا زیرخط (_) باشد.' }, 400, request);
        }

        if (!cleanPass || cleanPass.length < 4) {
            return jsonResponse({ error: 'رمز عبور باید حداقل ۴ کاراکتر باشد.' }, 400, request);
        }

        let cleanPhone = null;
        if (rawPhone) {
            rawPhone = toEngDigits(rawPhone);
            cleanPhone = normalizePhone(rawPhone);
            if (!cleanPhone || !/^09\d{9}$/.test(cleanPhone)) {
                return jsonResponse({ error: 'شماره موبایل نامعتبر است. فرمت صحیح: 09123456789' }, 400, request);
            }
        }

        if (!cleanEmail) {
            if (cleanPhone) {
                cleanEmail = `${cleanPhone}@phone.mwri.app`;
            } else {
                return jsonResponse({ error: 'وارد کردن ایمیل یا شماره موبایل الزامی است.' }, 400, request);
            }
        } else {
            const emailRegex = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
            if (!emailRegex.test(cleanEmail)) {
                return jsonResponse({ error: 'آدرس ایمیل نامعتبر است.' }, 400, request);
            }
        }

        // Check duplicate
        const existing = await env.DB.prepare(
            'SELECT id, username, email FROM users WHERE username = ? OR email = ?'
        ).bind(cleanUsername, cleanEmail).first();

        if (existing) {
            if (existing.username && existing.username.toLowerCase() === cleanUsername) {
                return jsonResponse({ error: 'این نام کاربری قبلاً انتخاب شده است.' }, 409, request);
            }
            return jsonResponse({ error: 'این ایمیل یا شماره قبلاً ثبت شده است. لطفاً وارد شوید.' }, 409, request);
        }

        const passHash = await hashPassword(cleanPass);
        const displayName = (name || cleanUsername).trim();

        const insertRes = await env.DB.prepare(
            "INSERT INTO users (username, name, email, phone, password_hash, role, subscription_status, subscription_plan, subscription_expires_at, is_blocked) VALUES (?, ?, ?, ?, ?, 'user', 'none', NULL, NULL, 0)"
        ).bind(cleanUsername, displayName, cleanEmail, cleanPhone, passHash).run();

        const userId = insertRes.meta.last_row_id;
        const token = await createSession(env.DB, userId, 30);
        const cookieHeader = createSessionCookie(token);

        return jsonResponse({
            success: true,
            user: {
                id: userId,
                username: cleanUsername,
                name: displayName,
                email: cleanEmail,
                phone: cleanPhone,
                role: 'user',
                subscription_status: 'none',
                subscription_plan: null,
                subscription_expires_at: null,
                is_blocked: 0
            },
            token
        }, 200, request, { 'Set-Cookie': cookieHeader });
    } catch (err) {
        console.error('[auth] register failed:', err);
        return jsonResponse({ error: 'خطای ثبت‌نام. لطفاً دوباره تلاش کنید.' }, 500, request);
    }
}

/**
 * Handle POST /api/auth/login
 * - Rate Limiting: 5 failed attempts per 15 minutes per IP & user key
 * - PBKDF2 Password Verification
 * - Gradual Migration: Automatically upgrades legacy SHA-256 password to PBKDF2 on login
 * - Sets 30-Day HttpOnly Secure Session Cookie
 */
export async function handleLogin(request, env) {
    const clientIp = getClientIp(request);

    const parsedBody = await readJsonBody(request);
    if (!parsedBody.ok) {
        return jsonResponse({ error: INVALID_BODY_MESSAGE }, 400, request);
    }

    // Account-enumeration hardening: an unknown identifier and a wrong password get
    // the SAME status (401) and the SAME message. They used to be 404 «کاربری با این
    // مشخصات یافت نشد» vs 401 «رمز عبور اشتباه است», which told an attacker whether
    // an account exists. Keep both paths identical below.
    const invalidCredentials = jsonResponse({ error: 'نام کاربری یا رمز عبور اشتباه است.' }, 401, request);

    try {
        const { identifier, email, username, phone, password } = parsedBody.data;
        let rawIdentifier = (identifier || phone || username || email || '').trim();
        const cleanPass = (password || '').trim();

        if (!rawIdentifier || !cleanPass) {
            return jsonResponse({ error: 'لطفاً نام کاربری/ایمیل و رمز عبور خود را وارد کنید.' }, 400, request);
        }

        rawIdentifier = toEngDigits(rawIdentifier).toLowerCase();
        let normalizedPhone = isIranianPhone(rawIdentifier) ? normalizePhone(rawIdentifier) : '';
        const syntheticPhoneEmail = normalizedPhone ? `${normalizedPhone}@phone.mwri.app` : '';

        // Rate Limit Check (IP + Identifier composite key)
        const rateKey = `${clientIp}_${rawIdentifier}`;
        const rateCheck = await checkRateLimit(env.DB, 'login', rateKey, 5, 15, 15);
        if (!rateCheck.allowed) {
            return jsonResponse({ error: rateCheck.error }, 429, request);
        }

        // Fixed SQL Query: case-insensitive username/email without duplicate parameters
        let user;
        if (normalizedPhone) {
            user = await env.DB.prepare(`
                SELECT id, username, name, email, phone, password_hash, role, 
                       subscription_status, subscription_plan, subscription_expires_at, is_blocked 
                FROM users 
                WHERE LOWER(username) = ? OR LOWER(email) = ? OR phone = ? OR LOWER(email) = ?
            `).bind(rawIdentifier, rawIdentifier, normalizedPhone, syntheticPhoneEmail).first();
        } else {
            user = await env.DB.prepare(`
                SELECT id, username, name, email, phone, password_hash, role, 
                       subscription_status, subscription_plan, subscription_expires_at, is_blocked 
                FROM users 
                WHERE LOWER(username) = ? OR LOWER(email) = ?
            `).bind(rawIdentifier, rawIdentifier).first();
        }

        if (!user) {
            await recordFailedAttempt(env.DB, 'login', rateKey, 5, 15);
            return invalidCredentials;
        }

        if (user.is_blocked === 1) {
            return jsonResponse({ error: 'حساب کاربری شما مسدود شده است. لطفاً با پشتیبانی در تلگرام تماس بگیرید.' }, 403, request);
        }

        // Verify password with PBKDF2 & legacy SHA-256 fallback
        const verification = await verifyPassword(cleanPass, user.password_hash);
        if (!verification.valid) {
            await recordFailedAttempt(env.DB, 'login', rateKey, 5, 15);
            return invalidCredentials;
        }

        // Clear rate limit on successful authentication
        await clearRateLimit(env.DB, 'login', rateKey);

        // Seamless Gradual Migration: Upgrade legacy SHA-256 hash to PBKDF2
        if (verification.needsUpgrade) {
            try {
                const newPbkdf2Hash = await hashPassword(cleanPass);
                await env.DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(newPbkdf2Hash, user.id).run();
                console.log(`Successfully upgraded password hash to PBKDF2 for user ID: ${user.id}`);
            } catch (upgradeErr) {
                console.warn('Failed to upgrade password hash:', upgradeErr);
            }
        }

        // Check subscription expiration
        let subStatus = user.subscription_status || 'none';
        if (subStatus === 'active' && user.subscription_expires_at) {
            if (Date.now() > new Date(user.subscription_expires_at).getTime()) {
                subStatus = 'expired';
                await env.DB.prepare("UPDATE users SET subscription_status = 'expired' WHERE id = ?").bind(user.id).run().catch(() => {});
            }
        }

        // Create 30-day session
        const token = await createSession(env.DB, user.id, 30);
        await env.DB.prepare('UPDATE users SET last_login = CURRENT_TIMESTAMP WHERE id = ?').bind(user.id).run().catch(() => {});

        const cookieHeader = createSessionCookie(token);

        return jsonResponse({
            success: true,
            user: { 
                id: user.id, 
                username: user.username || user.name, 
                name: user.username || user.name, 
                email: user.email,
                phone: user.phone || null,
                role: user.role || 'user',
                subscription_status: subStatus,
                subscription_plan: user.subscription_plan || null,
                subscription_expires_at: user.subscription_expires_at || null,
                is_blocked: user.is_blocked || 0
            },
            token
        }, 200, request, { 'Set-Cookie': cookieHeader });
    } catch (err) {
        console.error('[auth] login failed:', err);
        return jsonResponse({ error: 'خطای ورود. لطفاً دوباره تلاش کنید.' }, 500, request);
    }
}

/**
 * Handle POST /api/auth/reset-password/send-code
 */
export async function handleResetPasswordSendCode(request, env) {
    const clientIp = getClientIp(request);
    const rateCheck = await checkRateLimit(env.DB, 'pwd_reset_send', clientIp, 5, 15, 15);
    if (!rateCheck.allowed) {
        return jsonResponse({ error: rateCheck.error }, 429, request);
    }

    const parsedBody = await readJsonBody(request);
    if (!parsedBody.ok) {
        return jsonResponse({ error: INVALID_BODY_MESSAGE }, 400, request);
    }

    const { identifier } = parsedBody.data;
    let rawIdentifier = (identifier || '').trim();

    if (!rawIdentifier) {
        return jsonResponse({ error: 'لطفاً نام کاربری، ایمیل یا شماره موبایل خود را وارد فرمایید.' }, 400, request);
    }

    // Account-enumeration hardening: every path below answers this identical 200 —
    // an unknown identifier, a blocked account and the 3-minute cooldown are
    // indistinguishable from "the code was sent". Mail is only sent when the account
    // exists and the cooldown allows it. (This used to be 404 «کاربری یافت نشد»,
    // which let anyone probe which emails/usernames are registered.)
    const genericResetResponse = jsonResponse({
        success: true,
        message: 'اگر این مشخصات در سیستم موجود باشد، کد بازیابی به ایمیل ثبت‌شده ارسال می‌شود.'
    }, 200, request);

    try {
        rawIdentifier = toEngDigits(rawIdentifier).toLowerCase();
        const normalizedPhone = isIranianPhone(rawIdentifier) ? normalizePhone(rawIdentifier) : '';

        let user;
        if (normalizedPhone) {
            user = await env.DB.prepare(
                'SELECT id, username, email, phone, is_blocked FROM users WHERE phone = ? OR email = ?'
            ).bind(normalizedPhone, `${normalizedPhone}@phone.mwri.app`).first();
        } else {
            user = await env.DB.prepare(
                'SELECT id, username, email, phone, is_blocked FROM users WHERE username = ? OR email = ?'
            ).bind(rawIdentifier, rawIdentifier).first();
        }

        if (!user || user.is_blocked === 1 || !user.email) {
            return genericResetResponse;
        }

        const userEmail = user.email.toLowerCase();

        // 3-minute cooldown — silently absorbed into the generic answer.
        const recent = await env.DB.prepare(
            "SELECT id, created_at, CAST((strftime('%s', 'now') - strftime('%s', created_at)) AS INTEGER) as elapsed FROM password_resets WHERE email = ? AND datetime(created_at, '+180 seconds') > CURRENT_TIMESTAMP ORDER BY id DESC LIMIT 1"
        ).bind(userEmail).first();

        if (recent) {
            return genericResetResponse;
        }

        const resetCode = generateSecureOtp(6);

        await env.DB.prepare('DELETE FROM password_resets WHERE email = ?').bind(userEmail).run();
        await env.DB.prepare(
            "INSERT INTO password_resets (email, code, expires_at) VALUES (?, ?, datetime('now', '+10 minutes'))"
        ).bind(userEmail, resetCode).run();

        const resendApiKey = env.RESEND_API_KEY;
        try {
            await sendResendOtpEmail(
                resendApiKey,
                userEmail,
                resetCode,
                `کد بازیابی رمز عبور موری‌فلیکس: ${resetCode}`,
                'بازیابی رمز عبور حساب کاربری',
                'جهت تنظیم مجدد رمز عبور حساب کاربری خود در موری‌فلیکس، کد ۶ رقمی زیر را وارد نمایید:'
            );
        } catch (sendErr) {
            // Delivery problems must not reveal account existence either.
            console.error('[auth] reset email delivery failed:', sendErr);
        }

        return genericResetResponse;
    } catch (err) {
        console.error('[auth] reset send-code failed:', err);
        return jsonResponse({ error: 'خطا در ارسال کد بازیابی. لطفاً دوباره تلاش کنید.' }, 500, request);
    }
}

/**
 * Handle POST /api/auth/reset-password/confirm
 */
export async function handleResetPasswordConfirm(request, env) {
    const clientIp = getClientIp(request);
    const rateCheck = await checkRateLimit(env.DB, 'pwd_reset_confirm', clientIp, 5, 15, 15);
    if (!rateCheck.allowed) {
        return jsonResponse({ error: rateCheck.error }, 429, request);
    }

    const parsedBody = await readJsonBody(request);
    if (!parsedBody.ok) {
        return jsonResponse({ error: INVALID_BODY_MESSAGE }, 400, request);
    }

    try {
        const { identifier, code, newPassword } = parsedBody.data;
        let rawIdentifier = (identifier || '').trim();
        let rawCode = (code || '').trim();
        const cleanNewPass = (newPassword || '').trim();

        if (!rawIdentifier || !rawCode || !cleanNewPass) {
            return jsonResponse({ error: 'لطفاً مشخصات کاربری، کد تایید و رمز عبور جدید را کامل وارد کنید.' }, 400, request);
        }

        if (cleanNewPass.length < 4) {
            return jsonResponse({ error: 'رمز عبور جدید باید حداقل ۴ کاراکتر باشد.' }, 400, request);
        }

        rawIdentifier = toEngDigits(rawIdentifier).trim().toLowerCase();
        rawCode = toEngDigits(rawCode).trim();

        const user = await env.DB.prepare(
            'SELECT id, username, name, email, phone, role, subscription_status, subscription_plan, subscription_expires_at, is_blocked FROM users WHERE username = ? OR email = ?'
        ).bind(rawIdentifier, rawIdentifier).first();

        if (!user) {
            return jsonResponse({ error: 'کاربری با این مشخصات یافت نشد.' }, 404, request);
        }

        if (user.is_blocked === 1) {
            return jsonResponse({ error: 'حساب کاربری شما مسدود است.' }, 403, request);
        }

        const userEmail = user.email.toLowerCase();

        const resetEntry = await env.DB.prepare(
            'SELECT id, code, expires_at, attempts FROM password_resets WHERE email = ? ORDER BY id DESC LIMIT 1'
        ).bind(userEmail).first();

        if (!resetEntry) {
            return jsonResponse({ error: 'کد بازیابی یافت نشد یا منقضی شده است. لطفاً مجدداً درخواست ارسال کد دهید.' }, 404, request);
        }

        if (new Date(resetEntry.expires_at).getTime() < Date.now()) {
            await env.DB.prepare('DELETE FROM password_resets WHERE id = ?').bind(resetEntry.id).run();
            return jsonResponse({ error: 'کد بازیابی منقضی شده است. لطفاً مجدداً درخواست ارسال کد دهید.' }, 400, request);
        }

        if (resetEntry.attempts >= 5) {
            await env.DB.prepare('DELETE FROM password_resets WHERE id = ?').bind(resetEntry.id).run();
            return jsonResponse({ error: 'تعداد دفعات تلاش اشتباه بیش از حد مجاز بود. لطفاً مجدداً درخواست کد جدید دهید.' }, 429, request);
        }

        if (!timingSafeEqualStr(resetEntry.code, rawCode)) {
            await env.DB.prepare('UPDATE password_resets SET attempts = attempts + 1 WHERE id = ?').bind(resetEntry.id).run();
            await recordFailedAttempt(env.DB, 'pwd_reset_confirm', clientIp);
            return jsonResponse({ error: 'کد تایید وارد شده اشتباه است.' }, 400, request);
        }

        // Valid OTP: Update password with PBKDF2 hash
        const newHash = await hashPassword(cleanNewPass);
        await env.DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(newHash, user.id).run();
        await env.DB.prepare('DELETE FROM password_resets WHERE email = ?').bind(userEmail).run();
        await clearRateLimit(env.DB, 'pwd_reset_confirm', clientIp);

        // Auto-login session
        const token = await createSession(env.DB, user.id, 30);
        await env.DB.prepare('UPDATE users SET last_login = CURRENT_TIMESTAMP WHERE id = ?').bind(user.id).run().catch(() => {});

        const cookieHeader = createSessionCookie(token);

        return jsonResponse({
            success: true,
            message: 'رمز عبور شما با موفقیت تغییر یافت و وارد حساب شدید.',
            user: {
                id: user.id,
                username: user.username || user.name,
                name: user.username || user.name,
                email: user.email,
                phone: user.phone || null,
                role: user.role || 'user',
                subscription_status: user.subscription_status || 'none',
                subscription_plan: user.subscription_plan || null,
                subscription_expires_at: user.subscription_expires_at || null,
                is_blocked: user.is_blocked || 0
            },
            token
        }, 200, request, { 'Set-Cookie': cookieHeader });
    } catch (err) {
        console.error('[auth] reset confirm failed:', err);
        return jsonResponse({ error: 'خطا در تغییر رمز عبور. لطفاً دوباره تلاش کنید.' }, 500, request);
    }
}

/**
 * Handle POST /api/auth/logout
 */
export async function handleLogout(request, env) {
    const token = getSessionToken(request);
    if (token && env.DB) {
        await env.DB.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run().catch(() => {});
    }
    return jsonResponse({ success: true }, 200, request, {
        'Set-Cookie': clearSessionCookie()
    });
}

/**
 * Handle GET /api/auth/me
 */
export async function handleMe(request, env) {
    const user = await getAuthUser(request, env.DB);
    if (!user) {
        return jsonResponse({ error: 'کاربر احراز هویت نشده است یا نشست منقضی شده است' }, 401, request);
    }
    const token = getSessionToken(request);
    const extraHeaders = token ? { 'Set-Cookie': createSessionCookie(token) } : {};

    // `/api/auth/me` used to omit the user's lists, so `js/auth.js syncCloudSession`
    // had nothing to merge and erased the cached favorites / watched / watch-later on
    // every page load. Return exactly the three keys the client reads, with the same
    // item objects `toggleList` posts (user_lists.movie_data) so the lists UI keeps
    // titles/posters and `isInList()` keeps matching by `i.id`. Additive only.
    const lists = { favorites: [], watched: [], watchLater: [] };
    try {
        const listRows = await env.DB.prepare(
            'SELECT list_name, movie_id, movie_data FROM user_lists WHERE user_id = ? ORDER BY id DESC'
        ).bind(user.id).all();
        for (const row of (listRows && listRows.results) || []) {
            let item = null;
            try {
                item = row.movie_data ? JSON.parse(row.movie_data) : null;
            } catch (e) {
                item = null;
            }
            if (!item || typeof item !== 'object') item = { id: row.movie_id };
            if (!item.id && row.movie_id) item.id = row.movie_id;

            if (row.list_name === 'favorites') lists.favorites.push(item);
            else if (row.list_name === 'watched') lists.watched.push(item);
            else if (row.list_name === 'watchLater' || row.list_name === 'watch_later') lists.watchLater.push(item);
        }
    } catch (e) {
        // A lists lookup failure must not break login/refresh: keep the empty shape.
        console.warn('[auth] /me lists lookup failed:', e);
    }

    return jsonResponse({
        success: true,
        user: {
            id: user.id,
            username: user.username,
            name: user.name || user.username,
            email: user.email,
            phone: user.phone,
            role: user.role,
            subscription_status: user.subscription_status,
            subscription_plan: user.subscription_plan,
            subscription_expires_at: user.subscription_expires_at,
            is_blocked: user.is_blocked
        },
        lists
    }, 200, request, extraHeaders);
}

/**
 * Handle POST /api/user/lists/toggle
 */
export async function handleToggleList(request, env) {
    const user = await getAuthUser(request, env.DB);
    if (!user) {
        return jsonResponse({ error: 'برای ذخیره در لیست ابتدا وارد شوید' }, 401, request);
    }

    const parsedBody = await readJsonBody(request);
    if (!parsedBody.ok) {
        return jsonResponse({ error: INVALID_BODY_MESSAGE }, 400, request);
    }

    try {
        const { listName, item } = parsedBody.data;
        if (!listName || !item || !item.id) {
            return jsonResponse({ error: 'اطلاعات ناقص است' }, 400, request);
        }

        const movieId = String(item.id);
        const existing = await env.DB.prepare(
            'SELECT id FROM user_lists WHERE user_id = ? AND list_name = ? AND movie_id = ?'
        ).bind(user.id, listName, movieId).first();

        let added = false;
        if (existing) {
            await env.DB.prepare('DELETE FROM user_lists WHERE id = ?').bind(existing.id).run();
            added = false;
        } else {
            await env.DB.prepare(
                'INSERT INTO user_lists (user_id, list_name, movie_id, movie_data) VALUES (?, ?, ?, ?)'
            ).bind(user.id, listName, movieId, JSON.stringify(item)).run();
            added = true;
        }

        const countRow = await env.DB.prepare(
            'SELECT COUNT(*) as cnt FROM user_lists WHERE user_id = ? AND list_name = ?'
        ).bind(user.id, listName).first();

        return jsonResponse({ added, listName, count: countRow ? countRow.cnt : 0 }, 200, request);
    } catch (err) {
        console.error('[auth] list toggle failed:', err);
        return jsonResponse({ error: 'خطا در ذخیره لیست. لطفاً دوباره تلاش کنید.' }, 500, request);
    }
}

/**
 * Handle POST /api/user/link/send-otp
 * Sends OTP to phone or email to link with the currently authenticated user
 */
export async function handleLinkSendOtp(request, env) {
    const currentUser = await getAuthUser(request, env.DB);
    if (!currentUser) {
        return jsonResponse({ error: 'برای اتصال شماره یا ایمیل ابتدا وارد حساب کاربری خود شوید.' }, 401, request);
    }

    const clientIp = getClientIp(request);
    const rateCheck = await checkRateLimit(env.DB, 'link_send_otp', clientIp, 5, 15, 15);
    if (!rateCheck.allowed) {
        return jsonResponse({ error: rateCheck.error }, 429, request);
    }

    const parsedBody = await readJsonBody(request);
    if (!parsedBody.ok) {
        return jsonResponse({ error: INVALID_BODY_MESSAGE }, 400, request);
    }

    try {
        let { type, target } = parsedBody.data;
        let rawTarget = (target || '').trim();
        rawTarget = toEngDigits(rawTarget);

        const isPhone = type === 'phone' || isIranianPhone(rawTarget);

        if (isPhone) {
            const cleanPhone = normalizePhone(rawTarget);
            if (!cleanPhone || !/^09\d{9}$/.test(cleanPhone)) {
                return jsonResponse({ error: 'فقط شماره‌های همراه معتبر ایران (با فرمت 09123456789) مجاز هستند.' }, 400, request);
            }

            if (currentUser.phone === cleanPhone) {
                return jsonResponse({ error: 'این شماره در حال حاضر به حساب کاربری شما متصل است.' }, 400, request);
            }

            // Cooldown check (180 seconds)
            const recent = await env.DB.prepare(
                "SELECT id, created_at, CAST((strftime('%s', 'now') - strftime('%s', created_at)) AS INTEGER) as elapsed FROM phone_verifications WHERE phone = ? AND datetime(created_at, '+180 seconds') > CURRENT_TIMESTAMP ORDER BY id DESC LIMIT 1"
            ).bind(cleanPhone).first();

            if (recent) {
                const elapsed = Math.max(0, recent.elapsed || 0);
                const remaining = Math.max(1, 180 - elapsed);
                const mins = Math.floor(remaining / 60);
                const secs = remaining % 60;
                const timeText = mins > 0 ? `${mins} دقیقه و ${secs} ثانیه` : `${secs} ثانیه`;
                return jsonResponse({
                    error: `کد تایید اخیراً ارسال شده است. لطفاً ${timeText} دیگر مجدداً تلاش فرمایید.`,
                    retryAfterSeconds: remaining
                }, 429, request);
            }

            const otpCode = generateSecureOtp(6);
            await env.DB.prepare('DELETE FROM phone_verifications WHERE phone = ?').bind(cleanPhone).run();
            await env.DB.prepare(
                "INSERT INTO phone_verifications (phone, code, expires_at) VALUES (?, ?, datetime('now', '+5 minutes'))"
            ).bind(cleanPhone, otpCode).run();

            const smsResult = await sendSmsOtp(env, cleanPhone, otpCode);

            return jsonResponse({
                success: true,
                message: `کد تایید ۶ رقمی به شماره ${cleanPhone} پیامک شد.`,
                target: cleanPhone,
                type: 'phone',
                cooldown: 180,
                provider: smsResult.provider
            }, 200, request);
        } else {
            const cleanEmail = rawTarget.toLowerCase();
            const emailRegex = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
            if (!cleanEmail || !emailRegex.test(cleanEmail)) {
                return jsonResponse({ error: 'لطفاً یک آدرس ایمیل معتبر یا شماره موبایل ۱۱ رقمی ایران وارد فرمایید.' }, 400, request);
            }

            const domain = cleanEmail.split('@')[1];
            if (DISPOSABLE_EMAIL_DOMAINS.includes(domain)) {
                return jsonResponse({ error: 'استفاده از ایمیل‌های موقت مجاز نیست. لطفاً از ایمیل یا جیمیل واقعی استفاده کنید.' }, 400, request);
            }

            if (currentUser.email && currentUser.email.toLowerCase() === cleanEmail) {
                return jsonResponse({ error: 'این ایمیل در حال حاضر به حساب کاربری شما متصل است.' }, 400, request);
            }

            // Cooldown check (180 seconds)
            const recent = await env.DB.prepare(
                "SELECT id, created_at, CAST((strftime('%s', 'now') - strftime('%s', created_at)) AS INTEGER) as elapsed FROM email_verifications WHERE email = ? AND datetime(created_at, '+180 seconds') > CURRENT_TIMESTAMP ORDER BY id DESC LIMIT 1"
            ).bind(cleanEmail).first();

            if (recent) {
                const elapsed = Math.max(0, recent.elapsed || 0);
                const remaining = Math.max(1, 180 - elapsed);
                const mins = Math.floor(remaining / 60);
                const secs = remaining % 60;
                const timeText = mins > 0 ? `${mins} دقیقه و ${secs} ثانیه` : `${secs} ثانیه`;
                return jsonResponse({
                    error: `کد تایید اخیراً ارسال شده است. لطفاً ${timeText} دیگر مجدداً تلاش فرمایید.`,
                    retryAfterSeconds: remaining
                }, 429, request);
            }

            const otpCode = generateSecureOtp(6);
            await env.DB.prepare('DELETE FROM email_verifications WHERE email = ?').bind(cleanEmail).run();
            await env.DB.prepare(
                "INSERT INTO email_verifications (email, code, expires_at) VALUES (?, ?, datetime('now', '+10 minutes'))"
            ).bind(cleanEmail, otpCode).run();

            const resendApiKey = env.RESEND_API_KEY;
            await sendResendOtpEmail(resendApiKey, cleanEmail, otpCode);

            return jsonResponse({
                success: true,
                message: `کد تایید ۶ رقمی به ایمیل ${cleanEmail} ارسال شد.`,
                target: cleanEmail,
                type: 'email',
                cooldown: 180
            }, 200, request);
        }
    } catch (err) {
        console.error('[auth] link send-otp failed:', err);
        return jsonResponse({ error: 'خطا در ارسال کد اتصال. لطفاً دوباره تلاش کنید.' }, 500, request);
    }
}

/**
 * Handle POST /api/user/link/verify
 * Verifies OTP and links target phone/email to currently authenticated user.
 * If target phone/email belongs to another account, safely merges them:
 * - Migrates user_lists (favorites, watched, watch later)
 * - Migrates movie_reviews
 * - Migrates payments & active sessions
 * - Merges VIP status (longest duration) & admin roles
 * - Deletes the secondary user account
 */
export async function handleLinkVerify(request, env) {
    const currentUser = await getAuthUser(request, env.DB);
    if (!currentUser) {
        return jsonResponse({ error: 'برای تایید ابتدا وارد حساب کاربری خود شوید.' }, 401, request);
    }

    const clientIp = getClientIp(request);
    const rateCheck = await checkRateLimit(env.DB, 'link_verify_otp', clientIp, 10, 15, 15);
    if (!rateCheck.allowed) {
        return jsonResponse({ error: rateCheck.error }, 429, request);
    }

    const parsedBody = await readJsonBody(request);
    if (!parsedBody.ok) {
        return jsonResponse({ error: INVALID_BODY_MESSAGE }, 400, request);
    }

    try {
        let { type, target, code } = parsedBody.data;
        let rawTarget = toEngDigits((target || '').trim());
        let cleanCode = toEngDigits((code || '').trim());

        if (!cleanCode || cleanCode.length < 5) {
            return jsonResponse({ error: 'کد تایید نامعتبر است.' }, 400, request);
        }

        const isPhone = type === 'phone' || isIranianPhone(rawTarget);
        let cleanPhone = null;
        let cleanEmail = null;

        if (isPhone) {
            cleanPhone = normalizePhone(rawTarget);
            const verif = await env.DB.prepare(
                'SELECT id, code, expires_at, attempts FROM phone_verifications WHERE phone = ? ORDER BY id DESC LIMIT 1'
            ).bind(cleanPhone).first();

            if (!verif) {
                return jsonResponse({ error: 'کد تاییدی برای این شماره یافت نشد یا منقضی شده است.' }, 404, request);
            }
            if (new Date(verif.expires_at).getTime() < Date.now()) {
                await env.DB.prepare('DELETE FROM phone_verifications WHERE phone = ?').bind(cleanPhone).run();
                return jsonResponse({ error: 'کد تایید منقضی شده است. لطفاً مجدداً درخواست ارسال کد دهید.' }, 400, request);
            }
            if (verif.attempts >= 5) {
                await env.DB.prepare('DELETE FROM phone_verifications WHERE phone = ?').bind(cleanPhone).run();
                return jsonResponse({ error: 'تعداد دفعات تلاش اشتباه بیش از حد مجاز بود.' }, 429, request);
            }
            if (!timingSafeEqualStr(verif.code, cleanCode)) {
                await env.DB.prepare('UPDATE phone_verifications SET attempts = attempts + 1 WHERE id = ?').bind(verif.id).run();
                await recordFailedAttempt(env.DB, 'link_verify_otp', clientIp);
                return jsonResponse({ error: 'کد تایید وارد شده اشتباه است.' }, 400, request);
            }
            await env.DB.prepare('DELETE FROM phone_verifications WHERE phone = ?').bind(cleanPhone).run();
        } else {
            cleanEmail = rawTarget.toLowerCase();
            const verif = await env.DB.prepare(
                'SELECT id, code, expires_at, attempts FROM email_verifications WHERE email = ? ORDER BY id DESC LIMIT 1'
            ).bind(cleanEmail).first();

            if (!verif) {
                return jsonResponse({ error: 'کد تاییدی برای این ایمیل یافت نشد یا منقضی شده است.' }, 404, request);
            }
            if (new Date(verif.expires_at).getTime() < Date.now()) {
                await env.DB.prepare('DELETE FROM email_verifications WHERE email = ?').bind(cleanEmail).run();
                return jsonResponse({ error: 'کد تایید منقضی شده است. لطفاً مجدداً درخواست ارسال کد دهید.' }, 400, request);
            }
            if (verif.attempts >= 5) {
                await env.DB.prepare('DELETE FROM email_verifications WHERE email = ?').bind(cleanEmail).run();
                return jsonResponse({ error: 'تعداد دفعات تلاش اشتباه بیش از حد مجاز بود.' }, 429, request);
            }
            if (!timingSafeEqualStr(verif.code, cleanCode)) {
                await env.DB.prepare('UPDATE email_verifications SET attempts = attempts + 1 WHERE id = ?').bind(verif.id).run();
                await recordFailedAttempt(env.DB, 'link_verify_otp', clientIp);
                return jsonResponse({ error: 'کد تایید وارد شده اشتباه است.' }, 400, request);
            }
            await env.DB.prepare('DELETE FROM email_verifications WHERE email = ?').bind(cleanEmail).run();
        }

        await clearRateLimit(env.DB, 'link_verify_otp', clientIp);

        // Check if target phone or email already belongs to another user account
        let otherUser = null;
        if (isPhone && cleanPhone) {
            const syntheticEmail = `${cleanPhone}@phone.mwri.app`;
            otherUser = await env.DB.prepare(
                'SELECT * FROM users WHERE (phone = ? OR LOWER(email) = ?) AND id != ?'
            ).bind(cleanPhone, syntheticEmail, currentUser.id).first();
        } else if (cleanEmail) {
            otherUser = await env.DB.prepare(
                'SELECT * FROM users WHERE LOWER(email) = ? AND id != ?'
            ).bind(cleanEmail, currentUser.id).first();
        }

        let merged = false;
        let finalEmail = currentUser.email;
        let finalPhone = currentUser.phone;
        let finalRole = currentUser.role || 'user';
        let finalSubStatus = currentUser.subscription_status || 'none';
        let finalSubPlan = currentUser.subscription_plan || null;
        let finalSubExpires = currentUser.subscription_expires_at || null;

        if (otherUser) {
            merged = true;
            // 1. Merge user_lists
            await env.DB.prepare(`
                INSERT OR IGNORE INTO user_lists (user_id, list_name, movie_id, movie_data, created_at)
                SELECT ?, list_name, movie_id, movie_data, created_at FROM user_lists WHERE user_id = ?
            `).bind(currentUser.id, otherUser.id).run();
            await env.DB.prepare('DELETE FROM user_lists WHERE user_id = ?').bind(otherUser.id).run();

            // 2. Merge movie_reviews
            await env.DB.prepare('UPDATE movie_reviews SET user_id = ? WHERE user_id = ?').bind(currentUser.id, otherUser.id).run().catch(() => {});

            // 3. Merge payments
            await env.DB.prepare('UPDATE payments SET user_id = ? WHERE user_id = ?').bind(currentUser.id, otherUser.id).run().catch(() => {});

            // 4. Merge sessions
            await env.DB.prepare('UPDATE sessions SET user_id = ? WHERE user_id = ?').bind(currentUser.id, otherUser.id).run().catch(() => {});

            // 5. Merge VIP subscription
            if (otherUser.subscription_status === 'active') {
                if (finalSubStatus !== 'active') {
                    finalSubStatus = 'active';
                    finalSubPlan = otherUser.subscription_plan;
                    finalSubExpires = otherUser.subscription_expires_at;
                } else if (otherUser.subscription_expires_at) {
                    const currExpiresTime = finalSubExpires ? new Date(finalSubExpires).getTime() : 0;
                    const otherExpiresTime = new Date(otherUser.subscription_expires_at).getTime();
                    if (otherExpiresTime > currExpiresTime) {
                        finalSubExpires = otherUser.subscription_expires_at;
                        finalSubPlan = otherUser.subscription_plan || finalSubPlan;
                    }
                }
            }

            // 6. Merge admin role
            if (otherUser.role === 'admin') {
                finalRole = 'admin';
            }

            // 7. Combine contacts
            if (isPhone && cleanPhone) {
                finalPhone = cleanPhone;
                // If currentUser only had synthetic phone email and otherUser had a real email, adopt it
                if (finalEmail && finalEmail.endsWith('@phone.mwri.app') && otherUser.email && !otherUser.email.endsWith('@phone.mwri.app')) {
                    finalEmail = otherUser.email;
                }
            } else if (cleanEmail) {
                finalEmail = cleanEmail;
                if (!finalPhone && otherUser.phone) {
                    finalPhone = otherUser.phone;
                }
            }

            // 8. Safely delete otherUser to free unique indexes
            await env.DB.prepare('DELETE FROM users WHERE id = ?').bind(otherUser.id).run();
        } else {
            // No other user: simple link
            if (isPhone && cleanPhone) {
                finalPhone = cleanPhone;
            } else if (cleanEmail) {
                finalEmail = cleanEmail;
            }
        }

        // Update current user
        await env.DB.prepare(`
            UPDATE users 
            SET email = ?, phone = ?, role = ?, subscription_status = ?, subscription_plan = ?, subscription_expires_at = ? 
            WHERE id = ?
        `).bind(finalEmail, finalPhone, finalRole, finalSubStatus, finalSubPlan, finalSubExpires, currentUser.id).run();

        return jsonResponse({
            success: true,
            merged,
            message: merged 
                ? 'اطلاعات با موفقیت تایید شد. از آنجا که این شماره/ایمیل در حساب دیگری ثبت شده بود، هر دو حساب با موفقیت ادغام شدند و تمام لیست‌ها و اشتراک شما منتقل گردید.' 
                : 'اطلاعات با موفقیت به حساب کاربری شما متصل گردید.',
            user: {
                id: currentUser.id,
                username: currentUser.username,
                name: currentUser.name || currentUser.username,
                email: finalEmail,
                phone: finalPhone,
                role: finalRole,
                subscription_status: finalSubStatus,
                subscription_plan: finalSubPlan,
                subscription_expires_at: finalSubExpires,
                is_blocked: currentUser.is_blocked || 0
            }
        }, 200, request);

    } catch (err) {
        console.error('[auth] link verify failed:', err);
        return jsonResponse({ error: 'خطا در تایید و اتصال حساب. لطفاً دوباره تلاش کنید.' }, 500, request);
    }
}
