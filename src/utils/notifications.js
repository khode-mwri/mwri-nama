/**
 * Notification Utilities (SMS and Email OTP delivery)
 */

export const DISPOSABLE_EMAIL_DOMAINS = [
    'tempmail.com', '10minutemail.com', 'guerrillamail.com', 'throwawaymail.com', 
    'mailinator.com', 'trashmail.com', 'fakeinbox.com', 'yopmail.com', 'temp-mail.org',
    'dispostable.com', 'getairmail.com', 'mohmal.com', 'burnermail.io'
];

/**
 * Send OTP verification email via Resend API
 */
export async function sendResendOtpEmail(apiKey, toEmail, code, customSubject = null, customTitle = null, customDesc = null) {
    const title = customTitle || 'تایید آدرس ایمیل';
    const desc = customDesc || 'جهت تایید هویت و تکمیل ثبت‌نام در موری‌فلیکس، کد ۶ رقمی زیر را در سایت وارد کنید:';
    const emailSubject = customSubject || `کد تایید در موری‌فلیکس: ${code}`;

    const htmlBody = `
    <!DOCTYPE html>
    <html dir="rtl" lang="fa">
    <head>
        <meta charset="utf-8">
        <style>
            body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #0b0e14; color: #ffffff; padding: 20px; margin: 0; }
            .container { max-width: 500px; margin: 0 auto; background: #131722; border-radius: 12px; border: 1px solid #232936; overflow: hidden; }
            .header { background: linear-gradient(135deg, #e50914 0%, #b20710 100%); padding: 24px; text-align: center; }
            .header h1 { margin: 0; font-size: 24px; color: #ffffff; letter-spacing: 1px; }
            .content { padding: 30px 24px; text-align: center; line-height: 1.8; }
            .title { font-size: 18px; font-weight: bold; margin-bottom: 12px; color: #ffffff; }
            .desc { font-size: 14px; color: #94a3b8; margin-bottom: 20px; }
            .code-box { background: #1a202c; border: 2px dashed #e50914; border-radius: 10px; padding: 16px; margin: 20px 0; font-size: 34px; font-weight: 800; letter-spacing: 8px; color: #ffc107; font-family: monospace; display: inline-block; min-width: 200px; }
            .warning { font-size: 12px; color: #64748b; margin-top: 25px; border-top: 1px solid #1e293b; padding-top: 15px; }
            .footer { background: #0c0f17; padding: 14px; text-align: center; font-size: 11px; color: #475569; }
        </style>
    </head>
    <body>
        <div class="container">
            <div class="header">
                <h1>🎬 موری فلیکس | MwriFlix</h1>
            </div>
            <div class="content">
                <div class="title">${title}</div>
                <div class="desc">${desc}</div>
                <div class="code-box">${code}</div>
                <div class="desc">این کد به مدت <strong>۱۰ دقیقه</strong> معتبر است.</div>
                <div class="warning">
                    ⚠️ اگر شما این درخواست را ثبت نکرده‌اید، این ایمیل را نادیده بگیرید. هرگز این کد را با دیگران به اشتراک نگذارید.
                </div>
            </div>
            <div class="footer">
                © 2026 MwriFlix (mwri.app) - تمامی حقوق محفوظ است.
            </div>
        </div>
    </body>
    </html>
    `;

    const sendCandidates = [
        'MwriFlix <auth@mwri.app>',
        'MwriFlix <onboarding@resend.dev>'
    ];

    let lastErr = null;
    for (const sender of sendCandidates) {
        try {
            const res = await fetch('https://api.resend.com/emails', {
                method: 'POST',
                headers: {
                    'Authorization': 'Bearer ' + apiKey,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    from: sender,
                    to: [toEmail],
                    subject: emailSubject,
                    html: htmlBody
                })
            });
            const data = await res.json();
            if (res.ok) {
                return { success: true, id: data.id, sender };
            } else {
                lastErr = data.message || JSON.stringify(data);
                if (data.message && (data.message.includes('domain') || data.message.includes('verify'))) {
                    continue;
                }
                break;
            }
        } catch (e) {
            lastErr = e.message;
        }
    }
    throw new Error(lastErr || 'خطا در برقراری ارتباط با سرویس Resend');
}

/**
 * Send OTP SMS with fallback providers
 */
