/*
 * SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 MwriFlix — https://mwri.app
 */

package app.mwri.flix.download;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.Build;
import android.os.SystemClock;
import android.util.Log;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.work.Data;
import androidx.work.ForegroundInfo;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;

import app.mwri.flix.R;

import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;

/**
 * Downloads one queue item with HTTP {@code Range} resume, streaming straight to
 * a {@code .part} file (never buffering the whole body in memory).
 *
 * <p>Resume protocol:
 * <ul>
 *   <li>{@code Range: bytes=<partialLength>-} is sent when a partial file exists;</li>
 *   <li>a {@code 206} response is appended only when its {@code Content-Range}
 *       start offset matches the partial length;</li>
 *   <li>a {@code 200} (server ignored Range) or an offset mismatch truncates the
 *       partial file and restarts from byte zero instead of stitching mismatched
 *       bytes together;</li>
 *   <li>the finished file is only published (atomic rename) once its size equals
 *       the total announced by the server ({@code Content-Range} / {@code Content-Length}).</li>
 * </ul>
 *
 * <p>Concurrency: WorkManager has no per-queue concurrency limit, so the worker
 * itself admits at most {@link #MAX_CONCURRENT} transfers through an in-process
 * fair semaphore. A worker that cannot get a slot retries with backoff, which
 * keeps the queue ordered without holding a thread hostage.</p>
 */
public class DownloadWorker extends Worker {

    private static final String TAG = "MwriDownloadWorker";

    /** Max simultaneous byte transfers in this process. */
    public static final int MAX_CONCURRENT = 2;

    private static final Semaphore SLOTS = new Semaphore(MAX_CONCURRENT, true);
    private static final long SLOT_WAIT_MS = TimeUnit.MINUTES.toMillis(30);
    private static final long SLOT_POLL_MS = 500L;

    private static final int CONNECT_TIMEOUT_MS = 20_000;
    private static final int READ_TIMEOUT_MS = 30_000;
    private static final int MAX_REDIRECTS = 5;
    private static final int MAX_ATTEMPTS = 5;
    private static final int BUFFER_SIZE = 64 * 1024;
    private static final long MIN_FREE_BYTES = 8L * 1024L * 1024L;
    private static final long PROGRESS_INTERVAL_MS = 1_000L;
    private static final long FOREGROUND_INTERVAL_MS = 1_000L;

    private static final String USER_AGENT = "MwriFlix-Android/1.0 (Android; +https://mwri.app)";
    private static final String REFERER = "https://mwri.app/";

    private static final int PROGRESS_NOTIFICATION_BASE = 4_100_000;
    private static final int RESULT_NOTIFICATION_BASE = 4_300_000;
    private static final int RESULT_NOTIFICATION_SPAN = 100_000;
    private static final int APP_LAUNCH_REQUEST_CODE = 0x4D57;

    private volatile HttpURLConnection activeConnection;
    private volatile InputStream activeStream;
    private volatile long lastForegroundAt;

    public DownloadWorker(Context appContext, WorkerParameters workerParams) {
        super(appContext, workerParams);
    }

    // ---------------------------------------------------------------- lifecycle

