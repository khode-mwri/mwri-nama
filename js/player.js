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
    }

    init() {
        this.modal = document.getElementById('video-player-modal');
        this.video = document.getElementById('mx-video-element');
        if (!this.modal || !this.video) return;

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
            this.showSpinner(false);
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
                    this.seekTarget = Math.max(0, Math.min(this.video.duration || 0, this.seekTarget + seekDelta));
                    this.showHud('seek', this.formatTime(this.seekTarget));
                    this.touchStartX = touch.clientX;
                }
            }
        }, { passive: true });

        area.addEventListener('touchend', (e) => {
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

            if (e.key === 'Escape') {
                if (document.fullscreenElement) {
                    document.exitFullscreen();
                } else {
                    this.close();
                }
                return;
            }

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
                    this.setVolume(this.video.volume + 0.1);
                    this.showHud('volume', Math.round(this.video.volume * 100));
                    break;
                case 'ArrowDown':
                    e.preventDefault();
                    this.setVolume(this.video.volume - 0.1);
                    this.showHud('volume', Math.round(this.video.volume * 100));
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
                    this.showHud('volume', this.video.muted ? 0 : Math.round(this.video.volume * 100));
                    break;
                case 'l':
                case 'L':
                    this.toggleLock();
                    break;
            }
        });
    }

    /**
     * Check if player modal is currently open
     */
    isOpen() {
        return !!(this.modal && this.modal.classList.contains('active'));
    }

    /**
     * Open player with movie & source URL
     */
    play(movie, sourceUrl, qualityTitle = '', availableSources = []) {
        this.currentMovie = movie;
        this.currentSource = sourceUrl;
        this.currentQuality = qualityTitle;
        this.availableSources = availableSources || [];

        // Set Title
        const titleEl = document.getElementById('mx-player-title');
        if (titleEl) {
            const t = window.app?.getItemTitles ? window.app.getItemTitles(movie) : null;
            const displayTitle = t ? t.main : movie.title;
            titleEl.textContent = `${displayTitle} ${qualityTitle ? `(${qualityTitle})` : ''}`;
        }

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

        // Push History State so mobile swipe-back or back button closes player without exiting page
        if (window.history && window.history.pushState) {
            window.history.pushState({ modal: 'mx-player' }, '', window.location.href);
        }

        // Check Resume Time
        this.checkSavedProgress(movie.id);

        // Show buffering spinner while loading initial frames
        this.showSpinner(true);

        // Play
        this.video.play().catch(() => {
            console.log('Autoplay blocked, user interaction required');
        });

        // Start Periodic Auto-Save Progress
        this.startAutoSave(movie.id);
        this.showControls();
    }

    close(popHistory = true) {
        // 1. Immediately restore page scrolling
        document.body.classList.remove('modal-open');
        document.body.style.overflow = '';

        this.closeSubtitleSheet();
        this.stopAutoSave();
        if (this.video) {
            try {
                this.video.pause();
                this.video.removeAttribute('src');
                this.video.load();
            } catch (e) {}
        }
        if (this.currentSubtitleUrl) {
            try {
                URL.revokeObjectURL(this.currentSubtitleUrl);
            } catch (e) {}
            this.currentSubtitleUrl = null;
        }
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
            try {
                if (document.exitFullscreen) {
                    document.exitFullscreen().catch(() => {});
                } else if (document.webkitExitFullscreen) {
                    document.webkitExitFullscreen();
                }
            } catch (e) {}
        }
        this.currentMovie = null;
        this.isLocked = false;
        this.updateLockUI();

        // If closed via close button (not popstate), pop history state cleanly
        if (popHistory && window.history && window.history.state && window.history.state.modal === 'mx-player') {
            try {
                window.history.back();
            } catch (e) {}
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

    seekRelative(seconds) {
        if (!this.video) return;
        this.video.currentTime = Math.max(0, Math.min(this.video.duration || 0, this.video.currentTime + seconds));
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
                try {
                    if (document.exitFullscreen) {
                        document.exitFullscreen().catch(() => {});
                    } else if (document.webkitExitFullscreen) {
                        document.webkitExitFullscreen();
                    }
                } catch (e) {}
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
            try {
                if (document.exitFullscreen) {
                    document.exitFullscreen().catch(() => {});
                } else if (document.webkitExitFullscreen) {
                    document.webkitExitFullscreen();
                }
            } catch (e) {}
            if (screen.orientation && screen.orientation.unlock) {
                try { screen.orientation.unlock(); } catch (e) {}
            }
            this.modal.classList.remove('pseudo-landscape');
            this.isLandscape = false;
        }
    }

    togglePiP() {
        if (document.pictureInPictureElement) {
            document.exitPictureInPicture().catch(() => {});
        } else if (document.pictureInPictureEnabled && this.video) {
            this.video.requestPictureInPicture().catch(() => {});
        }
    }

    /**
     * Subtitles file (.srt / .vtt) upload & live conversion
     */
    async handleSubtitleUpload(e) {
        const file = e.target.files[0];
        if (!file) return;

        const text = await file.text();
        let vttText = text;

        // If SRT, convert to VTT
        if (file.name.endsWith('.srt')) {
            vttText = 'WEBVTT\n\n' + text
                .replace(/(\d+:\d+:\d+),(\d+)/g, '$1.$2'); // comma to period
        }

        // Remove old track & revoke previous blob URL
        if (this.currentSubtitleUrl) {
            URL.revokeObjectURL(this.currentSubtitleUrl);
            this.currentSubtitleUrl = null;
        }

        const oldTrack = this.video.querySelector('track');
        if (oldTrack) oldTrack.remove();

        const blob = new Blob([vttText], { type: 'text/vtt' });
        this.currentSubtitleUrl = URL.createObjectURL(blob);

        const track = document.createElement('track');
        track.kind = 'subtitles';
        track.label = 'فارسی / سفارشی';
        track.srclang = 'fa';
        track.src = this.currentSubtitleUrl;
        track.default = true;

        this.video.appendChild(track);
        if (this.video.textTracks && this.video.textTracks[0]) {
            this.video.textTracks[0].mode = 'showing';
        }

        window.app?.showToast('زیرنویس با موفقیت متصل شد!');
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
            otherSources.forEach(src => {
                const item = document.createElement('div');
                item.className = 'mx-sub-quality-item';
                const hasSub = src.isSubbed || /زیرنویس|hardsub/i.test(`${src.quality} ${src.url}`);
                const badge = hasSub ? '<span style="font-size: 0.75rem; background: rgba(16, 185, 129, 0.2); color: #10b981; padding: 2px 6px; border-radius: 4px; margin-right: 0.4rem;">💬 زیرنویس چسبیده</span>' : '';

                item.innerHTML = `
                    <div style="display: flex; align-items: center; gap: 0.4rem;">
                        <span style="font-weight: 700; font-size: 0.85rem;">🎬 ${src.quality || 'کیفیت دیگر'}</span>
                        ${badge}
                    </div>
                    <button class="btn-primary" style="font-size: 0.78rem; padding: 0.3rem 0.8rem;">پخش این نسخه</button>
                `;

                item.querySelector('button').addEventListener('click', () => {
                    const curTime = this.video.currentTime || 0;
                    this.play(this.currentMovie, src.url, src.quality, this.availableSources);
                    this.video.currentTime = curTime;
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

    removeSubtitle() {
        if (this.currentSubtitleUrl) {
            URL.revokeObjectURL(this.currentSubtitleUrl);
            this.currentSubtitleUrl = null;
        }
        const oldTrack = this.video.querySelector('track');
        if (oldTrack) oldTrack.remove();
        window.app?.showToast('زیرنویس حذف شد.');
    }

    async loadSubtitleFromUrl(subUrl) {
        try {
            window.app?.showToast('در حال بارگیری زیرنویس...');
            const proxyUrl = `/api/sub-proxy?url=${encodeURIComponent(subUrl)}`;
            const res = await fetch(proxyUrl);
            if (!res.ok) throw new Error('دانلود زیرنویس ناموفق بود');
            const text = await res.text();
            let vttText = text;
            if (!text.trim().startsWith('WEBVTT')) {
                vttText = 'WEBVTT\n\n' + text.replace(/(\d+:\d+:\d+),(\d+)/g, '$1.$2');
            }
            this.removeSubtitle();
            const blob = new Blob([vttText], { type: 'text/vtt' });
            this.currentSubtitleUrl = URL.createObjectURL(blob);

            const track = document.createElement('track');
            track.kind = 'subtitles';
            track.label = 'فارسی / آنلاین';
            track.srclang = 'fa';
            track.src = this.currentSubtitleUrl;
            track.default = true;

            this.video.appendChild(track);
            if (this.video.textTracks && this.video.textTracks[0]) {
                this.video.textTracks[0].mode = 'showing';
            }
            window.app?.showToast('زیرنویس آنلاین با موفقیت متصل شد!');
        } catch (e) {
            console.error('Subtitle URL load failed:', e);
            window.app?.showToast('خطا در بارگیری لینک زیرنویس.');
        }
    }

    /**
     * Resume Playback Memory
     */
    checkSavedProgress(movieId) {
        try {
            const raw = localStorage.getItem(`mwri_progress_${movieId}`);
            if (!raw) return;
            const data = JSON.parse(raw);
            if (data && data.currentTime > 15 && (!data.duration || data.currentTime < data.duration * 0.95)) {
                this.savedResumeTime = data.currentTime;
                this.showResumeBanner(data.currentTime);
            }
        } catch (e) {}
    }

    showResumeBanner(time) {
        const banner = document.getElementById('mx-resume-banner');
        const text = document.getElementById('mx-resume-text');
        if (banner && text) {
            text.textContent = `مایلید فیلم را از دقیقه ${this.formatTime(time)} ادامه دهید؟`;
            banner.classList.add('show');
            setTimeout(() => this.hideResumeBanner(), 8000);
        }
    }

    hideResumeBanner() {
        const banner = document.getElementById('mx-resume-banner');
        if (banner) banner.classList.remove('show');
    }

    startAutoSave(movieId) {
        this.stopAutoSave();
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
        const dur = this.video.duration || 1;
        const percent = (cur / dur) * 100;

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
        const bufferedEnd = this.video.buffered.end(this.video.buffered.length - 1);
        const dur = this.video.duration || 1;
        const percent = (bufferedEnd / dur) * 100;
        const bufBar = document.getElementById('mx-buffered-bar');
        if (bufBar) bufBar.style.width = `${percent}%`;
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
        console.warn('Playback error or unsupported codec in browser:', e);

        // 1. If currently using proxy and haven't tried direct source fallback yet, try direct source URL
        if (!this.hasTriedDirectFallback && this.currentSource && this.video && this.video.src.includes('/api/stream')) {
            console.log('Proxy stream error, attempting direct playback fallback...');
            this.hasTriedDirectFallback = true;
            this.video.src = this.currentSource;
            this.video.load();
            this.video.play().catch(() => {});
            return;
        }

        // 2. Show rich error banner with external player actions (MX Player, VLC, System player, download)
        const banner = document.getElementById('mx-error-banner');
        if (!banner) return;

        const src = this.currentSource || '';
        const isAndroid = /android/i.test(navigator.userAgent);
        const mxIntent = `intent:${src}#Intent;package=com.mxtech.videoplayer.ad;type=video/*;end`;
        const vlcUri = `vlc://${src}`;
        const defaultIntent = `intent:${src}#Intent;action=android.intent.action.VIEW;type=video/*;end`;

        const actionWrap = document.getElementById('mx-error-actions-wrap');
        if (actionWrap) {
            actionWrap.innerHTML = `
                ${isAndroid ? `
                    <a href="${mxIntent}" class="btn-primary" style="font-size: 0.85rem; padding: 0.5rem 1rem; display: inline-flex; align-items: center; gap: 0.4rem; background: #0077ff;">
                        <span>▶️</span> پخش در MX Player
                    </a>
                    <a href="${defaultIntent}" class="btn-primary" style="font-size: 0.85rem; padding: 0.5rem 1rem; display: inline-flex; align-items: center; gap: 0.4rem;">
                        <span>📱</span> پخش با پلیر گوشی
                    </a>
                ` : ''}
                <a href="${vlcUri}" class="btn-primary" style="font-size: 0.85rem; padding: 0.5rem 1rem; display: inline-flex; align-items: center; gap: 0.4rem; background: #e05d00;">
                    <span>🔶</span> پخش در VLC Player
                </a>
                <a href="${src}" id="mx-error-download-btn" class="btn-secondary" target="_blank" rel="noopener noreferrer" style="font-size: 0.85rem; padding: 0.5rem 1rem; display: inline-flex; align-items: center; gap: 0.4rem;">
                    <span>⬇️</span> دانلود مستقیم فایل
                </a>
                <button id="mx-error-copy-btn" class="btn-secondary" style="font-size: 0.85rem; padding: 0.5rem 1rem;">
                    📋 کپی لینک استریم
                </button>
                <button id="mx-error-close-btn" class="btn-secondary" style="font-size: 0.85rem; padding: 0.5rem 0.8rem;">
                    بستن
                </button>
            `;

            document.getElementById('mx-error-copy-btn')?.addEventListener('click', () => {
                navigator.clipboard.writeText(src).then(() => {
                    window.app?.showToast('لینک استریم با موفقیت کپی شد!');
                });
            });
            document.getElementById('mx-error-close-btn')?.addEventListener('click', () => {
                banner.classList.remove('show');
            });
        }

        banner.classList.add('show');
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
document.addEventListener('DOMContentLoaded', () => {
    window.mxPlayer.init();
});
