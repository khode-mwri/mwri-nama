/**
 * Comments & Movie Reviews API Routes
 * - Hardened Input Sanitization (XSS Prevention)
 * - Max length constraint (1000 chars)
 * - Rate Limiting on comment submissions
 * - Decimal rating calculations (0.0 to 10.0)
 */

import { sanitizeCommentInput } from '../utils/security.js';
import { jsonResponse, readJsonBody, INVALID_BODY_MESSAGE } from '../utils/cors.js';
import { getAuthUser } from '../auth/session.js';
import { checkRateLimit, recordFailedAttempt, clearRateLimit, getClientIp } from '../auth/rateLimiter.js';

/**
 * Handle GET /api/comments?movie_id=...
 */
export async function handleGetComments(request, env) {
    const url = new URL(request.url);
    const movieId = url.searchParams.get('movie_id');
    if (!movieId) {
        return jsonResponse({ error: 'شناسه فیلم نامعتبر است' }, 400, request);
    }

    try {
        const result = await env.DB.prepare(
            'SELECT id, user_id, user_name, rating, comment, created_at FROM movie_reviews WHERE movie_id = ? ORDER BY created_at DESC'
        ).bind(String(movieId)).all();

        const rows = result.results || [];
        const count = rows.length;
        let avgRating = null;
        if (count > 0) {
            const sum = rows.reduce((acc, r) => acc + (parseFloat(r.rating) || 0), 0);
            avgRating = (Math.round((sum / count) * 10) / 10).toFixed(1);
        }

        return jsonResponse({
            success: true,
            movieId,
            averageRating: avgRating,
            totalReviews: count,
            comments: rows
        }, 200, request);
    } catch (err) {
        console.error('[comments] load failed:', err);
        return jsonResponse({ error: 'خطا در بارگذاری نظرات. لطفاً دوباره تلاش کنید.' }, 500, request);
    }
}

/**
 * Handle POST /api/comments
 */
export async function handlePostComment(request, env) {
    const user = await getAuthUser(request, env.DB);
    if (!user) {
        return jsonResponse({ error: 'برای ثبت نظر ابتدا باید وارد حساب کاربری خود شوید.' }, 401, request);
    }

    const clientIp = getClientIp(request);
    const rateKey = `comment_${user.id}_${clientIp}`;
    const rateCheck = await checkRateLimit(env.DB, 'post_comment', rateKey, 5, 2, 5);
    if (!rateCheck.allowed) {
        return jsonResponse({ error: rateCheck.error || 'ارسال نظر بیش از حد سریع است. لطفاً کمی بعد تلاش کنید.' }, 429, request);
    }

    const parsedBody = await readJsonBody(request);
    if (!parsedBody.ok) {
        return jsonResponse({ error: INVALID_BODY_MESSAGE }, 400, request);
    }

    try {
        const { movie_id, rating, comment } = parsedBody.data;

        if (!movie_id) {
            return jsonResponse({ error: 'شناسه فیلم مشخص نیست' }, 400, request);
        }
        if (!comment || typeof comment !== 'string' || comment.trim().length < 2) {
            return jsonResponse({ error: 'لطفاً متن نظر خود را وارد کنید (حداقل ۲ حرف).' }, 400, request);
        }

        let numRating = parseFloat(rating);
        if (isNaN(numRating) || numRating < 0 || numRating > 10) {
            return jsonResponse({ error: 'امتیاز باید عددی بین ۰ تا ۱۰ باشد.' }, 400, request);
        }
        numRating = Math.round(numRating * 10) / 10;

        // Sanitize and escape comment, enforce max 1000 chars
        const cleanComment = sanitizeCommentInput(comment, 1000);
        const cleanMovieId = String(movie_id);
        const displayName = (user.name || user.username || 'کاربر').substring(0, 50);

        const insertRes = await env.DB.prepare(
            'INSERT INTO movie_reviews (movie_id, user_id, user_name, rating, comment) VALUES (?, ?, ?, ?, ?)'
        ).bind(cleanMovieId, user.id, displayName, numRating, cleanComment).run();

        // Calculate updated average
        const allRatings = await env.DB.prepare(
            'SELECT rating FROM movie_reviews WHERE movie_id = ?'
        ).bind(cleanMovieId).all();

        const rows = allRatings.results || [];
        const count = rows.length;
        const sum = rows.reduce((acc, r) => acc + (parseFloat(r.rating) || 0), 0);
        const avgRating = count > 0 ? (Math.round((sum / count) * 10) / 10).toFixed(1) : null;

        return jsonResponse({
            success: true,
            review: {
                id: insertRes.meta.last_row_id,
                user_id: user.id,
                user_name: displayName,
                rating: numRating,
                comment: cleanComment,
                created_at: new Date().toISOString()
            },
            averageRating: avgRating,
            totalReviews: count
        }, 200, request);
    } catch (err) {
        console.error('[comments] post failed:', err);
        return jsonResponse({ error: 'خطا در ثبت نظر. لطفاً دوباره تلاش کنید.' }, 500, request);
    }
}

/**
 * Handle POST /api/comments/purge (Admin only)
 */
export async function handlePurgeComments(request, env) {
    const user = await getAuthUser(request, env.DB);
    if (!user || user.role !== 'admin') {
        return jsonResponse({ error: 'دسترسی غیرمجاز' }, 403, request);
    }

    try {
        await env.DB.prepare('DELETE FROM movie_reviews').run();
        return jsonResponse({ success: true, message: 'All comments purged' }, 200, request);
    } catch (e) {
        console.error('[comments] purge failed:', e);
        return jsonResponse({ error: 'خطا در پاک‌سازی نظرات. لطفاً دوباره تلاش کنید.' }, 500, request);
    }
}