    @Override
    public Result doWork() {
        final Context context = getApplicationContext();
        final DownloadStatusStore store = DownloadStatusStore.getInstance(context);
        final String id = getInputData().getString(DownloadScheduler.INPUT_ID);
        if (id == null || id.isEmpty()) {
            Log.w(TAG, "worker started without an item id");
            return Result.failure();
        }

        DownloadItem item = store.get(id);
        if (item == null) {
            Log.w(TAG, "worker started for an unknown item " + id);
            return Result.failure();
        }
        if (DownloadItem.STATE_DONE.equals(item.getState()) || DownloadItem.STATE_CANCELED.equals(item.getState())) {
            return Result.success();
        }

        if (!hasInternet(context)) {
            store.updateState(id, DownloadItem.STATE_QUEUED, DownloadStrings.STATUS_WAITING_NETWORK);
            return Result.retry();
        }
        if (item.isWifiOnly() && !isWifiOrEthernet(context)) {
            store.updateState(id, DownloadItem.STATE_QUEUED, DownloadStrings.STATUS_WAITING_WIFI);
            return Result.retry();
        }

        boolean holdsSlot = false;
        try {
            holdsSlot = acquireSlot();
            if (!holdsSlot) {
                if (isStopped()) {
                    return stoppedResult(store, id);
                }
                store.updateState(id, DownloadItem.STATE_QUEUED, DownloadStrings.STATUS_WAITING_SLOT);
                return Result.retry();
            }
            if (isStopped()) {
                return stoppedResult(store, id);
            }

            item = store.get(id);
            if (item == null) {
                return Result.failure();
            }
            if (DownloadItem.STATE_CANCELED.equals(item.getState())) {
                return stoppedResult(store, id);
            }

            store.updateState(id, DownloadItem.STATE_RUNNING, "");
            postForeground(item, 0L, 0L, true);

            final File finished = transfer(item, store);
            final DownloadItem done = store.get(id);
            final long size = finished.length();
            store.markDone(id, finished.getAbsolutePath(), size);
            notifyResult(context, done == null ? item : done, true, "");
            return Result.success();
        } catch (PermanentFailure e) {
            // Keep the .part file: after an "out of storage" or a bad rename the
            // bytes are still worth keeping, and the orphan sweep removes them
            // later if the item stays FAILED.
            Log.w(TAG, "download " + id + " failed permanently: " + e.getMessage());
            store.updateState(id, DownloadItem.STATE_FAILED, e.getMessage());
            notifyResult(context, store.get(id), false, e.getMessage());
            return Result.failure();
        } catch (StoppedException e) {
            return stoppedResult(store, id);
        } catch (RetryableFailure e) {
            if (isStopped()) {
                return stoppedResult(store, id);
            }
            Log.w(TAG, "download " + id + " failed transiently: " + e.getMessage(), e.getCause());
            return retryOrFail(store, id, e.getMessage());
        } catch (IOException e) {
            if (isStopped()) {
                return stoppedResult(store, id);
            }
            final long free = DownloadPaths.usableSpace(DownloadPaths.downloadsDir(context));
            if (looksLikeStorageFull(e) || (free > 0L && free < MIN_FREE_BYTES)) {
                Log.w(TAG, "download " + id + " ran out of storage", e);
                store.updateState(id, DownloadItem.STATE_FAILED, DownloadStrings.ERR_STORAGE);
                notifyResult(context, store.get(id), false, DownloadStrings.ERR_STORAGE);
                return Result.failure();
            }
            Log.w(TAG, "download " + id + " failed with I/O, will retry", e);
            return retryOrFail(store, id, DownloadStrings.ERR_NETWORK);
        } catch (RuntimeException e) {
            if (isStopped()) {
                return stoppedResult(store, id);
            }
            Log.e(TAG, "download " + id + " failed unexpectedly", e);
            return retryOrFail(store, id, DownloadStrings.ERR_UNKNOWN);
        } finally {
            closeActive();
            if (holdsSlot) {
                SLOTS.release();
            }
        }
    }

    @Override
    public void onStopped() {
        // Unblock a pending socket read so doWork() can unwind immediately;
        // the partial file is left on disk (pause) and removed later only when
        // the queue item itself was cancelled.
        DownloadPaths.closeQuietly(activeStream);
        activeStream = null;
        final HttpURLConnection connection = activeConnection;
        activeConnection = null;
        if (connection != null) {
            try {
                connection.disconnect();
            } catch (RuntimeException ignored) {
                // disconnecting a broken connection is best effort
            }
        }
        super.onStopped();
    }

