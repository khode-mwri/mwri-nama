/**
 * Payments & Subscriptions Module (BitPay.ir / Shetab Gateway)
 * - Server-side Price Calculations
 * - Discount Code Validation
 * - Cumulative Subscription Extensions
 * - Payment Receipt HTML Rendering
 */

import { jsonResponse } from '../utils/cors.js';
import { getAuthUser } from '../auth/session.js';

// BitPay gateway key is provisioned as a Worker secret (`wrangler secret put BITPAY_API_KEY`)
// and is read from `env` only. This repository is public: never hardcode it again.
let bitpayMissingLogged = false;

function getBitpayApiKey(env) {
    const key = env && env.BITPAY_API_KEY;
    if (key) return key;
    if (!bitpayMissingLogged) {
        bitpayMissingLogged = true;
        console.error('[payments] BITPAY_API_KEY is not configured; the payment gateway is disabled.');
    }
    return null;
}

export const SUBSCRIPTION_PLANS = {
    '1m': { id: '1m', title: 'اشتراک ۱ ماهه', months: 1, priceTomans: 80000 },
    '3m': { id: '3m', title: 'اشتراک ۳ ماهه', months: 3, priceTomans: 160000 },
    '6m': { id: '6m', title: 'اشتراک ۶ ماهه', months: 6, priceTomans: 350000 },
    '12m': { id: '12m', title: 'اشتراک ۱۲ ماهه (یک‌ساله)', months: 12, priceTomans: 700000 }
};

