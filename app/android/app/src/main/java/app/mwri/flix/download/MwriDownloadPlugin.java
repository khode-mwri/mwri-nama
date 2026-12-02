/*
 * SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 MwriFlix — https://mwri.app
 */

package app.mwri.flix.download;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Capacitor bridge for the offline download queue (contract §5).
 *
 * <p>All queue bookkeeping lives in {@link DownloadStatusStore}; the transfer
 * itself runs in a {@link DownloadWorker} owned by WorkManager, so downloads
 * survive the WebView being backgrounded or destroyed. Progress reaches the web
 * layer as {@code downloadProgress} events, always dispatched on the main
 * thread.</p>
 *
 * <p>Every method resolves or rejects — no call is ever left hanging.</p>
 */
@CapacitorPlugin(name = "MwriDownload")
public class MwriDownloadPlugin extends Plugin {

    private static final String TAG = "MwriDownloadPlugin";
    private static final String EVENT_PROGRESS = "downloadProgress";
    private static final int NOTIFICATION_PERMISSION_REQUEST = 0x4D01;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService maintenanceExecutor =
            Executors.newSingleThreadExecutor(runnable -> {
                final Thread thread = new Thread(runnable, "mwri-dl-maintenance");
                thread.setDaemon(true);
                return thread;
            });

    private volatile DownloadStatusStore store;
    private DownloadStatusStore.Listener storeListener;
    private boolean swept;

    @Override
    public void load() {
        store();
        storeListener = item -> {
            if (item == null) {
                return;
            }
            final JSObject payload = progressPayload(item);
            mainHandler.post(() -> {
                try {
                    notifyListeners(EVENT_PROGRESS, payload);
                } catch (RuntimeException e) {
                    Log.w(TAG, "could not deliver " + EVENT_PROGRESS, e);
                }
            });
        };
        store.addListener(storeListener);
        sweepOrphansOnce();
    }

    @Override
    protected void handleOnDestroy() {
        final DownloadStatusStore current = store;
        if (current != null && storeListener != null) {
            current.removeListener(storeListener);
        }
        storeListener = null;
    }

    // ------------------------------------------------------------------ methods

    @PluginMethod
    public void enqueue(PluginCall call) {
        try {
            final String url = trim(call.getString("url"));
            if (!isHttpUrl(url)) {
                call.reject(DownloadStrings.ERR_INVALID_URL, "INVALID_URL");
                return;
            }

            final DownloadStatusStore statusStore = store();
            final String alreadyQueued = statusStore.findActiveIdByUrl(url);
            if (alreadyQueued != null) {
                // Clicked twice: keep the existing transfer instead of starting a
                // second writer for the same file.
                final JSObject existing = new JSObject();
                existing.put("id", alreadyQueued);
                call.resolve(existing);
                return;
            }

            final String title = resolveTitle(call.getString("title"), url);
            final File dir = DownloadPaths.ensureDir(DownloadPaths.downloadsDir(getContext()));
            if (dir == null) {
                call.reject(DownloadStrings.ERR_STORAGE_DIR, "STORAGE_UNAVAILABLE");
                return;
            }
            final String baseName = DownloadPaths.baseNameFor(title, url, "");
            final String extension = DownloadPaths.extensionFor(url);
            final File target = DownloadPaths.uniqueTarget(dir, baseName, extension,
                    statusStore.reservedPaths());

            final DownloadItem item = new DownloadItem(UUID.randomUUID().toString());
            item.setUrl(url);
            item.setTitle(title);
            item.setMovieId(trim(call.getString("movieId")));
            item.setPosterUrl(trim(call.getString("posterUrl")));
            item.setQuality(trim(call.getString("quality")));
            item.setKind(trim(call.getString("kind")));
            item.setPath(target.getAbsolutePath());
            item.setWifiOnly(isTrue(call.getBoolean("wifiOnly", Boolean.FALSE)));
            item.setState(DownloadItem.STATE_QUEUED);

            statusStore.put(item);
            try {
                DownloadScheduler.enqueue(getContext(), item);
            } catch (RuntimeException e) {
                statusStore.remove(item.getId());
                Log.e(TAG, "WorkManager refused the download", e);
                call.reject(DownloadStrings.ERR_INTERNAL, "ENQUEUE_FAILED", e);
                return;
            }

            maybeAskForNotificationPermission();

            final JSObject result = new JSObject();
            result.put("id", item.getId());
            result.put("title", item.getTitle());
            result.put("state", item.getState());
            result.put("path", item.getPath());
            result.put("createdAt", item.getCreatedAt());
            call.resolve(result);
        } catch (RuntimeException e) {
            Log.e(TAG, "enqueue failed", e);
            call.reject(DownloadStrings.ERR_INTERNAL, "INTERNAL", e);
        }
    }

