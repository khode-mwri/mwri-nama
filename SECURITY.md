# امنیت و مدیریت کلیدها (SECURITY)

این مخزن قرار است **عمومی** شود. هر کلیدی که در کد باشد، با عمومی‌شدن مخزن برای
همیشه لو رفته است. قانون طلایی: **هیچ کلید، توکن یا رمزی داخل کد نیست؛ همه از
`env` خوانده می‌شوند و در Cloudflare Worker Secrets نگهداری می‌شوند.**

مخزن فقط کد را منتشر می‌کند؛ مقادیر محرمانه در Cloudflare Dashboard > Workers &
Pages > `mwri-nama` > Settings > Variables and Secrets (یا `wrangler secret put NAME`)
قرار می‌گیرند و هرگز در git نوشته نمی‌شوند.

---

## ۱) مدل تهدید (Threat Model)

۱. مهاجم فقط با دانستن آدرس سایت، به `js/*.js` و `index.html` دسترسی دارد؛ این
   فایل‌ها به مرورگر می‌روند و هر مقدار داخلشان «عمومی» است. اسکن فعلی: پاک.
۲. با عمومی‌شدن مخزن، مهاجم سورس بک‌اند (`src/`) و ابزارها (`tools/`) را هم
   می‌خواند؛ هر کلید هاردکدشده بلافاصله قابل استفاده است.
۳. کلید درگاه BitPay: ساخت فاکتور/لینک پرداخت جعلی با حساب ما، سوءاستفاده از
   اعتبار پذیرندگی و پیگیری تراکنش‌های درگاه.
۴. توکن ربات تلگرام: تصاحب ربات، ارسال پست در کانال، خواندن آپدیت‌ها و
   جعل هویت پشتیبانی.
۵. کلید Gemini: مصرف سهمیه/هزینه روی حساب ما و تولید محتوای مخرب با نام ما.
۶. کلید سرویس محتوای بالادست + هاست آن: استخراج «دیتابیس» فیلم/سریال که مزیت
   رقابتی محصول است (به همین دلیل `UPSTREAM_API_BASE` هم از env خوانده می‌شود).
۷. کلید پنل پیامک (SMS.ir): ارسال پیامک انبوه با حساب ما، هزینه و سوءاستفاده از
   جریان OTP.
۸. کلید Resend: ارسال ایمیل فیشینگ از دامنه تأییدشده `mwri.app` (بحرانی‌ترین
   اثر برند).
۹. کلید TMDB: مصرف سهمیه/مسدودی کلید؛ فقط کوکی/پستر تزئینی را از کار می‌اندازد.
۱۰. کاری که اکنون می‌کنیم: خواندن فقط از `env`، شکست ایمن (fail-closed) با پیام
    فارسی و بدون مقدار، لاگ یک‌باره و بدون افشای مقدار، اسکنر `tools/scan-secrets.mjs`
    و جدا نگه‌داشتن سورس بک‌اند از دارایی‌های عمومی سایت (`.assetsignore`).

---

## ۲) جدول کلیدها (Secret Inventory)

همه با `wrangler secret put <NAME>` تنظیم می‌شوند (یا از مسیر
Cloudflare Dashboard > Workers & Pages > mwri-nama > Settings > Variables and Secrets).
مقادیر هرگز در کد، git، پست، لاگ یا مستندات نوشته نمی‌شوند.

