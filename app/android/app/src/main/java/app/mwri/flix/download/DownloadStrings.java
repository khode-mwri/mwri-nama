/*
 * SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 MwriFlix — https://mwri.app
 */

package app.mwri.flix.download;

/**
 * Persian user-facing copy for the download feature.
 *
 * <p>{@code res/values/strings.xml} is owned by the app shell, so every string
 * this feature needs is collected here (single place to move them out later —
 * see {@code app/docs/REQUESTS.md}, section "downloader"). %-placeholders use
 * {@link java.util.Locale#US} positional formatting so they never break on
 * devices whose locale uses Persian digits.</p>
 */
final class DownloadStrings {

    private DownloadStrings() {
    }

    // ----- notification channels -------------------------------------------------

    static final String CHANNEL_PROGRESS_ID = "mwri_downloads_progress";
    static final String CHANNEL_PROGRESS_NAME = "دانلودهای در حال انجام";
    static final String CHANNEL_DONE_ID = "mwri_downloads_done";
    static final String CHANNEL_DONE_NAME = "پایان دانلود";

    // ----- notification copy -----------------------------------------------------

    static final String NOTIF_FALLBACK_TITLE = "MwriFlix";
    /** %1$d = percent, %2$s = downloaded, %3$s = total */
    static final String NOTIF_PROGRESS = "دانلود %1$d٪ — %2$s از %3$s";
    /** %1$s = downloaded so far */
    static final String NOTIF_PROGRESS_UNKNOWN = "دانلود %1$s — حجم نامشخص";
    static final String NOTIF_PREPARING = "در حال آماده‌سازی دانلود…";
    static final String NOTIF_COMPLETE = "دانلود کامل شد";
    static final String NOTIF_FAILED = "دانلود ناموفق بود";
    static final String ACTION_STOP = "توقف";

    // ----- queue / status copy ---------------------------------------------------

    static final String STATUS_WAITING_NETWORK = "در انتظار اتصال به اینترنت";
    static final String STATUS_WAITING_WIFI = "در انتظار اتصال به وای‌فای";
    static final String STATUS_WAITING_SLOT = "در صف دانلود";
    static final String STATUS_INTERRUPTED = "دانلود موقتاً متوقف شد";

    // ----- error copy ------------------------------------------------------------

    static final String ERR_NO_NETWORK = "اتصال به اینترنت برقرار نیست";
    static final String ERR_NETWORK = "خطای شبکه؛ دوباره تلاش می‌شود";
    static final String ERR_STORAGE = "فضای ذخیره‌سازی کافی نیست";
    static final String ERR_FORBIDDEN = "دسترسی به این فایل مجاز نیست (۴۰۳)";
    static final String ERR_GONE = "فایل روی سرور پیدا نشد (۴۰۴)";
    static final String ERR_RANGE = "سرور از ادامهٔ دانلود پشتیبانی نمی‌کند";
    static final String ERR_SIZE = "حجم دریافتی با حجم اعلام‌شدهٔ سرور هم‌خوانی ندارد";
    static final String ERR_EMPTY = "فایل دریافتی خالی بود";
    static final String ERR_MOVE = "خطا در نهایی‌سازی فایل دانلودشده";
    static final String ERR_TOO_MANY_REDIRECTS = "تعداد ریدایرکت‌های سرور بیش از حد مجاز است";
    static final String ERR_UNKNOWN = "خطای نامشخص در دانلود";
    /** %1$d = HTTP status code */
    static final String ERR_HTTP = "خطای سرور (کد %1$d)";

    // ----- plugin rejection messages ---------------------------------------------

    static final String ERR_INVALID_URL = "آدرس دانلود نامعتبر است";
    static final String ERR_UNKNOWN_ITEM = "دانلود مورد نظر پیدا نشد";
    static final String ERR_NOT_READY = "این دانلود هنوز کامل نشده است";
    static final String ERR_MISSING_FILE = "فایل روی دستگاه پیدا نشد";
    static final String ERR_ALREADY_DONE = "این دانلود از قبل کامل شده است";
    static final String ERR_NO_APP = "برنامه‌ای برای باز کردن این فایل نصب نیست";
    static final String ERR_OPEN = "باز کردن فایل ممکن نشد";
    static final String ERR_STORAGE_DIR = "پوشهٔ دانلود در دسترس نیست";
    static final String ERR_INTERNAL = "خطای داخلی در مدیریت دانلود";
}
