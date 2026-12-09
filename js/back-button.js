// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MwriFlix — https://mwri.app

/**
 * MwriFlix — hardware back button (Android shell only).
 *
 * The problem: Capacitor's BridgeActivity does not forward the hardware back key to
 * the page, and MainActivity had no handler at all, so pressing back inside an open
 * movie/sheet did nothing and the only way out was to kill the app.
 *
 * Priority, mirroring what a user expects:
 *   1. an open overlay (modal, player, sheet) closes;
 *   2. otherwise the SPA's own history goes back (detail -> list);
 *   3. otherwise the app minimises instead of exiting, so the next launch is instant.
 *
 * Everything is guarded: on the website there is no Capacitor App plugin, so this
 * file does nothing at all.
 */
(function () {
    'use strict';

    function getApp() {
        try {
            var C = window.Capacitor;
            if (!C) return null;
            if (C.Plugins && C.Plugins.App) return C.Plugins.App;
            if (typeof C.isNativePlatform === 'function' && C.isNativePlatform() && typeof C.registerPlugin === 'function') {
                return C.registerPlugin('App');
            }
        } catch (e) { /* ignore */ }
        return null;
    }

    var App = getApp();
    if (!App || typeof App.addListener !== 'function') return;

    // The real overlays, in stacking order (topmost last). Each is shown by adding
    // `.show`; the ids come from index.html, so they are stable.
    // The SPA marks every overlay with `.active` (app.js uses classList.add('active')
    // for the player, trailer, auth, profile, subscription and admin modals) and sets
    // `body.modal-open` while any of them is up. `.show` is kept for the sheets that
    // still use it. Matching only `.show` meant back never closed anything.
    var OVERLAY_SELECTORS = [
        '#admin-modal.active',
        '#subscription-modal.active',
        '#profile-modal.active',
        '#auth-modal.active',
        '#trailer-modal.active',
        '#mx-sub-sheet.show',
        '#mx-sub-sheet.active',
        '#video-player-modal.active',
        '#video-player-modal.show'
    ];

    function closeTopOverlay() {
        for (var i = OVERLAY_SELECTORS.length - 1; i >= 0; i--) {
            var el = document.querySelector(OVERLAY_SELECTORS[i]);
            if (!el) continue;
            try {
                // Let the SPA clean up its own state (pause the video, restore scroll).
                var closeSelector = '#close-trailer-modal, #close-auth-modal, #close-profile-modal, #close-subscription-modal, #close-admin-modal, #mx-sub-sheet-close, .modal-close-btn, .modal-close, [data-close]';
                var btn = el.querySelector(closeSelector);
                if (btn) {
                    btn.click();
                } else {
                    el.classList.remove('active', 'show');
                    document.body.classList.remove('modal-open');
                }
                return true;
            } catch (e) {
                return false;
            }
        }
        return false;
    }

    function onBack() {
        if (closeTopOverlay()) return;

        try {
            var hasDetail = /[?&]m=\d+/.test(window.location.search);
            if (hasDetail && window.history.length > 1) {
                window.history.back();
                return;
            }
        } catch (e) { /* fall through */ }

        try {
            if (window.history.length > 1 && document.referrer) {
                window.history.back();
                return;
            }
        } catch (e) { /* fall through */ }

        // Nothing left to go back to: keep the app warm instead of quitting.
        try {
            if (typeof App.minimizeApp === 'function') {
                App.minimizeApp();
                return;
            }
        } catch (e) { /* fall through */ }
        try {
            if (typeof App.exitApp === 'function') App.exitApp();
        } catch (e) { /* ignore */ }
    }

    try {
        App.addListener('backButton', onBack);
    } catch (e) {
        /* the plugin is present but refuses listeners; nothing else to do */
    }

    window.MwriBackButton = { handle: onBack };
})();
