// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * MwriFlix Community Comments & Decimal Ratings Manager (Cloudflare D1 Backend)
 */

class CommentsManager {
    constructor() {
        this.currentMovieId = null;
        this.currentRating = 8.0;
        this.cachedReviews = {};
    }

    init() {
        // Re-render comment form when user logs in or out
        window.addEventListener('auth:change', () => {
            if (this.currentMovieId) {
                this.renderCommentForm(this.currentMovieId);
            }
        });
    }

    /**
     * Load reviews and ratings for a movie
     */
    async loadMovieComments(movie) {
        if (!movie || !movie.id) return;
        this.currentMovieId = String(movie.id);

        const scoreEl = document.getElementById('community-avg-score');
        const countEl = document.getElementById('community-total-reviews');
        const feedEl = document.getElementById('comments-feed');

        if (scoreEl) scoreEl.textContent = '...';
        if (feedEl) feedEl.innerHTML = '<div style="text-align: center; color: var(--text-secondary); padding: 1.5rem;">در حال بارگذاری نظرات کاربران...</div>';

        this.renderCommentForm(this.currentMovieId);

        try {
            // time-boxed: a blocked request must resolve the spinner instead of hanging it
        const controller = new AbortController();
        const timer = setTimeout(() => { try { controller.abort('timeout'); } catch (e) {} }, 8000);
        let res;
        try {
            res = await fetch(`/api/comments?movie_id=${encodeURIComponent(this.currentMovieId)}`, { signal: controller.signal });
        } finally {
            clearTimeout(timer);
        }
            const data = await res.json();

            if (res.ok && data.success) {
                this.updateSummaryUI(data.averageRating, data.totalReviews);
                this.renderCommentsList(data.comments || []);
            } else {
                throw new Error(data.error || 'خطا در دریافت نظرات');
            }
        } catch (err) {
            console.warn('Failed to load comments from D1:', err);
            if (scoreEl) scoreEl.textContent = '-';
            if (countEl) countEl.textContent = '(دریافت نظرات ناموفق بود)';
            if (feedEl) feedEl.innerHTML = '<div style="text-align: center; color: var(--text-secondary); padding: 1.5rem;">اولین نفری باشید که دیدگاه و امتیاز خود را ثبت می‌کند!</div>';
        }
    }

    updateSummaryUI(avg, count) {
        const scoreEl = document.getElementById('community-avg-score');
        const countEl = document.getElementById('community-total-reviews');

        if (scoreEl) {
            scoreEl.textContent = avg ? avg : '-';
        }
        if (countEl) {
            countEl.textContent = count > 0 ? `(${count} نظر ثبت شده)` : '(بدون امتیاز)';
        }
    }

