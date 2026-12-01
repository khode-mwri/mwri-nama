/*
 * SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 MwriFlix — https://mwri.app
 */

package app.mwri.flix.download;

import android.content.Context;
import android.os.Environment;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Single source of truth for the download queue.
 *
 * <p>Thread safety: every mutator and accessor synchronises on this instance,
 * so the Capacitor plugin (main thread) and the WorkManager worker (background
 * thread) can never race. Readers always receive {@link DownloadItem#copy()}
 * snapshots.</p>
 *
 * <p>Persistence: a small JSON document in {@code getFilesDir()/downloads.json}
 * (no Room — Room is not a declared dependency of this project). State changes
 * are written through immediately; byte-progress updates are coalesced onto a
 * single background executor so a transfer never blocks on disk.</p>
 */
public final class DownloadStatusStore {

    public interface Listener {
        /** Called on the thread that mutated the store, with a snapshot. */
        void onDownloadChanged(DownloadItem item);
    }

    private static final String TAG = "MwriDownloadStore";
    private static final String STORE_FILE = "downloads.json";
    private static final String TEMP_FILE = "downloads.json.tmp";
    private static final int VERSION = 1;
    private static final long MAX_STORE_BYTES = 4L * 1024L * 1024L;
    private static final long ORPHAN_GRACE_MS = 60_000L;

    private static volatile DownloadStatusStore instance;

    private final Context appContext;
    private final File storeFile;
    private final Map<String, DownloadItem> items = new LinkedHashMap<>();
    private final CopyOnWriteArrayList<Listener> listeners = new CopyOnWriteArrayList<>();
    private final ExecutorService ioExecutor;

    private boolean loaded;
    private boolean saveScheduled;

    public static DownloadStatusStore getInstance(Context context) {
        DownloadStatusStore local = instance;
        if (local == null) {
            synchronized (DownloadStatusStore.class) {
                local = instance;
                if (local == null) {
                    local = new DownloadStatusStore(context.getApplicationContext());
                    instance = local;
                }
            }
        }
        return local;
    }

    private DownloadStatusStore(Context appContext) {
        this.appContext = appContext;
        final File filesDir = appContext == null ? null : appContext.getFilesDir();
        this.storeFile = filesDir == null ? null : new File(filesDir, STORE_FILE);
        this.ioExecutor = Executors.newSingleThreadExecutor(runnable -> {
            final Thread thread = new Thread(runnable, "mwri-dl-store");
            thread.setDaemon(true);
            return thread;
        });
        synchronized (this) {
            ensureLoadedLocked();
        }
    }

    // ------------------------------------------------------------------ queries

    public synchronized DownloadItem get(String id) {
        ensureLoadedLocked();
        final DownloadItem item = items.get(id);
        return item == null ? null : item.copy();
    }

    public synchronized List<DownloadItem> list() {
        ensureLoadedLocked();
        final List<DownloadItem> copies = new ArrayList<>(items.size());
        for (DownloadItem item : items.values()) {
            copies.add(item.copy());
        }
        return copies;
    }

    public synchronized boolean contains(String id) {
        ensureLoadedLocked();
        return items.containsKey(id);
    }

    /** Id of an unfinished item that already downloads {@code url}, or null. */
    public synchronized String findActiveIdByUrl(String url) {
        ensureLoadedLocked();
        if (url == null || url.isEmpty()) {
            return null;
        }
        for (DownloadItem item : items.values()) {
            if (url.equals(item.getUrl()) && item.isActive()) {
                return item.getId();
            }
        }
        return null;
    }

    /** Absolute target paths already claimed by queue items. */
    public synchronized Collection<String> reservedPaths() {
        ensureLoadedLocked();
        final List<String> paths = new ArrayList<>(items.size());
        for (DownloadItem item : items.values()) {
            final String path = item.getPath();
            if (path != null && !path.isEmpty()) {
                paths.add(path);
            }
        }
        return paths;
    }

    // ---------------------------------------------------------------- mutations

    /** Inserts (or replaces) an item; written through before this returns. */
    public synchronized void put(DownloadItem item) {
        ensureLoadedLocked();
        if (item == null || item.getId().isEmpty()) {
            return;
        }
        item.touch();
        items.put(item.getId(), item);
        persistNowLocked();
        notifyLocked(item.copy());
    }

    public synchronized void updateState(String id, String state, String error) {
        ensureLoadedLocked();
        final DownloadItem item = items.get(id);
        if (item == null) {
            return;
        }
        item.setState(state);
        item.setError(error == null ? "" : error);
        if (DownloadItem.STATE_DONE.equals(state) && item.getTotal() > 0L) {
            item.setBytes(item.getTotal());
        }
        item.touch();
        persistNowLocked();
        notifyLocked(item.copy());
    }

    public synchronized void updateProgress(String id, long bytes, long total) {
        ensureLoadedLocked();
        final DownloadItem item = items.get(id);
        if (item == null) {
            return;
        }
        item.setBytes(bytes);
        if (total > 0L) {
            item.setTotal(total);
        }
        item.touch();
        persistDeferredLocked();
        notifyLocked(item.copy());
    }

    public synchronized void updatePath(String id, String path) {
        ensureLoadedLocked();
        final DownloadItem item = items.get(id);
        if (item == null) {
            return;
        }
        item.setPath(path);
        item.touch();
        persistDeferredLocked();
        notifyLocked(item.copy());
    }

    /** Marks an item complete in one atomic state change. */
    public synchronized void markDone(String id, String path, long size) {
        ensureLoadedLocked();
        final DownloadItem item = items.get(id);
        if (item == null) {
            return;
        }
        if (path != null && !path.isEmpty()) {
            item.setPath(path);
        }
        if (size > 0L) {
            item.setBytes(size);
            item.setTotal(size);
        }
        item.setState(DownloadItem.STATE_DONE);
        item.setError("");
        item.touch();
        persistNowLocked();
        notifyLocked(item.copy());
    }

    /** Removes an item from the queue and returns the last snapshot. */
    public synchronized DownloadItem remove(String id) {
        ensureLoadedLocked();
        final DownloadItem removed = items.remove(id);
        if (removed == null) {
            return null;
        }
        persistNowLocked();
        final DownloadItem snapshot = removed.copy();
        notifyLocked(snapshot);
        return snapshot;
    }

    // ----------------------------------------------------------------- listeners

    public void addListener(Listener listener) {
        if (listener != null && !listeners.contains(listener)) {
            listeners.add(listener);
        }
    }

    public void removeListener(Listener listener) {
        if (listener != null) {
            listeners.remove(listener);
        }
    }

    // -------------------------------------------------------------- maintenance

    /**
     * Deletes {@code *.part} files that no queue item claims any more (leftovers
     * of cancelled downloads, cleared app data, crashes). Runs off the main
     * thread by the caller.
     */
    public void sweepOrphans(File dir) {
        if (dir == null || !dir.isDirectory()) {
            return;
        }
        final File[] parts = dir.listFiles((parent, name) -> name.endsWith(DownloadPaths.PART_SUFFIX));
        if (parts == null) {
            return;
        }
        final long now = System.currentTimeMillis();
        for (File part : parts) {
            final String name = part.getName();
            final String id = name.substring(0, name.length() - DownloadPaths.PART_SUFFIX.length());
            final DownloadItem item = get(id);
            if (item != null) {
                if (DownloadItem.STATE_QUEUED.equals(item.getState())
                        || DownloadItem.STATE_RUNNING.equals(item.getState())
                        || DownloadItem.STATE_PAUSED.equals(item.getState())) {
                    continue; // resumable: keep
                }
                DownloadPaths.deleteQuietly(part);
                continue;
            }
            // Unknown id: give a just-created transfer some slack before deleting.
            if (now - part.lastModified() > ORPHAN_GRACE_MS) {
                DownloadPaths.deleteQuietly(part);
            }
        }
    }

    // ---------------------------------------------------------------- internals

    private void notifyLocked(DownloadItem snapshot) {
        for (Listener listener : listeners) {
            try {
                listener.onDownloadChanged(snapshot);
            } catch (RuntimeException e) {
                Log.w(TAG, "download listener failed", e);
            }
        }
    }

    private void ensureLoadedLocked() {
        if (loaded) {
            return;
        }
        loaded = true;
        if (storeFile == null || !storeFile.isFile()) {
            return;
        }
        if (storeFile.length() > MAX_STORE_BYTES) {
            Log.w(TAG, "downloads.json is suspiciously large, quarantining");
            quarantineLocked();
            return;
        }
        final byte[] raw = readAll(storeFile);
        if (raw == null || raw.length == 0) {
            return;
        }
        try {
            final JSONObject root = new JSONObject(new String(raw, StandardCharsets.UTF_8));
            final JSONArray array = root.optJSONArray("items");
            for (int i = 0; array != null && i < array.length(); i++) {
                final JSONObject object = array.optJSONObject(i);
                final DownloadItem item = DownloadItem.fromJson(object);
                if (item == null) {
                    continue;
                }
                normalizeAfterLoad(item);
                items.put(item.getId(), item);
            }
        } catch (JSONException e) {
            Log.w(TAG, "downloads.json unreadable, starting with an empty queue", e);
            items.clear();
            quarantineLocked();
        }
    }

    /**
     * A RUNNING/QUEUED item cannot survive a process restart (its WorkManager
     * request either re-runs and flips it back to RUNNING, or it is gone), so it
     * is presented as PAUSED — the partial file is still resumable.
     */
    private void normalizeAfterLoad(DownloadItem item) {
        final String state = item.getState();
        if (DownloadItem.STATE_RUNNING.equals(state) || DownloadItem.STATE_QUEUED.equals(state)) {
            item.setState(DownloadItem.STATE_PAUSED);
            item.setError(DownloadStrings.STATUS_INTERRUPTED);
            item.touch();
            return;
        }
        if (DownloadItem.STATE_DONE.equals(state)) {
            final String path = item.getPath();
            if (path != null && !path.isEmpty()
                    && Environment.MEDIA_MOUNTED.equals(Environment.getExternalStorageState())) {
                if (!new File(path).isFile()) {
                    item.setState(DownloadItem.STATE_FAILED);
                    item.setError(DownloadStrings.ERR_MISSING_FILE);
                    item.touch();
                }
            }
        }
    }

    private void quarantineLocked() {
        if (storeFile == null) {
            return;
        }
        final File broken = new File(storeFile.getParentFile(), STORE_FILE + ".corrupt");
        if (!storeFile.renameTo(broken)) {
            DownloadPaths.deleteQuietly(storeFile);
        }
    }

    private void persistNowLocked() {
        writeLocked();
    }

    private void persistDeferredLocked() {
        if (saveScheduled) {
            return;
        }
        saveScheduled = true;
        try {
            ioExecutor.execute(() -> {
                synchronized (DownloadStatusStore.this) {
                    saveScheduled = false;
                    writeLocked();
                }
            });
        } catch (RuntimeException e) {
            saveScheduled = false;
            Log.w(TAG, "could not schedule download store write", e);
        }
    }

    private void writeLocked() {
        if (storeFile == null) {
            return;
        }
        final JSONArray array = new JSONArray();
        for (DownloadItem item : items.values()) {
            try {
                array.put(item.toJson());
            } catch (JSONException e) {
                Log.w(TAG, "could not serialise item " + item.getId(), e);
            }
        }
        final JSONObject root = new JSONObject();
        FileOutputStream out = null;
        File temp = null;
        try {
            root.put("version", VERSION);
            root.put("items", array);
            final File parent = storeFile.getParentFile();
            if (parent != null && !parent.isDirectory() && !parent.mkdirs()) {
                Log.w(TAG, "cannot create files dir for download store");
                return;
            }
            temp = new File(parent, TEMP_FILE);
            out = new FileOutputStream(temp);
            out.write(root.toString().getBytes(StandardCharsets.UTF_8));
            out.flush();
            out.getFD().sync();
        } catch (IOException | JSONException e) {
            Log.w(TAG, "could not write download store", e);
            DownloadPaths.deleteQuietly(temp);
            return;
        } finally {
            DownloadPaths.closeQuietly(out);
        }
        if (!temp.renameTo(storeFile)) {
            // POSIX rename replaces the target atomically; if the platform
            // refused, drop the old file and retry once (temp must still exist).
            DownloadPaths.deleteQuietly(storeFile);
            if (!temp.renameTo(storeFile)) {
                Log.w(TAG, "could not replace downloads.json");
                DownloadPaths.deleteQuietly(temp);
            }
        }
    }

    private static byte[] readAll(File file) {
        FileInputStream in = null;
        try {
            in = new FileInputStream(file);
            final ByteArrayOutputStream buffer = new ByteArrayOutputStream((int) Math.min(file.length(), 64 * 1024));
            final byte[] chunk = new byte[8 * 1024];
            int read;
            while ((read = in.read(chunk)) != -1) {
                buffer.write(chunk, 0, read);
                if (buffer.size() > MAX_STORE_BYTES) {
                    return null;
                }
            }
            return buffer.toByteArray();
        } catch (IOException e) {
            Log.w(TAG, "could not read download store", e);
            return null;
        } finally {
            DownloadPaths.closeQuietly(in);
        }
    }

    Context getContext() {
        return appContext;
    }
}
