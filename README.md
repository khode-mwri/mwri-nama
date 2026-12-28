<h1 align="center">🎬 موری‌فلیکس — پلتفرم استریم فیلم و سریال، وب + اپ اندروید</h1>

<p align="center">
  <img src="logo.jpg" width="96" height="96" alt="لوگوی موری‌فلیکس" />
</p>

<p align="center">
  <img src="og-image.jpg" width="100%" alt="پیش‌نمایش صفحهٔ اصلی سایت با کاور فیلم‌ها و نوار دسترسی رایگان" />
</p>

<p align="center">
  <img src="https://img.shields.io/github/v/release/khode-mwri/mwri-nama?include_prereleases&label=beta&color=e50914" alt="آخرین نسخهٔ بتا" />
  <img src="https://github.com/khode-mwri/mwri-nama/actions/workflows/build-apk.yml/badge.svg" alt="وضعیت بیلد خودکار APK" />
  <img src="https://img.shields.io/badge/platform-Android%207.0%2B%20%7C%20Web-3ddc84" alt="پلتفرم‌های پشتیبانی‌شده" />
  <img src="https://img.shields.io/badge/runtime-Cloudflare%20Workers-f38020" alt="بستر اجرای بک‌اند" />
</p>

## ☁️ این چیست

یک پلتفرم کامل استریم فارسی روی **Cloudflare Workers + D1**، با یک **اپلیکیشن اندروید** که همان سایت را در پوستهٔ Capacitor اجرا می‌کند ولی برای پخش، دانلود و امنیت از قابلیت‌های بومی اندروید استفاده می‌کند.

مهم‌ترین واقعیت معماری این پروژه: **میزبان‌های محتوا فقط به IP ایران پاسخ می‌دهند.** پس Worker (که در فرانکفورت اجرا می‌شود) مستقیم به آن‌ها نمی‌رسد. دو مسیر برای پخش وجود دارد: اپلیکیشن مستقیم از IP کاربر ایرانی وصل می‌شود؛ و سایت، استریم `/api/stream` را از **رلهٔ ایرانی** می‌گذراند (استخر پروکسی‌های HTTP ایرانی که Worker با `cloudflare:sockets` به آن‌ها وصل می‌شود). این رله رایگان و ناپایدار است؛ اگر جواب ندهد، دکمهٔ «تلاش دوباره» و اپ جایگزین‌اند:

| بستر | دسترسی به مبدأ | نتیجه برای کاربر |
|---|---|---|
| مرورگر | ✅ از طریق رلهٔ ایرانی در Worker | پخش آنلاین (اگر رله جواب ندهد: «تلاش دوباره») |
| اپ اندروید | ✅ مستقیم از IP کاربر | پخش کامل با پلیر نیتیو |

## ⭐ قابلیت‌های وب

| بخش | چیست |
|---|---|
| کاتالوگ | فیلم و سریال، آرشیو IMDb Top 250، ژانر، جستجوی آنی، پیشنهاد سردبیر |
| پلیر | کنترل سرعت، زیرنویس (فایل/لینک/ساب‌سورس)، PiP، قفل لمس، ادامهٔ تماشا |
| برچسب کیفیت | `4K` `1080p` `720p` `480p` + نشان **🎥 نسخه پرده‌ای** برای `CAM/HDTS/TS/DVDSCR/SCREENER` |
| حساب | ثبت‌نام و ورود با OTP پیامک/ایمیل، سه لیست شخصی، آمار تماشا |
| اشتراک | VIP با درگاه شاپرک/بیت‌پی، کد تخفیف، تمدید تجمعی |
| مدیریت | کاربران، تراکنش‌ها، کدهای تخفیف، تنظیمات مدیر |
| تلگرام | ربات + اتوپایلوت زمان‌بندی‌شده با کرون `*/10` |
| سئو | JSON-LD، OpenGraph، `sitemap.xml`، متای اختصاصی هر صفحه |

## 📱 قابلیت‌های اپ اندروید

