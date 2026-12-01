/*
 * SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 MwriFlix — https://mwri.app
 */

package app.mwri.flix.player;

import android.app.PictureInPictureParams;
import android.content.ActivityNotFoundException;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.PorterDuff;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.GradientDrawable;
import android.media.AudioManager;
import android.media.MediaCodecInfo;
import android.media.MediaCodecList;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import android.util.Rational;
import android.util.TypedValue;
import android.view.GestureDetector;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.SeekBar;
import android.widget.TextView;

import androidx.activity.OnBackPressedCallback;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.appcompat.app.AlertDialog;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.media3.common.C;
import androidx.media3.common.Format;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.TrackSelectionOverride;
import androidx.media3.common.TrackSelectionParameters;
import androidx.media3.common.Tracks;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.RenderersFactory;
import androidx.media3.ui.AspectRatioFrameLayout;
import androidx.media3.ui.PlayerView;
import io.github.anilbeesetti.nextlib.media3ext.ffdecoder.NextRenderersFactory;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * Fullscreen native video screen (contract §4) backed by ExoPlayer / Media3.
 *
 * <p>Deliberately a plain {@link AppCompatActivity} with a programmatic UI: the layout is created
 * in code so this feature owns no resource files that other agents could clash with.
 *
 * <p>Design notes:
 * <ul>
 *   <li>The controller of {@link PlayerView} is disabled; all controls are ours so the visual
 *       language can match the web player (#0B0D12 / red accent / gold highlight).</li>
 *   <li>Every result leaves through {@link PlayerBridge} exactly once
 *       ({@link #finishPlayer(String, String, String)}), so JS always gets {@code playerClosed}
 *       and — when relevant — {@code playerEnded} / {@code playerError}.</li>
 *   <li>Media is fetched with Media3's default data source (plain {@code http://} included,
 *       cleartext is allowed at app level), and the default media source factory auto-detects
 *       HLS (chunkless preparation is on by default for HLS) without extra wiring.</li>
 * </ul>
 */
public class PlayerActivity extends AppCompatActivity implements Player.Listener {

    private static final String TAG = "MwriPlayerActivity";

    private static final String STATE_POSITION_MS = "app.mwri.flix.player.POSITION_MS";
    private static final int REQ_PICK_SUBTITLE = 4711;

    private static final long TICK_MS = 500L;
    private static final long PROGRESS_EMIT_MS = 2000L;
    private static final long CONTROLS_HIDE_MS = 4200L;
    private static final long HINT_HIDE_MS = 2200L;
    private static final long SEEK_STEP_MS = 10_000L;
    private static final int SEEK_MAX = 1000;

    private static final int COLOR_BG = 0xFF0B0D12;
    private static final int COLOR_PANEL = 0xC4000000;
    private static final int COLOR_TEXT = 0xFFF2F4F8;
    private static final int COLOR_TEXT_DIM = 0xFF9FB0C0;
    private static final int COLOR_ACCENT = 0xFFE50914;
    private static final int COLOR_GOLD = 0xFFF5C45E;

    private static final String SUBTITLE_LANGUAGE = "fa";

    private static final float[] SPEEDS = {0.5f, 0.75f, 1.0f, 1.25f, 1.5f, 1.75f, 2.0f};
    private static final String[] SPEED_LABELS = {"۰.۵×", "۰.۷۵×", "۱×", "۱.۲۵×", "۱.۵×", "۱.۷۵×", "۲×"};

    private static final int[] ASPECT_MODES = {
            AspectRatioFrameLayout.RESIZE_MODE_FIT,
            AspectRatioFrameLayout.RESIZE_MODE_ZOOM,
            AspectRatioFrameLayout.RESIZE_MODE_FILL
    };
    private static final String[] ASPECT_LABELS = {"تناسب (Fit)", "پر کردن (Zoom)", "کشیده (Stretch)"};

    /** Audio mime types that only play on devices with the matching platform decoder. */
    private static final String[] RISKY_AUDIO_MIME_TYPES = {
            "audio/ac3", "audio/eac3", "audio/vnd.dts", "audio/vnd.dts.hd", "audio/true-hd", "audio/truehd"
    };

    /**
     * Mime types the bundled FFmpeg extension decodes in software (NextLib's renderers
     * append libavcodec per ABI). A file whose platform decoder is missing but which is
     * listed here is still attempted instead of being rejected as a codec error.
     */
    private static final String[] FFMPEG_DECODED_MIME_TYPES = {
            // audio: the codecs phones most often lack (MKV with DTS/AC-3 tracks)
            "audio/ac3", "audio/eac3", "audio/vnd.dts", "audio/vnd.dts.hd", "audio/true-hd", "audio/truehd",
            "audio/opus", "audio/vorbis", "audio/flac",
            // video: HEVC and the older codecs still present in the catalog
            "video/hevc", "video/h265", "video/avc", "video/h264", "video/mpeg2", "video/mp4v-es",
            "video/x-vnd.on2.vp8", "video/x-vnd.on2.vp9", "video/av01"
    };

    private static final Rational PIP_ASPECT_RATIO = new Rational(16, 9);

    // ---- Intent payload -------------------------------------------------------------------------

    private String movieId = "";
    private String title = "";
    private String requestedQuality = "";
    private String mediaUrl = "";
    @Nullable
    private String subtitleUrl;
    private long requestedStartMs;
    private final List<Source> sources = new ArrayList<>();
    private int sourceIndex = 0;

    // ---- Player ---------------------------------------------------------------------------------

    @Nullable
    private ExoPlayer player;
    @Nullable
    private PlayerView playerView;
    private boolean tracksAnalysed;
    private boolean readyEmitted;
    private boolean audioUnsupported;
    @Nullable
    private String videoMime;
    @Nullable
    private String audioMime;

    // ---- Subtitles ------------------------------------------------------------------------------

    private final List<MediaItem.SubtitleConfiguration> subtitleConfigs = new ArrayList<>();
    private int sideLoadedSubtitleIndex = -1;

    // ---- Views ----------------------------------------------------------------------------------

    @Nullable
    private FrameLayout rootView;
    @Nullable
    private View gestureLayer;
    @Nullable
    private View controlsContainer;
    @Nullable
    private TextView titleView;
    @Nullable
    private TextView timeView;
    @Nullable
    private TextView playButton;
    @Nullable
    private TextView bigPlayButton;
    @Nullable
    private TextView speedButton;
    @Nullable
    private TextView lockFab;
    @Nullable
    private TextView hudView;
    @Nullable
    private SeekBar seekBar;
    @Nullable
    private ProgressBar loadingSpinner;
    @Nullable
    private AlertDialog activeDialog;

    // ---- Runtime state --------------------------------------------------------------------------

    private final Handler uiHandler = new Handler(Looper.getMainLooper());
    @Nullable
    private GestureDetector gestureDetector;

    private boolean locked;
    private boolean controlsVisible;
    private boolean scrubbing;
    private boolean resultSent;
    private boolean inPip;
    private boolean wasPlayingOnStop;
    private boolean landscapeOrientation = true;
    private int aspectIndex;
    private float speed = 1.0f;
    private long lastPositionMs;
    private long lastDurationMs;
    private long lastProgressEmitMs;

    private final Runnable tickRunnable = new Runnable() {
        @Override
        public void run() {
            updatePlaybackUi();
            if (!resultSent) {
                uiHandler.postDelayed(this, TICK_MS);
            }
        }
    };

    private final Runnable hideControlsRunnable = () -> setControlsVisible(false);

    private final Runnable hideHintRunnable = () -> {
        if (hudView != null) {
            hudView.setVisibility(View.GONE);
        }
    };

    // =============================================================================================
    // Lifecycle
    // =============================================================================================

    @Override
    protected void onCreate(@Nullable Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        configureWindow();

        if (!readIntentOptions(getIntent())) {
            return;
        }
        if (savedInstanceState != null) {
            long saved = savedInstanceState.getLong(STATE_POSITION_MS, -1L);
            if (saved > 0L) {
                requestedStartMs = saved;
            }
        }

        try {
            setContentView(buildContentView());
        } catch (RuntimeException e) {
            Log.e(TAG, "cannot build player UI", e);
            failStartup("رابط پلیر ساخته نشد");
            return;
        }

        installBackHandler();
        PlayerBridge.attachActivity(this);

        initializePlayer();
        prepareMediaItem(requestedStartMs, true);
        updateSpeedUi();
        updateTitleLabel();
        startUiLoop();
        updatePipParams(false);
        showControls();
    }

    @Override
    protected void onStart() {
        super.onStart();
        hideSystemBars();
        if (wasPlayingOnStop && player != null) {
            wasPlayingOnStop = false;
            player.play();
        }
    }

    @Override
    protected void onStop() {
        super.onStop();
        if (resultSent || player == null) {
            return;
        }
        if (isInPictureInPictureMode()) {
            return;
        }
        try {
            if (player.isPlaying()) {
                // Leave the screen alive (JS must still receive playerClosed on back), but do not
                // keep audio running when the app is in the background without PiP.
                wasPlayingOnStop = true;
                player.pause();
            }
        } catch (RuntimeException e) {
            Log.w(TAG, "pause on stop failed", e);
        }
    }

    @Override
    protected void onSaveInstanceState(@NonNull Bundle outState) {
        super.onSaveInstanceState(outState);
        outState.putLong(STATE_POSITION_MS, currentPositionMs());
    }

    @Override
    protected void onDestroy() {
        stopUiLoop();
        dismissActiveDialog();

        long positionMs = currentPositionMs();
        long durationMs = durationMs();

        if (playerView != null) {
            playerView.setPlayer(null);
        }
        ExoPlayer current = player;
        player = null;
        if (current != null) {
            try {
                current.removeListener(this);
                current.release();
            } catch (RuntimeException e) {
                Log.w(TAG, "release failed", e);
            }
        }
        PlayerBridge.detachActivity(this);

        if (!resultSent) {
            resultSent = true;
            PlayerBridge.emitClosed(movieId, positionMs, durationMs, audioUnsupported, false);
        }
        super.onDestroy();
    }

    // =============================================================================================
    // Window / system UI
    // =============================================================================================

    private void configureWindow() {
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        getWindow().setBackgroundDrawable(new ColorDrawable(COLOR_BG));
        getWindow().setStatusBarColor(Color.TRANSPARENT);
        getWindow().setNavigationBarColor(Color.TRANSPARENT);
        setVolumeControlStream(AudioManager.STREAM_MUSIC);

        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            WindowManager.LayoutParams attributes = getWindow().getAttributes();
            attributes.layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            getWindow().setAttributes(attributes);
        }

        // Video first: the screen starts in landscape like the web player's pseudo-landscape mode.
        setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
        hideSystemBars();
    }

    private void hideSystemBars() {
        WindowInsetsControllerCompat controller =
                WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        if (controller == null) {
            return;
        }
        controller.hide(WindowInsetsCompat.Type.systemBars());
        controller.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
    }

    private void installBackHandler() {
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (locked) {
                    showHint("برای خروج، ابتدا قفل لمس را باز کنید");
                    if (lockFab != null) {
                        lockFab.setVisibility(View.VISIBLE);
                    }
                    return;
                }
                finishPlayer("closed", null, null);
            }
        });
    }

    @Override
    public boolean onKeyDown(int keyCode, @NonNull KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_VOLUME_UP || keyCode == KeyEvent.KEYCODE_VOLUME_DOWN
                || keyCode == KeyEvent.KEYCODE_VOLUME_MUTE) {
            // STREAM_MUSIC is the volume control stream, so the system handles the key itself.
            return super.onKeyDown(keyCode, event);
        }
        if (keyCode == KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE || keyCode == KeyEvent.KEYCODE_HEADSETHOOK) {
            togglePlayPause();
            return true;
        }
        if (keyCode == KeyEvent.KEYCODE_SPACE || keyCode == KeyEvent.KEYCODE_DPAD_CENTER
                || keyCode == KeyEvent.KEYCODE_ENTER) {
            togglePlayPause();
            return true;
        }
        if (keyCode == KeyEvent.KEYCODE_DPAD_LEFT) {
            seekBy(-SEEK_STEP_MS);
            return true;
        }
        if (keyCode == KeyEvent.KEYCODE_DPAD_RIGHT) {
            seekBy(SEEK_STEP_MS);
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    // =============================================================================================
    // Intent payload
    // =============================================================================================

    /**
     * Reads the JSON payload carried by {@code intent}. Also used by {@link #onNewIntent(Intent)}
     * (the activity is {@code singleTop}), so every per-request field is reset first.
     */
    private boolean readIntentOptions(@Nullable Intent intent) {
        sources.clear();
        subtitleConfigs.clear();
        sideLoadedSubtitleIndex = -1;
        tracksAnalysed = false;
        readyEmitted = false;
        audioUnsupported = false;
        videoMime = null;
        audioMime = null;
        mediaUrl = "";
        subtitleUrl = null;
        requestedQuality = "";
        requestedStartMs = 0L;
        sourceIndex = 0;
        title = "";
        movieId = "";

        String raw = intent == null ? null : intent.getStringExtra(PlayerBridge.EXTRA_OPTIONS);
        if (raw == null || raw.trim().isEmpty()) {
            failStartup("گزینه‌های پخش دریافت نشد");
            return false;
        }

        try {
            JSONObject options = new JSONObject(raw);

            String url = trimmed(optText(options, "url"));
            String safeTitle = trimmed(optText(options, "title"));
            String safeQuality = trimmed(optText(options, "quality"));
            String safeMovieId = trimmed(optText(options, "movieId"));
            String safeSubtitle = trimmed(optText(options, "subtitleUrl"));

            title = safeTitle == null ? "" : safeTitle;
            requestedQuality = safeQuality == null ? "" : safeQuality;
            movieId = safeMovieId == null ? "" : safeMovieId;
            subtitleUrl = safeSubtitle;

            Object startValue = options.opt("startPositionSec");
            if (startValue instanceof Number) {
                double seconds = ((Number) startValue).doubleValue();
                if (!Double.isNaN(seconds) && !Double.isInfinite(seconds) && seconds > 0d) {
                    requestedStartMs = (long) Math.max(0d, seconds * 1000d);
                }
            }

            JSONArray sourceArray = options.optJSONArray("sources");
            if (sourceArray != null) {
                for (int i = 0; i < sourceArray.length(); i++) {
                    JSONObject item = sourceArray.optJSONObject(i);
                    if (item == null) {
                        continue;
                    }
                    String itemUrl = trimmed(optText(item, "url"));
                    if (itemUrl == null) {
                        continue;
                    }
                    String itemQuality = optText(item, "quality");
                    sources.add(new Source(itemQuality == null ? "" : itemQuality.trim(), itemUrl));
                }
            }

            if (url == null) {
                failStartup("لینک پخش نامعتبر است");
                return false;
            }
            mediaUrl = url;

            int existingIndex = indexOfSource(mediaUrl);
            if (existingIndex >= 0) {
                sourceIndex = existingIndex;
            } else {
                sources.add(0, new Source(requestedQuality, mediaUrl));
                sourceIndex = 0;
            }

            if (subtitleUrl != null) {
                try {
                    addSubtitleConfiguration(Uri.parse(subtitleUrl), subtitleMimeFor(subtitleUrl), "فارسی", false);
                } catch (RuntimeException e) {
                    Log.w(TAG, "ignoring invalid subtitleUrl: " + subtitleUrl, e);
                    subtitleUrl = null;
                }
            }
            return true;
        } catch (JSONException e) {
            Log.e(TAG, "malformed player options", e);
            failStartup("گزینه‌های پخش نامعتبر است");
            return false;
        }
    }

    private void failStartup(String message) {
        if (resultSent) {
            return;
        }
        resultSent = true;
        Log.w(TAG, "cannot start player: " + message);
        PlayerBridge.emitError(movieId, PlayerBridge.CODE_UNKNOWN, message);
        PlayerBridge.emitClosed(movieId, 0L, 0L, false, false);
        stopUiLoop();
        finish();
    }

    // =============================================================================================
    // Player
    // =============================================================================================

    private void initializePlayer() {
        try {
            // NextLib's factory keeps the platform decoders first and appends the
            // FFmpeg software renderers as a fallback, so hardware playback stays
            // exactly as before while AC-3/E-AC-3/DTS audio and HEVC video that the
            // device cannot decode in hardware still play. The .so files ship per ABI
            // (see the nextlib-media3ext dependency in app/build.gradle).
            RenderersFactory renderersFactory = new NextRenderersFactory(this);
            ExoPlayer created = new ExoPlayer.Builder(this, renderersFactory).build();
            player = created;
            if (playerView != null) {
                playerView.setPlayer(created);
            }
            created.addListener(this);
            // Persian text tracks win, because the site only ships Persian subtitles.
            created.setTrackSelectionParameters(created.getTrackSelectionParameters().buildUpon()
                    .setPreferredTextLanguage(SUBTITLE_LANGUAGE)
                    .build());
            created.setPlaybackSpeed(speed);
        } catch (RuntimeException e) {
            Log.e(TAG, "cannot create ExoPlayer", e);
            failWithError(PlayerBridge.CODE_CODEC, "پلیر داخلی راه‌اندازی نشد");
        }
    }

    /**
     * (Re)builds the media item and seeks to {@code startMs}. Used for the first load, quality
     * switches and subtitle changes — playback never restarts from zero.
     */
    private void prepareMediaItem(long startMs, boolean playWhenReady) {
        ExoPlayer current = player;
        if (current == null) {
            return;
        }
        try {
            current.setMediaItem(buildMediaItem(currentUrl()), Math.max(0L, startMs));
            current.setPlayWhenReady(playWhenReady);
            current.prepare();
        } catch (RuntimeException e) {
            Log.e(TAG, "prepare failed for " + currentUrl(), e);
            failWithError(PlayerBridge.CODE_UNKNOWN, "آماده‌سازی پخش ناموفق بود");
            return;
        }
        showLoading(true);
        updateTitleLabel();
        updatePlayPauseUi();
    }

    private MediaItem buildMediaItem(String url) {
        MediaItem.Builder builder = new MediaItem.Builder()
                .setUri(url)
                .setMediaMetadata(new MediaMetadata.Builder()
                        .setTitle(title.isEmpty() ? "MwriFlix" : title)
                        .build());
        if (!subtitleConfigs.isEmpty()) {
            builder.setSubtitleConfigurations(subtitleConfigs);
        }
        return builder.build();
    }

    private String currentUrl() {
        if (sourceIndex >= 0 && sourceIndex < sources.size()) {
            return sources.get(sourceIndex).url;
        }
        return mediaUrl;
    }

    private boolean switchQuality(int index) {
        if (player == null || index < 0 || index >= sources.size() || index == sourceIndex) {
            return false;
        }
        sourceIndex = index;
        long position = currentPositionMs();
        boolean wasPlaying = player.isPlaying();
        prepareMediaItem(position, wasPlaying);
        updateTitleLabel();
        showHint("کیفیت: " + currentQualityLabel());
        return true;
    }

    private void applySpeed(float value) {
        speed = Math.max(0.25f, Math.min(3.0f, value));
        if (player != null) {
            player.setPlaybackSpeed(speed);
        }
        updateSpeedUi();
        showHint("سرعت پخش: " + formatSpeed(speed));
    }

    private void updateSpeedUi() {
        if (speedButton != null) {
            speedButton.setText(formatSpeed(speed));
        }
    }

    // =============================================================================================
    // Player.Listener
    // =============================================================================================

    @Override
    public void onPlaybackStateChanged(int playbackState) {
        switch (playbackState) {
            case Player.STATE_BUFFERING:
                showLoading(true);
                break;
            case Player.STATE_READY:
                showLoading(false);
                maybeEmitReady();
                break;
            case Player.STATE_ENDED:
                showLoading(false);
                handlePlaybackEnded();
                break;
            case Player.STATE_IDLE:
            default:
                break;
        }
        updatePlayPauseUi();
    }

    @Override
    public void onIsPlayingChanged(boolean isPlaying) {
        PlayerBridge.setPlaying(isPlaying);
        updatePlayPauseUi();
        updatePipParams(isPlaying);
        if (isPlaying) {
            scheduleHideControls();
        } else if (!resultSent) {
            showControls();
        }
    }

    @Override
    public void onPlayerError(@NonNull PlaybackException error) {
        int code = error.errorCode;
        Log.e(TAG, "playback error code=" + code, error);
        failWithError(mapErrorCode(code), describePlaybackError(error));
    }

    @Override
    public void onTracksChanged(@NonNull Tracks tracks) {
        if (tracksAnalysed || resultSent) {
            return;
        }
        analyseTracks(tracks);
    }

    /**
     * Codec policy (contract §4): refuse HEVC/AV1/anything without a platform decoder up-front so
     * the user never stares at a black screen, and mute AC-3/E-AC-3/DTS audio when the video is
     * decodable but the audio is not.
     */
    private void analyseTracks(Tracks tracks) {
        String video = null;
        String audio = null;
        for (Tracks.Group group : tracks.getGroups()) {
            int type = group.getType();
            if (type == C.TRACK_TYPE_VIDEO && video == null) {
                video = firstSampleMime(group);
            } else if (type == C.TRACK_TYPE_AUDIO && audio == null) {
                audio = firstSampleMime(group);
            }
        }
        if (video == null) {
            // No video track in the timeline yet (or an audio-only file) — wait for READY.
            return;
        }
        tracksAnalysed = true;
        videoMime = video;
        audioMime = audio;

        if (!hasPlatformDecoder(video) && !isFfmpegDecodable(video)) {
            failWithError(PlayerBridge.CODE_CODEC,
                    "کدک ویدیوی «" + video + "» در این دستگاه پشتیبانی نمی‌شود");
            return;
        }

        if (audio != null && isRiskyAudioMimeType(audio) && !hasPlatformDecoder(audio) && !isFfmpegDecodable(audio)) {
            audioUnsupported = true;
            if (player != null) {
                player.setVolume(0f);
            }
            Log.w(TAG, "audio codec " + audio + " has no platform or FFmpeg decoder: playing muted");
            showHint("صدای این فایل پشتیبانی نمی‌شود؛ پخش بی‌صدا ادامه می‌یابد");
        }

        maybeEmitReady();
    }

    private void maybeEmitReady() {
        if (readyEmitted || resultSent || player == null) {
            return;
        }
        if (!tracksAnalysed && player.getPlaybackState() != Player.STATE_READY) {
            return;
        }
        readyEmitted = true;
        PlayerBridge.emitReady(movieId, audioUnsupported, videoMime, audioMime);
    }

    @Nullable
    private static String firstSampleMime(Tracks.Group group) {
        for (int i = 0; i < group.length; i++) {
            Format format = group.getTrackFormat(i);
            if (format != null && format.sampleMimeType != null) {
                return format.sampleMimeType;
            }
        }
        return null;
    }

    /**
     * True when the bundled FFmpeg extension can decode this mime type even though the
     * device has no hardware decoder for it. NextLib's factory appends those software
     * renderers (libavcodec per ABI), so refusing the file here would block a file that
     * actually plays.
     */
    private static boolean isFfmpegDecodable(@Nullable String mimeType) {
        if (mimeType == null || mimeType.isEmpty()) {
            return false;
        }
        for (String supported : FFMPEG_DECODED_MIME_TYPES) {
            if (supported.equalsIgnoreCase(mimeType)) {
                return true;
            }
        }
        return false;
    }

    private static boolean hasPlatformDecoder(@Nullable String mimeType) {
        if (mimeType == null || mimeType.isEmpty()) {
            return true;
        }
        try {
            MediaCodecList codecList = new MediaCodecList(MediaCodecList.REGULAR_CODECS);
            for (MediaCodecInfo info : codecList.getCodecInfos()) {
                if (info == null || info.isEncoder()) {
                    continue;
                }
                String[] supportedTypes = info.getSupportedTypes();
                if (supportedTypes == null) {
                    continue;
                }
                for (String supported : supportedTypes) {
                    if (supported != null && supported.equalsIgnoreCase(mimeType)) {
                        return true;
                    }
                }
            }
            return false;
        } catch (RuntimeException e) {
            // Fail open: let ExoPlayer surface the real failure instead of guessing.
            Log.w(TAG, "MediaCodecList probe failed for " + mimeType, e);
            return true;
        }
    }

    private static boolean isRiskyAudioMimeType(String mimeType) {
        for (String risky : RISKY_AUDIO_MIME_TYPES) {
            if (risky.equalsIgnoreCase(mimeType)) {
                return true;
            }
        }
        return false;
    }

    private void handlePlaybackEnded() {
        if (resultSent) {
            return;
        }
        PlayerBridge.setPlaying(false);
        finishPlayer("ended", null, null);
    }

    private void failWithError(String code, String message) {
        if (resultSent) {
            return;
        }
        Log.w(TAG, "player failure " + code + ": " + message);
        finishPlayer("error", code, message);
    }

    /**
     * Single exit point. Emits {@code playerEnded} (terminal state only), {@code playerError}
     * (failures only) and always {@code playerClosed}, then closes the screen.
     */
    private void finishPlayer(String reason, @Nullable String errorCode, @Nullable String errorMessage) {
        if (resultSent) {
            return;
        }
        resultSent = true;

        long positionMs = currentPositionMs();
        long durationMs = durationMs();
        boolean isEnded = "ended".equals(reason);

        PlayerBridge.setPlaying(false);
        if (isEnded) {
            PlayerBridge.emitEnded(movieId);
        }
        if (errorCode != null) {
            PlayerBridge.emitError(movieId, errorCode, errorMessage);
        }
        PlayerBridge.emitClosed(movieId, positionMs, durationMs, audioUnsupported, isEnded);

        stopUiLoop();
        ExoPlayer current = player;
        if (current != null) {
            try {
                current.setPlayWhenReady(false);
                current.pause();
            } catch (RuntimeException e) {
                Log.w(TAG, "pause on finish failed", e);
            }
        }
        dismissActiveDialog();
        finish();
    }

    // =============================================================================================
    // Commands from the Capacitor bridge
    // =============================================================================================

    void closeFromBridge() {
        runOnUiThread(() -> finishPlayer("closed", null, null));
    }

    void setSpeedFromBridge(float value) {
        runOnUiThread(() -> applySpeed(value));
    }

    // =============================================================================================
    // Playback helpers
    // =============================================================================================

    private void togglePlayPause() {
        ExoPlayer current = player;
        if (current == null || resultSent) {
            return;
        }
        try {
            if (current.isPlaying()) {
                current.pause();
            } else {
                if (current.getPlaybackState() == Player.STATE_ENDED) {
                    current.seekTo(0L);
                }
                current.play();
            }
        } catch (RuntimeException e) {
            Log.w(TAG, "togglePlayPause failed", e);
        }
        showControls();
        updatePlayPauseUi();
    }

    private void seekBy(long deltaMs) {
        ExoPlayer current = player;
        if (current == null) {
            return;
        }
        long duration = durationMs();
        long target = Math.max(0L, currentPositionMs() + deltaMs);
        if (duration > 0L) {
            target = Math.min(target, duration);
        }
        current.seekTo(target);
        showHint(deltaMs < 0L ? "۱۰ ثانیه عقب" : "۱۰ ثانیه جلو");
        updatePlaybackUi();
    }

    private long currentPositionMs() {
        ExoPlayer current = player;
        if (current == null) {
            return lastPositionMs;
        }
        try {
            long position = current.getCurrentPosition();
            if (position >= 0L) {
                lastPositionMs = position;
                return position;
            }
        } catch (RuntimeException e) {
            Log.w(TAG, "getCurrentPosition failed", e);
        }
        return lastPositionMs;
    }

    private long durationMs() {
        ExoPlayer current = player;
        if (current == null) {
            return lastDurationMs;
        }
        try {
            long duration = current.getDuration();
            if (duration != C.TIME_UNSET && duration > 0L) {
                lastDurationMs = duration;
                return duration;
            }
        } catch (RuntimeException e) {
            Log.w(TAG, "getDuration failed", e);
        }
        return lastDurationMs;
    }

    private void updatePlaybackUi() {
        ExoPlayer current = player;
        long position = currentPositionMs();
        long duration = durationMs();

        SeekBar bar = seekBar;
        if (bar != null && !scrubbing && duration > 0L) {
            int progress = (int) Math.max(0L, Math.min(SEEK_MAX,
                    Math.round(position * (double) SEEK_MAX / duration)));
            bar.setProgress(progress);

            long buffered = position;
            if (current != null) {
                try {
                    buffered = Math.max(position, current.getBufferedPosition());
                } catch (RuntimeException e) {
                    Log.w(TAG, "getBufferedPosition failed", e);
                }
            }
            int secondary = (int) Math.max(0L, Math.min(SEEK_MAX,
                    Math.round(buffered * (double) SEEK_MAX / duration)));
            bar.setSecondaryProgress(Math.max(progress, secondary));
            updateTimeLabel(position, duration);
        } else if (!scrubbing) {
            updateTimeLabel(position, duration);
        }
        updatePlayPauseUi();

        long now = SystemClock.elapsedRealtime();
        if (now - lastProgressEmitMs >= PROGRESS_EMIT_MS) {
            lastProgressEmitMs = now;
            PlayerBridge.emitProgress(movieId, position, duration);
        }
        PlayerBridge.setPlaying(current != null && current.isPlaying());
    }

    private void updateTimeLabel(long positionMs, long durationMs) {
        if (timeView != null) {
            timeView.setText(formatTime(positionMs) + " / " + formatTime(durationMs));
        }
    }

    private void updatePlayPauseUi() {
        boolean playing = player != null && player.isPlaying();
        String glyph = playing ? "❚❚" : "▶";
        if (playButton != null) {
            playButton.setText(glyph);
        }
        if (bigPlayButton != null) {
            boolean show = !playing && !locked && controlsVisible && !resultSent;
            bigPlayButton.setVisibility(show ? View.VISIBLE : View.GONE);
            bigPlayButton.setText("▶");
        }
    }

    private void showLoading(boolean visible) {
        ProgressBar spinner = loadingSpinner;
        if (spinner == null) {
            return;
        }
        boolean show = visible && !resultSent && !inPip;
        spinner.setVisibility(show ? View.VISIBLE : View.GONE);
    }

    // =============================================================================================
    // Controls visibility / hints
    // =============================================================================================

    private void showControls() {
        setControlsVisible(true);
    }

    private void toggleControls() {
        if (locked) {
            return;
        }
        if (controlsVisible) {
            setControlsVisible(false);
        } else {
            showControls();
        }
    }

    private void setControlsVisible(boolean visible) {
        controlsVisible = visible && !locked;
        if (controlsContainer != null) {
            controlsContainer.setVisibility(controlsVisible ? View.VISIBLE : View.GONE);
        }
        if (!controlsVisible && bigPlayButton != null) {
            bigPlayButton.setVisibility(View.GONE);
        }
        uiHandler.removeCallbacks(hideControlsRunnable);
        if (controlsVisible && !resultSent) {
            uiHandler.postDelayed(hideControlsRunnable, CONTROLS_HIDE_MS);
        }
        updatePlayPauseUi();
    }

    private void scheduleHideControls() {
        uiHandler.removeCallbacks(hideControlsRunnable);
        if (controlsVisible && !resultSent) {
            uiHandler.postDelayed(hideControlsRunnable, CONTROLS_HIDE_MS);
        }
    }

    private void showHint(String message) {
        TextView hud = hudView;
        if (hud == null) {
            return;
        }
        hud.setText(message);
        hud.setVisibility(View.VISIBLE);
        uiHandler.removeCallbacks(hideHintRunnable);
        uiHandler.postDelayed(hideHintRunnable, HINT_HIDE_MS);
    }

    private void startUiLoop() {
        uiHandler.removeCallbacks(tickRunnable);
        uiHandler.post(tickRunnable);
    }

    private void stopUiLoop() {
        uiHandler.removeCallbacks(tickRunnable);
        uiHandler.removeCallbacks(hideControlsRunnable);
        uiHandler.removeCallbacks(hideHintRunnable);
        if (hudView != null) {
            hudView.setVisibility(View.GONE);
        }
    }

    // =============================================================================================
    // View construction
    // =============================================================================================

    private View buildContentView() {
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(COLOR_BG);
        root.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        root.setKeepScreenOn(true);
        rootView = root;

        PlayerView view = new PlayerView(this);
        view.setUseController(false);
        view.setBackgroundColor(Color.BLACK);
        view.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_FIT);
        view.setKeepContentOnPlayerReset(true);
        playerView = view;
        root.addView(view, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        View gestures = new View(this);
        gestures.setBackgroundColor(Color.TRANSPARENT);
        gestures.setClickable(true);
        gestures.setOnTouchListener((v, event) -> onGestureTouch(event));
        gestureLayer = gestures;
        root.addView(gestures, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        ProgressBar spinner = new ProgressBar(this, null, android.R.attr.progressBarStyle);
        spinner.setVisibility(View.GONE);
        try {
            if (spinner.getIndeterminateDrawable() != null) {
                spinner.getIndeterminateDrawable().setColorFilter(COLOR_GOLD, PorterDuff.Mode.SRC_IN);
            }
        } catch (RuntimeException e) {
            Log.w(TAG, "spinner tint failed", e);
        }
        loadingSpinner = spinner;
        root.addView(spinner, new FrameLayout.LayoutParams(dp(48), dp(48), Gravity.CENTER));

        TextView hud = new TextView(this);
        hud.setTextColor(Color.WHITE);
        hud.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f);
        hud.setGravity(Gravity.CENTER);
        hud.setPadding(dp(18), dp(10), dp(18), dp(10));
        hud.setBackground(roundedBackground(0xCC000000, 22f));
        hud.setVisibility(View.GONE);
        hudView = hud;
        FrameLayout.LayoutParams hudParams = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
        hudParams.bottomMargin = dp(150);
        root.addView(hud, hudParams);

        FrameLayout controls = new FrameLayout(this);
        controls.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        controlsContainer = controls;
        root.addView(controls, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        controls.addView(buildTopBar(), topParams());
        controls.addView(buildBottomBar(), bottomParams());

        TextView bigPlay = actionButton("▶");
        bigPlay.setTextSize(TypedValue.COMPLEX_UNIT_SP, 26f);
        bigPlay.setTextColor(COLOR_TEXT);
        bigPlay.setBackground(roundedBackground(0x99000000, 40f));
        bigPlay.setOnClickListener(v -> togglePlayPause());
        bigPlayButton = bigPlay;
        controls.addView(bigPlay, new FrameLayout.LayoutParams(dp(78), dp(78), Gravity.CENTER));

        TextView unlock = actionButton("باز کردن قفل");
        unlock.setVisibility(View.GONE);
        unlock.setOnClickListener(v -> toggleLock());
        lockFab = unlock;
        FrameLayout.LayoutParams lockParams = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT, dp(38),
                Gravity.TOP | Gravity.CENTER_HORIZONTAL);
        lockParams.topMargin = dp(16);
        root.addView(unlock, lockParams);

        gestureDetector = new GestureDetector(this, new GestureListener());

        return root;
    }

    private FrameLayout.LayoutParams topParams() {
        return new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.TOP);
    }

    private FrameLayout.LayoutParams bottomParams() {
        return new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM);
    }

    private View buildTopBar() {
        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        bar.setPadding(dp(10), dp(8), dp(10), dp(8));
        bar.setBackground(roundedBackground(COLOR_PANEL, 0f));

        TextView close = actionButton("✕");
        close.setContentDescription("بستن پلیر");
        close.setOnClickListener(v -> {
            showControls();
            finishPlayer("closed", null, null);
        });
        bar.addView(close, new LinearLayout.LayoutParams(dp(40), dp(40)));

        TextView titleLabel = new TextView(this);
        titleLabel.setTextColor(COLOR_TEXT);
        titleLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        titleLabel.setSingleLine(true);
        titleLabel.setEllipsize(android.text.TextUtils.TruncateAt.END);
        titleLabel.setPadding(dp(10), 0, dp(10), 0);
        titleView = titleLabel;
        LinearLayout.LayoutParams titleParams =
                new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
        bar.addView(titleLabel, titleParams);

        TextView speedChip = actionButton(formatSpeed(speed));
        speedChip.setTextColor(COLOR_GOLD);
        speedChip.setContentDescription("سرعت پخش");
        speedChip.setOnClickListener(v -> {
            showControls();
            showSpeedDialog();
        });
        speedButton = speedChip;
        bar.addView(speedChip, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, dp(36)));

        TextView subtitleChip = actionButton("زیرنویس");
        subtitleChip.setOnClickListener(v -> {
            showControls();
            showSubtitleDialog();
        });
        bar.addView(subtitleChip, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, dp(36)));

        TextView moreChip = actionButton("⋮");
        moreChip.setContentDescription("گزینه‌های بیشتر");
        moreChip.setOnClickListener(v -> {
            showControls();
            showMoreDialog();
        });
        bar.addView(moreChip, new LinearLayout.LayoutParams(dp(40), dp(36)));

        return bar;
    }

    private View buildBottomBar() {
        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.VERTICAL);
        bar.setPadding(dp(14), dp(10), dp(14), dp(12));
        bar.setBackground(roundedBackground(COLOR_PANEL, 0f));
        // Seek maths is always left-to-right, even in an RTL layout.
        bar.setLayoutDirection(View.LAYOUT_DIRECTION_LTR);

        LinearLayout seekRow = new LinearLayout(this);
        seekRow.setOrientation(LinearLayout.HORIZONTAL);
        seekRow.setGravity(Gravity.CENTER_VERTICAL);
        seekRow.setLayoutDirection(View.LAYOUT_DIRECTION_LTR);

        SeekBar bar2 = new SeekBar(this);
        bar2.setMax(SEEK_MAX);
        bar2.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override
            public void onProgressChanged(SeekBar seekBar, int progress, boolean fromUser) {
                if (fromUser) {
                    long duration = durationMs();
                    updateTimeLabel(progressToPosition(progress, duration), duration);
                }
            }

            @Override
            public void onStartTrackingTouch(SeekBar seekBar) {
                scrubbing = true;
                uiHandler.removeCallbacks(hideControlsRunnable);
            }

            @Override
            public void onStopTrackingTouch(SeekBar seekBar) {
                scrubbing = false;
                ExoPlayer current = player;
                long duration = durationMs();
                if (current != null && duration > 0L) {
                    current.seekTo(progressToPosition(seekBar.getProgress(), duration));
                }
                scheduleHideControls();
                updatePlaybackUi();
            }
        });
        seekBar = bar2;
        seekRow.addView(bar2, new LinearLayout.LayoutParams(0, dp(38), 1f));

        TextView time = new TextView(this);
        time.setTextColor(COLOR_TEXT_DIM);
        time.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        time.setGravity(Gravity.CENTER);
        time.setMinWidth(dp(104));
        time.setPadding(dp(10), 0, dp(6), 0);
        time.setText(formatTime(0L) + " / " + formatTime(0L));
        timeView = time;
        seekRow.addView(time, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        bar.addView(seekRow, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        LinearLayout transport = new LinearLayout(this);
        transport.setOrientation(LinearLayout.HORIZONTAL);
        transport.setGravity(Gravity.CENTER);
        transport.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        transport.setPadding(0, dp(8), 0, 0);

        TextView rewind = actionButton("−۱۰");
        rewind.setContentDescription("۱۰ ثانیه عقب");
        rewind.setOnClickListener(v -> {
            seekBy(-SEEK_STEP_MS);
            showControls();
        });
        transport.addView(rewind, new LinearLayout.LayoutParams(dp(72), dp(44)));

        TextView play = actionButton("▶");
        play.setTextColor(Color.WHITE);
        play.setBackground(roundedBackground(COLOR_ACCENT, 22f));
        play.setOnClickListener(v -> togglePlayPause());
        playButton = play;
        LinearLayout.LayoutParams playParams = new LinearLayout.LayoutParams(dp(80), dp(44));
        playParams.leftMargin = dp(18);
        playParams.rightMargin = dp(18);
        transport.addView(play, playParams);

        TextView forward = actionButton("+۱۰");
        forward.setContentDescription("۱۰ ثانیه جلو");
        forward.setOnClickListener(v -> {
            seekBy(SEEK_STEP_MS);
            showControls();
        });
        transport.addView(forward, new LinearLayout.LayoutParams(dp(72), dp(44)));

        bar.addView(transport, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        return bar;
    }

    private TextView actionButton(String label) {
        TextView view = new TextView(this);
        view.setText(label);
        view.setTextColor(COLOR_TEXT);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        view.setGravity(Gravity.CENTER);
        view.setPadding(dp(12), dp(6), dp(12), dp(6));
        view.setBackground(roundedBackground(0x33FFFFFF, 16f));
        view.setClickable(true);
        view.setFocusable(true);
        return view;
    }

    private GradientDrawable roundedBackground(int color, float radiusDp) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(color);
        drawable.setCornerRadius(dp((int) radiusDp));
        return drawable;
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private long progressToPosition(int progress, long duration) {
        if (duration <= 0L) {
            return 0L;
        }
        return Math.round(duration * (progress / (double) SEEK_MAX));
    }

    // =============================================================================================
    // Touch gestures
    // =============================================================================================

    private boolean onGestureTouch(MotionEvent event) {
        if (locked) {
            // Locked: swallow every gesture so a pocket-touch cannot seek or close the player.
            return true;
        }
        GestureDetector detector = gestureDetector;
        if (detector == null) {
            return false;
        }
        return detector.onTouchEvent(event);
    }

    private final class GestureListener extends GestureDetector.SimpleOnGestureListener {
        @Override
        public boolean onDown(@NonNull MotionEvent event) {
            return true;
        }

        @Override
        public boolean onSingleTapConfirmed(@NonNull MotionEvent event) {
            toggleControls();
            return true;
        }

        @Override
        public boolean onDoubleTap(@NonNull MotionEvent event) {
            if (locked) {
                return true;
            }
            float width = rootView == null ? 1f : Math.max(1f, rootView.getWidth());
            float x = event.getX();
            if (x < width * 0.42f) {
                seekBy(-SEEK_STEP_MS);
            } else if (x > width * 0.58f) {
                seekBy(SEEK_STEP_MS);
            } else {
                togglePlayPause();
            }
            showControls();
            return true;
        }

        @Override
        public void onLongPress(@NonNull MotionEvent event) {
            toggleLock();
        }
    }

    // =============================================================================================
    // Feature actions
    // =============================================================================================

    private void toggleLock() {
        locked = !locked;
        if (lockFab != null) {
            lockFab.setVisibility(locked ? View.VISIBLE : View.GONE);
        }
        if (locked) {
            setControlsVisible(false);
            showHint("قفل لمس فعال شد");
        } else {
            showControls();
            showHint("قفل لمس غیرفعال شد");
        }
        updatePipParams(player != null && player.isPlaying());
    }

    private void cycleAspect() {
        aspectIndex = (aspectIndex + 1) % ASPECT_MODES.length;
        if (playerView != null) {
            playerView.setResizeMode(ASPECT_MODES[aspectIndex]);
        }
        showHint("تناسب تصویر: " + ASPECT_LABELS[aspectIndex]);
    }

    private void toggleOrientation() {
        landscapeOrientation = !landscapeOrientation;
        setRequestedOrientation(landscapeOrientation
                ? ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                : ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT);
        showHint(landscapeOrientation ? "چرخش افقی" : "چرخش عمودی");
    }

    private void enterPip() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            showHint("تصویر در تصویر در این نسخه اندروید پشتیبانی نمی‌شود");
            return;
        }
        if (resultSent || isFinishing()) {
            return;
        }
        try {
            PictureInPictureParams.Builder builder =
                    new PictureInPictureParams.Builder().setAspectRatio(PIP_ASPECT_RATIO);
            boolean entered = enterPictureInPictureMode(builder.build());
            if (!entered) {
                showHint("ورود به حالت تصویر در تصویر ممکن نشد");
            }
        } catch (RuntimeException e) {
            Log.w(TAG, "enterPip failed", e);
            showHint("حالت تصویر در تصویر در دسترس نیست");
        }
    }

    /**
     * Keeps the PiP window parameters ready and — on Android 12+ — lets the system auto-enter PiP
     * when the user leaves, but only while playback is actually running.
     */
    private void updatePipParams(boolean playingNow) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        try {
            PictureInPictureParams.Builder builder = new PictureInPictureParams.Builder();
            builder.setAspectRatio(PIP_ASPECT_RATIO);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                builder.setAutoEnterEnabled(playingNow && !locked && !resultSent && !isFinishing());
            }
            setPictureInPictureParams(builder.build());
        } catch (RuntimeException e) {
            Log.w(TAG, "updatePipParams failed", e);
        }
    }

    @Override
    protected void onUserLeaveHint() {
        super.onUserLeaveHint();
        if (resultSent || player == null || !player.isPlaying()) {
            return;
        }
        // Android 12+ auto-enters PiP (see updatePipParams); older releases need the manual call.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                && Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            enterPip();
        }
    }

    @Override
    public void onPictureInPictureModeChanged(boolean isInPictureInPictureMode,
                                              @NonNull Configuration newConfig) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig);
        inPip = isInPictureInPictureMode;
        if (inPip) {
            setControlsVisible(false);
            showLoading(false);
        } else {
            hideSystemBars();
            showControls();
        }
    }

    // =============================================================================================
    // Dialogs
    // =============================================================================================

    private void showSpeedDialog() {
        final String[] labels = SPEED_LABELS.clone();
        showListDialog("سرعت پخش", labels, (dialog, which) -> {
            if (which >= 0 && which < SPEEDS.length) {
                applySpeed(SPEEDS[which]);
            }
        });
    }

    private void showMoreDialog() {
        final List<String> labels = new ArrayList<>();
        final List<Runnable> actions = new ArrayList<>();

        labels.add("تناسب تصویر: " + ASPECT_LABELS[aspectIndex]);
        actions.add(this::cycleAspect);

        if (sources.size() > 1) {
            labels.add("کیفیت: " + currentQualityLabel());
            actions.add(this::showQualityDialog);
        }

        labels.add("چرخش صفحه");
        actions.add(this::toggleOrientation);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            labels.add("تصویر در تصویر (PiP)");
            actions.add(this::enterPip);
        }

        labels.add(locked ? "باز کردن قفل لمس" : "قفل لمس");
        actions.add(this::toggleLock);

        showListDialog("گزینه‌های بیشتر", labels.toArray(new String[0]), (dialog, which) -> {
            if (which >= 0 && which < actions.size()) {
                actions.get(which).run();
            }
        });
    }

    private void showQualityDialog() {
        if (sources.size() <= 1) {
            showHint("کیفیت دیگری موجود نیست");
            return;
        }
        String[] labels = new String[sources.size()];
        for (int i = 0; i < sources.size(); i++) {
            String quality = sources.get(i).quality;
            labels[i] = (quality == null || quality.isEmpty())
                    ? "کیفیت " + toPersianDigits(String.valueOf(i + 1))
                    : quality;
        }
        showListDialog("انتخاب کیفیت", labels, (dialog, which) -> switchQuality(which));
    }

    private void showSubtitleDialog() {
        final List<String> labels = new ArrayList<>();
        labels.add("بدون زیرنویس");

        final List<Tracks.Group> textGroups = new ArrayList<>();
        final List<Integer> textIndices = new ArrayList<>();

        Tracks currentTracks = player == null ? null : player.getCurrentTracks();
        if (currentTracks != null) {
            for (Tracks.Group group : currentTracks.getGroups()) {
                if (group.getType() != C.TRACK_TYPE_TEXT) {
                    continue;
                }
                for (int i = 0; i < group.length; i++) {
                    labels.add(describeTextTrack(group.getTrackFormat(i)));
                    textGroups.add(group);
                    textIndices.add(i);
                }
            }
        }
        labels.add("افزودن فایل زیرنویس (srt/vtt)");
        final int addIndex = labels.size() - 1;

        showListDialog("زیرنویس", labels.toArray(new String[0]), (dialog, which) -> {
            if (which == 0) {
                disableTextTracks();
                showHint("زیرنویس خاموش شد");
            } else if (which == addIndex) {
                pickSubtitleFile();
            } else {
                int index = which - 1;
                if (index >= 0 && index < textGroups.size()) {
                    selectTextTrack(textGroups.get(index), textIndices.get(index));
                }
            }
        });
    }

    private void showListDialog(String dialogTitle, String[] items, DialogInterface.OnClickListener listener) {
        dismissActiveDialog();
        AlertDialog.Builder builder = new AlertDialog.Builder(this);
        builder.setTitle(dialogTitle);
        builder.setItems(items, listener);
        AlertDialog dialog = builder.create();
        dialog.setOnDismissListener(d -> {
            activeDialog = null;
            if (!resultSent) {
                showControls();
            }
        });
        activeDialog = dialog;
        dialog.show();
        try {
            if (dialog.getWindow() != null) {
                dialog.getWindow().getDecorView().setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
            }
        } catch (RuntimeException e) {
            Log.w(TAG, "dialog RTL setup failed", e);
        }
    }

    private void dismissActiveDialog() {
        AlertDialog dialog = activeDialog;
        activeDialog = null;
        if (dialog == null || !dialog.isShowing()) {
            return;
        }
        try {
            dialog.dismiss();
        } catch (RuntimeException e) {
            Log.w(TAG, "dialog dismiss failed", e);
        }
    }

    // =============================================================================================
    // Subtitle handling
    // =============================================================================================

    private void disableTextTracks() {
        ExoPlayer current = player;
        if (current == null) {
            return;
        }
        try {
            TrackSelectionParameters parameters = current.getTrackSelectionParameters().buildUpon()
                    .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
                    .build();
            current.setTrackSelectionParameters(parameters);
        } catch (RuntimeException e) {
            Log.w(TAG, "disableTextTracks failed", e);
        }
    }

    private void selectTextTrack(Tracks.Group group, int trackIndex) {
        ExoPlayer current = player;
        if (current == null) {
            return;
        }
        try {
            TrackSelectionOverride override =
                    new TrackSelectionOverride(group.getMediaTrackGroup(), trackIndex);
            TrackSelectionParameters parameters = current.getTrackSelectionParameters().buildUpon()
                    .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false)
                    .setOverrideForType(override)
                    .build();
            current.setTrackSelectionParameters(parameters);
            showHint("زیرنویس انتخاب شد");
        } catch (RuntimeException e) {
            Log.w(TAG, "selectTextTrack failed", e);
            showHint("انتخاب زیرنویس ممکن نشد");
        }
    }

    private String describeTextTrack(@Nullable Format format) {
        if (format == null) {
            return "زیرنویس";
        }
        String label = format.label == null ? "" : format.label.trim();
        if (label.isEmpty()) {
            label = languageLabel(format.language);
        }
        return label.isEmpty() ? "زیرنویس" : "زیرنویس: " + label;
    }

    private String languageLabel(@Nullable String language) {
        if (language == null || language.isEmpty()) {
            return "";
        }
        String code = language.toLowerCase(Locale.US);
        if (code.startsWith("fa") || code.equals("per") || code.equals("fas")) {
            return "فارسی";
        }
        if (code.startsWith("en")) {
            return "انگلیسی";
        }
        if (code.startsWith("ar")) {
            return "عربی";
        }
        return language;
    }

    private void addSubtitleConfiguration(Uri uri, String mimeType, String label, boolean rebuild) {
        MediaItem.SubtitleConfiguration configuration;
        try {
            configuration = new MediaItem.SubtitleConfiguration.Builder(uri)
                    .setMimeType(mimeType)
                    .setLanguage(SUBTITLE_LANGUAGE)
                    .setLabel(label)
                    .setSelectionFlags(C.SELECTION_FLAG_DEFAULT)
                    .build();
        } catch (RuntimeException e) {
            Log.w(TAG, "cannot build subtitle configuration for " + uri, e);
            showHint("افزودن زیرنویس ممکن نشد");
            return;
        }
        subtitleConfigs.add(configuration);
        if (rebuild && player != null) {
            long position = currentPositionMs();
            boolean wasPlaying = player.isPlaying();
            prepareMediaItem(position, wasPlaying);
        }
    }

    private String subtitleMimeFor(String url) {
        String lower = url.toLowerCase(Locale.US);
        int query = lower.indexOf('?');
        if (query >= 0) {
            lower = lower.substring(0, query);
        }
        if (lower.endsWith(".vtt")) {
            return MimeTypes.TEXT_VTT;
        }
        if (lower.endsWith(".ass") || lower.endsWith(".ssa")) {
            // Media3 also parses SSA/ASS; the SRT parser would choke on it.
            return MimeTypes.TEXT_SSA;
        }
        return MimeTypes.APPLICATION_SUBRIP;
    }

    private void pickSubtitleFile() {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        try {
            startActivityForResult(intent, REQ_PICK_SUBTITLE);
        } catch (ActivityNotFoundException e) {
            Log.w(TAG, "no document picker on this device", e);
            showHint("برنامه انتخاب فایل یافت نشد");
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, @Nullable Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQ_PICK_SUBTITLE) {
            return;
        }
        if (resultCode != RESULT_OK || data == null || data.getData() == null) {
            return;
        }
        sideloadSubtitle(data.getData());
    }

    private void sideloadSubtitle(Uri source) {
        InputStream input = null;
        try {
            input = getContentResolver().openInputStream(source);
            if (input == null) {
                showHint("خواندن فایل زیرنویس ممکن نشد");
                return;
            }
            ByteArrayOutputStream buffer = new ByteArrayOutputStream();
            byte[] chunk = new byte[8192];
            int read;
            while ((read = input.read(chunk)) > 0) {
                buffer.write(chunk, 0, read);
            }
            byte[] bytes = buffer.toByteArray();
            if (bytes.length == 0) {
                showHint("فایل زیرنویس خالی است");
                return;
            }

            int headerLength = Math.min(bytes.length, 2048);
            String header = new String(bytes, 0, headerLength, StandardCharsets.UTF_8)
                    .replace("\uFEFF", "")
                    .trim();
            boolean isVtt = header.toUpperCase(Locale.US).startsWith("WEBVTT");
            String extension = isVtt ? ".vtt" : ".srt";

            File target = new File(getCacheDir(), "mwri_player_subtitle" + extension);
            FileOutputStream output = new FileOutputStream(target, false);
            try {
                output.write(bytes);
                output.flush();
            } finally {
                closeQuietly(output);
            }

            // Replace a previously side-loaded file instead of stacking duplicates.
            if (sideLoadedSubtitleIndex >= 0 && sideLoadedSubtitleIndex < subtitleConfigs.size()) {
                subtitleConfigs.remove(sideLoadedSubtitleIndex);
                sideLoadedSubtitleIndex = -1;
            }
            addSubtitleConfiguration(Uri.fromFile(target),
                    isVtt ? MimeTypes.TEXT_VTT : MimeTypes.APPLICATION_SUBRIP,
                    isVtt ? "زیرنویس (VTT)" : "زیرنویس (SRT)", true);
            sideLoadedSubtitleIndex = subtitleConfigs.size() - 1;
            showHint(isVtt ? "زیرنویس VTT بارگذاری شد" : "زیرنویس SRT بارگذاری شد");
        } catch (IOException | RuntimeException e) {
            Log.w(TAG, "sideloadSubtitle failed", e);
            showHint("بارگذاری زیرنویس ناموفق بود");
        } finally {
            closeQuietly(input);
        }
    }

    private static void closeQuietly(@Nullable Closeable closeable) {
        if (closeable == null) {
            return;
        }
        try {
            closeable.close();
        } catch (IOException e) {
            Log.w(TAG, "closing stream failed", e);
        }
    }

    // =============================================================================================
    // Labels / formatting
    // =============================================================================================

    private void updateTitleLabel() {
        TextView view = titleView;
        if (view == null) {
            return;
        }
        String base = title.isEmpty() ? "MwriFlix" : title;
        String quality = currentQualityLabel();
        view.setText(quality.isEmpty() ? base : base + " • " + quality);
    }

    private String currentQualityLabel() {
        if (sourceIndex >= 0 && sourceIndex < sources.size()) {
            String quality = sources.get(sourceIndex).quality;
            return quality == null ? "" : quality;
        }
        return requestedQuality;
    }

    private String formatSpeed(float value) {
        String text;
        if (Math.abs(value - Math.round(value)) < 0.001f) {
            text = String.valueOf((int) Math.round(value));
        } else {
            text = String.valueOf(value);
        }
        return toPersianDigits(text) + "×";
    }

    private String formatTime(long millis) {
        long totalSeconds = Math.max(0L, millis) / 1000L;
        long hours = totalSeconds / 3600L;
        long minutes = (totalSeconds % 3600L) / 60L;
        long seconds = totalSeconds % 60L;
        String text = hours > 0L
                ? String.format(Locale.US, "%d:%02d:%02d", hours, minutes, seconds)
                : String.format(Locale.US, "%02d:%02d", minutes, seconds);
        return toPersianDigits(text);
    }

    private static String toPersianDigits(String input) {
        if (input == null || input.isEmpty()) {
            return "";
        }
        char[] chars = input.toCharArray();
        for (int i = 0; i < chars.length; i++) {
            char c = chars[i];
            if (c >= '0' && c <= '9') {
                chars[i] = (char) ('۰' + (c - '0'));
            }
        }
        return new String(chars);
    }

    // =============================================================================================
    // Error mapping (contract §4: NETWORK / CODEC / UNKNOWN)
    // =============================================================================================

    private static String mapErrorCode(int errorCode) {
        // PlaybackException ranges: 2xxx = IO (network/HTTP/file), 3xxx = parsing (container),
        // 4xxx = decoding, 5xxx = audio sink. Ranges are used instead of a long constant list so
        // the mapping also covers newer error codes added by later Media3 releases.
        if (errorCode >= 2000 && errorCode < 3000) {
            return PlayerBridge.CODE_NETWORK;
        }
        if (errorCode >= 4000 && errorCode < 6000) {
            return PlayerBridge.CODE_CODEC;
        }
        return PlayerBridge.CODE_UNKNOWN;
    }

    private static String describePlaybackError(PlaybackException error) {
        int code = error.errorCode;
        String base;
        switch (code) {
            case PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS:
                base = "پاسخ نامعتبر از سرور پخش";
                break;
            case PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED:
            case PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT:
                base = "اتصال به سرور پخش برقرار نشد";
                break;
            case PlaybackException.ERROR_CODE_IO_FILE_NOT_FOUND:
                base = "فایل پخش یافت نشد";
                break;
            case PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED:
                base = "کدک این فایل در این دستگاه پشتیبانی نمی‌شود";
                break;
            default:
                base = "پخش این فایل ممکن نشد";
                break;
        }
        return base + " (کد " + toPersianDigits(String.valueOf(code)) + ")";
    }

    // =============================================================================================
    // Small helpers
    // =============================================================================================

    private int indexOfSource(String url) {
        for (int i = 0; i < sources.size(); i++) {
            if (sources.get(i).url.equals(url)) {
                return i;
            }
        }
        return -1;
    }

    @Nullable
    private static String optText(@Nullable JSONObject source, String key) {
        if (source == null) {
            return null;
        }
        Object value = source.opt(key);
        return value instanceof String ? (String) value : null;
    }

    @Nullable
    private static String trimmed(@Nullable String value) {
        if (value == null) {
            return null;
        }
        String out = value.trim();
        return out.isEmpty() ? null : out;
    }

    /** One playable rendition from the {@code sources} array of the contract. */
    private static final class Source {
        final String quality;
        final String url;

        Source(@Nullable String quality, String url) {
            this.quality = quality == null ? "" : quality;
            this.url = url;
        }
    }
}
