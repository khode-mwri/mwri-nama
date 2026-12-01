/**
 * Admin API Routes
 * - User Management (List, Block/Unblock, Role Change, Password Change, Delete)
 * - Discount Management (List, Create, Delete)
 * - Credentials Management (Admin username/password updates with PBKDF2)
 * - Telegram Bot Controls & Manual Autopilot Triggers
 * - Payment Audit Logs (with masked card numbers)
 */

import { jsonResponse, readJsonBody, INVALID_BODY_MESSAGE } from '../utils/cors.js';
import { getAuthUser } from '../auth/session.js';
import { hashPassword } from '../utils/security.js';
import { ensureD1 } from '../db/index.js';
import { 
    sendDailyMovieToTelegram, 
    sendDailySeriesToTelegram, 
    processHollywoodNews, 
    handleScheduledAutopilot,
    GEMINI_MODELS 
} from '../telegram/index.js';

export async function handleAdminRoute(request, env) {
    const url = new URL(request.url);
    if (!env.DB) {
        return jsonResponse({ error: 'Database not bound' }, 503, request);
    }
    await ensureD1(env.DB);

const adminUser = await getAuthUser(request, env.DB);
                if (!adminUser || adminUser.role !== 'admin') {
                    return jsonResponse({ error: 'دسترسی غیرمجاز. فقط مدیر کل مجاز به ورود به این بخش است.' }, 403, request);
                }

                // GET /api/admin/users
                if (url.pathname === '/api/admin/users' && request.method === 'GET') {
                    const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get('limit') || '100')));
                    const offset = Math.max(0, parseInt(url.searchParams.get('offset') || '0'));
                    const usersQuery = await env.DB.prepare(`
                        SELECT id, username, name, email, phone, role, subscription_status, subscription_plan, subscription_expires_at, is_blocked, created_at, last_login
                        FROM users
                        ORDER BY id DESC
                        LIMIT ? OFFSET ?
                    `).bind(limit, offset).all();
                    return jsonResponse({ success: true, users: usersQuery.results || [] }, request);
                }

                // POST /api/admin/users/action
                if (url.pathname === '/api/admin/users/action' && request.method === 'POST') {
                    const parsedBody = await readJsonBody(request);
                    if (!parsedBody.ok) {
                        return jsonResponse({ error: INVALID_BODY_MESSAGE }, 400, request);
                    }
                    try {
                        // The body is a single JSON object; it may only be read ONCE.
                        // `change_password` used to call request.json() a second time,
                        // which always threw ("body already used") and was swallowed by
                        // `.catch(() => ({}))`, so every admin password change answered
                        // 400 «رمز عبور باید حداقل ۴ کاراکتر باشد». Read newPassword here.
                        const { userId, action, durationMonths, newPassword } = parsedBody.data;
                        if (!userId) return jsonResponse({ error: 'شناسه کاربر الزامی است' }, 400, request);

                        const numId = parseInt(userId, 10);
                        const targetId = !isNaN(numId) ? numId : userId;

                        if (action === 'block') {
                            await env.DB.prepare('UPDATE users SET is_blocked = 1 WHERE id = ? OR id = CAST(? AS INTEGER)').bind(targetId, targetId).run();
                            await env.DB.prepare('DELETE FROM sessions WHERE user_id = ? OR user_id = CAST(? AS INTEGER)').bind(targetId, targetId).run();
                            return jsonResponse({ success: true, message: 'حساب کاربر با موفقیت مسدود شد.' }, request);
                        } else if (action === 'unblock') {
                            await env.DB.prepare('UPDATE users SET is_blocked = 0 WHERE id = ? OR id = CAST(? AS INTEGER)').bind(targetId, targetId).run();
                            return jsonResponse({ success: true, message: 'حساب کاربر رفع مسدودی شد.' }, request);
                        } else if (action === 'grant_subscription') {
                            const months = Math.max(1, Math.min(120, parseInt(durationMonths, 10) || 1));
                            const planName = `${months}m`;

                            // Resolve the target row first: a grant must EXTEND a still-active
                            // subscription (same arithmetic as the paid callback). The old
                            // `now.setMonth(now.getMonth() + months)` overwrote the expiry with
                            // now+months and silently deleted the time the user had already paid
                            // for whenever an admin granted a smaller plan.
                            let target = await env.DB.prepare(
                                'SELECT id, subscription_status, subscription_expires_at FROM users WHERE id = ? OR id = CAST(? AS INTEGER)'
                            ).bind(targetId, targetId).first();

                            if (!target) {
                                target = await env.DB.prepare(
                                    'SELECT id, subscription_status, subscription_expires_at FROM users WHERE username = ? OR email = ?'
                                ).bind(String(userId), String(userId)).first();
                            }

                            if (!target) {
                                return jsonResponse({ error: `کاربر با شناسه ${userId} در دیتابیس یافت نشد.` }, 404, request);
                            }

                            const nowMs = Date.now();
                            let baseTime = nowMs;
                            if (target.subscription_status === 'active' && target.subscription_expires_at) {
                                const curExp = new Date(target.subscription_expires_at).getTime();
                                if (Number.isFinite(curExp) && curExp > nowMs) baseTime = curExp;
                            }
                            const expireDate = new Date(baseTime + months * 30 * 86400000).toISOString();

                            const updateRes = await env.DB.prepare(`
                                UPDATE users 
                                SET subscription_status = 'active', subscription_plan = ?, subscription_expires_at = ?
                                WHERE id = ?
                            `).bind(planName, expireDate, target.id).run();

                            if (!updateRes.meta || updateRes.meta.changes === 0) {
                                return jsonResponse({ error: `کاربر با شناسه ${userId} در دیتابیس یافت نشد.` }, 404, request);
                            }

                            return jsonResponse({ 
                                success: true, 
                                message: `اشتراک ${months} ماهه برای کاربر با موفقیت فعال شد.`, 
                                expiresAt: expireDate,
                                planName 
                            });
                        } else if (action === 'cancel_subscription') {
                            let updateRes = await env.DB.prepare(`
                                UPDATE users 
                                SET subscription_status = 'none', subscription_plan = NULL, subscription_expires_at = NULL
                                WHERE id = ? OR id = CAST(? AS INTEGER)
                            `).bind(targetId, targetId).run();

                            if (!updateRes.meta || updateRes.meta.changes === 0) {
                                updateRes = await env.DB.prepare(`
                                    UPDATE users 
                                    SET subscription_status = 'none', subscription_plan = NULL, subscription_expires_at = NULL
                                    WHERE username = ? OR email = ?
                                `).bind(String(userId), String(userId)).run();
                            }

                            return jsonResponse({ success: true, message: 'اشتراک کاربر لغو شد.' }, request);
                        } else if (action === 'make_admin') {
                            await env.DB.prepare(`
                                UPDATE users 
                                SET role = 'admin', subscription_status = 'active', subscription_expires_at = '2099-12-31 23:59:59'
                                WHERE id = ? OR id = CAST(? AS INTEGER)
                            `).bind(targetId, targetId).run();
                            return jsonResponse({ success: true, message: 'کاربر با موفقیت به مدیر کل (Admin) ارتقا یافت.' }, request);
                        } else if (action === 'remove_admin') {
                            const adminCount = await env.DB.prepare("SELECT COUNT(*) as cnt FROM users WHERE role = 'admin'").first();
                            if (adminCount && adminCount.cnt <= 1) {
                                return jsonResponse({ error: 'امکان تنزل رتبه این کاربر وجود ندارد؛ حداقل یک مدیر کل باید در سیستم باقی بماند.' }, 400, request);
                            }
                            await env.DB.prepare(`
                                UPDATE users SET role = 'user' WHERE id = ? OR id = CAST(? AS INTEGER)
                            `).bind(targetId, targetId).run();
                            return jsonResponse({ success: true, message: 'سطح دسترسی کاربر به کاربر عادی تغییر یافت.' }, request);
                        } else if (action === 'change_password') {
                            const newPass = typeof newPassword === 'string' ? newPassword : '';
                            if (!newPass || newPass.trim().length < 4) {
                                return jsonResponse({ error: 'رمز عبور باید حداقل ۴ کاراکتر باشد.' }, 400, request);
                            }
                            const newHash = await hashPassword(newPass.trim());
                            await env.DB.prepare('UPDATE users SET password_hash = ? WHERE id = ? OR id = CAST(? AS INTEGER)').bind(newHash, targetId, targetId).run();
                            return jsonResponse({ success: true, message: 'رمز عبور کاربر با موفقیت تغییر یافت.' }, request);
                        } else if (action === 'delete_user') {
                            const targetUser = await env.DB.prepare('SELECT role FROM users WHERE id = ? OR id = CAST(? AS INTEGER)').bind(targetId, targetId).first();
                            if (targetUser && targetUser.role === 'admin') {
                                const adminCount = await env.DB.prepare("SELECT COUNT(*) as cnt FROM users WHERE role = 'admin'").first();
                                if (adminCount && adminCount.cnt <= 1) {
                                    return jsonResponse({ error: 'امکان حذف تنها مدیر کل سیستم وجود ندارد.' }, 400, request);
                                }
                            }
                            await env.DB.prepare('DELETE FROM user_lists WHERE user_id = ? OR user_id = CAST(? AS INTEGER)').bind(targetId, targetId).run();
                            await env.DB.prepare('DELETE FROM sessions WHERE user_id = ? OR user_id = CAST(? AS INTEGER)').bind(targetId, targetId).run();
                            await env.DB.prepare('DELETE FROM users WHERE id = ? OR id = CAST(? AS INTEGER)').bind(targetId, targetId).run();
                            return jsonResponse({ success: true, message: 'اکانت کاربر و اطلاعات مربوطه با موفقیت حذف شدند.' }, request);
                        }

                        return jsonResponse({ error: 'عملیات نامعتبر است' }, 400, request);
                    } catch (err) {
                        console.error('[admin] user action failed:', err);
                        return jsonResponse({ error: 'خطا در اعمال عملیات ادمین. لطفاً دوباره تلاش کنید.' }, 500, request);
                    }
                }

                // GET /api/admin/discounts
                if (url.pathname === '/api/admin/discounts' && request.method === 'GET') {
                    const discounts = await env.DB.prepare('SELECT * FROM discount_codes ORDER BY id DESC').all();
                    return jsonResponse({ success: true, discounts: discounts.results || [] }, request);
                }

                // POST /api/admin/discounts/create
                if (url.pathname === '/api/admin/discounts/create' && request.method === 'POST') {
                    const parsedBody = await readJsonBody(request);
                    if (!parsedBody.ok) {
                        return jsonResponse({ error: INVALID_BODY_MESSAGE }, 400, request);
                    }
                    const { code, percent, maxUses, planScope, expiresDays } = parsedBody.data;
                    const cleanCode = (code || '').trim().toUpperCase();
                    const numPercent = parseInt(percent);

                    if (!cleanCode || isNaN(numPercent) || numPercent <= 0 || numPercent > 100) {
                        return jsonResponse({ error: 'کد و درصد تخفیف معتبر الزامی است.' }, 400, request);
                    }

                    let expiresAt = null;
                    if (expiresDays && parseInt(expiresDays) > 0) {
                        const d = new Date();
                        d.setDate(d.getDate() + parseInt(expiresDays));
                        expiresAt = d.toISOString();
                    }

                    try {
                        await env.DB.prepare(`
                            INSERT INTO discount_codes (code, percent, max_uses, plan_scope, expires_at)
                            VALUES (?, ?, ?, ?, ?)
                        `).bind(cleanCode, numPercent, parseInt(maxUses) || 0, planScope || 'all', expiresAt).run();

                        return jsonResponse({ success: true, message: 'کد تخفیف با موفقیت ایجاد شد.' }, request);
                    } catch (e) {
                        return jsonResponse({ error: 'این کد تخفیف قبلاً ثبت شده است.' }, 409, request);
                    }
                }

                // POST /api/admin/discounts/delete
                if (url.pathname === '/api/admin/discounts/delete' && request.method === 'POST') {
                    const parsedBody = await readJsonBody(request);
                    if (!parsedBody.ok) {
                        return jsonResponse({ error: INVALID_BODY_MESSAGE }, 400, request);
                    }
                    const { id } = parsedBody.data;
                    await env.DB.prepare('DELETE FROM discount_codes WHERE id = ?').bind(id).run();
                    return jsonResponse({ success: true, message: 'کد تخفیف حذف شد.' }, request);
                }

                // POST /api/admin/change-credentials
                if (url.pathname === '/api/admin/change-credentials' && request.method === 'POST') {
                    const parsedBody = await readJsonBody(request);
                    if (!parsedBody.ok) {
                        return jsonResponse({ error: INVALID_BODY_MESSAGE }, 400, request);
                    }
                    try {
                        const { newUsername, newEmail, newPassword } = parsedBody.data;
                        const cleanU = (newUsername || '').trim().toLowerCase();
                        const cleanE = (newEmail || '').trim().toLowerCase();
                        const cleanP = (newPassword || '').trim();

                        if (!cleanU && !cleanE && !cleanP) {
                            return jsonResponse({ error: 'حداقل یکی از موارد (ایمیل، نام کاربری یا رمز عبور جدید) را وارد کنید.' }, 400, request);
                        }

                        // Check if an existing account conflicts with this new email or username
                        let existingConflict = null;
                        if (cleanE) {
                            existingConflict = await env.DB.prepare('SELECT id, username, email, name, role FROM users WHERE email = ? AND id != ?').bind(cleanE, adminUser.id).first();
                        }
                        if (!existingConflict && cleanU) {
                            existingConflict = await env.DB.prepare('SELECT id, username, email, name, role FROM users WHERE username = ? AND id != ?').bind(cleanU, adminUser.id).first();
                        }

                        if (existingConflict) {
                            // Smart Conflict Resolution:
                            // The user wanted to make this existing account their admin! Promote it and set password.
                            let passHash = null;
                            if (cleanP && cleanP.length >= 4) {
                                passHash = await hashPassword(cleanP);
                            }

                            if (passHash) {
                                await env.DB.prepare(`
                                    UPDATE users 
                                    SET role = 'admin', subscription_status = 'active', subscription_expires_at = '2099-12-31 23:59:59', password_hash = ?
                                    WHERE id = ?
                                `).bind(passHash, existingConflict.id).run();
                            } else {
                                await env.DB.prepare(`
                                    UPDATE users 
                                    SET role = 'admin', subscription_status = 'active', subscription_expires_at = '2099-12-31 23:59:59'
                                    WHERE id = ?
                                `).bind(existingConflict.id).run();
                            }

                            if (cleanU && cleanU !== existingConflict.username) {
                                try {
                                    await env.DB.prepare('UPDATE users SET username = ? WHERE id = ?').bind(cleanU, existingConflict.id).run();
                                } catch (e) {}
                            }

                            return jsonResponse({ 
                                success: true, message: `اکانت با مشخصات (${cleanE || cleanU}) در دیتابیس یافت شد و تداخل برطرف گردید؛ این اکانت با موفقیت به «مدیر کل» ارتقا یافت${cleanP ? ' و رمز عبور جدید روی آن تنظیم شد' : ''}. اکنون می‌توانید با همین مشخصات وارد پنل مدیریت شوید.` 
                            }, request);
                        }

                        // No conflict: update current admin user
                        if (cleanU) {
                            await env.DB.prepare('UPDATE users SET username = ? WHERE id = ?').bind(cleanU, adminUser.id).run();
                        }
                        if (cleanE) {
                            await env.DB.prepare('UPDATE users SET email = ? WHERE id = ?').bind(cleanE, adminUser.id).run();
                        }
                        if (cleanP && cleanP.length >= 4) {
                            const newHash = await hashPassword(cleanP);
                            await env.DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(newHash, adminUser.id).run();
                        }

                        return jsonResponse({ success: true, message: 'مشخصات مدیر کل با موفقیت به‌روزرسانی شد.' }, request);
                    } catch (err) {
                        console.error('[admin] change-credentials failed:', err);
                        return jsonResponse({ error: 'خطا در تغییر مشخصات مدیر. لطفاً دوباره تلاش کنید.' }, 500, request);
                    }
                }

                // POST /api/admin/telegram/send (Trigger Telegram Movie Recommendation)
                // ?dry=1 builds the exact sendPhoto/sendMessage payload and returns it as JSON
                // without calling Telegram and without touching D1 (owner-side formatting check).
                if (url.pathname === '/api/admin/telegram/send' && request.method === 'POST') {
                    try {
                        const parsedBody = await readJsonBody(request, { allowEmpty: true });
                        if (!parsedBody.ok) {
                            return jsonResponse({ error: INVALID_BODY_MESSAGE }, 400, request);
                        }
                        let targetMovieId = null;
                        if (parsedBody.data && parsedBody.data.movieId) targetMovieId = parsedBody.data.movieId;
                        const dryParam = (url.searchParams.get('dry') || '').toLowerCase();
                        const dry = dryParam === '1' || dryParam === 'true' || (parsedBody.data && parsedBody.data.dry === true);

                        const result = await sendDailyMovieToTelegram(env, targetMovieId, { dryRun: dry });
                        if (result.dryRun) {
                            return jsonResponse({
                                success: true,
                                dryRun: true,
                                message: 'پیش‌نمایش ساخته شد؛ هیچ پیامی به تلگرام ارسال نشد و در دیتابیس هم ثبت نشد.',
                                result
                            });
                        }
                        if (result.skipped) {
                            return jsonResponse({
                                success: false,
                                message: `عدم ارسال: ${result.reason}`,
                                result
                            });
                        }
                        return jsonResponse({
                            success: true,
                            message: `فیلم «${result.item?.title || ''}» با موفقیت در کانال @Mwriflix ارسال شد.`,
                            result
                        });
                    } catch (err) {
                        console.error('[admin] telegram movie send failed:', err);
                        return jsonResponse({ error: 'خطا در ارسال به کانال تلگرام. لطفاً دوباره تلاش کنید.' }, 500, request);
                    }
                }

                // POST /api/admin/telegram/send-series (Trigger Telegram Series Recommendation)
                if (url.pathname === '/api/admin/telegram/send-series' && request.method === 'POST') {
                    try {
                        const parsedBody = await readJsonBody(request, { allowEmpty: true });
                        if (!parsedBody.ok) {
                            return jsonResponse({ error: INVALID_BODY_MESSAGE }, 400, request);
                        }
                        let targetSeriesId = null;
                        if (parsedBody.data && parsedBody.data.seriesId) targetSeriesId = parsedBody.data.seriesId;

                        const result = await sendDailySeriesToTelegram(env, targetSeriesId);
                        if (result.skipped) {
                            return jsonResponse({
                                success: false,
                                message: `عدم ارسال: ${result.reason}`,
                                result
                            });
                        }
                        return jsonResponse({
                            success: true,
                            message: `سریال «${result.item?.title || ''}» با موفقیت در کانال @Mwriflix ارسال شد.`,
                            result
                        });
                    } catch (err) {
                        console.error('[admin] telegram series send failed:', err);
                        return jsonResponse({ error: 'خطا در ارسال سریال به کانال تلگرام. لطفاً دوباره تلاش کنید.' }, 500, request);
                    }
                }

                // POST /api/admin/telegram/send-news (Trigger Telegram Hollywood News)
                if (url.pathname === '/api/admin/telegram/send-news' && request.method === 'POST') {
                    try {
                        const parsedBody = await readJsonBody(request, { allowEmpty: true });
                        if (!parsedBody.ok) {
                            return jsonResponse({ error: INVALID_BODY_MESSAGE }, 400, request);
                        }
                        let force = false;
                        if (parsedBody.data && parsedBody.data.force !== undefined) force = !!parsedBody.data.force;

                        const result = await processHollywoodNews(env, force);
                        return jsonResponse({
                            success: !result.skipped,
                            message: result.skipped ? `عدم انتشار خبر: ${result.reason}` : `خبر با موفقیت در کانال @Mwriflix منتشر شد.`,
                            result
                        });
                    } catch (err) {
                        console.error('[admin] telegram news send failed:', err);
                        return jsonResponse({ error: 'خطا در ارسال خبر به کانال تلگرام. لطفاً دوباره تلاش کنید.' }, 500, request);
                    }
                }

                // POST /api/admin/telegram/autopilot-run (Execute 10-Minute Autopilot Cycle)
                if (url.pathname === '/api/admin/telegram/autopilot-run' && request.method === 'POST') {
                    try {
                        const result = await handleScheduledAutopilot(env);
                        return jsonResponse({
                            success: true,
                            message: 'چرخه اتوپایلوت با موفقیت اجرا شد.',
                            result
                        });
                    } catch (err) {
                        console.error('[admin] autopilot run failed:', err);
                        return jsonResponse({ error: 'خطا در اجرای اتوپایلوت. لطفاً دوباره تلاش کنید.' }, 500, request);
                    }
                }

                // GET /api/admin/telegram/status (Bot status & recent posts & slots)
                if (url.pathname === '/api/admin/telegram/status' && request.method === 'GET') {
                    try {
                        await ensureD1(env.DB);
                        const countRow = await env.DB.prepare('SELECT COUNT(*) as total FROM telegram_posts').first();
                        const newsCountRow = await env.DB.prepare('SELECT COUNT(*) as total FROM telegram_news').first();
                        const slotsCountRow = await env.DB.prepare('SELECT COUNT(*) as total FROM telegram_movie_slots').first();
                        const recentPosts = await env.DB.prepare('SELECT * FROM telegram_posts ORDER BY id DESC LIMIT 5').all();
                        const recentNews = await env.DB.prepare('SELECT * FROM telegram_news ORDER BY created_at DESC LIMIT 5').all();
                        const recentSlots = await env.DB.prepare('SELECT * FROM telegram_movie_slots ORDER BY id DESC LIMIT 8').all();

                        const nowTehran = new Date(Date.now() + 3.5 * 3600 * 1000);
                        const tehranDate = nowTehran.toISOString().split('T')[0];
                        const tehranTimeStr = nowTehran.toISOString().replace('T', ' ').substring(0, 19);

                        const todaySlots = await env.DB.prepare(
                            'SELECT slot_key, slot_hour, type, item_id, title, posted_at FROM telegram_movie_slots WHERE slot_key LIKE ? ORDER BY slot_hour ASC'
                        ).bind(`${tehranDate}%`).all();

                        const todaySlotsList = todaySlots.results || [];
                        const scheduledSlots = [
                            { hour: 12, label: '۱۲:۰۰ ظهر', posted: todaySlotsList.some(s => s.slot_hour === 12), item: todaySlotsList.find(s => s.slot_hour === 12)?.title || null },
                            { hour: 16, label: '۱۶:۰۰ عصر', posted: todaySlotsList.some(s => s.slot_hour === 16), item: todaySlotsList.find(s => s.slot_hour === 16)?.title || null },
                            { hour: 20, label: '۲۰:۰۰ شب', posted: todaySlotsList.some(s => s.slot_hour === 20), item: todaySlotsList.find(s => s.slot_hour === 20)?.title || null },
                            { hour: 22, label: '۲۲:۰۰ شب', posted: todaySlotsList.some(s => s.slot_hour === 22), item: todaySlotsList.find(s => s.slot_hour === 22)?.title || null }
                        ];

                        const lastNewsRow = await env.DB.prepare('SELECT created_at, title FROM telegram_news ORDER BY created_at DESC LIMIT 1').first();

                        return jsonResponse({
                            success: true,
                            bot: '@mwriflix_bot',
                            channel: '@Mwriflix',
                            models: GEMINI_MODELS,
                            tehranTime: tehranTimeStr,
                            tehranDate,
                            scheduledSlots,
                            todaySlots: todaySlotsList,
                            recentSlots: recentSlots.results || [],
                            totalCurationPosted: countRow ? countRow.total : 0,
                            totalSlotsPosted: slotsCountRow ? slotsCountRow.total : 0,
                            totalNewsPosted: newsCountRow ? newsCountRow.total : 0,
                            lastNews: lastNewsRow || null,
                            recentPosts: recentPosts.results || [],
                            recentNews: recentNews.results || []
                        });
                    } catch (err) {
                        console.error('[admin] telegram status failed:', err);
                        return jsonResponse({ error: 'خطا در دریافت وضعیت تلگرام. لطفاً دوباره تلاش کنید.' }, 500, request);
                    }
                }

                // GET /api/admin/payments (Fetch payment history)
                if (url.pathname === '/api/admin/payments' && request.method === 'GET') {
                    try {
                        const payments = await env.DB.prepare(`
                            SELECT id, user_id, user_name, user_email, plan_id, months, amount_tomans, amount_rials, discount_code, trans_id, factor_id, status, card_num, created_at, verified_at
                            FROM payments
                            ORDER BY id DESC
                            LIMIT 100
                        `).all();

                        const sanitized = (payments.results || []).map(p => {
                            let maskedCard = p.card_num;
                            if (maskedCard && maskedCard.length >= 12) {
                                maskedCard = maskedCard.slice(0, 6) + '******' + maskedCard.slice(-4);
                            }
                            return {
                                ...p,
                                card_num: maskedCard
                            };
                        });

                        return jsonResponse({ success: true, payments: sanitized }, request);
                    } catch (err) {
                        console.error('[admin] payments list failed:', err);
                        return jsonResponse({ error: 'خطا در دریافت لیست پرداخت‌ها. لطفاً دوباره تلاش کنید.' }, 500, request);
                    }
                }

    return jsonResponse({ error: 'مسیر ادمین یافت نشد' }, 404, request);
}