| بخش | چیست |
|---|---|
| پلیر نیتیو | Media3/ExoPlayer + **دیکودر FFmpeg** — کانتینر MKV، صدای AC-3/E-AC-3/DTS/TrueHD، HEVC بدون پشتیبانی سخت‌افزاری، زیرنویس SRT/VTT با تبدیل خودکار، PiP |
| دانلودر | صف، ادامه‌پذیری با HTTP Range، اعلان پیشرفت، پخش آفلاین |
| نشست امن | `EncryptedSharedPreferences` + Keystore، قفل بیومتریک |
| پوستهٔ مقاوم | زنجیرهٔ `mwri.app → www → workers.dev` و صفحهٔ آفلاین فارسی با تلاش دوباره |
| بیلدها | سه APK واقعاً جدا: `v8` (arm64، ~۱۴MB)، `v7` (armeabi-v7a، ~۱۴MB)، `universal` (~۳۲MB) |

## 🏗 معماری

```text
        مرورگر                          اپ اندروید (Capacitor 8)
 index.html + js/*.min.js            WebView → https://mwri.app
                                             + پل نیتیو (document-start)
                                             ├─ MwriPlayer  (Media3)
                                             ├─ MwriDownload (WorkManager)
                                             └─ MwriSecure  (Keystore)
        └───────────────┬────────────────────┘
                        ▼
          Cloudflare Worker «mwri-nama»
          src/ + _worker.js            ← mwri-core (private)
            │                                  │
      ┌─────▼─────┐                    ┌───────▼────────────┐
      │ D1 · ۱۷ جدول│                    │ میزبان محتوا       │
      └───────────┘                    │ فقط IP ایران ✅    │
                                       └────────────────────┘
```

> **این ریپو فقط نیمهٔ عمومی است.** در زمان انتشار، Worker و لایهٔ asset در یک پوشه جمع می‌شوند، اما کد سرور (`src/`، `_worker.js`) **اختصاصی** است و در مخزن خصوصی `khode-mwri/mwri-core` نگه‌داری می‌شود — پایین‌تر: «بک‌اند کجاست؟». `.assetsignore` و `tools/check-assets-scope.mjs` همچنان تضمین می‌کنند از این ریپو چیزی جز فایل‌های سایت منتشر نشود.

## 🧰 پشتهٔ فناوری

| لایه | فناوری |
|---|---|
| میزبانی و داده | Cloudflare Workers · Static Assets · D1 (SQLite) |
| بک‌اند | ES Modules خالص، بدون فریم‌ورک، ۱۵ ماژول |
| فرانت‌اند | HTML/CSS/ES2020، بدون فریم‌ورک، RTL کامل، بیلد با esbuild |
| اپ | Capacitor 8 · Java 17 · Media3 1.5 · WorkManager 2.10 · androidx.biometric |
| تحویل | GitHub Actions → APK امضاشده + GitHub Release |

## 📁 ساختار ریپو

```text
├── index.html            اسکلت صفحه (SEO، RTL، مودال‌ها)
├── style.css             تم دارک، RTL
├── js/                   api · auth · app · player · player-compat · comments · trailer · free-access
├── app/                  پروژهٔ اندروید: native-bridge، scripts، docs، android
├── tools/                بیلد و بررسی‌های خودکار
├── .assetsignore         تعیین می‌کند چه چیزی عمومی می‌شود
└── .github/workflows/    build-apk.yml
```

`_worker.js`، `src/` و `migrations/` عمداً اینجا نیستند — آن‌ها بک‌اند هستند و در مخزن خصوصی نگه‌داری می‌شوند (بخش بعدی).

## 🧩 بک‌اند کجاست؟

کد سرور — ورودی Worker (`_worker.js`)، ماژول‌های `src/` و اسکیمای D1 (`migrations/`) — **اختصاصی (proprietary)** است و در مخزن خصوصی `khode-mwri/mwri-core` نگه‌داری می‌شود. هیچ مجوزی برای استفاده، کپی یا توزیع آن داده نمی‌شود.