    @Override
    public ForegroundInfo getForegroundInfo() {
        final Context context = getApplicationContext();
        DownloadItem item = null;
        final String id = getInputData().getString(DownloadScheduler.INPUT_ID);
        if (id != null && !id.isEmpty()) {
            try {
                item = DownloadStatusStore.getInstance(context).get(id);
            } catch (RuntimeException e) {
                Log.w(TAG, "could not read item for the foreground notification", e);
            }
        }
        if (item == null) {
            return buildForegroundInfo(null, 0L, 0L, true);
        }
        return buildForegroundInfo(item, item.getBytes(), item.getTotal(), item.getTotal() <= 0L);
    }

    // ---------------------------------------------------------------- transfer

    /**
     * Performs the actual transfer and publishes the final file.
     *
     * @return the published file (already renamed into place).
     */
    private File transfer(DownloadItem item, DownloadStatusStore store)
            throws IOException, PermanentFailure, RetryableFailure, StoppedException {

        final Context context = getApplicationContext();
        final String id = item.getId();

        final File dir = DownloadPaths.ensureDir(DownloadPaths.downloadsDir(context));
        if (dir == null) {
            throw new PermanentFailure(DownloadStrings.ERR_STORAGE);
        }
        final File part = DownloadPaths.partFile(dir, id);
        final File target = DownloadPaths.targetFile(dir, item);
        if (target == null) {
            throw new PermanentFailure(DownloadStrings.ERR_STORAGE);
        }

        long start = part.isFile() ? part.length() : 0L;
        int restarts = 0;

        while (true) {
            if (isStopped()) {
                throw new StoppedException();
            }
            HttpURLConnection connection = null;
            try {
                connection = openConnection(item.getUrl(), start);
                activeConnection = connection;
                final int code = connection.getResponseCode();
                long total = -1L;
                boolean verifySize = true;

                final String contentEncoding = connection.getHeaderField("Content-Encoding");
                final boolean compressed = contentEncoding != null
                        && !contentEncoding.isEmpty()
                        && !"identity".equalsIgnoreCase(contentEncoding);
                if (compressed) {
                    // A compressed body cannot be resumed byte-wise: the response
                    // is the tail of a *different* encoding, so re-issue the
                    // request without Range instead of appending it to the
                    // partial file.
                    verifySize = false;
                    if (start > 0L) {
                        if (restarts >= 1) {
                            throw new PermanentFailure(DownloadStrings.ERR_RANGE);
                        }
                        restarts++;
                        Log.i(TAG, "compressed response, restarting " + id + " from zero");
                        DownloadPaths.deleteQuietly(part);
                        start = 0L;
                        continue;
                    }
                }

                if (code == HttpURLConnection.HTTP_PARTIAL) {
                    final long[] range = parseContentRange(connection.getHeaderField("Content-Range"));
                    if (range != null && range[0] >= 0L && range[0] != start) {
                        if (restarts >= 1) {
                            throw new PermanentFailure(DownloadStrings.ERR_RANGE);
                        }
                        restarts++;
                        Log.i(TAG, "range start mismatch (" + range[0] + " != " + start
                                + "), restarting " + id + " from zero");
                        DownloadPaths.deleteQuietly(part);
                        start = 0L;
                        continue;
                    }
                    if (range != null && range[2] > 0L) {
                        total = range[2];
                    } else {
                        final long contentLength = contentLength(connection);
                        if (contentLength > 0L) {
                            total = start + contentLength;
                        }
                    }
                } else if (code == HttpURLConnection.HTTP_OK) {
                    if (start > 0L) {
                        Log.i(TAG, "server ignored Range for " + id + ", restarting from zero");
                        DownloadPaths.deleteQuietly(part);
                        start = 0L;
                    }
                    final long contentLength = contentLength(connection);
                    if (contentLength > 0L) {
                        total = contentLength;
                    }
                } else if (code == 416) {
                    if (restarts >= 1) {
                        throw new PermanentFailure(DownloadStrings.ERR_RANGE);
                    }
                    restarts++;
                    Log.i(TAG, "server answered 416 for " + id + ", restarting from zero");
                    DownloadPaths.deleteQuietly(part);
                    start = 0L;
                    continue;
                } else if (code == 401 || code == 403) {
                    throw new PermanentFailure(DownloadStrings.ERR_FORBIDDEN);
                } else if (code == 404 || code == 410) {
                    throw new PermanentFailure(DownloadStrings.ERR_GONE);
                } else if (code == 408 || code == 429 || code >= 500) {
                    throw new RetryableFailure(String.format(Locale.US, DownloadStrings.ERR_HTTP, code), null);
                } else {
                    throw new PermanentFailure(String.format(Locale.US, DownloadStrings.ERR_HTTP, code));
                }

                if (total > 0L && start < total) {
                    final long needed = total - start;
                    if (DownloadPaths.usableSpace(dir) < needed + MIN_FREE_BYTES) {
                        throw new PermanentFailure(DownloadStrings.ERR_STORAGE);
                    }
                }

                final InputStream input = connection.getInputStream();
                activeStream = input;
                final OutputStream output =
                        new BufferedOutputStream(new FileOutputStream(part, start > 0L), 4 * BUFFER_SIZE);
                try {
                    final byte[] buffer = new byte[BUFFER_SIZE];
                    long written = start;
                    int lastPercent = -1;
                    long lastTick = 0L;
                    int read;
                    while ((read = input.read(buffer)) != -1) {
                        if (isStopped()) {
                            throw new StoppedException();
                        }
                        output.write(buffer, 0, read);
                        written += read;
                        final int percent = percentOf(written, total);
                        final long now = SystemClock.elapsedRealtime();
                        if (percent != lastPercent || now - lastTick >= PROGRESS_INTERVAL_MS) {
                            output.flush();
                            reportProgress(item, store, written, total, percent);
                            lastPercent = percent;
                            lastTick = now;
                        }
                    }
                    output.flush();

                    final long size = part.length();
                    if (size <= 0L) {
                        throw new RetryableFailure(DownloadStrings.ERR_EMPTY, null);
                    }
                    if (verifySize && total > 0L && size != total) {
                        Log.w(TAG, "size mismatch for " + id + ": " + size + " != " + total);
                        throw new RetryableFailure(DownloadStrings.ERR_SIZE, null);
                    }
                    store.updateProgress(id, size, size);
                    if (!DownloadPaths.moveIntoPlace(part, target)) {
                        throw new PermanentFailure(DownloadStrings.ERR_MOVE);
                    }
                    return target;
                } finally {
                    DownloadPaths.closeQuietly(output);
                    DownloadPaths.closeQuietly(input);
                    activeStream = null;
                }
            } finally {
                activeConnection = null;
                if (connection != null) {
                    try {
                        connection.disconnect();
                    } catch (RuntimeException ignored) {
                        // best effort
                    }
                }
            }
        }
    }