export function renderPaymentReceiptHtml({ success, transId, factorId, planTitle, amountTomans, expiresAt, cardNum, errorMsg }) {
    const isSuccess = !!success;
    const siteUrl = 'https://mwri.app';
    const redirectTarget = isSuccess ? `${siteUrl}/?payment=success&t=${Date.now()}` : `${siteUrl}/?payment=failed`;

    let persianDate = 'نامشخص';
    if (expiresAt) {
        try {
            persianDate = new Intl.DateTimeFormat('fa-IR', {
                dateStyle: 'full',
                timeZone: 'Asia/Tehran'
            }).format(new Date(expiresAt));
        } catch (e) {
            persianDate = new Date(expiresAt).toISOString().split('T')[0];
        }
    }

    const priceText = amountTomans ? Number(amountTomans).toLocaleString('fa-IR') + ' تومان' : 'رایگان';

    return `<!DOCTYPE html>
<html lang="fa" dir="rtl">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${isSuccess ? 'پرداخت موفقیت‌آمیز اشتراک | موری‌فلیکس' : 'پرداخت ناموفق | موری‌فلیکس'}</title>
    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    <link href="https://fonts.googleapis.com/css2?family=Vazirmatn:wght@400;500;600;700;800;900&display=swap" rel="stylesheet">
    <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body {
            font-family: 'Vazirmatn', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
            background: #080a0f radial-gradient(circle at 50% 10%, rgba(229, 9, 20, 0.12) 0%, transparent 60%);
            color: #f1f5f9;
            min-height: 100vh;
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 1.5rem;
        }
        .receipt-card {
            background: rgba(17, 21, 32, 0.85);
            border: 1px solid rgba(255, 255, 255, 0.08);
            border-radius: 20px;
            max-width: 520px;
            width: 100%;
            overflow: hidden;
            box-shadow: 0 20px 40px rgba(0, 0, 0, 0.6), 0 0 50px ${isSuccess ? 'rgba(34, 197, 94, 0.15)' : 'rgba(239, 68, 68, 0.15)'};
            backdrop-filter: blur(20px);
        }
        .receipt-header {
            padding: 2.2rem 1.5rem 1.5rem;
            text-align: center;
            background: ${isSuccess ? 'linear-gradient(180deg, rgba(34, 197, 94, 0.15) 0%, transparent 100%)' : 'linear-gradient(180deg, rgba(239, 68, 68, 0.15) 0%, transparent 100%)'};
            border-bottom: 1px solid rgba(255, 255, 255, 0.06);
        }
        .status-icon-wrap {
            width: 76px;
            height: 76px;
            border-radius: 50%;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            margin-bottom: 1rem;
            background: ${isSuccess ? 'rgba(34, 197, 94, 0.2)' : 'rgba(239, 68, 68, 0.2)'};
            border: 2px solid ${isSuccess ? '#22c55e' : '#ef4444'};
        }
        .status-icon { font-size: 38px; color: ${isSuccess ? '#22c55e' : '#ef4444'}; }
        .receipt-title { font-size: 1.35rem; font-weight: 800; margin-bottom: 0.5rem; }
        .receipt-subtitle { font-size: 0.9rem; color: #94a3b8; line-height: 1.6; max-width: 440px; margin: 0 auto; }
        .receipt-body { padding: 1.5rem; }
        .receipt-details { background: rgba(0, 0, 0, 0.35); border-radius: 12px; padding: 1rem 1.25rem; margin-bottom: 1.5rem; }
        .detail-row { display: flex; justify-content: space-between; align-items: center; padding: 0.65rem 0; border-bottom: 1px dashed rgba(255, 255, 255, 0.08); font-size: 0.9rem; }
        .detail-row:last-child { border-bottom: none; }
        .detail-label { color: #94a3b8; }
        .detail-value { font-weight: 600; color: #f8fafc; direction: ltr; }
        .detail-value.persian { direction: rtl; }
        .detail-value.highlight { color: #e50914; font-weight: 700; }
        .actions-wrap { display: flex; flex-direction: column; gap: 0.75rem; }
        .btn-action { display: block; text-align: center; padding: 0.85rem 1.25rem; border-radius: 10px; font-weight: 700; text-decoration: none; font-size: 0.95rem; transition: all 0.2s ease; }
        .btn-primary-action { background: #e50914; color: #ffffff; }
        .btn-primary-action:hover { background: #b80710; }
        .btn-secondary-action { background: rgba(255, 255, 255, 0.06); color: #cbd5e1; border: 1px solid rgba(255, 255, 255, 0.1); }
        .btn-secondary-action:hover { background: rgba(255, 255, 255, 0.1); color: #ffffff; }
        .receipt-footer { text-align: center; padding: 1rem; font-size: 0.75rem; color: #64748b; border-top: 1px solid rgba(255, 255, 255, 0.04); }
    </style>
</head>
<body>
    <div class="receipt-card">
        <div class="receipt-header">
            <div class="status-icon-wrap">
                <span class="status-icon">${isSuccess ? '✓' : '✕'}</span>
            </div>
            <h1 class="receipt-title">${isSuccess ? 'پرداخت موفق و اشتراک فعال شد!' : 'پرداخت ناموفق یا لغو شده'}</h1>
            <p class="receipt-subtitle">
                ${isSuccess ? 'اشتراک ویژه موری‌فلیکس به صورت آنی برای حساب شما فعال شد. از تماشای فیلم‌ها و سریال‌ها لذت ببرید.' : (errorMsg || 'تراکنش در درگاه شاپرک نهایی نشد یا توسط کاربر لغو گردید. در صورت کسر وجه، حداکثر ظرف ۷۲ ساعت به کارت شما عودت داده می‌شود.')}
            </p>
        </div>
        <div class="receipt-body">
            <div class="receipt-details">
                ${planTitle ? `
                <div class="detail-row">
                    <span class="detail-label">پلن خریداری‌شده:</span>
                    <span class="detail-value highlight persian">${planTitle}</span>
                </div>` : ''}
                ${amountTomans ? `
                <div class="detail-row">
                    <span class="detail-label">مبلغ پرداختی:</span>
                    <span class="detail-value persian">${priceText}</span>
                </div>` : ''}
                ${transId ? `
                <div class="detail-row">
                    <span class="detail-label">کد رهگیری بانکی (شاپرک):</span>
                    <span class="detail-value highlight">${transId}</span>
                </div>` : ''}
                ${factorId ? `
                <div class="detail-row">
                    <span class="detail-label">شماره فاکتور:</span>
                    <span class="detail-value">${factorId}</span>
                </div>` : ''}
                ${cardNum ? `
                <div class="detail-row">
                    <span class="detail-label">شماره کارت پرداختی:</span>
                    <span class="detail-value">${cardNum}</span>
                </div>` : ''}
                ${isSuccess && expiresAt ? `
                <div class="detail-row">
                    <span class="detail-label">تاریخ پایان اعتبار اشتراک:</span>
                    <span class="detail-value persian" style="color: #4ade80;">${persianDate}</span>
                </div>` : ''}
            </div>
            <div class="actions-wrap">
                <a href="${redirectTarget}" class="btn-action btn-primary-action">
                    ${isSuccess ? '🎬 ورود به موری‌فلیکس و شروع تماشا' : '🔄 تلاش مجدد و بازگشت به سایت'}
                </a>
                <a href="https://t.me/Mwriflix" target="_blank" rel="noopener noreferrer" class="btn-action btn-secondary-action">
                    💬 پشتیبانی تلگرام (@Mwriflix)
                </a>
            </div>
        </div>
        <div class="receipt-footer">
            موری فلیکس (mwri.app) | سیستم امن پرداخت شاپرک
        </div>
    </div>
</body>
</html>`;
}