| پرسش | پاسخ |
|---|---|
| چرا جدا شد؟ | مجوز GPL فقط برای نیمهٔ منتشرشده (سایت و اپ) لازم است؛ بک‌اند دلیلی برای عمومی‌شدن ندارد |
| سایت چطور منتشر می‌شود؟ | فقط از مخزن خصوصی: `./deploy.sh` سایت را کلون می‌کند، `src/` و `_worker.js` را روی آن می‌گذارد، گارد asset را اجرا می‌کند و `npx wrangler deploy --name mwri-nama` می‌زند |
| آیا `npx wrangler deploy` در همین ریپو کار می‌کند؟ | نه؛ `_worker.js` اینجا نیست. این ریپو سایت را می‌سازد، تست می‌کند و APK می‌گیرد |
| نسخه‌های قبلی چه می‌شوند؟ | `src/`هایی که پیش از این جداسازی در همین ریپو منتشر شده‌اند، تحت همان مجوز زمان انتشار باقی می‌مانند |
| تست‌های بک‌اند؟ | `tools/test-{guard,quality,telegram}.mjs` بدون `src/` به‌جای شکست، SKIP می‌کنند؛ برای اجرای واقعی از یک درخت کامل استفاده کنید (بخش «تست و بررسی») |
| گارد عمومی‌شدن؟ | `.assetsignore` و `tools/check-assets-scope.mjs` دست‌نخورده‌اند و هم در CI و هم در جریان انتشار اجرا می‌شوند |

## 🚀 راه‌اندازی

```bash
npm install                 # ابزارها (esbuild)
npm run build:frontend      # js/*.js  →  js/*.min.js
```

انتشار و هر کار سروری (اسکیمای D1، سکرت‌ها) از مخزن خصوصی `khode-mwri/mwri-core` انجام می‌شود:

```bash
./deploy.sh                 # کلون سایت + overlay src/ و _worker.js + گارد asset + wrangler deploy
./deploy.sh --dry-run       # فقط ساخت درخت انتشار در ./site/، بدون deploy
```

اسکیمای دیتابیس (از ریشهٔ همان مخزن خصوصی):

```bash
npx wrangler d1 execute mwri-db --remote --file=migrations/0001_initial_schema.sql
npx wrangler d1 execute mwri-db --remote --file=migrations/0002_security_updates.sql
```

> `npx wrangler deploy` داخل همین ریپو اجرا نمی‌شود: `_worker.js` اینجا نیست و `wrangler.json` (`main`) به آن اشاره می‌کند. این ریپو فقط سایت را می‌سازد، تست می‌کند و APK می‌گیرد.
> هرگز `js/*.min.js` را دستی ویرایش نکنید؛ از `js/*.js` ساخته می‌شود.

## 🔑 رازها

هیچ کلیدی در کد نیست؛ همه از `env.*` خوانده می‌شوند و در صورت نبود، سرویس مربوطه **fail-closed** می‌شود.

```bash
npx wrangler secret put BITPAY_API_KEY      # درگاه پرداخت
npx wrangler secret put TELEGRAM_BOT_TOKEN  # ربات تلگرام
npx wrangler secret put GEMINI_API_KEY      # تولید متن اخبار
npx wrangler secret put UPSTREAM_API_KEY    # کلید ارائه‌دهندهٔ محتوا
npx wrangler secret put UPSTREAM_API_BASE   # آدرس API بالادست (با /api/)
npx wrangler secret put TMDB_API_KEY        # پوستر و بک‌دراپ
npx wrangler secret put RESEND_API_KEY      # ایمیل OTP
npx wrangler secret put SMSIR_API_KEY       # پیامک OTP
```

| کلید غایب | اثر |
|---|---|
| `UPSTREAM_*` | کاتالوگ با ۵۰۳ فارسی متوقف می‌شود (بقیهٔ سایت سالم) |
| `BITPAY_API_KEY` | خرید اشتراک غیرفعال |
| `RESEND` / `SMSIR` | OTP ایمیل یا پیامک کار نمی‌کند |
| `TMDB_API_KEY` | پوستر جایگزین؛ کاتالوگ سالم |