| Secret name | محل تنظیم | اگر تنظیم نشده باشد چه می‌شکند | در تاریخچه git لو رفته؟ |
|---|---|---|---|
| `BITPAY_API_KEY` | `wrangler secret put BITPAY_API_KEY` | `/api/pay/request` و callback با `503 {"error":"درگاه پرداخت پیکربندی نشده است"}` متوقف می‌شوند؛ کد تخفیف ۱۰۰٪ رایگان همچنان کار می‌کند | **بله — MUST ROTATE** |
| `TMDB_API_KEY` | `wrangler secret put TMDB_API_KEY` | فقط `fetchTmdbBackdrop` با `{ backdrop: null }` برمی‌گردد؛ پخش/دانلود و پوسترهای اپ دست‌نخورده | **بله — MUST ROTATE** |
| `TELEGRAM_BOT_TOKEN` | `wrangler secret put TELEGRAM_BOT_TOKEN` | اتوپایلوت خبر/پیشنهاد در تلگرام `skipped` می‌شود (لاگ یک‌باره)؛ سایت سالم است | **بله — MUST ROTATE** |
| `GEMINI_API_KEY` | `wrangler secret put GEMINI_API_KEY` | تولید متن هوش مصنوعی متوقف: خبر تلگرام ارسال نمی‌شود و پست پیشنهادی با قالب ثابت fallback ارسال می‌شود | **بله — MUST ROTATE** |
| `UPSTREAM_API_KEY` | `wrangler secret put UPSTREAM_API_KEY` | `/api/proxy` با `503 {"error":"سرویس محتوای بالادست پیکربندی نشده است."}`؛ کاتالوگ تلگرام خالی می‌شود؛ تغذیه محتوای سایت از API بالادست قطع می‌شود | **بله — MUST ROTATE** |
| `UPSTREAM_API_BASE` | `wrangler secret put UPSTREAM_API_BASE` | همان رفتار fail-closed بالا؛ هرگز به هاست هاردکدشده fallback نمی‌شود | **بله — باید پنهان بماند** |
| `RESEND_API_KEY` | `wrangler secret put RESEND_API_KEY` | OTP ایمیل و بازیابی رمز عبور با خطای فارسی ۵۰۰ شکست می‌خورد؛ OTP پیامکی مستقل است | **بله — MUST ROTATE** |
| `SMSIR_API_KEY` | `wrangler secret put SMSIR_API_KEY` | OTP پیامکی به Kavenegar/IPPanel (اگر تنظیم باشند) منتقل می‌شود، وگرنه شکست می‌خورد (پیام فارسی) | **بله — MUST ROTATE** |

> `TELEGRAM_CHAT_ID = '@Mwriflix'` عمومی است (هندل کانال) و **secret نیست**؛ عمداً
> در کد مانده و نباید جای دیگری تکرار شود.
>
> کلیدهای اختیاری `KAVENEGAR_API_KEY`، `IPPANEL_API_KEY`/`FARAZSMS_API_KEY`،
> `GHASEDAK_API_KEY` و `RESEND_API_KEY` در `src/utils/notifications.js` /
> `src/auth/routes.js` خوانده می‌شوند؛ برای فعال‌سازی هر سرویس باید ست شوند.

---

## ۳) چک‌لیست چرخش کلیدها (Rotation Checklist) — قبل از عمومی‌شدن اجباری

هر کلید زیر در تاریخچه git وجود دارد؛ حتی اگر از کد حذف شود، تاریخچه عمومی
می‌شود. **قبل از public کردن مخزن، همه را باطل و از نو صادر کنید** و سپس با
`wrangler secret put` مقدار جدید را ست کنید.

- [ ] **MUST ROTATE — BitPay** (`BITPAY_API_KEY`)
  پنل پذیرندگی: <https://bitpay.ir> → ورود → بخش API / کلید درگاه → ساخت کلید جدید
  (کلید قدیمی را غیرفعال یا باطل کنید). سپس `wrangler secret put BITPAY_API_KEY`.
- [ ] **MUST ROTATE — Gemini** (`GEMINI_API_KEY`)
  Google AI Studio: <https://aistudio.google.com/apikey> → کلید قدیمی Delete /
  Revoke → Create API key. سپس `wrangler secret put GEMINI_API_KEY`.
- [ ] **MUST ROTATE — SMS panel (SMS.ir)** (`SMSIR_API_KEY`)
  پنل SMS.ir: <https://sms.ir> → پنل کاربری → بخش API / توکن → ساخت توکن جدید و
  باطل‌کردن قبلی. سپس `wrangler secret put SMSIR_API_KEY`.
