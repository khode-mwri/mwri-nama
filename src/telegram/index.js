/**
 * Telegram Channel Automation & Gemini AI Autopilot
 * - AI Cinema Journalism (Hollywood Breaking News Scraper & Summarizer)
 * - Daily Curated Movies & Series Recommendation
 * - 4 Automated Daily Slots (12:00, 16:00, 20:00, 22:00 Tehran Time)
 * - Automated Maintenance (Purge expired sessions & stale rate limits)
 */

import { ensureD1, acquireLock, releaseLock } from '../db/index.js';
import { purgeExpiredSessions } from '../auth/session.js';
import { purgeStaleRateLimits } from '../auth/rateLimiter.js';

// Public channel handle (not a secret).
export const TELEGRAM_CHAT_ID = '@Mwriflix';
export const GEMINI_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];

// All credentials and the upstream content host are Worker secrets read from `env` only
// (`wrangler secret put NAME`): TELEGRAM_BOT_TOKEN, GEMINI_API_KEY, UPSTREAM_API_KEY,
// UPSTREAM_API_BASE. This repository is public: never hardcode them again.
const missingConfigLogged = new Set();

function logMissingConfig(name) {
    if (missingConfigLogged.has(name)) return;
    missingConfigLogged.add(name);
    console.error(`[telegram] ${name} is not configured; the related automation is disabled.`);
}

const BOLLYWOOD_REGEX = /\b(bollywood|hindi|tollywood|kollywood|mollywood|sandalwood|mumbai|shah rukh khan|salman khan|aamir khan|deepika padukone|ranveer singh|ranbir kapoor|alia bhatt|akshay kumar|hrithik roshan|priyanka chopra|karan johar|pan-india)\b/i;

export async function callGemini(prompt, env = {}, maxTokens = 1000) {
    const key = env && env.GEMINI_API_KEY;
    if (!key) {
        logMissingConfig('GEMINI_API_KEY');
        throw new Error('سرویس هوش مصنوعی پیکربندی نشده است.');
    }
    for (const model of GEMINI_MODELS) {
        try {
            const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
            const res = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    contents: [{ parts: [{ text: prompt }] }],
                    generationConfig: {
                        temperature: 0.7,
                        maxOutputTokens: maxTokens
                    }
                })
            });
            if (res.ok) {
                const data = await res.json();
                const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
                if (text && text.trim()) return text.trim();
            }
        } catch (e) {
            console.warn(`[Gemini] model ${model} error:`, e.message);
        }
    }
    throw new Error('All Gemini models failed to generate content');
}