## 🛡 مدل امنیتی

| لایه | سازوکار |
|---|---|
| انتشار فایل | `.assetsignore` استثنا می‌کند؛ `tools/check-assets-scope.mjs` در CI فایل‌به‌فایل ثابت می‌کند فقط فایل‌های همین سایت (فهرست سفید) عمومی می‌شوند — کد سرور، `wrangler.json` و `package.json` هم در فهرست ممنوعه‌اند |
| اسرار | هیچ کلیدی در کد نیست؛ `tools/scan-secrets.mjs` در CI اجرا می‌شود |
| گارد کلاینت | `/api/*` فقط با `Origin`/`Referer` مجاز یا `Sec-Fetch-Site` معتبر؛ curl خالی ۴۰۳ |
| مسیر بالادست | `/api/proxy` فقط الگوهای کاتالوگ؛ بدون مسیر دلخواه، بدون `..` |
| گیت نشست | `/api/stream` و `/api/extra-sources` فقط کاربر واردشده؛ `/api/probe` فقط ادمین |
| ضد SSRF | `/api/sub-proxy`: loopback، RFC1918، CGNAT، link-local، متادیتای ابری و ریدایرکت‌ها مسدود؛ سقف ۲MB |
| نرخ | proxy ۱۲۰، stream ۳۰، extra-sources ۱۰، sub-proxy ۲۰، tmdb ۳۰ در دقیقه؛ ورود ۵ تلاش در ۱۵ دقیقه |
| ضد شمارش | کاربر ناموجود و رمز اشتباه پیام یکسان؛ بازیابی رمز همیشه ۲۰۰ |
| ورودی | همهٔ JSONها از `readJsonBody()`؛ بدنهٔ خراب → ۴۰۰ فارسی |
| امضای APK | کلید در Secrets (base64)، در پایان job پاک می‌شود |

جزئیات بیشتر در [SECURITY.md](SECURITY.md).

> **هدرهای لایهٔ استاتیک (کش + امنیت).** `wrangler.json` فقط `/`، `/index.html` و `/terms` را با `run_worker_first` به Worker می‌فرستد؛ بقیهٔ مسیرها را لایهٔ asset کلادفلر پاسخ می‌دهد، پس هدرهایی که Worker می‌نویسد هرگز به JS/CSS/فونت/تصویر نمی‌رسیدند و همه با `cache-control: public, max-age=0, must-revalidate` و بدون `X-Content-Type-Options`/HSTS سرو می‌شدند. فایل [`_headers`](_headers) در ریشهٔ همین ریپو دقیقاً همین شکاف را در همان لایه (بدون اجرای Worker) پر می‌کند: هدرهای امنیتی روی `/*`، و `Cache-Control` یک‌سالهٔ `immutable` برای `/js/*` و `*.css` (که `index.html` همه را با `?v=` لینک می‌دهد) و ۳۰ روز + `stale-while-revalidate` برای فونت و تصویر. گزینهٔ `run_worker_first: true` عمداً رد شد: هر بازدید صفحه ۱۵ asset دارد (۱ CSS + ۹ JS + ۲ فونت + ۲ تصویر) و با سقف ۱۰۰٬۰۰۰ درخواست روزانهٔ پلن رایگان، سایت در حدود **۶٬۲ هزار بازدید در روز** از کار می‌افتاد (و بعد از سقف، هر مسیر `run_worker_first` — حتی `/` — پاسخ ۴۲۹ می‌گیرد، نه سقوط به لایهٔ استاتیک)؛ درخواست asset در لایهٔ استاتیک رایگان و نامحدود است، اجرای Worker نیست. محدودیت صادقانه: `_headers` فقط مسیر را تطبیق می‌دهد و query را نمی‌بیند، پس نمی‌تواند `?v=` را از نبودش تشخیص دهد؛ چون `index.html` هر باندل را همیشه با `?v=` لینک می‌دهد این کار بی‌خطر است. بررسی پس از انتشار: `curl -sI 'https://mwri.app/js/app.min.js?v=8.3' | grep -iE 'cache-control|x-content-type-options'` باید `max-age=31536000, immutable` و `nosniff` بدهد.

