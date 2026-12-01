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

        // Escape key listener
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && this.trailerModal && this.trailerModal.classList.contains('active')) {
                this.close();
            }
        });
    }

    async open(movie) {
        if (!movie) return;
        this.currentMovie = movie;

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
            this.nativeVideo.src = '';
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
            const secureStreamUrl = teaser.url.startsWith('http://')
                ? `/api/stream?url=${encodeURIComponent(teaser.url)}`
                : teaser.url;

            this.nativeVideo.style.display = 'block';
            this.nativeVideo.src = secureStreamUrl;
            this.nativeVideo.load();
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
        if (this.nativeVideo) {
            this.nativeVideo.pause();
            this.nativeVideo.removeAttribute('src');
            this.nativeVideo.load();
            this.nativeVideo.style.display = 'none';
        }
        if (this.emptyState) {
            this.emptyState.style.display = 'none';
        }
        if (this.trailerModal) {
            this.trailerModal.classList.remove('active');
            document.body.classList.remove('modal-open');
        }
        this.currentMovie = null;
    }
}

// Global instance
window.trailerManager = new TrailerManager();