async function extractOgImage(url) {
    try {
        const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' } });
        const html = await res.text();
        const match = html.match(/<meta\s+property=["']og:image["']\s+content=["'](.*?)["']/i) ||
                      html.match(/<meta\s+content=["'](.*?)["']\s+property=["']og:image["']/i);
        return match ? match[1] : null;
    } catch(e) {
        return null;
    }
}

async function fetchHollywoodNewsFeeds() {
    const feeds = [
        { name: 'Deadline', url: 'https://deadline.com/feed/' },
        { name: 'Variety', url: 'https://variety.com/feed/' },
        { name: 'The Hollywood Reporter', url: 'https://www.hollywoodreporter.com/feed/' },
        { name: 'IndieWire', url: 'https://www.indiewire.com/feed/' }
    ];

    const results = await Promise.allSettled(feeds.map(async f => {
        const res = await fetch(f.url, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36' },
            signal: AbortSignal.timeout(6000)
        });
        if (!res.ok) return [];
        const xml = await res.text();
        const rawItems = xml.split('<item>').slice(1, 25);
        const feedItems = [];

        for (const raw of rawItems) {
            const titleMatch = raw.match(/<title><!\[CDATA\[(.*?)\]\]><\/title>/s) || raw.match(/<title>(.*?)<\/title>/s);
            const linkMatch = raw.match(/<link>(.*?)<\/link>/s);
            const pubMatch = raw.match(/<pubDate>(.*?)<\/pubDate>/s) || raw.match(/<dc:date>(.*?)<\/dc:date>/s);
            const descMatch = raw.match(/<description><!\[CDATA\[(.*?)\]\]><\/description>/s) || raw.match(/<description>(.*?)<\/description>/s);
            const mediaMatch = raw.match(/<media:content[^>]+url=["'](.*?)["']/i) || raw.match(/<enclosure[^>]+url=["'](.*?)["']/i);

            const title = titleMatch ? titleMatch[1]
                .replace(/&#8216;|&#8217;/g, "'")
                .replace(/&#8220;|&#8221;/g, '"')
                .replace(/&amp;|&#038;/g, '&')
                .trim() : '';

            const link = linkMatch ? linkMatch[1].trim() : '';
            const desc = descMatch ? descMatch[1]
                .replace(/<[^>]+>/g, '')
                .replace(/&#8216;|&#8217;/g, "'")
                .replace(/&#8220;|&#8221;/g, '"')
                .replace(/&amp;|&#038;/g, '&')
                .trim() : '';

            let pubDate = null;
            if (pubMatch && pubMatch[1]) {
                const parsed = new Date(pubMatch[1].trim());
                if (!isNaN(parsed.getTime())) pubDate = parsed;
            }

            // CRITICAL: Freshness Filtering - Strictly within the last 20 hours (Today's current news cycle)
            if (!pubDate) continue;
            const nowMs = Date.now();
            const ageMs = nowMs - pubDate.getTime();
            const MAX_AGE_MS = 20 * 60 * 60 * 1000;
            if (ageMs > MAX_AGE_MS || ageMs < -3600000) {
                // Ignore older news (from yesterday or previous days) or invalid future dates
                continue;
            }

            // Strict filter: Exclude Bollywood / Hindi cinema
            if (BOLLYWOOD_REGEX.test(title) || BOLLYWOOD_REGEX.test(desc)) continue;

            // Exclude reviews, previews, box office tables, obituaries, recaps
            if (/\b(review|reviews|preview|previews|box office|weekend box office|obituary|dies at|recap|recaps)\b/i.test(title)) continue;

            // Exclude dry B2B conference / summit speaker rosters
            if (/\b(summit|conference)\b/i.test(title) && /\b(speakers|lineup|joins|unveils|roster)\b/i.test(title)) continue;

            const imageUrl = mediaMatch ? mediaMatch[1].trim() : null;

            if (title && link) {
                feedItems.push({
                    source: f.name,
                    title,
                    link,
                    desc,
                    pubDate,
                    pubTime: pubDate.getTime(),
                    imageUrl
                });
            }
        }
        return feedItems;
    }));

    let allItems = [];
    results.forEach(r => {
        if (r.status === 'fulfilled' && Array.isArray(r.value)) {
            allItems = allItems.concat(r.value);
        }
    });

    // Sort strictly descending by publication time: Newest breaking news first!
    allItems.sort((a, b) => b.pubTime - a.pubTime);

    // Cross-feed deduplication: if multiple feeds covered the same story, keep the freshest
    const deduplicated = [];
    for (const item of allItems) {
        const isDup = deduplicated.some(d => isSimilarStory(item.title, d.title));
        if (!isDup) {
            deduplicated.push(item);
        }
    }

    return deduplicated;
}

const NEWS_STOPWORDS = new Set([
    'this', 'that', 'with', 'from', 'have', 'more', 'says', 'after', 'will', 'about',
    'star', 'stars', 'movie', 'film', 'series', 'season', 'first', 'look', 'new', 'over',
    'into', 'exclusive', 'report', 'confirmed', 'official', 'talks', 'joins', 'cast', 'leads',
    'join', 'joined', 'sets', 'lands', 'eyes', 'adds', 'trailer', 'teaser', 'release', 'date',
    'interview', 'interviews', 'reveals', 'explains', 'details', 'video', 'photos', 'watch',
    'gets', 'given', 'deal', 'deals', 'spotted', 'seen', 'recap', 'review', 'preview'
]);

function stemWord(w) {
    if (!w) return '';
    return w.replace(/(?:ing|ed|es|s|ly|tion|ment)$/, '');
}

function extractNewsKeywords(title) {
    if (!title) return new Set();
    const words = title.toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .map(w => w.trim())
        .filter(w => w.length >= 3 && !NEWS_STOPWORDS.has(w));

    const stemmed = new Set();
    for (const w of words) {
        stemmed.add(w);
        const st = stemWord(w);
        if (st.length >= 3 && !NEWS_STOPWORDS.has(st)) stemmed.add(st);
    }
    return stemmed;
}

function isSimilarStory(titleA, titleB) {
    if (!titleA || !titleB) return false;
    const wordsA = extractNewsKeywords(titleA);
    const wordsB = extractNewsKeywords(titleB);
    if (wordsA.size === 0 || wordsB.size === 0) return false;

    let common = 0;
    for (const w of wordsA) {
        if (wordsB.has(w)) common++;
    }

    const minSize = Math.min(wordsA.size, wordsB.size);
    const overlap = common / minSize;

    // Distinctive single-word entities that define a unique story
    const highEntropyKeywords = [
        'weinstein', 'coachella', 'kardashian', 'deborah', 'kirby', 'cineplex',
        'filder', 'holmes', 'swift', 'travis', 'tarantino', 'nolan', 'spielberg',
        'coppola', 'scorsese', 'zendaya', 'chalamet', 'holland', 'pattinson'
    ];
    const hasSharedEntity = highEntropyKeywords.some(kw => wordsA.has(kw) && wordsB.has(kw));

    return hasSharedEntity || common >= 2 || overlap >= 0.35;
}

export async function processHollywoodNews(env, force = false) {
    const botToken = env && env.TELEGRAM_BOT_TOKEN;
    if (!botToken) {
        logMissingConfig('TELEGRAM_BOT_TOKEN');
        return { skipped: true, reason: 'سرویس تلگرام پیکربندی نشده است.' };
    }
    if (!env || !env.GEMINI_API_KEY) {
        logMissingConfig('GEMINI_API_KEY');
        return { skipped: true, reason: 'سرویس هوش مصنوعی پیکربندی نشده است.' };
    }

    if (env.DB) await ensureD1(env.DB);

    // 0. Distributed Atomic Lock: Ensure only ONE worker executes news dispatch at any instant
    const hasLock = await acquireLock(env.DB, 'tg_news_dispatch', 90);
    if (!hasLock) {
        return { skipped: true, reason: 'پردازش خبر دیگری هم‌اکنون توسط نمونه موازی در حال اجراست.' };
    }

    try {
        // 1. Pacing Control: News must not be posted more frequently than every 20-30 minutes (unless force=true)
        if (env.DB && !force) {
            try {
                const recent = await env.DB.prepare(
                    "SELECT created_at FROM telegram_news WHERE datetime(created_at, '+20 minutes') > CURRENT_TIMESTAMP ORDER BY created_at DESC LIMIT 1"
                ).first();
                if (recent) {
                    return { skipped: true, reason: 'Pacing: کمتر از ۲۰ دقیقه از انتشار آخرین خبر گذشته است. چرخه بعدی بررسی خواهد شد.' };
                }
            } catch (e) {}
        }

        const items = await fetchHollywoodNewsFeeds();
        if (items.length === 0) {
            return {
                skipped: true,
                reason: 'هیچ خبر تازه‌ای در رسانه‌های هالیوود در ساعات اخیر منتشر نشده است یا تمام اخبار بیش از ۲۰ ساعت قدمت دارند.'
            };
        }

        let alreadyPostedLinks = new Set();
        let alreadyPostedTitles = [];
        if (env.DB) {
            try {
                const rows = await env.DB.prepare('SELECT url, title FROM telegram_news ORDER BY created_at DESC LIMIT 300').all();
                (rows.results || []).forEach(r => {
                    if (r.url) alreadyPostedLinks.add(r.url);
                    if (r.title) alreadyPostedTitles.push(r.title);
                });
            } catch (e) {}
        }

        // Since items are sorted descending by pubTime, targetItem will be the absolute newest unposted news
        let targetItem = null;
        for (const item of items) {
            // Direct link check
            if (alreadyPostedLinks.has(item.link)) continue;

            // Cross-source semantic deduplication check
            const isDuplicate = alreadyPostedTitles.some(prevTitle => isSimilarStory(item.title, prevTitle));
            if (isDuplicate) {
                continue;
            }

            targetItem = item;
            break;
        }

        if (!targetItem) {
            return {
                skipped: true,
                reason: 'تمام اخبار داغ و تازه امروز (۲۰ ساعت گذشته) قبلاً در کانال پوشش داده شده‌اند. جهت حفظ به‌روز بودن کانال، خبر قدیمی ارسال نشد.'
            };
        }

        // 2. Atomic Pre-Reservation in D1: Reserve news URL BEFORE calling Gemini and Telegram!
        let preReserved = false;
        if (env.DB) {
            try {
                const ins = await env.DB.prepare(
                    'INSERT INTO telegram_news (id, url, title, source, published_at) VALUES (?, ?, ?, ?, ?)'
                ).bind(targetItem.link, targetItem.link, targetItem.title, targetItem.source, targetItem.pubDate ? targetItem.pubDate.toISOString() : null).run();
                preReserved = (ins.meta?.changes > 0 || ins.success);
            } catch (e) {
                return { skipped: true, reason: 'این خبر هم‌اکنون یا قبلاً توسط نمونه دیگری در حال ارسال بوده است.' };
            }
        }

        if (!targetItem.imageUrl) {
            targetItem.imageUrl = await extractOgImage(targetItem.link);
        }

        const timeAgoMin = Math.max(1, Math.round((Date.now() - targetItem.pubTime) / 60000));
        const timeAgoStr = timeAgoMin < 60 ? `${timeAgoMin} دقیقه پیش` : `${(timeAgoMin / 60).toFixed(1)} ساعت پیش`;

        const nowTehran = new Date(Date.now() + 3.5 * 3600 * 1000);
        const tehranHour = nowTehran.getUTCHours();
        const currentYear = nowTehran.getUTCFullYear();
        const isQuietHours = tehranHour >= 1 && tehranHour < 8;

        // Rewrite using Gemini (fresh, captivating cinema journalism for today's breaking news)
        const prompt = `شما یک روزنامه‌نگار و سردبیر ارشد سینمایی برای کانال تلگرام سینمایی @Mwriflix هستید.
وظیفه شما تبدیل این خبر انگلیسی سینمای جهان/هالیوود به یک پست خبری تلگرامی فوق‌العاده جذاب، ژورنالی، روان، پرکشش و کاملاً به‌روز به زبان فارسی است.

عنوان و متن خبر:
Title: ${targetItem.title}
Content: ${targetItem.desc}
زمان انتشار خبر اصلی: مربوط به ساعات اخیر امروز (${timeAgoStr}) در سال جاری (${currentYear})

قوانین و فرمت‌بندی پست (دقیقاً با تگ‌های HTML تلگرام):
۱. تیتر اول: با ایموجی مرتبط و فونت <b>Bold</b> شروع شود.
۲. بدنه خبر: متنی گیرا، حرفه‌ای و هیجان‌انگیز به زبان فارسی در ۲ یا ۳ پاراگراف کوتاه و تمیز که تمام ابعاد و جزئیات خبر، حواشی، اظهارات چهره‌ها و آینده پروژه را با نگارشی روان شرح دهد. لحن متن باید کاملاً زنده، دست‌اول و به عنوان خبر داغ و تازه امروز روایت شود.
۳. هشتگ‌ها:
▫️ #نام_سلبریتی_فارسی #CelebrityEnglishName #نام_فیلم #اخبار_سینما #هالیوود #Mwriflix
🆔 @Mwriflix • مرجع فیلم و سریال بدون سانسور

ممنوعیت‌های اکید:
❌ به هیچ عنوان سال‌های گذشته (مانند ۲۰۲۴، ۲۰۲۳، ۲۰۲۲ یا قبل‌تر) را به عنوان سال برگزاری یا تاریخ این رویداد در متن یا تیتر قرار ندهید! این رویداد/خبر کاملاً جدید و مربوط به سال جاری (${currentYear}) است.
❌ به هیچ عنوان نام یا لینک منبع خارجی (مانند Variety، Deadline، هالیوود ریپورتر و...) در متن پست ذکر نشود.
❌ به هیچ عنوان کادرهای قالبی و کلیشه‌ای مانند «• موضوع:»، «• چهره خبر:»، «• نکته محوری:» قرار ندهید. خبر باید مثل یک گزارش جذاب و پیوسته روایت شود.
❌ طول کل متن حتماً زیر ۹۰۰ کاراکتر باشد تا همراه با عکس در کپشن تلگرام جا شود.
❌ فقط و فقط کد نهایی HTML پست را بدون هیچ توضیح اضافی تولید کن.`;

        // The story is already pre-reserved in `telegram_news`. If the AI rewrite
        // fails (missing/invalid GEMINI_API_KEY, every model failing) the reservation
        // must be released, otherwise the story is recorded as «already posted»
        // forever, and the 20-minute pacing check then keeps the channel silent.
        // After the Telegram request has been dispatched the reservation is kept on
        // purpose: a lost response must never turn into a double post.
        let caption;
        try {
            caption = await callGemini(prompt, env, 1000);
        } catch (e) {
            if (env.DB && preReserved) {
                try { await env.DB.prepare('DELETE FROM telegram_news WHERE id = ?').bind(targetItem.link).run(); } catch (e2) {}
            }
            throw e;
        }

        // Anti-hallucination sanitization: if the source didn't explicitly mention 2024 or 2023, clean up hallucinated past years
        const rawSource = `${targetItem.title} ${targetItem.desc}`;
        if (!rawSource.includes('2024')) {
            caption = caption.replace(/\b2024\b|۲۰۲۴/g, String(currentYear));
        }
        if (!rawSource.includes('2023')) {
            caption = caption.replace(/\b2023\b|۲۰۲۳/g, String(currentYear));
        }

        // The button row for news posts. This used to be a local `const` in this
        // function; the credentials-hardening commit (6b76da5) removed it while
        // leaving both `reply_markup: replyMarkup` references in place, so every
        // news dispatch threw `ReferenceError: replyMarkup is not defined` (and the
        // text-only branch additionally referenced the removed `token`). Keep the
        // definition here and the bot token as `botToken`.
        const replyMarkup = {
            inline_keyboard: [
                [
                    { text: '🍿 تماشای آنلاین فیلم و سریال در موری‌فلیکس', url: 'https://mwri.app' }
                ]
            ]
        };

        let tgRes;
        if (targetItem.imageUrl) {
            tgRes = await fetch(`https://api.telegram.org/bot${botToken}/sendPhoto`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    chat_id: TELEGRAM_CHAT_ID,
                    photo: targetItem.imageUrl,
                    caption: caption,
                    parse_mode: 'HTML',
                    reply_markup: replyMarkup,
                    disable_notification: isQuietHours
                })
            });
        } else {
            tgRes = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    chat_id: TELEGRAM_CHAT_ID,
                    text: caption,
                    parse_mode: 'HTML',
                    reply_markup: replyMarkup,
                    disable_notification: isQuietHours
                })
            });
        }

        const tgData = await tgRes.json();
        if (!tgData.ok) {
            // Clean up reservation if Telegram dispatch failed
            if (env.DB && preReserved) {
                try { await env.DB.prepare('DELETE FROM telegram_news WHERE id = ?').bind(targetItem.link).run(); } catch(e) {}
            }
            throw new Error(tgData.description || 'Error sending news to Telegram');
        }

        return {
            success: true,
            messageId: tgData.result?.message_id,
            news: {
                ...targetItem,
                pubDate: targetItem.pubDate?.toISOString(),
                timeAgo: timeAgoStr
            }
        };
    } finally {
        await releaseLock(env.DB, 'tg_news_dispatch');
    }
}

function normalizeCinemaTitle(str) {
    if (!str) return '';
    return str.toLowerCase()
        .replace(/(?:دانلود\s+(?:فیلم|سریال)\s*)+/gi, '')
        .replace(/[^a-z0-9\u0600-\u06FF]/g, '')
        .trim();
}

const JUNK_KEYWORDS = [
    'بروز رسانی', 'بروزرسانی', 'نسخه ویندوز', 'ویندوز', 'windows update',
    'کانال تلگرام', 'اپلیکیشن', 'نرم افزار', 'نسخه جدید', 'ملودی باکس',
    'مووی باکس', 'آموزش زبان', 'هورتون', 'پخش زنده', 'تست سیستم', 'صوتی', 'تبلیغ', 'melodi', 'horton'
];

function isJunkCinemaItem(item) {
    if (!item || !item.title) return true;
    const str = (item.title + ' ' + (item.description || '')).toLowerCase();
    if (JUNK_KEYWORDS.some(kw => str.includes(kw))) return true;

    // In IMDb history, no cinema film has a rating above 9.3 (The Shawshank Redemption is #1 with 9.3).
    // In MoboMov API, any score > 9.35 is guaranteed to be an ad (10.0) or video game cutscene (9.4 - 9.8).
    const imdbScore = parseFloat(item.imdb) || 0;
    if (imdbScore > 9.35) return true;

    // Filter out video games and cutscenes
    if (/\b(god of war|uncharted|last of us|spider-man.*game|gta|grand theft auto|red dead|witcher.*game|resident evil.*game|cutscene|کات سین|گیم پلی)\b/i.test(str)) {
        return true;
    }
    return false;
}

/**
 * Fetch and construct the master IMDb Top 250 Cinema Catalog
 * - Fetches all 6 pages of Genre 32 ("250 برتر تاریخ" in API)
 * - Supplements with highest-rated cinema films from filtres/0/imdb (IMDb >= 8.2)
 * - Strictly filters out junk, ads, and video games
 * - Sorts descending by IMDb rating and release year
 */
export async function fetchTop250MovieCatalog(env) {
    const catalogMap = new Map();
    const apiBase = env && env.UPSTREAM_API_BASE;
    const apiKey = env && env.UPSTREAM_API_KEY;
    if (!apiBase || !apiKey) {
        logMissingConfig(!apiBase ? 'UPSTREAM_API_BASE' : 'UPSTREAM_API_KEY');
        return [];
    }

    // 1. Fetch all 6 pages of Genre 32
    const genrePages = [0, 1, 2, 3, 4, 5];
    const genreResponses = await Promise.allSettled(
        genrePages.map(p => fetch(`${apiBase}movie/by/filtres/32/imdb/${p}/${apiKey}/`, {
            headers: { 'User-Agent': 'MwriFlix-Bot/1.0' }
        }))
    );

    for (const r of genreResponses) {
        if (r.status === 'fulfilled' && r.value && r.value.ok) {
            try {
                const list = await r.value.json();
                if (Array.isArray(list)) {
                    for (const m of list) {
                        if (m && m.id && !isJunkCinemaItem(m)) {
                            catalogMap.set(String(m.id), { ...m, isTop250Official: true });
                        }
                    }
                }
            } catch (e) {}
        }
    }

    // 2. Supplement with highest-rated cinema films from filtres/0/imdb (0..6)
    const generalPages = [0, 1, 2, 3, 4, 5, 6];
    const generalResponses = await Promise.allSettled(
        generalPages.map(p => fetch(`${apiBase}movie/by/filtres/0/imdb/${p}/${apiKey}/`, {
            headers: { 'User-Agent': 'MwriFlix-Bot/1.0' }
        }))
    );

    for (const r of generalResponses) {
        if (r.status === 'fulfilled' && r.value && r.value.ok) {
            try {
                const list = await r.value.json();
                if (Array.isArray(list)) {
                    for (const m of list) {
                        if (m && m.id && !isJunkCinemaItem(m) && (!m.type || m.type === 'movie')) {
                            const score = parseFloat(m.imdb) || 0;
                            if (score >= 8.2 && !catalogMap.has(String(m.id))) {
                                catalogMap.set(String(m.id), m);
                            }
                        }
                    }
                }
            } catch (e) {}
        }
    }

    // Sort strictly by IMDb descending, then year descending
    const sorted = Array.from(catalogMap.values()).sort((a, b) => {
        const diff = (parseFloat(b.imdb) || 0) - (parseFloat(a.imdb) || 0);
        if (diff !== 0) return diff;
        return (parseInt(b.year, 10) || 0) - (parseInt(a.year, 10) || 0);
    });

    // Deduplicate by normalized title
    const unique = [];
    const seenTitles = new Set();
    for (const m of sorted) {
        const norm = normalizeCinemaTitle(m.title);
        if (norm && seenTitles.has(norm)) continue;
        if (norm) seenTitles.add(norm);
        unique.push(m);
    }

    return unique;
}

export async function sendCuratedItemToTelegram(env, type = 'movie', targetId = null) {
    const apiBase = env && env.UPSTREAM_API_BASE;
    const apiKey = env && env.UPSTREAM_API_KEY;
    const botToken = env && env.TELEGRAM_BOT_TOKEN;
    if (!apiBase || !apiKey || !botToken) {
        logMissingConfig(!apiBase ? 'UPSTREAM_API_BASE' : (!apiKey ? 'UPSTREAM_API_KEY' : 'TELEGRAM_BOT_TOKEN'));
        return { skipped: true, reason: 'سرویس محتوای بالادست یا تلگرام پیکربندی نشده است.' };
    }

    if (env.DB) await ensureD1(env.DB);

    // 1. Fetch ALL previously posted IDs and Titles from DB (both posts & slots) to guarantee ZERO duplicate posts
    let alreadyPostedIds = new Set();
    let alreadyPostedTitles = new Set();

    if (env.DB) {
        try {
            const rows = await env.DB.prepare('SELECT movie_id, title, persian_title, norm_title FROM telegram_posts').all();
            (rows.results || []).forEach(r => {
                if (r.movie_id) alreadyPostedIds.add(String(r.movie_id).trim());
                if (r.title) {
                    const norm = normalizeCinemaTitle(r.title);
                    if (norm) alreadyPostedTitles.add(norm);
                }
                if (r.persian_title) {
                    const norm = normalizeCinemaTitle(r.persian_title);
                    if (norm) alreadyPostedTitles.add(norm);
                }
                if (r.norm_title) alreadyPostedTitles.add(r.norm_title);
            });

            const slotRows = await env.DB.prepare('SELECT item_id, title FROM telegram_movie_slots WHERE item_id != "RESERVED"').all();
            (slotRows.results || []).forEach(s => {
                if (s.item_id) alreadyPostedIds.add(String(s.item_id).trim());
                if (s.title) {
                    const norm = normalizeCinemaTitle(s.title);
                    if (norm) alreadyPostedTitles.add(norm);
                }
            });
        } catch (e) {
            console.error('[sendCuratedItemToTelegram db load error]', e);
        }
    }

    let selectedItem = null;
    let selectedRank = null;

    if (type === 'movie') {
        if (targetId) {
            // Target movie requested explicitly by ID
            try {
                const targetRes = await fetch(`${apiBase}movie/${targetId}/${apiKey}/`, { headers: { 'User-Agent': 'MwriFlix-Bot/1.0' } });
                if (targetRes.ok) {
                    selectedItem = await targetRes.json();
                }
            } catch(e) {}
        }

        if (!selectedItem) {
            // Master IMDb Top 250 Sequential Picker
            const top250Catalog = await fetchTop250MovieCatalog(env);

            for (let i = 0; i < top250Catalog.length; i++) {
                const cand = top250Catalog[i];
                const candId = String(cand.id).trim();
                if (alreadyPostedIds.has(candId)) continue;

                const normTitle = normalizeCinemaTitle(cand.title);
                if (normTitle && alreadyPostedTitles.has(normTitle)) continue;

                const descText = cand.description || '';
                const pMatch = descText.match(/(?:نام پارسی سریال|نام فارسی سریال|نام پارسی|نام فارسی)\s*:\s*([^:\n\r]+?)(?=\s*(?:ژانر|محصول|امتیاز|تاریخ|رده سنی|زبان|کارگردان|سازنده|ستارگان|بازیگران|فرمت|کیفیت|حجم|پخش|شبکه|خلاصه)|$)/i);
                const normPersian = pMatch ? normalizeCinemaTitle(pMatch[1]) : '';
                if (normPersian && alreadyPostedTitles.has(normPersian)) continue;

                // Found the next sequential unposted Top 250 masterpiece!
                selectedItem = cand;
                selectedRank = i + 1;
                break;
            }
        }
    } else {
        // Series Curation (Genre 27: Top Series & Genre 31: Updated Series)
        if (targetId) {
            try {
                const targetRes = await fetch(`${apiBase}serie/${targetId}/${apiKey}/`, { headers: { 'User-Agent': 'MwriFlix-Bot/1.0' } });
                if (targetRes.ok) selectedItem = await targetRes.json();
            } catch(e) {}
        }

        if (!selectedItem) {
            const seriesPages = [0, 1, 2, 3];
            const responses = await Promise.allSettled([
                ...seriesPages.map(p => fetch(`${apiBase}serie/by/filtres/27/imdb/${p}/${apiKey}/`, { headers: { 'User-Agent': 'MwriFlix-Bot/1.0' } })),
                ...seriesPages.map(p => fetch(`${apiBase}serie/by/filtres/31/created/${p}/${apiKey}/`, { headers: { 'User-Agent': 'MwriFlix-Bot/1.0' } }))
            ]);

            const seriesItems = [];
            for (const r of responses) {
                if (r.status === 'fulfilled' && r.value && r.value.ok) {
                    try {
                        const list = await r.value.json();
                        if (Array.isArray(list)) seriesItems.push(...list);
                    } catch(e) {}
                }
            }

            for (const cand of seriesItems) {
                if (!cand || !cand.id || isJunkCinemaItem(cand)) continue;
                const candId = String(cand.id).trim();
                if (alreadyPostedIds.has(candId)) continue;
                const normTitle = normalizeCinemaTitle(cand.title);
                if (normTitle && alreadyPostedTitles.has(normTitle)) continue;

                const descText = cand.description || '';
                const pMatch = descText.match(/(?:نام پارسی سریال|نام فارسی سریال|نام پارسی|نام فارسی)\s*:\s*([^:\n\r]+?)(?=\s*(?:ژانر|محصول|امتیاز|تاریخ|رده سنی|زبان|کارگردان|سازنده|ستارگان|بازیگران|فرمت|کیفیت|حجم|پخش|شبکه|خلاصه)|$)/i);
                const normPersian = pMatch ? normalizeCinemaTitle(pMatch[1]) : '';
                if (normPersian && alreadyPostedTitles.has(normPersian)) continue;

                selectedItem = cand;
                break;
            }
        }
    }

    // STRICT ZERO-DUPLICATE GUARD: If every candidate was posted, DO NOT repeat!
    if (!selectedItem) {
        return {
            skipped: true,
            reason: type === 'movie' 
                ? 'تمامی ۲۵۰ فیلم برتر تاریخ سینما قبلاً بدون تکرار در کانال ارسال شده‌اند. جهت تضمین عدم ارسال تکراری، پستی ارسال نشد.' 
                : 'تمام سریال‌های کاندیدا قبلاً در کانال ارسال شده‌اند.'
        };
    }

    const desc = selectedItem.description || '';
    const persianMatch = desc.match(/(?:نام پارسی سریال|نام فارسی سریال|نام پارسی فیلم|نام فارسی فیلم|نام پارسی|نام فارسی)\s*:\s*([^:\n\r]+?)(?=\s*(?:ژانر|محصول|امتیاز|تاریخ|رده سنی|زبان|کارگردان|سازنده|ستارگان|بازیگران|فرمت|کیفیت|حجم|پخش|شبکه|خلاصه)|$)/i);
    const directorMatch = desc.match(/(?:کارگردانان|کارگردان|سازندگان|سازنده)\s*:\s*([^:\n\r]+?)(?=\s*(?:ستارگان|بازیگران|فرمت|کیفیت|حجم|خلاصه|ژانر|محصول|رده سنی)|$)/i);
    const starsMatch = desc.match(/(?:ستارگان|بازیگران)\s*:\s*([^:\n\r]+?)(?=\s*(?:فرمت|کیفیت|حجم|خلاصه|کارگردان|سازنده|پخش|شبکه|وضعیت)|$)/i);
    const countryMatch = desc.match(/(?:محصول کشور|محصول)\s*:\s*([^:\n\r]+?)(?=\s*(?:تاریخ انتشار|سال انتشار|رده سنی|زبان|کارگردان|سازنده|ستارگان|فرمت)|$)/i);

    const persianName = persianMatch ? persianMatch[1].trim().replace(/^(?:دانلود\s+(?:فیلم|سریال)\s*)+/i, '').replace(/[,،\s]+$/, '') : '';
    const director = directorMatch ? directorMatch[1].trim().replace(/[,،\s]+$/, '') : '';
    const stars = starsMatch ? starsMatch[1].trim().replace(/[,،\s]+$/, '') : '';
    const country = countryMatch ? countryMatch[1].trim().replace(/[,،\s]+$/, '') : (selectedItem.country && selectedItem.country[0]?.title) || 'آمریکا';

    // Check if dubbing is present
    const hasDubbing = /دوبله|دوزبانه|دو زبانه/i.test(desc);
    const audioStatus = hasDubbing ? 'دوبله فارسی اختصاصی + زیرنویس چسبیده SoftSub' : 'زیرنویس فارسی چسبیده SoftSub';
    const rankInfo = selectedRank ? `جزو ۲۵۰ فیلم برتر تاریخ سینما (رتبه ${selectedRank}) • امتیاز ${selectedItem.imdb || '8.5'}/10 IMDb` : `امتیاز ${selectedItem.imdb || '8.5'}/10 IMDb`;

    // Generate prompt for Gemini
    const curationPrompt = `شما سردبیر ارشد کانال سینمایی @Mwriflix هستید.
وظیفه شما تولید یک پست معرفی ${type === 'movie' ? 'فیلم سینمایی' : 'سریال'} بسیار شیک، جذاب و بدون نقص به زبان فارسی بر اساس الگوی استاندارد زیر است.

اطلاعات اثر:
- عنوان انگلیسی: ${selectedItem.title}
- عنوان فارسی: ${persianName || selectedItem.title}
- سال ساخت: ${selectedItem.year || 'نامشخص'}
- امتیاز: ${selectedItem.imdb || '8.5'}/10 IMDb
- رتبه و افتخارات: ${rankInfo}
- ژانر: ${(selectedItem.genres || []).map(g => g.title).join(' • ') || 'درام • هیجان‌انگیز'}
- کارگردان / سازنده: ${director || 'نامشخص'}
- ستارگان: ${stars || 'ستارگان برتر'}
- کشور: ${country}
- صدا و نسخه: ${audioStatus}
- خلاصه داستان خام: ${desc}

دستورالعمل دقیق قالب (HTML تلگرام):
۱. خط اول: یک دیالوگ به‌یادماندنی و فلسفی یا یک هوک کوبنده مرتبط با این اثر همراه با ایموجی مناسب در تگ <b>.
۲. خط دوم: 🎬 <b>${selectedItem.title} (${selectedItem.year || ''}) | ${persianName || selectedItem.title}</b>
۳. خط سوم: 🏆 <b>${rankInfo}</b>
۴. جدول مشخصات داخل <blockquote>:
⭐️ <b>IMDb:</b> ${selectedItem.imdb || '8.5'} | 🍅 <b>Rotten:</b> (درصد تقریبی یا معتبر) | Ⓜ️ <b>Meta:</b> (نمره معتبر)
⏳ <b>${type === 'movie' ? 'مدت' : 'تعداد فصل و قسمت'}:</b> ... | 🔞 <b>رده سنی:</b> ... | 🌍 ${country}
🎭 <b>ژانر:</b> ...
🎬 <b>${type === 'movie' ? 'کارگردان' : 'سازنده'}:</b> ${director || 'نامشخص'}
👥 <b>ستارگان:</b> ${stars || 'ستارگان برتر'}
🔊 <b>صدا:</b> ${audioStatus}
۵. خط بعد: 🍷 <b>مود و اتمسفر:</b> (توصیف حس‌وحال اثر در چند کلمه جذاب)
۶. خلاصه داستان دقیقاً در این قالب:
<blockquote expandable>📝 <b>خلاصه داستان:</b>
(خلاصه‌ای روان، هیجان‌انگیز و پرکشش در ۳-۴ خط)</blockquote>
۷. هشتگ‌ها:
▫️ #${(persianName || selectedItem.title).replace(/\s+/g, '_')} #${(selectedItem.title).replace(/[^a-zA-Z0-9]/g, '')} #پیشنهاد_${type === 'movie' ? 'فیلم' : 'سریال'} #شاهکار_سینما #Top250
🆔 @Mwriflix • مرجع فیلم و سریال بدون سانسور

قوانین حیاتی:
- طول متن حتماً زیر ۹۸۰ کاراکتر باشد تا در کپشن عکس تلگرام جا شود.
- از به کاربردن عبارت «برشی از آشوب» خودداری کن و حتماً عنوان خلاصه داستان «📝 خلاصه داستان:» باشد.
${!hasDubbing ? '- به هیچ عنوان کلمه «دوبله» در متن پست نیاید و فقط «زیرنویس فارسی چسبیده SoftSub» باشد.' : ''}
- فقط و فقط کد نهایی HTML را بدون کلمات اضافه بازگردان.`;

    let caption;
    try {
        caption = await callGemini(curationPrompt, env, 1000);
    } catch(e) {
        caption = `🎬 <b>${selectedItem.title} (${selectedItem.year}) | ${persianName || selectedItem.title}</b>\n\n<blockquote>⭐️ <b>IMDb:</b> ${selectedItem.imdb} / 10\n🎭 <b>ژانر:</b> ${(selectedItem.genres || []).map(g => g.title).join(' • ')}\n🎬 <b>کارگردان:</b> ${director}\n👥 <b>ستارگان:</b> ${stars}\n🔊 <b>صدا:</b> ${audioStatus}</blockquote>\n\n<blockquote expandable>📝 <b>خلاصه داستان:</b>\n${desc.slice(0, 200)}...</blockquote>\n\n▫️ #پیشنهاد_${type === 'movie' ? 'فیلم' : 'سریال'} #Mwriflix\n🆔 @Mwriflix`;
    }

    const webUrl = `https://mwri.app/?m=${selectedItem.id}&title=${encodeURIComponent(selectedItem.title)}&type=${type === 'movie' ? 'movie' : 'tv'}`;
    const replyMarkup = {
        inline_keyboard: [
            [
                { text: '🍿 تماشا و دانلود در موری‌فلیکس', url: webUrl }
            ],
            [
                { text: '✨ ورود به موری‌فلیکس (mwri.app)', url: 'https://mwri.app' },
                { text: '📢 عضویت در کانال', url: 'https://t.me/Mwriflix' }
            ]
        ]
    };

    const tgRes = await fetch(`https://api.telegram.org/bot${botToken}/sendPhoto`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            chat_id: TELEGRAM_CHAT_ID,
            photo: selectedItem.image,
            caption: caption,
            parse_mode: 'HTML',
            reply_markup: replyMarkup
        })
    });

    const tgData = await tgRes.json();
    if (!tgData.ok) {
        throw new Error(tgData.description || 'خطا در ارسال به تلگرام');
    }

    // Record in D1 with English, Persian, and normalized titles
    if (env.DB) {
        try {
            const normTitle = normalizeCinemaTitle(selectedItem.title);
            const normPersian = normalizeCinemaTitle(persianName);
            await env.DB.prepare(`
                INSERT OR REPLACE INTO telegram_posts (movie_id, title, persian_title, norm_title)
                VALUES (?, ?, ?, ?)
            `).bind(String(selectedItem.id), selectedItem.title, persianName || null, normTitle).run();

            const today = new Date(Date.now() + 3.5 * 3600 * 1000).toISOString().split('T')[0];
            try {
                await env.DB.prepare(
                    'INSERT OR REPLACE INTO telegram_daily (date, type, item_id, title) VALUES (?, ?, ?, ?)'
                ).bind(today, type, String(selectedItem.id), selectedItem.title).run();
            } catch (e) {}
        } catch (e) {
            console.error('[telegram_posts save error]', e);
        }
    }

    return {
        success: true,
        messageId: tgData.result?.message_id,
        item: {
            id: selectedItem.id,
            title: selectedItem.title,
            persianName,
            rank: selectedRank,
            type
        }
    };
}

export async function sendDailyMovieToTelegram(env, targetMovieId = null) {
    return await sendCuratedItemToTelegram(env, 'movie', targetMovieId);
}

export async function sendDailySeriesToTelegram(env, targetSeriesId = null) {
    return await sendCuratedItemToTelegram(env, 'series', targetSeriesId);
}

export async function handleScheduledAutopilot(env) {
    if (env.DB) {
        try {
            await purgeExpiredSessions(env.DB);
            await purgeStaleRateLimits(env.DB);
        } catch (e) {
            console.warn('[Autopilot Maintenance Error]', e);
        }
    }
    if (env.DB) await ensureD1(env.DB);

    // 0. Autopilot Execution Lock: Ensure only one worker instance runs the 10-minute cycle
    const autoLock = await acquireLock(env.DB, 'tg_autopilot_cycle', 90);
    if (!autoLock) {
        return { skipped: true, reason: 'چرخه اتوپایلوت در حال حاضر توسط نمونه موازی دیگری فعال است.' };
    }

    try {
        // 1. Process Hollywood news (checked on 10-minute cron, enforces 20-30 min pacing)
        let newsResult = null;
        try {
            newsResult = await processHollywoodNews(env);
        } catch (e) {
            console.error('[Autopilot News Error]', e);
        }

        // 2. 4 Daily Movie Dispatch Slots (Tehran Time: UTC + 3.5h)
        // Slot 1: 12:00 ظهر (Hour 12)
        // Slot 2: 16:00 بعد از ظهر (Hour 16)
        // Slot 3: 20:00 شب (Hour 20)
        // Slot 4: 22:00 شب (Hour 22)
        let slotResult = null;
        try {
            const nowTehran = new Date(Date.now() + 3.5 * 3600 * 1000);
            const tehranDate = nowTehran.toISOString().split('T')[0];
            const tehranHour = nowTehran.getUTCHours();

            let activeSlotHour = null;
            let slotLabel = '';
            if (tehranHour >= 12 && tehranHour < 16) {
                activeSlotHour = 12;
                slotLabel = '۱۲:۰۰ ظهر';
            } else if (tehranHour >= 16 && tehranHour < 20) {
                activeSlotHour = 16;
                slotLabel = '۱۶:۰۰ بعد از ظهر';
            } else if (tehranHour >= 20 && tehranHour < 22) {
                activeSlotHour = 20;
                slotLabel = '۲۰:۰۰ شب';
            } else if (tehranHour >= 22) {
                activeSlotHour = 22;
                slotLabel = '۲۲:۰۰ شب';
            }

            if (activeSlotHour !== null && env.DB) {
                const slotKey = `${tehranDate}_slot_${activeSlotHour}`;
                
                // Atomic Pre-Reservation in D1 to prevent any race conditions:
                let reserved = false;
                try {
                    const res = await env.DB.prepare(`
                        INSERT INTO telegram_movie_slots (slot_key, slot_hour, type, item_id, title)
                        VALUES (?, ?, 'movie', 'RESERVED', 'در حال پردازش و ارسال...')
                    `).bind(slotKey, activeSlotHour).run();
                    reserved = (res.meta?.changes > 0 || res.success);
                } catch (e) {
                    reserved = false;
                }

                if (reserved) {
                    try {
                        const sendRes = await sendCuratedItemToTelegram(env, 'movie');
                        if (sendRes && sendRes.success && sendRes.item) {
                            await env.DB.prepare(`
                                UPDATE telegram_movie_slots
                                SET item_id = ?, title = ?
                                WHERE slot_key = ?
                            `).bind(String(sendRes.item.id), sendRes.item.title, slotKey).run();

                            slotResult = {
                                posted: true,
                                slot: slotKey,
                                slotLabel,
                                item: sendRes.item
                            };
                        } else {
                            // Rollback reservation on failure
                            await env.DB.prepare('DELETE FROM telegram_movie_slots WHERE slot_key = ? AND item_id = "RESERVED"').bind(slotKey).run();
                            slotResult = { posted: false, reason: sendRes?.reason || 'عدم یافتن فیلم جدید' };
                        }
                    } catch (sendErr) {
                        await env.DB.prepare('DELETE FROM telegram_movie_slots WHERE slot_key = ? AND item_id = "RESERVED"').bind(slotKey).run();
                        throw sendErr;
                    }
                } else {
                    const existing = await env.DB.prepare('SELECT title, item_id FROM telegram_movie_slots WHERE slot_key = ?').bind(slotKey).first();
                    slotResult = { posted: false, alreadyPosted: true, slot: slotKey, item: existing?.title || 'قبلاً ارسال شده' };
                }
            }
        } catch (e) {
            console.error('[Autopilot Movie Slots Error]', e);
        }

        return { newsResult, slotResult };
    } finally {
        await releaseLock(env.DB, 'tg_autopilot_cycle');
    }
}