    /**
     * Render the Review submission form
     */
    renderCommentForm(movieId) {
        const container = document.getElementById('comment-box-card');
        if (!container) return;

        if (!window.authManager || !window.authManager.isLoggedIn()) {
            // Guest prompt
            container.innerHTML = `
                <div class="comment-login-prompt-box">
                    <p style="color: var(--text-secondary); margin-bottom: 0.75rem; font-size: 0.95rem;">
                        💬 برای ثبت نظر و امتیاز به این فیلم یا سریال، لطفاً وارد حساب کاربری خود شوید.
                    </p>
                    <button class="btn-primary" id="btn-comment-login" style="padding: 0.4rem 1.25rem; font-size: 0.9rem;">
                        ورود به حساب / ثبت‌نام سریع
                    </button>
                </div>
            `;
            document.getElementById('btn-comment-login')?.addEventListener('click', () => {
                window.app.openAuthModal('login');
            });
            return;
        }

        const initialRating = 8.0;
        this.currentRating = initialRating;

        container.innerHTML = `
            <form id="movie-comment-form">
                <div class="rating-picker-wrap">
                    <div class="rating-label-row">
                        <span style="font-weight: 700; color: white; font-size: 0.95rem;">امتیاز شما به اثر:</span>
                        <div class="rating-badge-preview" id="rating-badge-preview">
                            <span>⭐</span>
                            <span id="live-rating-text">${initialRating.toFixed(1)}</span>
                            <span style="font-size: 0.75rem; opacity: 0.8;">/ 10</span>
                        </div>
                    </div>
                    <input type="range" class="rating-range-slider" id="rating-range-input" min="0.0" max="10.0" step="0.1" value="${initialRating}">
                    <div class="rating-presets-row">
                        <span style="font-size: 0.75rem; color: var(--text-muted); margin-left: 6px;">پیش‌فرض‌های سریع:</span>
                        <button type="button" class="preset-pill" data-rate="5.0">5.0</button>
                        <button type="button" class="preset-pill" data-rate="6.5">6.5</button>
                        <button type="button" class="preset-pill" data-rate="7.5">7.5</button>
                        <button type="button" class="preset-pill active" data-rate="8.0">8.0</button>
                        <button type="button" class="preset-pill" data-rate="8.5">8.5</button>
                        <button type="button" class="preset-pill" data-rate="9.0">9.0</button>
                        <button type="button" class="preset-pill" data-rate="10.0">10.0 🌟</button>
                    </div>
                </div>

                <div class="comment-textarea-wrap">
                    <textarea class="comment-textarea" id="comment-text-input" placeholder="نظر و نقد شما درباره این اثر... (نقاط قوت، بازیگری، داستان و کارگردانی)" required></textarea>
                </div>

                <div class="comment-submit-row">
                    <button type="submit" class="btn-primary" id="submit-comment-btn" style="padding: 0.5rem 1.5rem;">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z"/></svg>
                        ثبت نظر و امتیاز
                    </button>
                </div>
            </form>
        `;

        // Slider input listener
        const slider = document.getElementById('rating-range-input');
        const liveBadge = document.getElementById('live-rating-text');
        const badgePreview = document.getElementById('rating-badge-preview');

        const updateRating = (val) => {
            const num = parseFloat(val);
            this.currentRating = Math.round(num * 10) / 10;
            if (liveBadge) liveBadge.textContent = this.currentRating.toFixed(1);
            if (slider) slider.value = this.currentRating;

            // Update active preset pill
            document.querySelectorAll('.preset-pill').forEach(pill => {
                pill.classList.toggle('active', parseFloat(pill.dataset.rate) === this.currentRating);
            });

            // Dynamic color based on score
            if (badgePreview) {
                if (this.currentRating >= 8.0) {
                    badgePreview.style.borderColor = 'rgba(74, 222, 128, 0.4)';
                    badgePreview.style.color = '#4ade80';
                    badgePreview.style.background = 'rgba(74, 222, 128, 0.12)';
                } else if (this.currentRating >= 6.0) {
                    badgePreview.style.borderColor = 'rgba(255, 193, 7, 0.4)';
                    badgePreview.style.color = '#ffc107';
                    badgePreview.style.background = 'rgba(255, 193, 7, 0.12)';
                } else {
                    badgePreview.style.borderColor = 'rgba(229, 9, 20, 0.4)';
                    badgePreview.style.color = '#ff5252';
                    badgePreview.style.background = 'rgba(229, 9, 20, 0.12)';
                }
            }
        };

        if (slider) {
            slider.addEventListener('input', (e) => updateRating(e.target.value));
        }

        // Preset buttons click
        document.querySelectorAll('.preset-pill').forEach(pill => {
            pill.addEventListener('click', () => updateRating(pill.dataset.rate));
        });

        // Form submit
        const form = document.getElementById('movie-comment-form');
        if (form) {
            form.addEventListener('submit', async (e) => {
                e.preventDefault();
                await this.handleSubmitComment(movieId);
            });
        }
    }