## 🧪 تست و بررسی

```bash
node tools/check-sources.mjs       # BOM · CRLF · JSON · mojibake · جاوا ناقص
node tools/check-assets-scope.mjs  # چه چیزی عمومی می‌شود؟
node tools/scan-secrets.mjs        # جست‌وجوی کلید در فایل‌های ردیابی‌شده
node tools/test-guard.mjs          # ۳۳ تست گارد، وایت‌لیست، نرخ، SSRF
node tools/test-quality.mjs        # ۴۱ تست کیفیت و نسخهٔ پرده‌ای
node tools/test-telegram.mjs       # ۱۲ تست خط لولهٔ تلگرام
node tools/report-media-hosts.mjs  # پوشش وایت‌لیست میزبان‌های کاتالوگ
```

بررسی‌های source و asset در CI هم اجرا می‌شوند و شکست هر کدام بیلد APK را متوقف می‌کند؛ `npm run check` همهٔ موارد بالا را پشت سر هم اجرا می‌کند.

> سه تست `test-{guard,quality,telegram}` و گزارش `report-media-hosts` به کد سرور (`src/`) نیاز دارند. چون `src/` در این ریپو نیست، تست‌ها **SKIP** می‌کنند (کد خروج ۰) و گزارشگر با پیام روشن خارج می‌شود. برای اجرای واقعی، از درختی استفاده کنید که هر دو نیمه را دارد:

```bash
# در چک‌اوت خصوصی mwri-core:
./deploy.sh --dry-run
cd site && node tools/test-guard.mjs && node tools/test-quality.mjs && node tools/test-telegram.mjs
```

## 🆕 تازه‌ها در ۱.۴.۰ (آپدیت موبایل)

- **رابط موبایل بازطراحی شد**: دکمه‌های هدر ۴۴px (ورود به‌شکل قرص «ورود»)، نوار پایین با آیکون برای همهٔ پنج تب و نشانگر فعال، نوار رایگان جمع‌وجور و یک‌خطی، عنوان ردیف‌ها تک‌خطی، کارت‌های ظریف‌تر با فیدبک لمس، مودال‌ها به‌شکل شیت پایینی، انیمیشن‌های ورود/لمس.
- **روان‌تر و سریع‌تر**: حذف `backdrop-filter` از ۱۶۰ نشان امتیاز کارت‌ها، `content-visibility` برای ردیف‌های خارج از دید، یکی‌شدن درخواست‌های تکراری `/api/proxy` (حداکثر ۶ هم‌زمان)، بارگذاری تنبل ردیف‌ها هنگام اسکرول، اسکلتون‌های هم‌اندازهٔ کارت واقعی (CLS کمتر)، تصویر هیرو سبک‌تر (w780 روی موبایل) با پوستر به‌عنوان جایگزین فوری، توقف تایمر هیرو وقتی تب/هیرو در دید نیست، و کنار رفتن سریع‌تر اسپلش.
- **سایت (v9.5)**: همین تغییرات روی وب هم فعال است و APK جدید همان رابط را باندل می‌کند.

## 📦 ساخت و انتشار اپ

```bash
cd app && npm install
npm run sync:web        # کپی سایت + ساخت native-bridge.js + تزریق تگ
npx cap sync android
cd android && ./gradlew assembleDebug
```

| رخداد | نتیجه |
|---|---|
| push به `main` | APK دیباگ بدون امضا (بررسی کامپایل) |
| push تگ `v*` | APK امضاشده ×۳ به‌صورت **artifact**، بدون انتشار خودکار |
| اجرای دستی با `publish=true` | انتشار **پیش‌انتشار** با برچسب نسخهٔ ورودی |
| تگ حاوی `-stable` | انتشار پایدار (`latest`) |

