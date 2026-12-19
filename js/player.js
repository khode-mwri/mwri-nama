// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * CinemaHub / MwriHub Advanced MX-Style Video Player
 * Features:
 * - Touch Gestures: Left side vertical swipe for Volume, Right side for Brightness, Horizontal for Seek
 * - Double-Tap forward/rewind 10 seconds with ripple animations
 * - Screen Lock / Child Lock mode
 * - Custom Subtitles (.srt and .vtt file upload from device)
 * - Aspect Ratio / Zoom Modes (Fit, Fill / Zoom, Stretch)
 * - Playback Speed Controls (0.5x to 2x)
 * - Picture-in-Picture (PiP)
 * - Auto-Resume Playback memory (saves position every 3 seconds to localStorage)
 * - Full Keyboard Shortcuts
 */

class MXPlayer {
    constructor() {
        this.video = null;
        this.modal = null;
        this.currentMovie = null;
        this.currentSource = null;
        this.brightness = 1.0;
        this.volume = 1.0;
        this.isLocked = false;
        this.isLandscape = false;
        this.aspectRatioModes = ['fit', 'fill', 'stretch'];
        this.currentAspectIndex = 0;
        this.saveInterval = null;
        this.controlsTimeout = null;
        this.touchStartX = 0;
        this.touchStartY = 0;
        this.touchStartTime = 0;
        this.isSwiping = false;
        this.isScrubbing = false;
        this.tapTimer = null;
        this.hasTriedDirectFallback = false;
        this.swipeType = null; // 'volume', 'brightness', 'seek'
        this.seekTarget = 0;
        this.availableSources = [];
        this.currentQuality = '';
        this.currentSubtitleUrl = null;
        this.savedResumeTime = 0;
        this.resumeTimer = null;
        this.hudTimer = null;
        this.fallbackTimer = null;
        this.lastTouchAt = 0;
        // True while the modal is showing the immediate "MKV cannot play here"
        // banner: tearing down the previous stream must not trigger a probe.
        this.suppressErrorEvents = false;
        this._initialized = false;
    }

    init() {
        // Idempotent: the bundles are also re-evaluated when the WebView restores a
        // page, and a second bind() doubled every listener (every click ran twice,
        // every key needed two presses).
        if (this._initialized) return;
        this.modal = document.getElementById('video-player-modal');
        this.video = document.getElementById('mx-video-element');
        if (!this.modal || !this.video) return;
        this._initialized = true;

        this.bindEvents();
        this.bindGestures();
        this.bindKeyboard();

        // Fullscreen state listeners
        const onFsChange = () => {
            if (!document.fullscreenElement && !document.webkitFullscreenElement) {
                if (this.isLandscape) {
                    this.isLandscape = false;
                    if (screen.orientation && screen.orientation.unlock) {
                        try { screen.orientation.unlock(); } catch (e) {}
                    }
                    this.modal?.classList.remove('pseudo-landscape');
                }
            }
        };
        document.addEventListener('fullscreenchange', onFsChange);
        document.addEventListener('webkitfullscreenchange', onFsChange);

        // Listen for physical device orientation changes
        window.addEventListener('resize', () => {
            if (window.innerWidth > window.innerHeight && this.modal?.classList.contains('pseudo-landscape')) {
                this.modal.classList.remove('pseudo-landscape');
                this.isLandscape = true;
            }
        });
        if (screen.orientation && screen.orientation.addEventListener) {
            screen.orientation.addEventListener('change', () => {
                if (screen.orientation.type && screen.orientation.type.includes('landscape') && this.modal?.classList.contains('pseudo-landscape')) {
                    this.modal.classList.remove('pseudo-landscape');
                    this.isLandscape = true;
                }
            });
        }
    }

