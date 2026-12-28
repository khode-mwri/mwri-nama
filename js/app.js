// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * CinemaHub Main Application Controller
 * Handles routing, UI state, rendering, modals, and user lists.
 */

// --- Hero slider source -----------------------------------------------------
// The hero shows the hand-curated «معروف‌ترین‌ها و بولدترین‌ها» titles from
// js/hero-curated.js, resolved against the live catalog. Newest releases are only
// a fallback for the case where the catalog resolves almost nothing from that list.
const HERO_SLIDE_COUNT = 10;
const HERO_MIN_CURATED = 8; // fewer curated matches than this -> newest fallback
const HERO_CACHE_KEY = 'mwri_hero_curated_v';
const HERO_CACHE_TTL_MS = 30 * 60 * 1000;

// Catalog slices the hero reads after the two IMDb-Top-250 pages (4 requests in
// total, all cached for 30 min by js/api.js). Genre ids in this catalog: 19 is
// «علمی-تخیلی» and 20 is «فانتزی»; read by IMDb rating they are what surfaces the
// modern blockbusters the top-250 pages push into their tail — Interstellar,
// Avengers: Endgame, Dune, Star Wars, The Lord of the Rings.
const HERO_EXTRA_SLICES = [
    { type: 'movie', genreId: 19, order: 'imdb' },
    { type: 'movie', genreId: 20, order: 'imdb' }
];

class CinemaApp {
    constructor() {
        this.currentRoute = null;
        this.currentGenreId = 'all';
        this.currentGenreTitle = '';
        this.activeCategory = {
            movies: { id: 'all', title: 'همه فیلم‌ها' },
            series: { id: 'all', title: 'همه سریال‌ها' }
        };
        this.previousGenreId = 'all';
        this.previousGenreTitle = '';
        this.previousScrollY = 0;
        this.currentPageOffset = 0;
        this.currentContentList = [];
        this.selectedMovie = null;
        this.searchDebounceTimer = null;
        this.searchAbortController = null;
        this.currentUserSubtab = 'favorites';
        this.feedDomCache = {
            home: null,
            movies: null,
            series: null
        };
        this.isPreloadingFeeds = false;
        this.isLoadingMore = false;
        this.heroResolving = false;
        // Hero auto-rotate is paused while the hero is off screen / the page is hidden.
        this.heroAutoPlayPaused = false;
        this.heroAutoPlayGuardsBound = false;
        this.heroObserver = null;
        this._heroResizeTimer = null;
        // Measured real-card box for the row skeletons (see measureRowCardGeometry).
        this._rowCardGeometry = null;
        this.authMode = 'login';
        this.signupWithGmail = false;
        this.loginWithOtp = false;
    }

    /**
     * Filter out dummy, test, or promo garbage items
     */
    isJunkItem(item) {
        if (!item) return true;
        // Specifically block upstream app update notifications & junk IDs
        const junkIds = [29625, 34646, 34645];
        if (junkIds.includes(Number(item.id))) return true;

        if (!item.title) return true;

        const titleLower = String(item.title).toLowerCase().trim();
        const descLower = String(item.description || '').toLowerCase();

        // Allow legitimate movie "Open Windows"
        if (titleLower === 'open windows' || titleLower === 'ویندوز باز') {
            return false;
        }

        const junkKeywords = [
            'بروز رسانی',
            'بروزرسانی',
            'نسخه ویندوز',
            'ویندوز',
            'windows update',
            'کانال تلگرام',
            'اپلیکیشن',
            'نرم افزار',
            'نسخه جدید',
            'ملودی باکس',
            'مووی باکس',
            'آموزش زبان',
            'هورتون',
            'پخش زنده',
            'تست سیستم',
            'صوتی',
            'تبلیغ',
            'melodi'
        ];

        for (const kw of junkKeywords) {
            if (titleLower.includes(kw) || descLower.includes(kw)) return true;
        }
        return false;
    }

    cleanItems(items) {
        if (!Array.isArray(items)) return [];
        const seenIds = new Set();
        const seenTitles = new Set();
        return items.filter(item => {
            if (!item || !item.id || this.isJunkItem(item)) return false;
            const idStr = String(item.id).trim();
            if (seenIds.has(idStr)) return false;
            seenIds.add(idStr);

            const cleanTitle = (item.title || '').trim().toLowerCase().replace(/[^a-z0-9\u0600-\u06FF]/g, '');
            if (cleanTitle && seenTitles.has(cleanTitle)) return false;
            if (cleanTitle) seenTitles.add(cleanTitle);

            return true;
        });
    }

    /**
     * Routes external images through the edge proxy.
     *
     * Why: TMDB (`image.tmdb.org`) is filtered inside Iran, so a raw TMDB URL
     * leaves the hero slider with a black background while every poster still
     * loads. Anything the /api/img allow-list accepts must be proxied, not just
     * the content provider's host.
     *
     * Inside the app two extra rules apply (measured against the deployed
     * Worker, 2026-12-09 — see the long comment in js/config.js):
     *
     *   - the result is made ABSOLUTE (`https://mwri.app/api/img?…`). The app's
     *     page origin is `https://localhost`, so a bare `/api/img?…` string only
     *     works while a prototype patch happens to catch it. That patch does not
     *     cover URLs parsed out of innerHTML (every card) and is not guaranteed
     *     to exist for `style.backgroundImage` on every WebView.
     *   - the provider's own host is used DIRECTLY. It answers 200 from Iran
     *     without any attestation, while `/api/img` from the app origin is 403 /
     *     index.html for anything that is not a `fetch()`. Proxying it only cost
     *     a broken image plus one rate-limited request.
     */
    getProxiedImageUrl(url) {
        if (!url || typeof url !== 'string') return 'data:image/svg+xml;charset=utf-8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%22300%22%20height%3D%22450%22%20viewBox%3D%220%200%20300%20450%22%3E%3Crect%20width%3D%22300%22%20height%3D%22450%22%20fill%3D%22%23141724%22%2F%3E%3Cg%20fill%3D%22none%22%20stroke%3D%22%232b3245%22%20stroke-width%3D%226%22%20stroke-linejoin%3D%22round%22%3E%3Crect%20x%3D%22105%22%20y%3D%22150%22%20width%3D%2290%22%20height%3D%2290%22%20rx%3D%2212%22%2F%3E%3Cpath%20d%3D%22M105%20180h90M105%20210h90M135%20150v90M165%20150v90%22%2F%3E%3C%2Fg%3E%3Ctext%20x%3D%22150%22%20y%3D%22300%22%20text-anchor%3D%22middle%22%20fill%3D%22%233d465c%22%20font-family%3D%22sans-serif%22%20font-size%3D%2222%22%3EMwriFlix%3C%2Ftext%3E%3C%2Fsvg%3E';
        if (window.location.protocol.startsWith('file')) return url;
        const PROXIED_IMAGE_HOSTS = /(^|\.)(server-hi-speed-iran\.info|image\.tmdb\.org|tmdb\.org|themoviedb\.org|placehold\.co)$/i;
        const TMDB_HOSTS = /(^|\.)(image\.tmdb\.org|tmdb\.org|themoviedb\.org)$/i;
        try {
            const host = new URL(url, window.location.href).hostname;
            if (PROXIED_IMAGE_HOSTS.test(host)) {
                const native = Boolean(window.mwriImage && window.mwriImage.isNative);
                // The provider host is directly reachable from the phone; only the
                // filtered TMDB artwork really needs the Worker in between.
                if (native && !TMDB_HOSTS.test(host)) return url;
                const path = `/api/img?url=${encodeURIComponent(url)}`;
                return window.mwriImage && typeof window.mwriImage.url === 'function'
                    ? window.mwriImage.url(path)
                    : path;
            }
        } catch (e) {
            return url;
        }
        return url;
    }

