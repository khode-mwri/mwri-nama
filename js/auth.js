// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * CinemaHub Authentication & User Lists Manager
 * Supports:
 * - Direct registration & login with Email & Password
 * - 3 personal user lists: Favorites (علاقه‌مندی‌ها), Watched (دیده‌شده‌ها), Watch Later (بعداً می‌بینم)
 * - Safe local-first persistence with SHA-256 password hashing
 */

class AuthManager {
    constructor() {
        this.STORAGE_SESSION_KEY = 'cinemahub_active_session';
        this.STORAGE_TOKEN_KEY = 'mwri_d1_session_token';
        // localStorage access can throw (blocked storage / private mode). A throw here would
        // abort this module and leave window.authManager undefined for the whole site.
        try {
            this.sessionToken = localStorage.getItem(this.STORAGE_TOKEN_KEY) || null;
        } catch (e) {
            this.sessionToken = null;
        }
        // Bumped on every auth state change so an in-flight /api/auth/me response can never
        // overwrite a newer login/logout that happened while the request was pending.
        this._sessionEpoch = 0;
        this.currentUser = this.loadSession();
        // Sync with Cloudflare D1 Cloud (will set HttpOnly session cookie automatically)
        this.syncCloudSession();
    }

    async syncCloudSession() {
        const epochAtStart = this._sessionEpoch || 0;
        try {
            const headers = {};
            if (this.sessionToken) {
                headers['Authorization'] = 'Bearer ' + this.sessionToken;
            }
            const res = await this.safeFetch('/api/auth/me', {
                credentials: 'same-origin',
                headers
            });
            const data = res.ok ? await this.readJson(res) : null;
            // A login/logout/toggle finished while this request was pending: its result is stale.
            if (epochAtStart !== (this._sessionEpoch || 0)) return;
            if (res.ok) {
                if (data && data.user) {
                    const cached = (this.currentUser && String(this.currentUser.id) === String(data.user.id))
                        ? this.currentUser
                        : null;
                    // /api/auth/me does not return `lists`, so falling back to [] used to erase the
                    // user's cached favorites/watched/watch-later on every page load.
                    const serverLists = (data && data.lists) || null;
                    this.currentUser = {
                        ...data.user,
                        username: data.user.username || data.user.name,
                        phone: data.user.phone || null,
                        role: data.user.role || 'user',
                        subscription_status: data.user.subscription_status || 'none',
                        subscription_plan: data.user.subscription_plan || null,
                        subscription_expires_at: data.user.subscription_expires_at || null,
                        is_blocked: data.user.is_blocked || 0,
                        favorites: (serverLists && serverLists.favorites) || (cached && cached.favorites) || [],
                        watched: (serverLists && serverLists.watched) || (cached && cached.watched) || [],
                        watchLater: (serverLists && serverLists.watchLater) || (cached && cached.watchLater) || []
                    };
                    try {
                        localStorage.setItem(this.STORAGE_SESSION_KEY, JSON.stringify(this.currentUser));
                    } catch (e) {}
                    // Safely clean up legacy storage now that cookie is established
                    try {
                        localStorage.removeItem(this.STORAGE_TOKEN_KEY);
                        localStorage.removeItem('mwri_local_users');
                        localStorage.removeItem('cinemahub_registered_users');
                    } catch (e) {}
                    window.dispatchEvent(new CustomEvent('auth:change', { detail: { user: this.currentUser } }));
                }
            } else if (res.status === 401 || res.status === 403) {
                this.sessionToken = null;
                this.currentUser = null;
                try {
                    localStorage.removeItem(this.STORAGE_TOKEN_KEY);
                    localStorage.removeItem(this.STORAGE_SESSION_KEY);
                } catch (e) {}
                window.dispatchEvent(new CustomEvent('auth:change', { detail: { user: null } }));
            }
        } catch (e) {
            console.warn('D1 sync offline or fallback', e);
        }
    }

    /**
     * Hash string with SHA-256 using native Web Crypto API
     */
    async hashPassword(password) {
        const msgBuffer = new TextEncoder().encode(password);
        const hashBuffer = await crypto.subtle.digest('SHA-256', msgBuffer);
        const hashArray = Array.from(new Uint8Array(hashBuffer));
        return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
    }

    /**
     * fetch() wrapper: a dropped connection must never reach the UI as "TypeError: Failed to fetch".
     */
    async safeFetch(url, options) {
        try {
            return await fetch(url, options);
        } catch (e) {
            throw new Error('خطا در ارتباط با سرور. لطفاً اتصال اینترنت خود را بررسی کرده و مجدداً تلاش فرمایید.');
        }
    }