    bindEvents() {
        // Close Button
        document.getElementById('mx-close-btn')?.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            this.close(true);
        });

        // Play / Pause Buttons (Bottom Bar + Center Screen)
        const playBtn = document.getElementById('mx-play-toggle-btn');
        const centerPlayBtn = document.getElementById('mx-center-play-btn');
        playBtn?.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            this.togglePlay();
        });
        centerPlayBtn?.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            this.togglePlay();
        });

        // Desktop click / double-click on video area
        const gestureArea = document.getElementById('mx-gesture-area');
        let desktopClickTimer = null;
        let lastDesktopClick = 0;
        let lastDesktopX = 0;

        gestureArea?.addEventListener('click', (e) => {
            if (this.isLocked) return;
            if (e.pointerType === 'touch' || e.detail === 0) return;
            // Phones deliver a synthetic `click` (detail = 1, no pointerType) right
            // after the `touchend` the gesture handler already acted on, so one
            // double-tap seeked +10s twice (+20s) and one tap both toggled the
            // controls and play/pause. Ignore clicks that echo a handled touch.
            if (Date.now() - (this.lastTouchAt || 0) < 700) return;

            const now = Date.now();
            const isDouble = (now - lastDesktopClick < 350) && (Math.abs(e.clientX - lastDesktopX) < 60);

            if (isDouble) {
                clearTimeout(desktopClickTimer);
                desktopClickTimer = null;
                lastDesktopClick = 0;
                const isRight = e.clientX > window.innerWidth / 2;
                if (isRight) {
                    this.seekRelative(10);
                    this.triggerRipple('right');
                } else {
                    this.seekRelative(-10);
                    this.triggerRipple('left');
                }
            } else {
                lastDesktopClick = now;
                lastDesktopX = e.clientX;
                clearTimeout(desktopClickTimer);
                desktopClickTimer = setTimeout(() => {
                    this.togglePlay();
                    lastDesktopClick = 0;
                }, 280);
            }
        });

        // Video State Listeners with Buffering Spinner
        this.video.addEventListener('play', () => {
            this.updatePlayButton(true);
            // Do NOT drop the spinner here: `play` fires as soon as play() is
            // accepted, i.e. while /api/stream is still connecting. Hiding it there
            // left the user in front of a black screen with no feedback while the
            // stream was being resolved (and forever when the origin hangs).
            if (this.video.readyState >= 3) this.showSpinner(false);
        });
        this.video.addEventListener('pause', () => {
            this.updatePlayButton(false);
            this.showSpinner(false);
        });
        this.video.addEventListener('waiting', () => this.showSpinner(true));
        this.video.addEventListener('seeking', () => this.showSpinner(true));
        this.video.addEventListener('loadstart', () => this.showSpinner(true));
        this.video.addEventListener('canplay', () => this.showSpinner(false));
        this.video.addEventListener('seeked', () => this.showSpinner(false));
        this.video.addEventListener('playing', () => this.showSpinner(false));
        this.video.addEventListener('timeupdate', () => {
            this.onTimeUpdate();
            this.showSpinner(false);
        });
        this.video.addEventListener('loadedmetadata', () => {
            this.onLoadedMetadata();
            this.showSpinner(false);
        });
        this.video.addEventListener('progress', () => this.updateBuffered());
        this.video.addEventListener('ended', () => this.onEnded());
        this.video.addEventListener('error', (e) => {
            this.showSpinner(false);
            this.onError(e);
        });

        // Timeline Rail: Instant Click-to-Seek & Smooth Dragging on Desktop/Mobile
        const timelineContainer = document.getElementById('mx-timeline-container') || document.querySelector('.mx-timeline-container');
        const scrubber = document.getElementById('mx-timeline-scrubber');
        const playedBar = document.getElementById('mx-played-bar');

        const seekTimelineAt = (clientX) => {
            if (!timelineContainer) return;
            const rect = timelineContainer.getBoundingClientRect();
            if (rect.width <= 0) return;
            const offsetX = Math.max(0, Math.min(clientX - rect.left, rect.width));
            const percent = (offsetX / rect.width) * 100;

            if (scrubber) scrubber.value = percent;
            if (playedBar) playedBar.style.width = `${percent}%`;

            const dur = this.video?.duration || 0;
            if (dur > 0) {
                const targetTime = (percent / 100) * dur;
                this.video.currentTime = targetTime;
                const timeEl = document.getElementById('mx-time-display');
                if (timeEl) {
                    timeEl.textContent = `${this.formatTime(targetTime)} / ${this.formatTime(dur)}`;
                }
            }
        };

        let isDraggingTimeline = false;

        timelineContainer?.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            e.stopPropagation();
            isDraggingTimeline = true;
            this.isScrubbing = true;
            timelineContainer.classList.add('dragging');
            try {
                timelineContainer.setPointerCapture(e.pointerId);
            } catch (err) {}
            seekTimelineAt(e.clientX);
        });

        timelineContainer?.addEventListener('pointermove', (e) => {
            if (!isDraggingTimeline) return;
            e.preventDefault();
            e.stopPropagation();
            seekTimelineAt(e.clientX);
        });

        const stopTimelineDrag = (e) => {
            if (isDraggingTimeline) {
                isDraggingTimeline = false;
                timelineContainer?.classList.remove('dragging');
                try {
                    if (e && e.pointerId && timelineContainer?.hasPointerCapture(e.pointerId)) {
                        timelineContainer.releasePointerCapture(e.pointerId);
                    }
                } catch (err) {}
                setTimeout(() => { this.isScrubbing = false; }, 120);
            }
        };

        timelineContainer?.addEventListener('pointerup', stopTimelineDrag);
        timelineContainer?.addEventListener('pointercancel', stopTimelineDrag);

        // Volume Bar & Mute Icon Toggle
        const volumeSlider = document.getElementById('mx-volume-slider');
        volumeSlider?.addEventListener('input', (e) => {
            this.setVolume(e.target.value / 100);
        });
        const volumeIcon = document.querySelector('.mx-volume-wrap svg');
        if (volumeIcon) {
            volumeIcon.style.cursor = 'pointer';
            volumeIcon.addEventListener('click', () => {
                this.video.muted = !this.video.muted;
                this.showHud('volume', this.video.muted ? 0 : Math.round(this.video.volume * 100));
            });
        }

        // Fullscreen Toggle
        document.getElementById('mx-fullscreen-btn')?.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            this.toggleFullscreen();
        });

        // Mobile Screen Rotate / Landscape Toggle
        document.getElementById('mx-rotate-btn')?.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            this.toggleOrientation();
        });

        // Lock Button
        document.getElementById('mx-lock-btn')?.addEventListener('click', () => this.toggleLock());
        document.getElementById('mx-unlock-floating-btn')?.addEventListener('click', () => this.toggleLock());

        // Aspect Ratio Toggle
        document.getElementById('mx-aspect-btn')?.addEventListener('click', () => this.cycleAspectRatio());

        // Speed Menu Toggle
        const speedBtn = document.getElementById('mx-speed-btn');
        const speedMenu = document.getElementById('mx-speed-menu');
        speedBtn?.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!speedMenu) return;
            const isOpen = speedMenu.classList.toggle('active');
            if (isOpen) {
                clearTimeout(this.controlsTimeout); // Keep controls visible while menu is open
            } else {
                this.showControls();
            }
        });

        // Close speed menu when clicking outside
        document.addEventListener('click', (e) => {
            if (speedMenu && speedMenu.classList.contains('active') && !speedMenu.contains(e.target) && e.target !== speedBtn) {
                speedMenu.classList.remove('active');
                this.showControls();
            }
        });

        document.querySelectorAll('[data-speed]').forEach(item => {
            item.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                const speed = parseFloat(e.currentTarget.dataset.speed);
                this.setSpeed(speed);
                document.querySelectorAll('[data-speed]').forEach(el => el.classList.remove('active'));
                e.currentTarget.classList.add('active');
                speedMenu?.classList.remove('active');
                this.showHud('speed', `${speed}x`);
                this.showControls();
            });
        });

        // Subtitle Toggle & Sheet Management
        const subBtn = document.getElementById('mx-sub-btn');
        const subClose = document.getElementById('mx-sub-sheet-close');
        const subInput = document.getElementById('mx-sub-file-input');
        const subPickBtn = document.getElementById('mx-sub-pick-file-btn');
        const subLoadUrlBtn = document.getElementById('mx-sub-load-url-btn');

        subBtn?.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            this.openSubtitleSheet();
        });

        subClose?.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            this.closeSubtitleSheet();
        });

        subPickBtn?.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            subInput?.click();
        });

        subInput?.addEventListener('change', (e) => {
            this.handleSubtitleUpload(e);
            this.closeSubtitleSheet();
        });

        subLoadUrlBtn?.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const urlInput = document.getElementById('mx-sub-url-input');
            if (urlInput && urlInput.value.trim()) {
                this.loadSubtitleFromUrl(urlInput.value.trim());
                this.closeSubtitleSheet();
            }
        });

        // Picture in Picture
        document.getElementById('mx-pip-btn')?.addEventListener('click', () => this.togglePiP());

        // Auto Hide Controls on Inactivity
        this.modal.addEventListener('mousemove', () => this.showControls());
        this.modal.addEventListener('touchstart', () => this.showControls(), { passive: true });

        // Resume Playback Banner Actions
        document.getElementById('mx-resume-yes')?.addEventListener('click', () => {
            if (this.savedResumeTime) {
                this.video.currentTime = this.savedResumeTime;
                this.hideResumeBanner();
            }
        });
        document.getElementById('mx-resume-no')?.addEventListener('click', () => {
            this.hideResumeBanner();
        });
    }

    /**
     * Touch Gestures (Volume, Brightness, Seek, Double-Tap)
     */
    bindGestures() {
        const area = document.getElementById('mx-gesture-area');
        if (!area) return;

        let lastTap = 0;
        let lastTapX = 0;

        area.addEventListener('touchstart', (e) => {
            if (this.isLocked || e.touches.length !== 1) return;
            const touch = e.touches[0];
            this.touchStartX = touch.clientX;
            this.touchStartY = touch.clientY;
            this.touchStartTime = Date.now();
            this.isSwiping = false;
            this.swipeType = null;
        }, { passive: true });

        area.addEventListener('touchmove', (e) => {
            if (this.isLocked || e.touches.length !== 1) return;
            const touch = e.touches[0];
            const deltaX = touch.clientX - this.touchStartX;
            const deltaY = touch.clientY - this.touchStartY;

            // Detect swipe direction
            if (!this.isSwiping) {
                if (Math.abs(deltaX) > 25 && Math.abs(deltaX) > Math.abs(deltaY)) {
                    this.isSwiping = true;
                    this.swipeType = 'seek';
                    this.seekTarget = this.video.currentTime;
                } else if (Math.abs(deltaY) > 25) {
                    this.isSwiping = true;
                    // Left side = Volume, Right side = Brightness
                    const isRightSide = this.touchStartX > window.innerWidth / 2;
                    this.swipeType = isRightSide ? 'brightness' : 'volume';
                }
            }

            if (this.isSwiping) {
                if (this.swipeType === 'brightness') {
                    // Up = brighter, Down = darker
                    const step = -deltaY * 0.005;
                    this.setBrightness(this.brightness + step);
                    this.showHud('brightness', Math.round(this.brightness * 100));
                    this.touchStartY = touch.clientY; // relative updates
                } else if (this.swipeType === 'volume') {
                    // Up = louder, Down = quieter
                    const step = -deltaY * 0.005;
                    this.setVolume(this.video.volume + step);
                    this.showHud('volume', Math.round(this.video.volume * 100));
                    this.touchStartY = touch.clientY;
                } else if (this.swipeType === 'seek') {
                    const seekDelta = deltaX * 0.4;
                    this.seekTarget = this.clampTime(this.seekTarget + seekDelta);
                    this.showHud('seek', this.formatTime(this.seekTarget));
                    this.touchStartX = touch.clientX;
                }
            }
        }, { passive: true });

        area.addEventListener('touchend', (e) => {
            // Stamp the tap so the synthetic `click` the browser fires right after it
            // is not handled a second time by the desktop click handler.
            this.lastTouchAt = Date.now();
            if (this.isLocked) return;

            if (this.isSwiping) {
                if (this.swipeType === 'seek' && this.seekTarget) {
                    this.video.currentTime = this.seekTarget;
                }
                this.isSwiping = false;
                this.hideHud();
                return;
            }

            if (e.cancelable) e.preventDefault();

            // Double Tap vs Single Tap Detection
            const now = Date.now();
            const touch = e.changedTouches[0];
            if (!touch) return;
            const timeSinceLastTap = now - lastTap;
            const distSinceLastTap = Math.abs(touch.clientX - lastTapX);

            if (timeSinceLastTap < 350 && distSinceLastTap < 80) {
                // Double tap occurred!
                clearTimeout(this.tapTimer);
                this.tapTimer = null;
                const isRight = touch.clientX > window.innerWidth / 2;
                if (isRight) {
                    this.seekRelative(10);
                    this.triggerRipple('right');
                } else {
                    this.seekRelative(-10);
                    this.triggerRipple('left');
                }
                lastTap = 0;
            } else {
                lastTap = now;
                lastTapX = touch.clientX;
                clearTimeout(this.tapTimer);
                this.tapTimer = setTimeout(() => {
                    // Single tap: toggle controls visibility
                    this.toggleControls();
                    lastTap = 0;
                }, 280);
            }
        });
    }

    /**
     * Keyboard Shortcuts
     */
    bindKeyboard() {
        document.addEventListener('keydown', (e) => {
            if (!this.modal || !this.modal.classList.contains('active')) return;
            if (e.defaultPrevented) return;

            // Escape is the one shortcut that must survive every state: it leaves
            // fullscreen, then the subtitle sheet, then the player.
            if (e.key === 'Escape') {
                if (document.fullscreenElement || document.webkitFullscreenElement) {
                    this.exitFullscreenSafe();
                } else if (document.getElementById('mx-sub-sheet')?.classList.contains('active')) {
                    this.closeSubtitleSheet();
                } else {
                    this.close();
                }
                return;
            }

            // The subtitle URL field lives inside the player: typing in it must not
            // seek, mute or pause the video (arrow keys moved the caret *and* the
            // film; space paused it instead of typing a space).
            if (this.isTextEntry(e.target)) return;

            if (this.isLocked) {
                if (e.key === 'l' || e.key === 'L') this.toggleLock();
                return;
            }

            switch (e.key) {
                case ' ':
                case 'k':
                case 'K':
                    e.preventDefault();
                    this.togglePlay();
                    break;
                case 'ArrowLeft':
                    e.preventDefault();
                    this.seekRelative(-10);
                    break;
                case 'ArrowRight':
                    e.preventDefault();
                    this.seekRelative(10);
                    break;
                case 'ArrowUp':
                    e.preventDefault();
                    this.setVolume((this.video.volume || 0) + 0.1);
                    this.showHud('volume', Math.round((this.video.volume || 0) * 100));
                    break;
                case 'ArrowDown':
                    e.preventDefault();
                    this.setVolume((this.video.volume || 0) - 0.1);
                    this.showHud('volume', Math.round((this.video.volume || 0) * 100));
                    break;
                case 'f':
                case 'F':
                    e.preventDefault();
                    this.toggleFullscreen();
                    break;
                case 'm':
                case 'M':
                    e.preventDefault();
                    this.video.muted = !this.video.muted;
                    this.showHud('volume', this.video.muted ? 0 : Math.round((this.video.volume || 0) * 100));
                    break;
                case 'l':
                case 'L':
                    this.toggleLock();
                    break;
            }
        });
    }

    /** True when the keystroke belongs to a form field, not to the player. */
    isTextEntry(target) {
        const el = target && target.nodeType === 1 ? target : null;
        if (!el) return false;
        const tag = String(el.tagName || '').toLowerCase();
        if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
        return el.isContentEditable === true;
    }

    /**
     * Leave fullscreen without ever throwing.
     * Safari/iOS exposes only `webkitExitFullscreen`, so the old
     * `document.exitFullscreen()` call inside the Escape branch threw a
     * TypeError there — pressing Escape with the player in native fullscreen
     * left it stuck fullscreen with no keyboard exit.
     */
    exitFullscreenSafe() {
        try {
            if (typeof document.exitFullscreen === 'function') {
                const p = document.exitFullscreen();
                if (p && typeof p.catch === 'function') p.catch(() => {});
                return;
            }
            if (typeof document.webkitExitFullscreen === 'function') {
                document.webkitExitFullscreen();
            }
        } catch (e) {
            // Already out of fullscreen, or the API refused: nothing to do.
        }
    }

    /**
     * Check if player modal is currently open
     */
    isOpen() {
        return !!(this.modal && this.modal.classList.contains('active'));
    }

    /**
     * Container of a media file from the URL path (query/hash ignored), e.g.
     * 'mkv' or 'mp4'. Used to stop a doomed browser playback attempt before it
     * reaches /api/stream. Returns '' when the URL has no media extension.
     */
    detectSourceContainer(sourceUrl, typeHint = '') {
        const raw = String(sourceUrl || '').trim();
        let path = raw.split(/[?#]/)[0];
        try {
            path = new URL(raw, 'https://mwri.app').pathname || path;
        } catch (e) {}
        try {
            path = decodeURIComponent(path);
        } catch (e) {}
        const match = path.toLowerCase().match(/\.([a-z0-9]{2,5})$/);
        const MEDIA_EXTENSIONS = ['mp4', 'm4v', 'mkv', 'mk3d', 'webm', 'm3u8', 'mov', 'mpeg', 'mpg', 'ogv', 'ogg'];
        if (match && MEDIA_EXTENSIONS.indexOf(match[1]) !== -1) {
            return (match[1] === 'mk3d') ? 'mkv' : match[1];
        }
        // Fallback for extension-less CDN URLs; the URL path always wins when
        // it carries a media extension (the upstream `type` field is unreliable).
        const hint = String(typeHint || '').toLowerCase();
        if (/m3u8|mpegurl|hls/.test(hint)) return 'm3u8';
        if (/webm/.test(hint)) return 'webm';
        if (/matroska|mkv/.test(hint)) return 'mkv';
        if (/mp4|m4v/.test(hint)) return 'mp4';
        if (/quicktime|\bmov\b/.test(hint)) return 'mov';
        return '';
    }

    isMkvSource(sourceUrl, typeHint = '') {
        return this.detectSourceContainer(sourceUrl, typeHint) === 'mkv';
    }

    /**
     * True inside the Android app shell. The native-bridge shim replaces
     * window.mxPlayer.play before the web player ever sees the call, so MKV still
     * opens in ExoPlayer there; the web-player guard must stay off in that case.
     */
    isNativeAppPlayback() {
        try {
            if (window.MwriNative && window.MwriNative.isNative === true) return true;
            if (window.MWRI_CONFIG && window.MWRI_CONFIG.isNative === true) return true;
        } catch (e) {}
        return false;
    }

    /**
     * Open player with movie & source URL
     */
    play(movie, sourceUrl, qualityTitle = '', availableSources = [], typeHint = '') {
        // Without the markup there is nothing to drive; the old code threw a
        // TypeError on `.classList` and left a dead player in the page.
        if (!this.modal || !this.video) return;
        this.suppressErrorEvents = false;

        // Browsers cannot demux Matroska. On the plain web an MKV click used to
        // set video.src and wait 5–24 s for /api/stream to fail before showing the
        // «فرمت MKV پشتیبانی نمی‌شود» banner. Show that same banner immediately and
        // never issue the stream request. The Android app/native bridge intercepts
        // mxPlayer.play before this runs, so native MKV playback is unchanged.
        if (this.isMkvSource(sourceUrl, typeHint) && !this.isNativeAppPlayback()) {
            this.showMkvUnsupported(movie, sourceUrl, qualityTitle, availableSources);
            return;
        }

        const wasOpen = this.isOpen();
        // A quality switch re-enters play() for the *same* movie. That is a reload,
        // not a new session: it must not re-offer "continue from 10:00" over the
        // video the user just resumed.
        const isQualitySwitch = !!(wasOpen && movie && this.currentMovie &&
            String(this.currentMovie.id) === String(movie.id));

        // Re-entering play() for another quality must not inherit anything from the
        // previous call: the one-shot direct fallback, the old resume time/banner and
        // the previous error banner all used to survive into the next session.
        this.currentMovie = movie;
        this.currentSource = sourceUrl;
        this.currentQuality = qualityTitle || '';
        this.availableSources = availableSources || [];
        this.hasTriedDirectFallback = false;
        // A watchdog armed for a previous attempt must never fire into this one.
        clearTimeout(this.fallbackTimer);
        this.fallbackTimer = null;
        this.hideResumeBanner();
        const staleBanner = document.getElementById('mx-error-banner');
        if (staleBanner) staleBanner.classList.remove('show');

        this.setTitle(movie, this.currentQuality);

        // Set Video Source via HTTPS Stream Proxy to prevent Mixed Content blocking, sanitize headers, and enforce CORS
        const sessionToken = window.authManager?.sessionToken || 'guest';
        const tokenQuery = sessionToken ? `&token=${encodeURIComponent(sessionToken)}` : '';
        const streamUrl = (sourceUrl && (sourceUrl.startsWith('http://') || sourceUrl.startsWith('https://')))
            ? `/api/stream?url=${encodeURIComponent(sourceUrl)}${tokenQuery}`
            : sourceUrl;

        this.video.src = streamUrl;
        this.video.load();

        this.modal.classList.add('active');
        document.body.classList.add('modal-open');

        // Reset orientation states
        this.modal.classList.remove('pseudo-landscape');
        this.isLandscape = false;

        // Push History State so mobile swipe-back or back button closes player without exiting page.
        // Only once per open: a quality switch re-enters play() and used to push a second
        // state, which left the back button needing an extra press to leave the player.
        if (!wasOpen && window.history && window.history.pushState) {
            window.history.pushState({ modal: 'mx-player' }, '', window.location.href);
        }

        // Check Resume Time (skipped for a quality switch of the same movie)
        if (!isQualitySwitch) this.checkSavedProgress(movie && movie.id);

        // Show buffering spinner while loading initial frames
        this.showSpinner(true);

        // Play
        this.video.play().catch(() => {
            console.log('Autoplay blocked, user interaction required');
        });

        // Start Periodic Auto-Save Progress
        this.startAutoSave(movie && movie.id);
        this.showControls();
    }

    /**
     * Immediate web-only MKV state: opens the player modal, keeps the <video>
     * element without a source (so no /api/stream request is made), and shows the
     * regular error banner with its app/download/external-player actions. The
     * Persian copy is applied by player-compat.js (same MKV label as the slow
     * failure path); the static banner copy in index.html is the fallback.
     */
    showMkvUnsupported(movie, sourceUrl, qualityTitle = '', availableSources = []) {
        const wasOpen = this.isOpen();

        this.currentMovie = movie;
        this.currentSource = sourceUrl;
        this.currentQuality = qualityTitle || '';
        this.availableSources = availableSources || [];
        this.hasTriedDirectFallback = false;
        // Any error event caused by dropping the previous stream is ours, not a
        // playback failure to probe on /api/stream.
        this.suppressErrorEvents = true;
        clearTimeout(this.fallbackTimer);
        this.fallbackTimer = null;
        this.stopAutoSave();
        this.hideResumeBanner();
        const staleBanner = document.getElementById('mx-error-banner');
        if (staleBanner) staleBanner.classList.remove('show');

        this.setTitle(movie, this.currentQuality);

        // Stop whatever was playing and drop its source, but never point the
        // video element at the MKV.
        try {
            this.video.pause();
            if (this.video.getAttribute('src')) {
                this.video.removeAttribute('src');
                this.video.load();
            }
        } catch (e) {}

        this.showSpinner(false);
        this.updatePlayButton(false);

        this.modal.classList.add('active');
        document.body.classList.add('modal-open');
        this.modal.classList.remove('pseudo-landscape');
        this.isLandscape = false;

        if (!wasOpen && window.history && window.history.pushState) {
            window.history.pushState({ modal: 'mx-player' }, '', window.location.href);
        }

        this.showErrorBanner();
        if (window.MwriPlayerCompat && typeof window.MwriPlayerCompat.applyLabel === 'function') {
            window.MwriPlayerCompat.applyLabel({ code: 'MKV', detail: '' });
        }
        this.showSpinner(false);
        this.showControls();
    }

    /**
     * Title bar: movie name (own ellipsis) + quality chip (never clipped).
     *
     * The quality string now carries the screener marker produced by app.js
     * detectSourceQuality() («1080p • 🎥 نسخه پردهای»). Appending it as plain text
     * made it the first thing the single-line `text-overflow: ellipsis` title lost
     * (RTL clips the tail), and mixing an LTR number with Persian inside the same
     * text run let the bidi algorithm reorder it. Rendering the label as a separate
     * `dir="auto"` flex item keeps it intact; the title itself is set with
     * textContent only (no HTML injection from catalog strings).
     */
    setTitle(movie, qualityTitle) {
        const titleEl = document.getElementById('mx-player-title');
        if (!titleEl) return;

        const t = window.app?.getItemTitles ? window.app.getItemTitles(movie) : null;
        const name = String((t && t.main) || (movie && movie.title) || '').trim();
        const label = String(qualityTitle || '').trim();

        titleEl.textContent = '';
        titleEl.style.display = 'flex';
        titleEl.style.alignItems = 'center';
        titleEl.style.gap = '0.45rem';

        const nameEl = document.createElement('span');
        nameEl.textContent = name || 'پخش آنلاین';
        nameEl.style.cssText = 'min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;';
        titleEl.appendChild(nameEl);

        if (label) {
            const metaEl = document.createElement('span');
            metaEl.textContent = `(${label})`;
            metaEl.setAttribute('dir', 'auto');
            metaEl.style.cssText = 'flex: 0 0 auto; font-size: 0.82em; font-weight: 600; color: var(--accent-gold); white-space: nowrap;';
            titleEl.appendChild(metaEl);
            titleEl.title = `${name} (${label})`;
        } else {
            titleEl.title = name;
        }
    }

    close(popHistory = true) {
        // 1. Immediately restore page scrolling
        document.body.classList.remove('modal-open');
        document.body.style.overflow = '';

        this.closeSubtitleSheet();
        this.stopAutoSave();
        // Timers armed by showControls()/showHud()/a pending tap must not fire into
        // the next session: a stale 3.5s hide could blank the fresh controls, a stale
        // 8s resume timer could hide the new movie's banner.
        clearTimeout(this.controlsTimeout);
        this.controlsTimeout = null;
        clearTimeout(this.hudTimer);
        this.hudTimer = null;
        clearTimeout(this.tapTimer);
        this.tapTimer = null;
        clearTimeout(this.resumeTimer);
        this.resumeTimer = null;
        // Drop the subtitle <track> and its blob before the element reloads, otherwise
        // a dead track (revoked object URL) stays attached and the next session
        // inherits it.
        if (this.currentSubtitleUrl) {
            try {
                URL.revokeObjectURL(this.currentSubtitleUrl);
            } catch (e) {}
            this.currentSubtitleUrl = null;
        }
        this.removeSubtitleTracks();
        if (this.video) {
            try {
                this.video.pause();
                this.video.removeAttribute('src');
                this.video.load();
            } catch (e) {}
        }
        this.hideResumeBanner();
        const errBanner = document.getElementById('mx-error-banner');
        if (errBanner) errBanner.classList.remove('show');

        if (this.modal) {
            this.modal.classList.remove('active');
            this.modal.classList.remove('pseudo-landscape');
        }
        this.isLandscape = false;
        if (screen.orientation && screen.orientation.unlock) {
            try { screen.orientation.unlock(); } catch (e) {}
        }
        if (document.fullscreenElement || document.webkitFullscreenElement) {
            this.exitFullscreenSafe();
        }
        this.currentMovie = null;
        this.currentSource = null;
        this.currentQuality = '';
        this.availableSources = [];
        this.isLocked = false;
        this.suppressErrorEvents = false;
        this.updateLockUI();

        // If closed via close button (not popstate), pop history state cleanly.
        // A rotation to landscape pushed a second state on top of the open state, so
        // closing from landscape has to step back over both, otherwise the next back
        // press silently burns that leftover entry.
        if (popHistory && window.history && window.history.state && window.history.state.modal === 'mx-player') {
            const steps = window.history.state.view === 'landscape' ? -2 : -1;
            try {
                window.history.go(steps);
            } catch (e) {
                try { window.history.back(); } catch (e2) {}
            }
        }
    }

    togglePlay() {
        if (this.video.paused) {
            this.video.play().catch(e => console.warn('Play interrupted:', e));
            this.showControls();
        } else {
            this.video.pause();
            // Crucial for mobile UX: keep controls visible when video is paused
            clearTimeout(this.controlsTimeout);
            const wrapper = document.getElementById('mx-controls-wrapper');
            if (wrapper) wrapper.classList.add('visible');
        }
    }

    updatePlayButton(isPlaying) {
        const icon = document.getElementById('mx-play-icon');
        const centerIcon = document.getElementById('mx-center-play-icon');
        const path = isPlaying
            ? '<path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/>' // Pause
            : '<path d="M8 5v14l11-7z"/>';                 // Play

        if (icon) icon.innerHTML = path;
        if (centerIcon) centerIcon.innerHTML = path;
    }

    /**
     * Clamp a target time to the media duration.
     * `video.duration` is NaN until metadata is known; the old
     * `Math.min(video.duration || 0, …)` turned NaN into 0 and silently rewound
     * the video to the very start on any seek attempt before metadata.
     */
    clampTime(seconds) {
        const target = Math.max(0, Number(seconds) || 0);
        const dur = this.video ? this.video.duration : NaN;
        return Number.isFinite(dur) && dur > 0 ? Math.min(target, dur) : target;
    }

    seekRelative(seconds) {
        if (!this.video) return;
        this.video.currentTime = this.clampTime((this.video.currentTime || 0) + seconds);
        this.showHud('seek', `${seconds > 0 ? '+' : ''}${seconds}s`);
    }

    setVolume(val) {
        this.volume = Math.max(0, Math.min(1, val));
        this.video.volume = this.volume;
        this.video.muted = false;
        const slider = document.getElementById('mx-volume-slider');
        if (slider) slider.value = this.volume * 100;
    }

    setBrightness(val) {
        this.brightness = Math.max(0.2, Math.min(1.8, val));
        const overlay = document.getElementById('mx-brightness-overlay');
        if (overlay) {
            // Apply darkness if brightness < 1, or lightness filter
            overlay.style.backgroundColor = this.brightness < 1
                ? `rgba(0, 0, 0, ${1 - this.brightness})`
                : 'transparent';
        }
        this.video.style.filter = this.brightness > 1
            ? `brightness(${this.brightness})`
            : 'none';
    }

    setSpeed(speed) {
        this.video.playbackRate = speed;
        const btn = document.getElementById('mx-speed-btn');
        if (btn) btn.textContent = `${speed}x`;
    }

    cycleAspectRatio() {
        this.currentAspectIndex = (this.currentAspectIndex + 1) % this.aspectRatioModes.length;
        const mode = this.aspectRatioModes[this.currentAspectIndex];
        const btn = document.getElementById('mx-aspect-btn');

        if (mode === 'fit') {
            this.video.style.objectFit = 'contain';
            if (btn) btn.textContent = 'تناسب (Fit)';
        } else if (mode === 'fill') {
            this.video.style.objectFit = 'cover';
            if (btn) btn.textContent = 'پر کردن (Zoom)';
        } else if (mode === 'stretch') {
            this.video.style.objectFit = 'fill';
            if (btn) btn.textContent = 'کشیده (16:9)';
        }
    }

    toggleLock() {
        this.isLocked = !this.isLocked;
        this.updateLockUI();
    }

    updateLockUI() {
        const topBar = document.getElementById('mx-top-bar');
        const bottomBar = document.getElementById('mx-bottom-bar');
        const centerControls = document.getElementById('mx-center-controls');
        const unlockBtn = document.getElementById('mx-unlock-floating-btn');

        if (this.isLocked) {
            if (topBar) topBar.style.display = 'none';
            if (bottomBar) bottomBar.style.display = 'none';
            if (centerControls) centerControls.style.display = 'none';
            if (unlockBtn) unlockBtn.style.display = 'flex';
        } else {
            if (topBar) topBar.style.display = 'flex';
            if (bottomBar) bottomBar.style.display = 'flex';
            if (centerControls) centerControls.style.display = 'flex';
            if (unlockBtn) unlockBtn.style.display = 'none';
        }
    }

    async toggleOrientation(pushHistory = true) {
        this.isLandscape = !this.isLandscape;

        if (this.isLandscape) {
            // Push landscape state so back button reverts to portrait first
            if (pushHistory && window.history && window.history.pushState) {
                window.history.pushState({ modal: 'mx-player', view: 'landscape' }, '', window.location.href);
            }

            // 1. Enter Fullscreen on the player modal container
            if (!document.fullscreenElement && !document.webkitFullscreenElement) {
                try {
                    if (this.modal.requestFullscreen) {
                        await this.modal.requestFullscreen();
                    } else if (this.modal.webkitRequestFullscreen) {
                        await this.modal.webkitRequestFullscreen();
                    }
                } catch (e) {
                    console.log('Fullscreen request handled:', e);
                }
            }

            // 2. Lock screen orientation to landscape
            let locked = false;
            if (screen.orientation && screen.orientation.lock) {
                try {
                    await screen.orientation.lock('landscape');
                    locked = true;
                } catch (e) {
                    console.log('Orientation lock not supported or rejected:', e);
                }
            }

            // 3. Fallback to CSS pseudo-landscape ONLY if native lock failed AND device is still in portrait
            if (!locked && window.innerWidth <= window.innerHeight && !document.fullscreenElement && !document.webkitFullscreenElement) {
                this.modal.classList.add('pseudo-landscape');
            } else {
                this.modal.classList.remove('pseudo-landscape');
            }

            this.showHud('rotate', 'افقی (سینمایی)');
        } else {
            // Revert to normal / portrait
            if (screen.orientation && screen.orientation.unlock) {
                try { screen.orientation.unlock(); } catch (e) {}
            }
            if (document.fullscreenElement || document.webkitFullscreenElement) {
                this.exitFullscreenSafe();
            }
            this.modal.classList.remove('pseudo-landscape');
            this.showHud('rotate', 'عمودی');

            // If we pushed landscape state earlier, pop it cleanly
            if (pushHistory && window.history && window.history.state && window.history.state.view === 'landscape') {
                try { window.history.back(); } catch (e) {}
            }
        }
    }

    async toggleFullscreen() {
        if (!document.fullscreenElement && !document.webkitFullscreenElement) {
            try {
                if (this.modal.requestFullscreen) {
                    await this.modal.requestFullscreen();
                } else if (this.modal.webkitRequestFullscreen) {
                    await this.modal.webkitRequestFullscreen();
                } else if (this.video.webkitEnterFullscreen) {
                    this.video.webkitEnterFullscreen();
                }
            } catch (e) {}

            // Automatically lock to landscape when going fullscreen on mobile
            if (window.innerWidth <= 900 && screen.orientation && screen.orientation.lock) {
                screen.orientation.lock('landscape').catch(() => {});
            }
        } else {
            this.exitFullscreenSafe();
            if (screen.orientation && screen.orientation.unlock) {
                try { screen.orientation.unlock(); } catch (e) {}
            }
            this.modal.classList.remove('pseudo-landscape');
            this.isLandscape = false;
        }
    }

    /** Picture-in-Picture, with an honest answer when the browser has none. */
    togglePiP() {
        if (document.pictureInPictureElement) {
            const exit = document.exitPictureInPicture;
            if (typeof exit === 'function') {
                try {
                    const p = exit.call(document);
                    if (p && typeof p.catch === 'function') p.catch(() => {});
                } catch (e) {}
            }
            return;
        }
        const request = this.video && this.video.requestPictureInPicture;
        if (document.pictureInPictureEnabled && typeof request === 'function') {
            try {
                const p = request.call(this.video);
                if (p && typeof p.catch === 'function') {
                    p.catch(() => window.app?.showToast('باز کردن تصویر در تصویر ممکن نشد.'));
                }
            } catch (e) {
                window.app?.showToast('باز کردن تصویر در تصویر ممکن نشد.');
            }
            return;
        }
        // iOS Safari / older WebViews expose no Picture-in-Picture API at all: the
        // button used to do nothing, which reads as a broken control.
        window.app?.showToast('مرورگر شما از «تصویر در تصویر» پشتیبانی نمی‌کند.');
    }

    /**
     * Subtitles: local file upload (.srt / .vtt) & live conversion
     */
    async handleSubtitleUpload(e) {
        const input = e && e.target;
        const file = input && input.files && input.files[0];
        if (!file) return;

        let text = '';
        try {
            text = await this.readSubtitleFile(file);
        } catch (err) {
            window.app?.showToast('خواندن فایل زیرنویس ممکن نشد.');
            if (input) input.value = '';
            return;
        }

        const vttText = this.subtitlesToVtt(text);
        if (!vttText) {
            // The old code announced success for any file it could read, including
            // .SRT/.ass/.txt picks it never converted — the track then failed to load
            // silently while the toast claimed otherwise.
            window.app?.showToast('این فایل زیرنویس معتبر نیست؛ فقط SRT یا VTT پذیرفته می‌شود.');
            if (input) input.value = '';
            return;
        }

        if (!this.attachSubtitleTrack(vttText, 'فارسی / سفارشی')) {
            window.app?.showToast('افزودن زیرنویس ناموفق بود.');
            if (input) input.value = '';
            return;
        }

        window.app?.showToast('زیرنویس با موفقیت متصل شد!');
        // Reset the picker, otherwise choosing the same file again fires no `change`
        // and the user sees nothing happen.
        if (input) input.value = '';
    }

    /**
     * Read a picked file as text.
     * `File.prototype.text()` only exists from Chrome 76 / Safari 14; the Android
     * WebView on older devices (and Firefox ESR) has no such method, so the old
     * `await file.text()` threw and every upload ended in «خواندن فایل … ممکن نشد»
     * even for a perfectly valid SRT.
     */
    readSubtitleFile(file) {
        if (typeof file.text === 'function') {
            return file.text();
        }
        return new Promise((resolve, reject) => {
            if (typeof FileReader !== 'function') {
                reject(new Error('FileReader unavailable'));
                return;
            }
            const reader = new FileReader();
            reader.onload = () => {
                const result = reader.result;
                if (typeof result === 'string') {
                    resolve(result);
                    return;
                }
                // ArrayBuffer result → decode as UTF-8 (a BOM is stripped downstream).
                try {
                    const bytes = new Uint8Array(result);
                    resolve(new TextDecoder('utf-8').decode(bytes));
                } catch (e) {
                    reject(e);
                }
            };
            reader.onerror = () => reject(reader.error || new Error('read failed'));
            reader.readAsText(file, 'utf-8');
        });
    }

    /**
     * Normalise an SRT (or already-WebVTT) buffer into a valid WebVTT document.
     *
     * The previous one-liner ran a comma→dot regex only when the file name ended in
     * `.srt`, so an `.SRT` / `.txt` / mislabelled pick got a blob with no `WEBVTT`
     * header and the browser dropped the track. This version is content-sniffed,
     * BOM/CRLF-safe, normalises `MM:SS,mmm` (WebVTT requires three fraction digits),
     * strips SRT cue numbers and position tags, and returns '' for non-subtitles so
     * the caller can say so instead of lying.
     */
    subtitlesToVtt(rawText) {
        let text = String(rawText == null ? '' : rawText);
        if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1); // UTF-8 BOM (Windows editors)
        text = text.replace(/\r\n?/g, '\n');

        // Already WebVTT: keep it, but drop stray blank lines before the signature —
        // the parser requires WEBVTT to be the first line.
        const sig = text.search(/WEBVTT/);
        if (sig !== -1 && /^\s*$/.test(text.slice(0, sig))) return text.slice(sig);
        if (text.indexOf('-->') === -1) return '';  // not a subtitle file at all

        const normalizeStamp = (stamp) => {
            const parts = stamp.replace(',', '.').split(':');
            if (parts.length === 2) parts.unshift('00'); // MM:SS.mmm -> 00:MM:SS.mmm
            const secPart = String(parts.pop() || '0');
            const dot = secPart.indexOf('.');
            const sec = dot === -1 ? secPart : secPart.slice(0, dot);
            const frac = dot === -1 ? '' : secPart.slice(dot + 1);
            const hh = String(parts[0] || '0').padStart(2, '0');
            const mm = String(parts[1] || '0').padStart(2, '0');
            return `${hh}:${mm}:${sec.padStart(2, '0')}.${(frac + '000').slice(0, 3)}`;
        };

        const TIMING = /^(\s*)((?:\d{1,3}:)?\d{1,2}:\d{2}[,.]\d{1,3})\s*-{1,2}>\s*((?:\d{1,3}:)?\d{1,2}:\d{2}[,.]\d{1,3})/;
        const toTimingLine = (line) => {
            const m = line.match(TIMING);
            return m ? `${normalizeStamp(m[2])} --> ${normalizeStamp(m[3])}` : '';
        };

        const out = [];
        let lastWasBlank = true;
        const lines = text.split('\n');

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i].replace(/\s+$/, '');
            if (!line.trim()) {
                if (out.length && !lastWasBlank) {
                    out.push('');
                    lastWasBlank = true;
                }
                continue;
            }

            // SRT cue number: drop it when the next line is a timing line. Only at
            // the start of a cue block — a subtitle whose *text* is a bare number
            // («۲» or «2») was otherwise thrown away, because the next non-empty
            // line after its payload is the following cue's timestamp.
            if (/^\d{1,6}$/.test(line.trim()) && (!out.length || lastWasBlank)) {
                let j = i + 1;
                while (j < lines.length && !lines[j].trim()) j++;
                if (j < lines.length && TIMING.test(lines[j])) continue;
            }

            const timing = toTimingLine(line);
            if (timing) {
                if (out.length && !lastWasBlank) out.push('');
                out.push(timing);
                lastWasBlank = false;
                continue;
            }

            if (!out.length) continue; // junk before the first cue
            out.push(line);
            lastWasBlank = false;
        }

        const body = out.join('\n').trim();
        if (!body || body.indexOf('-->') === -1) return '';
        return `WEBVTT\n\n${body}\n`;
    }

    /** Remove every <track> the player attached (it never adds any other kind). */
    removeSubtitleTracks() {
        if (!this.video) return;
        const tracks = this.video.querySelectorAll('track');
        for (let i = 0; i < tracks.length; i++) tracks[i].remove();
    }

    /**
     * Attach converted WebVTT text as the active subtitle track.
     * Revokes the previous blob, removes stale <track> elements, and enables the
     * track that was just created — the old code enabled `textTracks[0]`, which is
     * the previous track whenever one was still attached.
     */
    attachSubtitleTrack(vttText, label) {
        if (!this.video) return false;

        if (this.currentSubtitleUrl) {
            try { URL.revokeObjectURL(this.currentSubtitleUrl); } catch (e) {}
            this.currentSubtitleUrl = null;
        }
        this.removeSubtitleTracks();

        const blob = new Blob([vttText], { type: 'text/vtt' });
        this.currentSubtitleUrl = URL.createObjectURL(blob);

        const track = document.createElement('track');
        track.kind = 'subtitles';
        track.label = label || 'فارسی';
        track.srclang = 'fa';
        track.src = this.currentSubtitleUrl;
        track.default = true;

        this.video.appendChild(track);

        const textTracks = this.video.textTracks;
        if (textTracks) {
            for (let i = 0; i < textTracks.length; i++) textTracks[i].mode = 'disabled';
        }
        const own = track.track || (textTracks && textTracks[textTracks.length - 1]);
        if (own) own.mode = 'showing';
        return true;
    }

    openSubtitleSheet() {
        const sheet = document.getElementById('mx-sub-sheet');
        if (!sheet) return;

        // 1. Determine HardSub / Subbed status
        const combinedInfo = `${this.currentSource || ''} ${this.currentQuality || ''} ${this.currentMovie?.description || ''}`.toLowerCase();
        const isHardSub = /زیرنویس|hardsub|softsub/i.test(combinedInfo);

        // 2. Render Status Card
        const statusCard = document.getElementById('mx-sub-status-card');
        if (statusCard) {
            if (this.currentSubtitleUrl) {
                statusCard.className = 'mx-sub-status-card hardsub';
                statusCard.innerHTML = `
                    <div style="display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 0.5rem;">
                        <div>
                            <div style="color: #10b981; font-weight: 700; font-size: 0.95rem;">✅ زیرنویس آنلاین / سفارشی فعال است</div>
                            <div style="font-size: 0.8rem; color: var(--text-secondary); margin-top: 0.2rem;">زیرنویس به طور هماهنگ روی تصویر در حال نمایش است.</div>
                        </div>
                        <button id="mx-sub-remove-active" class="btn-secondary" style="font-size: 0.8rem; padding: 0.35rem 0.8rem; color: #ef4444; border-color: rgba(239, 68, 68, 0.4);">حذف زیرنویس</button>
                    </div>
                `;
                statusCard.querySelector('#mx-sub-remove-active')?.addEventListener('click', () => {
                    this.removeSubtitle();
                    this.openSubtitleSheet();
                });
            } else if (isHardSub) {
                statusCard.className = 'mx-sub-status-card hardsub';
                statusCard.innerHTML = `
                    <div style="color: #10b981; font-weight: 700; font-size: 0.95rem; display: flex; align-items: center; gap: 0.4rem;">
                        <span>💬</span>
                        <span>این نسخه دارای زیرنویس چسبیده فارسی (HardSub) است</span>
                    </div>
                    <div style="font-size: 0.82rem; color: rgba(255, 255, 255, 0.85); margin-top: 0.4rem; line-height: 1.6;">
                        زیرنویس فارسی به طور هماهنگ و باکیفیت درون فریم‌های ویدیو قرار دارد و نیازی به انتخاب یا بارگذاری فایل جداگانه ندارید.
                    </div>
                `;
            } else {
                statusCard.className = 'mx-sub-status-card';
                statusCard.innerHTML = `
                    <div style="color: var(--accent-gold); font-weight: 700; font-size: 0.95rem; display: flex; align-items: center; gap: 0.4rem;">
                        <span>ℹ️</span>
                        <span>نسخه فعلی بدون زیرنویس چسبیده فارسی است</span>
                    </div>
                    <div style="font-size: 0.82rem; color: var(--text-secondary); margin-top: 0.4rem; line-height: 1.6;">
                        می‌توانید کیفیت‌های دیگر فیلم یا فایل زیرنویس دلخواه خود را اضافه کنید.
                    </div>
                `;
            }
        }

        // 3. Alternative Qualities
        const altSection = document.getElementById('mx-sub-qualities-section');
        const altList = document.getElementById('mx-sub-qualities-list');
        const otherSources = (this.availableSources || []).filter(s => s.url !== this.currentSource);

        if (otherSources.length > 0 && altSection && altList) {
            altSection.style.display = 'block';
            altList.innerHTML = '';

            // The heading used to be the fixed «نسخه‌های دیگر با زیرنویس فارسی
            // چسبیده» even when the list only held dubbed or untouched versions,
            // which promised a subtitle that the played file would not have.
            const titleEl = altSection.querySelector('.mx-sub-section-title');
            if (titleEl) {
                const allSubbed = otherSources.every(s => s.isSubbed || /زیرنویس|hardsub/i.test(`${s.quality || ''} ${s.url || ''}`));
                titleEl.textContent = allSubbed
                    ? `نسخه‌های دیگر با زیرنویس فارسی چسبیده (${otherSources.length}):`
                    : `نسخه‌ها و کیفیت‌های دیگر این عنوان (${otherSources.length}):`;
            }
            otherSources.forEach(src => {
                const item = document.createElement('div');
                item.className = 'mx-sub-quality-item';
                const qualityText = String(src.quality || 'کیفیت دیگر');
                const hasSub = src.isSubbed || /زیرنویس|hardsub/i.test(`${qualityText} ${src.url || ''}`);
                const badge = hasSub ? '<span style="font-size: 0.75rem; background: rgba(16, 185, 129, 0.2); color: #10b981; padding: 2px 6px; border-radius: 4px; margin-right: 0.4rem;">💬 زیرنویس چسبیده</span>' : '';

                // app.js detectSourceQuality() already appends «🎥 نسخه پردهای» to the
                // label. js/free-access.js then badges every `.mx-sub-quality-item`
                // whose text matches /پرده/ as well, which showed the marker twice on
                // the same row. free-access.js explicitly skips rows that are marked
                // with data-mwri-screener, so mark ours when the label carries it.
                if (/پرده/.test(`${qualityText} ${src.url || ''}`)) {
                    item.setAttribute('data-mwri-screener', '1');
                }

                item.innerHTML = `
                    <div style="display: flex; align-items: center; gap: 0.4rem;">
                        <span style="font-weight: 700; font-size: 0.85rem;">🎬 ${this.escapeHtml(qualityText)}</span>
                        ${badge}
                    </div>
                    <button class="btn-primary" style="font-size: 0.78rem; padding: 0.3rem 0.8rem;">پخش این نسخه</button>
                `;

                item.querySelector('button')?.addEventListener('click', () => {
                    const curTime = this.video ? (this.video.currentTime || 0) : 0;
                    this.play(this.currentMovie, src.url, src.quality, this.availableSources, src.type);
                    // The MKV guard keeps the video empty; do not seek an empty element.
                    if (this.video && !this.suppressErrorEvents) this.video.currentTime = curTime;
                    this.closeSubtitleSheet();
                });

                altList.appendChild(item);
            });
        } else if (altSection) {
            altSection.style.display = 'none';
        }

        // 4. SubSource search link prefill
        const searchBtn = document.getElementById('mx-sub-search-subsource-btn');
        if (searchBtn && this.currentMovie) {
            const q = (this.currentMovie.title || '').replace(/\([^)]*\)/g, '').trim();
            searchBtn.href = `https://subsource.net/subtitles/${encodeURIComponent(q)}`;
        }

        sheet.classList.add('active');
    }

    closeSubtitleSheet() {
        const sheet = document.getElementById('mx-sub-sheet');
        if (sheet) sheet.classList.remove('active');
    }

    removeSubtitle(options) {
        const quiet = !!(options && options.quiet);
        if (this.currentSubtitleUrl) {
            try { URL.revokeObjectURL(this.currentSubtitleUrl); } catch (e) {}
            this.currentSubtitleUrl = null;
        }
        this.removeSubtitleTracks();
        if (!quiet) window.app?.showToast('زیرنویس حذف شد.');
    }

    async loadSubtitleFromUrl(subUrl) {
        if (!subUrl) return;
        try {
            window.app?.showToast('در حال بارگیری زیرنویس...');
            const proxyUrl = `/api/sub-proxy?url=${encodeURIComponent(subUrl)}`;
            const res = await fetch(proxyUrl);
            const body = await res.text().catch(() => '');
            if (!res.ok) throw new Error(`sub-proxy HTTP ${res.status}`);
            const vttText = this.subtitlesToVtt(body);
            if (!vttText) throw new Error('response was not a subtitle file');
            if (!this.attachSubtitleTrack(vttText, 'فارسی / آنلاین')) throw new Error('video element missing');
            window.app?.showToast('زیرنویس آنلاین با موفقیت متصل شد!');
        } catch (e) {
            console.error('Subtitle URL load failed:', e);
            window.app?.showToast('خطا در بارگیری لینک زیرنویس (فایل SRT/VTT معتبر نبود).');
        }
    }

    /**
     * Resume Playback Memory
     */
    checkSavedProgress(movieId) {
        if (!movieId) return;
        try {
            const raw = localStorage.getItem(`mwri_progress_${movieId}`);
            if (!raw) return;
            const data = JSON.parse(raw);
            if (!data) return;
            const at = Number(data.currentTime) || 0;
            const dur = Number(data.duration) || 0;

            // Within 30s of the end the film was finished: offering «ادامه از
            // ۱:۳۵:۲۰» for a ۱:۳۵:۴۰ film only produced an instant `ended`. Drop the
            // stale entry so the next open starts cleanly.
            if (dur > 0 && at >= dur - 30) {
                try { localStorage.removeItem(`mwri_progress_${movieId}`); } catch (e) {}
                return;
            }
            if (at > 15) {
                this.savedResumeTime = at;
                this.showResumeBanner(at);
            }
        } catch (e) {}
    }

    showResumeBanner(time) {
        const banner = document.getElementById('mx-resume-banner');
        const text = document.getElementById('mx-resume-text');
        if (banner && text) {
            text.textContent = `مایلید فیلم را از دقیقه ${this.formatTime(time)} ادامه دهید؟`;
            banner.classList.add('show');
            // Keep the timer id: a stale 8s timer from the previous movie used to
            // hide the banner of the movie that was just opened.
            clearTimeout(this.resumeTimer);
            this.resumeTimer = setTimeout(() => this.hideResumeBanner(), 8000);
        }
    }

    hideResumeBanner() {
        clearTimeout(this.resumeTimer);
        this.resumeTimer = null;
        this.savedResumeTime = 0;
        const banner = document.getElementById('mx-resume-banner');
        if (banner) banner.classList.remove('show');
    }

    startAutoSave(movieId) {
        this.stopAutoSave();
        if (!movieId) return;
        this.saveInterval = setInterval(() => {
            if (this.video && !this.video.paused && this.video.currentTime > 5) {
                try {
                    localStorage.setItem(`mwri_progress_${movieId}`, JSON.stringify({
                        currentTime: Math.floor(this.video.currentTime),
                        duration: Math.floor(this.video.duration || 0),
                        updatedAt: Date.now()
                    }));
                } catch (e) {}
            }
        }, 3000);
    }

    stopAutoSave() {
        if (this.saveInterval) {
            clearInterval(this.saveInterval);
            this.saveInterval = null;
        }
    }

    onTimeUpdate() {
        const cur = this.video.currentTime || 0;
        // `duration` is NaN until metadata is known and Infinity for a live stream.
        // The old `|| 1` fallback turned that into percentages like 3000%, which
        // painted the played bar across the whole player.
        const dur = this.video.duration;
        if (!Number.isFinite(dur) || dur <= 0) return;
        const percent = Math.max(0, Math.min(100, (cur / dur) * 100));

        const scrubber = document.getElementById('mx-timeline-scrubber');
        if (scrubber && !this.isSwiping && !this.isScrubbing) {
            scrubber.value = percent;
        }

        const playedBar = document.getElementById('mx-played-bar');
        if (playedBar && !this.isSwiping && !this.isScrubbing) {
            playedBar.style.width = `${percent}%`;
        }

        const timeEl = document.getElementById('mx-time-display');
        if (timeEl) {
            timeEl.textContent = `${this.formatTime(cur)} / ${this.formatTime(dur)}`;
        }
    }

    updateBuffered() {
        if (!this.video || !this.video.buffered || this.video.buffered.length === 0) return;
        try {
            const bufferedEnd = this.video.buffered.end(this.video.buffered.length - 1);
            const dur = this.video.duration;
            if (!Number.isFinite(dur) || dur <= 0) return;
            const percent = Math.max(0, Math.min(100, (bufferedEnd / dur) * 100));
            const bufBar = document.getElementById('mx-buffered-bar');
            if (bufBar) bufBar.style.width = `${percent}%`;
        } catch (err) {
            // Chromium can throw IndexSizeError when the range list shrank between
            // the length check and end() (e.g. after a source switch).
        }
    }

    onLoadedMetadata() {
        this.onTimeUpdate();
    }

    onEnded() {
        // Clear progress when movie ends
        if (this.currentMovie) {
            try {
                localStorage.removeItem(`mwri_progress_${this.currentMovie.id}`);
            } catch (e) {}
        }
    }

    onError(e) {
        // Ignore synthetic errors from tearing down a previous stream for the
        // immediate MKV banner: there is nothing to diagnose on /api/stream.
        if (this.suppressErrorEvents) return;
        console.warn('Playback error or unsupported codec in browser:', e);

        // 1. If currently using proxy and haven't tried direct source fallback yet, try direct source URL
        //    — but never when the page is https and the source is http: every catalog
        //    origin is `http://…`, the browser blocks that as mixed content, so the
        //    retry could only fail. It cost a second network attempt against a host
        //    the page can never reach (and, on a slow block, hid the honest banner
        //    behind a spinner that never resolved).
        const canFallBackDirectly = !!this.currentSource
            && !this.hasTriedDirectFallback
            && this.video
            && this.video.src.includes('/api/stream')
            && !this.isMixedContentBlocked(this.currentSource);
        if (canFallBackDirectly) {
            console.log('Proxy stream error, attempting direct playback fallback...');
            this.hasTriedDirectFallback = true;
            this.video.src = this.currentSource;
            this.video.load();
            this.video.play().catch(() => {});
            // A blocked/aborted fallback does not always fire `error` again; without
            // this watchdog the player stayed on the spinner forever.
            this.armFallbackWatchdog();
            return;
        }

        this.showErrorBanner();
    }

    /** True when the browser is guaranteed to refuse this URL (https page, http media). */
    isMixedContentBlocked(url) {
        try {
            return window.location.protocol === 'https:' && /^http:\/\//i.test(String(url || ''));
        } catch (e) {
            return false;
        }
    }

    /**
     * After the proxy fails, `onError` retries the direct source once. A blocked or
     * aborted attempt does not always fire `error` again, so this watchdog shows the
     * banner instead of leaving the spinner forever.
     *
     * The relay (or a direct origin) can be slow on the first byte, so the old flat
     * 9s "not playing => banner" rule was premature: while the element is still
     * connecting, or bytes have already arrived and it is merely buffering, the
     * source is not dead. Wait for it (bounded to 30s from the fallback start) and
     * leave real failures to the `error` event / genuine no-progress timeout.
     */
    armFallbackWatchdog() {
        clearTimeout(this.fallbackTimer);
        const startedAt = Date.now();
        const MAX_WAIT_MS = 30000;
        const check = () => {
            this.fallbackTimer = null;
            if (!this.isOpen()) return;
            const video = this.video;
            if (!video) {
                this.showErrorBanner();
                return;
            }
            // An explicit media error is handled by onError()/diagnose().
            if (video.error) {
                this.showErrorBanner();
                return;
            }
            const playing = !video.paused && video.readyState >= 3;
            if (playing) return;
            // Metadata + a frame, or anything buffered: data has arrived. A stall
            // here is buffering (the spinner covers it), not an unreachable source.
            let buffered = 0;
            try { buffered = video.buffered ? video.buffered.length : 0; } catch (e) {}
            if (video.readyState >= 2 || buffered > 0) return;
            // Still connecting/fetching with no frame yet: slow first byte. Re-check
            // every 3s, but do not wait forever on a truly hung attempt.
            const stillConnecting = video.networkState === 2 /* NETWORK_LOADING */ || video.readyState >= 1;
            if (stillConnecting && Date.now() - startedAt < MAX_WAIT_MS) {
                this.fallbackTimer = setTimeout(check, 3000);
                return;
            }
            this.showErrorBanner();
        };
        this.fallbackTimer = setTimeout(check, 9000);
    }

    showErrorBanner() {
        clearTimeout(this.fallbackTimer);
        this.fallbackTimer = null;

        // Show rich error banner with external player actions (MX Player, VLC, System player, download)
        const banner = document.getElementById('mx-error-banner');
        if (!banner) return;

        const src = this.currentSource || '';
        const isAndroid = /android/i.test(navigator.userAgent);
        // The «download another quality» action belongs to the Android app: the
        // native DownloadManagerActivity (app/native-bridge/download.js injects
        // window.MwriNative) is the only download manager there is. On the plain web
        // the button is not rendered at all — the «⬇️ دانلود مستقیم فایل» link right
        // above it sends the source URL straight to the browser, as before.
        const nativeDownload = window.MwriNative && window.MwriNative.download;
        const canOpenNativeManager = !!(nativeDownload && typeof nativeDownload.openManager === 'function');
        const attr = this.escapeAttr;
        const mxIntent = attr(`intent:${src}#Intent;package=com.mxtech.videoplayer.ad;type=video/*;end`);
        const vlcUri = attr(`vlc://${src}`);
        const defaultIntent = attr(`intent:${src}#Intent;action=android.intent.action.VIEW;type=video/*;end`);

        const actionWrap = document.getElementById('mx-error-actions-wrap');
        const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
        const isDesktop = !isAndroid && !isIOS;
        // VLC for iOS registers this scheme; on desktop the .m3u download below is
        // the reliable route because no URL scheme is guaranteed to be installed.
        const vlcIOS = attr('vlc-x-callback://x-callback-url/stream?url=' + encodeURIComponent(src));
        if (actionWrap) {
            actionWrap.innerHTML = `
                <button id="mx-error-retry-btn" type="button" class="btn-primary" style="display: none; font-size: 0.85rem; padding: 0.5rem 1rem; align-items: center; gap: 0.4rem;">
                    <span>🔄</span> تلاش دوباره
                </button>
                ${isAndroid ? `
                    <a href="${mxIntent}" class="btn-primary" style="font-size: 0.85rem; padding: 0.5rem 1rem; display: inline-flex; align-items: center; gap: 0.4rem; background: #0077ff;">
                        <span>▶️</span> پخش در MX Player
                    </a>
                    <a href="${defaultIntent}" class="btn-primary" style="font-size: 0.85rem; padding: 0.5rem 1rem; display: inline-flex; align-items: center; gap: 0.4rem;">
                        <span>📱</span> پخش با پلیر گوشی
                    </a>
                ` : ''}
                ${isIOS ? `
                    <a href="${vlcIOS}" class="btn-primary" style="font-size: 0.85rem; padding: 0.5rem 1rem; display: inline-flex; align-items: center; gap: 0.4rem; background: #e05d00;">
                        <span>🔶</span> پخش در VLC
                    </a>
                ` : ''}
                ${isDesktop ? `
                    <button id="mx-error-playlist-btn" type="button" class="btn-primary" style="font-size: 0.85rem; padding: 0.5rem 1rem; background: #e05d00;">
                        <span>📺</span> پخش در پلیر خارجی
                    </button>
                ` : ''}
                <a href="${attr(src)}" id="mx-error-open-btn" class="btn-primary" target="_blank" rel="noopener noreferrer" style="font-size: 0.85rem; padding: 0.5rem 1rem; display: inline-flex; align-items: center; gap: 0.4rem; background: #1f6feb;">
                    <span>🌐</span> باز کردن لینک
                </a>
                ${isAndroid ? `
                <a href="${vlcUri}" class="btn-primary" style="font-size: 0.85rem; padding: 0.5rem 1rem; display: inline-flex; align-items: center; gap: 0.4rem; background: #e05d00;">
                    <span>🔶</span> پخش در VLC Player
                </a>` : ''}
                <a href="${attr(src)}" id="mx-error-download-btn" class="btn-secondary" target="_blank" rel="noopener noreferrer" style="font-size: 0.85rem; padding: 0.5rem 1rem; display: inline-flex; align-items: center; gap: 0.4rem;">
                    <span>⬇️</span> دانلود مستقیم فایل
                </a>
                ${canOpenNativeManager ? `
                <button id="mx-error-dl-more-btn" type="button" class="btn-secondary" style="font-size: 0.85rem; padding: 0.5rem 1rem;">
                    ⬇️ دانلود با کیفیت دیگر
                </button>` : ''}
                <button id="mx-error-copy-btn" type="button" class="btn-secondary" style="font-size: 0.85rem; padding: 0.5rem 1rem;">
                    📋 کپی لینک استریم
                </button>
                <button id="mx-error-close-btn" type="button" class="btn-secondary" style="font-size: 0.85rem; padding: 0.5rem 0.8rem;">
                    بستن
                </button>
                <p style="width:100%; margin:0.35rem 0 0; font-size:0.72rem; line-height:1.7; color:#9aa4b2;">
                    این فایل را پلیر خارجی با اینترنت خودت باز می‌کند؛ اگر پلیر نداری
                    <a href="https://www.videolan.org/vlc/" target="_blank" rel="noopener noreferrer" style="color:#58a6ff;">VLC</a>
                    را نصب کن (ویندوز، مک، آیفون، اندروید).
                </p>
            `;

            // «تلاش دوباره» is revealed by player-compat.js only for UNREACHABLE
            // (the Iranian relay did not answer). Re-run the same playback request:
            // play() clears the one-shot direct fallback, the old watchdog/banner and
            // history is not pushed again because the modal is still open. In the
            // Android app window.mxPlayer.play is the native-bridge shim, so this
            // hands the same movie/source back to the native player.
            document.getElementById('mx-error-retry-btn')?.addEventListener('click', () => {
                if (!this.currentMovie || !this.currentSource) return;
                banner.classList.remove('show');
                try {
                    this.play(this.currentMovie, this.currentSource, this.currentQuality, this.availableSources);
                } catch (e) {
                    window.app?.showToast?.('تلاش دوباره ممکن نشد؛ صفحه را بازخوانی کنید.');
                }
            });

            // Desktop: a playlist file is the only handoff that works without a URL
            // scheme being installed. Built locally, so it costs the Worker nothing.
            document.getElementById('mx-error-playlist-btn')?.addEventListener('click', () => {
                try {
                    const title = (this.currentMovie && (this.currentMovie.title || this.currentMovie.persian_title)) || 'MwriFlix';
                    const safe = String(title).replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 60) || 'MwriFlix';
                    const playlist = '#EXTM3U\n#EXTINF:-1,' + safe + '\n' + src + '\n';
                    const blob = new Blob([playlist], { type: 'audio/x-mpegurl' });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = safe + '.m3u';
                    document.body.appendChild(a);
                    a.click();
                    setTimeout(() => {
                        URL.revokeObjectURL(url);
                        if (a.parentNode) a.parentNode.removeChild(a);
                    }, 30000);
                    window.app?.showToast?.('فایل پلی‌لیست دانلود شد؛ با VLC بازش کن.');
                } catch (e) {
                    window.app?.showToast?.('ساخت پلی‌لیست ممکن نشد؛ از «کپی لینک» استفاده کن.');
                }
            });


            document.getElementById('mx-error-copy-btn')?.addEventListener('click', () => {
                this.copyText(src, 'لینک استریم با موفقیت کپی شد!', 'کپی لینک ممکن نشد؛ لینک را دستی از دکمهٔ «دانلود مستقیم» بردارید.');
            });
            // App only (see canOpenNativeManager above): hands over to the native
            // DownloadManagerActivity, which lists every quality of the title on
            // screen. There is no web download manager any more.
            document.getElementById('mx-error-dl-more-btn')?.addEventListener('click', () => {
                const download = window.MwriNative && window.MwriNative.download;
                if (!download || typeof download.openManager !== 'function') {
                    window.app?.showToast('مدیریت دانلود فقط در اپلیکیشن اندروید در دسترس است.');
                    return;
                }
                try {
                    const pending = download.openManager();
                    if (pending && typeof pending.catch === 'function') pending.catch(() => {});
                } catch (e) {
                    window.app?.showToast('باز کردن مدیریت دانلود ممکن نشد.');
                }
            });
            document.getElementById('mx-error-close-btn')?.addEventListener('click', () => {
                banner.classList.remove('show');
            });
        }

        banner.classList.add('show');
    }

    /**
     * Copy text with a fallback that works on http:// pages and old WebViews,
     * where `navigator.clipboard` does not exist at all (the old code threw a
     * TypeError inside the click handler and the button looked dead).
     */
    copyText(text, okMessage, errorMessage) {
        const value = String(text == null ? '' : text);
        const done = () => window.app?.showToast ? window.app.showToast(okMessage) : null;
        const fail = () => window.app?.showToast ? window.app.showToast(errorMessage || 'کپی ناموفق بود.') : null;

        const legacyCopy = () => {
            try {
                const area = document.createElement('textarea');
                area.value = value;
                area.setAttribute('readonly', 'readonly');
                area.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0;';
                document.body.appendChild(area);
                area.select();
                area.setSelectionRange(0, value.length);
                const ok = document.execCommand && document.execCommand('copy');
                area.remove();
                if (ok) done();
                else fail();
            } catch (e) {
                fail();
            }
        };

        try {
            if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                navigator.clipboard.writeText(value).then(done, legacyCopy);
                return;
            }
        } catch (e) {
            // fall through to the legacy path
        }
        legacyCopy();
    }

    showHud(type, value) {
        const hud = document.getElementById('mx-gesture-hud');
        if (!hud) return;

        let icon = '🎬';
        if (type === 'volume') icon = '🔊';
        if (type === 'brightness') icon = '☀️';
        if (type === 'seek') icon = '⏩';
        if (type === 'rotate') icon = '🔄';
        if (type === 'speed') icon = '⚡';

        hud.innerHTML = `<span style="font-size: 1.5rem;">${icon}</span> <span>${value}</span>`;
        hud.classList.add('show');
        clearTimeout(this.hudTimer);
        this.hudTimer = setTimeout(() => this.hideHud(), 1000);
    }

    hideHud() {
        const hud = document.getElementById('mx-gesture-hud');
        if (hud) hud.classList.remove('show');
    }

    showSpinner(show) {
        const spinner = document.getElementById('mx-buffering-spinner');
        if (!spinner) return;
        // Never cover the immediate MKV explanation with the buffering spinner
        // that the teardown's loadstart/emptied events may re-arm.
        if (show && this.suppressErrorEvents) return;
        if (show) {
            spinner.classList.add('show');
        } else {
            spinner.classList.remove('show');
        }
    }

    triggerRipple(direction) {
        const ripple = document.getElementById(direction === 'right' ? 'mx-ripple-right' : 'mx-ripple-left');
        if (ripple) {
            ripple.classList.remove('animate');
            void ripple.offsetWidth; // Force CSS reflow so consecutive taps re-trigger animation
            ripple.classList.add('animate');
            clearTimeout(ripple._timer);
            ripple._timer = setTimeout(() => ripple.classList.remove('animate'), 650);
        }
    }

    showControls() {
        const wrapper = document.getElementById('mx-controls-wrapper');
        if (wrapper) wrapper.classList.add('visible');
        clearTimeout(this.controlsTimeout);
        this.controlsTimeout = setTimeout(() => {
            if (this.video && !this.video.paused && !this.isLocked) {
                wrapper?.classList.remove('visible');
            }
        }, 3500);
    }

    toggleControls() {
        const wrapper = document.getElementById('mx-controls-wrapper');
        if (!wrapper) return;
        if (wrapper.classList.contains('visible')) {
            wrapper.classList.remove('visible');
            clearTimeout(this.controlsTimeout);
        } else {
            this.showControls();
        }
    }

    /** Escape a value that is interpolated into an HTML attribute. */
    escapeAttr(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
    }

    /** Escape a value that is interpolated into HTML text. */
    escapeHtml(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
    }

    formatTime(seconds) {
        seconds = Math.max(0, Math.floor(seconds || 0));
        const h = Math.floor(seconds / 3600);
        const m = Math.floor((seconds % 3600) / 60);
        const s = seconds % 60;
        if (h > 0) {
            return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
        }
        return `${m}:${s.toString().padStart(2, '0')}`;
    }
}

// Global instance
window.mxPlayer = new MXPlayer();
// All site bundles are `defer`, so DOMContentLoaded normally fires after this file.
// If the script is injected later (WebView reload, a slow deferred chain) the event
// has already fired and init() would never run — the player was dead in that case.
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => window.mxPlayer.init());
} else {
    window.mxPlayer.init();
}