    /**
     * Right-size a TMDB backdrop for the screen it will be painted on.
     * `/api/tmdb-backdrop` (and the posters cache) hand out the w1280 master
     * (~150 KB), which is wasteful on a 390px phone whose hero is ~360px wide:
     * w780 covers it even at 2x DPR at roughly half the bytes. Desktop keeps
     * w1280. Any non-TMDB URL (or a URL without the `/t/p/` size segment) is
     * returned untouched.
     */
    pickBackdropUrl(url) {
        if (!url || typeof url !== 'string') return url;
        const narrow = typeof window !== 'undefined' && (window.innerWidth || 0) <= 1024;
        const size = narrow ? 'w780' : 'w1280';
        return url.replace(/\/t\/p\/(?:w\d+|original)\//, `/t/p/${size}/`);
    }

    /**
     * Displayable URL for `url`: in the app a proxied bitmap is fetched through
     * the attested fetch() and comes back as a `blob:` URL, because an <img> or
     * a CSS background cannot send `X-Mwri-App` (see js/config.js). Resolves to
     * '' when the bitmap cannot be obtained, so callers can keep a fallback.
     */
    resolveImageUrl(url) {
        if (!url) return Promise.resolve('');
        const loader = window.mwriImage;
        if (loader && loader.isNative === true && typeof loader.load === 'function') {
            return Promise.resolve(loader.load(url)).then((display) => display || '').catch(() => '');
        }
        return Promise.resolve(url);
    }

    /**
     * Point an <img> at `url` without ever leaving the WebView's torn-image glyph
     * on screen. A failed load tries `fallbackUrl` exactly once, then hides the
     * element (the card/hero keeps its gradient instead of a broken icon).
     */
    setImageSource(imgEl, url, fallbackUrl) {
        if (!imgEl) return;
        const fallback = fallbackUrl ? String(fallbackUrl) : '';
        let triedFallback = false;

        imgEl.onerror = () => {
            const current = imgEl.getAttribute ? (imgEl.getAttribute('src') || '') : '';
            if (!triedFallback && fallback && current !== fallback) {
                triedFallback = true;
                imgEl.src = fallback;
                return;
            }
            imgEl.onerror = null;
            if (imgEl.removeAttribute) imgEl.removeAttribute('src');
            else imgEl.src = '';
            imgEl.style.visibility = 'hidden';
        };

        if (!url) {
            imgEl.onerror = null;
            if (imgEl.removeAttribute) imgEl.removeAttribute('src');
            else imgEl.src = '';
            imgEl.style.visibility = 'hidden';
            return;
        }

        imgEl.style.visibility = '';
        imgEl.src = url;
    }

    /**
     * Paints one image into the two slots the hero/details banner use: the CSS
     * background of `bgEl` and an optional covering <img>. Resolves to the URL
     * that was actually painted ('' when the bitmap failed and nothing changed),
     * so an upgrade attempt can leave the previous backdrop in place.
     */
    setBackdropImage(bgEl, imgEl, url) {
        return this.resolveImageUrl(url)
            .then((display) => {
                if (!display) {
                    if (imgEl) this.setImageSource(imgEl, '');
                    return '';
                }
                if (imgEl) {
                    this.setImageSource(imgEl, display);
                    // .hero-bg-poster starts at opacity:0 and fades in with the bitmap.
                    imgEl.style.opacity = '1';
                }
                if (bgEl) {
                    bgEl.style.backgroundImage = `url('${display}')`;
                    bgEl.style.opacity = '1';
                }
                return display;
            })
            .catch(() => '');
    }

    /**
     * Always display the primary Genre on cards for a clean, professional and unified look
     */
    formatMetaBadge(item) {
        if (!item) return '';

        if (item.genres && Array.isArray(item.genres) && item.genres.length > 0) {
            const g = item.genres[0];
            const title = typeof g === 'string' ? g : (g.title || g.name || '');
            if (title && title.trim()) {
                return title.trim();
            }
        }

        if (item.type === 'serie') {
            return 'سریال';
        }

        return 'سینمایی';
    }

    /**
     * Intelligently extract English (Priority Primary) and Persian (Secondary Subtitle) titles
     */
    getItemTitles(item) {
        if (!item) return { main: '', sub: '', persian: '', english: '', display: '' };

        let rawTitle = (item.title || '').trim();
        let desc = item.description || '';

        // Clean common prefixes
        rawTitle = rawTitle.replace(/^(?:دانلود\s+(?:فیلم|سریال)\s*)+/i, '').trim();

        let persianName = '';
        let englishName = '';

        // 1. Try extracting Persian title from description
        const pMatch = desc.match(/(?:نام پارسی سریال|نام فارسی سریال|نام پارسی فیلم|نام فارسی فیلم|نام فیلم|نام سریال|نام پارسی|نام فارسی)\s*:\s*([^\n\r]+?)(?=\s*(?:ژانر|محصول|امتیاز|سایر عناوین|تاریخ|سال انتشار|رده سنی|زبان|کارگردان|ستارگان|بازیگران|فرمت|کیفیت|حجم|پخش|شبکه|روز پخش|خلاصه|داستان|$))/i);
        if (pMatch && pMatch[1]) {
            persianName = pMatch[1].replace(/^(?:دانلود\s+(?:فیلم|سریال)\s*)+/i, '').trim().replace(/[•|\-,،\s]+$/, '');
        }

        // 2. Try extracting English/Original title from description
        const oMatch = desc.match(/(?:نام اصلی سریال|نام اصلی فیلم|نام اصلی|نام انگلیسی)\s*:\s*([^\n\r]+?)(?=\s*(?:امتیاز|نام پارسی|نام فارسی|نام فیلم|نام سریال|ژانر|سایر عناوین|محصول|$))/i);
        if (oMatch && oMatch[1]) {
            englishName = oMatch[1].trim().replace(/[•|\-,،\s]+$/, '');
        }

        const hasFarsi = (str) => /[\u0600-\u06FF]/.test(str);

        // 3. Handle split title: 'Title1 (Title2)'
        const parenMatch = rawTitle.match(/^([^(]+?)\s*\(([^)]+)\)$/);
        if (parenMatch) {
            const p1 = parenMatch[1].trim();
            const p2 = parenMatch[2].trim();
            if (hasFarsi(p1) && !hasFarsi(p2)) {
                if (!persianName) persianName = p1;
                if (!englishName) englishName = p2;
            } else if (!hasFarsi(p1) && hasFarsi(p2)) {
                if (!persianName) persianName = p2;
                if (!englishName) englishName = p1;
            } else if (!hasFarsi(p1) && !hasFarsi(p2)) {
                if (!englishName) englishName = p1;
            }
        }

        // 4. Handle slash separator: 'Title1 / Title2'
        if (rawTitle.includes(' / ')) {
            const parts = rawTitle.split(' / ');
            for (const p of parts) {
                if (hasFarsi(p) && !persianName) persianName = p.trim();
                if (!hasFarsi(p) && !englishName) englishName = p.trim();
            }
        }

        // 5. Handle hyphen separator: 'Title1 - Title2'
        if (rawTitle.includes(' - ')) {
            const parts = rawTitle.split(' - ');
            for (const p of parts) {
                if (hasFarsi(p) && !persianName) persianName = p.trim();
                if (!hasFarsi(p) && !englishName) englishName = p.trim();
            }
        }

        // Fallbacks
        if (!englishName && !hasFarsi(rawTitle)) {
            englishName = rawTitle;
        }

        if (!persianName && hasFarsi(rawTitle)) {
            persianName = rawTitle;
        }

        // Clean redundant values
        if (persianName && !hasFarsi(persianName) && !englishName) {
            englishName = persianName;
            persianName = '';
        }

        // PERSIAN IS PRIMARY PRIORITY with English as subtitle
        let main = '';
        let sub = '';

        if (persianName && englishName) {
            main = persianName.trim();
            sub = englishName.trim();
        } else if (persianName) {
            main = persianName.trim();
            sub = '';
        } else if (englishName) {
            main = englishName.trim();
            sub = '';
        } else {
            main = rawTitle;
            sub = '';
        }

        return {
            main: main,
            sub: sub,
            persian: persianName || (hasFarsi(rawTitle) ? rawTitle : ''),
            english: englishName || (!hasFarsi(rawTitle) ? rawTitle : ''),
            display: main
        };
    }

    /**
     * Hide splash screen with smooth transition
     */
    hideSplashScreen() {
        const splash = document.getElementById('app-splash-screen');
        if (splash && !splash.classList.contains('hide')) {
            splash.classList.add('hide');
            splash.style.pointerEvents = 'none';
            setTimeout(() => {
                if (splash.parentNode) splash.remove();
            }, 750);
        }
    }

    async init() {
        // The splash is an intro, never a data gate: fade it out on the very first
        // tick so the shell that is already in the document (header + hero + row
        // skeletons) is what the user sees while the feed requests are in flight.
        // hideSplashScreen() is idempotent, so the later calls are harmless.
        this.hideSplashScreen();

        // Invalidate old session cache on version upgrade
        const CURRENT_VERSION = '5.3';
        try {
            if (localStorage.getItem('mwri_app_version') !== CURRENT_VERSION) {
                sessionStorage.clear();
                localStorage.setItem('mwri_app_version', CURRENT_VERSION);
            }
        } catch (e) {}

        // Initialize Trailer Manager
        window.trailerManager.init();

        // Bind DOM Events
        this.bindEvents();

        // Check Auth Status & Update Header UI
        this.updateAuthUI();

        // Safety net: even if something above threw before the first call, the
        // splash must never get stuck.
        setTimeout(() => this.hideSplashScreen(), 700);

        // Paint first, fetch in parallel. This used to await loadGenres() and only
        // then start the home feed, so the splash waited for two serial network
        // round-trips before anything appeared — the slow cold start.
        const genresReady = this.loadGenres().catch(() => {});
        this.hideSplashScreen();

        // Check for Deep-Linked Movie in URL (?movie=...)
        // Check for Deep-Linked Movie or Tab in URL (?m=... or ?tab=...)
        const urlParams = new URLSearchParams(window.location.search);
        const deepMovieId = urlParams.get('m') || urlParams.get('movie');
        const deepTitle = urlParams.get('title');
        const deepType = urlParams.get('type') || 'movie';
        const deepTab = urlParams.get('tab');
        const deepGenre = urlParams.get('genre');

        if (deepTab && deepGenre && this.activeCategory[deepTab]) {
            this.activeCategory[deepTab] = { id: deepGenre, title: '' };
        }

        if (deepMovieId) {
            await this.loadMovieById(deepMovieId, deepTitle, deepType, false);
        } else if (deepTab && ['movies', 'series', 'genres', 'user-lists'].includes(deepTab)) {
            await this.navigate(deepTab, false, deepGenre);
        } else {
            await this.navigate('home', false);
        }

        // The genre strip only decorates the header; never block the feed on it.
        await genresReady;
    }

    /**
     * Bind all global click and input listeners
     */
    bindEvents() {
        // Navigation Buttons (Desktop & Mobile)
        document.querySelectorAll('[data-route]').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.preventDefault();
                const route = btn.dataset.route;
                if (route === this.currentRoute && (route === 'movies' || route === 'series') && this.currentGenreId !== 'all') {
                    this.activeCategory[route] = { id: 'all', title: '' };
                    this.selectGenre('all');
                } else {
                    this.navigate(route);
                }
            });
        });

        // Expandable Search Bar Controls
        const searchWrapper = document.getElementById('header-search-wrapper');
        const searchTriggerBtn = document.getElementById('search-trigger-btn');
        const searchCloseBtn = document.getElementById('search-close-btn');
        const searchInput = document.getElementById('global-search-input');

        this.openSearch = () => {
            if (searchWrapper) {
                searchWrapper.classList.add('active');
                if (searchInput) {
                    setTimeout(() => {
                        searchInput.focus();
                        searchInput.select();
                    }, 60);
                }
            }
        };

        this.closeSearch = (restoreView = true) => {
            if (searchWrapper) {
                searchWrapper.classList.remove('active');
            }
            if (this.searchDebounceTimer) {
                clearTimeout(this.searchDebounceTimer);
                this.searchDebounceTimer = null;
            }
            if (this.searchAbortController) {
                this.searchAbortController.abort();
                this.searchAbortController = null;
            }
            if (searchInput) {
                const hadValue = !!searchInput.value;
                searchInput.value = '';
                if (restoreView && (hadValue || this.currentRoute === 'search')) {
                    this.navigate(this.preSearchRoute || 'home');
                }
            } else if (restoreView && this.currentRoute === 'search') {
                this.navigate(this.preSearchRoute || 'home');
            }
        };

        if (searchTriggerBtn) {
            searchTriggerBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.openSearch();
            });
        }

        if (searchCloseBtn) {
            searchCloseBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.closeSearch(true);
            });
        }

        // Global hotkeys (Ctrl+K or /) & Escape key
        document.addEventListener('keydown', (e) => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
                e.preventDefault();
                this.openSearch();
            } else if (e.key === 'Escape' && searchWrapper?.classList.contains('active')) {
                this.closeSearch(true);
            }
        });

        // Click outside search wrapper to collapse if empty
        document.addEventListener('click', (e) => {
            if (searchWrapper && searchWrapper.classList.contains('active')) {
                if (!searchWrapper.contains(e.target)) {
                    if (searchInput && !searchInput.value.trim()) {
                        this.closeSearch(false);
                    }
                }
            }
        });

        // Search Input: Trigger search ONLY when pressing Enter or clicking magnifying glass
        if (searchInput) {
            const executeSearch = () => {
                const query = searchInput.value.trim();
                if (query.length >= 1) {
                    this.performSearch(query);
                }
            };

            searchInput.addEventListener('input', () => {
                const query = searchInput.value.trim();
                // If user clears input completely, return to previous view
                if (!query) {
                    this.navigate(this.preSearchRoute || 'home');
                }
            });

            searchInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    executeSearch();
                }
            });

            // Click on magnifying glass icon to search immediately
            const searchIconBtn = document.querySelector('.search-expanded-box .search-icon');
            if (searchIconBtn) {
                searchIconBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    executeSearch();
                });
            }
        }

        // Movie Details Page Nav (Back Button)
        const movieBackBtn = document.getElementById('movie-back-btn');
        if (movieBackBtn) {
            movieBackBtn.addEventListener('click', () => this.closeMovieDetails(true));
        }

        // Movie Share Button (Copy direct link)
        const movieShareBtn = document.getElementById('movie-share-btn');
        if (movieShareBtn) {
            movieShareBtn.addEventListener('click', () => {
                if (!this.selectedMovie) return;
                const url = new URL(window.location);
                url.searchParams.set('movie', this.selectedMovie.id);
                if (this.selectedMovie.title) url.searchParams.set('title', this.selectedMovie.title);
                url.searchParams.set('type', this.selectedMovie.type || 'movie');
                navigator.clipboard.writeText(url.toString()).then(() => {
                    this.showToast('لینک مستقیم این صفحه کپی شد!');
                });
            });
        }

        // Related Movies Slider Nav
        const relPrev = document.getElementById('related-prev-btn');
        const relNext = document.getElementById('related-next-btn');
        const relScroller = document.getElementById('movie-related-scroller');
        relPrev?.addEventListener('click', () => relScroller?.scrollBy({ left: 480, behavior: 'smooth' }));
        relNext?.addEventListener('click', () => relScroller?.scrollBy({ left: -480, behavior: 'smooth' }));

        // Browser Popstate (Back / Forward button handling)
        window.addEventListener('popstate', async (e) => {
            // If MX Video Player modal is open:
            // 1. If currently in landscape mode, return to portrait first
            // 2. Otherwise close player and stay on the movie details page
            if (window.mxPlayer && typeof window.mxPlayer.isOpen === 'function' && window.mxPlayer.isOpen()) {
                if (window.mxPlayer.isLandscape) {
                    window.mxPlayer.toggleOrientation(false);
                    return;
                }
                window.mxPlayer.close(false);
                return;
            }

            const params = new URLSearchParams(window.location.search);
            const movieId = params.get('m') || params.get('movie');
            const tab = params.get('tab');
            const genre = params.get('genre');
            if (movieId) {
                if (this.selectedMovie && String(this.selectedMovie.id) === String(movieId)) {
                    return;
                }
                await this.loadMovieById(movieId, params.get('title'), params.get('type') || 'movie', false);
            } else {
                const movieView = document.getElementById('movie-details-view');
                if (movieView && movieView.style.display !== 'none') {
                    this.closeMovieDetails(false);
                    return;
                }
                if (tab && ['movies', 'series', 'genres', 'user-lists'].includes(tab)) {
                    await this.navigate(tab, false, genre);
                } else {
                    await this.navigate('home', false);
                }
            }
        });

        // Hero Buttons & Slider Controls
        const heroPlayBtn = document.getElementById('hero-play-btn');
        if (heroPlayBtn) {
            heroPlayBtn.addEventListener('click', () => {
                if (this.heroMovie) this.openMovieDetails(this.heroMovie);
            });
        }

        const heroTrailerBtn = document.getElementById('hero-trailer-btn');
        if (heroTrailerBtn) {
            heroTrailerBtn.addEventListener('click', () => {
                if (!this.requireAuth('برای تماشای تریلر و محتوای ویدیویی، لطفاً ابتدا وارد حساب خود شوید.')) return;
                if (this.heroMovie) window.trailerManager.open(this.heroMovie);
            });
        }

        // Hero Slider Prev / Next Buttons
        const heroPrevBtn = document.getElementById('hero-prev-btn');
        const heroNextBtn = document.getElementById('hero-next-btn');
        if (heroPrevBtn) {
            heroPrevBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.prevHeroSlide();
                this.startHeroAutoPlay();
            });
        }
        if (heroNextBtn) {
            heroNextBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.nextHeroSlide();
                this.startHeroAutoPlay();
            });
        }

        // Pause hero slider on mouse hover & handle full-card direct click
        const heroBanner = document.getElementById('hero-banner');
        if (heroBanner) {
            heroBanner.addEventListener('mouseenter', () => this.stopHeroAutoPlay());
            heroBanner.addEventListener('mouseleave', () => this.startHeroAutoPlay());
            heroBanner.addEventListener('click', (e) => {
                if (e.target.closest('#hero-trailer-btn, #hero-prev-btn, #hero-next-btn, #hero-dots, .hero-slider-nav-btn, .hero-dot')) {
                    return;
                }
                const movie = (this.heroSlides && this.heroSlides.length > 0)
                    ? this.heroSlides[this.heroCurrentIndex || 0]
                    : this.heroMovie;
                if (movie) {
                    this.openMovieDetails(movie);
                }
            });
        }

        // Drag to scroll on genre strip
        const genreScroller = document.getElementById('genre-scroller');
        if (genreScroller) {
            this.enableDragToScroll(genreScroller);
        }

        // Modal Trailer Button
        const modalTrailerBtn = document.getElementById('modal-trailer-btn');
        if (modalTrailerBtn) {
            modalTrailerBtn.addEventListener('click', () => {
                if (!this.requireAuth('برای پخش تریلر رسمی فیلم، لطفاً ابتدا وارد حساب خود شوید.')) return;
                if (this.selectedMovie) window.trailerManager.open(this.selectedMovie);
            });
        }

        // Poster Trailer Button
        // The click handler is bound by mountDetailTrailerButton(), which also
        // keeps the CTA inside the poster block (it is position:absolute and used
        // to escape to `.movie-page-content` — see style.css).
        this.mountDetailTrailerButton();

        // User 3-List Buttons inside Modal
        ['favorites', 'watched', 'watchLater'].forEach(listKey => {
            const btn = document.getElementById(`btn-${listKey === 'watchLater' ? 'later' : (listKey === 'favorites' ? 'fav' : 'watched')}`);
            if (btn) {
                btn.addEventListener('click', async () => {
                    if (!this.requireAuth('برای افزودن فیلم به لیست‌های اختصاصی، لطفاً ابتدا وارد حساب خود شوید.')) return;
                    if (!this.selectedMovie) return;
                    try {
                        const res = await window.authManager.toggleList(listKey, this.selectedMovie);
                        this.updateModalListButtons(this.selectedMovie.id);
                        this.showToast(res.added ? `به لیست «${this.getListLabel(listKey)}» اضافه شد` : `از لیست «${this.getListLabel(listKey)}» حذف شد`);
                    } catch (err) {
                        this.showToast(err.message);
                    }
                });
            }
        });

        // User Lists Subtab Clicks
        document.querySelectorAll('[data-subtab]').forEach(btn => {
            btn.addEventListener('click', () => {
                document.querySelectorAll('[data-subtab]').forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                this.currentUserSubtab = btn.dataset.subtab;
                this.renderUserList(this.currentUserSubtab);
            });
        });

        // Genre Hub Subtabs (All, Movies, Series)
        document.querySelectorAll('[data-hub-type]').forEach(btn => {
            btn.addEventListener('click', () => {
                this.renderGenresHub(btn.dataset.hubType);
            });
        });

        // Auth Modal Triggers
        const openAuthBtn = document.getElementById('open-auth-btn');
        const closeAuthBtn = document.getElementById('close-auth-modal');
        const authModal = document.getElementById('auth-modal');
        if (openAuthBtn) openAuthBtn.addEventListener('click', () => this.openAuthModal('login'));
        if (closeAuthBtn) closeAuthBtn.addEventListener('click', () => this.closeAuthModal());
        if (authModal) {
            authModal.addEventListener('click', (e) => {
                if (e.target === authModal) this.closeAuthModal();
            });
        }

        // Initialize Visual Security Captcha & Comments
        window.captchaManager?.init();
        window.commentsManager?.init();

        // Auth Tabs Switching (Login vs Signup) & Alternate Toggle Methods
        document.getElementById('tab-login')?.addEventListener('click', () => this.switchAuthMode('login'));
        document.getElementById('tab-signup')?.addEventListener('click', () => this.switchAuthMode('signup'));
        document.getElementById('auth-toggle-gmail-btn')?.addEventListener('click', () => this.toggleSignupMethod());
        document.getElementById('auth-quick-sms-btn')?.addEventListener('click', () => this.toggleLoginMethod());

        // Realtime phone vs email detector
        const authEmailInput = document.getElementById('auth-email');
        if (authEmailInput) {
            authEmailInput.addEventListener('input', () => {
                this.updateAuthIdentifierFeedback();
            });
        }

        // Mobile Virtual Keyboard Focus Auto-Scroll (Keeps active input centered above keyboard)
        document.addEventListener('focusin', (e) => {
            if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT')) {
                const modal = e.target.closest('.modal-backdrop, .modal-card, .mx-player-modal');
                if (modal) {
                    setTimeout(() => {
                        e.target.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    }, 260);
                }
            }
        });

        // Auth Form Submit
        const authForm = document.getElementById('auth-form');
        if (authForm) {
            authForm.addEventListener('submit', async (e) => {
                e.preventDefault();
                await this.handleAuthSubmit();
            });
        }

        // OTP Step Event Listeners
        document.getElementById('auth-verify-otp-btn')?.addEventListener('click', () => this.handleVerifyOtp());
        document.getElementById('auth-resend-otp-btn')?.addEventListener('click', () => this.handleResendOtp());
        document.getElementById('auth-back-to-step1')?.addEventListener('click', () => {
            this.resetOtpStep();
            window.captchaManager?.generate();
        });
        document.getElementById('auth-otp-input')?.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                this.handleVerifyOtp();
            }
        });

        // Forgot Password Listeners
        document.getElementById('auth-forgot-link')?.addEventListener('click', (e) => {
            e.preventDefault();
            this.showForgotStep();
        });
        document.getElementById('forgot-back-to-login')?.addEventListener('click', (e) => {
            e.preventDefault();
            this.hideForgotStep();
        });
        document.getElementById('forgot-back-to-stage1')?.addEventListener('click', (e) => {
            e.preventDefault();
            this.showForgotStage1();
        });
        document.getElementById('forgot-send-form')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            await this.handleForgotSendOtp();
        });
        document.getElementById('forgot-confirm-form')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            await this.handleForgotConfirm();
        });
        document.getElementById('forgot-resend-btn')?.addEventListener('click', async (e) => {
            e.preventDefault();
            await this.handleForgotResendOtp();
        });

        // User Profile & Account Modal
        const userMenuBtn = document.getElementById('user-menu-btn');
        if (userMenuBtn) {
            userMenuBtn.addEventListener('click', () => {
                this.openProfileModal();
            });
        }

        const closeProfileBtn = document.getElementById('close-profile-modal');
        if (closeProfileBtn) {
            closeProfileBtn.addEventListener('click', () => this.closeProfileModal());
        }

        const profileModal = document.getElementById('profile-modal');
        if (profileModal) {
            profileModal.addEventListener('click', (e) => {
                if (e.target === profileModal) this.closeProfileModal();
            });
        }

        const profileLogoutBtn = document.getElementById('profile-logout-btn');
        if (profileLogoutBtn) {
            profileLogoutBtn.addEventListener('click', async () => {
                // logout() now always contacts the server and only resolves true
                // when the session was revoked (cookie cleared). On failure it
                // keeps the user logged in and shows its own error toast.
                const loggedOut = await window.authManager.logout();
                this.closeProfileModal();
                if (!loggedOut) return;
                this.showToast('با موفقیت از حساب کاربری خارج شدید.');
                this.navigate('home');
            });
        }

        const goWatchedBtn = document.getElementById('profile-go-watched');
        if (goWatchedBtn) {
            goWatchedBtn.addEventListener('click', () => {
                this.closeProfileModal();
                this.navigate('user-lists');
                this.switchUserSubtab('watched');
            });
        }

        const goFavBtn = document.getElementById('profile-go-favorites');
        if (goFavBtn) {
            goFavBtn.addEventListener('click', () => {
                this.closeProfileModal();
                this.navigate('user-lists');
                this.switchUserSubtab('favorites');
            });
        }

        // Initialize Account Link & Merge events in profile modal
        this.initProfileLinkEvents();

        // VIP Subscription Modal Triggers
        const buySubBtn = document.getElementById('profile-buy-sub-btn');
        if (buySubBtn) {
            buySubBtn.addEventListener('click', () => {
                this.closeProfileModal();
                this.openSubscriptionModal();
            });
        }

        const closeSubBtn = document.getElementById('close-subscription-modal');
        if (closeSubBtn) {
            closeSubBtn.addEventListener('click', () => this.closeSubscriptionModal());
        }

        const subModal = document.getElementById('subscription-modal');
        if (subModal) {
            subModal.addEventListener('click', (e) => {
                if (e.target === subModal) this.closeSubscriptionModal();
            });
        }

        document.querySelectorAll('.sub-plan-card').forEach(card => {
            card.addEventListener('click', () => {
                this.selectSubscriptionPlan(card.dataset.plan);
            });
        });

        const applyDiscountBtn = document.getElementById('sub-apply-discount-btn');
        if (applyDiscountBtn) {
            applyDiscountBtn.addEventListener('click', () => this.applySubscriptionDiscount());
        }

        const discountInput = document.getElementById('sub-discount-input');
        if (discountInput) {
            discountInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    this.applySubscriptionDiscount();
                }
            });
        }

        const payOnlineBtn = document.getElementById('sub-pay-online-btn');
        if (payOnlineBtn) {
            payOnlineBtn.addEventListener('click', () => this.handleOnlineSubscriptionPayment());
        }

        // Admin Panel Triggers
        const adminPanelBtn = document.getElementById('profile-admin-panel-btn');
        if (adminPanelBtn) {
            adminPanelBtn.addEventListener('click', () => {
                this.closeProfileModal();
                this.openAdminPanel();
            });
        }

        const closeAdminBtn = document.getElementById('close-admin-modal');
        if (closeAdminBtn) {
            closeAdminBtn.addEventListener('click', () => this.closeAdminPanel());
        }

        const adminModal = document.getElementById('admin-modal');
        if (adminModal) {
            adminModal.addEventListener('click', (e) => {
                if (e.target === adminModal) this.closeAdminPanel();
            });
        }

        document.querySelectorAll('[data-admin-tab]').forEach(btn => {
            btn.addEventListener('click', () => {
                this.switchAdminTab(btn.dataset.adminTab);
            });
        });

        const adminUsersRefreshBtn = document.getElementById('admin-users-refresh-btn');
        if (adminUsersRefreshBtn) {
            adminUsersRefreshBtn.addEventListener('click', () => this.loadAdminUsers());
        }

        const adminPaymentsRefreshBtn = document.getElementById('admin-payments-refresh-btn');
        if (adminPaymentsRefreshBtn) {
            adminPaymentsRefreshBtn.addEventListener('click', () => this.loadAdminPayments());
        }

        const adminPaymentSearch = document.getElementById('admin-payment-search');
        if (adminPaymentSearch) {
            adminPaymentSearch.addEventListener('input', (e) => {
                const query = e.target.value.trim().toLowerCase();
                if (!this.adminPaymentsCache) return;
                const filtered = this.adminPaymentsCache.filter(p => 
                    (p.factor_id && p.factor_id.toLowerCase().includes(query)) ||
                    (p.trans_id && p.trans_id.toLowerCase().includes(query)) ||
                    (p.user_name && p.user_name.toLowerCase().includes(query)) ||
                    (p.user_email && p.user_email.toLowerCase().includes(query))
                );
                this.renderAdminPayments(filtered);
            });
        }

        const adminUserSearch = document.getElementById('admin-user-search');
        if (adminUserSearch) {
            adminUserSearch.addEventListener('input', (e) => {
                const query = e.target.value.trim().toLowerCase();
                if (!this.adminUsersCache) return;
                const filtered = this.adminUsersCache.filter(u => 
                    (u.username && u.username.toLowerCase().includes(query)) ||
                    (u.email && u.email.toLowerCase().includes(query)) ||
                    (u.name && u.name.toLowerCase().includes(query))
                );
                this.renderAdminUsers(filtered);
            });
        }

        const adminDiscountForm = document.getElementById('admin-create-discount-form');
        if (adminDiscountForm) {
            adminDiscountForm.addEventListener('submit', (e) => {
                e.preventDefault();
                this.handleAdminCreateDiscount();
            });
        }

        const adminCredentialsForm = document.getElementById('admin-change-credentials-form');
        if (adminCredentialsForm) {
            adminCredentialsForm.addEventListener('submit', (e) => {
                e.preventDefault();
                this.handleAdminChangeCredentials();
            });
        }

        const adminSendTgBtn = document.getElementById('admin-send-telegram-btn');
        if (adminSendTgBtn) {
            adminSendTgBtn.addEventListener('click', () => {
                this.handleAdminSendTelegram();
            });
        }

        const adminSendTgNewsBtn = document.getElementById('admin-send-telegram-news-btn');
        if (adminSendTgNewsBtn) {
            adminSendTgNewsBtn.addEventListener('click', () => {
                this.handleAdminSendTelegramNews();
            });
        }

        const adminSendTgAutopilotBtn = document.getElementById('admin-send-telegram-autopilot-btn');
        if (adminSendTgAutopilotBtn) {
            adminSendTgAutopilotBtn.addEventListener('click', () => {
                this.handleAdminRunTelegramAutopilot();
            });
        }

        // Check for ?admin or ?panel query parameter in URL
        const urlParams = new URLSearchParams(window.location.search);
        if (urlParams.has('admin') || urlParams.has('panel')) {
            setTimeout(() => {
                if (window.authManager.isAdmin()) {
                    this.openAdminPanel();
                } else if (!window.authManager.isLoggedIn()) {
                    this.openAuthModal('login');
                    this.showAuthAlert('برای ورود به پنل مدیریت، لطفاً با حساب کاربری مدیر وارد شوید.', 'error');
                } else {
                    this.showToast('حساب کاربری شما دسترسی مدیریت ندارد.');
                }
            }, 300);
        }

        // Check for ?payment=success or ?payment=failed
        if (urlParams.get('payment') === 'success') {
            setTimeout(() => {
                this.showToast('🎉 پرداخت شما با موفقیت تایید و اشتراک VIP فعال شد!');
                if (window.authManager) window.authManager.syncCloudSession();
            }, 600);
            const cleanUrl = new URL(window.location.href);
            cleanUrl.searchParams.delete('payment');
            cleanUrl.searchParams.delete('t');
            window.history.replaceState({}, document.title, cleanUrl.pathname + (cleanUrl.search ? cleanUrl.search : ''));
        } else if (urlParams.get('payment') === 'failed') {
            setTimeout(() => {
                this.showToast('⚠️ پرداخت در درگاه بانکی ناموفق بود یا لغو گردید.');
            }, 600);
            const cleanUrl = new URL(window.location.href);
            cleanUrl.searchParams.delete('payment');
            window.history.replaceState({}, document.title, cleanUrl.pathname + (cleanUrl.search ? cleanUrl.search : ''));
        }

        // Load More Button
        const loadMoreBtn = document.getElementById('load-more-btn');
        if (loadMoreBtn) {
            loadMoreBtn.addEventListener('click', () => this.loadMoreContent());
        }

        // Infinite Scroll (Auto-load when scrolling near bottom)
        window.addEventListener('scroll', () => {
            const loadMore = document.getElementById('load-more-container');
            if (!loadMore || loadMore.style.display === 'none' || this.isLoadingMore) return;
            const scrollPos = window.innerHeight + window.scrollY;
            const threshold = document.documentElement.offsetHeight - 800;
            if (scrollPos >= threshold) {
                this.loadMoreContent();
            }
        }, { passive: true });

        // Reactive Auth & List listeners
        window.addEventListener('auth:change', () => this.updateAuthUI());
        window.addEventListener('lists:change', () => {
            if (this.currentRoute === 'user-lists') {
                this.renderUserList(this.currentUserSubtab);
            }
            this.updateUserListCounts();
        });

        // Escape Key
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                this.closeDetailsModal();
                this.closeAuthModal();
                this.closeProfileModal();
            }
        });
    }

    /**
     * Route Switcher
     */
    async navigate(route, updateHistory = true, targetGenreId = null) {
        if (this.currentRoute === 'search') {
            const searchInput = document.getElementById('global-search-input');
            if (searchInput) searchInput.value = '';
        }
        if (this.searchDebounceTimer) {
            clearTimeout(this.searchDebounceTimer);
            this.searchDebounceTimer = null;
        }
        if (this.searchAbortController) {
            this.searchAbortController.abort();
            this.searchAbortController = null;
        }

        // Cache currently active feed DOM nodes before switching (only if they contain actual media rows)
        const homeRowsContainer = document.getElementById('home-rows-container');
        if (this.currentRoute && homeRowsContainer && ['home', 'movies', 'series'].includes(this.currentRoute)) {
            const hasRealRows = homeRowsContainer.querySelectorAll('.media-row-section').length > 0;
            // Rows below the first screenful are still skeletons (lazy). Caching
            // them would restore placeholders that nothing is left to fill, so
            // skip the cache in that case; the next visit simply re-renders and
            // paints the already-fetched rows from the API cache at once.
            const hasPendingRows = Boolean(homeRowsContainer.querySelector('[data-row-skeleton]'));
            if (hasRealRows && !hasPendingRows) {
                this.feedDomCache[this.currentRoute] = Array.from(homeRowsContainer.children);
            }
        }

        if (route !== 'search') {
            this.preSearchRoute = route;
        }

        // Hide search scope tabs when navigating
        const scopeTabs = document.getElementById('search-scope-tabs');
        if (scopeTabs) scopeTabs.style.display = 'none';
        const resultsCountBadge = document.getElementById('results-count-badge');
        if (resultsCountBadge) resultsCountBadge.style.display = 'none';

        // Update dynamic search placeholders according to active browsing tab
        const searchInput = document.getElementById('global-search-input');
        const searchTriggerText = document.querySelector('.search-trigger-text');
        if (route === 'movies') {
            this.currentSearchScope = 'movie';
            if (searchInput) searchInput.placeholder = 'جستجو در فیلم‌های سینمایی...';
            if (searchTriggerText) searchTriggerText.textContent = 'جستجو در فیلم‌ها...';
        } else if (route === 'series') {
            this.currentSearchScope = 'serie';
            if (searchInput) searchInput.placeholder = 'جستجو در سریال‌ها...';
            if (searchTriggerText) searchTriggerText.textContent = 'جستجو در سریال‌ها...';
        } else {
            this.currentSearchScope = 'all';
            if (searchInput) searchInput.placeholder = 'جستجوی فیلم، سریال، سال یا بازیگر...';
            if (searchTriggerText) searchTriggerText.textContent = 'جستجو در موری‌فلیکس...';
        }

        this.currentRoute = route;
        this.currentPageOffset = 0;

        // Determine effective genre for this route
        let effectiveGenre = targetGenreId;
        if (effectiveGenre === null && (route === 'movies' || route === 'series')) {
            effectiveGenre = this.activeCategory[route]?.id || 'all';
        }

        // Hide dedicated movie page if active
        const movieView = document.getElementById('movie-details-view');
        if (movieView) movieView.style.display = 'none';

        if (updateHistory) {
            const url = new URL(window.location);
            url.searchParams.delete('m');
            url.searchParams.delete('movie');
            url.searchParams.delete('title');
            url.searchParams.delete('type');
            if (route === 'home') {
                url.searchParams.delete('tab');
                url.searchParams.delete('genre');
            } else {
                url.searchParams.set('tab', route);
                if (effectiveGenre && effectiveGenre !== 'all') {
                    url.searchParams.set('genre', effectiveGenre);
                } else {
                    url.searchParams.delete('genre');
                }
            }
            window.history.pushState({ route, genre: effectiveGenre }, '', url.pathname + (url.search ? url.search : ''));
        }

        const routeTitles = {
            home: 'موری فلیکس | تماشا و دانلود فیلم و سریال',
            movies: 'فیلم‌ها | آرشیو جدیدترین فیلم‌های سینمایی در موری فلیکس',
            series: 'سریال‌ها | تماشا و دانلود جدیدترین سریال‌های روز در موری فلیکس',
            genres: 'ژانرها و دسته‌بندی‌های سینمایی | موری فلیکس',
            'user-lists': 'لیست‌های من | موری فلیکس'
        };
        if (routeTitles[route]) {
            document.title = routeTitles[route];
        }

        // Update Active Nav States
        document.querySelectorAll('[data-route]').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.route === route);
        });

        const browsingArea = document.getElementById('main-browsing-area');
        const userListsView = document.getElementById('user-lists-view');
        const genresView = document.getElementById('genres-view');
        const heroSection = document.getElementById('hero-banner-section');
        const titleEl = document.getElementById('current-section-title');
        const genreFilterSection = document.getElementById('genre-filter-section');
        const contentDisplaySection = document.getElementById('content-display-section');

        if (route === 'user-lists') {
            if (!this.requireAuth('برای مشاهده و مدیریت لیست‌های اختصاصی، لطفاً وارد حساب خود شوید (یا ثبت‌نام کنید).')) {
                return;
            }
            browsingArea.style.display = 'none';
            if (genresView) genresView.style.display = 'none';
            userListsView.classList.add('active');
            this.renderUserList(this.currentUserSubtab);
            return;
        }

        if (route === 'genres') {
            browsingArea.style.display = 'none';
            userListsView.classList.remove('active');
            if (genresView) {
                genresView.style.display = 'block';
                this.renderGenresHub(this.currentGenreHubType || 'all');
            }
            return;
        }

        browsingArea.style.display = 'block';
        userListsView.classList.remove('active');
        if (genresView) genresView.style.display = 'none';

        if (route === 'home') {
            heroSection.style.display = 'block';
            if (genreFilterSection) genreFilterSection.style.display = 'none';
            if (homeRowsContainer) homeRowsContainer.style.display = 'block';
            if (contentDisplaySection) contentDisplaySection.style.display = 'none';
            this.currentGenreId = 'all';

            const hasValidCache = this.feedDomCache.home && this.feedDomCache.home.some(node =>
                node.nodeType === 1 && node.classList && node.classList.contains('media-row-section')
            );
            if (hasValidCache) {
                homeRowsContainer.innerHTML = '';
                this.feedDomCache.home.forEach(child => homeRowsContainer.appendChild(child));
            } else {
                await this.loadHomeFeed();
            }
        } else if (route === 'movies') {
            heroSection.style.display = 'none';
            if (genreFilterSection) genreFilterSection.style.display = 'block';
            this.currentRoute = 'movies';
            this.renderGenreScroller('movie');

            if (effectiveGenre && effectiveGenre !== 'all') {
                const title = this.activeCategory.movies?.title || '';
                await this.selectGenre(effectiveGenre, title, false);
            } else {
                this.currentGenreId = 'all';
                this.activeCategory.movies = { id: 'all', title: 'همه فیلم‌ها' };
                if (homeRowsContainer) homeRowsContainer.style.display = 'block';
                if (contentDisplaySection) contentDisplaySection.style.display = 'none';

                if (this.feedDomCache.movies && this.feedDomCache.movies.length > 0) {
                    homeRowsContainer.innerHTML = '';
                    this.feedDomCache.movies.forEach(child => homeRowsContainer.appendChild(child));
                } else {
                    await this.loadMoviesFeed();
                }
            }
        } else if (route === 'series') {
            heroSection.style.display = 'none';
            if (genreFilterSection) genreFilterSection.style.display = 'block';
            this.currentRoute = 'series';
            this.renderGenreScroller('serie');

            if (effectiveGenre && effectiveGenre !== 'all') {
                const title = this.activeCategory.series?.title || '';
                await this.selectGenre(effectiveGenre, title, false);
            } else {
                this.currentGenreId = 'all';
                this.activeCategory.series = { id: 'all', title: 'همه سریال‌ها' };
                if (homeRowsContainer) homeRowsContainer.style.display = 'block';
                if (contentDisplaySection) contentDisplaySection.style.display = 'none';

                if (this.feedDomCache.series && this.feedDomCache.series.length > 0) {
                    homeRowsContainer.innerHTML = '';
                    this.feedDomCache.series.forEach(child => homeRowsContainer.appendChild(child));
                } else {
                    await this.loadSeriesFeed();
                }
            }
        } else if (route === 'top250') {
            heroSection.style.display = 'none';
            if (genreFilterSection) genreFilterSection.style.display = 'none';
            if (homeRowsContainer) homeRowsContainer.style.display = 'none';
            if (contentDisplaySection) contentDisplaySection.style.display = 'block';

            titleEl.textContent = '250 فیلم برتر تاریخ سینما (IMDb Top 250)';
            await this.loadTop250List();
        }
    }

    getHomeRowConfigs() {
        return [
            {
                id: 'row-latest-movies',
                title: 'جدیدترین فیلم‌های سینمایی',
                icon: '🔥',
                type: 'movie',
                fetcher: () => window.cinemaApi.getLatestMovies(0, 18),
                onMore: () => this.navigate('movies')
            },
            {
                id: 'row-latest-series',
                title: 'جدیدترین سریال‌ها و قسمت‌های جدید',
                icon: '📺',
                type: 'serie',
                fetcher: () => window.cinemaApi.getLatestSeries(0, 18),
                onMore: () => this.navigate('series')
            },
            {
                id: 'row-action',
                title: 'فیلم‌های اکشن و هیجان‌انگیز',
                icon: '💥',
                type: 'movie',
                fetcher: () => window.cinemaApi.getByGenre('movie', 2, 'created', 0, 18),
                onMore: () => this.openCategoryByGenre('movie', 2, 'فیلم‌های اکشن')
            },
            {
                id: 'row-top250',
                title: '250 فیلم برتر تاریخ سینما (IMDb Top 250)',
                icon: '🏆',
                type: 'movie',
                // Same URL as the hero's first Top-250 page (count=30), so the two
                // share one request via the API in-flight cache; the row still shows
                // the first 18 cards like every other home row.
                fetcher: () => Promise.resolve(window.cinemaApi.getTop250(0, 30))
                    .then(list => (Array.isArray(list) ? list.slice(0, 18) : [])),
                onMore: () => this.navigate('top250')
            },
            {
                id: 'row-comedy',
                title: 'فیلم‌های کمدی و خنده‌دار',
                icon: '😂',
                type: 'movie',
                fetcher: () => window.cinemaApi.getByGenre('movie', 13, 'created', 0, 18),
                onMore: () => this.openCategoryByGenre('movie', 13, 'فیلم‌های کمدی')
            },
            {
                id: 'row-scifi',
                title: 'علمی-تخیلی و ماورایی',
                icon: '🚀',
                type: 'movie',
                fetcher: () => window.cinemaApi.getByGenre('movie', 19, 'created', 0, 18),
                onMore: () => this.openCategoryByGenre('movie', 19, 'فیلم‌های علمی‌تخیلی')
            },
            {
                id: 'row-horror',
                title: 'فیلم‌های ترسناک و مهیج',
                icon: '👻',
                type: 'movie',
                fetcher: () => window.cinemaApi.getByGenre('movie', 1, 'created', 0, 18),
                onMore: () => this.openCategoryByGenre('movie', 1, 'فیلم‌های ترسناک')
            },
            {
                id: 'row-drama',
                title: 'فیلم‌های درام و تأثیرگذار',
                icon: '🎭',
                type: 'movie',
                fetcher: () => window.cinemaApi.getByGenre('movie', 10, 'created', 0, 18),
                onMore: () => this.openCategoryByGenre('movie', 10, 'فیلم‌های درام')
            },
            {
                id: 'row-animation',
                title: 'دنیای انیمیشن و کارتون',
                icon: '🎨',
                type: 'movie',
                fetcher: () => window.cinemaApi.getByGenre('movie', 3, 'created', 0, 18),
                onMore: () => this.openCategoryByGenre('movie', 3, 'انیمیشن و کارتون')
            }
        ];
    }

    getMoviesRowConfigs() {
        return [
            {
                id: 'row-movies-latest',
                title: 'جدیدترین فیلم‌های سینمایی',
                icon: '🔥',
                type: 'movie',
                fetcher: () => window.cinemaApi.getLatestMovies(0, 18),
                onMore: () => this.selectGenre('all', 'جدیدترین فیلم‌ها')
            },
            {
                id: 'row-movies-action',
                title: 'فیلم‌های اکشن و هیجان‌انگیز',
                icon: '💥',
                type: 'movie',
                fetcher: () => window.cinemaApi.getByGenre('movie', 2, 'created', 0, 18),
                onMore: () => this.selectGenre(2, 'اکشن')
            },
            {
                id: 'row-movies-comedy',
                title: 'فیلم‌های کمدی و خنده‌دار',
                icon: '😂',
                type: 'movie',
                fetcher: () => window.cinemaApi.getByGenre('movie', 13, 'created', 0, 18),
                onMore: () => this.selectGenre(13, 'کمدی')
            },
            {
                id: 'row-movies-scifi',
                title: 'فیلم‌های علمی-تخیلی و فانتزی',
                icon: '🚀',
                type: 'movie',
                fetcher: () => window.cinemaApi.getByGenre('movie', 19, 'created', 0, 18),
                onMore: () => this.selectGenre(19, 'علمی تخیلی')
            },
            {
                id: 'row-movies-horror',
                title: 'فیلم‌های ترسناک و رازآلود',
                icon: '👻',
                type: 'movie',
                fetcher: () => window.cinemaApi.getByGenre('movie', 1, 'created', 0, 18),
                onMore: () => this.selectGenre(1, 'ترسناک')
            },
            {
                id: 'row-movies-drama',
                title: 'فیلم‌های درام و اجتماعی',
                icon: '🎭',
                type: 'movie',
                fetcher: () => window.cinemaApi.getByGenre('movie', 10, 'created', 0, 18),
                onMore: () => this.selectGenre(10, 'درام')
            },
            {
                id: 'row-movies-animation',
                title: 'دنیای انیمیشن و کارتون',
                icon: '🎨',
                type: 'movie',
                fetcher: () => window.cinemaApi.getByGenre('movie', 3, 'created', 0, 18),
                onMore: () => this.selectGenre(3, 'انیمیشن')
            },
            {
                id: 'row-movies-top250',
                title: '250 فیلم برتر تاریخ سینما (IMDb Top 250)',
                icon: '🏆',
                type: 'movie',
                fetcher: () => Promise.resolve(window.cinemaApi.getTop250(0, 30))
                    .then(list => (Array.isArray(list) ? list.slice(0, 18) : [])),
                onMore: () => this.selectGenre(32, '250 فیلم برتر')
            }
        ];
    }

    getSeriesRowConfigs() {
        return [
            {
                id: 'row-series-latest',
                title: 'جدیدترین سریال‌ها و قسمت‌های تازه',
                icon: '📺',
                type: 'serie',
                fetcher: () => window.cinemaApi.getLatestSeries(0, 18),
                onMore: () => this.selectGenre('all', 'جدیدترین سریال‌ها')
            },
            {
                id: 'row-series-updated',
                title: 'سریال‌های به‌روز شده و پرطرفدار',
                icon: '🔥',
                type: 'serie',
                fetcher: () => window.cinemaApi.getByGenre('serie', 31, 'created', 0, 18),
                onMore: () => this.selectGenre(31, 'سریال‌های به‌روز شده')
            },
            {
                id: 'row-series-drama',
                title: 'سریال‌های درام و معمایی',
                icon: '🎭',
                type: 'serie',
                fetcher: () => window.cinemaApi.getByGenre('serie', 10, 'created', 0, 18),
                onMore: () => this.selectGenre(10, 'درام')
            },
            {
                id: 'row-series-action',
                title: 'سریال‌های اکشن و هیجان‌انگیز',
                icon: '💥',
                type: 'serie',
                fetcher: () => window.cinemaApi.getByGenre('serie', 2, 'created', 0, 18),
                onMore: () => this.selectGenre(2, 'اکشن')
            },
            {
                id: 'row-series-korean',
                title: 'سریال‌های کره‌ای و شرق آسیا',
                icon: '🇰🇷',
                type: 'serie',
                fetcher: () => window.cinemaApi.getByGenre('serie', 36, 'created', 0, 18),
                onMore: () => this.selectGenre(36, 'کره‌ای')
            },
            {
                id: 'row-series-comedy',
                title: 'سریال‌های کمدی و طنز',
                icon: '😂',
                type: 'serie',
                fetcher: () => window.cinemaApi.getByGenre('serie', 13, 'created', 0, 18),
                onMore: () => this.selectGenre(13, 'کمدی')
            },
            {
                id: 'row-series-scifi',
                title: 'سریال‌های ماورایی و رازآلود',
                icon: '🛸',
                type: 'serie',
                fetcher: () => window.cinemaApi.getByGenre('serie', 19, 'created', 0, 18),
                onMore: () => this.selectGenre(19, 'علمی تخیلی')
            },
            {
                id: 'row-series-top',
                title: '250 سریال برتر تاریخ (Top Series)',
                icon: '🏆',
                type: 'serie',
                fetcher: () => window.cinemaApi.getByGenre('serie', 27, 'imdb', 0, 18),
                onMore: () => this.selectGenre(27, '250 سریال برتر')
            }
        ];
    }

    /**
     * Preload all other feeds in background right after Home loads
     *
     * Deliberately NO LONGER called from renderCategoryRows(): fetching the full
     * movies + series row sets (16 more /api/proxy requests) on the first home
     * load tripled the cold fan-out and queued behind the concurrency limiter,
     * delaying the rows the user can actually see. Feeds now render on demand
     * with skeletons + lazy rows; the API cache keeps tab switches fast.
     */
    async preloadBackgroundFeeds() {
        if (this.isPreloadingFeeds) return;
        this.isPreloadingFeeds = true;

        // Fetch genres if not yet cached
        window.cinemaApi.getAllGenres().catch(() => {});

        setTimeout(async () => {
            try {
                if (!this.feedDomCache.movies) {
                    const offscreen = document.createElement('div');
                    await this.renderCategoryRows(offscreen, this.getMoviesRowConfigs(), false);
                    this.feedDomCache.movies = Array.from(offscreen.children);
                }
            } catch (e) {}

            try {
                if (!this.feedDomCache.series) {
                    const offscreen = document.createElement('div');
                    await this.renderCategoryRows(offscreen, this.getSeriesRowConfigs(), false);
                    this.feedDomCache.series = Array.from(offscreen.children);
                }
            } catch (e) {}
        }, 150);
    }

    /**
     * Load Home Feed with Categorized Horizontal Rows (Netflix & Filimo Style)
     */
    async loadHomeFeed() {
        const homeRowsContainer = document.getElementById('home-rows-container');
        if (!homeRowsContainer) return;

        // If skeletons are not already in container and no media rows exist, show clean loading placeholder
        if (!homeRowsContainer.querySelector('.home-row-skeleton') && !homeRowsContainer.querySelector('.media-row-section')) {
            homeRowsContainer.innerHTML = `
                <div style="text-align: center; padding: 3rem; color: var(--text-secondary);">
                    در حال بارگذاری ردیف‌های دسته‌بندی فیلم و سریال...
                </div>
            `;
        }

        await this.renderCategoryRows(homeRowsContainer, this.getHomeRowConfigs(), true);
    }

    /**
     * Load Movies Feed Categorized by Genre
     */
    async loadMoviesFeed() {
        const homeRowsContainer = document.getElementById('home-rows-container');
        if (!homeRowsContainer) return;

        homeRowsContainer.innerHTML = `
            <div style="text-align: center; padding: 3rem; color: var(--text-secondary);">
                در حال بارگذاری ژانرهای فیلم سینمایی...
            </div>
        `;

        await this.renderCategoryRows(homeRowsContainer, this.getMoviesRowConfigs(), false);
    }

    /**
     * Load Series Feed Categorized by Genre
     */
    async loadSeriesFeed() {
        const homeRowsContainer = document.getElementById('home-rows-container');
        if (!homeRowsContainer) return;

        homeRowsContainer.innerHTML = `
            <div style="text-align: center; padding: 3rem; color: var(--text-secondary);">
                در حال بارگذاری ژانرهای سریال...
            </div>
        `;

        await this.renderCategoryRows(homeRowsContainer, this.getSeriesRowConfigs(), false);
    }

    /**
     * Reusable Category Rows Renderer
     */
    async renderCategoryRows(container, rowConfigs, isHome = false) {
        try {
            const totalRows = rowConfigs.length;
            // Only the first screenful is requested eagerly. Every other row keeps
            // its skeleton until that skeleton approaches the viewport, so a cold
            // home load no longer fires all 9 row requests (plus the 16 background
            // preload requests) before the first row has even painted.
            const eagerCount = Math.min(3, totalRows);

            // Hero banner: curated «most famous» titles (newest releases only as a
            // fallback). Row 0 is the newest-movies feed; it is fetched once here
            // and reused below so the hero does not add a request of its own.
            const latestMovies = isHome && rowConfigs[0] ? rowConfigs[0].fetcher().catch(() => []) : null;
            if (latestMovies) {
                this.initCuratedHero(() => latestMovies);
            }

            // Progressive rendering: the placeholder is replaced immediately and each
            // row paints as its own request settles. Awaiting Promise.all() here is what
            // left the screen on «در حال بارگذاری…» for up to ~27 s on a filtered link.
            const currentHeight = container.offsetHeight;
            if (currentHeight > 0) {
                container.style.minHeight = `${currentHeight}px`;
            }

            // A new render supersedes any lazy rows still pending from the previous
            // feed: stale fetches must not paint into the new DOM.
            container._rowRenderToken = (container._rowRenderToken || 0) + 1;
            const renderToken = container._rowRenderToken;
            if (container._rowObserver) {
                try { container._rowObserver.disconnect(); } catch (e) {}
                container._rowObserver = null;
            }

            // Skeletons for every row (not just the eager ones), so the page has its
            // full shape immediately and the lazy rows have a section to observe.
            container.innerHTML = this.buildRowSkeletons(rowConfigs);

            const paintRow = (index, rawItems) => {
                if (container._rowRenderToken !== renderToken) return;
                const config = rowConfigs[index];
                if (!config) return;
                const items = this.cleanItems(rawItems || [])
                    .map(item => ({ ...item, type: config.type || 'movie' }));
                const skeleton = container.querySelector(`[data-row-skeleton="${index}"]`);
                if (items.length === 0) {
                    // Never leave a placeholder shimmering forever for a row that
                    // resolved to nothing (empty or failed request).
                    if (skeleton) skeleton.remove();
                    return;
                }
                const row = this.renderMediaRowNode(config, items);
                if (!row) return;
                if (skeleton) {
                    skeleton.replaceWith(row);
                } else {
                    container.appendChild(row);
                }
            };

            const requested = new Set();
            const loadRow = (index, preloaded) => {
                if (requested.has(index)) return;
                const config = rowConfigs[index];
                if (!config) return;
                requested.add(index);
                const promise = preloaded || config.fetcher();
                // One slow request must never hide the rows that are already ready.
                Promise.resolve(promise)
                    .then(raw => paintRow(index, raw))
                    .catch(err => console.warn('Row fetch failed:', config.title, err));
            };

            for (let i = 0; i < eagerCount; i++) {
                loadRow(i, (i === 0 && latestMovies) ? latestMovies : null);
            }

            // Smoothly release explicit pixel min-height to CSS
            requestAnimationFrame(() => {
                if (container._rowRenderToken === renderToken) container.style.minHeight = '';
            });

            if (isHome) {
                this.hideSplashScreen();
            }

            if (totalRows > eagerCount) {
                const IO = (typeof window !== 'undefined' && typeof window.IntersectionObserver === 'function')
                    ? window.IntersectionObserver
                    : null;
                if (IO) {
                    try {
                        // Start a row about one screen early so its cards are painted
                        // by the time the user scrolls to it.
                        const rootMargin = `${Math.round((window.innerHeight || 800) * 0.9)}px 0px`;
                        const observer = new IO((entries) => {
                            if (container._rowRenderToken !== renderToken) {
                                try { observer.disconnect(); } catch (e) {}
                                return;
                            }
                            for (const entry of entries) {
                                if (!entry.isIntersecting) continue;
                                const target = entry.target;
                                const idx = parseInt(
                                    target && target.getAttribute ? target.getAttribute('data-row-lazy') : '',
                                    10
                                );
                                try { observer.unobserve(target); } catch (e) {}
                                if (!isNaN(idx)) loadRow(idx);
                            }
                        }, { root: null, rootMargin, threshold: 0 });
                        container._rowObserver = observer;
                        for (let i = eagerCount; i < totalRows; i++) {
                            const skeleton = container.querySelector(`[data-row-skeleton="${i}"]`);
                            if (!skeleton) {
                                // No placeholder to observe (should not happen): fetch now
                                // rather than leave a hole.
                                loadRow(i);
                                continue;
                            }
                            skeleton.setAttribute('data-row-lazy', String(i));
                            observer.observe(skeleton);
                        }
                    } catch (e) {
                        for (let i = eagerCount; i < totalRows; i++) loadRow(i);
                    }
                } else {
                    // No IntersectionObserver (old WebView / test harness): fall back
                    // to the previous eager behaviour. The concurrency limiter in
                    // js/api.js still keeps the fan-out bounded.
                    for (let i = eagerCount; i < totalRows; i++) loadRow(i);
                }
            }
        } catch (error) {
            console.error('Failed to load home feed rows:', error);
            this.hideSplashScreen();
            container.innerHTML = '<div style="text-align:center; padding: 2rem; color: var(--text-secondary);">خطا در دریافت ردیف‌ها. لطفاً صفحه را تازه‌سازی کنید.</div>';
        }
    }

    /**
     * Lightweight placeholders shown while the first rows are still in flight, so a
     * slow (or blocked) request never leaves the screen on a «loading» line.
     *
     * Geometry matches a real row so swapping skeleton → row moves nothing (the
     * mobile audit measured 265px placeholders against 330px real cards, which is
     * where the hero/row layout shift came from):
     *   - the header reuses the real .media-row-header/.media-row-title markup
     *     with the real title text kept transparent over its shimmer, and an
     *     invisible copy of the «مشاهده همه» button, so wrapping and the button's
     *     36px tap-target give exactly the height a real header takes;
     *   - each card gets the measured real-card width/height as inline styles
     *     (measureRowCardGeometry), with a poster block and three body lines drawn
     *     inside that box. Nothing here depends on new CSS: style.css is owned by
     *     another change in flight.
     */
    buildRowSkeletons(rowConfigs) {
        const configs = Array.isArray(rowConfigs)
            ? rowConfigs
            : new Array(Math.max(0, Number(rowConfigs) || 0)).fill(null);
        const geom = this.measureRowCardGeometry();
        const mobile = typeof window !== 'undefined' && (window.innerWidth || 0) <= 768;
        const cardWidth = geom ? geom.width : (mobile ? 140 : 175);
        const cardHeight = geom ? geom.height : (mobile ? 313 : 362);
        const posterHeight = Math.max(0, Math.round((cardWidth - 2) * 1.5));
        const bodyHeight = Math.max(0, cardHeight - 2 - posterHeight);
        const titleLine = Math.max(9, Math.min(18, Math.round(bodyHeight * 0.16)));
        const subLine = Math.max(7, Math.round(titleLine * 0.72));
        const cardStyle = `flex:0 0 ${cardWidth}px;width:${cardWidth}px;min-width:${cardWidth}px;max-width:${cardWidth}px;` +
            `height:${cardHeight}px;aspect-ratio:auto;display:flex;flex-direction:column;overflow:hidden;` +
            'border-radius:var(--radius-md);border:1px solid var(--border-glass);background:var(--bg-surface);animation:none;';
        const posterStyle = `height:${posterHeight}px;width:100%;flex:0 0 auto;border-radius:0;`;
        const lineStyle = (h, width, margin) => `height:${h}px;width:${width};margin:${margin};flex:0 0 auto;border-radius:6px;`;

        let html = '';
        for (let i = 0; i < configs.length; i++) {
            const config = configs[i] || {};
            const title = this.escapeSkeletonText(config.title || '');
            const icon = config.icon || '🎬';
            let cards = '';
            for (let c = 0; c < 5; c++) {
                cards += `<div class="card-skeleton row-skeleton-card" aria-hidden="true" style="${cardStyle}">` +
                    `<div class="skeleton-line" style="${posterStyle}"></div>` +
                    `<div class="skeleton-line" style="${lineStyle(titleLine, '68%', '14px 14px 0')}"></div>` +
                    `<div class="skeleton-line" style="${lineStyle(subLine, '44%', '8px 14px 0')}"></div>` +
                    `<div class="skeleton-line" style="${lineStyle(subLine, '84%', 'auto 14px 14px')}"></div>` +
                    '</div>';
            }
            // The hidden title shimmer sits in the same flex slot the real title
            // text occupies; transparent text keeps the exact line wrapping.
            const titleShimmer = title
                ? `<span class="skeleton-line skeleton-title" style="display:inline-block;width:auto;max-width:100%;min-width:0;height:auto;color:transparent;user-select:none;-webkit-user-select:none;">${title}</span>`
                : '<span class="skeleton-line skeleton-title" style="display:inline-block;width:200px;height:1.1em;flex:0 0 auto;"></span>';
            html += `<section class="media-row-section" data-row-skeleton="${i}" aria-hidden="true">` +
                '<div class="media-row-header">' +
                    '<div class="media-row-title-wrap">' +
                        `<h2 class="media-row-title"><span class="media-row-icon">${icon}</span>${titleShimmer}</h2>` +
                    '</div>' +
                    // Same button as the real header, invisible: it reserves the exact
                    // width (title wrapping) and 36px tap-target height.
                    '<button class="media-row-more-btn" type="button" tabindex="-1" disabled aria-hidden="true" style="visibility:hidden;">' +
                        '<span>مشاهده همه</span>' +
                        '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M15.41 16.59L10.83 12l4.58-4.59L14 6l-6 6 6 6 1.41-1.41z"/></svg>' +
                    '</button>' +
                '</div>' +
                `<div class="media-row-slider-wrapper"><div class="media-row-scroller">${cards}</div></div>` +
                '</section>';
        }
        return html;
    }

    escapeSkeletonText(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
    }

    /**
     * Measure the real card box for the current viewport by laying out one probe
     * card (with the one-line subtitle nearly every row carries, i.e. the tallest
     * shape a flex row aligns to) off-screen in a real .media-row-scroller. The
     * result is cached per viewport width, so it costs one hidden layout per
     * breakpoint and the skeletons follow whatever style.css says the cards are.
     */
    measureRowCardGeometry() {
        const key = String((typeof window !== 'undefined' && window.innerWidth) || 0);
        if (this._rowCardGeometry && this._rowCardGeometry.key === key) return this._rowCardGeometry;
        let geometry = null;
        try {
            if (typeof document.createElement === 'function' && document.body && typeof this.createCardElement === 'function') {
                const probeScroller = document.createElement('div');
                probeScroller.className = 'media-row-scroller';
                probeScroller.setAttribute('aria-hidden', 'true');
                probeScroller.style.cssText = 'position:absolute;left:-9999px;top:0;width:100%;visibility:hidden;pointer-events:none;';
                const probeCard = this.createCardElement({
                    id: 'row-skeleton-probe',
                    title: 'Sample',
                    type: 'movie',
                    year: '2010',
                    imdb: '8.8',
                    genres: ['Drama'],
                    image: ''
                }, 0, false);
                // Mirror the subtitle straight into the probe's card body instead of
                // relying on title parsing: real rows almost always render one.
                try {
                    const probeBody = typeof probeCard.querySelector === 'function'
                        ? probeCard.querySelector('.card-body')
                        : null;
                    if (probeBody) {
                        const sub = document.createElement('div');
                        sub.className = 'card-subtitle-fa';
                        sub.setAttribute('dir', 'ltr');
                        sub.textContent = 'Sample Title';
                        const meta = probeBody.querySelector('.card-meta');
                        if (meta && meta.parentNode === probeBody) probeBody.insertBefore(sub, meta);
                        else probeBody.appendChild(sub);
                    }
                } catch (e) {}
                probeScroller.appendChild(probeCard);
                document.body.appendChild(probeScroller);
                let width = 0;
                let height = 0;
                if (typeof probeCard.getBoundingClientRect === 'function') {
                    const rect = probeCard.getBoundingClientRect();
                    if (rect) {
                        width = Math.round(rect.width || 0);
                        height = Math.round(rect.height || 0);
                    }
                }
                if (!width) width = Math.round(probeCard.offsetWidth || 0);
                if (!height) height = Math.round(probeCard.offsetHeight || 0);
                if (probeScroller.parentNode) probeScroller.parentNode.removeChild(probeScroller);
                if (width > 0 && height > 0) geometry = { key, width, height };
            }
        } catch (e) {
            geometry = null;
        }
        if (geometry) this._rowCardGeometry = geometry;
        return geometry;
    }

    /**
     * Build a row section node without inserting it, so a caller can swap it in place
     * of that row's skeleton once the data arrives.
     */
    renderMediaRowNode(config, items) {
        const rowSection = document.createElement('section');
        rowSection.className = 'media-row-section';
        rowSection.id = config.id;

        rowSection.innerHTML = `
            <div class="media-row-header">
                <div class="media-row-title-wrap">
                    <h2 class="media-row-title">
                        <span class="media-row-icon">${config.icon || '🎬'}</span>
                        ${config.title}
                    </h2>
                </div>
                <button class="media-row-more-btn">
                    <span>مشاهده همه</span>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M15.41 16.59L10.83 12l4.58-4.59L14 6l-6 6 6 6 1.41-1.41z"/></svg>
                </button>
            </div>
            <div class="media-row-slider-wrapper">
                <button class="row-nav-btn prev" aria-label="اسکرول به راست">
                    <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M8.59 16.59L13.17 12 8.59 7.41 10 6l6 6-6 6-1.41-1.41z"/></svg>
                </button>
                <div class="media-row-scroller"></div>
                <button class="row-nav-btn next" aria-label="اسکرول به چپ">
                    <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M15.41 16.59L10.83 12l4.58-4.59L14 6l-6 6 6 6 1.41-1.41z"/></svg>
                </button>
            </div>
        `;

        const scroller = rowSection.querySelector('.media-row-scroller');
        const prevBtn = rowSection.querySelector('.row-nav-btn.prev');
        const nextBtn = rowSection.querySelector('.row-nav-btn.next');
        const moreBtn = rowSection.querySelector('.media-row-more-btn');

        // Append movie cards horizontally (first 3 cards in top row have eager priority)
        const isPriorityRow = config.id === 'row-home-latest' || config.id === 'row-movies-latest' || config.id === 'row-series-latest';
        items.forEach((item, idx) => {
            scroller.appendChild(this.createCardElement(item, idx, isPriorityRow));
        });

        // Enable Drag-to-Scroll on this row
        this.enableDragToScroll(scroller);

        // Scroll Handlers (In RTL, scrolling is inverted)
        prevBtn.addEventListener('click', () => {
            scroller.scrollBy({ left: 480, behavior: 'smooth' });
        });
        nextBtn.addEventListener('click', () => {
            scroller.scrollBy({ left: -480, behavior: 'smooth' });
        });

        // "View All" Handler
        moreBtn.addEventListener('click', () => {
            if (config.onMore) config.onMore();
        });

        return rowSection;
    }

    /** Backwards-compatible wrapper: build the row and append it. */
    renderMediaRow(container, config, items) {
        const rowSection = this.renderMediaRowNode(config, items);
        if (rowSection) container.appendChild(rowSection);
    }

    /**
     * Switch to Category Grid View when clicking "View All" on a genre row
     */
    async openCategoryByGenre(type, genreId, title) {
        this.currentRoute = type === 'serie' ? 'series' : 'movies';
        document.querySelectorAll('[data-route]').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.route === this.currentRoute);
        });
        const genreFilterSection = document.getElementById('genre-filter-section');
        if (genreFilterSection) genreFilterSection.style.display = 'block';
        this.renderGenreScroller(type);
        await this.selectGenre(genreId, title);
    }

    /**
     * Hero slider data source: the curated «معروف‌ترین‌ها و بولدترین‌ها» list.
     *
     * Why: the hero used to be whatever `getLatestMovies` returned, i.e. today's
     * newest upload — usually a title nobody has heard of. The hand-written list in
     * js/hero-curated.js is resolved against the live catalog instead, so slide 1
     * is a film the audience actually searches for.
     *
     * The methods below keep that resolution cheap and safe:
     *   heroCacheKey/getCachedHeroSlides/storeHeroSlides — 30-minute session cache
     *   filterHeroSlides      — structural validation (poster, id, no duplicates)
     *   resolveCuratedHeroSlides — catalog pages -> curated order, with fallback
     *   initCuratedHero       — boots the existing slider once
     */
    heroCacheKey() {
        const version = (window.MwriHeroCurated && window.MwriHeroCurated.CACHE_VERSION) || 1;
        return `${HERO_CACHE_KEY}${version}`;
    }

    /**
     * Shape check for hero slides (curated matches and cache alike): real id,
     * a title, a poster, no duplicates, at most HERO_SLIDE_COUNT.
     *
     * Deliberately not cleanItems(): that one also runs isJunkItem(), whose
     * keyword heuristic misfires on real films — The Matrix is dropped because its
     * synopsis happens to contain «نرم افزار». Hand-picked titles only need the
     * structural checks.
     */
    filterHeroSlides(items) {
        if (!Array.isArray(items)) return [];
        const seenIds = new Set();
        const seenTitles = new Set();
        const slides = [];
        for (const item of items) {
            if (!item || !item.id || !item.title) continue;
            if (!item.image && !item.cover) continue;
            const id = String(item.id);
            const titleKey = String(item.title).trim().toLowerCase().replace(/[^a-z0-9\u0600-\u06FF]/g, '');
            if (seenIds.has(id) || (titleKey && seenTitles.has(titleKey))) continue;
            seenIds.add(id);
            if (titleKey) seenTitles.add(titleKey);
            slides.push(item);
            if (slides.length >= HERO_SLIDE_COUNT) break;
        }
        return slides;
    }

    getCachedHeroSlides() {
        try {
            const raw = sessionStorage.getItem(this.heroCacheKey());
            if (!raw) return null;
            const cached = JSON.parse(raw);
            if (!cached || !Array.isArray(cached.items)) return null;
            if (!(Date.now() - (cached.timestamp || 0) < HERO_CACHE_TTL_MS)) return null;
            // Re-validate: the cache may have been written by an older build.
            const items = this.filterHeroSlides(cached.items);
            return items.length > 0 ? items : null;
        } catch (e) {
            return null;
        }
    }

    storeHeroSlides(slides) {
        try {
            sessionStorage.setItem(this.heroCacheKey(), JSON.stringify({
                timestamp: Date.now(),
                items: slides
            }));
        } catch (e) {
            // Storage disabled or over quota: the slider still works, it just
            // re-resolves on the next view.
        }
    }

    /**
     * Resolves the curated hero list against the live catalog.
     *
     * Fetch budget for one resolution: four catalog pages, all of them cached for
     * 30 minutes by js/api.js — `getTop250(0)`, `getTop250(1)` and the two
     * HERO_EXTRA_SLICES genre pages. The newest page is *not* fetched here: it is
     * the home feed's own row 0, and it is only read when the curated list resolves
     * fewer than HERO_MIN_CURATED slides (an adequate curated list is never padded
     * with newest releases).
     *
     * @param {Function} getFallback lazy resolver for the newest movies; only
     *        called when the curated list yields fewer than HERO_MIN_CURATED slides
     * @returns {Promise<Array>} hero slides in curated order (never duplicated)
     */
    async resolveCuratedHeroSlides(getFallback) {
        const cached = this.getCachedHeroSlides();
        if (cached) return cached;

        let slides = [];
        const curated = window.MwriHeroCurated;

        if (curated && typeof curated.resolve === 'function' && window.cinemaApi) {
            try {
                const api = window.cinemaApi;
                const requests = [
                    api.getTop250(0, 30),
                    api.getTop250(1, 30)
                ].concat(HERO_EXTRA_SLICES.map(slice => api.getByGenre(slice.type, slice.genreId, slice.order, 0, 30)));
                const pages = await Promise.all(requests);

                const catalogItems = [];
                for (const page of pages) {
                    if (Array.isArray(page)) catalogItems.push(...page);
                }
                slides = this.filterHeroSlides(curated.resolve(catalogItems));
            } catch (e) {
                console.warn('Curated hero list could not be resolved:', e);
                slides = [];
            }
        }

        if (slides.length < HERO_MIN_CURATED && typeof getFallback === 'function') {
            const fallbackItems = await Promise.resolve()
                .then(getFallback)
                .then(items => this.cleanItems(items || []))
                .catch(() => []);
            const seenIds = new Set(slides.map(item => String(item.id)));
            for (const item of fallbackItems) {
                if (slides.length >= HERO_SLIDE_COUNT) break;
                if (seenIds.has(String(item.id))) continue;
                seenIds.add(String(item.id));
                slides.push(item);
            }
        }

        if (slides.length > 0) this.storeHeroSlides(slides);
        return slides;
    }

    /**
     * Boots the hero slider from the curated list.
     * Guarded: a re-render or a second call never replaces slides that are already
     * on screen, and the slider is only initialised once.
     */
    async initCuratedHero(getFallback) {
        if ((this.heroSlides && this.heroSlides.length > 0) || this.heroResolving) return;
        this.heroResolving = true;
        try {
            const slides = await this.resolveCuratedHeroSlides(getFallback);
            if (slides.length > 0 && (!this.heroSlides || this.heroSlides.length === 0)) {
                this.initHeroSlider(slides);
            }
        } finally {
            this.heroResolving = false;
        }
    }

    setHeroBanner(movie) {
        if (!movie) return;
        this.heroMovie = movie;
        const banner = document.getElementById('hero-banner');
        const heroImgEl = document.getElementById('hero-banner-img');

        if (banner) {
            if (movie.cover || movie.image) {
                // Paints both slots (CSS background + the covering <img>) and hides
                // the <img> if the bitmap fails, so the WebView's torn-image glyph
                // can never appear in the hero's corner. The provider poster is
                // only the immediate placeholder: the TMDB backdrop replaces it
                // below as soon as its lookup resolves.
                this.setBackdropImage(banner, heroImgEl, this.getProxiedImageUrl(movie.cover || movie.image));
            }
            banner.style.opacity = '1';
            banner.classList.remove('has-tmdb-backdrop');

            // Upgrade the hero to a wide TMDB backdrop sized for this screen.
            //
            // The provider only publishes thumbnails (`…/cache/poster_thumb/…`,
            // ~20 KB), so stretching one across a 1600px hero looked like a dim
            // smear with a heavy overlay. A phone asks for w780 instead of the
            // 1280px master (pickBackdropUrl); it goes through /api/img because
            // image.tmdb.org is filtered in Iran.
            // In the app those bytes are fetched (X-Mwri-App) and painted from a
            // blob: URL; if that fails the provider image above simply stays.
            const heroKey = String(movie.id);
            if (window.cinemaApi && typeof window.cinemaApi.getTmdbBackdrop === 'function') {
                window.cinemaApi
                    .getTmdbBackdrop(movie.title, movie.year, movie.type)
                    .then((tmdbData) => {
                        if (!tmdbData || !tmdbData.backdrop) return;
                        // Only apply if the slider is still on the same movie.
                        if (!this.heroMovie || String(this.heroMovie.id) !== heroKey) return;
                        return this.setBackdropImage(banner, heroImgEl, this.getProxiedImageUrl(this.pickBackdropUrl(tmdbData.backdrop)))
                            .then((painted) => {
                                if (painted) banner.classList.add('has-tmdb-backdrop');
                            });
                    })
                    .catch(() => {});
            }
        }

        this.paintHeroText(movie);
    }

    /**
     * Paint only the textual part of a hero slide (badges, title, synopsis).
     * Split out of setHeroBanner so reserveHeroContentHeight() can measure every
     * slide up front without triggering a single image or TMDB request.
     */
    paintHeroText(movie) {
        if (!movie) return;
        const title = document.getElementById('hero-title');
        const desc = document.getElementById('hero-desc');
        const imdb = document.getElementById('hero-imdb');
        const year = document.getElementById('hero-year');
        const type = document.getElementById('hero-type');

        const titles = this.getItemTitles(movie);
        if (title) {
            const mainTitle = titles.main;
            const subTitle = titles.sub;
            const isMainFarsi = /[\u0600-\u06FF]/.test(mainTitle);
            const isSubFarsi = /[\u0600-\u06FF]/.test(subTitle);

            if (subTitle) {
                title.innerHTML = `<span class="hero-main-title" dir="${isMainFarsi ? 'rtl' : 'ltr'}">${mainTitle}</span> <span class="hero-sub-title" dir="${isSubFarsi ? 'rtl' : 'ltr'}">${subTitle}</span>`;
            } else {
                title.innerHTML = `<span class="hero-main-title" dir="${isMainFarsi ? 'rtl' : 'ltr'}">${mainTitle}</span>`;
            }
        }
        const parsedHero = this.parseMovieDescription(movie.description);
        if (desc) desc.textContent = parsedHero.story ? (parsedHero.story.slice(0, 180) + (parsedHero.story.length > 180 ? '...' : '')) : 'تماشا و دانلود با بهترین کیفیت';
        if (imdb) imdb.textContent = movie.imdb ? parseFloat(movie.imdb).toFixed(1) : '8.5';
        if (year) year.textContent = movie.year || '2026';
        if (type) type.textContent = movie.type === 'serie' ? 'محبوب‌ترین سریال' : 'محبوب‌ترین‌ها';
    }

    /**
     * Hero Slider Management (Carousel of top newest movies)
     */
    initHeroSlider(slides) {
        if (!slides || slides.length === 0) return;
        this.heroSlides = slides;
        this.heroCurrentIndex = 0;

        const dotsContainer = document.getElementById('hero-dots');
        if (dotsContainer) {
            dotsContainer.innerHTML = '';
            slides.forEach((_, idx) => {
                const dot = document.createElement('button');
                dot.className = `hero-dot ${idx === 0 ? 'active' : ''}`;
                dot.setAttribute('aria-label', `فیلم شماره ${idx + 1}`);
                dot.addEventListener('click', (e) => {
                    e.stopPropagation();
                    this.showHeroSlide(idx);
                    this.startHeroAutoPlay();
                });
                dotsContainer.appendChild(dot);
            });
        }

        // Warm the first backdrop (metadata + bitmap) while the poster placeholder
        // is already painted, so slide 1 upgrades without waiting on its own turn.
        this.preloadHeroBackdrop(slides[0]);
        this.showHeroSlide(0);
        // Reserve the tallest slide's text box once. Without this, hero-content
        // grew 206 → 243 → 268px as titles/descriptions changed between slides and
        // everything inside the bottom-aligned banner jumped (CLS 0.0736).
        this.reserveHeroContentHeight(slides);
        this.setupHeroAutoPlayGuards();
        this.startHeroAutoPlay();
    }

    /**
     * Measure every slide's text (text only: no images, no requests) and keep the
     * tallest hero-content box reserved. Growing the reserve on a later slide
     * would still shift, so all slides are measured before slide 1 is shown.
     */
    reserveHeroContentHeight(slides) {
        if (!Array.isArray(slides) || slides.length === 0) return;
        try {
            if (typeof document.querySelector !== 'function') return;
            const content = document.querySelector('#hero-banner .hero-content') || document.querySelector('.hero-content');
            if (!content || !content.style) return;
            // Measure from a clean slate: a stale reserve from an earlier viewport
            // must never inflate (or flatten) the new measurement.
            content.style.minHeight = '';
            let max = 0;
            for (let i = 0; i < slides.length; i++) {
                this.paintHeroText(slides[i]);
                let height = 0;
                if (typeof content.getBoundingClientRect === 'function') {
                    const rect = content.getBoundingClientRect();
                    height = (rect && rect.height) || 0;
                }
                if (!height) height = content.offsetHeight || 0;
                if (height > max) max = height;
            }
            // Restore the slide that is actually current (paintHeroText is cheap
            // and does not touch images).
            const current = (this.heroSlides && this.heroSlides[this.heroCurrentIndex]) || this.heroMovie;
            if (current) this.paintHeroText(current);
            if (max > 0) content.style.minHeight = `${Math.ceil(max)}px`;
        } catch (e) {}
    }

    /** Preload the TMDB metadata + bitmap for a hero slide (e.g. the first one). */
    preloadHeroBackdrop(movie) {
        if (!movie) return;
        try {
            if (!window.cinemaApi || typeof window.cinemaApi.getTmdbBackdrop !== 'function') return;
            window.cinemaApi
                .getTmdbBackdrop(movie.title, movie.year, movie.type)
                .then((tmdbData) => {
                    if (!tmdbData || !tmdbData.backdrop) return;
                    const url = this.getProxiedImageUrl(this.pickBackdropUrl(tmdbData.backdrop));
                    const loader = window.mwriImage;
                    if (loader && loader.isNative === true && typeof loader.load === 'function') {
                        // Warm the blob cache in js/config.js: setHeroBanner then paints
                        // from the cached blob instead of waiting on a second fetch.
                        // (Do not create an <img> here: a bare /api/img src cannot carry
                        // the X-Mwri-App attestation in the app.)
                        this.resolveImageUrl(url);
                    } else if (typeof Image === 'function') {
                        // Website: warm the HTTP cache before the slide paints it.
                        try {
                            const pre = new Image();
                            if ('decoding' in pre) pre.decoding = 'async';
                            pre.src = url;
                        } catch (e) {}
                    }
                })
                .catch(() => {});
        } catch (e) {}
    }

    showHeroSlide(index) {
        if (!this.heroSlides || this.heroSlides.length === 0) return;
        if (index < 0) index = this.heroSlides.length - 1;
        if (index >= this.heroSlides.length) index = 0;

        this.heroCurrentIndex = index;
        const movie = this.heroSlides[index];
        this.setHeroBanner(movie);

        const dots = document.querySelectorAll('.hero-dot');
        dots.forEach((dot, idx) => {
            dot.classList.toggle('active', idx === index);
        });
    }

    nextHeroSlide() {
        this.showHeroSlide((this.heroCurrentIndex || 0) + 1);
    }

    prevHeroSlide() {
        this.showHeroSlide((this.heroCurrentIndex || 0) - 1);
    }

    startHeroAutoPlay() {
        this.stopHeroAutoPlay();
        // Off screen or app backgrounded: do not wake the phone every 6.5 s.
        if (this.heroAutoPlayPaused) return;
        if (typeof document !== 'undefined' && document.hidden) return;
        this.setupHeroAutoPlayGuards();
        this.heroAutoPlayTimer = setInterval(() => {
            if (this.heroAutoPlayPaused) return;
            if (typeof document !== 'undefined' && document.hidden) return;
            this.nextHeroSlide();
        }, 6500);
    }

    stopHeroAutoPlay() {
        if (this.heroAutoPlayTimer) {
            clearInterval(this.heroAutoPlayTimer);
            this.heroAutoPlayTimer = null;
        }
    }

    /**
     * The hero rotates only while it is on screen AND the page is visible.
     * Pauses on visibilitychange, via IntersectionObserver when scrolled away or
     * when the details page hides the browsing area, and resumes when shown again.
     * Also re-measures the hero-content reserve when the viewport changes (e.g.
     * portrait → landscape, where the sidebar/hero rules differ).
     */
    setupHeroAutoPlayGuards() {
        if (this.heroAutoPlayGuardsBound) return;
        this.heroAutoPlayGuardsBound = true;

        try {
            if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
                document.addEventListener('visibilitychange', () => {
                    if (document.hidden) {
                        this.stopHeroAutoPlay();
                    } else if (this.heroSlides && this.heroSlides.length > 1 && !this.heroAutoPlayPaused) {
                        this.startHeroAutoPlay();
                    }
                });
            }
        } catch (e) {}

        try {
            const heroSection = document.getElementById('hero-banner-section') || document.getElementById('hero-banner');
            if (heroSection && typeof IntersectionObserver === 'function') {
                this.heroObserver = new IntersectionObserver((entries) => {
                    const entry = entries && entries.length ? entries[entries.length - 1] : null;
                    this.heroAutoPlayPaused = !(entry && entry.isIntersecting);
                    if (this.heroAutoPlayPaused) {
                        this.stopHeroAutoPlay();
                    } else if (this.heroSlides && this.heroSlides.length > 1 && !document.hidden) {
                        this.startHeroAutoPlay();
                    }
                }, { threshold: 0.01 });
                this.heroObserver.observe(heroSection);
            }
        } catch (e) {}

        try {
            if (typeof window.addEventListener === 'function') {
                window.addEventListener('resize', () => {
                    if (!this.heroSlides || !this.heroSlides.length) return;
                    if (this._heroResizeTimer) clearTimeout(this._heroResizeTimer);
                    this._heroResizeTimer = setTimeout(() => {
                        this._heroResizeTimer = null;
                        try {
                            if (typeof document.querySelector === 'function') {
                                const content = document.querySelector('#hero-banner .hero-content') || document.querySelector('.hero-content');
                                if (content && content.style) content.style.minHeight = '';
                            }
                        } catch (e) {}
                        this.reserveHeroContentHeight(this.heroSlides);
                    }, 200);
                });
            }
        } catch (e) {}
    }

    /**
     * Mouse Drag-to-Scroll on horizontal containers
     */
    enableDragToScroll(slider) {
        if (!slider || slider._hasDragToScroll) return;
        slider._hasDragToScroll = true;

        let isDown = false;
        let startX = 0;
        let scrollLeft = 0;
        let isDragging = false;
        let suppressClick = false;

        // Prevent native HTML5 image ghost drag
        slider.addEventListener('dragstart', (e) => e.preventDefault());

        slider.addEventListener('mousedown', (e) => {
            if (e.button !== 0) return; // Left click only
            isDown = true;
            isDragging = false;
            suppressClick = false;
            slider._suppressClick = false;
            startX = e.pageX;
            scrollLeft = slider.scrollLeft;
        });

        const stopDrag = () => {
            if (!isDown) return;
            isDown = false;
            slider.classList.remove('is-dragging');
            if (isDragging) {
                suppressClick = true;
                slider._suppressClick = true;
                setTimeout(() => {
                    isDragging = false;
                    suppressClick = false;
                    slider._suppressClick = false;
                }, 120);
            }
        };

        window.addEventListener('mouseup', stopDrag);

        window.addEventListener('mousemove', (e) => {
            if (!isDown || !slider.isConnected) return;
            const delta = e.pageX - startX;
            // Only start dragging if mouse moved more than 4 pixels
            if (Math.abs(delta) > 4) {
                isDragging = true;
                suppressClick = true;
                slider._suppressClick = true;
                slider.classList.add('is-dragging');
                // Direct 1:1 grab-and-drag: works perfectly in both RTL (negative scrollLeft) and LTR
                slider.scrollLeft = scrollLeft - delta;
            }
        });

        // Cancel click on children (cards, buttons, pills) if user dragged
        slider.addEventListener('click', (e) => {
            if (isDragging || suppressClick || slider._suppressClick) {
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();
            }
        }, true);

        // Horizontal mouse wheel support
        slider.addEventListener('wheel', (e) => {
            if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && e.deltaY !== 0) {
                e.preventDefault();
                slider.scrollLeft -= e.deltaY;
            }
        }, { passive: false });
    }

    /**
     * Load & Cache All Genres from API
     */
    async loadGenres() {
        try {
            this.allGenres = await window.cinemaApi.getAllGenres();
        } catch (e) {
            console.error('Error fetching genres:', e);
            this.allGenres = [];
        }
        this.renderGenreScroller(this.currentRoute === 'series' ? 'serie' : 'movie');
    }

    /**
     * Render Genre Scroller Strip strictly separated by Type (Movie vs Serie)
     */
    renderGenreScroller(type = 'movie') {
        const scroller = document.getElementById('genre-scroller');
        if (!scroller) return;

        scroller.innerHTML = '';

        // 1. "All" pill
        const allBtn = document.createElement('button');
        const isAllActive = !this.currentGenreId || this.currentGenreId === 'all';
        allBtn.className = `genre-pill ${isAllActive ? 'active' : ''}`;
        allBtn.dataset.genreId = 'all';
        const allText = type === 'serie' ? 'همه سریال‌ها' : 'همه فیلم‌ها';
        allBtn.textContent = allText;
        allBtn.addEventListener('click', () => {
            this.selectGenre('all', allText);
        });
        scroller.appendChild(allBtn);

        // Excluded IDs (empty, junk, non-content)
        const excludedIds = new Set([9, 22, 47, 48, 51, 52, 55, 59]);

        // Series-only IDs (must NOT appear under movies)
        const seriesOnlyIds = new Set([27, 31, 50]);

        // Movie-only IDs (must NOT appear under series)
        const movieOnlyIds = new Set([32, 46, 53, 54, 56, 60]);

        // Curated preferred order of key genres for movies & series
        const preferredMovieOrder = [32, 2, 13, 10, 1, 19, 3, 7, 21, 12, 4, 20, 14, 15, 8, 5, 40, 26, 11, 38, 36, 37, 56, 54, 25, 18, 30, 17];
        const preferredSerieOrder = [31, 27, 10, 2, 13, 36, 35, 7, 19, 1, 3, 14, 21, 12, 4, 20, 15, 5, 8, 11, 37, 57, 58, 40, 25, 18, 42];

        const targetPreferred = type === 'serie' ? preferredSerieOrder : preferredMovieOrder;
        const rawGenres = (this.allGenres && this.allGenres.length > 0) ? this.allGenres : [];

        // Filter valid genres strictly by section type
        const validGenres = rawGenres.filter(g => {
            if (!g || !g.id || !g.title) return false;
            const id = Number(g.id);
            if (excludedIds.has(id)) return false;
            if (g.title.includes('سردبیر') || g.title.includes('ویندوز') || g.title.includes('ملودی')) return false;

            if (type === 'movie') {
                if (seriesOnlyIds.has(id)) return false;
                if (g.title.includes('سریال')) return false;
            } else {
                if (movieOnlyIds.has(id)) return false;
                if (g.title.includes('فیلم') || g.title.includes('اسکار')) return false;
            }
            return true;
        });

        // Map and sort based on preferred order
        const genreMap = new Map();
        validGenres.forEach(g => genreMap.set(Number(g.id), g));

        const orderedList = [];
        targetPreferred.forEach(id => {
            if (genreMap.has(id)) {
                orderedList.push(genreMap.get(id));
                genreMap.delete(id);
            }
        });
        genreMap.forEach(g => orderedList.push(g));

        orderedList.forEach(g => {
            const btn = document.createElement('button');
            const isActive = String(this.currentGenreId) === String(g.id);
            btn.className = `genre-pill ${isActive ? 'active' : ''}`;
            btn.dataset.genreId = g.id;

            let displayTitle = g.title;
            if (g.id == 32) displayTitle = '🏆 250 فیلم برتر';
            if (g.id == 27) displayTitle = '🏆 250 سریال برتر';
            if (g.id == 31) displayTitle = '🔥 سریال‌های به‌روز شده';

            btn.textContent = displayTitle;
            btn.addEventListener('click', () => {
                this.selectGenre(g.id, displayTitle);
            });
            scroller.appendChild(btn);
        });

        this.enableDragToScroll(scroller);
    }

    async selectGenre(genreId, genreTitle = '', updateUrl = true) {
        this.currentGenreId = genreId;
        this.currentGenreTitle = genreTitle;
        this.currentPageOffset = 0;

        if (this.currentRoute === 'movies' || this.currentRoute === 'series') {
            this.activeCategory[this.currentRoute] = { id: genreId, title: genreTitle };
        }

        if (updateUrl) {
            const url = new URL(window.location);
            if (genreId && genreId !== 'all') {
                url.searchParams.set('genre', genreId);
            } else {
                url.searchParams.delete('genre');
            }
            window.history.replaceState({ route: this.currentRoute, genre: genreId }, '', url.pathname + (url.search ? url.search : ''));
        }

        document.querySelectorAll('.genre-pill').forEach(p => {
            const matches = String(p.dataset.genreId) === String(genreId);
            p.classList.toggle('active', matches);
            if (matches && typeof p.scrollIntoView === 'function') {
                p.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
            }
        });

        const heroSection = document.getElementById('hero-banner-section');
        const homeRowsContainer = document.getElementById('home-rows-container');
        const contentDisplaySection = document.getElementById('content-display-section');
        const titleEl = document.getElementById('current-section-title');

        if (genreId === 'all') {
            if (this.currentRoute === 'movies') {
                heroSection.style.display = 'none';
                homeRowsContainer.style.display = 'block';
                contentDisplaySection.style.display = 'none';
                await this.loadMoviesFeed();
            } else if (this.currentRoute === 'series') {
                heroSection.style.display = 'none';
                homeRowsContainer.style.display = 'block';
                contentDisplaySection.style.display = 'none';
                await this.loadSeriesFeed();
            } else {
                heroSection.style.display = 'block';
                homeRowsContainer.style.display = 'block';
                contentDisplaySection.style.display = 'none';
                await this.loadHomeFeed();
            }
        } else {
            heroSection.style.display = 'none';
            homeRowsContainer.style.display = 'none';
            contentDisplaySection.style.display = 'block';

            const type = this.currentRoute === 'series' ? 'serie' : 'movie';
            const typePrefix = type === 'serie' ? 'سریال‌ها' : 'فیلم‌های سینمایی';
            if (titleEl) titleEl.textContent = `${typePrefix} / ${genreTitle}`;

            await this.loadFilteredList(type);
        }
    }

    /**
     * Load Filtered List (strictly enforced by type & genre)
     */
    async loadFilteredList(type) {
        const grid = document.getElementById('main-cards-grid');
        const countBadge = document.getElementById('results-count-badge');
        const loadMore = document.getElementById('load-more-container');
        let rawItems = [];

        // Special handling for Top 250 Movies (Genre 32) -> Load full collection!
        if (type === 'movie' && String(this.currentGenreId) === '32') {
            if (grid) grid.innerHTML = '<div class="loading-spinner" style="padding: 3rem; text-align: center; color: var(--text-secondary);">در حال آماده‌سازی 250 فیلم برتر تاریخ...</div>';
            rawItems = await window.cinemaApi.getFullTop250();
            const items = this.cleanItems(rawItems || [])
                .filter(i => (!i.type || i.type === 'movie') && !i.title.includes('ملودی'))
                .map(i => ({ ...i, type: 'movie' }));
            this.currentContentList = items;
            this.renderCards(items);
            if (countBadge) {
                countBadge.style.display = 'inline-block';
                countBadge.textContent = `${items.length} فیلم برتر`;
            }
            if (loadMore) loadMore.style.display = 'none';
            return;
        }

        // Special handling for Top 250 Series (Genre 27) -> Load initial 3 pages (~90 series)
        if (type === 'serie' && String(this.currentGenreId) === '27') {
            const [p0, p1, p2] = await Promise.all([
                window.cinemaApi.getByGenre('serie', 27, 'imdb', 0),
                window.cinemaApi.getByGenre('serie', 27, 'imdb', 1),
                window.cinemaApi.getByGenre('serie', 27, 'imdb', 2)
            ]);
            rawItems = [...(p0 || []), ...(p1 || []), ...(p2 || [])];
            this.currentPageOffset = 2; // Next page will be 3
        } else if (type === 'serie' && String(this.currentGenreId) === '31') {
            // Updated Series
            const [p0, p1] = await Promise.all([
                window.cinemaApi.getByGenre('serie', 31, 'created', 0),
                window.cinemaApi.getByGenre('serie', 31, 'created', 1)
            ]);
            rawItems = [...(p0 || []), ...(p1 || [])];
            this.currentPageOffset = 1;
        } else if (this.currentGenreId === 'all') {
            const fetcher = type === 'movie' ? window.cinemaApi.getLatestMovies : window.cinemaApi.getLatestSeries;
            const [p0, p1] = await Promise.all([
                fetcher.call(window.cinemaApi, 0),
                fetcher.call(window.cinemaApi, 1)
            ]);
            rawItems = [...(p0 || []), ...(p1 || [])];
            this.currentPageOffset = 1;
        } else {
            // General Genre: fetch first 2 pages (~60 items)
            const [p0, p1] = await Promise.all([
                window.cinemaApi.getByGenre(type, this.currentGenreId, 'created', 0),
                window.cinemaApi.getByGenre(type, this.currentGenreId, 'created', 1)
            ]);
            rawItems = [...(p0 || []), ...(p1 || [])];
            this.currentPageOffset = 1;
        }

        // Strict Type Enforcement (100% movie in movies, 100% serie in series)
        const items = this.cleanItems(rawItems || [])
            .filter(i => (!i.type || i.type === type) && !i.title.includes('ملودی'))
            .map(i => ({ ...i, type }));

        this.currentContentList = items;
        this.renderCards(items);

        if (countBadge) {
            countBadge.style.display = 'inline-block';
            countBadge.textContent = `${items.length} ${type === 'serie' ? 'سریال' : 'فیلم'}`;
        }

        if (loadMore) {
            loadMore.style.display = items.length >= 20 ? 'block' : 'none';
        }
    }

    /**
     * Load Top 250
     */
    async loadTop250List() {
        const grid = document.getElementById('main-cards-grid');
        const countBadge = document.getElementById('results-count-badge');
        const loadMore = document.getElementById('load-more-container');

        if (grid) grid.innerHTML = '<div class="loading-spinner" style="padding: 3rem; text-align: center; color: var(--text-secondary);">در حال آماده‌سازی 250 فیلم برتر تاریخ سینما...</div>';

        const rawItems = await window.cinemaApi.getFullTop250();
        const items = this.cleanItems(rawItems || []).map(i => ({ ...i, type: 'movie' }));
        this.currentContentList = items;
        this.renderCards(this.currentContentList);

        if (countBadge) {
            countBadge.style.display = 'inline-block';
            countBadge.textContent = `${items.length} فیلم برتر`;
        }
        if (loadMore) loadMore.style.display = 'none';
    }

    /**
     * Render Dedicated Genres Hub View
     */
    renderGenresHub(filterType = 'all') {
        const grid = document.getElementById('genres-hub-grid');
        if (!grid) return;

        this.currentGenreHubType = filterType;

        // Update active subtab
        document.querySelectorAll('[data-hub-type]').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.hubType === filterType);
        });

        const allGenreCards = [
            // Movies & Shared
            { id: 2, title: 'اکشن و رزمی', en: 'Action', icon: '💥', type: 'movie' },
            { id: 13, title: 'کمدی و خنده‌دار', en: 'Comedy', icon: '😂', type: 'movie' },
            { id: 10, title: 'درام و احساسی', en: 'Drama', icon: '🎭', type: 'movie' },
            { id: 1, title: 'ترسناک و دلهره‌آور', en: 'Horror', icon: '👻', type: 'movie' },
            { id: 19, title: 'علمی-تخیلی', en: 'Sci-Fi', icon: '🚀', type: 'movie' },
            { id: 32, title: '250 فیلم برتر تاریخ', en: 'Top 250 Movies', icon: '🏆', type: 'movie' },
            { id: 3, title: 'انیمیشن و کارتون', en: 'Animation', icon: '🎨', type: 'movie' },
            { id: 7, title: 'جنایی و مافیایی', en: 'Crime', icon: '🕵️', type: 'movie' },
            { id: 21, title: 'هیجان‌انگیز', en: 'Thriller', icon: '⚡', type: 'movie' },
            { id: 12, title: 'ماجراجویی', en: 'Adventure', icon: '🗺️', type: 'movie' },
            { id: 4, title: 'عاشقانه و رمانتیک', en: 'Romance', icon: '💖', type: 'movie' },
            { id: 20, title: 'فانتزی و جادویی', en: 'Fantasy', icon: '🧙', type: 'movie' },
            { id: 14, title: 'معمایی و رازآلود', en: 'Mystery', icon: '🔍', type: 'movie' },
            { id: 15, title: 'مستند و حیات‌وحش', en: 'Documentary', icon: '🌍', type: 'movie' },
            { id: 8, title: 'جنگی و دفاعی', en: 'War', icon: '⚔️', type: 'movie' },
            { id: 5, title: 'تاریخی و سرگذشت', en: 'History', icon: '🏛️', type: 'movie' },
            { id: 26, title: 'سینمای کلاسیک', en: 'Classic', icon: '📽️', type: 'movie' },
            { id: 40, title: 'آخرالزمانی و بقا', en: 'Post-Apocalyptic', icon: '🌪️', type: 'movie' },
            { id: 38, title: 'سینمای هند', en: 'Bollywood', icon: '🇮🇳', type: 'movie' },

            // Series Genres
            { id: 27, title: '250 سریال برتر تاریخ', en: 'Top 250 Series', icon: '🏆', type: 'serie' },
            { id: 31, title: 'سریال‌های به‌روز شده', en: 'Updated Series', icon: '🔥', type: 'serie' },
            { id: 36, title: 'کره‌ای و شرق آسیا', en: 'K-Drama', icon: '🇰🇷', type: 'serie' },
            { id: 35, title: 'سریال‌های ترکی', en: 'Turkish Series', icon: '🇹🇷', type: 'serie' },
            { id: 10, title: 'سریال‌های درام', en: 'Drama Series', icon: '🎭', type: 'serie' },
            { id: 2, title: 'سریال‌های اکشن', en: 'Action Series', icon: '💥', type: 'serie' },
            { id: 13, title: 'سریال‌های کمدی', en: 'Comedy Series', icon: '😂', type: 'serie' },
            { id: 7, title: 'سریال‌های جنایی', en: 'Crime Series', icon: '🕵️', type: 'serie' },
            { id: 19, title: 'سریال‌های علمی‌تخیلی', en: 'Sci-Fi Series', icon: '🛸', type: 'serie' },
            { id: 1, title: 'سریال‌های ترسناک', en: 'Horror Series', icon: '👻', type: 'serie' },
            { id: 3, title: 'انیمه و انیمیشن سریالی', en: 'Anime Series', icon: '🎌', type: 'serie' },
            { id: 14, title: 'سریال‌های معمایی', en: 'Mystery Series', icon: '🔍', type: 'serie' },
            { id: 5, title: 'سریال‌های تاریخی', en: 'Historical Series', icon: '🏛️', type: 'serie' }
        ];

        let filtered = allGenreCards;
        if (filterType === 'movie') {
            filtered = allGenreCards.filter(g => g.type === 'movie');
        } else if (filterType === 'serie') {
            filtered = allGenreCards.filter(g => g.type === 'serie');
        }

        grid.innerHTML = '';
        filtered.forEach(genre => {
            const card = document.createElement('div');
            card.className = 'genre-hub-card';
            card.innerHTML = `
                <div class="genre-hub-badge">${genre.type === 'serie' ? 'سریال' : 'فیلم سینمایی'}</div>
                <div class="genre-hub-icon">${genre.icon}</div>
                <div>
                    <div class="genre-hub-title">${genre.title}</div>
                    <div class="genre-hub-subtitle">${genre.en}</div>
                </div>
            `;

            card.addEventListener('click', () => {
                const targetRoute = genre.type === 'serie' ? 'series' : 'movies';
                this.navigate(targetRoute);
                this.selectGenre(genre.id, genre.title);
            });

            grid.appendChild(card);
        });
    }

    /**
     * Load More Content (Strictly separated by type)
     */
    async loadMoreContent() {
        if (this.isLoadingMore) return;
        this.isLoadingMore = true;

        const loadMoreBtn = document.getElementById('load-more-btn');
        if (loadMoreBtn) loadMoreBtn.textContent = 'در حال بارگذاری عناوین بیشتر...';
        
        // Upstream API pagination is 0-indexed page number (0, 1, 2, 3...)
        this.currentPageOffset += 1;

        let rawMoreItems = [];
        const type = this.currentRoute === 'series' ? 'serie' : 'movie';

        if (type === 'movie' && String(this.currentGenreId) === '32') {
            rawMoreItems = await window.cinemaApi.getTop250(this.currentPageOffset);
        } else if (type === 'serie' && String(this.currentGenreId) === '27') {
            rawMoreItems = await window.cinemaApi.getByGenre('serie', 27, 'imdb', this.currentPageOffset);
        } else if (type === 'serie' && String(this.currentGenreId) === '31') {
            rawMoreItems = await window.cinemaApi.getByGenre('serie', 31, 'created', this.currentPageOffset);
        } else if (this.currentGenreId && this.currentGenreId !== 'all') {
            rawMoreItems = await window.cinemaApi.getByGenre(type, this.currentGenreId, 'created', this.currentPageOffset);
        } else if (this.currentRoute === 'movies') {
            rawMoreItems = await window.cinemaApi.getLatestMovies(this.currentPageOffset);
        } else if (this.currentRoute === 'series') {
            rawMoreItems = await window.cinemaApi.getLatestSeries(this.currentPageOffset);
        } else if (this.currentRoute === 'top250') {
            rawMoreItems = await window.cinemaApi.getTop250(this.currentPageOffset);
        }

        const moreItems = this.cleanItems(rawMoreItems || [])
            .filter(i => (!i.type || i.type === type) && !i.title.includes('ملودی'));

        if (moreItems && moreItems.length > 0) {
            const existingIds = new Set(this.currentContentList.map(item => String(item.id)));
            const newUniqueItems = moreItems.filter(item => !existingIds.has(String(item.id)));

            if (newUniqueItems.length > 0) {
                const mapped = newUniqueItems.map(i => ({ ...i, type }));
                this.currentContentList.push(...mapped);
                this.appendCards(mapped);

                const countBadge = document.getElementById('results-count-badge');
                if (countBadge) {
                    countBadge.textContent = `${this.currentContentList.length} ${type === 'serie' ? 'سریال' : 'فیلم'}`;
                }
            }

            if (loadMoreBtn) loadMoreBtn.textContent = 'مشاهده عناوین بیشتر...';
        } else {
            const loadMoreContainer = document.getElementById('load-more-container');
            if (loadMoreContainer) loadMoreContainer.style.display = 'none';
        }

        this.isLoadingMore = false;
    }

    /**
     * Instant Search
     */
    async performSearch(query) {
        // Remember which route we came from before searching
        if (this.currentRoute && this.currentRoute !== 'search') {
            this.preSearchRoute = this.currentRoute;
            if (this.currentRoute === 'movies') {
                this.currentSearchScope = 'movie';
            } else if (this.currentRoute === 'series') {
                this.currentSearchScope = 'serie';
            } else {
                this.currentSearchScope = 'all';
            }
        }
        this.currentRoute = 'search';

        // If movie details or user lists are open, close them and restore main area!
        const movieView = document.getElementById('movie-details-view');
        if (movieView && movieView.style.display !== 'none') {
            movieView.style.display = 'none';
        }
        const userListsView = document.getElementById('user-lists-view');
        if (userListsView) userListsView.style.display = 'none';

        const mainBrowsing = document.getElementById('main-browsing-area');
        if (mainBrowsing) mainBrowsing.style.display = 'block';

        // Clear active route indicators
        document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));

        const heroSection = document.getElementById('hero-banner-section');
        const homeRowsContainer = document.getElementById('home-rows-container');
        const contentDisplaySection = document.getElementById('content-display-section');
        const genreFilterSection = document.getElementById('genre-filter-section');

        if (heroSection) heroSection.style.display = 'none';
        if (genreFilterSection) genreFilterSection.style.display = 'none';
        if (homeRowsContainer) homeRowsContainer.style.display = 'none';
        if (contentDisplaySection) contentDisplaySection.style.display = 'block';

        // Smooth scroll to top of results only if user is not actively typing
        const searchInput = document.getElementById('global-search-input');
        if (document.activeElement !== searchInput) {
            window.scrollTo({ top: 0, behavior: 'smooth' });
        }

        const grid = document.getElementById('main-cards-grid');
        const titleEl = document.getElementById('current-section-title');

        if (this.currentSearchScope === 'movie') {
            if (titleEl) titleEl.textContent = `نتایج جستجوی فیلم‌ها برای: «${query}»`;
        } else if (this.currentSearchScope === 'serie') {
            if (titleEl) titleEl.textContent = `نتایج جستجوی سریال‌ها برای: «${query}»`;
        } else {
            if (titleEl) titleEl.textContent = `نتایج جستجو برای: «${query}»`;
        }

        if (grid) {
            grid.innerHTML = '<div style="grid-column: 1/-1; text-align: center; padding: 4rem; color: var(--text-secondary);"><div class="spinner" style="margin: 0 auto 1rem;"></div>در حال جستجو در آرشیو...</div>';
        }

        if (this.searchAbortController) this.searchAbortController.abort();
        this.searchAbortController = new AbortController();

        try {
            const rawResults = await window.cinemaApi.search(query, this.searchAbortController.signal);
            // The upstream search is loose (measured: 3 of 12 unrelated for "batman",
            // 8 of 9 for "ماتریکس"), so the list is re-scored and de-noised locally.
            const cleaned = this.cleanItems(rawResults || []);
            const allItems = (window.MwriSearchRank && window.MwriSearchRank.rank)
                ? window.MwriSearchRank.rank(cleaned, query)
                : cleaned;
            this.lastSearchQuery = query;
            this.lastRawSearchResults = allItems;
            this.renderFilteredSearchResults();
        } catch (err) {
            if (err.name === 'AbortError') return;
            if (grid) grid.innerHTML = '<div class="empty-state" style="grid-column: 1/-1;">خطا در برقراری ارتباط با سرور جستجو.</div>';
        }
    }

    /**
     * Render filtered search results according to active scope tab (Movies, Series, or All)
     */
    renderFilteredSearchResults() {
        const query = this.lastSearchQuery || '';
        const allItems = this.lastRawSearchResults || [];
        const grid = document.getElementById('main-cards-grid');
        const titleEl = document.getElementById('current-section-title');
        const countBadge = document.getElementById('results-count-badge');
        const loadMore = document.getElementById('load-more-container');
        if (loadMore) loadMore.style.display = 'none';

        const moviesCount = allItems.filter(i => i.type !== 'serie').length;
        const seriesCount = allItems.filter(i => i.type === 'serie').length;
        const allCount = allItems.length;

        // Render Scope Tabs
        let scopeTabsContainer = document.getElementById('search-scope-tabs');
        if (!scopeTabsContainer) {
            scopeTabsContainer = document.createElement('div');
            scopeTabsContainer.id = 'search-scope-tabs';
            scopeTabsContainer.className = 'search-scope-tabs';
            const titleWrap = document.querySelector('#content-display-section .section-title-wrap');
            if (titleWrap) {
                titleWrap.parentNode.insertBefore(scopeTabsContainer, titleWrap.nextSibling);
            }
        }
        scopeTabsContainer.style.display = 'flex';
        scopeTabsContainer.innerHTML = `
            <button class="search-scope-btn ${this.currentSearchScope === 'all' ? 'active' : ''}" data-scope="all">
                🌟 همه (${allCount})
            </button>
            <button class="search-scope-btn ${this.currentSearchScope === 'movie' ? 'active' : ''}" data-scope="movie">
                🎬 فقط فیلم‌ها (${moviesCount})
            </button>
            <button class="search-scope-btn ${this.currentSearchScope === 'serie' ? 'active' : ''}" data-scope="serie">
                📺 فقط سریال‌ها (${seriesCount})
            </button>
        `;

        scopeTabsContainer.querySelectorAll('.search-scope-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.currentSearchScope = btn.dataset.scope;
                this.renderFilteredSearchResults();
            });
        });

        // Filter displayed items
        let displayedItems = allItems;
        if (this.currentSearchScope === 'movie') {
            displayedItems = allItems.filter(i => i.type !== 'serie');
            if (titleEl) titleEl.textContent = `نتایج جستجوی فیلم‌ها برای: «${query}»`;
        } else if (this.currentSearchScope === 'serie') {
            displayedItems = allItems.filter(i => i.type === 'serie');
            if (titleEl) titleEl.textContent = `نتایج جستجوی سریال‌ها برای: «${query}»`;
        } else {
            if (titleEl) titleEl.textContent = `نتایج جستجو برای: «${query}»`;
        }

        if (countBadge) {
            countBadge.textContent = `${displayedItems.length} عنوان`;
            countBadge.style.display = 'inline-flex';
        }

        this.currentContentList = displayedItems;
        this.renderCards(displayedItems);
    }

    /**
     * Render Cards into Grid
     */
    renderCards(items) {
        const grid = document.getElementById('main-cards-grid');
        grid.innerHTML = '';

        if (!items || items.length === 0) {
            grid.innerHTML = '<div class="empty-state" style="grid-column: 1/-1;"><div class="empty-state-icon">🔍</div><h3>موردی یافت نشد</h3><p>لطفاً کلمات کلیدی دیگری را جستجو کنید.</p></div>';
            return;
        }

        items.forEach((item, idx) => {
            grid.appendChild(this.createCardElement(item, idx, true));
        });
    }

    appendCards(items) {
        const grid = document.getElementById('main-cards-grid');
        items.forEach((item, idx) => {
            grid.appendChild(this.createCardElement(item, idx, false));
        });
    }

    createCardElement(item, idx = 999, isPriority = false) {
        const card = document.createElement('article');
        card.className = 'movie-card';
        card.setAttribute('tabindex', '0');

        const titles = this.getItemTitles(item);
        const score = parseFloat(item.imdb) || 0;
        const posterUrl = this.getProxiedImageUrl(item.image);
        const originalUrl = item.image || '';
        const metaBadgeText = this.formatMetaBadge(item);
        const mainTitle = titles.main;
        const subTitle = titles.sub;
        const isMainFarsi = /[\u0600-\u06FF]/.test(mainTitle);
        const isSubFarsi = /[\u0600-\u06FF]/.test(subTitle);

        // Above the fold cards (first 3) load eagerly with high fetchpriority to avoid LCP delay;
        // everything else (and every card in a lazily-loaded row) stays lazy + async-decode.
        const isAboveFold = isPriority && typeof idx === 'number' && idx < 3;
        const loadingAttr = isAboveFold
            ? 'loading="eager" fetchpriority="high" decoding="async"'
            : 'loading="lazy" decoding="async"';

        card.innerHTML = `
            <div class="card-poster-wrap">
                <img class="card-poster" src="${posterUrl}" alt="${mainTitle}" ${loadingAttr} width="300" height="450" onerror="if (!this.dataset.triedFallback) { this.dataset.triedFallback = '1'; this.src = '${originalUrl}'; } else { this.src = 'data:image/svg+xml;charset=utf-8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%22300%22%20height%3D%22450%22%20viewBox%3D%220%200%20300%20450%22%3E%3Crect%20width%3D%22300%22%20height%3D%22450%22%20fill%3D%22%23141724%22%2F%3E%3Cg%20fill%3D%22none%22%20stroke%3D%22%232b3245%22%20stroke-width%3D%226%22%20stroke-linejoin%3D%22round%22%3E%3Crect%20x%3D%22105%22%20y%3D%22150%22%20width%3D%2290%22%20height%3D%2290%22%20rx%3D%2212%22%2F%3E%3Cpath%20d%3D%22M105%20180h90M105%20210h90M135%20150v90M165%20150v90%22%2F%3E%3C%2Fg%3E%3Ctext%20x%3D%22150%22%20y%3D%22300%22%20text-anchor%3D%22middle%22%20fill%3D%22%233d465c%22%20font-family%3D%22sans-serif%22%20font-size%3D%2222%22%3EMwriFlix%3C%2Ftext%3E%3C%2Fsvg%3E'; }">
                <div class="card-type-tag">${item.type === 'serie' ? 'سریال' : 'فیلم'}</div>
                <div class="card-rating-badge">⭐ ${score > 0 ? score.toFixed(1) : 'N/A'}</div>
            </div>
            <div class="card-body">
                <h3 class="card-title" title="${mainTitle}" dir="${isMainFarsi ? 'rtl' : 'ltr'}">${mainTitle}</h3>
                ${subTitle ? `<div class="card-subtitle-fa" title="${subTitle}" dir="${isSubFarsi ? 'rtl' : 'ltr'}">${subTitle}</div>` : ''}
                <div class="card-meta">
                    <span>${item.year || ''}</span>
                    <span>${metaBadgeText}</span>
                </div>
            </div>
        `;

        // Card Click Handler - Opens movie details directly
        card.addEventListener('click', () => {
            this.openMovieDetails(item);
        });

        return card;
    }

    /**
     * Keep the poster's «پخش تریلر» CTA where it belongs — the film's own block.
     *
     * `#poster-play-trailer-btn` is `position: absolute` inside
     * `.movie-page-poster-box` (style.css). While that box had no `position`, the
     * button anchored to `.movie-page-content` instead and painted a full-width red
     * bar over «عناوین پیشنهادی و مشابه» — a trailer button in the similar-titles
     * row. The CSS now establishes the containing block; this method keeps the DOM
     * in agreement: exactly ONE CTA, inside the poster box (or the action row if the
     * poster block is ever dropped), with its click handler bound.
     *
     * Idempotent, so it is safe to call on every details render.
     */
    mountDetailTrailerButton() {
        const movieView = document.getElementById('movie-details-view');
        if (!movieView) return null;

        const holder = movieView.querySelector('.movie-page-poster-box')
            || movieView.querySelector('.modal-actions');
        if (!holder) return null;

        let button = holder.querySelector('#poster-play-trailer-btn');
        if (!button) {
            button = document.getElementById('poster-play-trailer-btn');
            if (!button) {
                button = document.createElement('button');
                button.type = 'button';
                button.className = 'poster-play-trailer-btn';
                button.id = 'poster-play-trailer-btn';
                button.title = 'پخش آنلاین تریلر رسمی';
                button.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg><span>پخش تریلر</span>';
            }
            // Re-parents a CTA that ended up somewhere else (the related row, the
            // page body) instead of leaving an absolute child free to float.
            holder.appendChild(button);
        }

        // Duplicates are leftover markup; remove them rather than let each one paint
        // over whatever section it happens to anchor to.
        movieView.querySelectorAll('.poster-play-trailer-btn').forEach((node) => {
            if (node !== button) node.remove();
        });

        if (button.dataset.mwriTrailerBound !== '1') {
            button.dataset.mwriTrailerBound = '1';
            button.addEventListener('click', () => {
                if (!this.requireAuth('برای پخش تریلر رسمی فیلم، لطفاً ابتدا وارد حساب خود شوید.')) return;
                if (this.selectedMovie) window.trailerManager.open(this.selectedMovie);
            });
        }

        return button;
    }

    /**
     * Dedicated Movie & Serie Details Page View
     */
    async openMovieDetails(item, pushHistory = true) {
        if (!item) return;
        this.selectedMovie = item;
        this.previousRoute = (this.currentRoute && this.currentRoute !== 'movie') ? this.currentRoute : 'home';
        this.previousGenreId = this.currentGenreId || 'all';
        this.previousGenreTitle = this.currentGenreTitle || '';
        this.previousScrollY = window.scrollY || window.pageYOffset || 0;

        // Hide browsing feed and user lists
        const browsingArea = document.getElementById('main-browsing-area');
        const userListsView = document.getElementById('user-lists-view');
        const movieView = document.getElementById('movie-details-view');

        if (browsingArea) browsingArea.style.display = 'none';
        if (userListsView) userListsView.classList.remove('active');
        if (movieView) movieView.style.display = 'block';

        // The trailer CTA lives in the film's own block (poster box / action row) and
        // nowhere else; re-mount it before anything paints so a stray copy can never
        // sit over the similar-titles row (style.css `.poster-play-trailer-btn`).
        this.mountDetailTrailerButton();

        // Release any explicit height left by an earlier render. A stale inline
        // min-height here is exactly the long empty band the owner saw under the
        // last row: the page was taller than its content.
        if (movieView) {
            movieView.style.minHeight = '';
            movieView.style.height = '';
        }
        const movieContentEl = movieView && movieView.querySelector('.movie-page-content');
        if (movieContentEl) {
            movieContentEl.style.minHeight = '';
            movieContentEl.style.height = '';
        }

        // Scroll to top smoothly
        window.scrollTo({ top: 0, behavior: 'smooth' });

        // Update URL State for Direct Link Sharing & Deep-Linking
        if (pushHistory) {
            const url = new URL(window.location);
            url.searchParams.set('m', item.id);
            url.searchParams.delete('movie');
            if (item.title) url.searchParams.set('title', item.title);
            url.searchParams.set('type', item.type || 'movie');
            window.history.pushState({ route: 'movie', movieId: item.id, item }, '', url.toString());
        }

        const titles = this.getItemTitles(item);
        const mainTitle = titles.main;
        const subTitle = titles.sub;
        const isMainFarsi = /[\u0600-\u06FF]/.test(mainTitle);

        // Set document title for SEO & Social Sharing
        const docSub = subTitle ? ` (${subTitle})` : '';
        document.title = `${mainTitle}${docSub} | دانلود و تماشای آنلاین در موری فلیکس`;

        // Set Top Nav Title
        const navTitle = document.getElementById('movie-nav-title');
        if (navTitle) navTitle.textContent = mainTitle;

        // Populate Basic Data
        const heroBg = document.getElementById('modal-hero-bg');
        const posterImg = document.getElementById('modal-poster-img');
        const titleEl = document.getElementById('modal-title');
        const imdbEl = document.getElementById('modal-imdb');
        const yearEl = document.getElementById('modal-year');
        const durationEl = document.getElementById('modal-duration');
        const typeLabel = document.getElementById('modal-type-label');
        const descEl = document.getElementById('modal-description');
        const sourcesContainer = document.getElementById('modal-sources-container');

        if (heroBg) {
            heroBg.classList.remove('has-tmdb-backdrop');
            const bgUrl = this.getProxiedImageUrl(item.cover || item.image);
            this.setBackdropImage(heroBg, null, bgUrl);

            // Asynchronously fetch rich horizontal backdrop from TMDB.
            // The URL must go through /api/img: image.tmdb.org is blocked inside Iran,
            // and loading it raw left the slider black while the posters still worked.
            // In the app the bytes are fetched with the attestation header and painted
            // from a blob: URL; a failure leaves the provider backdrop above in place.
            window.cinemaApi.getTmdbBackdrop(item.title, item.year, item.type).then(tmdbData => {
                if (tmdbData && tmdbData.backdrop && this.selectedMovie && String(this.selectedMovie.id) === String(item.id)) {
                    return this.setBackdropImage(heroBg, null, this.getProxiedImageUrl(this.pickBackdropUrl(tmdbData.backdrop)))
                        .then((painted) => {
                            if (painted) heroBg.classList.add('has-tmdb-backdrop');
                        });
                }
            }).catch(() => {});
        }
        if (posterImg) {
            // Second argument: the provider thumbnail, tried once before the element
            // hides itself. A missing poster must never show a torn-image icon.
            this.setImageSource(posterImg, this.getProxiedImageUrl(item.image), item.image || '');
        }
        const parsed = this.parseMovieDescription(item.description);

        if (titleEl) {
            if (subTitle) {
                titleEl.innerHTML = `<span class="movie-main-title" dir="${isMainFarsi ? 'rtl' : 'ltr'}">${mainTitle}</span> <span class="movie-persian-subtitle" dir="rtl">(${subTitle})</span>`;
            } else {
                titleEl.innerHTML = `<span class="movie-main-title" dir="${isMainFarsi ? 'rtl' : 'ltr'}">${mainTitle}</span>`;
            }
        }
        if (imdbEl) imdbEl.textContent = item.imdb ? parseFloat(item.imdb).toFixed(1) : 'N/A';
        if (yearEl) yearEl.textContent = item.year || 'N/A';

        const genresText = item.genres && Array.isArray(item.genres) && item.genres.length > 0
            ? item.genres.map(g => (typeof g === 'string' ? g : (g.title || g.name || ''))).filter(Boolean).join(' • ')
            : this.formatMetaBadge(item);

        if (durationEl) {
            if (genresText) {
                durationEl.textContent = genresText;
                durationEl.style.display = 'inline-flex';
            } else {
                durationEl.style.display = 'none';
            }
        }

        if (typeLabel) typeLabel.textContent = item.type === 'serie' ? 'سریال' : 'فیلم سینمایی';
        
        // Render Structured Story Synopsis & Info Chips
        this.renderMovieSynopsis(item.description, descEl);

        // Update 3-List Button Active States
        this.updateModalListButtons(item.id);

        if (sourcesContainer) {
            sourcesContainer.innerHTML = '<p style="color: var(--text-secondary); text-align: center; padding: 1.5rem;">در حال دریافت لینک‌های مستقیم و بررسی نسخه‌های دوبله...</p>';
        }

        // Fetch Detailed Sources / Seasons & Extra Multi-Sources in parallel
        // Guests get 401 from /api/extra-sources, so skip the doomed call and
        // behave exactly as if the server had returned an empty source list.
        const skipExtraSources = this.shouldSkipExtraSources();
        if (item.type === 'serie') {
            const [upstreamSeasons, extraSources] = await Promise.all([
                window.cinemaApi.getSerieSeasons(item.id).catch(() => []),
                skipExtraSources
                    ? Promise.resolve({ seasons: [] })
                    : window.cinemaApi.getExtraSources(item.title, item.year, 'serie').catch(() => ({ seasons: [] }))
            ]);
            this.renderCombinedSerieSeasons(upstreamSeasons, extraSources, sourcesContainer);
        } else {
            const upstreamSources = item.sources || [];
            const extraSources = skipExtraSources
                ? { dubbed: [], subbed: [], original: [] }
                : await window.cinemaApi.getExtraSources(item.title, item.year, 'movie').catch(() => ({ dubbed: [], subbed: [], original: [] }));
            this.renderCombinedMovieSources(upstreamSources, extraSources, sourcesContainer);
        }

        // Load Related Recommendations
        this.loadRelatedMovies(item);

        // Load Community Reviews & Decimal Ratings
        window.commentsManager?.loadMovieComments(item);
    }

    // Backward compatibility alias
    openDetailsModal(item) {
        return this.openMovieDetails(item);
    }

    closeMovieDetails(pushHistory = true) {
        const movieView = document.getElementById('movie-details-view');
        if (!movieView || movieView.style.display === 'none') return;
        movieView.style.display = 'none';

        const browsingArea = document.getElementById('main-browsing-area');
        if (browsingArea) {
            browsingArea.style.display = 'block';
        }

        this.currentRoute = this.previousRoute || 'home';
        this.currentGenreId = this.previousGenreId || 'all';
        this.currentGenreTitle = this.previousGenreTitle || '';

        const routeTitles = {
            home: 'موری فلیکس | تماشا و دانلود فیلم و سریال',
            movies: 'فیلم‌ها | آرشیو جدیدترین فیلم‌های سینمایی در موری فلیکس',
            series: 'سریال‌ها | تماشا و دانلود جدیدترین سریال‌های روز در موری فلیکس',
            genres: 'ژانرها و دسته‌بندی‌های سینمایی | موری فلیکس',
            'user-lists': 'لیست‌های من | موری فلیکس'
        };
        document.title = routeTitles[this.previousRoute || 'home'] || 'موری فلیکس | تماشا و دانلود فیلم و سریال';

        if (pushHistory) {
            const url = new URL(window.location);
            url.searchParams.delete('m');
            url.searchParams.delete('movie');
            url.searchParams.delete('title');
            url.searchParams.delete('type');
            if (this.previousRoute === 'home') {
                url.searchParams.delete('tab');
                url.searchParams.delete('genre');
            } else {
                url.searchParams.set('tab', this.previousRoute || 'home');
                if (this.previousGenreId && this.previousGenreId !== 'all') {
                    url.searchParams.set('genre', this.previousGenreId);
                } else {
                    url.searchParams.delete('genre');
                }
            }
            window.history.pushState({ route: this.previousRoute || 'home', genre: this.previousGenreId }, '', url.pathname + (url.search ? url.search : ''));
        }

        // If browsing area was already populated, smoothly restore scroll position!
        if (browsingArea && browsingArea.children.length > 0) {
            window.scrollTo({ top: this.previousScrollY || 0, behavior: 'instant' });
        } else {
            this.navigate(this.previousRoute || 'home', false, this.previousGenreId);
        }
    }

    closeDetailsModal() {
        return this.closeMovieDetails(true);
    }

    /**
     * Load Related Movies slider based on genre
     */
    async loadRelatedMovies(item) {
        const scroller = document.getElementById('movie-related-scroller');
        const section = document.getElementById('movie-related-section');
        if (!scroller) return;

        // The row stays hidden until it has real cards. A visible «عناوین پیشنهادی
        // و مشابه» title over an empty scroller is pure dead space on a phone — and
        // in the app it is where the escaped trailer CTA used to sit.
        if (section) section.style.display = 'none';
        scroller.innerHTML = '';

        let genreId = 2; // Default Action
        if (item.genres && Array.isArray(item.genres) && item.genres.length > 0) {
            const g = item.genres[0];
            if (g && typeof g === 'object' && g.id) genreId = g.id;
        }

        try {
            const list = await window.cinemaApi.getByGenre(item.type || 'movie', genreId, 'imdb', 0, 14);
            const filtered = this.cleanItems(list).filter(m => String(m.id) !== String(item.id));
            scroller.innerHTML = '';
            if (!filtered || filtered.length === 0) {
                if (section) section.style.display = 'none';
                return;
            }
            filtered.forEach(m => {
                scroller.appendChild(this.createCardElement(m));
            });
            this.enableDragToScroll(scroller);
        } catch (e) {
            scroller.innerHTML = '';
            if (section) section.style.display = 'none';
            return;
        }

        // Only claim the vertical space once the cards are actually in the DOM.
        if (section) section.style.display = scroller.children.length > 0 ? 'block' : 'none';
    }

    /**
     * Load Movie By ID for Direct URL Deep-Linking
     */
    async loadMovieById(movieId, title, type = 'movie', pushHistory = false) {
        // Try searching by title first
        if (title) {
            try {
                const results = await window.cinemaApi.search(title);
                const found = results.find(m => String(m.id) === String(movieId));
                if (found) {
                    await this.openMovieDetails(found, pushHistory);
                    return;
                }
            } catch (e) {}
        }

        // Try from latest lists
        try {
            const list = type === 'serie' ? await window.cinemaApi.getLatestSeries(0, 40) : await window.cinemaApi.getLatestMovies(0, 40);
            const found = list.find(m => String(m.id) === String(movieId));
            if (found) {
                await this.openMovieDetails(found, pushHistory);
                return;
            }
        } catch (e) {}

        // Fallback to home feed
        this.navigate('home', false);
    }

    parseMovieDescription(raw) {
        if (!raw) return { story: 'خلاصه داستانی برای این عنوان در دسترس نیست.', meta: {} };

        let text = raw.trim();
        const meta = {};

        const extractField = (pattern) => {
            const match = text.match(pattern);
            return match ? match[1].trim().replace(/[,،\s]+$/, '') : null;
        };

        const persianName = extractField(/(?:نام پارسی سریال|نام فارسی سریال|نام پارسی فیلم|نام فارسی فیلم|نام فیلم|نام سریال|نام پارسی|نام فارسی)\s*:\s*([^:\n\r]+?)(?=\s*(?:ژانر|محصول|امتیاز|سایر عناوین|تاریخ|سال انتشار|رده سنی|زبان|کارگردان|ستارگان|بازیگران|فرمت|کیفیت|حجم|پخش|شبکه|روز پخش|خلاصه|داستان)|$)/i);
        const director = extractField(/(?:کارگردانان|کارگردان|سازندگان|سازنده)\s*:\s*([^:\n\r]+?)(?=\s*(?:ستارگان|بازیگران|فرمت|کیفیت|حجم|خلاصه|ژانر|محصول|رده سنی|زبان)|$)/i);
        const stars = extractField(/(?:ستارگان|بازیگران)\s*:\s*([^:\n\r]+?)(?=\s*(?:فرمت|کیفیت|حجم|خلاصه|کارگردان|پخش|شبکه|روز پخش|وضعیت)|$)/i);
        const network = extractField(/(?:پخش از شبکه|شبکه)\s*:\s*([^:\n\r]+?)(?=\s*(?:تعداد قسمت|روز پخش|وضعیت|فرمت|کیفیت|حجم|خلاصه|ستارگان|بازیگران)|$)/i);
        const broadcast = extractField(/(?:روز پخش|وضعیت پخش|وضعیت سریال)\s*:\s*([^:\n\r]+?)(?=\s*(?:ستارگان|بازیگران|فرمت|کیفیت|حجم|خلاصه|شبکه|کارگردان)|$)/i);
        const country = extractField(/(?:محصول کشور|محصول)\s*:\s*([^:\n\r]+?)(?=\s*(?:تاریخ انتشار|سال انتشار|رده سنی|زبان|کارگردان|ستارگان|پخش|فرمت)|$)/i);
        const language = extractField(/(?:زبان)\s*:\s*([^:\n\r]+?)(?=\s*(?:کارگردان|ستارگان|بازیگران|رده سنی|فرمت|کیفیت|خلاصه|پخش|تعداد)|$)/i);
        const ageLimit = extractField(/(?:رده سنی)\s*:\s*([^:\n\r]+?)(?=\s*(?:زبان|کارگردان|ستارگان|تاریخ انتشار|فرمت|کیفیت|پخش)|$)/i);
        const episodes = extractField(/(?:تعداد قسمت ها|تعداد قسمت‌ها|تعداد قسمت)\s*:\s*([^:\n\r]+?)(?=\s*(?:روز پخش|پخش|فرمت|کیفیت|حجم|خلاصه)|$)/i);

        if (persianName) meta.persianName = persianName.replace(/^(?:دانلود\s+(?:فیلم|سریال)\s*)+/i, '').trim();
        if (director) meta.director = director;
        if (stars) meta.stars = stars;
        if (network) meta.network = network;
        if (broadcast) meta.broadcast = broadcast;
        if (country) meta.country = country;
        if (language) meta.language = language;
        if (ageLimit) meta.ageLimit = ageLimit;
        if (episodes) meta.episodes = episodes;

        // Story Extraction (handles خلاصه سریال, خلاصه داستان, خلاصه فیلم, داستان, etc.)
        let story = '';
        const storyMatch = text.match(/(?:خلاصه داستان|خلاصه سریال|خلاصه فیلم|داستان سریال|داستان فیلم|خلاصه|داستان)\s*:\s*([\s\S]+)$/i);
        if (storyMatch) {
            story = storyMatch[1].trim();
        } else {
            story = text;
        }

        // Clean story of technical specs, spam, quality noise, and footer labels
        story = story
            .replace(/(?:زیرنویس چسبیده|دوبله پارسی|دوبله فارسی|وضعیت سریال|برای تماشای|جهت دانلود|این کلمه را سرچ|پخش از شبکه)[\s\S]*$/i, '')
            .replace(/کیفیت\s*\d+[\s\S]*?(?=(?:خلاصه|$))/gi, '')
            .replace(/^(?:نام اصلی|نام فیلم|نام سریال|نام پارسی فیلم|نام فارسی فیلم|نام پارسی|نام فارسی|امتیاز|ژانر|محصول|تاریخ|سال انتشار|رده سنی|زبان|کارگردان|ستارگان|بازیگران|فرمت|کیفیت|حجم|پخش|شبکه|روز پخش)[^:\n\r]*:\s*[^:\n\r]+/gmi, '')
            .replace(/\s+و\s*\.\.\.\s*$/, '...')
            .trim();

        if (!story || story.length < 5) {
            story = 'خلاصه داستانی برای این عنوان در دسترس نیست.';
        }

        return { story, meta };
    }

    /**
     * Render clean story synopsis and structured crew/metadata chips
     */
    renderMovieSynopsis(rawDescription, container) {
        if (!container) return;
        const { story, meta } = this.parseMovieDescription(rawDescription);

        let html = `<p class="movie-story-paragraph">${story}</p>`;

        const metaItems = [];
        if (meta.persianName) {
            metaItems.push({ icon: '🏷️', label: 'نام فارسی', value: meta.persianName });
        }
        if (meta.director) {
            metaItems.push({ icon: '🎬', label: 'کارگردان', value: meta.director });
        }
        if (meta.stars) {
            metaItems.push({ icon: '🌟', label: 'بازیگران', value: meta.stars, wide: true });
        }
        if (meta.network) {
            metaItems.push({ icon: '📺', label: 'شبکه پخش', value: meta.network });
        }
        if (meta.broadcast) {
            metaItems.push({ icon: '📅', label: 'وضعیت / روز پخش', value: meta.broadcast });
        }
        if (meta.country) {
            metaItems.push({ icon: '🌍', label: 'کشور سازنده', value: meta.country });
        }
        if (meta.language) {
            metaItems.push({ icon: '🗣️', label: 'زبان', value: meta.language });
        }
        if (meta.episodes) {
            metaItems.push({ icon: '🔢', label: 'تعداد قسمت‌ها', value: meta.episodes });
        }
        if (meta.ageLimit) {
            metaItems.push({ icon: '🔞', label: 'رده سنی', value: `+${meta.ageLimit.replace(/\+/g, '')}` });
        }

        if (metaItems.length > 0) {
            html += `
                <div class="movie-meta-grid">
                    ${metaItems.map(item => `
                        <div class="meta-item ${item.wide ? 'wide-item' : ''}">
                            <span class="meta-icon">${item.icon}</span>
                            <span class="meta-label">${item.label}:</span>
                            <span class="meta-value">${item.value}</span>
                        </div>
                    `).join('')}
                </div>
            `;
        }

        container.innerHTML = html;
    }

    renderCombinedMovieSources(upstreamSources, extraSources = {}, container) {
        if (!container) return;

        // Extract teaser from upstream if present
        const teaserSource = (upstreamSources || []).find(s => 
            (s.quality && (s.quality.includes('تیزر') || s.quality.toLowerCase().includes('trailer'))) ||
            (s.url && (s.url.toLowerCase().includes('tizer') || s.url.toLowerCase().includes('trailer')))
        );

        if (teaserSource && this.selectedMovie) {
            this.selectedMovie._teaserSource = teaserSource;
        }

        const cleanUpstream = (upstreamSources || []).filter(s => s !== teaserSource && !s.quality?.includes('تیزر') && !s.url?.toLowerCase().includes('tizer'));
        const dubbed = [...(extraSources.dubbed || [])];
        const subbed = [...(extraSources.subbed || [])];
        const original = [...(extraSources.original || [])];

        const movieDesc = (this.selectedMovie?.description || '').toLowerCase();
        const descHasSub = /زیرنویس|hardsub|softsub/i.test(movieDesc);
        const descHasDub = /دوبله|dubbed/i.test(movieDesc);

        cleanUpstream.forEach(s => {
            const audio = this.detectSourceAudio(s.quality, s.url);
            const isDub = audio.isDubbed || (!audio.isSubbed && descHasDub && !descHasSub);
            const isSub = !isDub && (audio.isSubbed || descHasSub);

            // Pass BOTH the label and the URL: the screener marker only exists in
            // the filename for most sources, and a bare `a() || b()` chain would
            // return the first (unmarked) result and drop it.
            const qualityClean = this.detectSourceQuality(s.quality, s.url) || s.quality || 'کیفیت اصلی';
            const enhanced = {
                ...s,
                quality: qualityClean,
                isDubbed: isDub,
                isSubbed: isSub
            };

            if (isDub) {
                dubbed.push(enhanced);
            } else if (isSub) {
                subbed.push(enhanced);
            } else {
                original.push(enhanced);
            }
        });

        // Deduplicate per audio category. Keying on the quality label alone also
        // swallowed real alternates: a 1080p MKV and a 1080p MP4, or two different
        // 480p files, collided and only the first survived. Identity is now
        // quality + audio category + container + URL, so truly identical rows are
        // still removed while alternate files stay in a stable, readable list.
        const deduplicateSources = (sourcesList, audioCategory = 'original') => {
            const seen = new Set();
            const result = [];
            sourcesList.forEach(src => {
                if (!src || !src.url) return;
                const quality = src.quality || 'کیفیت اصلی';
                const container = this.detectSourceContainer(src.url, src.type) || 'unknown';
                const url = String(src.url).trim();
                const key = `${quality}|${audioCategory}|${container}|${url}`;
                if (!seen.has(key)) {
                    seen.add(key);
                    result.push(src);
                }
            });
            return result;
        };

        const qualityRank = {
            '2160p (4K)': 1,
            '1080p': 2,
            '1080p x265': 3,
            '1080p 10bit': 4,
            '720p': 5,
            '720p x265': 6,
            '720p 10bit': 7,
            '480p': 8,
            'کیفیت اصلی': 9
        };
        // Highest quality first; among equal qualities put a browser-playable
        // source (MP4/WebM/HLS) before MKV, keeping quality ordering otherwise.
        const sortByQuality = (list) => list.sort((a, b) => {
            const qualityDiff = (qualityRank[a.quality] || 99) - (qualityRank[b.quality] || 99);
            if (qualityDiff !== 0) return qualityDiff;
            return this.getSourceContainerPreference(a) - this.getSourceContainerPreference(b);
        });

        const cleanDubbed = sortByQuality(deduplicateSources(dubbed, 'dubbed'));
        const cleanSubbed = sortByQuality(deduplicateSources(subbed, 'subbed'));
        const cleanOriginal = sortByQuality(deduplicateSources(original, 'original'));

        const tabs = [];
        if (cleanSubbed.length > 0) {
            tabs.push({ id: 'subbed', label: '💬 زیرنویس چسبیده', count: cleanSubbed.length, items: cleanSubbed, isSubbed: true });
        }
        if (cleanDubbed.length > 0) {
            tabs.push({ id: 'dubbed', label: '🎙️ دوبله فارسی', count: cleanDubbed.length, items: cleanDubbed, isDubbed: true });
        }
        if (cleanOriginal.length > 0) {
            tabs.push({ id: 'original', label: '🌐 نسخه اصلی', count: cleanOriginal.length, items: cleanOriginal });
        }

        if (tabs.length === 0) {
            container.innerHTML = '<p style="color: var(--text-secondary); text-align: center; padding: 1.5rem;">لینک‌های کیفیت به زودی قرار خواهند گرفت.</p>';
            return;
        }

        container.innerHTML = '';

        let activeTabId = tabs[0].id;
        const tabsHeader = document.createElement('div');
        tabsHeader.className = 'source-tabs-header';

        const contentContainer = document.createElement('div');
        contentContainer.className = 'source-tabs-content';

        const renderTabItems = (tabId) => {
            contentContainer.innerHTML = '';
            const activeTab = tabs.find(t => t.id === tabId) || tabs[0];
            activeTab.items.forEach(src => {
                const item = document.createElement('div');
                item.className = 'source-item';
                
                let badgeHtml = '';
                if (src.isDubbed) {
                    badgeHtml = '<span class="source-badge-dubbed">دوبله فارسی</span>';
                } else if (src.isSubbed) {
                    badgeHtml = '<span class="source-badge-subbed">زیرنویس چسبیده</span>';
                }
                const containerBadgeHtml = this.getSourceContainerBadgeHtml(src);

                item.innerHTML = `
                    <div class="source-label">
                        <span style="color: var(--accent-gold);">🎬</span>
                        <span>${src.quality || 'کیفیت استاندارد'}</span>
                        ${containerBadgeHtml}
                        ${badgeHtml}
                    </div>
                    <div class="source-buttons">
                        <button class="btn-play-online" data-url="${src.url}" data-quality="${src.quality || ''}">
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
                            پخش آنلاین
                        </button>
                        <button class="btn-copy" data-url="${src.url}">
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/></svg>
                            کپی لینک
                        </button>
                        <button type="button" class="btn-download-link" data-url="${src.url}">
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg>
                            دانلود مستقیم
                        </button>
                    </div>
                `;

                // One screener marker per row: stops free-access.js from adding a
                // duplicate badge on top of the «• 🎥 نسخه پردهای» in the label.
                this.markScreenerRow(item, src.quality);

                item.querySelector('.btn-play-online').addEventListener('click', (e) => {
                    if (!this.checkSubscriptionAccess('برای پخش آنلاین فیلم، لطفاً اشتراک تهیه کنید.')) return;
                    const url = e.currentTarget.dataset.url;
                    const quality = e.currentTarget.dataset.quality;
                    window.mxPlayer.play(this.selectedMovie, url, quality, activeTab.items, src.type);
                });

                item.querySelector('.btn-copy').addEventListener('click', (e) => {
                    if (!this.checkSubscriptionAccess('برای دسترسی و کپی لینک، لطفاً اشتراک تهیه کنید.')) return;
                    const url = e.currentTarget.dataset.url;
                    navigator.clipboard.writeText(url).then(() => {
                        this.showToast('لینک استریم با موفقیت کپی شد! (قابل پخش در VLC و PotPlayer)');
                    });
                });

                item.querySelector('.btn-download-link').addEventListener('click', (e) => {
                    e.preventDefault();
                    if (!this.checkSubscriptionAccess('برای دانلود مستقیم فیلم، لطفاً اشتراک تهیه کنید.')) {
                        return;
                    }
                    const downloadUrl = e.currentTarget.dataset.url;
                    if (downloadUrl) {
                        window.open(downloadUrl, '_blank', 'noopener,noreferrer');
                    }
                });

                contentContainer.appendChild(item);
            });
        };

        tabs.forEach(tab => {
            const tabBtn = document.createElement('button');
            const isDub = tab.id === 'dubbed';
            const isSub = tab.id === 'subbed';
            tabBtn.className = `source-tab-btn ${isDub ? 'tab-dubbed' : ''} ${isSub ? 'tab-subbed' : ''} ${tab.id === activeTabId ? 'active' : ''}`;
            tabBtn.innerHTML = `
                <span>${tab.label}</span>
                <span class="source-tab-badge">${tab.count}</span>
            `;

            tabBtn.addEventListener('click', () => {
                activeTabId = tab.id;
                tabsHeader.querySelectorAll('.source-tab-btn').forEach(b => b.classList.remove('active'));
                tabBtn.classList.add('active');
                renderTabItems(tab.id);
            });

            tabsHeader.appendChild(tabBtn);
        });

        if (tabs.length > 1) {
            container.appendChild(tabsHeader);
        }
        container.appendChild(contentContainer);
        renderTabItems(activeTabId);
    }

    renderMovieSources(sources, container) {
        return this.renderCombinedMovieSources(sources, {}, container);
    }

    /**
     * /api/extra-sources requires a session and answers 401 for guests. The
     * detail page used to call it for every visitor and log a console 401 before
     * falling back to empty lists; skip the request when we know nobody is logged in.
     */
    shouldSkipExtraSources() {
        try {
            return !!(window.authManager && typeof window.authManager.isLoggedIn === 'function' && !window.authManager.isLoggedIn());
        } catch (e) {
            return false;
        }
    }

    /**
     * Helpers for Serie Season & Episode Parsing and Normalization
     */
    normalizeDigits(str) {
        if (!str) return '';
        return String(str)
            .replace(/[۰٠]/g, '0')
            .replace(/[۱١]/g, '1')
            .replace(/[۲٢]/g, '2')
            .replace(/[۳٣]/g, '3')
            .replace(/[۴٤]/g, '4')
            .replace(/[۵٥]/g, '5')
            .replace(/[۶٦]/g, '6')
            .replace(/[۷٧]/g, '7')
            .replace(/[۸٨]/g, '8')
            .replace(/[۹٩]/g, '9');
    }

    toPersianDigits(n) {
        if (n === undefined || n === null) return '';
        // Latin/ASCII digits -> Persian digits (۰۱۲۳۴۵۶۷۸۹). normalizeDigits() does
        // the opposite (Persian/Arabic -> Latin) and was used here by mistake, so
        // Persian labels rendered as «فصل 1» / «1 کیفیت» instead of «فصل ۱» / «۱ کیفیت».
        const persianDigits = '۰۱۲۳۴۵۶۷۸۹';
        return this.normalizeDigits(String(n)).replace(/[0-9]/g, d => persianDigits[Number(d)]);
    }

    /**
     * Container of a media file, read from the URL path first.
     *
     * The upstream `type` field cannot be trusted: item 36351 lists `.mp4` URLs
     * whose `type` says "mkv". What the browser receives is decided by the URL path,
     * so its extension wins; `type` is only a fallback for extension-less CDN URLs.
     * Returns a lowercase extension such as 'mp4' / 'mkv' / 'm3u8', or '' if unknown.
     */
    detectSourceContainer(url, typeHint = '') {
        const raw = String(url || '').trim();
        let path = raw.split(/[?#]/)[0];
        try {
            path = new URL(raw, 'https://mwri.app').pathname || path;
        } catch (e) {}
        try {
            path = decodeURIComponent(path);
        } catch (e) {}

        const MEDIA_EXTENSIONS = ['mp4', 'm4v', 'mkv', 'mk3d', 'webm', 'm3u8', 'mov', 'avi', 'flv', 'wmv', 'mpg', 'mpeg', 'ogv', 'ogg', '3gp', 'ts'];
        const extMatch = path.toLowerCase().match(/\.([a-z0-9]{2,5})$/);
        if (extMatch && MEDIA_EXTENSIONS.indexOf(extMatch[1]) !== -1) {
            return extMatch[1] === 'mk3d' ? 'mkv' : extMatch[1];
        }

        const hint = String(typeHint || '').toLowerCase();
        if (/m3u8|mpegurl|hls/.test(hint)) return 'm3u8';
        if (/webm/.test(hint)) return 'webm';
        if (/matroska|mkv/.test(hint)) return 'mkv';
        if (/mp4|m4v/.test(hint)) return 'mp4';
        if (/quicktime|\bmov\b/.test(hint)) return 'mov';
        if (/avi/.test(hint)) return 'avi';
        return '';
    }

    /** True when the file is a Matroska container browsers cannot demux. */
    isMkvSource(url, typeHint = '') {
        return this.detectSourceContainer(url, typeHint) === 'mkv';
    }

    /** True for containers the browser <video> element can play directly. */
    isBrowserPlayableSource(url, typeHint = '') {
        const container = this.detectSourceContainer(url, typeHint);
        return ['mp4', 'm4v', 'webm', 'm3u8', 'mov', 'ogv', 'ogg', '3gp', 'ts'].indexOf(container) !== -1;
    }

    /**
     * Sort order preference inside one quality tier: browser-playable sources
     * first, unknown containers in the middle, MKV last.
     */
    getSourceContainerPreference(src) {
        if (!src) return 1;
        if (this.isBrowserPlayableSource(src.url, src.type)) return 0;
        if (this.isMkvSource(src.url, src.type)) return 2;
        return 1;
    }

    /**
     * Small container badge shown on each source row so the user knows before
     * clicking whether the file plays in the browser or needs the app/download.
     * Styling stays inline here (no style.css change): style.css is owned elsewhere.
     */
    getSourceContainerBadgeHtml(src) {
        if (!src) return '';
        const container = this.detectSourceContainer(src.url, src.type);
        if (!container) return '';
        const isMkv = container === 'mkv';
        const isPlayable = this.isBrowserPlayableSource(src.url, src.type);
        if (!isMkv && !isPlayable) return '';

        const label = isMkv
            ? 'MKV • فقط اپ/دانلود'
            : `${container.toUpperCase()} • پخش در مرورگر`;
        const cls = isMkv
            ? 'source-container-badge source-container-badge--mkv'
            : 'source-container-badge source-container-badge--playable';
        const colors = isMkv
            ? 'background: rgba(245, 158, 11, 0.18); color: #fbbf24; border: 1px solid rgba(245, 158, 11, 0.4);'
            : 'background: rgba(16, 185, 129, 0.18); color: #34d399; border: 1px solid rgba(16, 185, 129, 0.4);';
        const title = isMkv
            ? 'این فایل Matroska است و در مرورگر وب پخش نمی‌شود؛ در اپلیکیشن یا با دانلود تماشا کنید'
            : 'این فایل در مرورگر وب پخش می‌شود';
        return `<span class="${cls}" title="${title}" style="${colors} padding: 0.15rem 0.5rem; border-radius: 6px; font-size: 0.72rem; font-weight: 700; white-space: nowrap; margin-right: 0.5rem;">${label}</span>`;
    }

    detectSourceQuality(text, url = '') {
        const label = this.detectSourceQualityBase(text, url);
        return this.withScreenerSuffix(label, `${text || ''} ${url || ''}`);
    }

    /**
     * Appends the screener marker to an already-detected quality label.
     *
     * Why here: both the movie list and the series list funnel through
     * detectSourceQuality, and the series path replaces the upstream quality
     * string with this result — so a marker added anywhere else is lost there.
     * Adding the marker here also keeps the series dedupe key distinct, so a
     * clean 1080p and a 1080p.CAM are no longer collapsed into one entry.
     */
    withScreenerSuffix(label, haystack) {
        if (!label) return label;
        if (label.indexOf('پرده') !== -1) return label;
        const raw = String(haystack || '').replace(/%[0-9A-Fa-f]{2}/g, ' ');
        // Whole-token match only: "camera"/"tsc"/"scrubs" must not match.
        const isScreener = /(^|[^a-z0-9])(dvdscr|hdts|screener|cam|tc|ts|scr)([^a-z0-9]|$)/i.test(raw) || raw.indexOf('پرده') !== -1;
        return isScreener ? `${label} • 🎥 نسخه پردهای` : label;
    }

    /**
     * Tags a rendered source row whose label already carries the screener marker.
     *
     * Why: js/free-access.js (the temporary campaign script) appends its own
     * «🎥 نسخه پردهای (کیفیت پایین)» badge to every `.source-item` whose text or
     * URL looks like a screener copy. The label built by detectSourceQuality now
     * contains the Persian word «پرده» itself, so that script stacks a SECOND
     * marker on the same row — and one more next to each `[data-url]` button.
     * free-access.js skips rows that carry `data-mwri-screener="1"` (badgeRow)
     * and every descendant of such a row (badgeLink -> marked()), so tagging the
     * row here leaves exactly one marker on screen while the label stays
     * self-contained once the campaign script is gone.
     */
    markScreenerRow(rowEl, label) {
        if (!rowEl || typeof rowEl.setAttribute !== 'function') return;
        if (typeof label !== 'string' || label.indexOf('پرده') === -1) return;
        rowEl.setAttribute('data-mwri-screener', '1');
    }

    detectSourceQualityBase(text, url = '') {
        const combined = `${text || ''} ${url || ''}`.toLowerCase();
        if (!combined.trim()) return '';
        const norm = this.normalizeDigits(combined);
        let res = '';
        if (/2160p|4k|uhd/i.test(norm)) res = '2160p (4K)';
        else if (/1080p|1080|fhd/i.test(norm)) res = '1080p';
        // `hd` must be a whole token: as a bare substring it matched HDCAM / HDRip /
        // HDTS file names and promoted a 480p cam copy to «720p» (and the two rows
        // then collided in deduplicateSources, so the 480p source vanished).
        else if (/720p|720|(?:^|[^a-z0-9])hd(?:[^a-z0-9]|$)/i.test(norm)) res = '720p';
        else if (/480p|480|sd/i.test(norm)) res = '480p';
        if (!res) return '';

        const isX265 = /x265|hevc|h\.265/i.test(norm);
        const is10Bit = /10bit|10-bit/i.test(norm);
        if (isX265 && is10Bit) return `${res} x265 10bit`;
        if (isX265) return `${res} x265`;
        if (is10Bit) return `${res} 10bit`;
        return res;
    }

    detectSourceAudio(text, url = '') {
        const combined = `${text || ''} ${url || ''}`.toLowerCase();
        const isDubbed = /دوبله|dubbed|farsi\s*dub|fa_dub/i.test(combined);
        const isSubbed = !isDubbed && /زیرنویس|hardsub|softsub|sub/i.test(combined);
        return { isDubbed, isSubbed };
    }

    parseSeasonInfo(rawTitle, fallbackIndex = 1) {
        const raw = (rawTitle || '').trim();
        const normalized = this.normalizeDigits(raw).toLowerCase();

        // 1. Specials, documentaries, behind the scenes, trailers (always sorted at the end)
        const isSpecial = /(?:mostanad|مستند|پشت\s*صحنه|بخش\s*ویژه|ویژه|special|extra|bonus|trailer|تریلر)/i.test(normalized);
        if (isSpecial) {
            return {
                seasonNumber: 9999,
                title: 'مستند و پشت صحنه',
                isSpecial: true,
                rawTitle: raw
            };
        }

        // 2. Persian ordinal words
        const PERSIAN_ORDINALS = [
            { word: 'بیست و پنجم', num: 25 },
            { word: 'بیست و چهارم', num: 24 },
            { word: 'بیست و سوم', num: 23 },
            { word: 'بیست و دوم', num: 22 },
            { word: 'بیست و یکم', num: 21 },
            { word: 'بیستم', num: 20 },
            { word: 'نوزدهم', num: 19 },
            { word: 'هجدهم', num: 18 },
            { word: 'هفدهم', num: 17 },
            { word: 'شانزدهم', num: 16 },
            { word: 'پانزدهم', num: 15 },
            { word: 'چهاردهم', num: 14 },
            { word: 'سیزدهم', num: 13 },
            { word: 'دوازدهم', num: 12 },
            { word: 'یازدهم', num: 11 },
            { word: 'دهم', num: 10 },
            { word: 'نهم', num: 9 },
            { word: 'هشتم', num: 8 },
            { word: 'هفتم', num: 7 },
            { word: 'ششم', num: 6 },
            { word: 'پنجم', num: 5 },
            { word: 'چهارم', num: 4 },
            { word: 'سوم', num: 3 },
            { word: 'دوم', num: 2 },
            { word: 'اول', num: 1 },
            { word: 'نخست', num: 1 }
        ];

        for (const item of PERSIAN_ORDINALS) {
            const regex = new RegExp(`(?:فصل\\s*)?${item.word}`, 'i');
            if (regex.test(normalized)) {
                return {
                    seasonNumber: item.num,
                    title: `فصل ${this.toPersianDigits(item.num)}`,
                    isSpecial: false,
                    rawTitle: raw
                };
            }
        }

        // 3. Numeric season patterns: فصل 4, season 4, s04, 4 فصل
        const numMatch = normalized.match(/(?:فصل|season|s)\s*[:\-_]?\s*(\d+)/i) ||
                         normalized.match(/(\d+)\s*فصل/i);
        if (numMatch) {
            const num = parseInt(numMatch[1], 10);
            return {
                seasonNumber: num,
                title: `فصل ${this.toPersianDigits(num)}`,
                isSpecial: false,
                rawTitle: raw
            };
        }

        // 4. Fallback index
        return {
            seasonNumber: fallbackIndex,
            title: `فصل ${this.toPersianDigits(fallbackIndex)}`,
            isSpecial: false,
            rawTitle: raw
        };
    }

    parseEpisodeNumber(epTitle, fallbackIndex = 1) {
        const raw = (epTitle || '').trim();
        const norm = this.normalizeDigits(raw);

        // Pure number: "1", " 01 ", "12"
        const pureNumMatch = norm.match(/^(\d+)$/);
        if (pureNumMatch) {
            const n = parseInt(pureNumMatch[1], 10);
            return {
                episodeNumber: n,
                title: `قسمت ${this.toPersianDigits(n)}`
            };
        }

        // "قسمت 5" or "Ep 5" or "E05"
        const epMatch = norm.match(/(?:قسمت|episode|ep|e)\s*[:\-_]?\s*(\d+)/i) ||
                        norm.match(/(\d+)\s*(?:قسمت)/i);
        if (epMatch) {
            const num = parseInt(epMatch[1], 10);
            return {
                episodeNumber: num,
                title: `قسمت ${this.toPersianDigits(num)}`
            };
        }

        // Standalone number in title
        const anyNum = norm.match(/\b(\d+)\b/);
        if (anyNum) {
            const num = parseInt(anyNum[1], 10);
            return {
                episodeNumber: num,
                title: `قسمت ${this.toPersianDigits(num)}`
            };
        }

        // Custom non-numeric title (e.g. "پشت صحنه")
        return {
            episodeNumber: fallbackIndex,
            title: raw || `قسمت ${this.toPersianDigits(fallbackIndex)}`,
            isCustomTitle: true
        };
    }

    groupRawSerieSeasons(rawFolders) {
        if (!Array.isArray(rawFolders) || rawFolders.length === 0) return [];

        const seasonsMap = new Map();

        rawFolders.forEach((folder, fIdx) => {
            if (!folder) return;
            const seasonInfo = this.parseSeasonInfo(folder.title, fIdx + 1);
            const sKey = seasonInfo.isSpecial ? `special_${seasonInfo.seasonNumber}` : `season_${seasonInfo.seasonNumber}`;

            if (!seasonsMap.has(sKey)) {
                seasonsMap.set(sKey, {
                    seasonNumber: seasonInfo.seasonNumber,
                    title: seasonInfo.title,
                    isSpecial: seasonInfo.isSpecial,
                    episodesMap: new Map()
                });
            }

            const seasonObj = seasonsMap.get(sKey);
            const folderQuality = this.detectSourceQuality(folder.title);
            const folderAudio = this.detectSourceAudio(folder.title, '');

            const episodes = folder.episodes || [];
            episodes.forEach((ep, epIdx) => {
                if (!ep) return;
                const epInfo = this.parseEpisodeNumber(ep.title, epIdx + 1);
                const epKey = epInfo.isCustomTitle ? `custom_${ep.title}` : `ep_${epInfo.episodeNumber}`;

                if (!seasonObj.episodesMap.has(epKey)) {
                    seasonObj.episodesMap.set(epKey, {
                        episodeNumber: epInfo.episodeNumber,
                        title: epInfo.title,
                        rawTitle: ep.title,
                        image: ep.image || '',
                        duration: ep.duration || '',
                        sources: []
                    });
                }

                const epObj = seasonObj.episodesMap.get(epKey);
                const sources = ep.sources || [];

                sources.forEach(src => {
                    if (!src || !src.url) return;

                    // Quality precedence: source.quality + source.url -> folder.title -> fallback
                    // (one call with both inputs so the screener marker is not lost)
                    const srcQuality = this.detectSourceQuality(src.quality, src.url) ||
                                       folderQuality ||
                                       'کیفیت اصلی';

                    // Audio detection
                    const srcAudio = this.detectSourceAudio(src.quality, src.url);
                    const serieDesc = (this.selectedMovie?.description || '').toLowerCase();
                    const descHasSub = /زیرنویس|hardsub|softsub/i.test(serieDesc);
                    const isDubbed = srcAudio.isDubbed || folderAudio.isDubbed;
                    const isSubbed = !isDubbed && (srcAudio.isSubbed || folderAudio.isSubbed || descHasSub);

                    // Check duplicate URL or duplicate identical quality for the same audio type (prevent 2x 720p dubbing)
                    const exists = epObj.sources.some(s => s.url === src.url);
                    // Same quality + audio is only a duplicate inside the SAME
                    // container: keep a 1080p MP4 next to a 1080p MKV alternate.
                    const duplicateQualityExists = epObj.sources.some(s => 
                        s.quality === srcQuality && 
                        Boolean(s.isDubbed) === Boolean(isDubbed) && 
                        Boolean(s.isSubbed) === Boolean(isSubbed) &&
                        this.detectSourceContainer(s.url, s.type) === this.detectSourceContainer(src.url, src.type)
                    );
                    if (!exists && !duplicateQualityExists) {
                        epObj.sources.push({
                            ...src,
                            quality: srcQuality,
                            isDubbed,
                            isSubbed
                        });
                    }
                });
            });
        });

        const qualityRank = {
            '2160p (4K)': 1,
            '1080p': 2,
            '1080p x265': 3,
            '1080p 10bit': 4,
            '720p': 5,
            '720p x265': 6,
            '720p 10bit': 7,
            '480p': 8,
            'کیفیت اصلی': 9
        };

        // Sort seasons: numbered seasons (1, 2, 3...) first, specials (documentary) always at the bottom
        const sortedSeasons = Array.from(seasonsMap.values()).sort((a, b) => {
            if (a.isSpecial && !b.isSpecial) return 1;
            if (!a.isSpecial && b.isSpecial) return -1;
            return a.seasonNumber - b.seasonNumber;
        });

        sortedSeasons.forEach(season => {
            const sortedEpisodes = Array.from(season.episodesMap.values()).sort((a, b) => a.episodeNumber - b.episodeNumber);
            sortedEpisodes.forEach(ep => {
                // Sort sources inside episode: 1080p > 720p > 480p, subbed/dubbed prioritized over raw
                ep.sources.sort((a, b) => {
                    const rankA = qualityRank[a.quality] || 99;
                    const rankB = qualityRank[b.quality] || 99;
                    if (rankA !== rankB) return rankA - rankB;
                    const priorityA = a.isSubbed ? 1 : (a.isDubbed ? 2 : 3);
                    const priorityB = b.isSubbed ? 1 : (b.isDubbed ? 2 : 3);
                    if (priorityA !== priorityB) return priorityA - priorityB;
                    return this.getSourceContainerPreference(a) - this.getSourceContainerPreference(b);
                });
            });
            season.episodes = sortedEpisodes;
            delete season.episodesMap;
        });

        return sortedSeasons;
    }

    renderActiveSeasonEpisodes(season, container) {
        if (!container) return;
        container.innerHTML = '';

        const episodes = season.episodes || [];
        if (episodes.length === 0) {
            container.innerHTML = '<p style="color: var(--text-secondary); text-align: center; padding: 2rem;">قسمتی در این فصل ثبت نشده است.</p>';
            return;
        }

        episodes.forEach((ep, epIdx) => {
            const epWrapper = document.createElement('div');
            epWrapper.className = 'episode-accordion';

            const sources = ep.sources || [];
            const qualityCountText = sources.length > 0 ? `${this.toPersianDigits(sources.length)} کیفیت` : 'بدون کیفیت';

            // Audio presence badges in episode header
            const hasDub = sources.some(s => s.isDubbed);
            const hasSub = sources.some(s => s.isSubbed);

            let tagsHtml = '';
            if (hasDub) tagsHtml += '<span class="ep-tag-dub">دوبله</span>';
            if (hasSub) tagsHtml += '<span class="ep-tag-sub">زیرنویس</span>';

            epWrapper.innerHTML = `
                <div class="episode-header">
                    <div class="episode-header-title">
                        <span>🎬</span>
                        <span>${ep.title}</span>
                        <div class="ep-audio-tags">${tagsHtml}</div>
                        <span class="episode-badge-count">${qualityCountText}</span>
                    </div>
                    <span class="episode-arrow">▼</span>
                </div>
                <div class="episode-panel"></div>
            `;

            const epHeader = epWrapper.querySelector('.episode-header');
            const epPanel = epWrapper.querySelector('.episode-panel');

            epHeader.addEventListener('click', () => {
                epWrapper.classList.toggle('open');
            });

            if (sources.length === 0) {
                epPanel.innerHTML = '<p style="color: var(--text-muted); font-size: 0.85rem; padding: 0.75rem; text-align: center;">لینکی برای این قسمت موجود نیست.</p>';
            } else {
                sources.forEach(src => {
                    const epItem = document.createElement('div');
                    epItem.className = 'source-item';
                    epItem.style.background = 'var(--bg-surface)';

                    let badgeHtml = '';
                    if (src.isDubbed) {
                        badgeHtml = '<span class="source-badge-dubbed">🎙️ دوبله فارسی</span>';
                    } else if (src.isSubbed) {
                        badgeHtml = '<span class="source-badge-subbed">💬 زیرنویس چسبیده</span>';
                    }
                    const containerBadgeHtml = this.getSourceContainerBadgeHtml(src);

                    epItem.innerHTML = `
                        <div class="source-label">
                            <span style="color: var(--accent-gold);">🎬</span>
                            <span style="font-weight: 700;">${src.quality || 'کیفیت اصلی'}</span>
                            ${containerBadgeHtml}
                            ${badgeHtml}
                        </div>
                        <div class="source-buttons">
                            <button class="btn-play-online" data-url="${src.url}" data-quality="${src.quality || ''}">
                                <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
                                پخش آنلاین
                            </button>
                            <button class="btn-copy" data-url="${src.url}">کپی لینک</button>
                            <button type="button" class="btn-download-link" data-url="${src.url}">دانلود مستقیم</button>
                        </div>
                    `;

                    // One screener marker per row (see markScreenerRow).
                    this.markScreenerRow(epItem, src.quality);

                    // Play Episode Online with MX Player
                    epItem.querySelector('.btn-play-online').addEventListener('click', (e) => {
                        if (!this.checkSubscriptionAccess('برای پخش آنلاین سریال، لطفاً اشتراک تهیه کنید.')) return;
                        const url = e.currentTarget.dataset.url;
                        const quality = e.currentTarget.dataset.quality;
                        const epMovie = {
                            ...this.selectedMovie,
                            id: `${this.selectedMovie.id}_s${season.seasonNumber}_ep${ep.episodeNumber || epIdx + 1}`,
                            title: `${this.selectedMovie.title} - ${season.title} - ${ep.title}`
                        };
                        window.mxPlayer.play(epMovie, url, quality, sources, src.type);
                    });

                    epItem.querySelector('.btn-copy').addEventListener('click', (e) => {
                        if (!this.checkSubscriptionAccess('برای دسترسی به لینک‌های دانلود، لطفاً اشتراک تهیه کنید.')) return;
                        const url = e.currentTarget.dataset.url;
                        navigator.clipboard.writeText(url).then(() => {
                            this.showToast('لینک قسمت با موفقیت کپی شد!');
                        });
                    });

                    epItem.querySelector('.btn-download-link').addEventListener('click', (e) => {
                        e.preventDefault();
                        if (!this.checkSubscriptionAccess('برای دانلود این قسمت، لطفاً اشتراک تهیه کنید.')) {
                            return;
                        }
                        const downloadUrl = e.currentTarget.dataset.url;
                        if (downloadUrl) {
                            window.open(downloadUrl, '_blank', 'noopener,noreferrer');
                        }
                    });

                    epPanel.appendChild(epItem);
                });
            }

            container.appendChild(epWrapper);
        });
    }

    renderCombinedSerieSeasons(upstreamSeasons, extraSources = {}, container) {
        if (!container) return;

        const allRawFolders = [
            ...(Array.isArray(upstreamSeasons) ? upstreamSeasons : []),
            ...(Array.isArray(extraSources?.seasons) ? extraSources.seasons : [])
        ];

        if (allRawFolders.length === 0) {
            if (this.selectedMovie?.sources?.length > 0) {
                this.renderCombinedMovieSources(this.selectedMovie.sources, extraSources, container);
                return;
            }
            container.innerHTML = '<p style="color: var(--text-secondary); text-align: center; padding: 1.5rem;">هیچ قسمتی برای این سریال ثبت نشده است.</p>';
            return;
        }

        // Intelligently group and consolidate messy folders into clean unique seasons
        const cleanSeasons = this.groupRawSerieSeasons(allRawFolders);
        if (!cleanSeasons || cleanSeasons.length === 0) {
            container.innerHTML = '<p style="color: var(--text-secondary); text-align: center; padding: 1.5rem;">هیچ قسمتی برای این سریال ثبت نشده است.</p>';
            return;
        }

        container.innerHTML = '';

        let activeSeasonIndex = 0;

        // 1. Netflix / Apple TV+ Metallic Pill Segments Navigation
        if (cleanSeasons.length > 1) {
            const pillsNav = document.createElement('div');
            pillsNav.className = 'season-pills-bar';

            cleanSeasons.forEach((season, sIdx) => {
                const pill = document.createElement('button');
                pill.className = `season-tab-pill ${season.isSpecial ? 'special-pill' : ''} ${sIdx === 0 ? 'active' : ''}`;
                pill.dataset.seasonIdx = sIdx;

                const specialIcon = season.isSpecial ? '<span style="font-size: 0.85rem;">✨</span> ' : '';
                pill.innerHTML = `
                    <span class="pill-label">${specialIcon}${season.title}</span>
                    <span class="season-pill-badge">${this.toPersianDigits(season.episodes.length)} قسمت</span>
                `;

                pill.addEventListener('click', (e) => {
                    if (pillsNav.classList.contains('is-dragging') || pillsNav._suppressClick) {
                        e.preventDefault();
                        e.stopPropagation();
                        return;
                    }
                    if (activeSeasonIndex === sIdx) return;
                    activeSeasonIndex = sIdx;

                    pillsNav.querySelectorAll('.season-tab-pill').forEach(p => p.classList.remove('active'));
                    pill.classList.add('active');

                    // Smoothly center the clicked pill in the scrollable bar
                    pill.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });

                    // Smooth transition to active season's episodes
                    episodesContainer.style.opacity = '0';
                    episodesContainer.style.transform = 'translateY(6px)';
                    setTimeout(() => {
                        this.renderActiveSeasonEpisodes(cleanSeasons[activeSeasonIndex], episodesContainer);
                        episodesContainer.style.opacity = '1';
                        episodesContainer.style.transform = 'translateY(0)';
                    }, 120);
                });

                pillsNav.appendChild(pill);
            });

            this.enableDragToScroll(pillsNav);
            container.appendChild(pillsNav);
        }

        // 2. Active Season Episodes Container (Direct Netflix-style episode drill-down)
        const episodesContainer = document.createElement('div');
        episodesContainer.className = 'season-episodes-container';
        episodesContainer.style.transition = 'opacity 0.2s ease, transform 0.2s ease';
        container.appendChild(episodesContainer);

        // Initial render for Season 1
        this.renderActiveSeasonEpisodes(cleanSeasons[0], episodesContainer);
    }

    renderSerieSeasons(seasons, container) {
        return this.renderCombinedSerieSeasons(seasons, {}, container);
    }

    /**
     * User 3-Lists Management
     */
    updateModalListButtons(itemId) {
        ['favorites', 'watched', 'watchLater'].forEach(listKey => {
            const btnId = `btn-${listKey === 'watchLater' ? 'later' : (listKey === 'favorites' ? 'fav' : 'watched')}`;
            const btn = document.getElementById(btnId);
            if (!btn) return;
            const inList = window.authManager.isInList(listKey, itemId);
            btn.classList.toggle('active', inList);
        });
    }

    renderUserList(listName) {
        const grid = document.getElementById('user-lists-grid');
        grid.innerHTML = '';

        if (!window.authManager.isLoggedIn()) {
            grid.innerHTML = `
                <div class="empty-state" style="grid-column: 1/-1;">
                    <div class="empty-state-icon">🔒</div>
                    <h3>وارد حساب کاربری خود شوید</h3>
                    <p style="margin-bottom: 1.5rem;">برای مشاهده و مدیریت لیست‌های علاقه‌مندی، دیده‌شده‌ها و بعداً می‌بینم، لطفاً وارد شوید.</p>
                    <button class="btn-primary" onclick="window.app.openAuthModal('login')">ورود / ثبت‌نام</button>
                </div>
            `;
            return;
        }

        const items = window.authManager.getUserList(listName);
        this.updateUserListCounts();

        if (!items || items.length === 0) {
            const emptyIcons = { favorites: '❤️', watched: '👁️', watchLater: '⏱️' };
            const emptyDescs = {
                favorites: 'هنوز فیلم یا سریالی را به علاقه‌مندی‌ها اضافه نکرده‌اید. با انتخاب گزینه قلب روی فیلم‌ها، آنها را در این بخش ذخیره کنید.',
                watched: 'هنوز موردی به دیده‌شده‌ها اضافه نشده است. فیلم‌هایی که تماشا کرده‌اید را ثبت کنید تا تاریخچه تماشای خود را داشته باشید.',
                watchLater: 'لیست بعداً می‌بینم خالی است. عناوین جذاب را برای تماشا در فرصت مناسب ذخیره کنید.'
            };
            grid.innerHTML = `
                <div class="empty-state" style="grid-column: 1/-1;">
                    <div class="empty-state-icon">${emptyIcons[listName] || '📁'}</div>
                    <h3>لیست «${this.getListLabel(listName)}» خالی است</h3>
                    <p style="margin-bottom: 1.5rem; max-width: 440px; margin-left: auto; margin-right: auto; line-height: 1.6; color: var(--text-secondary);">${emptyDescs[listName] || 'با کلیک روی هر فیلم یا سریال، می‌توانید آن را به این لیست اضافه کنید.'}</p>
                    <button class="btn-primary" onclick="window.app.navigate('movies')">کاوش در فیلم‌های سینمایی</button>
                </div>
            `;
            return;
        }

        items.forEach(item => {
            const card = this.createCardElement(item);
            
            // Add Instant 1-Click Remove Button on My Lists cards
            const removeBtn = document.createElement('button');
            removeBtn.className = 'card-remove-btn';
            removeBtn.title = 'حذف از این لیست';
            removeBtn.setAttribute('aria-label', 'حذف از این لیست');
            removeBtn.innerHTML = '✕';
            removeBtn.addEventListener('click', async (e) => {
                e.preventDefault();
                e.stopPropagation();
                try {
                    await window.authManager.toggleList(listName, item);
                    this.showToast(`«${item.title}» از لیست ${this.getListLabel(listName)} حذف شد`);
                    card.style.transition = 'all 0.25s ease';
                    card.style.opacity = '0';
                    card.style.transform = 'scale(0.8)';
                    setTimeout(() => {
                        this.renderUserList(listName);
                    }, 250);
                } catch (err) {
                    this.showToast('خطا در حذف آیتم');
                }
            });

            const posterWrap = card.querySelector('.card-poster-wrap');
            if (posterWrap) posterWrap.appendChild(removeBtn);

            grid.appendChild(card);
        });
    }

    updateUserListCounts() {
        ['favorites', 'watched', 'watchLater'].forEach(listKey => {
            const countEl = document.getElementById(`count-${listKey}`);
            if (countEl) {
                const list = window.authManager.getUserList(listKey);
                countEl.textContent = list ? list.length : 0;
            }
        });
    }

    getListLabel(listKey) {
        switch (listKey) {
            case 'favorites': return 'علاقه‌مندی‌ها';
            case 'watched': return 'دیده‌شده‌ها';
            case 'watchLater': return 'بعداً می‌بینم';
            default: return listKey;
        }
    }

    /**
     * True while the temporary free-access campaign (js/free-access.js) is running.
     *
     * During the campaign that script patches hasActiveSubscription() to true, so the
     * «buy a plan» prompt and the VIP expiry gauge would contradict what the banner
     * tells the user. Every caller must degrade to the previous behaviour when
     * MwriFreeAccess is absent or the campaign window has closed.
     */
    isFreeCampaignActive() {
        const freeAccess = window.MwriFreeAccess;
        return !!(freeAccess && freeAccess.active);
    }

    checkSubscriptionAccess(actionMessage = 'برای تماشا و دانلود فیلم‌ها، لطفاً اشتراک ویژه تهیه کنید.') {
        if (!window.authManager || !window.authManager.isLoggedIn()) {
            this.openAuthModal('signup');
            this.showAuthAlert('برای تماشا و دانلود فیلم و سریال، لطفاً ابتدا وارد حساب کاربری خود شوید یا ثبت‌نام کنید.', 'error');
            return false;
        }
        if (window.authManager.isBlocked && window.authManager.isBlocked()) {
            this.showToast('حساب کاربری شما مسدود شده است. لطفاً با پشتیبانی در ارتباط باشید.');
            return false;
        }
        if (!window.authManager.hasActiveSubscription()) {
            this.showToast(actionMessage);
            this.openSubscriptionModal();
            return false;
        }
        return true;
    }

    requireAuth(actionMessage = 'برای دسترسی به این بخش، لطفاً وارد حساب خود شوید (یا ثبت‌نام کنید).') {
        if (window.authManager.isLoggedIn()) {
            return true;
        }
        this.openAuthModal('signup');
        this.showAuthAlert(actionMessage, 'error');
        return false;
    }

    /**
     * User Profile & Cinema Stats Modal
     */
    openProfileModal() {
        const user = window.authManager.currentUser;
        if (!user) {
            this.openAuthModal('login');
            return;
        }

        const modal = document.getElementById('profile-modal');
        if (!modal) return;

        const nameEl = document.getElementById('profile-user-name');
        const emailEl = document.getElementById('profile-user-email');
        const avatarEl = document.getElementById('profile-avatar-large');
        const watchTimeEl = document.getElementById('profile-watch-time');
        const watchedCountEl = document.getElementById('profile-watched-count');
        const favCountEl = document.getElementById('profile-favorites-count');
        const laterCountEl = document.getElementById('profile-watchlater-count');
        const topGenreEl = document.getElementById('profile-top-genre');

        const userName = user.username || user.name || (user.phone ? user.phone : (user.email ? user.email.split('@')[0] : 'کاربر'));
        if (nameEl) nameEl.textContent = userName;
        if (emailEl) {
            if (user.phone) {
                emailEl.textContent = `شماره موبایل: ${user.phone}`;
            } else if (user.email && user.email.endsWith('@phone.mwri.app')) {
                emailEl.textContent = `شماره موبایل: ${user.email.replace('@phone.mwri.app', '')}`;
            } else {
                emailEl.textContent = user.email || '';
            }
        }
        if (avatarEl) avatarEl.textContent = userName.charAt(0).toUpperCase();

        // Render account connections & contact details
        this.renderProfileContacts(user);

        const watchedList = user.watched || [];
        const favList = user.favorites || [];
        const laterList = user.watchLater || [];

        if (watchedCountEl) watchedCountEl.textContent = watchedList.length;
        if (favCountEl) favCountEl.textContent = favList.length;
        if (laterCountEl) laterCountEl.textContent = laterList.length;

        // Calculate Watch Time (hours)
        let totalMinutes = 0;
        watchedList.forEach(item => {
            let mins = 100;
            if (item.duration) {
                const parsed = parseInt(item.duration);
                if (!isNaN(parsed) && parsed > 10) mins = parsed;
            }
            if (item.type === 'serie') {
                mins = 350; // series season estimation
            }
            totalMinutes += mins;
        });
        const totalHours = (totalMinutes / 60).toFixed(1);
        if (watchTimeEl) watchTimeEl.textContent = `${totalHours} ساعت`;

        // Calculate Favorite / Top Genre from user lists
        const genreCounts = {};
        [...watchedList, ...favList].forEach(item => {
            if (item.genres && Array.isArray(item.genres)) {
                item.genres.forEach(g => {
                    const title = typeof g === 'string' ? g : (g.title || g.name || '');
                    if (title && title.trim()) {
                        genreCounts[title.trim()] = (genreCounts[title.trim()] || 0) + 1;
                    }
                });
            }
        });
        let topGenre = 'سینمای روز 🎬';
        let maxCount = 0;
        for (const [genre, count] of Object.entries(genreCounts)) {
            if (count > maxCount) {
                maxCount = count;
                topGenre = genre;
            }
        }
        if (topGenreEl) topGenreEl.textContent = topGenre;

        // Subscription Status Card & Progress Chart inside Profile
        const subBadge = document.getElementById('profile-sub-badge');
        const subExpiry = document.getElementById('profile-sub-expiry');
        const adminBtn = document.getElementById('profile-admin-panel-btn');
        const progWidget = document.getElementById('profile-sub-progress-widget');
        const counterBox = document.getElementById('sub-days-counter-box');
        const daysNum = document.getElementById('sub-days-number');
        const daysLabel = document.getElementById('sub-days-label');
        const percentBadge = document.getElementById('sub-percent-badge');
        const progFill = document.getElementById('sub-progress-fill');
        const progPlan = document.getElementById('sub-prog-plan-name');
        const progExpiry = document.getElementById('sub-prog-expiry-date');

        const planNames = { '1m': 'اشتراک ۱ ماهه', '3m': 'اشتراک ۳ ماهه', '6m': 'اشتراک ۶ ماهه', '12m': 'اشتراک ۱۲ ماهه (یک‌ساله)' };
        const planDaysMap = { '1m': 30, '3m': 90, '6m': 180, '12m': 365 };

        // While the free-access campaign runs, js/free-access.js patches
        // hasActiveSubscription() to true for every logged-in user, so the VIP branch
        // below would render a fake, self-contradicting gauge («VIP فعال ✓ … ۰ روز
        // مانده (امروز منقضی میشود) / ۱٪ باقیمانده»). A user who actually paid keeps
        // the real card; everybody else gets a coherent campaign card instead.
        const hasRealSubscription = user.subscription_status === 'active' &&
            (!user.subscription_expires_at || new Date(user.subscription_expires_at).getTime() > Date.now());

        if (window.authManager.isAdmin()) {
            if (subBadge) {
                subBadge.className = 'profile-sub-badge active';
                subBadge.textContent = 'مدیر کل (VIP نامحدود) 🛡️';
            }
            if (subExpiry) subExpiry.textContent = 'دسترسی کامل به مدیریت سایت، مشاهده کاربران، کدهای تخفیف و استریم تمام فیلم‌ها.';
            if (adminBtn) adminBtn.style.display = 'inline-flex';

            if (progWidget) {
                progWidget.style.display = 'block';
                if (counterBox) counterBox.className = 'sub-days-counter-box admin';
                if (daysNum) daysNum.textContent = '∞';
                if (daysLabel) daysLabel.textContent = 'دسترسی دائمی و نامحدود به تمامی امکانات';
                if (percentBadge) {
                    percentBadge.className = 'sub-percent-badge admin';
                    percentBadge.textContent = 'دائمی 👑';
                }
                if (progFill) {
                    progFill.className = 'sub-progress-fill admin';
                    progFill.style.width = '100%';
                }
                if (progPlan) progPlan.textContent = 'سطح دسترسی: مدیر ارشد';
                if (progExpiry) progExpiry.textContent = 'اعتبار: بدون انقضا';
            }
        } else if (this.isFreeCampaignActive() && !hasRealSubscription) {
            // Free-access campaign: the account has access, but not through a paid plan,
            // so show the campaign instead of an expiry gauge that would read ۰ روز / ۱٪.
            if (subBadge) {
                subBadge.className = 'profile-sub-badge active';
                subBadge.textContent = '🎁 دسترسی رایگان فعال';
            }
            if (subExpiry) {
                subExpiry.textContent = 'تا ۳۰ دی، همهٔ فیلم‌ها و سریال‌ها برای همه رایگان است — بدون نیاز به اشتراک.';
            }
            if (adminBtn) adminBtn.style.display = 'none';
            if (progWidget) progWidget.style.display = 'none';
        } else if (window.authManager.hasActiveSubscription()) {
            const planText = planNames[user.subscription_plan] || 'اشتراک ویژه VIP';
            if (subBadge) {
                subBadge.className = 'profile-sub-badge active';
                subBadge.textContent = `${planText} فعال ✓`;
            }

            const now = Date.now();
            const expTime = user.subscription_expires_at ? new Date(user.subscription_expires_at).getTime() : now;
            const diffMs = expTime - now;
            const remainingDays = Math.max(0, Math.ceil(diffMs / (1000 * 60 * 60 * 24)));
            let totalDays = planDaysMap[user.subscription_plan] || 30;
            if (remainingDays > totalDays) totalDays = remainingDays;
            const percentRemaining = Math.min(100, Math.max(1, Math.round((remainingDays / totalDays) * 100)));

            const expDate = user.subscription_expires_at ? new Date(user.subscription_expires_at).toLocaleDateString('fa-IR', {
                year: 'numeric',
                month: 'long',
                day: 'numeric'
            }) : 'نامحدود';

            if (subExpiry) {
                subExpiry.textContent = `اعتبار اشتراک شما تا تاریخ: ${expDate}`;
            }
            if (adminBtn) adminBtn.style.display = 'none';

            if (progWidget) {
                progWidget.style.display = 'block';
                let themeClass = '';
                if (remainingDays < 5) themeClass = 'danger'; // 0 تا 4 روز: قرمز
                else if (remainingDays < 15) themeClass = 'warning'; // 5 تا 14 روز: زرد
                // 15 تا 30 روز به بالا: سبز (کلاس پیش‌فرض)

                if (counterBox) counterBox.className = `sub-days-counter-box ${themeClass}`.trim();
                if (daysNum) daysNum.textContent = remainingDays.toLocaleString('fa-IR');
                if (daysLabel) {
                    if (remainingDays === 1) {
                        daysLabel.textContent = 'روز تا پایان اعتبار اشتراک (امروز منقضی می‌شود)';
                    } else {
                        daysLabel.textContent = 'روز مانده تا پایان اعتبار اشتراک';
                    }
                }
                if (percentBadge) {
                    percentBadge.className = `sub-percent-badge ${themeClass}`.trim();
                    percentBadge.textContent = `${percentRemaining.toLocaleString('fa-IR')}٪ باقیمانده`;
                }
                if (progFill) {
                    progFill.className = `sub-progress-fill ${themeClass}`.trim();
                    progFill.style.width = `${percentRemaining}%`;
                }
                if (progPlan) progPlan.textContent = `پلن: ${planText}`;
                if (progExpiry) progExpiry.textContent = `پایان اعتبار: ${expDate}`;
            }
        } else {
            if (subBadge) {
                subBadge.className = 'profile-sub-badge expired';
                subBadge.textContent = user.subscription_status === 'expired' ? 'اشتراک منقضی شده ⚠️' : 'فاقد اشتراک فعال ❌';
            }
            if (subExpiry) subExpiry.textContent = 'برای تماشای آنلاین و دانلود پرسرعت فیلم‌ها و سریال‌ها، لطفاً اشتراک تهیه فرمایید.';
            if (adminBtn) adminBtn.style.display = 'none';

            if (progWidget) {
                if (user.subscription_status === 'expired') {
                    progWidget.style.display = 'block';
                    if (counterBox) counterBox.className = 'sub-days-counter-box danger';
                    if (daysNum) daysNum.textContent = '۰';
                    if (daysLabel) daysLabel.textContent = 'روز مانده (اشتراک شما منقضی شده است)';
                    if (percentBadge) {
                        percentBadge.className = 'sub-percent-badge danger';
                        percentBadge.textContent = 'منقضی شده';
                    }
                    if (progFill) {
                        progFill.className = 'sub-progress-fill danger';
                        progFill.style.width = '0%';
                    }
                    if (progPlan) progPlan.textContent = 'وضعیت: غیرفعال';
                    if (progExpiry) {
                        const prevExp = user.subscription_expires_at ? new Date(user.subscription_expires_at).toLocaleDateString('fa-IR') : '-';
                        progExpiry.textContent = `تاریخ انقضا: ${prevExp}`;
                    }
                } else {
                    progWidget.style.display = 'none';
                }
            }
        }

        modal.classList.add('active');
        document.body.classList.add('modal-open');
    }

    closeProfileModal() {
        const modal = document.getElementById('profile-modal');
        if (modal) modal.classList.remove('active');
        document.body.classList.remove('modal-open');
        if (this.profileLinkTimerInterval) {
            clearInterval(this.profileLinkTimerInterval);
            this.profileLinkTimerInterval = null;
        }
    }

    renderProfileContacts(user) {
        if (!user) return;
        const phoneBadge = document.getElementById('profile-phone-badge');
        const phoneVal = document.getElementById('profile-phone-val');
        const linkPhoneBtn = document.getElementById('profile-link-phone-btn');
        const emailBadge = document.getElementById('profile-email-badge');
        const emailVal = document.getElementById('profile-email-val');
        const linkEmailBtn = document.getElementById('profile-link-email-btn');
        const drawer = document.getElementById('profile-link-drawer');

        // Phone Status
        if (user.phone) {
            if (phoneBadge) {
                phoneBadge.textContent = 'متصل ✓';
                phoneBadge.className = 'contact-badge active';
            }
            if (phoneVal) {
                phoneVal.textContent = user.phone;
                phoneVal.dir = 'ltr';
            }
            if (linkPhoneBtn) linkPhoneBtn.textContent = 'تغییر شماره';
        } else {
            if (phoneBadge) {
                phoneBadge.textContent = 'ثبت‌نشده';
                phoneBadge.className = 'contact-badge empty';
            }
            if (phoneVal) {
                phoneVal.textContent = 'شماره موبایلی متصل نیست';
                phoneVal.dir = 'rtl';
            }
            if (linkPhoneBtn) linkPhoneBtn.textContent = 'اتصال شماره';
        }

        // Email Status (ignore synthetic @phone.mwri.app)
        const hasRealEmail = user.email && !user.email.endsWith('@phone.mwri.app');
        if (hasRealEmail) {
            if (emailBadge) {
                emailBadge.textContent = 'متصل ✓';
                emailBadge.className = 'contact-badge active';
            }
            if (emailVal) {
                emailVal.textContent = user.email;
                emailVal.dir = 'ltr';
            }
            if (linkEmailBtn) linkEmailBtn.textContent = 'تغییر ایمیل';
        } else {
            if (emailBadge) {
                emailBadge.textContent = 'ثبت‌نشده';
                emailBadge.className = 'contact-badge empty';
            }
            if (emailVal) {
                emailVal.textContent = 'ایمیل یا جیمیلی متصل نیست';
                emailVal.dir = 'rtl';
            }
            if (linkEmailBtn) linkEmailBtn.textContent = 'اتصال ایمیل';
        }

        // Hide drawer by default
        if (drawer) drawer.style.display = 'none';
        if (this.profileLinkTimerInterval) {
            clearInterval(this.profileLinkTimerInterval);
            this.profileLinkTimerInterval = null;
        }
        this.pendingProfileLink = null;
    }

    initProfileLinkEvents() {
        const linkPhoneBtn = document.getElementById('profile-link-phone-btn');
        const linkEmailBtn = document.getElementById('profile-link-email-btn');
        const drawer = document.getElementById('profile-link-drawer');
        const drawerTitle = document.getElementById('profile-link-drawer-title');
        const drawerClose = document.getElementById('profile-link-drawer-close');
        const inputLabel = document.getElementById('profile-link-input-label');
        const targetInput = document.getElementById('profile-link-target-input');
        const sendBtn = document.getElementById('profile-link-send-btn');
        const confirmBtn = document.getElementById('profile-link-confirm-btn');
        const resendBtn = document.getElementById('profile-link-resend-btn');
        const step1 = document.getElementById('profile-link-step1');
        const step2 = document.getElementById('profile-link-step2');
        const alertEl = document.getElementById('profile-link-alert');
        const targetDisplay = document.getElementById('profile-link-target-display');
        const codeInput = document.getElementById('profile-link-code-input');
        const timerEl = document.getElementById('profile-link-timer');

        const showAlert = (msg, type = 'error') => {
            if (!alertEl) return;
            alertEl.textContent = msg;
            alertEl.className = `profile-link-alert ${type}`;
            alertEl.style.display = 'block';
        };
        const hideAlert = () => {
            if (alertEl) alertEl.style.display = 'none';
        };

        const openDrawerFor = (type) => {
            const user = window.authManager.currentUser;
            if (!user) return;
            this.pendingProfileLink = { type, target: '' };
            hideAlert();

            if (step1) step1.style.display = 'block';
            if (step2) step2.style.display = 'none';
            if (targetInput) targetInput.value = '';
            if (codeInput) codeInput.value = '';

            if (type === 'phone') {
                if (drawerTitle) drawerTitle.textContent = user.phone ? 'تغییر شماره تلفن همراه' : 'اتصال شماره تلفن همراه';
                if (inputLabel) inputLabel.textContent = 'شماره تلفن همراه جدید (ایران):';
                if (targetInput) {
                    targetInput.placeholder = 'مثال: 09123456789';
                    targetInput.type = 'tel';
                    targetInput.inputMode = 'numeric';
                }
            } else {
                const hasRealEmail = user.email && !user.email.endsWith('@phone.mwri.app');
                if (drawerTitle) drawerTitle.textContent = hasRealEmail ? 'تغییر آدرس ایمیل' : 'اتصال آدرس ایمیل / جیمیل';
                if (inputLabel) inputLabel.textContent = 'آدرس ایمیل جدید (جیمیل):';
                if (targetInput) {
                    targetInput.placeholder = 'مثال: yourname@gmail.com';
                    targetInput.type = 'email';
                    targetInput.inputMode = 'email';
                }
            }

            if (drawer) {
                drawer.style.display = 'block';
                drawer.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            }
            setTimeout(() => targetInput?.focus(), 80);
        };

        linkPhoneBtn?.addEventListener('click', () => openDrawerFor('phone'));
        linkEmailBtn?.addEventListener('click', () => openDrawerFor('email'));

        drawerClose?.addEventListener('click', () => {
            if (drawer) drawer.style.display = 'none';
            if (this.profileLinkTimerInterval) {
                clearInterval(this.profileLinkTimerInterval);
                this.profileLinkTimerInterval = null;
            }
            this.pendingProfileLink = null;
        });

        // Step 1: Send OTP
        const handleSendLinkOtp = async () => {
            if (!this.pendingProfileLink) return;
            hideAlert();
            const rawTarget = window.authManager.toEnglishDigits(targetInput?.value || '').trim();

            if (!rawTarget) {
                showAlert(this.pendingProfileLink.type === 'phone' ? 'لطفاً شماره موبایل را وارد فرمایید.' : 'لطفاً آدرس ایمیل را وارد فرمایید.', 'error');
                targetInput?.focus();
                return;
            }

            if (this.pendingProfileLink.type === 'phone') {
                if (!window.authManager.isIranianPhone(rawTarget)) {
                    showAlert('شماره تلفن نامعتبر است. فرمت صحیح: 09123456789', 'error');
                    targetInput?.focus();
                    return;
                }
            } else {
                if (!rawTarget.includes('@') || !rawTarget.includes('.')) {
                    showAlert('لطفاً یک آدرس ایمیل معتبر وارد فرمایید.', 'error');
                    targetInput?.focus();
                    return;
                }
            }

            const origText = sendBtn ? sendBtn.textContent : '';
            if (sendBtn) {
                sendBtn.disabled = true;
                sendBtn.textContent = 'در حال ارسال کد تایید...';
            }

            try {
                const res = await window.authManager.sendLinkOtp(rawTarget, this.pendingProfileLink.type);
                this.pendingProfileLink.target = res.target || rawTarget;

                if (step1) step1.style.display = 'none';
                if (step2) step2.style.display = 'block';
                if (targetDisplay) targetDisplay.textContent = this.pendingProfileLink.target;
                if (codeInput) {
                    codeInput.value = '';
                    codeInput.focus();
                }

                showAlert(res.message || 'کد تایید با موفقیت ارسال شد.', 'success');

                // Start cooldown timer (180s)
                let remaining = res.cooldown || 180;
                if (resendBtn) resendBtn.disabled = true;
                if (this.profileLinkTimerInterval) clearInterval(this.profileLinkTimerInterval);

                const updateTimer = () => {
                    const m = Math.floor(remaining / 60);
                    const s = remaining % 60;
                    if (timerEl) timerEl.textContent = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
                    if (remaining <= 0) {
                        clearInterval(this.profileLinkTimerInterval);
                        this.profileLinkTimerInterval = null;
                        if (resendBtn) resendBtn.disabled = false;
                        if (timerEl) timerEl.textContent = '00:00';
                    }
                    remaining--;
                };
                updateTimer();
                this.profileLinkTimerInterval = setInterval(updateTimer, 1000);

            } catch (err) {
                showAlert(err.message, 'error');
            } finally {
                if (sendBtn) {
                    sendBtn.disabled = false;
                    sendBtn.textContent = origText;
                }
            }
        };

        sendBtn?.addEventListener('click', handleSendLinkOtp);
        resendBtn?.addEventListener('click', handleSendLinkOtp);

        // Step 2: Confirm OTP & Merge
        confirmBtn?.addEventListener('click', async () => {
            if (!this.pendingProfileLink || !this.pendingProfileLink.target) return;
            hideAlert();
            const rawCode = window.authManager.toEnglishDigits(codeInput?.value || '').trim();

            if (!rawCode || rawCode.length < 5) {
                showAlert('لطفاً کد تایید را کامل وارد فرمایید.', 'error');
                codeInput?.focus();
                return;
            }

            const origText = confirmBtn ? confirmBtn.textContent : '';
            if (confirmBtn) {
                confirmBtn.disabled = true;
                confirmBtn.textContent = 'در حال اعتبارسنجی و اتصال حساب...';
            }

            try {
                const res = await window.authManager.verifyLinkOtp(
                    this.pendingProfileLink.target,
                    rawCode,
                    this.pendingProfileLink.type
                );

                if (drawer) drawer.style.display = 'none';
                if (this.profileLinkTimerInterval) {
                    clearInterval(this.profileLinkTimerInterval);
                    this.profileLinkTimerInterval = null;
                }
                this.pendingProfileLink = null;

                const msg = res.message || 'اطلاعات با موفقیت متصل گردید.';
                this.showToast(msg);
                this.renderProfileContacts(window.authManager.currentUser);
                this.updateAuthUI();

                // If accounts merged, notify user
                if (res.merged) {
                    setTimeout(() => {
                        alert('🎉 هر دو حساب کاربری شما با موفقیت ادغام شدند!\nتمامی فیلم‌ها و سریال‌های ذخیره‌شده و اعتبار اشتراک شما در این حساب یکپارچه گردید.');
                    }, 400);
                }
            } catch (err) {
                showAlert(err.message, 'error');
            } finally {
                if (confirmBtn) {
                    confirmBtn.disabled = false;
                    confirmBtn.textContent = origText;
                }
            }
        });
    }

    /**
     * Auth Modal Logic
     */
    openAuthModal(mode = 'login') {
        this.resetOtpStep();
        this.hideForgotStep();
        this.switchAuthMode(mode);
        const modal = document.getElementById('auth-modal');
        if (modal) modal.classList.add('active');
        document.body.classList.add('modal-open');
        window.captchaManager?.generate();
    }

    closeAuthModal() {
        const modal = document.getElementById('auth-modal');
        if (modal) modal.classList.remove('active');
        document.body.classList.remove('modal-open');
        this.clearAuthAlert();
        this.resetOtpStep();
        this.hideForgotStep();
    }

    showForgotStep() {
        this.clearAuthAlert();
        this.resetOtpStep();
        const authForm = document.getElementById('auth-form');
        const authTabs = document.querySelector('.auth-tabs');
        const forgotStep = document.getElementById('auth-forgot-step');
        const stage1 = document.getElementById('forgot-stage-1');
        const stage2 = document.getElementById('forgot-stage-2');

        if (authForm) authForm.style.display = 'none';
        if (authTabs) authTabs.style.display = 'none';
        if (forgotStep) forgotStep.style.display = 'block';
        if (stage1) stage1.style.display = 'block';
        if (stage2) stage2.style.display = 'none';

        const identifierInput = document.getElementById('forgot-identifier-input');
        if (identifierInput) {
            const emailInput = document.getElementById('auth-email');
            if (emailInput && emailInput.value.trim()) {
                identifierInput.value = emailInput.value.trim();
            }
            setTimeout(() => identifierInput.focus(), 50);
        }
    }

    hideForgotStep() {
        if (this.forgotTimerInterval) {
            clearInterval(this.forgotTimerInterval);
            this.forgotTimerInterval = null;
        }
        this.clearAuthAlert();
        const authForm = document.getElementById('auth-form');
        const authTabs = document.querySelector('.auth-tabs');
        const forgotStep = document.getElementById('auth-forgot-step');
        const stage1 = document.getElementById('forgot-stage-1');
        const stage2 = document.getElementById('forgot-stage-2');

        if (forgotStep) forgotStep.style.display = 'none';
        if (stage1) stage1.style.display = 'block';
        if (stage2) stage2.style.display = 'none';
        if (authForm) authForm.style.display = 'block';
        if (authTabs) authTabs.style.display = 'flex';
        this.pendingForgot = null;
    }

    showForgotStage1() {
        if (this.forgotTimerInterval) {
            clearInterval(this.forgotTimerInterval);
            this.forgotTimerInterval = null;
        }
        this.clearAuthAlert();
        const stage1 = document.getElementById('forgot-stage-1');
        const stage2 = document.getElementById('forgot-stage-2');
        if (stage1) stage1.style.display = 'block';
        if (stage2) stage2.style.display = 'none';
        const identifierInput = document.getElementById('forgot-identifier-input');
        if (identifierInput) identifierInput.focus();
    }

    startForgotCountdown(seconds = 120) {
        if (this.forgotTimerInterval) {
            clearInterval(this.forgotTimerInterval);
        }
        let remaining = seconds;
        const timerEl = document.getElementById('forgot-timer');
        const resendBtn = document.getElementById('forgot-resend-btn');
        if (resendBtn) resendBtn.disabled = true;

        const updateDisplay = () => {
            const mins = Math.floor(remaining / 60);
            const secs = remaining % 60;
            if (timerEl) {
                timerEl.textContent = `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
            }
            if (remaining <= 0) {
                clearInterval(this.forgotTimerInterval);
                this.forgotTimerInterval = null;
                if (resendBtn) resendBtn.disabled = false;
            } else {
                remaining--;
            }
        };

        updateDisplay();
        this.forgotTimerInterval = setInterval(updateDisplay, 1000);
    }

    async handleForgotSendOtp() {
        const identifierInput = document.getElementById('forgot-identifier-input');
        const rawIdentifier = identifierInput ? identifierInput.value.trim() : '';

        if (!rawIdentifier) {
            this.showAuthAlert('لطفاً نام کاربری یا ایمیل خود را وارد کنید.', 'error');
            if (identifierInput) identifierInput.focus();
            return;
        }

        const sendBtn = document.getElementById('forgot-send-btn');
        const origText = sendBtn ? sendBtn.textContent : '';
        if (sendBtn) {
            sendBtn.disabled = true;
            sendBtn.textContent = 'در حال ارسال کد به ایمیل...';
        }

        try {
            const res = await window.authManager.requestPasswordReset(rawIdentifier);
            this.pendingForgot = {
                identifier: rawIdentifier,
                maskedEmail: res.email || rawIdentifier,
                target: res.target || rawIdentifier
            };

            const maskedDisplay = document.getElementById('forgot-masked-email');
            if (maskedDisplay) {
                maskedDisplay.textContent = res.email || rawIdentifier;
            }

            // Switch to Stage 2
            const stage1 = document.getElementById('forgot-stage-1');
            const stage2 = document.getElementById('forgot-stage-2');
            if (stage1) stage1.style.display = 'none';
            if (stage2) stage2.style.display = 'block';

            // Reset inputs
            const codeInput = document.getElementById('forgot-code-input');
            const newPassInput = document.getElementById('forgot-new-pass');
            const confirmPassInput = document.getElementById('forgot-confirm-pass');
            if (codeInput) codeInput.value = '';
            if (newPassInput) newPassInput.value = '';
            if (confirmPassInput) confirmPassInput.value = '';

            this.startForgotCountdown(120);
            this.clearAuthAlert();
            this.showToast(res.message || 'کد تایید با موفقیت به ایمیل شما ارسال شد.');
            if (codeInput) codeInput.focus();
        } catch (err) {
            this.showAuthAlert(err.message, 'error');
        } finally {
            if (sendBtn) {
                sendBtn.disabled = false;
                sendBtn.textContent = origText;
            }
        }
    }

    async handleForgotResendOtp() {
        if (!this.pendingForgot || !this.pendingForgot.identifier) {
            this.showAuthAlert('اطلاعات بازیابی یافت نشد. لطفاً از ابتدا تلاش کنید.', 'error');
            this.showForgotStage1();
            return;
        }

        const resendBtn = document.getElementById('forgot-resend-btn');
        if (resendBtn) {
            resendBtn.disabled = true;
            resendBtn.textContent = 'در حال ارسال...';
        }

        try {
            const res = await window.authManager.requestPasswordReset(this.pendingForgot.identifier);
            this.startForgotCountdown(120);
            this.clearAuthAlert();
            this.showToast(res.message || 'کد بازیابی مجدداً ارسال شد.');
        } catch (err) {
            this.showAuthAlert(err.message, 'error');
            if (resendBtn) resendBtn.disabled = false;
        } finally {
            if (resendBtn) {
                resendBtn.disabled = true;
                resendBtn.textContent = 'ارسال مجدد کد';
            }
        }
    }

    async handleForgotConfirm() {
        if (!this.pendingForgot || !this.pendingForgot.identifier) {
            this.showAuthAlert('اطلاعات درخواست بازیابی منقضی شده است. لطفاً از ابتدا تلاش کنید.', 'error');
            this.showForgotStage1();
            return;
        }

        const codeInput = document.getElementById('forgot-code-input');
        const newPassInput = document.getElementById('forgot-new-pass');
        const confirmPassInput = document.getElementById('forgot-confirm-pass');

        const code = codeInput ? codeInput.value.trim() : '';
        const newPass = newPassInput ? newPassInput.value.trim() : '';
        const confirmPass = confirmPassInput ? confirmPassInput.value.trim() : '';

        if (!code || code.length !== 6) {
            this.showAuthAlert('لطفاً کد تایید ۶ رقمی را به طور کامل وارد کنید.', 'error');
            if (codeInput) codeInput.focus();
            return;
        }

        if (!newPass || newPass.length < 4) {
            this.showAuthAlert('رمز عبور جدید باید حداقل ۴ کاراکتر باشد.', 'error');
            if (newPassInput) newPassInput.focus();
            return;
        }

        if (newPass !== confirmPass) {
            this.showAuthAlert('رمز عبور جدید با تکرار آن یکسان نیست. لطفاً بررسی فرمایید.', 'error');
            if (confirmPassInput) confirmPassInput.focus();
            return;
        }

        const submitBtn = document.getElementById('forgot-submit-btn');
        const origText = submitBtn ? submitBtn.textContent : '';
        if (submitBtn) {
            submitBtn.disabled = true;
            submitBtn.textContent = 'در حال تنظیم رمز عبور و ورود...';
        }

        try {
            const user = await window.authManager.confirmPasswordReset(
                this.pendingForgot.identifier,
                code,
                newPass
            );

            this.showToast(`رمز عبور با موفقیت تغییر کرد! خوش آمدید ${user.username || user.name || 'کاربر گرامی'}.`);
            this.closeAuthModal();
            this.updateAuthUI();
        } catch (err) {
            this.showAuthAlert(err.message, 'error');
        } finally {
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.textContent = origText;
            }
        }
    }

    updateAuthIdentifierFeedback() {
        const input = document.getElementById('auth-email');
        if (!input) return;
        const val = window.authManager.toEnglishDigits(input.value.trim());
        const isPhoneRequired = (this.authMode === 'signup' && !this.signupWithGmail) || (this.authMode === 'login' && this.loginWithOtp);

        if (isPhoneRequired) {
            if (val.length >= 2 && !val.startsWith('09') && !val.startsWith('9') && !val.startsWith('+98') && !val.startsWith('0098')) {
                this.showAuthAlert('شماره تلفن باید با 09 شروع شود.', 'error');
            } else {
                this.clearAuthAlert();
            }
        } else {
            this.clearAuthAlert();
        }
    }

    resetOtpStep() {
        if (this.otpTimerInterval) {
            clearInterval(this.otpTimerInterval);
            this.otpTimerInterval = null;
        }
        const authForm = document.getElementById('auth-form');
        const otpStep = document.getElementById('auth-otp-step');
        const tabs = document.querySelector('.auth-tabs');
        if (authForm) authForm.style.display = 'block';
        if (otpStep) otpStep.style.display = 'none';
        if (tabs) tabs.style.display = 'flex';
        const otpInput = document.getElementById('auth-otp-input');
        if (otpInput) otpInput.value = '';
    }

    startOtpCountdown(seconds = 180) {
        if (this.otpTimerInterval) {
            clearInterval(this.otpTimerInterval);
        }
        let remaining = seconds;
        const timerEl = document.getElementById('auth-otp-timer');
        const resendBtn = document.getElementById('auth-resend-otp-btn');
        if (resendBtn) resendBtn.disabled = true;

        const updateDisplay = () => {
            const mins = Math.floor(remaining / 60);
            const secs = remaining % 60;
            if (timerEl) {
                timerEl.textContent = `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
            }
            if (remaining <= 0) {
                clearInterval(this.otpTimerInterval);
                this.otpTimerInterval = null;
                if (resendBtn) resendBtn.disabled = false;
            } else {
                remaining--;
            }
        };

        updateDisplay();
        this.otpTimerInterval = setInterval(updateDisplay, 1000);
    }

    async handleVerifyOtp() {
        if (!this.pendingSignup) {
            this.showAuthAlert('اطلاعات ثبت‌نام یا شماره موبایل یافت نشد. لطفاً مجدداً اقدام فرمایید.', 'error');
            this.resetOtpStep();
            return;
        }

        const otpInput = document.getElementById('auth-otp-input');
        const rawCode = otpInput ? otpInput.value.trim() : '';
        const code = window.authManager.toEnglishDigits(rawCode);

        if (!code || (this.pendingSignup.isPhone ? (code.length < 4 || code.length > 6) : (code.length !== 6))) {
            this.showAuthAlert(this.pendingSignup.isPhone ? 'لطفاً کد ۵ رقمی تایید پیامکی را به طور کامل وارد فرمایید.' : 'لطفاً کد ۶ رقمی تایید را به طور کامل وارد فرمایید.', 'error');
            if (otpInput) otpInput.focus();
            return;
        }

        const verifyBtn = document.getElementById('auth-verify-otp-btn');
        const origText = verifyBtn ? verifyBtn.textContent : '';
        if (verifyBtn) {
            verifyBtn.disabled = true;
            verifyBtn.textContent = 'در حال اعتبارسنجی و ورود...';
        }

        try {
            const newUser = await window.authManager.verifyRegistrationOtp(
                this.pendingSignup.identifier,
                code,
                this.pendingSignup.username || '',
                this.pendingSignup.pass || ''
            );

            const isSignup = !!(this.pendingSignup && this.pendingSignup.pass);
            this.showToast(isSignup 
                ? `ثبت‌نام و ورود با موفقیت انجام شد! خوش آمدید ${newUser.username || 'کاربر گرامی'}.`
                : `خوش آمدید ${newUser.username || 'کاربر گرامی'}! ورود با موفقیت انجام شد.`
            );
            this.closeAuthModal();
            this.updateAuthUI();

            // Clear inputs
            const emailInput = document.getElementById('auth-email');
            const passInput = document.getElementById('auth-password');
            const usernameInput = document.getElementById('auth-username-input');
            const captchaInput = document.getElementById('auth-captcha-input');
            if (emailInput) emailInput.value = '';
            if (passInput) passInput.value = '';
            if (usernameInput) usernameInput.value = '';
            if (captchaInput) captchaInput.value = '';
            this.pendingSignup = null;

            // Prompt Subscription Modal if not active (skipped while everything is free)
            if (newUser.subscription_status !== 'active' && !this.isFreeCampaignActive()) {
                setTimeout(() => this.openSubscriptionModal(), 500);
            }
        } catch (err) {
            this.showAuthAlert(err.message, 'error');
        } finally {
            if (verifyBtn) {
                verifyBtn.disabled = false;
                verifyBtn.textContent = origText;
            }
        }
    }

    async handleResendOtp() {
        if (!this.pendingSignup) {
            this.resetOtpStep();
            return;
        }

        const resendBtn = document.getElementById('auth-resend-otp-btn');
        if (resendBtn) {
            resendBtn.disabled = true;
            resendBtn.textContent = 'در حال ارسال...';
        }

        try {
            const res = await window.authManager.sendRegistrationOtp(
                this.pendingSignup.identifier,
                this.pendingSignup.username || '',
                this.pendingSignup.pass || ''
            );
            const cooldown = res.cooldown || 180;
            this.startOtpCountdown(cooldown);
            this.showToast(res.message || (this.pendingSignup.isPhone ? 'کد تایید جدید به شماره موبایل شما پیامک شد.' : 'کد تایید جدید به ایمیل شما ارسال شد.'));
            this.clearAuthAlert();
        } catch (err) {
            this.showAuthAlert(err.message, 'error');
            if (resendBtn) resendBtn.disabled = false;
        } finally {
            if (resendBtn) resendBtn.textContent = 'ارسال مجدد کد';
        }
    }

    toggleSignupMethod() {
        this.signupWithGmail = !this.signupWithGmail;
        const emailLabel = document.getElementById('auth-email-label');
        const emailInput = document.getElementById('auth-email');
        const toggleBtn = document.getElementById('auth-toggle-gmail-btn');

        if (this.signupWithGmail) {
            if (emailLabel) emailLabel.textContent = 'آدرس ایمیل (جیمیل):';
            if (emailInput) {
                emailInput.placeholder = 'مثال: name@gmail.com';
                emailInput.type = 'email';
                emailInput.inputMode = 'email';
                emailInput.value = '';
            }
            if (toggleBtn) toggleBtn.textContent = 'ثبت‌نام با شماره تلفن';
        } else {
            if (emailLabel) emailLabel.textContent = 'شماره تلفن:';
            if (emailInput) {
                emailInput.placeholder = 'مثال: 09123456789';
                emailInput.type = 'tel';
                emailInput.inputMode = 'numeric';
                emailInput.value = '';
            }
            if (toggleBtn) toggleBtn.textContent = 'ثبت‌نام با جیمیل';
        }
        this.clearAuthAlert();
    }

    toggleLoginMethod() {
        this.loginWithOtp = !this.loginWithOtp;
        const emailLabel = document.getElementById('auth-email-label');
        const emailInput = document.getElementById('auth-email');
        const passGroup = document.getElementById('auth-password-group');
        const passInput = document.getElementById('auth-password');
        const quickSmsBtn = document.getElementById('auth-quick-sms-btn');
        const forgotLink = document.getElementById('auth-forgot-link');
        const submitBtn = document.getElementById('auth-submit-btn');

        if (this.loginWithOtp) {
            if (emailLabel) emailLabel.textContent = 'شماره تلفن همراه یا ایمیل (جیمیل):';
            if (emailInput) {
                emailInput.placeholder = 'شماره موبایل (09...) یا ایمیل';
                emailInput.type = 'text';
                emailInput.inputMode = 'email';
            }
            if (passGroup) passGroup.style.display = 'none';
            if (passInput) passInput.required = false;
            if (forgotLink) forgotLink.style.display = 'none';
            if (quickSmsBtn) quickSmsBtn.textContent = 'ورود با رمز عبور';
            if (submitBtn) submitBtn.textContent = 'دریافت کد تایید یکبارمصرف (OTP)';
        } else {
            if (emailLabel) emailLabel.textContent = 'نام کاربری، ایمیل یا شماره موبایل:';
            if (emailInput) {
                emailInput.placeholder = 'نام کاربری، ایمیل یا شماره موبایل';
                emailInput.type = 'text';
                emailInput.inputMode = 'text';
            }
            if (passGroup) passGroup.style.display = 'block';
            if (passInput) passInput.required = true;
            if (forgotLink) forgotLink.style.display = 'inline-block';
            if (quickSmsBtn) quickSmsBtn.textContent = 'ورود بدون رمز عبور (پیامک یا ایمیل)';
            if (submitBtn) submitBtn.textContent = 'ورود به حساب';
        }
        this.clearAuthAlert();
    }

    switchAuthMode(mode) {
        this.authMode = mode;
        this.signupWithGmail = false;
        this.loginWithOtp = false;

        const tabLogin = document.getElementById('tab-login');
        const tabSignup = document.getElementById('tab-signup');
        const submitBtn = document.getElementById('auth-submit-btn');
        const usernameGroup = document.getElementById('auth-username-group');
        const usernameInput = document.getElementById('auth-username-input');
        const emailLabel = document.getElementById('auth-email-label');
        const emailInput = document.getElementById('auth-email');
        const passGroup = document.getElementById('auth-password-group') || document.getElementById('auth-password')?.closest('.form-group');
        const passInput = document.getElementById('auth-password');
        const forgotRow = document.getElementById('auth-forgot-row');
        const forgotLink = document.getElementById('auth-forgot-link');
        const quickSmsBtn = document.getElementById('auth-quick-sms-btn');
        const altSignupRow = document.getElementById('auth-alt-signup-row');
        const altSignupBtn = document.getElementById('auth-toggle-gmail-btn');

        [tabLogin, tabSignup].forEach(tab => tab?.classList.remove('active'));

        if (mode === 'signup') {
            tabSignup?.classList.add('active');
            if (submitBtn) submitBtn.textContent = 'ثبت‌نام';

            // 1. Username
            if (usernameGroup) usernameGroup.style.display = 'block';
            if (usernameInput) {
                usernameInput.required = true;
                usernameInput.placeholder = 'حداقل ۳ کاراکتر انگلیسی، عدد یا زیرخط (_)';
            }

            // 2. Phone Number (default)
            if (emailLabel) emailLabel.textContent = 'شماره تلفن:';
            if (emailInput) {
                emailInput.placeholder = 'مثال: 09123456789';
                emailInput.type = 'tel';
                emailInput.inputMode = 'numeric';
                emailInput.required = true;
            }

            // 3. Password
            if (passGroup) passGroup.style.display = 'block';
            if (passInput) {
                passInput.required = true;
                passInput.placeholder = 'حداقل ۴ کاراکتر';
            }

            // 4. Small Sign up with Gmail link below password
            if (altSignupRow) altSignupRow.style.display = 'flex';
            if (altSignupBtn) altSignupBtn.textContent = 'ثبت‌نام با جیمیل';

            // Hide login rows
            if (forgotRow) forgotRow.style.display = 'none';

        } else { // 'login'
            tabLogin?.classList.add('active');
            if (submitBtn) submitBtn.textContent = 'ورود به حساب';

            // Username group hidden in login
            if (usernameGroup) usernameGroup.style.display = 'none';
            if (usernameInput) usernameInput.required = false;

            // Identifier
            if (emailLabel) emailLabel.textContent = 'نام کاربری، ایمیل یا شماره موبایل:';
            if (emailInput) {
                emailInput.placeholder = 'نام کاربری، ایمیل یا شماره موبایل';
                emailInput.type = 'text';
                emailInput.inputMode = 'text';
                emailInput.required = true;
            }

            // Password
            if (passGroup) passGroup.style.display = 'block';
            if (passInput) {
                passInput.required = true;
                passInput.placeholder = 'رمز عبور خود را وارد کنید';
            }

            // Login links row
            if (forgotRow) forgotRow.style.display = 'flex';
            if (forgotLink) forgotLink.style.display = 'inline-block';
            if (quickSmsBtn) quickSmsBtn.textContent = 'ورود بدون رمز عبور (پیامک یا ایمیل)';

            // Hide signup rows
            if (altSignupRow) altSignupRow.style.display = 'none';
        }

        this.clearAuthAlert();
        window.captchaManager?.generate();
    }

    async handleAuthSubmit() {
        const emailInput = document.getElementById('auth-email');
        const passInput = document.getElementById('auth-password');
        const usernameInput = document.getElementById('auth-username-input');
        const captchaInput = document.getElementById('auth-captcha-input');

        const rawIdentifier = emailInput ? emailInput.value.trim() : '';
        const identifier = window.authManager.toEnglishDigits(rawIdentifier);
        const pass = passInput ? passInput.value.trim() : '';
        let username = usernameInput ? usernameInput.value.trim() : '';
        const captchaVal = captchaInput ? captchaInput.value.trim() : '';

        // 1. Validate Captcha
        if (!window.captchaManager?.validate(captchaVal)) {
            this.showAuthAlert('کد امنیتی وارد شده اشتباه است. لطفاً کد جدید را وارد کنید.', 'error');
            window.captchaManager?.generate();
            if (captchaInput) {
                captchaInput.value = '';
                captchaInput.focus();
            }
            return;
        }

        // 2. SIGNUP MODE
        if (this.authMode === 'signup') {
            // Validate Username
            if (!username || username.length < 3 || !/^[a-zA-Z0-9_]+$/.test(username)) {
                this.showAuthAlert('نام کاربری باید حداقل ۳ کاراکتر انگلیسی، عدد یا زیرخط (_) باشد.', 'error');
                if (usernameInput) usernameInput.focus();
                return;
            }

            // A. Registration with Gmail
            if (this.signupWithGmail) {
                if (!identifier || !identifier.includes('@') || !identifier.includes('.')) {
                    this.showAuthAlert('لطفاً یک آدرس ایمیل / جیمیل معتبر وارد فرمایید.', 'error');
                    if (emailInput) emailInput.focus();
                    return;
                }
                if (!pass || pass.length < 4) {
                    this.showAuthAlert('رمز عبور باید حداقل ۴ کاراکتر باشد.', 'error');
                    if (passInput) passInput.focus();
                    return;
                }

                const submitBtn = document.getElementById('auth-submit-btn');
                const originalBtnText = submitBtn ? submitBtn.textContent : '';
                if (submitBtn) {
                    submitBtn.disabled = true;
                    submitBtn.textContent = 'در حال ثبت‌نام...';
                }

                try {
                    const user = await window.authManager.signUp(identifier, pass, username);
                    this.showToast(`ثبت‌نام با موفقیت انجام شد! خوش آمدید ${user.username || user.name}`);
                    this.closeAuthModal();
                    this.updateAuthUI();

                    if (emailInput) emailInput.value = '';
                    if (passInput) passInput.value = '';
                    if (usernameInput) usernameInput.value = '';
                    if (captchaInput) captchaInput.value = '';

                    // Skip the «buy a plan» prompt while the campaign makes it free
                    if (!this.isFreeCampaignActive()) {
                        setTimeout(() => this.openSubscriptionModal(), 500);
                    }
                } catch (err) {
                    window.captchaManager?.generate();
                    if (captchaInput) captchaInput.value = '';
                    this.showAuthAlert(err.message, 'error');
                } finally {
                    if (submitBtn) {
                        submitBtn.disabled = false;
                        submitBtn.textContent = originalBtnText;
                    }
                }
                return;
            }

            // B. Registration with Phone (SMS.ir OTP)
            if (!window.authManager.isIranianPhone(identifier)) {
                this.showAuthAlert('شماره تلفن نامعتبر است. فقط شماره‌های همراه معتبر ایران (با فرمت 09123456789) مجاز هستند.', 'error');
                if (emailInput) emailInput.focus();
                return;
            }
            const cleanPhone = window.authManager.normalizePhone(identifier);
            if (!/^09\d{9}$/.test(cleanPhone)) {
                this.showAuthAlert('فرمت شماره تلفن باید به شکل ۱۱ رقمی 09123456789 باشد.', 'error');
                if (emailInput) emailInput.focus();
                return;
            }
            if (!pass || pass.length < 4) {
                this.showAuthAlert('رمز عبور باید حداقل ۴ کاراکتر باشد.', 'error');
                if (passInput) passInput.focus();
                return;
            }

            const submitBtn = document.getElementById('auth-submit-btn');
            const originalBtnText = submitBtn ? submitBtn.textContent : '';
            if (submitBtn) {
                submitBtn.disabled = true;
                submitBtn.textContent = 'در حال ارسال پیامک کد تایید...';
            }

            try {
                this.pendingSignup = { identifier: cleanPhone, isPhone: true, username, pass };
                const res = await window.authManager.sendRegistrationOtp(cleanPhone, username, pass);

                // Switch to OTP UI
                const authForm = document.getElementById('auth-form');
                const otpStep = document.getElementById('auth-otp-step');
                const tabs = document.querySelector('.auth-tabs');
                const targetEl = document.getElementById('auth-otp-target-email');
                const otpTitle = document.getElementById('auth-otp-title');
                const otpDesc = document.getElementById('auth-otp-desc');
                const otpInput = document.getElementById('auth-otp-input');

                if (authForm) authForm.style.display = 'none';
                if (tabs) tabs.style.display = 'none';
                if (otpStep) otpStep.style.display = 'block';

                if (targetEl) targetEl.textContent = cleanPhone;
                if (otpTitle) otpTitle.textContent = 'کد تایید پیامکی ثبت‌نام';
                if (otpDesc) otpDesc.textContent = 'کد ۵ رقمی ارسال‌شده به شماره زیر را وارد نمایید:';
                if (otpInput) {
                    otpInput.value = '';
                    otpInput.placeholder = '• • • • •';
                    otpInput.maxLength = 6;
                    otpInput.focus();
                }

                const cooldown = res.cooldown || 180;
                this.startOtpCountdown(cooldown);
                this.clearAuthAlert();
                this.showToast(res.message || `کد تایید ۵ رقمی به شماره ${cleanPhone} پیامک شد.`);
            } catch (err) {
                window.captchaManager?.generate();
                if (captchaInput) captchaInput.value = '';
                this.showAuthAlert(err.message, 'error');
            } finally {
                if (submitBtn) {
                    submitBtn.disabled = false;
                    submitBtn.textContent = originalBtnText;
                }
            }
            return;
        }

        // 3. LOGIN MODE
        // A. Login with OTP (Phone SMS or Email/Gmail OTP)
        if (this.loginWithOtp) {
            const isPhone = window.authManager.isIranianPhone(identifier);
            const isEmail = identifier.includes('@') && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(identifier);

            if (!isPhone && !isEmail) {
                this.showAuthAlert('لطفاً شماره تلفن همراه ایران (مانند 09123456789) یا آدرس ایمیل / جیمیل معتبر وارد کنید.', 'error');
                if (emailInput) emailInput.focus();
                return;
            }

            let cleanTarget = '';
            if (isPhone) {
                cleanTarget = window.authManager.normalizePhone(identifier);
                if (!/^09\d{9}$/.test(cleanTarget)) {
                    this.showAuthAlert('فرمت شماره موبایل باید به شکل ۱۱ رقمی 09123456789 باشد.', 'error');
                    if (emailInput) emailInput.focus();
                    return;
                }
            } else {
                cleanTarget = identifier.toLowerCase();
            }

            const submitBtn = document.getElementById('auth-submit-btn');
            const originalBtnText = submitBtn ? submitBtn.textContent : '';
            if (submitBtn) {
                submitBtn.disabled = true;
                submitBtn.textContent = isPhone ? 'در حال ارسال پیامک کد ورود...' : 'در حال ارسال کد ورود به ایمیل...';
            }

            try {
                this.pendingSignup = { identifier: cleanTarget, isPhone };
                const res = await window.authManager.sendRegistrationOtp(cleanTarget);

                const authForm = document.getElementById('auth-form');
                const otpStep = document.getElementById('auth-otp-step');
                const tabs = document.querySelector('.auth-tabs');
                const targetEl = document.getElementById('auth-otp-target-email');
                const otpTitle = document.getElementById('auth-otp-title');
                const otpDesc = document.getElementById('auth-otp-desc');
                const otpInput = document.getElementById('auth-otp-input');
                const otpNote = document.getElementById('auth-otp-note');

                if (authForm) authForm.style.display = 'none';
                if (tabs) tabs.style.display = 'none';
                if (otpStep) otpStep.style.display = 'block';

                if (targetEl) targetEl.textContent = cleanTarget;
                if (otpTitle) otpTitle.textContent = isPhone ? 'کد تایید پیامکی ورود' : 'کد تایید ایمیل ورود';
                if (otpDesc) otpDesc.textContent = isPhone ? 'کد ۵ رقمی ارسال‌شده به شماره زیر را وارد نمایید:' : 'کد ۶ رقمی ارسال‌شده به ایمیل زیر را وارد نمایید:';
                if (otpNote) {
                    otpNote.textContent = isPhone 
                        ? 'در صورت عدم دریافت پیامک، مسدود نبودن پیامک‌های تبلیغاتی سیم‌کارت را بررسی فرمایید.' 
                        : 'لطفاً پوشه Spam یا Junk ایمیل خود را نیز بررسی فرمایید.';
                }
                if (otpInput) {
                    otpInput.value = '';
                    otpInput.placeholder = isPhone ? '• • • • •' : '• • • • • •';
                    otpInput.maxLength = 6;
                    otpInput.focus();
                }

                const cooldown = res.cooldown || 180;
                this.startOtpCountdown(cooldown);
                this.clearAuthAlert();
                this.showToast(res.message || (isPhone ? `کد ورود به شماره ${cleanTarget} پیامک شد.` : `کد ورود به ایمیل ${cleanTarget} ارسال شد.`));
            } catch (err) {
                window.captchaManager?.generate();
                if (captchaInput) captchaInput.value = '';
                this.showAuthAlert(err.message, 'error');
            } finally {
                if (submitBtn) {
                    submitBtn.disabled = false;
                    submitBtn.textContent = originalBtnText;
                }
            }
            return;
        }

        // B. Standard Login with Password
        if (!identifier) {
            this.showAuthAlert('لطفاً نام کاربری، ایمیل یا شماره موبایل خود را وارد کنید.', 'error');
            if (emailInput) emailInput.focus();
            return;
        }
        if (!pass) {
            this.showAuthAlert('لطفاً رمز عبور خود را وارد کنید.', 'error');
            if (passInput) passInput.focus();
            return;
        }

        const submitBtn = document.getElementById('auth-submit-btn');
        const originalBtnText = submitBtn ? submitBtn.textContent : '';
        if (submitBtn) {
            submitBtn.disabled = true;
            submitBtn.textContent = 'در حال ورود...';
        }

        try {
            const user = await window.authManager.login(identifier, pass);
            const displayName = user.username || user.name || (user.phone ? user.phone : (user.email ? user.email.split('@')[0] : 'کاربر'));
            this.showToast(`خوش آمدید ${displayName}!`);
            this.closeAuthModal();
            this.updateAuthUI();

            const urlParams = new URLSearchParams(window.location.search);
            if (window.authManager.isAdmin() && (urlParams.has('admin') || urlParams.has('panel'))) {
                setTimeout(() => this.openAdminPanel(), 400);
            }

            if (emailInput) emailInput.value = '';
            if (passInput) passInput.value = '';
            if (usernameInput) usernameInput.value = '';
            if (captchaInput) captchaInput.value = '';
        } catch (err) {
            window.captchaManager?.generate();
            if (captchaInput) captchaInput.value = '';

            if (err.message && err.message.includes('یافت نشد')) {
                this.showAuthAlert(err.message, 'error', {
                    text: '«ثبت‌نام حساب کاربری»',
                    onClick: () => this.switchAuthMode('signup')
                });
            } else {
                this.showAuthAlert(err.message, 'error');
            }
        } finally {
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.textContent = originalBtnText;
            }
        }
    }

    showAuthAlert(message, type = 'error', action = null) {
        const alertEl = document.getElementById('auth-alert');
        if (!alertEl) return;
        alertEl.innerHTML = message;
        if (action) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.style.marginRight = '8px';
            btn.style.color = 'var(--accent-gold)';
            btn.style.textDecoration = 'underline';
            btn.style.background = 'transparent';
            btn.style.border = 'none';
            btn.style.cursor = 'pointer';
            btn.style.fontWeight = 'bold';
            btn.style.fontFamily = 'inherit';
            btn.textContent = action.text;
            btn.onclick = (e) => {
                e.preventDefault();
                action.onClick();
            };
            alertEl.appendChild(document.createElement('br'));
            alertEl.appendChild(btn);
        }
        alertEl.className = `auth-alert ${type}`;
    }

    clearAuthAlert() {
        const alertEl = document.getElementById('auth-alert');
        if (alertEl) {
            alertEl.textContent = '';
            alertEl.className = 'auth-alert';
        }
    }

    updateAuthUI() {
        const loggedOutDiv = document.getElementById('auth-logged-out');
        const loggedInDiv = document.getElementById('auth-logged-in');
        const userEmailEl = document.getElementById('user-display-email');
        const avatarEl = document.getElementById('user-avatar-text');

        if (window.authManager.isLoggedIn()) {
            const user = window.authManager.currentUser;
            if (loggedOutDiv) loggedOutDiv.style.display = 'none';
            if (loggedInDiv) loggedInDiv.style.display = 'block';
            const displayName = user.username || user.name || user.email.split('@')[0];
            if (userEmailEl) userEmailEl.textContent = displayName;
            if (avatarEl) avatarEl.textContent = displayName.charAt(0).toUpperCase();
        } else {
            if (loggedOutDiv) loggedOutDiv.style.display = 'block';
            if (loggedInDiv) loggedInDiv.style.display = 'none';
        }
        this.updateUserListCounts();
    }

    /**
     * =========================================================================
     * VIP Subscription Modal Logic
     * =========================================================================
     */
    openSubscriptionModal() {
        const modal = document.getElementById('subscription-modal');
        if (!modal) return;
        this.selectedSubscriptionPlan = this.selectedSubscriptionPlan || '3m';
        this.activeDiscount = null;

        const discountInput = document.getElementById('sub-discount-input');
        if (discountInput) discountInput.value = '';
        const discountMsg = document.getElementById('sub-discount-msg');
        if (discountMsg) {
            discountMsg.className = 'sub-discount-msg';
            discountMsg.textContent = '';
        }

        this.updateSubscriptionPricingUI();
        modal.classList.add('active');
        document.body.classList.add('modal-open');
    }

    closeSubscriptionModal() {
        const modal = document.getElementById('subscription-modal');
        if (modal) modal.classList.remove('active');
        document.body.classList.remove('modal-open');
    }

    selectSubscriptionPlan(planKey) {
        this.selectedSubscriptionPlan = planKey;
        document.querySelectorAll('.sub-plan-card').forEach(card => {
            if (card.dataset.plan === planKey) {
                card.classList.add('active');
                const indicator = card.querySelector('.sub-plan-select-indicator');
                if (indicator) indicator.textContent = 'پلن انتخاب شده ✓';
            } else {
                card.classList.remove('active');
                const indicator = card.querySelector('.sub-plan-select-indicator');
                if (indicator) indicator.textContent = 'انتخاب این پلن';
            }
        });
        this.updateSubscriptionPricingUI();
    }

    updateSubscriptionPricingUI() {
        const plans = {
            '1m': { title: 'اشتراک ۱ ماهه', price: 80000, originalPrice: 120000, months: 1 },
            '3m': { title: 'اشتراک ۳ ماهه', price: 160000, originalPrice: 350000, months: 3 },
            '6m': { title: 'اشتراک ۶ ماهه', price: 350000, originalPrice: 700000, months: 6 },
            '12m': { title: 'اشتراک ۱۲ ماهه (یک‌ساله)', price: 700000, originalPrice: 1440000, months: 12 }
        };
        const plan = plans[this.selectedSubscriptionPlan || '3m'] || plans['3m'];

        const titleEl = document.getElementById('sub-summary-title');
        const originalPriceEl = document.getElementById('sub-summary-original-price');
        const finalPriceEl = document.getElementById('sub-summary-final-price');
        const discountRow = document.getElementById('sub-summary-discount-row');
        const discountVal = document.getElementById('sub-summary-discount-val');
        const tgBtn = document.getElementById('sub-checkout-telegram-btn');

        if (titleEl) titleEl.textContent = plan.title;

        let finalPrice = plan.price;
        if (this.activeDiscount && this.activeDiscount.percent) {
            const discountAmount = Math.round((plan.price * this.activeDiscount.percent) / 100);
            finalPrice = plan.price - discountAmount;
            if (discountRow) discountRow.style.display = 'flex';
            if (discountVal) discountVal.textContent = `${this.activeDiscount.percent}% (${discountAmount.toLocaleString('fa-IR')} تومان)`;
            if (originalPriceEl) {
                originalPriceEl.style.display = 'inline';
                originalPriceEl.textContent = `${plan.price.toLocaleString('fa-IR')} تومان`;
            }
        } else {
            if (discountRow) discountRow.style.display = 'none';
            if (originalPriceEl && plan.originalPrice) {
                originalPriceEl.style.display = 'inline';
                originalPriceEl.textContent = `${plan.originalPrice.toLocaleString('fa-IR')} تومان`;
            } else if (originalPriceEl) {
                originalPriceEl.style.display = 'none';
            }
        }

        if (finalPriceEl) finalPriceEl.textContent = `${finalPrice.toLocaleString('fa-IR')} تومان`;

        if (tgBtn) {
            const user = window.authManager.currentUser;
            const username = user ? (user.username || user.name || user.email) : 'کاربر مهمان';
            const discText = this.activeDiscount ? ` (کد تخفیف: ${this.activeDiscount.code})` : '';
            const msg = `سلام، قصد خرید اشتراک موری فلیکس را دارم.\nپلن: ${plan.title}\nمبلغ قابل پرداخت: ${finalPrice.toLocaleString('fa-IR')} تومان${discText}\nنام کاربری من در سایت: ${username}`;
            tgBtn.href = `https://t.me/Mwriflix?text=${encodeURIComponent(msg)}`;
        }
    }

    async applySubscriptionDiscount() {
        const input = document.getElementById('sub-discount-input');
        const msgEl = document.getElementById('sub-discount-msg');
        if (!input) return;
        const code = input.value.trim().toUpperCase();
        if (!code) {
            if (msgEl) {
                msgEl.className = 'sub-discount-msg error';
                msgEl.textContent = 'لطفاً کد تخفیف را وارد کنید.';
            }
            return;
        }

        try {
            const planKey = this.selectedSubscriptionPlan || '3m';
            const res = await window.authManager.validateDiscount(code, planKey);
            this.activeDiscount = { code: res.code, percent: res.percent };
            if (msgEl) {
                msgEl.className = 'sub-discount-msg success';
                msgEl.textContent = `کد تخفیف «${res.code}» با ${res.percent}٪ تخفیف با موفقیت اعمال شد!`;
            }
            this.updateSubscriptionPricingUI();
        } catch (err) {
            this.activeDiscount = null;
            if (msgEl) {
                msgEl.className = 'sub-discount-msg error';
                msgEl.textContent = err.message || 'کد تخفیف نامعتبر یا منقضی است.';
            }
            this.updateSubscriptionPricingUI();
        }
    }

    async handleOnlineSubscriptionPayment() {
        if (!window.authManager || !window.authManager.isLoggedIn()) {
            this.showToast('برای تهیه اشتراک ابتدا باید وارد حساب کاربری خود شوید.');
            this.closeSubscriptionModal();
            this.openAuthModal('login');
            return;
        }

        const payBtn = document.getElementById('sub-pay-online-btn');
        const payBtnText = document.getElementById('sub-pay-btn-text');
        const origText = payBtnText ? payBtnText.textContent : 'پرداخت آنلاین با کلیه کارت‌های بانکی (شتاب)';

        const planKey = this.selectedSubscriptionPlan || '3m';
        const discountCode = this.activeDiscount ? this.activeDiscount.code : '';

        try {
            if (payBtn) {
                payBtn.disabled = true;
                if (payBtnText) payBtnText.textContent = 'در حال انتقال به درگاه امن شاپرک...';
            }

            const res = await window.authManager.requestPayment(planKey, discountCode);

            if (res.free) {
                this.showToast(res.message || 'اشتراک شما با موفقیت فعال شد!');
                this.closeSubscriptionModal();
                await window.authManager.syncCloudSession();
                return;
            }

            if (res.paymentUrl) {
                window.location.href = res.paymentUrl;
            } else {
                throw new Error('آدرس اتصال به درگاه دریافت نشد.');
            }
        } catch (err) {
            this.showToast('خطا: ' + err.message);
            const discountMsg = document.getElementById('sub-discount-msg');
            if (discountMsg) {
                discountMsg.className = 'sub-discount-msg error';
                discountMsg.textContent = err.message || 'خطا در ارتباط با درگاه بانکی';
            }
        } finally {
            if (payBtn) {
                payBtn.disabled = false;
                if (payBtnText) payBtnText.textContent = origText;
            }
        }
    }

    /**
     * =========================================================================
     * Admin Dashboard Modal Logic
     * =========================================================================
     */
    openAdminPanel() {
        if (!window.authManager.isAdmin()) {
            this.showToast('دسترسی مجاز نیست. این بخش مخصوص مدیر است.');
            return;
        }
        const modal = document.getElementById('admin-modal');
        if (!modal) return;
        modal.classList.add('active');
        document.body.classList.add('modal-open');
        this.switchAdminTab('users');
        this.loadAdminUsers();
    }

    closeAdminPanel() {
        const modal = document.getElementById('admin-modal');
        if (modal) modal.classList.remove('active');
        document.body.classList.remove('modal-open');
    }

    switchAdminTab(tabName) {
        document.querySelectorAll('.admin-tab-btn').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.adminTab === tabName);
        });
        document.querySelectorAll('.admin-tab-panel').forEach(panel => {
            panel.style.display = panel.id === `admin-panel-${tabName}` ? 'block' : 'none';
        });

        if (tabName === 'users') this.loadAdminUsers();
        if (tabName === 'payments') this.loadAdminPayments();
        if (tabName === 'discounts') this.loadAdminDiscounts();
        if (tabName === 'telegram') this.loadAdminTelegram();
    }

    async loadAdminPayments() {
        const tbody = document.getElementById('admin-payments-tbody');
        if (!tbody) return;
        tbody.innerHTML = '<tr><td colspan="7" style="text-align: center; padding: 2rem;">در حال دریافت تراکنش‌های بانکی...</td></tr>';

        try {
            const payments = await window.authManager.adminGetPayments();
            this.adminPaymentsCache = payments;
            this.renderAdminPayments(payments);
        } catch (err) {
            tbody.innerHTML = `<tr><td colspan="7" style="text-align: center; color: #f87171; padding: 2rem;">خطا در دریافت تراکنش‌ها: ${err.message}</td></tr>`;
        }
    }

    renderAdminPayments(payments) {
        const tbody = document.getElementById('admin-payments-tbody');
        if (!tbody) return;
        if (!payments || payments.length === 0) {
            tbody.innerHTML = '<tr><td colspan="7" style="text-align: center; color: var(--text-muted); padding: 2rem;">هنوز تراکنشی در سیستم ثبت نشده است.</td></tr>';
            return;
        }

        const plans = {
            '1m': 'اشتراک ۱ ماهه',
            '3m': 'اشتراک ۳ ماهه',
            '6m': 'اشتراک ۶ ماهه',
            '12m': 'اشتراک ۱۲ ماهه'
        };

        tbody.innerHTML = payments.map(p => {
            let statusBadge = '<span class="badge-status-pending">در انتظار پرداخت</span>';
            if (p.status === 'completed') {
                statusBadge = '<span class="badge-status-completed">✓ پرداخت موفق</span>';
            } else if (p.status === 'failed') {
                statusBadge = '<span class="badge-status-failed">✕ ناموفق / رد شده</span>';
            } else if (p.status === 'canceled') {
                statusBadge = '<span class="badge-status-canceled">لغو شده</span>';
            }

            let pDate = p.created_at || '-';
            try {
                pDate = new Intl.DateTimeFormat('fa-IR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Tehran' }).format(new Date(p.created_at));
            } catch(e) {}

            const planTitle = plans[p.plan_id] || p.plan_id;
            const amountFormatted = Number(p.amount_tomans || 0).toLocaleString('fa-IR');

            return `
                <tr>
                    <td style="font-family: monospace; font-size: 0.85rem; color: #94a3b8;">${p.factor_id || '-'}</td>
                    <td>
                        <strong>${p.user_name || 'کاربر'}</strong>
                        <div style="font-size: 0.78rem; color: var(--text-muted);">${p.user_email || ''}</div>
                    </td>
                    <td><span style="color: #ffc107; font-weight: 600;">${planTitle}</span></td>
                    <td style="font-weight: 700;">${amountFormatted} <span style="font-size: 0.75rem; font-weight: normal;">تومان</span></td>
                    <td style="font-family: monospace; font-weight: 700; color: #4ade80;">${p.trans_id || '-'}</td>
                    <td>${statusBadge}</td>
                    <td style="font-size: 0.82rem; color: var(--text-muted);">${pDate}</td>
                </tr>
            `;
        }).join('');
    }

    async loadAdminUsers() {
        const tbody = document.getElementById('admin-users-tbody');
        if (!tbody) return;
        tbody.innerHTML = '<tr><td colspan="6" style="text-align: center; padding: 2rem;">در حال دریافت اطلاعات کاربران...</td></tr>';

        try {
            const users = await window.authManager.adminGetUsers();
            this.adminUsersCache = users;
            this.renderAdminUsers(users);
        } catch (err) {
            tbody.innerHTML = `<tr><td colspan="6" style="text-align: center; color: #f87171; padding: 2rem;">خطا در دریافت کاربران: ${err.message}</td></tr>`;
        }
    }

    renderAdminUsers(users) {
        const tbody = document.getElementById('admin-users-tbody');
        if (!tbody) return;
        if (!users || users.length === 0) {
            tbody.innerHTML = '<tr><td colspan="6" style="text-align: center; padding: 2rem;">کاربری یافت نشد.</td></tr>';
            return;
        }

        tbody.innerHTML = users.map(u => {
            let isSubActive = u.subscription_status === 'active';
            let expireDateStr = '—';
            if (u.subscription_expires_at) {
                const cleanDate = String(u.subscription_expires_at).replace(' ', 'T');
                const expDate = new Date(cleanDate);
                if (!isNaN(expDate.getTime())) {
                    if (expDate.getTime() < Date.now()) {
                        isSubActive = false;
                    }
                    expireDateStr = expDate.toLocaleDateString('fa-IR');
                } else {
                    expireDateStr = u.subscription_expires_at;
                }
            }

            const subBadge = isSubActive
                ? `<span class="admin-badge badge-active">اشتراک فعال (${u.subscription_plan || 'VIP'})</span>`
                : (u.subscription_status === 'expired'
                    ? '<span class="admin-badge badge-expired">منقضی شده</span>'
                    : '<span class="admin-badge badge-none">بدون اشتراک</span>');

            const expireDate = expireDateStr;

            const userStatusBadge = u.is_blocked === 1
                ? '<span class="admin-badge badge-blocked">مسدود ⛔</span>'
                : (u.role === 'admin'
                    ? '<span class="admin-badge badge-admin">مدیر کل 🛡️</span>'
                    : '<span class="admin-badge badge-active">فعال ✓</span>');

            const roleActionBtn = u.role === 'admin'
                ? `<button type="button" class="btn-admin-action btn-admin-demote" data-user-action="remove_admin" data-user-id="${u.id}" data-user-name="${u.username || u.name || u.email}" title="تنزل رتبه به کاربر عادی">عادی‌سازی</button>`
                : `<button type="button" class="btn-admin-action btn-admin-make-admin" data-user-action="make_admin" data-user-id="${u.id}" data-user-name="${u.username || u.name || u.email}" title="ارتقا به مدیر کل">⭐ ارتقا به مدیر</button>`;

            const changePassBtn = `<button type="button" class="btn-admin-action btn-admin-key" data-user-action="change_password" data-user-id="${u.id}" data-user-name="${u.username || u.name || u.email}" title="تغییر رمز کاربر">🔑 رمز</button>`;

            const deleteBtn = `<button type="button" class="btn-admin-action btn-admin-delete" data-user-action="delete_user" data-user-id="${u.id}" data-user-name="${u.username || u.name || u.email}" title="حذف کاربر و رفع تداخل">🗑️</button>`;

            const blockBtn = u.role === 'admin' ? '' : (u.is_blocked === 1
                ? `<button type="button" class="btn-admin-action btn-admin-unblock" data-user-action="unblock" data-user-id="${u.id}" data-user-name="${u.username || u.name || u.email}">رفع مسدودی</button>`
                : `<button type="button" class="btn-admin-action btn-admin-block" data-user-action="block" data-user-id="${u.id}" data-user-name="${u.username || u.name || u.email}">مسدود سازی</button>`);

            const cancelSubBtn = isSubActive && u.role !== 'admin'
                ? `<button type="button" class="btn-admin-action btn-admin-cancel" data-user-action="cancel_subscription" data-user-id="${u.id}">لغو اشتراک</button>`
                : '';

            return `
                <tr>
                    <td><strong>#${u.id}</strong></td>
                    <td>
                        <div style="font-weight: 700; color: white;">${u.username || u.name || 'بدون نام'}</div>
                        <div style="font-size: 0.78rem; color: var(--text-muted);">${u.email}</div>
                    </td>
                    <td>${subBadge}</td>
                    <td style="font-size: 0.8rem;">${expireDate}</td>
                    <td>${userStatusBadge}</td>
                    <td>
                        <div class="admin-actions-cell">
                            <select class="admin-select-plan" id="plan-select-${u.id}">
                                <option value="1">۱ ماهه</option>
                                <option value="3" selected>۳ ماهه</option>
                                <option value="6">۶ ماهه</option>
                                <option value="12">۱۲ ماهه</option>
                            </select>
                            <button type="button" class="btn-admin-action btn-admin-grant" data-user-action="grant_subscription" data-user-id="${u.id}">
                                + اعطا
                            </button>
                            ${cancelSubBtn}
                            ${roleActionBtn}
                            ${changePassBtn}
                            ${blockBtn}
                            ${deleteBtn}
                        </div>
                    </td>
                </tr>
            `;
        }).join('');

        // Bind action buttons
        tbody.querySelectorAll('[data-user-action]').forEach(btn => {
            btn.addEventListener('click', async (e) => {
                const action = e.currentTarget.dataset.userAction;
                const userId = e.currentTarget.dataset.userId;
                const userName = e.currentTarget.dataset.userName || '';
                const planSelect = document.getElementById(`plan-select-${userId}`);
                const durationMonths = planSelect ? parseInt(planSelect.value, 10) : 1;
                await this.handleAdminUserAction(userId, action, { durationMonths, userName });
            });
        });
    }

    async handleAdminUserAction(userId, action, extra = {}) {
        try {
            if (action === 'make_admin') {
                const userName = extra.userName || `کاربر #${userId}`;
                if (!confirm(`آیا مطمئن هستید که می‌خواهید «${userName}» را به سطح «مدیر کل (Admin)» ارتقا دهید؟`)) {
                    return;
                }
            } else if (action === 'remove_admin') {
                const userName = extra.userName || `کاربر #${userId}`;
                if (!confirm(`آیا می‌خواهید دسترسی مدیریت «${userName}» را لغو کرده و آن را به کاربر عادی تبدیل کنید؟`)) {
                    return;
                }
            } else if (action === 'delete_user') {
                const userName = extra.userName || `کاربر #${userId}`;
                if (!confirm(`⚠️ هشدار: آیا از حذف دائمی اکانت «${userName}» و رفع تداخل آن اطمینان دارید؟ این عملیات غیرقابل بازگشت است.`)) {
                    return;
                }
            } else if (action === 'change_password') {
                const userName = extra.userName || `کاربر #${userId}`;
                const newPass = prompt(`لطفاً رمز عبور جدید را برای «${userName}» وارد کنید (حداقل ۴ کاراکتر):`);
                if (!newPass || newPass.trim().length < 4) {
                    if (newPass !== null) this.showToast('رمز عبور باید حداقل ۴ کاراکتر باشد.');
                    return;
                }
                extra.newPassword = newPass.trim();
            }

            const res = await window.authManager.adminUserAction(userId, action, extra);
            this.showToast(res.message || 'عملیات با موفقیت ثبت شد.');
            // Allow small delay for D1 replication
            await new Promise(r => setTimeout(r, 400));
            await this.loadAdminUsers();
        } catch (err) {
            this.showToast('خطا: ' + err.message);
        }
    }

    async loadAdminDiscounts() {
        const tbody = document.getElementById('admin-discounts-tbody');
        if (!tbody) return;
        tbody.innerHTML = '<tr><td colspan="6" style="text-align: center; padding: 2rem;">در حال دریافت کدهای تخفیف...</td></tr>';

        try {
            const discounts = await window.authManager.adminGetDiscounts();
            if (!discounts || discounts.length === 0) {
                tbody.innerHTML = '<tr><td colspan="6" style="text-align: center; padding: 2rem;">هیچ کد تخفیفی ایجاد نشده است.</td></tr>';
                return;
            }

            tbody.innerHTML = discounts.map(d => {
                const expireStr = d.expires_at ? new Date(d.expires_at).toLocaleDateString('fa-IR') : 'نامحدود';
                const maxStr = d.max_uses > 0 ? `${d.used_count || 0} از ${d.max_uses}` : `${d.used_count || 0} (نامحدود)`;
                const scopeMap = {
                    'all': 'همه پلن‌ها',
                    '1m': '۱ ماهه',
                    '3m': '۳ ماهه',
                    '6m': '۶ ماهه',
                    '12m': '۱۲ ماهه'
                };
                const scopeStr = scopeMap[d.plan_scope] || d.plan_scope || 'همه';

                return `
                    <tr>
                        <td><strong style="color: #ffc107; font-family: monospace; font-size: 1rem;">${d.code}</strong></td>
                        <td><span class="admin-badge badge-active">${d.percent}٪</span></td>
                        <td>${maxStr}</td>
                        <td>${scopeStr}</td>
                        <td>${expireStr}</td>
                        <td>
                            <button type="button" class="btn-admin-action btn-admin-block" data-discount-delete="${d.id}">حذف</button>
                        </td>
                    </tr>
                `;
            }).join('');

            tbody.querySelectorAll('[data-discount-delete]').forEach(btn => {
                btn.addEventListener('click', async (e) => {
                    const id = e.currentTarget.dataset.discountDelete;
                    if (confirm('آیا از حذف این کد تخفیف اطمینان دارید؟')) {
                        try {
                            await window.authManager.adminDeleteDiscount(id);
                            this.showToast('کد تخفیف با موفقیت حذف شد.');
                            this.loadAdminDiscounts();
                        } catch (err) {
                            this.showToast(err.message);
                        }
                    }
                });
            });
        } catch (err) {
            tbody.innerHTML = `<tr><td colspan="6" style="text-align: center; color: #f87171; padding: 2rem;">خطا در دریافت کدهای تخفیف: ${err.message}</td></tr>`;
        }
    }

    async handleAdminCreateDiscount() {
        const codeInput = document.getElementById('discount-code-input');
        const percentInput = document.getElementById('discount-percent-input');
        const maxUsesInput = document.getElementById('discount-maxuses-input');
        const daysInput = document.getElementById('discount-days-input');
        const planSelect = document.getElementById('discount-plan-select');

        const code = codeInput ? codeInput.value.trim().toUpperCase() : '';
        const percent = percentInput ? parseInt(percentInput.value) : 0;
        const maxUses = maxUsesInput && maxUsesInput.value ? parseInt(maxUsesInput.value) : 0;
        const expiresDays = daysInput && daysInput.value ? parseInt(daysInput.value) : 0;
        const planScope = planSelect ? planSelect.value : 'all';

        if (!code || !percent || percent <= 0 || percent > 100) {
            this.showToast('لطفاً کد تخفیف و درصد معتبر (۱ تا ۱۰۰) وارد کنید.');
            return;
        }

        try {
            await window.authManager.adminCreateDiscount({ code, percent, maxUses, planScope, expiresDays });
            this.showToast(`کد تخفیف ${code} با موفقیت ساخته شد.`);
            if (codeInput) codeInput.value = '';
            if (percentInput) percentInput.value = '';
            if (maxUsesInput) maxUsesInput.value = '';
            if (daysInput) daysInput.value = '';
            this.loadAdminDiscounts();
        } catch (err) {
            this.showToast('خطا در ساخت کد تخفیف: ' + err.message);
        }
    }

    async handleAdminChangeCredentials() {
        const emailInput = document.getElementById('admin-new-email');
        const uInput = document.getElementById('admin-new-username');
        const pInput = document.getElementById('admin-new-password');
        const newEmail = emailInput ? emailInput.value.trim() : '';
        const newUsername = uInput ? uInput.value.trim() : '';
        const newPassword = pInput ? pInput.value.trim() : '';

        if (!newEmail && !newUsername && !newPassword) {
            this.showToast('لطفاً ایمیل، نام کاربری یا رمز عبور جدید را وارد کنید.');
            return;
        }

        try {
            const res = await window.authManager.adminChangeCredentials(newUsername, newPassword, newEmail);
            this.showToast(res.message || 'مشخصات مدیر به‌روزرسانی شد.');
            if (emailInput) emailInput.value = '';
            if (uInput) uInput.value = '';
            if (pInput) pInput.value = '';
            await new Promise(r => setTimeout(r, 400));
            await this.loadAdminUsers();
        } catch (err) {
            this.showToast('خطا: ' + err.message);
        }
    }

    async loadAdminTelegram() {
        const listEl = document.getElementById('admin-telegram-recent-list');
        const newsListEl = document.getElementById('admin-telegram-recent-news-list');
        const slotsContainer = document.getElementById('admin-telegram-slots-container');
        const clockEl = document.getElementById('admin-telegram-tehran-clock');

        if (listEl) {
            listEl.innerHTML = '<div style="color: var(--text-muted); font-size: 0.85rem; text-align: center;">در حال دریافت سابقه ارسال...</div>';
        }
        if (newsListEl) {
            newsListEl.innerHTML = '<div style="color: var(--text-muted); font-size: 0.85rem; text-align: center;">در حال بارگذاری اخبار...</div>';
        }

        try {
            const data = await window.authManager.adminGetTelegramStatus();

            // 1. Tehran Clock
            if (clockEl && data.tehranTime) {
                clockEl.textContent = data.tehranTime;
            }

            // 2. Scheduled Daily Slots
            if (slotsContainer && Array.isArray(data.scheduledSlots)) {
                slotsContainer.innerHTML = data.scheduledSlots.map(slot => {
                    if (slot.posted) {
                        return `
                            <div style="background: rgba(74, 222, 128, 0.15); border: 1px solid rgba(74, 222, 128, 0.35); padding: 0.6rem 0.5rem; border-radius: 8px; text-align: center;">
                                <div style="font-weight: 700; color: #4ade80; font-size: 0.85rem;">✓ ${slot.label}</div>
                                <div style="color: #fff; font-size: 0.72rem; margin-top: 0.25rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;" title="${slot.item || ''}">${slot.item ? '🎬 ' + slot.item : 'ارسال شده'}</div>
                            </div>
                        `;
                    } else {
                        return `
                            <div style="background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.08); padding: 0.6rem 0.5rem; border-radius: 8px; text-align: center;">
                                <div style="font-weight: 600; color: var(--text-secondary); font-size: 0.85rem;">⏳ ${slot.label}</div>
                                <div style="color: var(--text-muted); font-size: 0.72rem; margin-top: 0.25rem;">در انتظار نوبت</div>
                            </div>
                        `;
                    }
                }).join('');
            }

            // 3. Recent Movies
            if (listEl) {
                const recent = (data.recentSlots && data.recentSlots.length > 0) ? data.recentSlots : (data.recentPosts || []);
                if (recent.length === 0) {
                    listEl.innerHTML = '<div style="color: var(--text-muted); font-size: 0.85rem; text-align: center;">هنوز فیلمی ثبت نشده است.</div>';
                } else {
                    listEl.innerHTML = recent.map(p => {
                        let dateStr = p.posted_at ? new Date(p.posted_at).toLocaleDateString('fa-IR', { hour: '2-digit', minute: '2-digit' }) : 'امروز';
                        const slotTag = p.slot_hour ? `<span style="background: rgba(41, 182, 246, 0.15); color: #38bdf8; padding: 2px 6px; border-radius: 4px; font-size: 0.72rem; margin-right: 6px;">ساعت ${p.slot_hour}:۰۰</span>` : '';
                        return `
                            <div style="display: flex; justify-content: space-between; align-items: center; padding: 0.45rem 0.6rem; border-bottom: 1px solid rgba(255,255,255,0.06); font-size: 0.84rem;">
                                <span style="color: #fff; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 70%;">🎬 ${p.title || 'فیلم شناسه ' + (p.item_id || p.movie_id)}</span>
                                <span style="color: var(--text-muted); font-size: 0.75rem; flex-shrink: 0;">${slotTag}${dateStr}</span>
                            </div>
                        `;
                    }).join('');
                }
            }

            // 4. Recent News
            if (newsListEl) {
                const news = data.recentNews || [];
                if (news.length === 0) {
                    newsListEl.innerHTML = '<div style="color: var(--text-muted); font-size: 0.85rem; text-align: center;">هنوز خبری منتشر نشده است.</div>';
                } else {
                    newsListEl.innerHTML = news.map(n => {
                        let dateStr = n.created_at ? new Date(n.created_at).toLocaleDateString('fa-IR', { hour: '2-digit', minute: '2-digit' }) : '';
                        return `
                            <div style="display: flex; justify-content: space-between; align-items: center; padding: 0.45rem 0.6rem; border-bottom: 1px solid rgba(255,255,255,0.06); font-size: 0.84rem;">
                                <span style="color: #fff; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 75%;" title="${n.title || ''}">📰 ${n.title || 'خبر هالیوود'}</span>
                                <span style="color: var(--text-muted); font-size: 0.75rem; flex-shrink: 0;">${dateStr}</span>
                            </div>
                        `;
                    }).join('');
                }
            }
        } catch (err) {
            if (listEl) listEl.innerHTML = `<div style="color: #f87171; font-size: 0.85rem; text-align: center;">خطا در دریافت وضعیت: ${err.message}</div>`;
        }
    }

    async handleAdminSendTelegram() {
        const btn = document.getElementById('admin-send-telegram-btn');
        const resBox = document.getElementById('admin-telegram-result');
        if (!btn) return;

        const originalHtml = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = '<span>⏳ در حال یافتن فیلم جدید و ارسال به تلگرام...</span>';
        if (resBox) resBox.style.display = 'none';

        try {
            const data = await window.authManager.adminSendTelegramRecommendation();
            btn.disabled = false;
            btn.innerHTML = originalHtml;

            if (resBox) {
                resBox.style.display = 'block';
                if (data.success) {
                    resBox.style.background = 'rgba(74, 222, 128, 0.15)';
                    resBox.style.color = '#4ade80';
                    resBox.style.border = '1px solid rgba(74, 222, 128, 0.3)';
                    resBox.innerHTML = `✅ <b>موفقیت:</b> ${data.message}`;
                    this.showToast('پست پیشنهادی با موفقیت در کانال منتشر شد!');
                } else {
                    resBox.style.background = 'rgba(251, 191, 36, 0.15)';
                    resBox.style.color = '#fbbf24';
                    resBox.style.border = '1px solid rgba(251, 191, 36, 0.3)';
                    resBox.innerHTML = `⚠️ <b>عدم ارسال:</b> ${data.message}`;
                    this.showToast(data.message);
                }
            }
            this.loadAdminTelegram();
        } catch (err) {
            btn.disabled = false;
            btn.innerHTML = originalHtml;
            this.showToast('خطا: ' + err.message);

            if (resBox) {
                resBox.style.display = 'block';
                resBox.style.background = 'rgba(248, 113, 113, 0.15)';
                resBox.style.color = '#f87171';
                resBox.style.border = '1px solid rgba(248, 113, 113, 0.3)';
                resBox.innerHTML = `❌ <b>خطا در ارسال:</b> ${err.message}`;
            }
        }
    }

    async handleAdminSendTelegramNews() {
        const btn = document.getElementById('admin-send-telegram-news-btn');
        const resBox = document.getElementById('admin-telegram-result');
        if (!btn) return;

        const originalHtml = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = '<span>⏳ در حال تولید و بازنویسی خبر با Gemini...</span>';
        if (resBox) resBox.style.display = 'none';

        try {
            const data = await window.authManager.adminSendTelegramNews(true);
            btn.disabled = false;
            btn.innerHTML = originalHtml;

            if (resBox) {
                resBox.style.display = 'block';
                if (data.success) {
                    resBox.style.background = 'rgba(74, 222, 128, 0.15)';
                    resBox.style.color = '#4ade80';
                    resBox.style.border = '1px solid rgba(74, 222, 128, 0.3)';
                    resBox.innerHTML = `✅ <b>موفقیت:</b> ${data.message}`;
                    this.showToast('خبر هالیوود با موفقیت در کانال منتشر شد!');
                } else {
                    resBox.style.background = 'rgba(251, 191, 36, 0.15)';
                    resBox.style.color = '#fbbf24';
                    resBox.style.border = '1px solid rgba(251, 191, 36, 0.3)';
                    resBox.innerHTML = `⚠️ <b>عدم ارسال:</b> ${data.message}`;
                    this.showToast(data.message);
                }
            }
            this.loadAdminTelegram();
        } catch (err) {
            btn.disabled = false;
            btn.innerHTML = originalHtml;
            this.showToast('خطا: ' + err.message);

            if (resBox) {
                resBox.style.display = 'block';
                resBox.style.background = 'rgba(248, 113, 113, 0.15)';
                resBox.style.color = '#f87171';
                resBox.style.border = '1px solid rgba(248, 113, 113, 0.3)';
                resBox.innerHTML = `❌ <b>خطا در ارسال:</b> ${err.message}`;
            }
        }
    }

    async handleAdminRunTelegramAutopilot() {
        const btn = document.getElementById('admin-send-telegram-autopilot-btn');
        const resBox = document.getElementById('admin-telegram-result');
        if (!btn) return;

        const originalHtml = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = '<span>⏳ در حال اجرای چرخه اتوپایلوت...</span>';
        if (resBox) resBox.style.display = 'none';

        try {
            const data = await window.authManager.adminRunTelegramAutopilot();
            btn.disabled = false;
            btn.innerHTML = originalHtml;

            if (resBox) {
                resBox.style.display = 'block';
                resBox.style.background = 'rgba(74, 222, 128, 0.15)';
                resBox.style.color = '#4ade80';
                resBox.style.border = '1px solid rgba(74, 222, 128, 0.3)';
                resBox.innerHTML = `⚡ <b>نتیجه چرخه اتوپایلوت:</b> ${data.message}`;
            }
            this.showToast('چرخه اتوپایلوت با موفقیت اجرا شد.');
            this.loadAdminTelegram();
        } catch (err) {
            btn.disabled = false;
            btn.innerHTML = originalHtml;
            this.showToast('خطا: ' + err.message);

            if (resBox) {
                resBox.style.display = 'block';
                resBox.style.background = 'rgba(248, 113, 113, 0.15)';
                resBox.style.color = '#f87171';
                resBox.style.border = '1px solid rgba(248, 113, 113, 0.3)';
                resBox.innerHTML = `❌ <b>خطا در اتوپایلوت:</b> ${err.message}`;
            }
        }
    }

    /**
     * Toast System
     */
    showToast(message) {
        const toast = document.getElementById('toast-box');
        if (!toast) return;
        toast.textContent = message;
        toast.classList.add('show');
        clearTimeout(this.toastTimer);
        this.toastTimer = setTimeout(() => {
            toast.classList.remove('show');
        }, 3000);
    }
}

// Global App Bootstrapper
document.addEventListener('DOMContentLoaded', () => {
    window.app = new CinemaApp();
    window.app.init();
});