/**
 * Handle POST /api/discounts/validate
 */
export async function handleValidateDiscount(request, env) {
    let body;
    try {
        body = await request.json();
    } catch (e) {
        // A malformed body used to fall through to the generic catch and answer
        // 500 with the JSON parser's own message ("Expected property name…").
        return jsonResponse({ error: 'درخواست نامعتبر است.' }, 400, request);
    }

    try {
        const { code, plan } = body || {};
        if (!code || typeof code !== 'string') {
            return jsonResponse({ error: 'کد تخفیف مشخص نشده است.' }, 400, request);
        }

        const cleanCode = code.trim().toUpperCase();
        const discount = await env.DB.prepare(
            'SELECT * FROM discount_codes WHERE code = ?'
        ).bind(cleanCode).first();

        if (!discount) {
            return jsonResponse({ error: 'کد تخفیف وارد شده معتبر نیست یا وجود ندارد.' }, 404, request);
        }

        if (discount.is_active !== 1) {
            return jsonResponse({ error: 'این کد تخفیف در حال حاضر غیرفعال است.' }, 400, request);
        }

        if (discount.expires_at && new Date(discount.expires_at).getTime() < Date.now()) {
            return jsonResponse({ error: 'مهلت استفاده از این کد تخفیف به پایان رسیده است.' }, 400, request);
        }

        if (discount.max_uses > 0 && discount.used_count >= discount.max_uses) {
            return jsonResponse({ error: 'ظرفیت استفاده از این کد تخفیف تکمیل شده است.' }, 400, request);
        }

        if (discount.plan_scope && discount.plan_scope !== 'all' && plan && discount.plan_scope !== plan) {
            return jsonResponse({ error: `این کد تخفیف فقط برای پلن ${discount.plan_scope} قابل استفاده است.` }, 400, request);
        }

        return jsonResponse({
            valid: true,
            code: discount.code,
            percent: discount.percent,
            planScope: discount.plan_scope
        }, 200, request);
    } catch (err) {
        console.error('[payments] discount validation failed:', err);
        return jsonResponse({ error: 'خطا در اعتبارسنجی کد تخفیف. لطفاً دوباره تلاش کنید.' }, 500, request);
    }
}

/**
 * Handle POST /api/pay/request
 */