انتشار **دسته‌ای** است: تغییرات جمع می‌شوند و یک بتا به‌صورت عامدانه منتشر می‌شود، نه برای هر commit کوچک. چهار راز لازم برای امضا و راهنمای کامل: [app/docs/RELEASE.md](app/docs/RELEASE.md).

> ⚠️ کلید امضا را جا‌به‌جا نکنید؛ گم‌شدنش یعنی امکان آپدیت کاربران فعلی از بین می‌رود.

## 🧭 قرارداد وب ↔ نیتیو

پل اندروید روی سه قلاب کار می‌کند: پلیر، دانلود، ذخیرهٔ امن. رویدادها، متدها و مالکیت فایل‌ها در [app/docs/NATIVE-CONTRACT.md](app/docs/NATIVE-CONTRACT.md) تعریف شده‌اند.

## ⚠️ محدودیت‌های شناخته‌شده

| # | محدودیت | دلیل |
|---|---|---|
| ۱ | پخش در وب به رلهٔ ایرانی وابسته است | Worker خارج ایران است؛ استریم از استخر پروکسی‌های HTTP ایرانی (رایگان و ناپایدار) رد می‌شود. کرون هر ۱۰ دقیقه استخر را تازه می‌کند؛ در صورت شکست، «تلاش دوباره» یا اپ |
| ۲ | «دانلودهای من» تب مجزا در ناوبری ندارد | دانلودر و صفحهٔ نیتیو آماده‌اند و از بنر پلیر/پل نیتیو (`openManager`) باز می‌شوند |
| ۳ | پرداخت در اپ به مرورگر می‌رود | برگشت خودکار با Deep Link وصل نشده |
| ۴ | اپ سایت را از دامنه لود می‌کند | باندل محلی باعث می‌شد `/api/*` با `index.html` جواب داده شود |

## 🤝 مشارکت

تغییر در فرانت فقط در `js/*.js` و سپس `npm run build:frontend`. قبل از هر commit: `npm run check`. فایل متنی را فقط با ابزار UTF-8 بنویسید. هر فایل جدید در ریشهٔ ریپو **عمومی می‌شود** مگر در `.assetsignore` مسدود شود.

## 📄 مجوز

این پروژه تحت **GNU General Public License v3.0** منتشر می‌شود — متن کامل در [LICENSE](LICENSE).

**کد سرور زیر این مجوز نیست.** `src/`، `_worker.js` و `migrations/` اختصاصی (proprietary) هستند و در مخزن خصوصی `khode-mwri/mwri-core` نگه‌داری می‌شوند؛ هیچ مجوزی برای آن‌ها داده نمی‌شود. GPL فقط شامل چیزی است که در همین ریپو عمومی منتشر می‌شود: سایت و اپ اندروید. نسخه‌های `src/` که پیش از جداسازی در همین ریپو منتشر شده‌اند، تحت همان مجوز زمان انتشار باقی می‌مانند.

دلیلش ساده است: پلیر اندروید دیکودر **FFmpeg** را از طریق NextLib همراه دارد و آن کتابخانه GPL-3.0 است. GPL می‌گوید هر کس فایل بیلدشده را دریافت می‌کند باید به سورس کامل دسترسی داشته باشد؛ سورس کاملِ اپ و سایت همین ریپو است و تگ هر نسخه دقیقاً به همان کامیتی اشاره می‌کند که APK از آن ساخته شده.

اجزای ثالث، مجوز هرکدام و مسیر جایگزین برداشتن بخش GPL در [NOTICE.md](NOTICE.md) آمده است.

پلتفرم هیچ فایل ویدئویی میزبانی نمی‌کند و فقط به منابع خارجی لینک می‌دهد.

<p align="center">
  ساخته‌شده برای کاربران فارسی‌زبان · <a href="https://t.me/Mwriflix">کانال تلگرام</a> · <a href="https://github.com/khode-mwri/mwri-nama/releases">انتشارها</a>
</p>