    @PluginMethod
    public void list(PluginCall call) {
        try {
            final List<DownloadItem> items = store().list();
            final JSArray array = new JSArray();
            for (DownloadItem item : items) {
                array.put(toJsObject(item));
            }
            final JSObject result = new JSObject();
            result.put("items", array);
            call.resolve(result);
        } catch (Exception e) {
            Log.e(TAG, "list failed", e);
            call.reject(DownloadStrings.ERR_INTERNAL, "INTERNAL", e);
        }
    }

    @PluginMethod
    public void pause(PluginCall call) {
        final DownloadItem item = requireItem(call);
        if (item == null) {
            return;
        }
        try {
            if (DownloadItem.STATE_DONE.equals(item.getState())) {
                resolveOk(call);
                return;
            }
            // State first: onStopped() then knows this is a pause, not a cancel,
            // and therefore keeps the partial file.
            store().updateState(item.getId(), DownloadItem.STATE_PAUSED, "");
            DownloadScheduler.cancel(getContext(), item.getId());
            resolveOk(call);
        } catch (RuntimeException e) {
            Log.e(TAG, "pause failed", e);
            call.reject(DownloadStrings.ERR_INTERNAL, "INTERNAL", e);
        }
    }

    @PluginMethod
    public void resume(PluginCall call) {
        final DownloadItem item = requireItem(call);
        if (item == null) {
            return;
        }
        try {
            if (DownloadItem.STATE_DONE.equals(item.getState())) {
                call.reject(DownloadStrings.ERR_ALREADY_DONE, "ALREADY_DONE");
                return;
            }
            final DownloadStatusStore statusStore = store();
            statusStore.updateState(item.getId(), DownloadItem.STATE_QUEUED, "");
            final DownloadItem queued = statusStore.get(item.getId());
            if (queued == null) {
                call.reject(DownloadStrings.ERR_UNKNOWN_ITEM, "NOT_FOUND");
                return;
            }
            DownloadScheduler.enqueue(getContext(), queued);
            resolveOk(call);
        } catch (RuntimeException e) {
            Log.e(TAG, "resume failed", e);
            call.reject(DownloadStrings.ERR_INTERNAL, "INTERNAL", e);
        }
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        final DownloadItem item = requireItem(call);
        if (item == null) {
            return;
        }
        try {
            if (DownloadItem.STATE_DONE.equals(item.getState())) {
                call.reject(DownloadStrings.ERR_ALREADY_DONE, "ALREADY_DONE");
                return;
            }
            final DownloadStatusStore statusStore = store();
            statusStore.updateState(item.getId(), DownloadItem.STATE_CANCELED, "");
            DownloadScheduler.cancel(getContext(), item.getId());
            deletePartial(item.getId());
            // The worker deletes its own .part again when it unwinds; deleting
            // here covers items that were still queued and never started.
            resolveOk(call);
        } catch (RuntimeException e) {
            Log.e(TAG, "cancel failed", e);
            call.reject(DownloadStrings.ERR_INTERNAL, "INTERNAL", e);
        }
    }