    /**
     * res.json() wrapper: HTML/empty bodies (502/503 pages, captive portals, proxies) must never
     * reach the UI as "SyntaxError: Unexpected token '<' in JSON at position 0". 5xx bodies are
     * discarded because they contain raw server/internal error text.
     */
    async readJson(res) {
        if (!res) return {};
        if (res.status >= 500) return {};
        try {
            return await res.json();
        } catch (e) {
            throw new Error('پاسخ سرور قابل خواندن نبود. لطفاً مجدداً تلاش فرمایید.');
        }
    }

    loadSession() {
        try {
            const raw = localStorage.getItem(this.STORAGE_SESSION_KEY);
            return raw ? JSON.parse(raw) : null;
        } catch (e) {
            return null;
        }
    }

    saveActiveSession(user) {
        this._sessionEpoch = (this._sessionEpoch || 0) + 1;
        this.currentUser = user;
        try {
            if (user) {
                localStorage.setItem(this.STORAGE_SESSION_KEY, JSON.stringify(user));
            } else {
                localStorage.removeItem(this.STORAGE_SESSION_KEY);
            }
        } catch (e) {}
        window.dispatchEvent(new CustomEvent('auth:change', { detail: { user } }));
    }

    /**
     * Convert Persian / Arabic numerals to English digits
     */
    toEnglishDigits(str) {
        return (str || '')
            .toString()
            .replace(/[۰-۹]/g, d => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d))
            .replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));
    }

    /**
     * Check if string is Iranian mobile number
     */
    isIranianPhone(str) {
        const cleaned = this.toEnglishDigits(str).trim().replace(/[\s\-()]/g, '');
        return /^(\+98|0098|98|0)?9\d{9}$/.test(cleaned);
    }

    /**
     * Normalize Iranian phone number to standard 09xxxxxxxxx
     */
    normalizePhone(str) {
        let cleaned = this.toEnglishDigits(str).trim().replace(/[\s\-()]/g, '');
        cleaned = cleaned.replace(/^(\+98|0098|98)/, '0');
        if (/^9\d{9}$/.test(cleaned)) {
            cleaned = '0' + cleaned;
        }
        return cleaned;
    }

    /**
     * Step 1: Send OTP verification code via SMS (phone) or Resend (email)
     */
    async sendRegistrationOtp(identifier, username = '', password = '') {
        const rawTarget = this.toEnglishDigits(identifier || '').trim();
        const isPhone = this.isIranianPhone(rawTarget);
        username = (username || '').trim().toLowerCase();
        password = (password || '').trim();

        let cleanPhone = null;
        let cleanEmail = null;

        if (isPhone) {
            cleanPhone = this.normalizePhone(rawTarget);
            if (!/^09\d{9}$/.test(cleanPhone)) {
                throw new Error('فقط شماره‌های همراه معتبر ایران (با فرمت 09123456789) مجاز هستند.');
            }
            if (!username) {
                username = 'user_' + cleanPhone.slice(-6);
            }
        } else {
            cleanEmail = rawTarget.toLowerCase();
            if (!cleanEmail || !cleanEmail.includes('@') || !cleanEmail.includes('.')) {
                throw new Error('لطفاً یک آدرس ایمیل / جیمیل معتبر یا شماره موبایل ۱۱ رقمی ایران وارد فرمایید.');
            }
            if (password) {
                if (username && (username.length < 3 || !/^[a-zA-Z0-9_]+$/.test(username))) {
                    throw new Error('نام کاربری باید حداقل ۳ کاراکتر انگلیسی، عدد یا زیرخط (_) باشد.');
                }
                if (password.length < 4) {
                    throw new Error('رمز عبور باید حداقل ۴ کاراکتر باشد.');
                }
            }
        }

        const payload = { username, password };
        if (isPhone) {
            payload.phone = cleanPhone;
        } else {
            payload.email = cleanEmail;
        }

        try {
            const res = await this.safeFetch('/api/auth/send-otp', {
                credentials: 'same-origin',
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            const data = await this.readJson(res);
            if (!res.ok) {
                throw new Error(data.error || (isPhone ? 'خطا در ارسال پیامک کد تایید.' : 'خطا در ارسال کد تایید ایمیل.'));
            }
            return data;
        } catch (err) {
            throw err;
        }
    }

    /**
     * Step 2: Verify OTP (SMS 5-digit or Email 6-digit) and complete login / registration
     */
    async verifyRegistrationOtp(identifier, code, username = '', password = '') {
        const rawTarget = this.toEnglishDigits(identifier || '').trim();
        const isPhone = this.isIranianPhone(rawTarget);
        username = (username || '').trim().toLowerCase();
        password = (password || '').trim();
        code = this.toEnglishDigits(code || '').trim();

        let cleanPhone = null;
        let cleanEmail = null;

        if (isPhone) {
            cleanPhone = this.normalizePhone(rawTarget);
            if (!/^09\d{9}$/.test(cleanPhone)) {
                throw new Error('شماره موبایل نامعتبر است. فقط شماره‌های ۱۱ رقمی ایران مجاز هستند.');
            }
            if (!username) {
                username = 'user_' + cleanPhone.slice(-6);
            }
        } else {
            cleanEmail = rawTarget.toLowerCase();
        }

        if (!code || (isPhone ? (code.length < 4 || code.length > 6) : (code.length < 5 || code.length > 6))) {
            throw new Error(isPhone ? 'لطفاً کد تایید پیامکی را به صورت کامل وارد فرمایید.' : 'لطفاً کد تایید ۶ رقمی را به صورت کامل وارد فرمایید.');
        }

        const payload = { username, password, code };
        if (isPhone) {
            payload.phone = cleanPhone;
        } else {
            payload.email = cleanEmail;
        }

        try {
            const res = await this.safeFetch('/api/auth/verify-otp', {
                credentials: 'same-origin',
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            const data = await this.readJson(res);
            if (!res.ok) {
                throw new Error(data.error || 'کد تایید وارد شده نامعتبر یا منقضی است.');
            }

            this.sessionToken = data.token;
            // HttpOnly cookie sets session automatically

            const newUser = {
                id: data.user.id,
                username: data.user.username,
                name: data.user.name || data.user.username,
                email: data.user.email,
                phone: data.user.phone || (isPhone ? cleanPhone : null),
                role: data.user.role || 'user',
                subscription_status: data.user.subscription_status || 'none',
                subscription_plan: data.user.subscription_plan || null,
                subscription_expires_at: data.user.subscription_expires_at || null,
                is_blocked: data.user.is_blocked || 0,
                favorites: [],
                watched: [],
                watchLater: []
            };
            this.saveActiveSession(newUser);
            return newUser;
        } catch (err) {
            throw err;
        }
    }

    /**
     * Register directly using Mobile Phone Number (No email OTP needed)
     */
    async signUpByPhone(phone, password, username = '') {
        const cleanPhone = this.normalizePhone(phone);
        password = (password || '').trim();
        username = (username || '').trim().toLowerCase();

        if (!this.isIranianPhone(cleanPhone)) {
            throw new Error('لطفاً یک شماره موبایل معتبر ۱۱ رقمی (مانند 09123456789) وارد فرمایید.');
        }

        if (!username) {
            username = 'user_' + cleanPhone.slice(-6);
        }

        if (username.length < 3 || !/^[a-zA-Z0-9_]+$/.test(username)) {
            throw new Error('نام کاربری باید حداقل ۳ کاراکتر انگلیسی، عدد یا زیرخط (_) باشد.');
        }

        if (!password || password.length < 4) {
            throw new Error('رمز عبور باید حداقل ۴ کاراکتر باشد.');
        }

        try {
            const res = await this.safeFetch('/api/auth/register', {
                credentials: 'same-origin',
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ phone: cleanPhone, password, username })
            });
            const data = await this.readJson(res);
            if (!res.ok) {
                throw new Error(data.error || 'خطا در ثبت‌نام با شماره موبایل');
            }

            this.sessionToken = data.token;
            // HttpOnly cookie sets session automatically

            const newUser = {
                id: data.user.id,
                username: data.user.username,
                name: data.user.name || data.user.username,
                email: data.user.email,
                phone: data.user.phone || cleanPhone,
                role: data.user.role || 'user',
                subscription_status: 'none',
                subscription_plan: null,
                subscription_expires_at: null,
                is_blocked: 0,
                favorites: [],
                watched: [],
                watchLater: []
            };
            this.saveActiveSession(newUser);
            return newUser;
        } catch (err) {
            throw err;
        }
    }

    /**
     * Sign up a new user with Email or Mobile Phone
     */
    async signUp(identifier, password, username = '') {
        if (this.isIranianPhone(identifier)) {
            throw new Error('ثبت‌نام موقتاً فقط از طریق ایمیل (جیمیل) امکان‌پذیر است. لطفاً ایمیل خود را وارد فرمایید.');
        }

        username = (username || '').trim().toLowerCase();
        let email = this.toEnglishDigits(identifier || '').trim().toLowerCase();
        password = (password || '').trim();

        if (!username || username.length < 3 || !/^[a-zA-Z0-9_]+$/.test(username)) {
            throw new Error('نام کاربری باید حداقل ۳ کاراکتر انگلیسی، عدد یا زیرخط (_) باشد.');
        }
        if (!email || !email.includes('@')) {
            throw new Error('لطفاً یک آدرس ایمیل معتبر یا شماره موبایل وارد کنید.');
        }
        if (!password || password.length < 4) {
            throw new Error('رمز عبور باید حداقل ۴ کاراکتر باشد.');
        }

        // Try Cloudflare D1 SQL API
        try {
            const res = await this.safeFetch('/api/auth/register', {
                credentials: 'same-origin',
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username, email, password })
            });
            const data = await this.readJson(res);
            if (!res.ok) {
                throw new Error(data.error || 'خطا در ثبت نام');
            }

            this.sessionToken = data.token;
            // HttpOnly cookie sets session automatically

            const newUser = {
                id: data.user.id,
                username: data.user.username,
                name: data.user.username,
                email: data.user.email,
                phone: data.user.phone || null,
                role: data.user.role || 'user',
                subscription_status: 'none',
                subscription_plan: null,
                subscription_expires_at: null,
                is_blocked: 0,
                favorites: [],
                watched: [],
                watchLater: []
            };
            this.saveActiveSession(newUser);
            return newUser;
        } catch (err) {
            throw err;
        }
    }

    /**
     * Login existing user by Username, Email, or Mobile Phone Number
     */
    async login(identifier, password) {
        let cleanIdentifier = this.toEnglishDigits(identifier || '').trim().toLowerCase();
        password = (password || '').trim();

        if (this.isIranianPhone(cleanIdentifier)) {
            cleanIdentifier = this.normalizePhone(cleanIdentifier);
        }

        if (!cleanIdentifier) {
            throw new Error('لطفاً نام کاربری، ایمیل یا شماره موبایل خود را وارد کنید.');
        }
        if (!password) {
            throw new Error('لطفاً رمز عبور را وارد کنید.');
        }

        try {
            const res = await this.safeFetch('/api/auth/login', {
                credentials: 'same-origin',
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ identifier: cleanIdentifier, password })
            });
            const data = await this.readJson(res);
            if (!res.ok) {
                throw new Error(data.error || 'خطا در ورود به حساب');
            }

            this.sessionToken = data.token;
            // HttpOnly cookie sets session automatically

            // Fetch cloud lists
            let lists = { favorites: [], watched: [], watchLater: [] };
            try {
                const meRes = await this.safeFetch('/api/auth/me', {
                credentials: 'same-origin',
                    headers: { 'Authorization': 'Bearer ' + data.token }
                });
                if (meRes.ok) {
                    const meData = await meRes.json();
                    lists = meData.lists || lists;
                }
            } catch (e) {}

            const loggedInUser = {
                id: data.user.id,
                username: data.user.username || data.user.name,
                name: data.user.username || data.user.name,
                email: data.user.email,
                phone: data.user.phone || (this.isIranianPhone(cleanIdentifier) ? cleanIdentifier : null),
                role: data.user.role || 'user',
                subscription_status: data.user.subscription_status || 'none',
                subscription_plan: data.user.subscription_plan || null,
                subscription_expires_at: data.user.subscription_expires_at || null,
                is_blocked: data.user.is_blocked || 0,
                favorites: lists.favorites || [],
                watched: lists.watched || [],
                watchLater: lists.watchLater || []
            };

            this.saveActiveSession(loggedInUser);
            return loggedInUser;
        } catch (err) {
            throw err;
        }
    }

    /**
     * Request Password Reset OTP to Gmail
     */
    async requestPasswordReset(identifier) {
        let cleanIdentifier = this.toEnglishDigits(identifier || '').trim().toLowerCase();
        if (!cleanIdentifier) {
            throw new Error('لطفاً نام کاربری یا ایمیل خود را وارد کنید.');
        }

        const res = await this.safeFetch('/api/auth/reset-password/send-code', {
                credentials: 'same-origin',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ identifier: cleanIdentifier })
        });

        const data = await this.readJson(res);
        if (!res.ok) {
            throw new Error(data.error || 'خطا در ارسال کد تایید بازیابی');
        }

        return data;
    }

    /**
     * Confirm Password Reset with 6-digit OTP & New Password
     */
    async confirmPasswordReset(identifier, code, newPassword) {
        let cleanIdentifier = this.toEnglishDigits(identifier || '').trim().toLowerCase();
        let cleanCode = this.toEnglishDigits(code || '').trim();
        const cleanPass = (newPassword || '').trim();

        if (!cleanIdentifier) {
            throw new Error('نام کاربری یا ایمیل نامعتبر است.');
        }
        if (!cleanCode || cleanCode.length !== 6) {
            throw new Error('لطفاً کد ۶ رقمی تایید را به درستی وارد کنید.');
        }
        if (!cleanPass || cleanPass.length < 4) {
            throw new Error('رمز عبور جدید باید حداقل ۴ کاراکتر باشد.');
        }

        const res = await this.safeFetch('/api/auth/reset-password/confirm', {
                credentials: 'same-origin',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                identifier: cleanIdentifier,
                code: cleanCode,
                newPassword: cleanPass
            })
        });

        const data = await this.readJson(res);
        if (!res.ok) {
            throw new Error(data.error || 'خطا در تغییر رمز عبور');
        }

        this.sessionToken = data.token;
        // HttpOnly cookie sets session automatically

        // Fetch cloud lists if any
        let lists = { favorites: [], watched: [], watchLater: [] };
        try {
            const meRes = await this.safeFetch('/api/auth/me', {
                credentials: 'same-origin',
                headers: { 'Authorization': 'Bearer ' + data.token }
            });
            if (meRes.ok) {
                const meData = await meRes.json();
                lists = meData.lists || lists;
            }
        } catch (e) {}

        const loggedInUser = {
            id: data.user.id,
            username: data.user.username || data.user.name,
            name: data.user.username || data.user.name,
            email: data.user.email,
            phone: data.user.phone || null,
            role: data.user.role || 'user',
            subscription_status: data.user.subscription_status || 'none',
            subscription_plan: data.user.subscription_plan || null,
            subscription_expires_at: data.user.subscription_expires_at || null,
            is_blocked: data.user.is_blocked || 0,
            favorites: lists.favorites || [],
            watched: lists.watched || [],
            watchLater: lists.watchLater || []
        };

        this.saveActiveSession(loggedInUser);
        return loggedInUser;
    }

    /**
     * Subscription & Permission Checks
     */
    hasActiveSubscription() {
        if (!this.currentUser) return false;
        if (this.currentUser.role === 'admin') return true;
        if (this.isBlocked()) return false;
        if (this.currentUser.subscription_status !== 'active') return false;
        if (this.currentUser.subscription_expires_at) {
            return new Date(this.currentUser.subscription_expires_at).getTime() > Date.now();
        }
        return true;
    }

    isAdmin() {
        return !!(this.currentUser && this.currentUser.role === 'admin');
    }

    isBlocked() {
        // Accept 1 / true / "1": a blocked account must stay blocked no matter how D1/JSON
        // serialises the flag (the free-access campaign wrapper relies on this check).
        const flag = this.currentUser ? this.currentUser.is_blocked : 0;
        return flag === 1 || flag === true || flag === '1';
    }

    async validateDiscount(code, plan) {
        const res = await this.safeFetch('/api/discounts/validate', {
                credentials: 'same-origin',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code, plan })
        });
        const data = await this.readJson(res);
        if (!res.ok) {
            throw new Error(data.error || 'کد تخفیف نامعتبر است.');
        }
        return data;
    }

    /**
     * Send OTP for Account Linking (Phone or Email)
     */
    async sendLinkOtp(target, type = '') {
        const rawTarget = this.toEnglishDigits(target || '').trim();
        const isPhone = type === 'phone' || this.isIranianPhone(rawTarget);
        const resolvedType = isPhone ? 'phone' : 'email';
        const cleanTarget = isPhone ? this.normalizePhone(rawTarget) : rawTarget.toLowerCase();

        const res = await this.safeFetch('/api/user/link/send-otp', {
            credentials: 'same-origin',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: resolvedType, target: cleanTarget })
        });
        const data = await this.readJson(res);
        if (!res.ok) {
            throw new Error(data.error || 'خطا در ارسال کد تایید اتصال حساب');
        }
        return data;
    }

    /**
     * Verify OTP and complete Account Linking & Merging
     */
    async verifyLinkOtp(target, code, type = '') {
        const rawTarget = this.toEnglishDigits(target || '').trim();
        const isPhone = type === 'phone' || this.isIranianPhone(rawTarget);
        const resolvedType = isPhone ? 'phone' : 'email';
        const cleanTarget = isPhone ? this.normalizePhone(rawTarget) : rawTarget.toLowerCase();
        const cleanCode = this.toEnglishDigits(code || '').trim();

        if (!cleanCode || cleanCode.length < 5) {
            throw new Error('لطفاً کد تایید را کامل وارد فرمایید.');
        }

        const res = await this.safeFetch('/api/user/link/verify', {
            credentials: 'same-origin',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: resolvedType, target: cleanTarget, code: cleanCode })
        });
        const data = await this.readJson(res);
        if (!res.ok) {
            throw new Error(data.error || 'خطا در تایید کد و اتصال حساب');
        }

        if (data.user) {
            this.currentUser = {
                ...this.currentUser,
                ...data.user,
                username: data.user.username || this.currentUser.username,
                email: data.user.email || this.currentUser.email,
                phone: data.user.phone || this.currentUser.phone,
                role: data.user.role || this.currentUser.role,
                subscription_status: data.user.subscription_status || this.currentUser.subscription_status,
                subscription_plan: data.user.subscription_plan || this.currentUser.subscription_plan,
                subscription_expires_at: data.user.subscription_expires_at || this.currentUser.subscription_expires_at
            };
            this.saveActiveSession(this.currentUser);
        }

        return data;
    }

    // Admin helper endpoints
    async adminGetUsers() {
        if (!this.isAdmin()) throw new Error('دسترسی غیرمجاز. لطفاً با حساب مدیریت وارد شوید.');
        const res = await this.safeFetch('/api/admin/users', {
                credentials: 'same-origin',
            headers: { 'Authorization': 'Bearer ' + this.sessionToken }
        });
        if (!res.ok) {
            const errData = await this.readJson(res).catch(() => ({}));
            throw new Error(errData.error || 'خطا در ارتباط با سرور: ' + res.status);
        }
        const data = await this.readJson(res);
        return data.users || [];
    }

    async adminUserAction(userId, action, extra = {}) {
        if (!this.isAdmin()) throw new Error('دسترسی غیرمجاز. لطفاً با حساب مدیریت وارد شوید.');
        const payload = typeof extra === 'object' 
            ? { userId, action, ...extra } 
            : { userId, action, durationMonths: extra };
        const res = await this.safeFetch('/api/admin/users/action', {
                credentials: 'same-origin',
            method: 'POST',
            headers: { 
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + this.sessionToken 
            },
            body: JSON.stringify(payload)
        });
        if (!res.ok) {
            const errData = await this.readJson(res).catch(() => ({}));
            throw new Error(errData.error || 'خطا در اعمال عملیات: ' + res.status);
        }
        const data = await this.readJson(res);
        return data;
    }

    async adminGetDiscounts() {
        if (!this.isAdmin()) throw new Error('دسترسی غیرمجاز. لطفاً با حساب مدیریت وارد شوید.');
        const res = await this.safeFetch('/api/admin/discounts', {
                credentials: 'same-origin',
            headers: { 'Authorization': 'Bearer ' + this.sessionToken }
        });
        const data = await this.readJson(res);
        if (!res.ok) throw new Error(data.error || 'خطا در دریافت کدهای تخفیف');
        return data.discounts || [];
    }

    async adminCreateDiscount(payload) {
        if (!this.isAdmin()) throw new Error('دسترسی غیرمجاز. لطفاً با حساب مدیریت وارد شوید.');
        const res = await this.safeFetch('/api/admin/discounts/create', {
                credentials: 'same-origin',
            method: 'POST',
            headers: { 
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + this.sessionToken 
            },
            body: JSON.stringify(payload)
        });
        const data = await this.readJson(res);
        if (!res.ok) throw new Error(data.error || 'خطا در ایجاد کد تخفیف');
        return data;
    }

    async adminDeleteDiscount(id) {
        if (!this.isAdmin()) throw new Error('دسترسی غیرمجاز. لطفاً با حساب مدیریت وارد شوید.');
        const res = await this.safeFetch('/api/admin/discounts/delete', {
                credentials: 'same-origin',
            method: 'POST',
            headers: { 
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + this.sessionToken 
            },
            body: JSON.stringify({ id })
        });
        const data = await this.readJson(res);
        if (!res.ok) throw new Error(data.error || 'خطا در حذف کد تخفیف');
        return data;
    }

    async adminChangeCredentials(newUsername, newPassword, newEmail = '') {
        if (!this.isAdmin()) throw new Error('دسترسی غیرمجاز. لطفاً با حساب مدیریت وارد شوید.');
        const res = await this.safeFetch('/api/admin/change-credentials', {
                credentials: 'same-origin',
            method: 'POST',
            headers: { 
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + this.sessionToken 
            },
            body: JSON.stringify({ newUsername, newPassword, newEmail })
        });
        const data = await this.readJson(res);
        if (!res.ok) throw new Error(data.error || 'خطا در تغییر مشخصات مدیر');
        return data;
    }

    async adminSendTelegramRecommendation(movieId = null) {
        if (!this.isAdmin()) throw new Error('دسترسی غیرمجاز. لطفاً با حساب مدیریت وارد شوید.');
        const res = await this.safeFetch('/api/admin/telegram/send', {
                credentials: 'same-origin',
            method: 'POST',
            headers: { 
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + this.sessionToken 
            },
            body: JSON.stringify({ movieId })
        });
        const data = await this.readJson(res);
        if (!res.ok) throw new Error(data.error || data.message || 'خطا در ارسال به تلگرام');
        return data;
    }

    async adminSendTelegramNews(force = true) {
        if (!this.isAdmin()) throw new Error('دسترسی غیرمجاز. لطفاً با حساب مدیریت وارد شوید.');
        const res = await this.safeFetch('/api/admin/telegram/send-news', {
                credentials: 'same-origin',
            method: 'POST',
            headers: { 
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + this.sessionToken 
            },
            body: JSON.stringify({ force })
        });
        const data = await this.readJson(res);
        if (!res.ok) throw new Error(data.error || data.message || 'خطا در ارسال خبر به تلگرام');
        return data;
    }

    async adminRunTelegramAutopilot() {
        if (!this.isAdmin()) throw new Error('دسترسی غیرمجاز. لطفاً با حساب مدیریت وارد شوید.');
        const res = await this.safeFetch('/api/admin/telegram/autopilot-run', {
                credentials: 'same-origin',
            method: 'POST',
            headers: { 
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + this.sessionToken 
            }
        });
        const data = await this.readJson(res);
        if (!res.ok) throw new Error(data.error || data.message || 'خطا در اجرای اتوپایلوت');
        return data;
    }

    async adminGetTelegramStatus() {
        if (!this.isAdmin()) throw new Error('دسترسی غیرمجاز. لطفاً با حساب مدیریت وارد شوید.');
        const res = await this.safeFetch('/api/admin/telegram/status', {
                credentials: 'same-origin',
            headers: { 'Authorization': 'Bearer ' + this.sessionToken }
        });
        const data = await this.readJson(res);
        if (!res.ok) throw new Error(data.error || 'خطا در دریافت وضعیت ربات');
        return data;
    }

    /**
     * Request an online BitPay payment URL for a subscription plan
     */
    async requestPayment(planKey, discountCode = '') {
        // Cookie-only sessions have no in-memory token after the first /me; gate on the session,
        // not on the token, or a logged-in user is told to log in after a page refresh.
        if (!this.isLoggedIn()) {
            throw new Error('برای خرید اشتراک ابتدا باید وارد حساب کاربری خود شوید.');
        }

        const res = await this.safeFetch('/api/pay/request', {
                credentials: 'same-origin',
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + this.sessionToken
            },
            body: JSON.stringify({
                plan: planKey,
                discountCode: discountCode || ''
            })
        });

        const data = await this.readJson(res);
        if (!res.ok) {
            throw new Error(data.error || 'خطا در ارتباط با درگاه پرداخت.');
        }
        return data;
    }

    async adminGetPayments() {
        if (!this.isAdmin()) throw new Error('دسترسی غیرمجاز. لطفاً با حساب مدیریت وارد شوید.');
        const res = await this.safeFetch('/api/admin/payments', {
                credentials: 'same-origin',
            headers: { 'Authorization': 'Bearer ' + this.sessionToken }
        });
        const data = await this.readJson(res);
        if (!res.ok) throw new Error(data.error || 'خطا در دریافت لیست تراکنش‌ها');
        return data.payments || [];
    }

    /**
     * Log out current user
     *
     * After the first /api/auth/me the session lives in an HttpOnly cookie and
     * `this.sessionToken` is null (syncCloudSession deletes the legacy localStorage token),
     * so the request must NEVER be gated on it: only the server can revoke the session
     * (sessions row + `Set-Cookie: token=; Max-Age=0`). The Bearer header is just an
     * optional extra for the in-memory token from the login response.
     *
     * Local state is cleared only after the server confirmed the logout (2xx, or 401/403
     * meaning the session is already gone). On a network/server failure we keep the user
     * signed in and show an error so the logout button can be retried — clearing local
     * state only would "log out" the tab while a reload silently logs the same account
     * back in. Resolves to true on success, false on failure.
     */
    async logout() {
        const headers = {};
        if (this.sessionToken) {
            headers['Authorization'] = 'Bearer ' + this.sessionToken;
        }
        let logoutFailed = false;
        try {
            const res = await this.safeFetch('/api/auth/logout', {
                credentials: 'same-origin',
                method: 'POST',
                headers
            });
            if (!res.ok && res.status !== 401 && res.status !== 403) {
                logoutFailed = true;
            }
        } catch (e) {
            logoutFailed = true;
        }

        if (logoutFailed) {
            try {
                if (window.app && typeof window.app.showToast === 'function') {
                    window.app.showToast('خروج از حساب کاربری انجام نشد. لطفاً اتصال اینترنت را بررسی کرده و دوباره تلاش کنید.');
                }
            } catch (e) {}
            return false;
        }

        this.sessionToken = null;
        // Drop the token and the legacy stores here as well: syncCloudSession only removes them
        // on a successful /me, so a stale token used to survive in localStorage.
        try {
            localStorage.removeItem(this.STORAGE_TOKEN_KEY);
            localStorage.removeItem('mwri_local_users');
            localStorage.removeItem('cinemahub_registered_users');
        } catch (e) {}
        this.saveActiveSession(null);
        return true;
    }

    isLoggedIn() {
        return !!this.currentUser;
    }

    /**
     * Toggle an item in a specific list and sync with D1
     */
    async toggleList(listName, item) {
        if (!this.isLoggedIn()) {
            throw new Error('برای افزودن به لیست، لطفاً ابتدا وارد حساب خود شوید.');
        }

        const validLists = ['favorites', 'watched', 'watchLater'];
        if (!validLists.includes(listName)) {
            throw new Error('نام لیست نامعتبر است.');
        }

        let list = this.currentUser[listName] || [];
        const index = list.findIndex(i => String(i.id) === String(item.id));
        let added = false;
        if (index > -1) {
            list.splice(index, 1);
            added = false;
        } else {
            list.unshift(item);
            added = true;
        }
        this.currentUser[listName] = list;
        this.saveActiveSession(this.currentUser);

        // Sync to D1. The HttpOnly cookie is enough after the first /me, so do not gate the
        // request on the in-memory token (it is null on every page load after that first sync).
        const listHeaders = { 'Content-Type': 'application/json' };
        if (this.sessionToken) {
            listHeaders['Authorization'] = 'Bearer ' + this.sessionToken;
        }
        fetch('/api/user/lists/toggle', {
            credentials: 'same-origin',
            method: 'POST',
            headers: listHeaders,
            body: JSON.stringify({ listName, item })
        }).catch(() => {});

        window.dispatchEvent(new CustomEvent('list:change', { 
            detail: { listName, itemId: item.id, added, user: this.currentUser } 
        }));

        return { added, listName, count: list.length };
    }

    isInList(listName, itemId) {
        if (!this.isLoggedIn() || !this.currentUser || !this.currentUser[listName]) return false;
        return this.currentUser[listName].some(i => String(i.id) === String(itemId));
    }

    getUserList(listName) {
        if (!this.isLoggedIn() || !this.currentUser[listName]) return [];
        return this.currentUser[listName];
    }
}