export async function handlePayRequest(request, env) {
    const user = await getAuthUser(request, env.DB);
    if (!user) {
        return jsonResponse({ error: 'برای خرید اشتراک ابتدا باید وارد حساب کاربری خود شوید.' }, 401, request);
    }
    if (user.is_blocked === 1) {
        return jsonResponse({ error: 'حساب کاربری شما توسط مدیریت مسدود شده است.' }, 403, request);
    }

    // Flood check
    const pendingCheck = await env.DB.prepare(
        "SELECT COUNT(*) as cnt FROM payments WHERE user_id = ? AND status = 'pending' AND created_at > datetime('now', '-15 minutes')"
    ).bind(user.id).first();
    if (pendingCheck && pendingCheck.cnt >= 3) {
        return jsonResponse({ error: 'شما در حال حاضر فاکتورهای پرداخت در انتظار دارید. لطفاً فاکتور قبلی را تکمیل کنید یا ۱۰ دقیقه دیگر تلاش نمایید.' }, 429, request);
    }

    let body;
    try {
        body = await request.json();
    } catch (e) {
        return jsonResponse({ error: 'درخواست نامعتبر است.' }, 400, request);
    }

    try {
        const { plan, discountCode } = body || {};
        const planObj = SUBSCRIPTION_PLANS[plan];
        if (!planObj) {
            return jsonResponse({ error: 'پلن اشتراک انتخابی نامعتبر است.' }, 400, request);
        }

        let finalPriceTomans = planObj.priceTomans;
        let appliedDiscountCode = null;
        let appliedDiscountPercent = 0;

        if (discountCode && typeof discountCode === 'string' && discountCode.trim()) {
            const cleanCode = discountCode.trim().toUpperCase();
            const discount = await env.DB.prepare(
                'SELECT * FROM discount_codes WHERE code = ? AND is_active = 1'
            ).bind(cleanCode).first();

            if (discount) {
                const isExpired = discount.expires_at && new Date(discount.expires_at).getTime() < Date.now();
                const isExhausted = discount.max_uses > 0 && discount.used_count >= discount.max_uses;
                const isScopeValid = !discount.plan_scope || discount.plan_scope === 'all' || discount.plan_scope === plan;

                if (!isExpired && !isExhausted && isScopeValid) {
                    appliedDiscountCode = cleanCode;
                    appliedDiscountPercent = discount.percent;
                    const discountAmount = Math.round((planObj.priceTomans * appliedDiscountPercent) / 100);
                    finalPriceTomans = Math.max(0, planObj.priceTomans - discountAmount);
                }
            }
        }

        // 100% Free coupon
        if (finalPriceTomans === 0) {
            const now = Date.now();
            let baseTime = now;
            if (user.subscription_status === 'active' && user.subscription_expires_at) {
                const curExp = new Date(user.subscription_expires_at).getTime();
                if (curExp > now) baseTime = curExp;
            }
            const newExpiresAt = new Date(baseTime + planObj.months * 30 * 86400000).toISOString();

            await env.DB.prepare(`
                UPDATE users 
                SET subscription_status = 'active', subscription_plan = ?, subscription_expires_at = ?
                WHERE id = ?
            `).bind(planObj.id, newExpiresAt, user.id).run();

            if (appliedDiscountCode) {
                await env.DB.prepare('UPDATE discount_codes SET used_count = used_count + 1 WHERE code = ?').bind(appliedDiscountCode).run();
            }

            const factorId = `MF-FREE-${Date.now()}-${user.id}`;
            await env.DB.prepare(`
                INSERT INTO payments (user_id, user_name, user_email, plan_id, months, amount_tomans, amount_rials, discount_code, discount_percent, factor_id, status, verified_at)
                VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?, 'completed', CURRENT_TIMESTAMP)
            `).bind(user.id, user.username || user.name, user.email, planObj.id, planObj.months, appliedDiscountCode, appliedDiscountPercent, factorId).run();

            return jsonResponse({
                success: true,
                free: true,
                message: 'اشتراک شما با کد تخفیف ۱۰۰٪ با موفقیت فعال شد.',
                expiresAt: newExpiresAt
            }, 200, request);
        }

        const apiKey = getBitpayApiKey(env);
        if (!apiKey) {
            return jsonResponse({ error: 'درگاه پرداخت پیکربندی نشده است' }, 503, request);
        }

        const amountRials = finalPriceTomans * 10;
        const factorId = `MF-${Date.now()}-${user.id}-${Math.floor(1000 + Math.random() * 9000)}`;

        await env.DB.prepare(`
            INSERT INTO payments (user_id, user_name, user_email, plan_id, months, amount_tomans, amount_rials, discount_code, discount_percent, factor_id, status)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
        `).bind(
            user.id,
            user.username || user.name,
            user.email,
            planObj.id,
            planObj.months,
            finalPriceTomans,
            amountRials,
            appliedDiscountCode,
            appliedDiscountPercent,
            factorId
        ).run();

        const redirectUrl = new URL('/api/pay/callback', request.url).toString();

        const postData = new URLSearchParams({
            api: apiKey,
            amount: String(amountRials),
            redirect: redirectUrl,
            factorId: factorId,
            name: (user.name || user.username || 'کاربر موری‌فلیکس').slice(0, 50),
            email: user.email || '',
            description: `خرید ${planObj.title} موری‌فلیکس (کاربر #${user.id})`
        });

        const bitpayRes = await fetch('https://bitpay.ir/payment/gateway-send', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'User-Agent': 'MwriFlix-Payment-Worker/1.0'
            },
            body: postData.toString()
        });

        const rawResponse = await bitpayRes.text();
        const idGetNum = parseInt(rawResponse.trim(), 10);

        if (isNaN(idGetNum) || idGetNum <= 0) {
            await env.DB.prepare("UPDATE payments SET status = 'error' WHERE factor_id = ?").bind(factorId).run();
            const bitpayErrors = {
                '-1': 'کلید api ارسال شده معتبر نیست.',
                '-2': 'مبلغ تراکنش نامعتبر است (حداقل ۱۰۰۰ ریال).',
                '-3': 'آدرس بازگشت (redirect) نامعتبر است.',
                '-4': 'درگاه در حالت آزمایشی است یا فاکتور تکراری است.'
            };
            const errorReason = bitpayErrors[String(idGetNum)] || 'پاسخ نامعتبر از درگاه پرداخت.';
            return jsonResponse({ error: `خطا در اتصال به درگاه بانکی: ${errorReason}` }, 502, request);
        }

        await env.DB.prepare('UPDATE payments SET id_get = ? WHERE factor_id = ?').bind(String(idGetNum), factorId).run();

        const paymentGatewayUrl = `https://bitpay.ir/payment/gateway-${idGetNum}-get`;

        return jsonResponse({
            success: true,
            id_get: idGetNum,
            paymentUrl: paymentGatewayUrl,
            factorId: factorId,
            amountTomans: finalPriceTomans,
            planTitle: planObj.title
        }, 200, request);
    } catch (err) {
        console.error('[payments] create transaction failed:', err);
        return jsonResponse({ error: 'خطای سرور در ایجاد تراکنش. لطفاً دوباره تلاش کنید.' }, 500, request);
    }
}