    @PluginMethod
    public void remove(PluginCall call) {
        final DownloadItem item = requireItem(call);
        if (item == null) {
            return;
        }
        try {
            DownloadScheduler.cancel(getContext(), item.getId());
            store().remove(item.getId());
            deletePartial(item.getId());
            final String path = item.getPath();
            if (path != null && !path.isEmpty()) {
                DownloadPaths.deleteQuietly(new File(path));
            }
            resolveOk(call);
        } catch (RuntimeException e) {
            Log.e(TAG, "remove failed", e);
            call.reject(DownloadStrings.ERR_INTERNAL, "INTERNAL", e);
        }
    }

    @PluginMethod
    public void openFile(PluginCall call) {
        final DownloadItem item = requireItem(call);
        if (item == null) {
            return;
        }
        try {
            if (!DownloadItem.STATE_DONE.equals(item.getState())) {
                call.reject(DownloadStrings.ERR_NOT_READY, "NOT_READY");
                return;
            }
            final String path = item.getPath();
            final File file = path == null || path.isEmpty() ? null : new File(path);
            if (file == null || !file.isFile() || file.length() <= 0L) {
                call.reject(DownloadStrings.ERR_MISSING_FILE, "FILE_MISSING");
                return;
            }
            final Activity activity = getActivity();
            if (activity == null) {
                call.reject(DownloadStrings.ERR_OPEN, "NO_ACTIVITY");
                return;
            }

            final Uri uri;
            try {
                uri = FileProvider.getUriForFile(activity,
                        activity.getPackageName() + ".fileprovider", file);
            } catch (IllegalArgumentException e) {
                // The FileProvider cannot serve getExternalFilesDir() unless
                // res/xml/file_paths.xml declares <external-files-path>; see
                // app/docs/REQUESTS.md ("downloader").
                Log.e(TAG, "FileProvider is not configured for " + file.getAbsolutePath(), e);
                call.reject(DownloadStrings.ERR_OPEN, "PROVIDER_PATH_MISSING", e);
                return;
            }

            final Intent view = new Intent(Intent.ACTION_VIEW);
            view.setDataAndType(uri, DownloadPaths.mimeTypeFor(file));
            view.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            view.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            try {
                activity.startActivity(view);
            } catch (ActivityNotFoundException e) {
                call.reject(DownloadStrings.ERR_NO_APP, "NO_APP", e);
                return;
            } catch (RuntimeException e) {
                Log.w(TAG, "could not open " + uri, e);
                call.reject(DownloadStrings.ERR_OPEN, "OPEN_FAILED", e);
                return;
            }
            resolveOk(call);
        } catch (RuntimeException e) {
            Log.e(TAG, "openFile failed", e);
            call.reject(DownloadStrings.ERR_OPEN, "INTERNAL", e);
        }
    }

    /**
     * Opens the native download manager screen («دانلودهای من»).
     *
     * <p>The screen ({@link DownloadManagerActivity}) is a plain Activity in this
     * package and reads the same {@link DownloadStatusStore}, so pausing a
     * transfer there and cancelling it from the web page are the same operation
     * on the same queue. It is registered in {@code AndroidManifest.xml} with
     * {@code android:exported="false"}, so only this app can start it.</p>
     *
     * <p>Resolves {@code { ok: true }} once the intent has been handed to the
     * system; it does not wait for the screen to finish.</p>
     */
    @PluginMethod
    public void openManager(PluginCall call) {
        try {
            final Activity activity = getActivity();
            final Context target = activity != null ? activity : getContext();
            if (target == null) {
                call.reject(DownloadStrings.ERR_INTERNAL, "NO_CONTEXT");
                return;
            }
            DownloadManagerActivity.start(target);
            resolveOk(call);
        } catch (RuntimeException e) {
            Log.e(TAG, "openManager failed", e);
            call.reject(DownloadStrings.ERR_INTERNAL, "INTERNAL", e);
        }
    }

    // ------------------------------------------------------------------ helpers

    private DownloadStatusStore store() {
        DownloadStatusStore current = store;
        if (current == null) {
            synchronized (this) {
                current = store;
                if (current == null) {
                    current = DownloadStatusStore.getInstance(getContext());
                    store = current;
                }
            }
        }
        return current;
    }

