/**
 * MwriFlix - Modular Cloudflare Worker
 * Modern, Secure Streaming Platform Backend
 */

import { ensureD1 } from './src/db/index.js';
import { handleCorsPreflight, applySecurityHeaders, jsonResponse } from './src/utils/cors.js';
import { escapeHtml } from './src/utils/security.js';
import { 
    handleSendOtp, 
    handleVerifyOtp, 
    handleRegister, 
    handleLogin, 
    handleResetPasswordSendCode, 
    handleResetPasswordConfirm, 
    handleLogout, 
    handleMe, 
    handleToggleList,
    handleLinkSendOtp,
    handleLinkVerify
} from './src/auth/routes.js';
import { 
    handleGetComments, 
    handlePostComment, 
    handlePurgeComments 
} from './src/comments/routes.js';
import { 
    handleValidateDiscount, 
    handlePayRequest, 
    handlePayCallback 
} from './src/payments/routes.js';
import { handleAdminRoute } from './src/admin/routes.js';
import { handleProxyRoute } from './src/proxy/routes.js';
import { handleScheduledAutopilot } from './src/telegram/index.js';

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);

        // 1. Enamad Verification File (Must be empty text)
        if (url.pathname === '/21615998.txt' || url.pathname.endsWith('/21615998.txt')) {
            return new Response('', {
                status: 200,
                headers: {
                    'Content-Type': 'text/plain; charset=utf-8',
                    'Access-Control-Allow-Origin': '*',
                    'Cache-Control': 'no-cache, no-store, must-revalidate'
                }
            });
        }

        // 2. CORS Preflight
        if (request.method === 'OPTIONS') {
            return handleCorsPreflight(request);
        }

        // 3. Proxy & Streaming Engine Routes
        if (
            url.pathname.startsWith('/api/proxy') ||
            url.pathname.startsWith('/api/extra-sources') ||
            url.pathname.startsWith('/api/sub-proxy') ||
            url.pathname.startsWith('/api/tmdb-backdrop') ||
            url.pathname === '/api/enamad-logo' ||
            url.pathname.startsWith('/api/stream') ||
            url.pathname.startsWith('/api/img')
        ) {
            const proxyResp = await handleProxyRoute(request, env, ctx);
            if (proxyResp) return proxyResp;
        }

        // 4. Database Initialization for API Routes
        if (
            url.pathname.startsWith('/api/auth') ||
            url.pathname.startsWith('/api/user') ||
            url.pathname.startsWith('/api/comments') ||
            url.pathname.startsWith('/api/discounts') ||
            url.pathname.startsWith('/api/pay') ||
            url.pathname.startsWith('/api/admin')
        ) {
            if (!env.DB) {
                return jsonResponse({ error: 'D1 Database not bound to Worker (env.DB is undefined)' }, 503, request);
            }
            await ensureD1(env.DB);
        }

        // 5. Auth & Account Routes
        if (url.pathname === '/api/auth/send-otp' && request.method === 'POST') {
            return handleSendOtp(request, env);
        }
        if (url.pathname === '/api/auth/verify-otp' && request.method === 'POST') {
            return handleVerifyOtp(request, env);
        }
        if (url.pathname === '/api/auth/register' && request.method === 'POST') {
            return handleRegister(request, env);
        }
        if (url.pathname === '/api/auth/login' && request.method === 'POST') {
            return handleLogin(request, env);
        }
        if (url.pathname === '/api/auth/reset-password/send-code' && request.method === 'POST') {
            return handleResetPasswordSendCode(request, env);
        }
        if (url.pathname === '/api/auth/reset-password/confirm' && request.method === 'POST') {
            return handleResetPasswordConfirm(request, env);
        }
        if (url.pathname === '/api/auth/logout' && request.method === 'POST') {
            return handleLogout(request, env);
        }
        if (url.pathname === '/api/auth/me' && request.method === 'GET') {
            return handleMe(request, env);
        }
        if (url.pathname === '/api/user/lists/toggle' && request.method === 'POST') {
            return handleToggleList(request, env);
        }
        if (url.pathname === '/api/user/link/send-otp' && request.method === 'POST') {
            return handleLinkSendOtp(request, env);
        }
        if (url.pathname === '/api/user/link/verify' && request.method === 'POST') {
            return handleLinkVerify(request, env);
        }

        // 6. Comments & Reviews Routes
        if (url.pathname === '/api/comments/purge' && request.method === 'POST') {
            return handlePurgeComments(request, env);
        }
        if (url.pathname === '/api/comments' || url.pathname.startsWith('/api/comments')) {
            if (request.method === 'GET') return handleGetComments(request, env);
            if (request.method === 'POST') return handlePostComment(request, env);
        }

        // 7. Payment & Discount Routes
        if (url.pathname === '/api/discounts/validate' && request.method === 'POST') {
            return handleValidateDiscount(request, env);
        }
        if (url.pathname === '/api/pay/request' && request.method === 'POST') {
            return handlePayRequest(request, env);
        }
        if (url.pathname === '/api/pay/callback') {
            return handlePayCallback(request, env);
        }

        // 8. Admin Routes
        if (url.pathname.startsWith('/api/admin')) {
            return handleAdminRoute(request, env);
        }

        // 9. Static Asset Serving & SEO Meta SSR Injection
        if (env.ASSETS) {
            const assetResponse = await env.ASSETS.fetch(request);
            const contentType = assetResponse.headers.get('content-type') || '';
            if (contentType.includes('text/html')) {
                let html = await assetResponse.text();
                // `m`/`movie` and `title` come straight from the (shareable) query
                // string, so they are attacker-controlled. Keep only digits for the
                // id, decode the title defensively, and HTML-escape it before it is
                // interpolated into the SSR tags below: unescaped,
                // `/?m=1&title=</title><script>…</script>` was reflected XSS on
                // mwri.app (and `x" accesskey="x` broke out of the meta attribute).
                const rawMovieId = url.searchParams.get('m') || url.searchParams.get('movie');
                const movieId = rawMovieId ? String(rawMovieId).replace(/[^0-9]/g, '').slice(0, 12) : '';
                const titleParam = url.searchParams.get('title');
                const tabParam = url.searchParams.get('tab');

                if (movieId) {
                    let decodedTitle = '';
                    if (titleParam) {
                        // decodeURIComponent throws URIError on malformed input
                        // (`?title=%E0%A4%A`) — that used to crash the whole page.
                        try {
                            decodedTitle = decodeURIComponent(String(titleParam)).trim();
                        } catch (e) {
                            decodedTitle = '';
                        }
                    }
                    const cleanTitle = escapeHtml(decodedTitle.slice(0, 120)) || 'فیلم و سریال';
                    const movieTitleTag = `<title>دانلود و تماشای فیلم ${cleanTitle} با زیرنویس و دوبله فارسی | موری فلیکس</title>`;
                    const movieDescTag = `<meta name="description" content="دانلود رایگان و تماشای آنلاین فیلم ${cleanTitle} با بالاترین کیفیت، لینک مستقیم، پخش آنلاین بدون قطعی و زیرنویس فارسی در موری فلیکس (MwriFlix).">`;
                    const canonicalTag = `<link rel="canonical" href="https://mwri.app/?m=${movieId}">`;

                    html = html.replace(/<title>.*?<\/title>/i, movieTitleTag)
                               .replace(/<meta name="description" content=".*?">/i, movieDescTag)
                               .replace(/<link rel="canonical" href=".*?">/i, canonicalTag);

                    html = html.replace(/<meta property="og:title" content=".*?">/i, `<meta property="og:title" content="${cleanTitle} | موری فلیکس">`)
                               .replace(/<meta property="og:url" content=".*?">/i, `<meta property="og:url" content="https://mwri.app/?m=${movieId}">`);

                    const crawlerArticle = `
                    <noscript>
                        <article class="seo-movie-prerender" style="padding: 2rem; color: #fff; max-width: 800px; margin: auto;">
                            <h1>دانلود و تماشای آنلاین فیلم ${cleanTitle}</h1>
                            <p>مرجع دانلود فیلم و سریال موری فلیکس با لینک مستقیم، بالاترین کیفیت، بدون سانسور و با زیرنویس فارسی چسبیده.</p>
                            <p>کانال رسمی تلگرام: <a href="https://t.me/Mwriflix">https://t.me/Mwriflix</a></p>
                        </article>
                    </noscript>`;
                    html = html.replace('</main>', `${crawlerArticle}\n    </main>`);
                } else if (tabParam) {
                    const tabTitles = {
                        movies: 'فیلم‌ها | دانلود و تماشای آنلاین جدیدترین فیلم‌های سینمایی | موری فلیکس',
                        series: 'سریال‌ها | تماشا و دانلود جدیدترین سریال‌های روز دنیا | موری فلیکس',
                        genres: 'ژانرها و دسته‌بندی‌های سینمایی | موری فلیکس'
                    };
                    if (tabTitles[tabParam]) {
                        html = html.replace(/<title>.*?<\/title>/i, `<title>${tabTitles[tabParam]}</title>`);
                    }
                }

                const newHeaders = new Headers(assetResponse.headers);
                // Always label the HTML as UTF-8: a bare `Content-Type: text/html`
                // makes curl / PowerShell / scrapers decode the Persian page as
                // Latin-1 (UTF-8 bytes rendered as accented Latin letters), which is
                // the classic mojibake of this site.
                newHeaders.set('Content-Type', 'text/html; charset=utf-8');
                newHeaders.set('Cache-Control', 'public, max-age=0, must-revalidate');
                applySecurityHeaders(newHeaders, true);
                return new Response(html, {
                    status: assetResponse.status,
                    statusText: assetResponse.statusText,
                    headers: newHeaders
                });
            }

            const assetHeaders = new Headers(assetResponse.headers);
            applySecurityHeaders(assetHeaders, false);

            if (url.pathname.startsWith('/fonts/')) {
                assetHeaders.set('Cache-Control', 'public, max-age=31536000, s-maxage=31536000, immutable');
            } else if (/\.(?:jpg|jpeg|png|webp|svg|ico)$/i.test(url.pathname)) {
                assetHeaders.set('Cache-Control', 'public, max-age=31536000, s-maxage=31536000, immutable');
            } else if (/\.(?:css|js)$/i.test(url.pathname)) {
                if (url.searchParams.has('v')) {
                    assetHeaders.set('Cache-Control', 'public, max-age=31536000, s-maxage=31536000, immutable');
                } else {
                    assetHeaders.set('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400');
                }
            }

            return new Response(assetResponse.body, {
                status: assetResponse.status,
                statusText: assetResponse.statusText,
                headers: assetHeaders
            });
        }

        return fetch(request);
    },

    async scheduled(event, env, ctx) {
        ctx.waitUntil(handleScheduledAutopilot(env));
    }
};
