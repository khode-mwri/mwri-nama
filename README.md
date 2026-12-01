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

مهم‌ترین واقعیت معماری این پروژه: **میزبان‌های محتوا فقط به IP ایران پاسخ می‌دهند.** پس Worker (که در فرانکفورت اجرا می‌شود) به آن‌ها نمی‌رسد، ولی اپلیکیشن مستقیم از IP کاربر ایرانی وصل می‌شود. تمام طراحی حول همین محدودیت شکل گرفته است:

| بستر | دسترسی به مبدأ | نتیجه برای کاربر |
|---|---|---|
| مرورگر | ❌ از طریق Cloudflare | پیام صادقانه + دانلود / نصب اپ |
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
          src/{auth,admin,payments,comments,proxy,telegram,db,utils}
            │                                  │
      ┌─────▼─────┐                    ┌───────▼────────────┐
      │ D1 · ۱۷ جدول│                    │ میزبان محتوا       │
      └───────────┘                    │ فقط IP ایران ✅    │
                                       └────────────────────┘
```

Worker و لایهٔ asset از **همین یک ریپو** منتشر می‌شوند؛ فایل‌های سرور با `.assetsignore` از انتشار عمومی حذف می‌شوند.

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
├── _worker.js            ورودی Worker (نقشهٔ مسیرها)
├── src/                  auth · admin · payments · comments · proxy · telegram · db · utils
├── migrations/           اسکیمای D1 (0001، 0002)
├── app/                  پروژهٔ اندروید: native-bridge، scripts، docs، android
├── tools/                بیلد و بررسی‌های خودکار
├── .assetsignore         تعیین می‌کند چه چیزی عمومی می‌شود
└── .github/workflows/    build-apk.yml
```

## 🚀 راه‌اندازی

```bash
npm install                 # ابزارها (esbuild)
npm run build:frontend      # js/*.js  →  js/*.min.js
npx wrangler deploy         # انتشار روی Cloudflare
```

اسکیمای دیتابیس:

```bash
npx wrangler d1 execute mwri-db --file=migrations/0001_initial_schema.sql
npx wrangler d1 execute mwri-db --file=migrations/0002_security_updates.sql
```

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
| انتشار فایل | `.assetsignore` استثنا می‌کند؛ `tools/check-assets-scope.mjs` در CI فایل‌به‌فایل ثابت می‌کند فقط ۲۵ فایل عمومی می‌شوند |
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

## 🧪 تست و بررسی

```bash
node tools/check-sources.mjs       # BOM · CRLF · JSON · mojibake · جاوا ناقص
node tools/check-assets-scope.mjs  # چه چیزی عمومی می‌شود؟
node tools/scan-secrets.mjs        # جست‌وجوی کلید در فایل‌های ردیابی‌شده
node tools/test-guard.mjs          # ۳۳ تست گارد، وایت‌لیست، نرخ، SSRF
node tools/test-quality.mjs        # ۴۱ تست کیفیت و نسخهٔ پرده‌ای
node tools/report-media-hosts.mjs  # پوشش وایت‌لیست میزبان‌های کاتالوگ
```

همهٔ این‌ها در CI اجرا می‌شوند و شکست هر کدام بیلد را متوقف می‌کند.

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
| ۱ | پخش در وب محدود به زیرساخت است | Worker خارج ایران اجرا می‌شود؛ راه‌حل بلندمدت رلهٔ ایرانی یا CDN داخلی |
| ۲ | صفحهٔ «دانلودهای من» ساخته نشده | دانلودر نیتیو آماده است ولی UI نیتیو ندارد |
| ۳ | پرداخت در اپ به مرورگر می‌رود | برگشت خودکار با Deep Link وصل نشده |
| ۴ | اپ سایت را از دامنه لود می‌کند | باندل محلی باعث می‌شد `/api/*` با `index.html` جواب داده شود |

## 🤝 مشارکت

تغییر در فرانت فقط در `js/*.js` و سپس `npm run build:frontend`. قبل از هر commit: `npm run check`. فایل متنی را فقط با ابزار UTF-8 بنویسید. هر فایل جدید در ریشهٔ ریپو **عمومی می‌شود** مگر در `.assetsignore` مسدود شود.

## 📄 مجوز

این پروژه تحت **GNU General Public License v3.0** منتشر می‌شود — متن کامل در [LICENSE](LICENSE).

دلیلش ساده است: پلیر اندروید دیکودر **FFmpeg** را از طریق NextLib همراه دارد و آن کتابخانه GPL-3.0 است. GPL می‌گوید هر کس فایل بیلدشده را دریافت می‌کند باید به سورس کامل دسترسی داشته باشد؛ سورس کامل همین ریپو است و تگ هر نسخه دقیقاً به همان کامیتی اشاره می‌کند که APK از آن ساخته شده.

اجزای ثالث، مجوز هرکدام و مسیر جایگزین برداشتن بخش GPL در [NOTICE.md](NOTICE.md) آمده است.

پلتفرم هیچ فایل ویدئویی میزبانی نمی‌کند و فقط به منابع خارجی لینک می‌دهد.

<p align="center">
  ساخته‌شده برای کاربران فارسی‌زبان · <a href="https://t.me/Mwriflix">کانال تلگرام</a> · <a href="https://github.com/khode-mwri/mwri-nama/releases">انتشارها</a>
</p>