    private DownloadItem requireItem(PluginCall call) {
        final String id = trim(call.getString("id"));
        if (id.isEmpty()) {
            call.reject(DownloadStrings.ERR_UNKNOWN_ITEM, "MISSING_ID");
            return null;
        }
        final DownloadItem item = store().get(id);
        if (item == null) {
            call.reject(DownloadStrings.ERR_UNKNOWN_ITEM, "NOT_FOUND");
            return null;
        }
        return item;
    }

    private void resolveOk(PluginCall call) {
        final JSObject result = new JSObject();
        result.put("ok", true);
        call.resolve(result);
    }

    private JSObject progressPayload(DownloadItem item) {
        final JSObject payload = new JSObject();
        payload.put("id", item.getId());
        payload.put("state", item.getState());
        payload.put("bytes", item.getBytes());
        payload.put("total", item.getTotal());
        payload.put("percent", item.percent());
        return payload;
    }

    private JSObject toJsObject(DownloadItem item) {
        final JSObject object = new JSObject();
        object.put("id", item.getId());
        object.put("url", item.getUrl());
        object.put("title", item.getTitle());
        object.put("movieId", item.getMovieId());
        object.put("posterUrl", item.getPosterUrl());
        object.put("quality", item.getQuality());
        object.put("kind", item.getKind());
        object.put("state", item.getState());
        object.put("bytes", item.getBytes());
        object.put("total", item.getTotal());
        object.put("percent", item.percent());
        object.put("path", item.getPath());
        object.put("error", item.getError());
        object.put("wifiOnly", item.isWifiOnly());
        object.put("createdAt", item.getCreatedAt());
        object.put("updatedAt", item.getUpdatedAt());
        return object;
    }

    private void deletePartial(String id) {
        final File dir = DownloadPaths.downloadsDir(getContext());
        if (dir != null) {
            DownloadPaths.deleteQuietly(DownloadPaths.partFile(dir, id));
        }
    }

    private void sweepOrphansOnce() {
        if (swept) {
            return;
        }
        swept = true;
        try {
            maintenanceExecutor.execute(() -> {
                try {
                    DownloadStatusStore.getInstance(getContext())
                            .sweepOrphans(DownloadPaths.downloadsDir(getContext()));
                } catch (RuntimeException e) {
                    Log.w(TAG, "orphan sweep failed", e);
                }
            });
        } catch (RuntimeException e) {
            Log.w(TAG, "could not schedule the orphan sweep", e);
        }
    }

    /**
     * Android 13+ needs POST_NOTIFICATIONS before the progress notification is
     * visible; asking on the first enqueue is the least intrusive moment.
     */
    private void maybeAskForNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            return;
        }
        try {
            final Activity activity = getActivity();
            if (activity == null) {
                return;
            }
            if (ContextCompat.checkSelfPermission(activity, Manifest.permission.POST_NOTIFICATIONS)
                    == PackageManager.PERMISSION_GRANTED) {
                return;
            }
            ActivityCompat.requestPermissions(activity,
                    new String[] {Manifest.permission.POST_NOTIFICATIONS},
                    NOTIFICATION_PERMISSION_REQUEST);
        } catch (RuntimeException e) {
            // A denied/blocked permission only hides the notification.
            Log.w(TAG, "could not request the notification permission", e);
        }
    }

    private static boolean isTrue(Boolean value) {
        return value != null && value;
    }

    private static boolean isHttpUrl(String url) {
        if (url == null || url.isEmpty()) {
            return false;
        }
        final String lower = url.toLowerCase(java.util.Locale.US);
        return lower.startsWith("http://") || lower.startsWith("https://");
    }

    private static String resolveTitle(String rawTitle, String url) {
        String title = trim(rawTitle);
        if (title.isEmpty()) {
            title = DownloadPaths.lastPathSegment(url);
            final int dot = title.lastIndexOf('.');
            if (dot > 0) {
                title = title.substring(0, dot);
            }
        }
        if (title.isEmpty()) {
            title = DownloadStrings.NOTIF_FALLBACK_TITLE;
        }
        return title;
    }

    private static String trim(String value) {
        return value == null ? "" : value.trim();
    }
}
