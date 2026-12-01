/*
 * SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 MwriFlix — https://mwri.app
 */

package app.mwri.flix.player;

import android.os.Handler;
import android.os.Looper;
import android.util.Log;

/**
 * Process-wide rendezvous between {@link MwriPlayerPlugin} (the Capacitor bridge that lives in
 * the WebView activity) and {@link PlayerActivity} (the fullscreen ExoPlayer screen).
 *
 * <p>Only one native player screen can be visible at a time, so a static rendezvous is both
 * sufficient and simpler than a service or a binder. Every direction tolerates a missing peer:
 *
 * <ul>
 *   <li>WebView destroyed while the player is open (bridge listener == null) — events are dropped
 *       silently, the player screen keeps working.</li>
 *   <li>Player screen destroyed while JS keeps calling {@code close()} / {@code setSpeed()} —
 *       commands become no-ops instead of throwing.</li>
 * </ul>
 *
 * <p>All callbacks are marshalled onto the main thread, because both the ExoPlayer listener and
 * the Capacitor bridge expect to be touched only from there.
 *
 * <p>Units: positions and durations crossing this class are <b>milliseconds</b>; the plugin
 * converts them to seconds for the JS contract.
 */
final class PlayerBridge {

    private static final String TAG = "MwriPlayerBridge";

    /** Intent extra carrying the whole option object as a JSON string (see contract §4). */
    static final String EXTRA_OPTIONS = "app.mwri.flix.player.OPTIONS";

    /** Error codes exposed to JS, contract §4 {@code playerError.code}. */
    static final String CODE_NETWORK = "NETWORK";
    static final String CODE_CODEC = "CODEC";
    static final String CODE_UNKNOWN = "UNKNOWN";

    /** Events pushed from the player screen to the Capacitor plugin (main thread). */
    interface Listener {
        void onPlayerReady(String movieId, boolean audioUnsupported, String videoMime, String audioMime);

        void onPlayerProgress(String movieId, long positionMs, long durationMs);

        void onPlayerEnded(String movieId);

        void onPlayerClosed(String movieId, long positionMs, long durationMs, boolean audioUnsupported, boolean ended);

        void onPlayerError(String movieId, String code, String message);
    }

    private static final Handler MAIN = new Handler(Looper.getMainLooper());

    private static volatile Listener listener;
    private static volatile PlayerActivity activity;
    private static volatile boolean playing;

    private PlayerBridge() {
        // static only
    }

    // ---------------------------------------------------------------------------------------------
    // Wiring
    // ---------------------------------------------------------------------------------------------

    static void setListener(Listener value) {
        listener = value;
    }

    static void clearListener(Listener value) {
        if (listener == value) {
            listener = null;
        }
    }

    static void attachActivity(PlayerActivity value) {
        activity = value;
    }

    static void detachActivity(PlayerActivity value) {
        if (activity == value) {
            activity = null;
            playing = false;
        }
    }

    static boolean hasActivity() {
        return activity != null;
    }

    static void setPlaying(boolean value) {
        playing = value;
    }

    static boolean isPlaying() {
        return playing;
    }

    // ---------------------------------------------------------------------------------------------
    // Commands: bridge -> player screen
    // ---------------------------------------------------------------------------------------------

    /** Ask the running screen to close itself as if the user pressed back. */
    static void requestClose() {
        runOnMain(() -> {
            PlayerActivity screen = activity;
            if (screen == null) {
                Log.d(TAG, "requestClose ignored: no player screen");
                return;
            }
            try {
                screen.closeFromBridge();
            } catch (RuntimeException e) {
                Log.w(TAG, "requestClose failed", e);
            }
        });
    }

    /** Mirror {@code setSpeed} onto the running screen. */
    static void requestSpeed(float speed) {
        runOnMain(() -> {
            PlayerActivity screen = activity;
            if (screen == null) {
                return;
            }
            try {
                screen.setSpeedFromBridge(speed);
            } catch (RuntimeException e) {
                Log.w(TAG, "requestSpeed failed", e);
            }
        });
    }

    // ---------------------------------------------------------------------------------------------
    // Events: player screen -> bridge
    // ---------------------------------------------------------------------------------------------

    static void emitReady(final String movieId, final boolean audioUnsupported,
                          final String videoMime, final String audioMime) {
        runOnMain(() -> {
            Listener target = listener;
            if (target == null) {
                return;
            }
            try {
                target.onPlayerReady(movieId, audioUnsupported, videoMime, audioMime);
            } catch (RuntimeException e) {
                Log.w(TAG, "onPlayerReady dispatch failed", e);
            }
        });
    }

    static void emitProgress(final String movieId, final long positionMs, final long durationMs) {
        runOnMain(() -> {
            Listener target = listener;
            if (target == null) {
                return;
            }
            try {
                target.onPlayerProgress(movieId, positionMs, durationMs);
            } catch (RuntimeException e) {
                Log.w(TAG, "onPlayerProgress dispatch failed", e);
            }
        });
    }

    static void emitEnded(final String movieId) {
        runOnMain(() -> {
            Listener target = listener;
            if (target == null) {
                return;
            }
            try {
                target.onPlayerEnded(movieId);
            } catch (RuntimeException e) {
                Log.w(TAG, "onPlayerEnded dispatch failed", e);
            }
        });
    }

    static void emitClosed(final String movieId, final long positionMs, final long durationMs,
                           final boolean audioUnsupported, final boolean ended) {
        runOnMain(() -> {
            Listener target = listener;
            if (target == null) {
                return;
            }
            try {
                target.onPlayerClosed(movieId, positionMs, durationMs, audioUnsupported, ended);
            } catch (RuntimeException e) {
                Log.w(TAG, "onPlayerClosed dispatch failed", e);
            }
        });
    }

    static void emitError(final String movieId, final String code, final String message) {
        runOnMain(() -> {
            Listener target = listener;
            if (target == null) {
                return;
            }
            try {
                target.onPlayerError(movieId, code, message);
            } catch (RuntimeException e) {
                Log.w(TAG, "onPlayerError dispatch failed", e);
            }
        });
    }

    // ---------------------------------------------------------------------------------------------

    private static void runOnMain(Runnable action) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            action.run();
        } else {
            MAIN.post(action);
        }
    }
}