    /**
     * Submit comment to D1 API
     */
    async handleSubmitComment(movieId) {
        const textInput = document.getElementById('comment-text-input');
        const submitBtn = document.getElementById('submit-comment-btn');
        const comment = textInput ? textInput.value.trim() : '';

        if (!comment || comment.length < 2) {
            window.app.showToast('لطفاً متن نظر خود را بنویسید.');
            return;
        }

        // Login state must come from the cookie-backed session (authManager.isLoggedIn()
        // -> currentUser), NOT from authManager.sessionToken: after the first
        // /api/auth/me, auth.js deliberately drops the token from localStorage and
        // continues on the HttpOnly session cookie, so on the next page load
        // `sessionToken` is null while the user is still logged in.
        const auth = window.authManager;
        if (!auth || !auth.isLoggedIn()) {
            window.app.requireAuth('برای ثبت نظر ابتدا وارد حساب خود شوید.');
            return;
        }
        // The session cookie (sent below via credentials: 'same-origin') is what
        // authenticates this request; the bearer header is only an extra for the
        // in-memory token and must not be sent as the string "Bearer null".
        const token = auth.sessionToken;

        if (submitBtn) {
            submitBtn.disabled = true;
            submitBtn.textContent = 'در حال ثبت در پایگاه داده...';
        }

        const headers = { 'Content-Type': 'application/json' };
        if (token) headers['Authorization'] = 'Bearer ' + token;

        try {
            const res = await fetch('/api/comments', {
                method: 'POST',
                credentials: 'same-origin',
                headers,
                body: JSON.stringify({
                    movie_id: String(movieId),
                    rating: this.currentRating,
                    comment
                })
            });

            const data = await res.json();
            if (!res.ok) {
                throw new Error(data.error || 'خطا در ثبت نظر');
            }

            window.app.showToast('دیدگاه و امتیاز شما با موفقیت ثبت شد!');
            if (textInput) textInput.value = '';

            // Update Summary
            this.updateSummaryUI(data.averageRating, data.totalReviews);

            // Prepend new comment to list
            this.prependCommentItem(data.review);
        } catch (err) {
            window.app.showToast('خطا: ' + err.message);
        } finally {
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.innerHTML = `
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z"/></svg>
                    ثبت نظر و امتیاز
                `;
            }
        }
    }

    renderCommentsList(comments) {
        const feed = document.getElementById('comments-feed');
        if (!feed) return;

        if (!comments || comments.length === 0) {
            feed.innerHTML = `
                <div style="text-align: center; color: var(--text-secondary); padding: 2rem 1rem; background: rgba(255,255,255,0.02); border-radius: var(--radius-md);">
                    هنوز دیدگاهی برای این اثر ثبت نشده است. اولین نفری باشید که نظر می‌دهد!
                </div>
            `;
            return;
        }

        feed.innerHTML = '';
        comments.forEach(comment => {
            feed.appendChild(this.createCommentCard(comment));
        });
    }

    prependCommentItem(comment) {
        const feed = document.getElementById('comments-feed');
        if (!feed) return;

        // If placeholder empty msg exists, clear it
        if (feed.querySelector('div[style*="text-align: center"]')) {
            feed.innerHTML = '';
        }

        const card = this.createCommentCard(comment);
        card.style.animation = 'fadeIn 0.4s ease-out';
        feed.insertBefore(card, feed.firstChild);
    }

    createCommentCard(comment) {
        const card = document.createElement('div');
        card.className = 'comment-item';

        const header = document.createElement('div');
        header.className = 'comment-header';

        const userInfo = document.createElement('div');
        userInfo.className = 'comment-user-info';

        const avatar = document.createElement('div');
        avatar.className = 'comment-avatar';
        avatar.textContent = (comment.user_name || 'ک').trim().charAt(0).toUpperCase();

        const nameDateWrap = document.createElement('div');

        const authorName = document.createElement('div');
        authorName.className = 'comment-author-name';
        authorName.textContent = comment.user_name || 'کاربر موری‌فلیکس';

        const dateEl = document.createElement('div');
        dateEl.className = 'comment-date';
        dateEl.textContent = this.formatDate(comment.created_at);

        nameDateWrap.appendChild(authorName);
        nameDateWrap.appendChild(dateEl);

        userInfo.appendChild(avatar);
        userInfo.appendChild(nameDateWrap);

        const ratingBadge = document.createElement('div');
        ratingBadge.className = 'comment-rating-badge';

        const starSpan = document.createElement('span');
        starSpan.textContent = '⭐';

        const ratingSpan = document.createElement('span');
        ratingSpan.textContent = parseFloat(comment.rating || 0).toFixed(1);

        const maxSpan = document.createElement('span');
        maxSpan.style.fontSize = '0.75rem';
        maxSpan.style.opacity = '0.7';
        maxSpan.textContent = '/ 10';

        ratingBadge.appendChild(starSpan);
        ratingBadge.appendChild(ratingSpan);
        ratingBadge.appendChild(maxSpan);

        header.appendChild(userInfo);
        header.appendChild(ratingBadge);

        const body = document.createElement('div');
        body.className = 'comment-body';
        body.textContent = comment.comment || '';

        card.appendChild(header);
        card.appendChild(body);

        return card;
    }

    formatDate(dateStr) {
        if (!dateStr) return 'به تازگی';
        try {
            const date = new Date(dateStr);
            const now = new Date();
            const diffSeconds = Math.floor((now - date) / 1000);

            if (diffSeconds < 60) return 'چند لحظه پیش';
            if (diffSeconds < 3600) return `${Math.floor(diffSeconds / 60)} دقیقه پیش`;
            if (diffSeconds < 86400) return `${Math.floor(diffSeconds / 3600)} ساعت پیش`;
            if (diffSeconds < 2592000) return `${Math.floor(diffSeconds / 86400)} روز پیش`;

            return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
        } catch (e) {
            return 'به تازگی';
        }
    }

    escapeHtml(str) {
        if (!str) return '';
        return str
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    }
}

// Global instance
window.commentsManager = new CommentsManager();