    // ------------------------------------------------------------------- HTTP

    private HttpURLConnection openConnection(String url, long start)
            throws IOException, PermanentFailure, RetryableFailure {
        String current = url;
        for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
            final URL parsed = new URL(current);
            final HttpURLConnection connection = (HttpURLConnection) parsed.openConnection();
            connection.setConnectTimeout(CONNECT_TIMEOUT_MS);
            connection.setReadTimeout(READ_TIMEOUT_MS);
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setRequestMethod("GET");
            connection.setRequestProperty("User-Agent", USER_AGENT);
            connection.setRequestProperty("Referer", REFERER);
            connection.setRequestProperty("Accept", "*/*");
            connection.setRequestProperty("Accept-Encoding", "identity");
            if (start > 0L) {
                connection.setRequestProperty("Range", "bytes=" + start + "-");
            }

            final int code = connection.getResponseCode();
            if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                final String location = connection.getHeaderField("Location");
                connection.disconnect();
                if (location == null || location.isEmpty()) {
                    throw new PermanentFailure(String.format(Locale.US, DownloadStrings.ERR_HTTP, code));
                }
                current = new URL(parsed, location).toString();
                continue;
            }
            return connection;
        }
        throw new RetryableFailure(DownloadStrings.ERR_TOO_MANY_REDIRECTS, null);
    }

    private static long contentLength(HttpURLConnection connection) {
        try {
            final long declared = connection.getContentLengthLong();
            if (declared > 0L) {
                return declared;
            }
        } catch (RuntimeException ignored) {
            // fall through to the raw header
        }
        try {
            final String header = connection.getHeaderField("Content-Length");
            if (header != null) {
                return Long.parseLong(header.trim());
            }
        } catch (RuntimeException ignored) {
            // unknown length (NumberFormatException included)
        }
        return -1L;
    }

    /** @return {@code {start, end, total}} where total may be -1 when unknown. */
    private static long[] parseContentRange(String header) {
        if (header == null) {
            return null;
        }
        try {
            final int space = header.indexOf(' ');
            final String body = space >= 0 ? header.substring(space + 1).trim() : header.trim();
            final int slash = body.indexOf('/');
            if (slash < 0) {
                return null;
            }
            final String rangePart = body.substring(0, slash).trim();
            final String totalPart = body.substring(slash + 1).trim();
            final long total = "*".equals(totalPart) ? -1L : Long.parseLong(totalPart);
            if ("*".equals(rangePart)) {
                return new long[] {-1L, -1L, total};
            }
            final int dash = rangePart.indexOf('-');
            if (dash < 0) {
                return null;
            }
            final long from = Long.parseLong(rangePart.substring(0, dash).trim());
            final long to = Long.parseLong(rangePart.substring(dash + 1).trim());
            return new long[] {from, to, total};
        } catch (NumberFormatException | IndexOutOfBoundsException e) {
            return null;
        }
    }

    // ----------------------------------------------------------------- progress

    private void reportProgress(DownloadItem item, DownloadStatusStore store,
                                long written, long total, int percent) {
        store.updateProgress(item.getId(), written, total);
        try {
            final Data progress = new Data.Builder()
                    .putLong("bytes", written)
                    .putLong("total", total)
                    .putInt("percent", percent < 0 ? 0 : percent)
                    .build();
            setProgressAsync(progress);
        } catch (RuntimeException e) {
            Log.w(TAG, "setProgressAsync failed", e);
        }
        final long now = SystemClock.elapsedRealtime();
        if (now - lastForegroundAt >= FOREGROUND_INTERVAL_MS) {
            lastForegroundAt = now;
            postForeground(item, written, total, false);
        }
    }

    private void postForeground(DownloadItem item, long bytes, long total, boolean indeterminate) {
        try {
            setForegroundAsync(buildForegroundInfo(item, bytes, total, indeterminate));
        } catch (RuntimeException e) {
            // Starting a dataSync foreground service from the background is
            // restricted on recent Android releases; the transfer continues, it
            // may only be killed sooner if the user leaves the app.
            Log.w(TAG, "could not start the foreground notification", e);
        }
    }

    private ForegroundInfo buildForegroundInfo(DownloadItem item, long bytes, long total,
                                               boolean indeterminate) {
        final Context context = getApplicationContext();
        ensureChannels(context);
        final Notification notification =
                buildProgressNotification(context, item, bytes, total, indeterminate);
        final String id = item == null ? null : item.getId();
        return new ForegroundInfo(progressNotificationId(id), notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
    }

    private Notification buildProgressNotification(Context context, DownloadItem item,
                                                   long bytes, long total, boolean indeterminate) {
        final String title = item != null && !item.getTitle().isEmpty()
                ? item.getTitle()
                : DownloadStrings.NOTIF_FALLBACK_TITLE;
        final String text;
        if (indeterminate || total <= 0L) {
            text = bytes > 0L
                    ? String.format(Locale.US, DownloadStrings.NOTIF_PROGRESS_UNKNOWN, formatBytes(bytes))
                    : DownloadStrings.NOTIF_PREPARING;
        } else {
            text = String.format(Locale.US, DownloadStrings.NOTIF_PROGRESS,
                    percentOf(bytes, total), formatBytes(bytes), formatBytes(total));
        }

        final NotificationCompat.Builder builder =
                new NotificationCompat.Builder(context, DownloadStrings.CHANNEL_PROGRESS_ID)
                        .setSmallIcon(R.drawable.ic_download_notification)
                        .setContentTitle(title)
                        .setContentText(text)
                        .setStyle(new NotificationCompat.BigTextStyle().bigText(text))
                        .setOnlyAlertOnce(true)
                        .setOngoing(true)
                        .setShowWhen(false)
                        .setPriority(NotificationCompat.PRIORITY_LOW)
                        .setCategory(NotificationCompat.CATEGORY_PROGRESS)
                        .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                        .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE);

        if (indeterminate || total <= 0L) {
            builder.setProgress(0, 0, true);
        } else {
            final int perMille = (int) Math.min(1000L,
                    (bytes * 1000L) / Math.max(1L, total));
            builder.setProgress(1000, Math.max(0, perMille), false);
        }

        final String id = item == null ? null : item.getId();
        final PendingIntent stop = stopIntent(context, id);
        if (stop != null) {
            builder.addAction(R.drawable.ic_download_cancel, DownloadStrings.ACTION_STOP, stop);
        }
        final PendingIntent launch = appLaunchIntent(context);
        if (launch != null) {
            builder.setContentIntent(launch);
        }
        return builder.build();
    }

    private void notifyResult(Context context, DownloadItem item, boolean success, String detail) {
        if (item == null) {
            return;
        }
        try {
            ensureChannels(context);
            final String title = item.getTitle().isEmpty()
                    ? DownloadStrings.NOTIF_FALLBACK_TITLE
                    : item.getTitle();
            final String text;
            if (success) {
                text = DownloadStrings.NOTIF_COMPLETE;
            } else {
                text = detail == null || detail.isEmpty() ? DownloadStrings.NOTIF_FAILED : detail;
            }
            final NotificationCompat.Builder builder =
                    new NotificationCompat.Builder(context, DownloadStrings.CHANNEL_DONE_ID)
                            .setSmallIcon(R.drawable.ic_download_notification)
                            .setContentTitle(title)
                            .setContentText(text)
                            .setAutoCancel(true)
                            .setOnlyAlertOnce(true)
                            .setShowWhen(true)
                            .setPriority(success
                                    ? NotificationCompat.PRIORITY_DEFAULT
                                    : NotificationCompat.PRIORITY_LOW)
                            .setCategory(NotificationCompat.CATEGORY_STATUS);
            final PendingIntent launch = appLaunchIntent(context);
            if (launch != null) {
                builder.setContentIntent(launch);
            }
            postNotification(context, resultNotificationId(item.getId()), builder.build());
        } catch (RuntimeException e) {
            Log.w(TAG, "could not post the download result notification", e);
        }
    }

    private void postNotification(Context context, int id, Notification notification) {
        try {
            NotificationManagerCompat.from(context).notify(id, notification);
        } catch (SecurityException e) {
            Log.w(TAG, "notifications are not permitted", e);
        } catch (RuntimeException e) {
            Log.w(TAG, "could not post notification " + id, e);
        }
    }

    private void ensureChannels(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        final NotificationManager manager =
                (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) {
            return;
        }
        try {
            if (manager.getNotificationChannel(DownloadStrings.CHANNEL_PROGRESS_ID) == null) {
                final NotificationChannel channel = new NotificationChannel(
                        DownloadStrings.CHANNEL_PROGRESS_ID,
                        DownloadStrings.CHANNEL_PROGRESS_NAME,
                        NotificationManager.IMPORTANCE_LOW);
                channel.setShowBadge(false);
                channel.setDescription(DownloadStrings.CHANNEL_PROGRESS_NAME);
                manager.createNotificationChannel(channel);
            }
            if (manager.getNotificationChannel(DownloadStrings.CHANNEL_DONE_ID) == null) {
                final NotificationChannel channel = new NotificationChannel(
                        DownloadStrings.CHANNEL_DONE_ID,
                        DownloadStrings.CHANNEL_DONE_NAME,
                        NotificationManager.IMPORTANCE_DEFAULT);
                channel.setShowBadge(true);
                channel.setDescription(DownloadStrings.CHANNEL_DONE_NAME);
                manager.createNotificationChannel(channel);
            }
        } catch (RuntimeException e) {
            Log.w(TAG, "could not create notification channels", e);
        }
    }

    private PendingIntent stopIntent(Context context, String id) {
        if (id == null || id.isEmpty()) {
            return null;
        }
        try {
            return WorkManager.getInstance(context).createCancelPendingIntent(UUID.fromString(id));
        } catch (IllegalArgumentException e) {
            Log.w(TAG, "item id is not a UUID: " + id, e);
            return null;
        } catch (RuntimeException e) {
            Log.w(TAG, "could not build the stop pending intent", e);
            return null;
        }
    }

    private PendingIntent appLaunchIntent(Context context) {
        try {
            final Intent launch = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
            if (launch == null) {
                return null;
            }
            launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            return PendingIntent.getActivity(context, APP_LAUNCH_REQUEST_CODE, launch,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        } catch (RuntimeException e) {
            return null;
        }
    }

    private static int progressNotificationId(String id) {
        return PROGRESS_NOTIFICATION_BASE + offset(id, 100_000);
    }

    private static int resultNotificationId(String id) {
        return RESULT_NOTIFICATION_BASE + offset(id, RESULT_NOTIFICATION_SPAN);
    }

    private static int offset(String id, int span) {
        if (id == null || id.isEmpty()) {
            return 0;
        }
        return Math.abs(id.hashCode() % span);
    }

    // ------------------------------------------------------------------ helpers

    /**
     * Admits this transfer into the process-wide slot budget, polling so a
     * cancelled/paused worker leaves the queue quickly.
     */
    private boolean acquireSlot() {
        long waited = 0L;
        while (waited <= SLOT_WAIT_MS) {
            if (isStopped()) {
                return false;
            }
            try {
                if (SLOTS.tryAcquire(SLOT_POLL_MS, TimeUnit.MILLISECONDS)) {
                    return true;
                }
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return false;
            }
            waited += SLOT_POLL_MS;
        }
        Log.w(TAG, "no download slot became free in time");
        return false;
    }

    private void closeActive() {
        DownloadPaths.closeQuietly(activeStream);
        activeStream = null;
        final HttpURLConnection connection = activeConnection;
        activeConnection = null;
        if (connection != null) {
            try {
                connection.disconnect();
            } catch (RuntimeException ignored) {
                // best effort
            }
        }
    }

    private Result retryOrFail(DownloadStatusStore store, String id, String message) {
        final int attempts = getRunAttemptCount();
        if (attempts + 1 >= MAX_ATTEMPTS) {
            Log.w(TAG, "download " + id + " giving up after " + (attempts + 1) + " attempts");
            store.updateState(id, DownloadItem.STATE_FAILED, message);
            notifyResult(getApplicationContext(), store.get(id), false, message);
            return Result.failure();
        }
        store.updateState(id, DownloadItem.STATE_QUEUED, message);
        return Result.retry();
    }

    /**
     * Decides what an interrupted worker means for the queue item. Only an
     * explicit cancel deletes the partial file; everything else keeps it so the
     * next run resumes where this one stopped.
     */
    private Result stoppedResult(DownloadStatusStore store, String id) {
        final DownloadItem item = store.get(id);
        if (item == null) {
            return Result.success();
        }
        if (DownloadItem.STATE_CANCELED.equals(item.getState())) {
            deletePartial(getApplicationContext(), id);
            return Result.success();
        }
        if (DownloadItem.STATE_DONE.equals(item.getState())
                || DownloadItem.STATE_FAILED.equals(item.getState())
                || DownloadItem.STATE_PAUSED.equals(item.getState())) {
            return Result.success();
        }
        // Interrupted by the system (constraints) or by the notification stop
        // action: keep the .part file, present the item as PAUSED. WorkManager
        // re-runs the same request when the constraints are met again, and the
        // worker accepts a PAUSED item in that case.
        store.updateState(id, DownloadItem.STATE_PAUSED, DownloadStrings.STATUS_INTERRUPTED);
        return Result.success();
    }

    private void deletePartial(Context context, String id) {
        final File dir = DownloadPaths.downloadsDir(context);
        if (dir != null) {
            DownloadPaths.deleteQuietly(DownloadPaths.partFile(dir, id));
        }
    }

    private boolean hasInternet(Context context) {
        final ConnectivityManager manager =
                (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
        if (manager == null) {
            return true;
        }
        try {
            final Network network = manager.getActiveNetwork();
            if (network == null) {
                return false;
            }
            final NetworkCapabilities capabilities = manager.getNetworkCapabilities(network);
            return capabilities != null
                    && capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
        } catch (RuntimeException e) {
            return true;
        }
    }

    private boolean isWifiOrEthernet(Context context) {
        final ConnectivityManager manager =
                (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
        if (manager == null) {
            return true;
        }
        try {
            final Network network = manager.getActiveNetwork();
            if (network == null) {
                return false;
            }
            final NetworkCapabilities capabilities = manager.getNetworkCapabilities(network);
            if (capabilities == null) {
                return false;
            }
            return capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                    || capabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET);
        } catch (RuntimeException e) {
            return true;
        }
    }

    private static boolean looksLikeStorageFull(IOException e) {
        String message = e.getMessage();
        if (message == null) {
            final Throwable cause = e.getCause();
            message = cause == null ? null : cause.getMessage();
        }
        if (message == null) {
            return false;
        }
        final String lower = message.toLowerCase(Locale.US);
        return lower.contains("enospc")
                || lower.contains("no space left")
                || lower.contains("disk full")
                || lower.contains("quota exceeded");
    }

    private static int percentOf(long written, long total) {
        if (total <= 0L) {
            return -1;
        }
        final long percent = (written * 100L) / total;
        if (percent < 0L) {
            return 0;
        }
        return (int) Math.min(100L, percent);
    }

    private static String formatBytes(long bytes) {
        if (bytes < 1024L) {
            return bytes + " B";
        }
        final double kib = bytes / 1024.0d;
        if (kib < 1024.0d) {
            return String.format(Locale.US, "%.0f KB", kib);
        }
        final double mib = kib / 1024.0d;
        if (mib < 1024.0d) {
            return String.format(Locale.US, "%.1f MB", mib);
        }
        return String.format(Locale.US, "%.2f GB", mib / 1024.0d);
    }

    // --------------------------------------------------------------- exceptions

    /** Terminal error: retrying cannot help (403, 404, disk full, bad rename...). */
    static final class PermanentFailure extends Exception {
        private static final long serialVersionUID = 1L;

        PermanentFailure(String message) {
            super(message == null || message.isEmpty() ? DownloadStrings.ERR_UNKNOWN : message);
        }
    }

    /** Transient error: retry with exponential backoff. */
    static final class RetryableFailure extends Exception {
        private static final long serialVersionUID = 1L;

        RetryableFailure(String message, Throwable cause) {
            super(message, cause);
        }
    }

    /** Internal signal that WorkManager asked us to stop mid-transfer. */
    static final class StoppedException extends Exception {
        private static final long serialVersionUID = 1L;
    }
}