- [ ] **MUST ROTATE — TMDB** (`TMDB_API_KEY`)
  <https://www.themoviedb.org/settings/api> → API Key → Delete/Regenerate. سپس
  `wrangler secret put TMDB_API_KEY`.
- [ ] **MUST ROTATE — Telegram bot** (`TELEGRAM_BOT_TOKEN`)
  در تلگرام به `@BotFather` → `/mybots` → ربات → *API Token* → **Revoke current
  token**. سپس `wrangler secret put TELEGRAM_BOT_TOKEN`.
- [ ] **MUST ROTATE — سرویس محتوای بالادست** (`UPSTREAM_API_KEY` و `UPSTREAM_API_BASE`)
  از پنل ارائه‌دهنده (هاست فعلی API) کلید جدید بگیرید و کلید قبلی را باطل کنید؛
  سپس `wrangler secret put UPSTREAM_API_KEY` و `wrangler secret put UPSTREAM_API_BASE`.
  اگر ارائه‌دهنده امکان چرخش نمی‌دهد، همان کلید را «لو رفته» فرض کنید و در قرارداد
  با ارائه‌دهنده محدودسازی IP/نرخ درخواست بخواهید.
- [ ] **MUST ROTATE — Resend** (`RESEND_API_KEY`)
  <https://resend.com/api-keys> → کلید قبلی Revoke → Create API Key. سپس
  `wrangler secret put RESEND_API_KEY`.

پس از چرخش، هر سرویس را با یک درخواست واقعی (پرداخت ۱۰۰٪ تخفیف، OTP، پست
تلگرام) تست کنید.

---

## ۴) چک‌لیست قبل از عمومی‌شدن مخزن (Pre-public)

- [ ] همه کلیدهای بخش ۳ چرخانده شده‌اند و همه Secretها در Cloudflare ست شده‌اند.
- [ ] `node tools/scan-secrets.mjs` بدون هشدار و با **exit 0** تمام می‌شود.
- [ ] در GitHub: تنظیمات مخزن → **Settings → Code security and analysis** →
      **Secret scanning** و **Push protection** هر دو فعال باشند (پیشنهاد: فعال‌سازی
      روی همه مخزن و تأیید اعلان‌ها).
- [ ] تاریخچه بدون کلید است (بعد از چرخش باید صرفاً تأیید شود):
      ```powershell
      git log --all -p -- src js tools index.html | Select-String -Pattern "sk-|ghp_|AIza|AQ\.|xoxb-|BEGIN .*PRIVATE KEY"
      ```
      هر خروجی غیرخالی یعنی یک مقدار قدیمی در تاریخچه است — فقط پس از چرخش بی‌خطر
      است (نگاه کنید به بخش ۵).
- [ ] `.gitignore` و `.assetsignore` بررسی شده‌اند: `.env*`، `wrangler.json`،
      `_worker.js`، `app/`، `tools/`، keystoreها و فایل‌های build هرگز نباید به‌عنوان
      دارایی عمومی سایت منتشر شوند (و `_worker.js` در `.assetsignore` هست).
- [ ] سکرت‌های GitHub Actions فقط با `${{ secrets.* }}` ارجاع داده می‌شوند؛ هیچ
      مقدار پسورد/keystore در workflow نیست.
- [ ] بعد از این چهار مورد، مخزن را public کنید.
- [ ] پس از public: هشدارهای Secret Scanning را مانیتور کنید و `tools/scan-secrets.mjs`
      را به CI اضافه کنید (اجرای `node tools/scan-secrets.mjs`).

---

## ۵) بازنویسی تاریخچه (اختیاری)

پس از چرخش کلیدها، مقادیر قدیمی موجود در تاریخچه git ارزش عملی ندارند و
**بازنویسی تاریخچه لازم نیست**. اگر واقعاً می‌خواهید تاریخچه پاک شود:

