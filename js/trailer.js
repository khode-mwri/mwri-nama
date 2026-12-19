// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * CinemaHub Trailer Manager
 * Intelligent trailer finder supporting:
 * - Direct inline embed (YouTube No-Cookie embed with search query)
 * - Direct external links for YouTube and Aparat (with and without VPN)
 */

class TrailerManager {
    constructor() {
        this.trailerModal = null;
        this.nativeVideo = null;
        this.emptyState = null;
        this.errorState = null;
        this.errorTimer = null;
        this.currentMovie = null;
    }

    init() {
        this.trailerModal = document.getElementById('trailer-modal');
        this.nativeVideo = document.getElementById('trailer-native-video');
        this.emptyState = document.getElementById('trailer-empty-state');

        const closeBtn = document.getElementById('close-trailer-modal');
        if (closeBtn) {
            closeBtn.addEventListener('click', () => this.close());
        }

        const bottomCloseBtn = document.getElementById('trailer-close-btn-bottom');
        if (bottomCloseBtn) {
            bottomCloseBtn.addEventListener('click', () => this.close());
        }

        if (this.trailerModal) {
            this.trailerModal.addEventListener('click', (e) => {
                if (e.target === this.trailerModal) this.close();
            });
        }

        // Visible failure state for the trailer <video>. Guests get 401 from
        // /api/stream and a broken relay answers 502; both used to leave a silent
        // black modal with no explanation and no way to log in.
        this.ensureErrorState();
        if (this.nativeVideo) {
            this.nativeVideo.addEventListener('error', () => {
                if (!this.currentMovie || !this.trailerModal || !this.trailerModal.classList.contains('active')) return;
                if (!this.nativeVideo.getAttribute('src')) return;
                this.showErrorState();
            });
            ['loadeddata', 'canplay', 'playing'].forEach((eventName) => {
                this.nativeVideo.addEventListener(eventName, () => {
                    this.clearErrorTimer();
                    if (this.errorState && this.errorState.style.display !== 'none') {
                        this.hideErrorState();
                        const tag = document.getElementById('trailer-source-tag');
                        if (tag) tag.textContent = '🎬 پخش مستقیم با کیفیت اصلی (بدون نیاز به فیلترشکن)';
                    }
                });
            });
        }

        // Escape key listener
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && this.trailerModal && this.trailerModal.classList.contains('active')) {
                this.close();
            }
        });
    }

    ensureErrorState() {
        if (this.errorState) return this.errorState;
        const box = document.getElementById('trailer-media-box') || (this.nativeVideo && this.nativeVideo.parentNode);
        if (!box) return null;

        const wrap = document.createElement('div');
        wrap.id = 'trailer-error-state';
        wrap.setAttribute('role', 'alert');
        wrap.style.cssText = 'position:absolute; top:0; right:0; bottom:0; left:0; z-index:5; display:none; flex-direction:column; align-items:center; justify-content:center; gap:0.85rem; padding:1.5rem; text-align:center; background:rgba(0,0,0,0.94); color:#fff; direction:rtl;';

        const message = document.createElement('p');
        message.id = 'trailer-error-message';
        message.style.cssText = 'margin:0; max-width:34rem; font-size:0.95rem; line-height:1.9; color:#fff;';
        message.textContent = '';

        const loginBtn = document.createElement('button');
        loginBtn.type = 'button';
        loginBtn.id = 'trailer-login-cta';
        loginBtn.className = 'btn-primary';
        loginBtn.style.cssText = 'display:none; font-size:0.85rem; padding:0.5rem 1.15rem; align-items:center; gap:0.4rem;';
        loginBtn.textContent = '🔐 ورود به حساب کاربری';
        loginBtn.addEventListener('click', () => {
            this.close();
            if (window.app && typeof window.app.openAuthModal === 'function') {
                window.app.openAuthModal('login');
                if (typeof window.app.showAuthAlert === 'function') {
                    window.app.showAuthAlert('برای تماشای تریلر، لطفاً وارد حساب کاربری خود شوید.', 'error');
                }
            }
        });

        wrap.appendChild(message);
        wrap.appendChild(loginBtn);
        box.appendChild(wrap);
        this.errorState = wrap;
        return wrap;
    }

    isLoggedIn() {
        try {
            return !!(window.authManager && typeof window.authManager.isLoggedIn === 'function' && window.authManager.isLoggedIn());
        } catch (e) {
            return false;
        }
    }

    clearErrorTimer() {
        if (this.errorTimer) {
            clearTimeout(this.errorTimer);
            this.errorTimer = null;
        }
    }

    /**
     * The relay can take 5–7s for a first byte, so give it 12s; if the video has
     * neither errored nor reached readyState 2 by then, show the same visible
     * Persian failure state instead of an endless black box.
     */
    armErrorTimer() {
        this.clearErrorTimer();
        this.errorTimer = setTimeout(() => {
            this.errorTimer = null;
            if (!this.currentMovie || !this.trailerModal || !this.trailerModal.classList.contains('active')) return;
            const video = this.nativeVideo;
            if (video && video.readyState >= 2) return;
            this.showErrorState();
        }, 12000);
    }

    showErrorState() {
        this.clearErrorTimer();
        this.ensureErrorState();
        if (!this.errorState) return;

        const loggedIn = this.isLoggedIn();
        const message = loggedIn
            ? 'پخش تریلر امکان‌پذیر نیست؛ لطفاً بعداً دوباره تلاش کنید یا تریلر را در اپلیکیشن موری‌فلیکس تماشا کنید.'
            : 'پخش تریلر امکان‌پذیر نیست؛ برای تماشای تریلر وارد حساب کاربری شوید یا بعداً دوباره تلاش کنید.';
        const messageEl = document.getElementById('trailer-error-message');
        if (messageEl) messageEl.textContent = message;
        const loginBtn = document.getElementById('trailer-login-cta');
        if (loginBtn) loginBtn.style.display = loggedIn ? 'none' : 'inline-flex';
        const sourceTag = document.getElementById('trailer-source-tag');
        if (sourceTag) {
            sourceTag.textContent = loggedIn
                ? 'پخش تریلر در این لحظه ممکن نیست'
                : 'برای تماشای تریلر وارد حساب کاربری شوید';
        }
        this.errorState.style.display = 'flex';
        if (this.nativeVideo) {
            try { this.nativeVideo.pause(); } catch (e) {}
        }
    }

    hideErrorState() {
        if (!this.errorState) return;
        this.errorState.style.display = 'none';
        const messageEl = document.getElementById('trailer-error-message');
        if (messageEl) messageEl.textContent = '';
        const loginBtn = document.getElementById('trailer-login-cta');
        if (loginBtn) loginBtn.style.display = 'none';
    }

    async open(movie) {
        if (!movie) return;
        this.currentMovie = movie;
        this.clearErrorTimer();
        this.ensureErrorState();
        this.hideErrorState();

        const titleEl = document.getElementById('trailer-movie-title');
        if (titleEl) titleEl.textContent = `تریلر رسمی: ${movie.title} (${movie.year || ''})`;

        const sourceTag = document.getElementById('trailer-source-tag');
        if (sourceTag) sourceTag.textContent = 'در حال بررسی تریلر...';

        // Show modal immediately
        if (this.trailerModal) {
            this.trailerModal.classList.add('active');
            document.body.classList.add('modal-open');
        }

        if (this.nativeVideo) {
            this.nativeVideo.style.display = 'none';
            this.nativeVideo.pause();
            // Do not assign src='' (which resolves to the page URL and can fire a
            // spurious error event): drop the attribute instead.
            this.nativeVideo.removeAttribute('src');
            try { this.nativeVideo.load(); } catch (e) {}
        }
        if (this.emptyState) {
            this.emptyState.style.display = 'none';
        }

        // 1. Check if movie already has sources with teaser or pre-extracted _teaserSource
        let teaser = movie._teaserSource || (movie.sources || []).find(s => 
            (s.quality && (s.quality.includes('تیزر') || s.quality.toLowerCase().includes('trailer'))) || 
            (s.url && (s.url.toLowerCase().includes('tizer') || s.url.toLowerCase().includes('trailer')))
        );

        // 2. If not found, try searching for the movie to fetch complete sources
        if (!teaser && movie.title) {
            try {
                const results = await window.cinemaApi.search(movie.title);
                if (this.currentMovie !== movie) return;
                const match = results.find(m => String(m.id) === String(movie.id)) || results[0];
                if (match && match.sources) {
                    movie.sources = match.sources;
                    teaser = movie.sources.find(s => 
                        (s.quality && (s.quality.includes('تیزر') || s.quality.toLowerCase().includes('trailer'))) || 
                        (s.url && (s.url.toLowerCase().includes('tizer') || s.url.toLowerCase().includes('trailer')))
                    );
                }
            } catch (e) {}
        }

        // 3. Play teaser if found
        if (teaser && teaser.url && this.nativeVideo) {
            // Forward through /api/stream to guarantee HTTPS and prevent Mixed Content blocks in Chrome
            // The <video> element cannot send an Authorization header, so pass the
            // session token the same way player.js does (when one is available;
            // logged-in cookie sessions still authenticate through the cookie).
            const sessionToken = window.authManager?.sessionToken || '';
            const tokenQuery = sessionToken ? `&token=${encodeURIComponent(sessionToken)}` : '';
            const secureStreamUrl = teaser.url.startsWith('http://')
                ? `/api/stream?url=${encodeURIComponent(teaser.url)}${tokenQuery}`
                : teaser.url;

            this.nativeVideo.style.display = 'block';
            this.nativeVideo.src = secureStreamUrl;
            this.nativeVideo.load();
            this.armErrorTimer();
            this.nativeVideo.play().catch(() => {
                // Autoplay blocked without user gesture
            });

            if (sourceTag) sourceTag.textContent = '🎬 پخش مستقیم با کیفیت اصلی (بدون نیاز به فیلترشکن)';
        } else {
            // No official trailer on server
            if (this.emptyState) {
                this.emptyState.style.display = 'block';
            }
            if (sourceTag) sourceTag.textContent = 'اطلاعات تریلر در دسترس نیست';
        }
    }

    close() {
        this.clearErrorTimer();
        this.currentMovie = null;
        if (this.nativeVideo) {
            this.nativeVideo.pause();
            this.nativeVideo.removeAttribute('src');
            this.nativeVideo.load();
            this.nativeVideo.style.display = 'none';
        }
        this.hideErrorState();
        if (this.emptyState) {
            this.emptyState.style.display = 'none';
        }
        if (this.trailerModal) {
            this.trailerModal.classList.remove('active');
            document.body.classList.remove('modal-open');
        }
    }
}

// Global instance
window.trailerManager = new TrailerManager();