/**
 * Handle GET/POST /api/pay/callback
 */
export async function handlePayCallback(request, env) {
    const url = new URL(request.url);

    let transId = url.searchParams.get('trans_id');
    let idGet = url.searchParams.get('id_get');
    let factorId = url.searchParams.get('factorId') || url.searchParams.get('factor_id');
    let cardNum = url.searchParams.get('card_num');

    if (request.method === 'POST') {
        try {
            const contentType = request.headers.get('content-type') || '';
            if (contentType.includes('application/x-www-form-urlencoded')) {
                const formData = await request.text();
                const parsed = new URLSearchParams(formData);
                if (parsed.get('trans_id')) transId = parsed.get('trans_id');
                if (parsed.get('id_get')) idGet = parsed.get('id_get');
                if (parsed.get('factorId')) factorId = parsed.get('factorId');
                if (parsed.get('factor_id')) factorId = parsed.get('factor_id');
                if (parsed.get('card_num')) cardNum = parsed.get('card_num');
            }
        } catch (e) {}
    }

    let payment = null;
    if (factorId) {
        payment = await env.DB.prepare('SELECT * FROM payments WHERE factor_id = ?').bind(factorId).first();
    }
    if (!payment && idGet) {
        payment = await env.DB.prepare('SELECT * FROM payments WHERE id_get = ?').bind(String(idGet)).first();
    }

    if (!payment) {
        return new Response(renderPaymentReceiptHtml({
            success: false,
            errorMsg: 'اطلاعات تراکنش در پایگاه‌داده یافت نشد یا شناسه فاکتور نامعتبر است.'
        }), {
            status: 400,
            headers: { 'Content-Type': 'text/html; charset=utf-8' }
        });
    }

    const planObj = SUBSCRIPTION_PLANS[payment.plan_id] || { title: payment.plan_id };

    if (payment.status === 'completed') {
        const user = await env.DB.prepare('SELECT subscription_expires_at FROM users WHERE id = ?').bind(payment.user_id).first();
        return new Response(renderPaymentReceiptHtml({
            success: true,
            transId: payment.trans_id,
            factorId: payment.factor_id,
            planTitle: planObj.title,
            amountTomans: payment.amount_tomans,
            expiresAt: user ? user.subscription_expires_at : null,
            cardNum: payment.card_num
        }), {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' }
        });
    }

    if (!transId || String(transId) === '0' || Number(transId) <= 0) {
        await env.DB.prepare("UPDATE payments SET status = 'canceled' WHERE id = ?").bind(payment.id).run();
        return new Response(renderPaymentReceiptHtml({
            success: false,
            factorId: payment.factor_id,
            planTitle: planObj.title,
            amountTomans: payment.amount_tomans,
            errorMsg: 'تراکنش در درگاه بانکی توسط کاربر لغو شد یا پرداخت به درستی صورت نگرفت.'
        }), {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' }
        });
    }

    const apiKey = getBitpayApiKey(env);
    if (!apiKey) {
        return jsonResponse({ error: 'درگاه پرداخت پیکربندی نشده است' }, 503, request);
    }

    // Invoice identity check (anti-underpay). BitPay's `gateway-result-second` only
    // answers "this api key owns trans_id/id_get"; it does NOT report the paid
    // amount, and this handler never compares amounts. So without this rule a payer
    // could buy a cheap 1-month invoice, then call
    // /api/pay/callback?factorId=<their own 12-month invoice>&trans_id=<1-month
    // trans_id>&id_get=<1-month id_get>: the gateway verifies that pair, and the
    // expensive invoice would be completed and credited. The id_get stored on the
    // invoice therefore wins over the one in the query string: the verify call is
    // always made with the invoice's own id_get, so a transaction belonging to a
    // different invoice cannot verify here. (A missing stored id_get — legacy rows
    // only — still falls back to the supplied value so old callbacks keep working.)
    const invoiceIdGet = payment.id_get ? String(payment.id_get) : '';
    const suppliedIdGet = idGet ? String(idGet) : '';
    if (invoiceIdGet && suppliedIdGet && suppliedIdGet !== invoiceIdGet) {
        console.warn('[payments] callback id_get does not belong to this invoice; verifying with the invoice value instead');
    }

    const verifyForm = new URLSearchParams({
        api: apiKey,
        trans_id: String(transId),
        id_get: invoiceIdGet || suppliedIdGet
    });

    let verifyText = '';
    try {
        const verifyRes = await fetch('https://bitpay.ir/payment/gateway-result-second', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'User-Agent': 'MwriFlix-Payment-Worker/1.0'
            },
            body: verifyForm.toString()
        });
        verifyText = (await verifyRes.text()).trim();
    } catch (e) {
        // Never put the gateway/network error text into the public receipt page.
        console.error('[payments] gateway verification request failed:', e);
        verifyText = '';
    }

    if (verifyText === '1') {
        // Idempotency (money path): two duplicate callbacks (browser redirect plus a
        // gateway retry, or two concurrent hits) used to both read status='pending',
        // both verify '1' and BOTH extend the subscription — one payment credited
        // twice. Claim the transition atomically instead; only the request whose
        // UPDATE actually changed a non-completed row may credit the user / coupon.
        const completion = await env.DB.prepare(`
            UPDATE payments 
            SET status = 'completed', trans_id = ?, card_num = ?, verified_at = CURRENT_TIMESTAMP 
            WHERE id = ? AND status <> 'completed'
        `).bind(String(transId), cardNum ? String(cardNum) : null, payment.id).run();

        // Credit unless D1 explicitly reports that zero rows changed (i.e. a parallel
        // callback already completed this invoice). Missing meta must not lose money.
        const justCompleted = !(completion && completion.meta && completion.meta.changes === 0);

        if (!justCompleted) {
            const existingUser = await env.DB.prepare('SELECT subscription_expires_at FROM users WHERE id = ?').bind(payment.user_id).first();
            return new Response(renderPaymentReceiptHtml({
                success: true,
                transId: String(transId),
                factorId: payment.factor_id,
                planTitle: planObj.title,
                amountTomans: payment.amount_tomans,
                expiresAt: existingUser ? existingUser.subscription_expires_at : null,
                cardNum: cardNum ? String(cardNum) : null
            }), {
                status: 200,
                headers: { 'Content-Type': 'text/html; charset=utf-8' }
            });
        }

        if (payment.discount_code) {
            await env.DB.prepare('UPDATE discount_codes SET used_count = used_count + 1 WHERE code = ?').bind(payment.discount_code).run().catch(() => {});
        }

        const targetUser = await env.DB.prepare('SELECT id, subscription_status, subscription_expires_at FROM users WHERE id = ?').bind(payment.user_id).first();

        const now = Date.now();
        let baseTime = now;
        if (targetUser && targetUser.subscription_status === 'active' && targetUser.subscription_expires_at) {
            const curExp = new Date(targetUser.subscription_expires_at).getTime();
            if (curExp > now) {
                baseTime = curExp;
            }
        }
        const additionalDays = payment.months * 30;
        const newExpiresAt = new Date(baseTime + additionalDays * 86400000).toISOString();

        await env.DB.prepare(`
            UPDATE users 
            SET subscription_status = 'active', subscription_plan = ?, subscription_expires_at = ? 
            WHERE id = ?
        `).bind(payment.plan_id, newExpiresAt, payment.user_id).run();

        return new Response(renderPaymentReceiptHtml({
            success: true,
            transId: String(transId),
            factorId: payment.factor_id,
            planTitle: planObj.title,
            amountTomans: payment.amount_tomans,
            expiresAt: newExpiresAt,
            cardNum: cardNum ? String(cardNum) : null
        }), {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' }
        });
    } else {
        // Never downgrade an invoice that a parallel callback already completed
        // (one duplicate can lose the gateway answer while the other succeeds).
        await env.DB.prepare("UPDATE payments SET status = 'failed', trans_id = ? WHERE id = ? AND status <> 'completed'").bind(String(transId), payment.id).run();

        const bitpayVerifyErrors = {
            '-1': 'کلید api معتبر نیست.',
            '-2': 'کد رهگیری تراکنش (trans_id) نامعتبر است.',
            '-3': 'شناسه پرداخت (id_get) نامعتبر است.',
            '-4': 'تراکنش یافت نشد یا در حالت پرداخت‌نشده قرار دارد.'
        };
        const detailErr = bitpayVerifyErrors[verifyText] || 'پاسخ درگاه تأیید نشد.';

        return new Response(renderPaymentReceiptHtml({
            success: false,
            factorId: payment.factor_id,
            planTitle: planObj.title,
            amountTomans: payment.amount_tomans,
            errorMsg: `تاییدیه رسمی درگاه پرداخت صادر نشد (${detailErr}). در صورت کسر وجه از حساب، مبلغ حداکثر ظرف ۷۲ ساعت آینده توسط بانک به کارت شما بازگشت داده خواهد شد.`
        }), {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' }
        });
    }
}