- از `git filter-repo` (نه `filter-branch`) استفاده کنید و force-push کنید؛
- می‌دانید که hash همه کامیت‌ها عوض می‌شود، برچسب‌ها/فورک‌ها/PRهای قدیمی می‌شکنند
  و همه توسعه‌دهنده‌ها باید دوباره clone کنند؛
- **قبل از** بازنویسی، کلیدها را چرخانده باشید؛ بازنویسی به‌تنهایی هرگز جایگزین
  چرخش نیست (کسی ممکن است کپی گرفته باشد).

---

## ۶) اسکنر و ابزارها

- `tools/scan-secrets.mjs` — اسکنر بدون وابستگی (Node >= 22) روی `git ls-files`
  (با fallback به پیمایش دایرکتوری). محدوده: `src/**`، `js/**`، `index.html`،
  `tools/**`. خروجی: `file:line` با پیش‌نمایش رِد‌اکت‌شده (۴ کاراکتر اول + ۲ کاراکتر
  آخر) و `exit 1` در صورت یافتن؛ `exit 0` وقتی پاک است.
- allowlist اسکنر عمداً کوچک و مستند است (آلفبای کد اتاق و کد نماد اعتماد اینماد —
  هر دو عمومی‌اند). هر ورودی جدید باید دلیل «عمومی‌بودن» داشته باشد.

### نتیجه بازرسی فرانت‌اند (بدون تغییر فایل)

`js/*.js` و `index.html` بازرسی شدند: **هیچ کلید/توکن/Bearer هاردکدشده‌ای وجود ندارد**.
موارد مشاهده‌شده و حکم آن‌ها:

- تنها باقیمانده مربوط به زیرساخت، یک **نام هاست بالادست** به‌صورت رشته در
  `js/app.js` (تابع `getProxiedImageUrl`) و نسخه minified است؛ این رشته اعتبارنامه
  نیست (آدرس تصاویر همین هاست در پاسخ API به مرورگر می‌رسد) و فقط برای تصمیم
  «پروکسی تصویر» استفاده می‌شود — گزارش شد، تغییر داده نشد.
- `sessionToken` در `localStorage` و هدر `Authorization: Bearer …` فقط در زمان اجرا
  ساخته می‌شوند (توکن نشست کاربر)؛ مقدار ثابتی در باندل نیست.
- کد اینماد در `index.html` عمومی است (بج اعتماد) و در allowlist اسکنر ثبت شده است.

### موارد باقی‌مانده (خارج از محدوده این تغییر)

- هاست API بالادست هنوز در فهرست‌های مجاز `src/utils/helpers.js`
  (`allowedMediaDomains` / `allowedImageDomains`، خطوط ۱۵۴ و ۲۰۴) به‌صورت رشته
  وجود دارد؛ این‌ها اعتبارنامه نیستند ولی هاست «دیتابیس» را افشا می‌کنند و بهتر
  است از محیط مشتق شوند. تابع قدیمی و بی‌استفاده `isAuthorizedClientRequest`
  (خط ۸۴ همان فایل) هم باید پیش از عمومی‌شدن حذف/بازنویسی شود (نسخه سخت‌شده در
  `src/utils/security.js` استفاده می‌شود). در `app/docs/REQUESTS.md` ثبت شده است.
- یک نام هاست بالادست (نه اعتبارنامه) در باندل عمومی `js/app.min.js` (و منبع
  `js/app.js`، تابع `getProxiedImageUrl`) وجود دارد؛ فقط گزارش شد و طبق محدوده
  کاری تغییر داده نشد.
- (رفع‌شده در همین تغییر) ثابت‌های هاست/کلید بالادست در `src/proxy/routes.js`،
  fallback هاردکدشده SMS.ir و چاپ OTP در لاگ `src/utils/notifications.js` حذف
  شدند و `node tools/scan-secrets.mjs` پاک است.

