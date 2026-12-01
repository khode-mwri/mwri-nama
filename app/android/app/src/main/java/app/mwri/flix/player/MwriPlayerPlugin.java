/*
 * SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 MwriFlix — https://mwri.app
 */

package app.mwri.flix.player;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import androidx.annotation.Nullable;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Capacitor plugin that fronts the native ExoPlayer screen (contract §4).
 *
 * <p>Methods: {@code open}, {@code close}, {@code setSpeed}, {@code isPlaying}.
 * Events: {@code playerProgress}, {@code playerEnded}, {@code playerClosed}, {@code playerError}
 * (plus {@code playerReady}, which carries the codec probe result that the contract asks for in the
 * {@code open} result — see {@link #onPlayerReady}).
 *
 * <p>The actual playback lives in {@link PlayerActivity}; this class is only the JSON/Intent
 * adapter plus the pending-{@code open} bookkeeping. The two halves talk through
 * {@link PlayerBridge}.
 */
@CapacitorPlugin(name = "MwriPlayer")
public class MwriPlayerPlugin extends Plugin implements PlayerBridge.Listener {

    private static final String TAG = "MwriPlayerPlugin";

    /**
     * How long {@code open()} waits for the screen to report its first decodable track before it
     * answers optimistically. Playback keeps going in that case; a later {@code playerError} still
     * reaches the shim, which is what drives the web-player fallback.
     */
    private static final long OPEN_TIMEOUT_MS = 8000L;

    private static final float MIN_SPEED = 0.25f;
    private static final float MAX_SPEED = 3.0f;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private final Runnable openTimeout = new Runnable() {
        @Override
        public void run() {
            if (pendingOpen == null) {
                return;
            }
            Log.w(TAG, "open() timed out after " + OPEN_TIMEOUT_MS + "ms, resolving optimistically");
            resolveOpen(false, null, null, true);
        }
    };

    @Nullable
    private PluginCall pendingOpen;

    @Nullable
    private String pendingMovieId;

    // ---------------------------------------------------------------------------------------------
    // Lifecycle
    // ---------------------------------------------------------------------------------------------

    @Override
    public void load() {
        PlayerBridge.setListener(this);
        Log.d(TAG, "MwriPlayer plugin loaded");
    }

    @Override
    protected void handleOnDestroy() {
        PlayerBridge.clearListener(this);
        mainHandler.removeCallbacks(openTimeout);
        // The WebView is going away: leave the native screen alone (it is a separate activity and
        // keeps playing if it is on top), just make sure no JS promise stays pending forever.
        resolveOpen(false, null, null, true);
        super.handleOnDestroy();
    }

    // ---------------------------------------------------------------------------------------------
    // Methods — contract §4
    // ---------------------------------------------------------------------------------------------

    /** {@code { url, title, subtitleUrl?, startPositionSec?, movieId?, quality?, sources? }} */
    @PluginMethod
    public void open(PluginCall call) {
        String url = trimmed(call.getString("url"));
        if (url == null) {
            call.reject("MwriPlayer.open: 'url' is required", PlayerBridge.CODE_UNKNOWN);
            return;
        }
        if (getActivity() == null) {
            call.reject("MwriPlayer.open: no foreground activity", PlayerBridge.CODE_UNKNOWN);
            return;
        }

        JSONObject options;
        try {
            options = buildOptions(call, url);
        } catch (JSONException e) {
            Log.e(TAG, "open(): cannot serialize options", e);
            call.reject("MwriPlayer.open: invalid options (" + e.getMessage() + ")", PlayerBridge.CODE_UNKNOWN);
            return;
        }

        // Only one player screen at a time: ask the previous one to step down. It reports
        // playerClosed for its own movie, which the shim uses to persist that movie's position.
        if (PlayerBridge.hasActivity()) {
            PlayerBridge.requestClose();
        }

        Intent intent = new Intent(getContext(), PlayerActivity.class);
        intent.putExtra(PlayerBridge.EXTRA_OPTIONS, options.toString());

        try {
            getActivity().startActivity(intent);
        } catch (ActivityNotFoundException | IllegalStateException | NullPointerException e) {
            Log.e(TAG, "open(): cannot start PlayerActivity", e);
            call.reject("MwriPlayer.open: cannot start the player (" + e.getClass().getSimpleName() + ")", PlayerBridge.CODE_UNKNOWN);
            return;
        }

        pendingOpen = call;
        pendingMovieId = options.optString("movieId", "");
        mainHandler.removeCallbacks(openTimeout);
        mainHandler.postDelayed(openTimeout, OPEN_TIMEOUT_MS);
    }

    @PluginMethod
    public void close(PluginCall call) {
        PlayerBridge.requestClose();
        JSObject ret = new JSObject();
        ret.put("closed", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void setSpeed(PluginCall call) {
        Double requested = optNumber(call.getData(), "speed");
        if (requested == null || requested.isNaN() || requested.isInfinite()) {
            call.reject("MwriPlayer.setSpeed: 'speed' must be a number", PlayerBridge.CODE_UNKNOWN);
            return;
        }
        float speed = (float) Math.max(MIN_SPEED, Math.min(MAX_SPEED, requested));
        PlayerBridge.requestSpeed(speed);

        JSObject ret = new JSObject();
        ret.put("speed", (double) speed);
        ret.put("applied", PlayerBridge.hasActivity());
        call.resolve(ret);
    }

    @PluginMethod
    public void isPlaying(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("playing", PlayerBridge.isPlaying());
        call.resolve(ret);
    }

    // ---------------------------------------------------------------------------------------------
    // PlayerBridge.Listener — player screen -> JS events
    // ---------------------------------------------------------------------------------------------

    @Override
    public void onPlayerReady(String movieId, boolean audioUnsupported, String videoMime, String audioMime) {
        if (pendingOpen != null && matchesPending(movieId)) {
            resolveOpen(audioUnsupported, videoMime, audioMime, false);
        }

        JSObject ret = new JSObject();
        putString(ret, "movieId", movieId);
        ret.put("audioUnsupported", audioUnsupported);
        putString(ret, "videoCodec", videoMime);
        putString(ret, "audioCodec", audioMime);
        emit("playerReady", ret);
    }

    @Override
    public void onPlayerProgress(String movieId, long positionMs, long durationMs) {
        JSObject ret = new JSObject();
        putString(ret, "movieId", movieId);
        ret.put("position", millisToSeconds(positionMs));
        ret.put("duration", millisToSeconds(durationMs));
        ret.put("positionMs", positionMs);
        ret.put("durationMs", durationMs);
        emit("playerProgress", ret);
    }

    @Override
    public void onPlayerEnded(String movieId) {
        JSObject ret = new JSObject();
        putString(ret, "movieId", movieId);
        emit("playerEnded", ret);
    }

    @Override
    public void onPlayerClosed(String movieId, long positionMs, long durationMs,
                               boolean audioUnsupported, boolean ended) {
        // The screen closed before it ever became ready (user backed out, immediate failure):
        // it *did* open, so do not send the shim down the fallback path.
        if (pendingOpen != null && matchesPending(movieId)) {
            resolveOpen(audioUnsupported, null, null, false);
        }

        JSObject ret = new JSObject();
        putString(ret, "movieId", movieId);
        ret.put("position", millisToSeconds(positionMs));
        ret.put("duration", millisToSeconds(durationMs));
        ret.put("positionMs", positionMs);
        ret.put("durationMs", durationMs);
        ret.put("audioUnsupported", audioUnsupported);
        ret.put("ended", ended);
        emit("playerClosed", ret);
    }

    @Override
    public void onPlayerError(String movieId, String code, String message) {
        boolean relevant = pendingOpen != null && matchesPending(movieId);
        if (relevant) {
            PluginCall call = pendingOpen;
            pendingOpen = null;
            pendingMovieId = null;
            mainHandler.removeCallbacks(openTimeout);
            String safeCode = code == null ? PlayerBridge.CODE_UNKNOWN : code;
            try {
                call.reject("MwriPlayer.open: " + safeCode + " — " + (message == null ? "playback failed" : message), safeCode);
            } catch (RuntimeException e) {
                Log.w(TAG, "open() reject failed (bridge gone?)", e);
            }
        }

        JSObject ret = new JSObject();
        putString(ret, "movieId", movieId);
        putString(ret, "code", code == null ? PlayerBridge.CODE_UNKNOWN : code);
        putString(ret, "message", message);
        emit("playerError", ret);
    }

    // ---------------------------------------------------------------------------------------------
    // Helpers
    // ---------------------------------------------------------------------------------------------

    private JSONObject buildOptions(PluginCall call, String url) throws JSONException {
        JSONObject options = new JSONObject();
        options.put("url", url);
        putString(options, "title", trimmed(call.getString("title")));
        putString(options, "subtitleUrl", trimmed(call.getString("subtitleUrl")));
        putString(options, "movieId", trimmed(call.getString("movieId")));
        putString(options, "quality", trimmed(call.getString("quality")));

        Double start = optNumber(call.getData(), "startPositionSec");
        if (start != null && start > 0 && !start.isNaN() && !start.isInfinite()) {
            options.put("startPositionSec", start);
        }

        JSONArray sources = call.getData().optJSONArray("sources");
        if (sources != null && sources.length() > 0) {
            JSONArray cleaned = new JSONArray();
            for (int i = 0; i < sources.length(); i++) {
                JSONObject item = sources.optJSONObject(i);
                if (item == null) {
                    continue;
                }
                String itemUrl = trimmed(optString(item, "url"));
                if (itemUrl == null) {
                    continue;
                }
                JSONObject entry = new JSONObject();
                entry.put("url", itemUrl);
                String quality = trimmed(optString(item, "quality"));
                entry.put("quality", quality == null ? "" : quality);
                cleaned.put(entry);
            }
            if (cleaned.length() > 0) {
                options.put("sources", cleaned);
            }
        }
        return options;
    }

    private void resolveOpen(boolean audioUnsupported, @Nullable String videoMime,
                             @Nullable String audioMime, boolean timedOut) {
        PluginCall call = pendingOpen;
        if (call == null) {
            return;
        }
        pendingOpen = null;
        mainHandler.removeCallbacks(openTimeout);

        String movieId = pendingMovieId == null ? "" : pendingMovieId;
        pendingMovieId = null;

        JSObject ret = new JSObject();
        ret.put("opened", true);
        ret.put("audioUnsupported", audioUnsupported);
        ret.put("movieId", movieId);
        putString(ret, "videoCodec", videoMime);
        putString(ret, "audioCodec", audioMime);
        if (timedOut) {
            ret.put("timedOut", true);
        }
        try {
            call.resolve(ret);
        } catch (RuntimeException e) {
            Log.w(TAG, "open() resolve failed (bridge gone?)", e);
        }
    }

    private boolean matchesPending(String movieId) {
        if (pendingMovieId == null || pendingMovieId.isEmpty()) {
            return true;
        }
        return pendingMovieId.equals(movieId == null ? "" : movieId);
    }

    private static double millisToSeconds(long millis) {
        return millis <= 0 ? 0d : Math.round(millis / 100d) / 10d;
    }

    private static void putString(JSONObject target, String key, @Nullable String value) {
        if (value != null) {
            try {
                target.put(key, value);
            } catch (JSONException e) {
                Log.w(TAG, "putString(" + key + ") failed", e);
            }
        }
    }

    /** Push an event to JS; a destroyed bridge must never crash the native player. */
    private void emit(String eventName, JSObject payload) {
        try {
            notifyListeners(eventName, payload);
        } catch (RuntimeException e) {
            Log.w(TAG, "notifyListeners(" + eventName + ") failed (bridge gone?)", e);
        }
    }

    /** {@code JSONObject.optString} turns an explicit JSON {@code null} into the text "null". */
    @Nullable
    private static String optString(@Nullable JSONObject source, String key) {
        if (source == null) {
            return null;
        }
        Object value = source.opt(key);
        if (value instanceof String) {
            return (String) value;
        }
        return null;
    }

    @Nullable
    private static String trimmed(@Nullable String value) {
        if (value == null) {
            return null;
        }
        String out = value.trim();
        return out.isEmpty() ? null : out;
    }

    @Nullable
    private static Double optNumber(@Nullable JSONObject data, String key) {
        if (data == null) {
            return null;
        }
        Object value = data.opt(key);
        if (value instanceof Number) {
            return ((Number) value).doubleValue();
        }
        if (value instanceof String) {
            try {
                return Double.valueOf(((String) value).trim());
            } catch (NumberFormatException e) {
                Log.w(TAG, "optNumber(" + key + "): not a number: " + value);
                return null;
            }
        }
        return null;
    }
}