export async function sendSmsOtp(env, phone, code) {
    // Never fall back to a hardcoded credential: the key comes from the Worker
    // secret SMSIR_API_KEY only (the old literal is leaked in the public git
    // history and must be rotated). Bind it with `wrangler secret put`.
    const smsirKey = env && env.SMSIR_API_KEY;
    const templateId = parseInt(env.SMSIR_TEMPLATE_ID || '255540');
    const kavenegarKey = env.KAVENEGAR_API_KEY;
    const ippanelKey = env.IPPANEL_API_KEY || env.FARAZSMS_API_KEY;
    const ghasedakKey = env.GHASEDAK_API_KEY;

    // 1. Primary Active Provider: SMS.ir
    if (smsirKey) {
        try {
            const res = await fetch('https://api.sms.ir/v1/send/verify', {
                method: 'POST',
                headers: { 
                    'Content-Type': 'application/json', 
                    'Accept': 'application/json',
                    'x-api-key': smsirKey 
                },
                body: JSON.stringify({
                    mobile: phone,
                    templateId: templateId,
                    parameters: [{ name: 'CODE', value: String(code) }]
                })
            });
            const data = await res.json();
            if (res.ok && (data.status === 1 || data.data?.messageId)) {
                return { success: true, provider: 'smsir', data };
            } else {
                console.error('SMS.ir verify error:', data);
                throw new Error(data.message || 'خطا در ارسال پیامک از طریق سامانه SMS.ir');
            }
        } catch (e) {
            console.error('SMS.ir send failed:', e);
            if (!kavenegarKey && !ippanelKey && !ghasedakKey) {
                throw e;
            }
        }
    }

    // 2. Kavenegar
    if (kavenegarKey) {
        try {
            const template = env.KAVENEGAR_TEMPLATE || 'verify';
            const lookupUrl = `https://api.kavenegar.com/v1/${kavenegarKey}/verify/lookup.json?receptor=${phone}&token=${code}&template=${template}`;
            const res = await fetch(lookupUrl);
            const data = await res.json();
            if (data.return && data.return.status === 200) {
                return { success: true, provider: 'kavenegar' };
            }
            const sendUrl = `https://api.kavenegar.com/v1/${kavenegarKey}/sms/send.json?receptor=${phone}&message=${encodeURIComponent('کد تایید موری‌فلیکس: ' + code + '\nاعتبار: ۵ دقیقه')}`;
            const res2 = await fetch(sendUrl);
            const data2 = await res2.json();
            return { success: true, provider: 'kavenegar', data: data2 };
        } catch (e) {
            console.error('Kavenegar SMS error:', e);
        }
    }

    // 3. IPPanel / FarazSMS
    if (ippanelKey) {
        try {
            const patternCode = env.IPPANEL_PATTERN_CODE || env.FARAZSMS_PATTERN_CODE;
            if (patternCode) {
                const res = await fetch('https://api2.ippanel.com/api/v1/sms/pattern/normal/send', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'apikey': ippanelKey },
                    body: JSON.stringify({
                        code: patternCode,
                        sender: env.IPPANEL_SENDER || '+983000505',
                        recipient: phone,
                        variable: { code: code }
                    })
                });
                return { success: true, provider: 'ippanel' };
            }
        } catch (e) {
            console.error('IPPanel SMS error:', e);
        }
    }

    // 4. Ghasedak
    if (ghasedakKey) {
        try {
            const formData = new URLSearchParams();
            formData.append('receptor', phone);
            formData.append('type', '1');
            formData.append('template', env.GHASEDAK_TEMPLATE || 'mwriflix');
            formData.append('param1', code);
            const res = await fetch('https://api.ghasedak.me/v2/verification/send/simple', {
                method: 'POST',
                headers: { 'apikey': ghasedakKey, 'Content-Type': 'application/x-www-form-urlencoded' },
                body: formData.toString()
            });
            return { success: true, provider: 'ghasedak' };
        } catch (e) {
            console.error('Ghasedak SMS error:', e);
        }
    }

    // Fail closed: no SMS provider is configured. Never log the OTP and never
    // echo it back to the client (both used to happen here), and never pretend
    // the message was delivered.
    console.error('سرویس ارسال پیامک پیکربندی نشده است: هیچ کلید API برای ارائه‌دهنده پیامک روی این Worker تعریف نشده.');
    throw new Error('سرویس ارسال پیامک در حال حاضر در دسترس نیست. لطفاً بعداً تلاش کنید.');
}