/**
 * Visual Canvas Captcha Generator & Validator
 */
class CaptchaManager {
    constructor(canvasId = 'captcha-canvas', inputId = 'auth-captcha-input', refreshBtnId = 'captcha-refresh-btn') {
        this.canvasId = canvasId;
        this.inputId = inputId;
        this.refreshBtnId = refreshBtnId;
        this.currentCode = '';
    }

    init() {
        this.canvas = document.getElementById(this.canvasId);
        this.input = document.getElementById(this.inputId);
        this.refreshBtn = document.getElementById(this.refreshBtnId);

        if (this.refreshBtn) {
            this.refreshBtn.addEventListener('click', () => this.generate());
        }
        if (this.canvas) {
            this.canvas.addEventListener('click', () => this.generate());
        }
        this.generate();
    }

    generate() {
        this.canvas = this.canvas || document.getElementById(this.canvasId);
        this.input = this.input || document.getElementById(this.inputId);
        if (!this.canvas) return;

        const ctx = this.canvas.getContext('2d');
        const width = this.canvas.width;
        const height = this.canvas.height;

        // 4 distinct characters (avoiding 0/O and 1/I confusion)
        const chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
        let code = '';
        for (let i = 0; i < 4; i++) {
            code += chars.charAt(Math.floor(Math.random() * chars.length));
        }
        this.currentCode = code;

        // Dark cinema gradient background
        const bgGrad = ctx.createLinearGradient(0, 0, width, height);
        bgGrad.addColorStop(0, '#0e111a');
        bgGrad.addColorStop(1, '#1a1f2c');
        ctx.fillStyle = bgGrad;
        ctx.fillRect(0, 0, width, height);

        // Anti-bot noise lines
        for (let i = 0; i < 4; i++) {
            ctx.strokeStyle = `rgba(229, 9, 20, ${0.25 + Math.random() * 0.35})`;
            ctx.lineWidth = 1.2 + Math.random() * 1.5;
            ctx.beginPath();
            ctx.moveTo(Math.random() * width, Math.random() * height);
            ctx.bezierCurveTo(
                Math.random() * width, Math.random() * height,
                Math.random() * width, Math.random() * height,
                Math.random() * width, Math.random() * height
            );
            ctx.stroke();
        }

        // Anti-bot noise dots
        for (let i = 0; i < 30; i++) {
            ctx.fillStyle = `rgba(255, 255, 255, ${0.15 + Math.random() * 0.4})`;
            ctx.beginPath();
            ctx.arc(Math.random() * width, Math.random() * height, 1.2, 0, Math.PI * 2);
            ctx.fill();
        }

        // Render characters with slight angle distortion
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'center';
        const charSpacing = width / 5;
        const colors = ['#ffffff', '#ff4d52', '#ffc107', '#4ade80'];

        for (let i = 0; i < 4; i++) {
            const char = code[i];
            ctx.save();
            const x = charSpacing * (i + 1);
            const y = height / 2 + (Math.random() * 4 - 2);
            const angle = (Math.random() - 0.5) * 0.35; // tilt

            ctx.translate(x, y);
            ctx.rotate(angle);

            ctx.font = `bold ${20 + Math.floor(Math.random() * 4)}px 'Vazirmatn', sans-serif`;
            ctx.fillStyle = colors[i % colors.length];
            ctx.shadowColor = 'rgba(0, 0, 0, 0.8)';
            ctx.shadowBlur = 4;
            ctx.fillText(char, 0, 0);
            ctx.restore();
        }

        if (this.input) {
            this.input.value = '';
        }
    }

    validate(userInput) {
        if (!userInput) return false;
        return userInput.trim().toUpperCase() === this.currentCode.toUpperCase();
    }
}

// Global instances
window.authManager = new AuthManager();
window.captchaManager = new CaptchaManager();
