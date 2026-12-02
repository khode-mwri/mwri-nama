/*
 * SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 MwriFlix — https://mwri.app
 */

package app.mwri.flix.download;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.DialogInterface;
import android.content.Intent;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.RectF;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import androidx.annotation.Nullable;
import androidx.appcompat.app.AlertDialog;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.content.FileProvider;

import app.mwri.flix.R;

import java.io.File;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Native download manager screen («دانلودهای من») — the user-facing half of the
 * offline download engine.
 *
 * <p>Deliberately a plain {@link AppCompatActivity} with a programmatic UI, like
 * {@code PlayerActivity}: the feature owns no layout or drawable resource files,
 * so it can never clash with another agent's resources. No WebView, no
 * RecyclerView — a {@link ScrollView} holding one {@link LinearLayout} of row
 * cards is enough for a download queue and needs no new dependency.</p>
 *
 * <p>Data flow (see {@link DownloadStatusStore} for the threading contract):</p>
 * <ul>
 *   <li>the store is the single source of truth; every read goes through
 *       {@link DownloadStatusStore#list()} / {@link DownloadStatusStore#get(String)},
 *       which return {@link DownloadItem#copy() copies} while holding the store
 *       monitor;</li>
 *   <li>push: while the screen is started it is registered as a
 *       {@link DownloadStatusStore.Listener}. The listener fires on whichever
 *       thread mutated the store (usually the WorkManager worker), so it only
 *       records the id and posts a drain to the UI thread — it never touches a
 *       view and never blocks the worker;</li>
 *   <li>pull: a 1 s tick re-reads the queue while the screen is resumed. It is a
 *       reconciliation safety net (missed notification, process-restart
 *       normalisation, disk state) and, because {@link Row#apply} only writes a
 *       view when its value actually changed, it never flickers or rebuilds the
 *       list;</li>
 *   <li>backgrounded: the listener is removed and the tick stops in
 *       {@link #onStop()}; {@link #onStart()} re-reads everything. Nothing runs
 *       while the screen is not visible.</li>
 * </ul>
 *
 * <p>Every mutation mirrors {@code MwriDownloadPlugin} exactly (state first, then
 * the WorkManager request), so the web layer, the notification actions and this
 * screen can never disagree about what a pause/cancel means.</p>
 */
public class DownloadManagerActivity extends AppCompatActivity {

    private static final String TAG = "MwriDownloadManager";

    // ---- palette (shared with the web player / native player) -----------------

    private static final int COLOR_BG = 0xFF0B0D12;
    private static final int COLOR_CARD = 0xFF141822;
    private static final int COLOR_CARD_STROKE = 0xFF1E2433;
    private static final int COLOR_DIVIDER = 0xFF1B2029;
    private static final int COLOR_TRACK = 0xFF232838;
    private static final int COLOR_TEXT = 0xFFF2F4F8;
    private static final int COLOR_TEXT_DIM = 0xFF9BA6B8;
    private static final int COLOR_GOLD = 0xFFF5C45E;
    private static final int COLOR_GREEN = 0xFF35D07F;
    private static final int COLOR_RED = 0xFFE50914;
    private static final int COLOR_BLUE = 0xFF5B8DEF;
    private static final int COLOR_MUTED = 0xFF8FA0B8;
    private static final int COLOR_MUTED_DIM = 0xFF6B7684;

    /** Poster/initial tile palette; the index is derived from the item id. */
    private static final int[] POSTER_COLORS = {
            0xFF2A3550, 0xFF3A2B45, 0xFF1F3B36, 0xFF3B3327, 0xFF2A2F45, 0xFF3A2A2A
    };

    /** Reconciliation period while the screen is resumed. */
    private static final long TICK_MS = 1000L;

    private static final int ACTION_PLAY = 1;
    private static final int ACTION_PAUSE = 2;
    private static final int ACTION_RESUME = 3;
    private static final int ACTION_CANCEL = 4;
    private static final int ACTION_DELETE = 5;

    // ---- state ---------------------------------------------------------------

    private final Handler uiHandler = new Handler(Looper.getMainLooper());

    /** File deletions run off the UI thread; daemon so it can never block exit. */
    private final ExecutorService fileExecutor = Executors.newSingleThreadExecutor(runnable -> {
        final Thread thread = new Thread(runnable, "mwri-dl-ui-files");
        thread.setDaemon(true);
        return thread;
    });

    @Nullable
    private DownloadStatusStore store;

    /** Ids reported by the store listener; drained on the UI thread. */
    private final Set<String> pendingIds =
            Collections.newSetFromMap(new ConcurrentHashMap<String, Boolean>());

    /** Rows by item id, in display order (newest first). */
    private final Map<String, Row> rows = new LinkedHashMap<>();

    private final Runnable drainRunnable = new Runnable() {
        @Override
        public void run() {
            drainPending();
        }
    };

    private final Runnable tickRunnable = new Runnable() {
        @Override
        public void run() {
            if (destroyed || !started) {
                return;
            }
            refreshAll();
            uiHandler.postDelayed(this, TICK_MS);
        }
    };

    /** Registered only between onStart() and onStop(). */
    private final DownloadStatusStore.Listener storeListener = item -> {
        if (item == null) {
            return;
        }
        final String id = item.getId();
        if (id == null || id.isEmpty()) {
            return;
        }
        // Any thread may be here (worker / plugin / UI). Record and leave.
        pendingIds.add(id);
        uiHandler.post(drainRunnable);
    };

    // ---- views ---------------------------------------------------------------

    @Nullable
    private FrameLayout rootView;
    @Nullable
    private LinearLayout rowsContainer;
    @Nullable
    private ScrollView scrollView;
    @Nullable
    private LinearLayout emptyStateView;
    @Nullable
    private TextView spaceUsedView;
    @Nullable
    private TextView clearDoneView;
    @Nullable
    private AlertDialog activeDialog;

    // ---- lifecycle flags -----------------------------------------------------

    private boolean started;
    private boolean listening;
    private boolean destroyed;

    // =============================================================================================
    // Entry points
    // =============================================================================================

    /**
     * Opens the manager from any context. Kept here so the intent lives next to
     * the activity and the plugin only has to know one entry point.
     */
    public static void start(@Nullable Context context) {
        if (context == null) {
            return;
        }
        final Intent intent = new Intent(context, DownloadManagerActivity.class);
        if (!(context instanceof Activity)) {
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        }
        context.startActivity(intent);
    }

    @Override
    protected void onCreate(@Nullable Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        configureWindow();

        // Same as MwriDownloadPlugin#load(): the store loads downloads.json on
        // first access. It is bounded (4 MB) and already cached after the first
        // call in this process, so the UI thread cost is one small disk read at
        // most; doing it here keeps the first frame consistent with the queue.
        store = DownloadStatusStore.getInstance(getApplicationContext());

        try {
            setContentView(buildContentView());
        } catch (RuntimeException e) {
            Log.e(TAG, "cannot build the download manager UI", e);
            Toast.makeText(this, R.string.download_action_failed, Toast.LENGTH_SHORT).show();
            finish();
            return;
        }

        refreshAll();
    }

    @Override
    protected void onStart() {
        super.onStart();
        started = true;
        final DownloadStatusStore current = store;
        if (current != null && !listening) {
            current.addListener(storeListener);
            listening = true;
        }
        // Whatever happened while the screen was not visible is reconciled here.
        refreshAll();
        uiHandler.removeCallbacks(tickRunnable);
        uiHandler.postDelayed(tickRunnable, TICK_MS);
    }

    @Override
    protected void onStop() {
        started = false;
        stopListening();
        uiHandler.removeCallbacks(tickRunnable);
        uiHandler.removeCallbacks(drainRunnable);
        pendingIds.clear();
        super.onStop();
    }

    @Override
    protected void onDestroy() {
        destroyed = true;
        started = false;
        stopListening();
        uiHandler.removeCallbacksAndMessages(null);
        dismissActiveDialog();
        rows.clear();
        try {
            // shutdown(), not shutdownNow(): a file deletion queued by the last
            // tap must still run, otherwise a removed item would leave its .mp4
            // behind with nothing in the queue pointing at it. The worker thread
            // is a daemon, so it can never keep the process alive.
            fileExecutor.shutdown();
        } catch (RuntimeException e) {
            Log.w(TAG, "cannot stop the file executor", e);
        }
        super.onDestroy();
    }

    private void stopListening() {
        final DownloadStatusStore current = store;
        if (current != null && listening) {
            current.removeListener(storeListener);
        }
        listening = false;
    }

    private void configureWindow() {
        getWindow().setBackgroundDrawable(new ColorDrawable(COLOR_BG));
        getWindow().setStatusBarColor(COLOR_BG);
        getWindow().setNavigationBarColor(COLOR_BG);
        // The screen never sleeps on its own, but it must not light up the device
        // either; KEEP_SCREEN_ON is deliberately not set here.
        getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    }

    // =============================================================================================
    // Data reconciliation
    // =============================================================================================

    /** Full reconciliation: queue order, row set, every row and the header. */
    private void refreshAll() {
        final DownloadStatusStore current = store;
        if (current == null || destroyed) {
            return;
        }
        final List<DownloadItem> items;
        try {
            items = current.list();
        } catch (RuntimeException e) {
            Log.w(TAG, "cannot read the download queue", e);
            return;
        }
        // Newest first: the item the user just queued is the one on top.
        Collections.sort(items, new Comparator<DownloadItem>() {
            @Override
            public int compare(DownloadItem left, DownloadItem right) {
                return Long.compare(right.getCreatedAt(), left.getCreatedAt());
            }
        });

        if (needsRebuild(items)) {
            rebuildRows(items);
        } else {
            for (DownloadItem item : items) {
                final Row row = rows.get(item.getId());
                if (row != null) {
                    row.apply(item);
                }
            }
        }
        updateSummary(items);
        updateEmptyState();
    }

    /** True when the set or the order of ids differs from what is on screen. */
    private boolean needsRebuild(List<DownloadItem> items) {
        if (items.size() != rows.size()) {
            return true;
        }
        int index = 0;
        for (String id : rows.keySet()) {
            if (index >= items.size() || !id.equals(items.get(index).getId())) {
                return true;
            }
            index++;
        }
        return false;
    }

    /** Full rebuild — only when an item appeared or disappeared. */
    private void rebuildRows(List<DownloadItem> items) {
        final LinearLayout container = rowsContainer;
        if (container == null) {
            return;
        }
        container.removeAllViews();
        rows.clear();
        for (DownloadItem item : items) {
            final Row row = new Row(item);
            rows.put(item.getId(), row);
            final LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            params.bottomMargin = dp(10);
            container.addView(row.card, params);
        }
    }

    /** Drains the ids the listener reported; every one is re-read from the store. */
    private void drainPending() {
        if (destroyed || !started) {
            pendingIds.clear();
            return;
        }
        if (pendingIds.isEmpty()) {
            return;
        }
        final List<String> ids = new ArrayList<>(pendingIds);
        pendingIds.clear();
        for (String id : ids) {
            syncOne(id);
        }
        final DownloadStatusStore current = store;
        if (current != null) {
            try {
                updateSummary(current.list());
            } catch (RuntimeException e) {
                Log.w(TAG, "cannot refresh the space summary", e);
            }
        }
        updateEmptyState();
    }

    /**
     * Brings one row in line with the store. A missing item means "removed", not
     * "unknown", so the row is dropped instead of left behind.
     */
    private void syncOne(String id) {
        final DownloadStatusStore current = store;
        if (current == null || id == null || id.isEmpty()) {
            return;
        }
        final DownloadItem item;
        try {
            item = current.get(id);
        } catch (RuntimeException e) {
            Log.w(TAG, "cannot read download " + id, e);
            return;
        }
        if (item == null) {
            removeRow(id);
            return;
        }
        final Row existing = rows.get(id);
        if (existing != null) {
            existing.apply(item);
            return;
        }
        // A new item: rebuild once so the order stays correct.
        refreshAll();
    }

    private void removeRow(String id) {
        final Row row = rows.remove(id);
        if (row == null) {
            return;
        }
        final LinearLayout container = rowsContainer;
        if (container != null) {
            container.removeView(row.card);
        }
    }

    // =============================================================================================
    // Header
    // =============================================================================================

    private void updateSummary(List<DownloadItem> items) {
        long used = 0L;
        int done = 0;
        for (DownloadItem item : items) {
            final String state = item.getState();
            if (DownloadItem.STATE_CANCELED.equals(state)) {
                // Cancelled items keep no bytes on disk (the .part was deleted).
                continue;
            }
            used += Math.max(0L, item.getBytes());
            if (DownloadItem.STATE_DONE.equals(state)) {
                done += 1;
            }
        }
        final TextView space = spaceUsedView;
        if (space != null) {
            space.setText(getString(R.string.download_manager_space_used, formatBytes(used)));
        }
        final TextView clear = clearDoneView;
        if (clear != null) {
            clear.setEnabled(done > 0);
            clear.setAlpha(done > 0 ? 1f : 0.4f);
        }
    }

    private void updateEmptyState() {
        final boolean empty = rows.isEmpty();
        final LinearLayout emptyView = emptyStateView;
        final ScrollView scroll = scrollView;
        if (emptyView != null) {
            emptyView.setVisibility(empty ? View.VISIBLE : View.GONE);
        }
        if (scroll != null) {
            scroll.setVisibility(empty ? View.GONE : View.VISIBLE);
        }
    }

    // =============================================================================================
    // Actions
    // =============================================================================================

    /** Single entry point for every row button: the item is re-read at click time. */
    private void act(String id, int action) {
        final DownloadStatusStore current = store;
        if (current == null) {
            return;
        }
        final DownloadItem item;
        try {
            item = current.get(id);
        } catch (RuntimeException e) {
            Log.w(TAG, "cannot read download " + id, e);
            return;
        }
        if (item == null) {
            Toast.makeText(this, R.string.download_action_unavailable, Toast.LENGTH_SHORT).show();
            refreshAll();
            return;
        }
        switch (action) {
            case ACTION_PLAY:
                openFile(item);
                break;
            case ACTION_PAUSE:
                pauseItem(item);
                break;
            case ACTION_RESUME:
                resumeItem(item);
                break;
            case ACTION_CANCEL:
                confirmCancel(item);
                break;
            case ACTION_DELETE:
                confirmDelete(item);
                break;
            default:
                break;
        }
    }

    /** Stops the transfer and keeps the partial file (resumable). */
    private void pauseItem(DownloadItem item) {
        if (DownloadItem.STATE_DONE.equals(item.getState())) {
            return;
        }
        try {
            // State first, exactly like the plugin: the worker's onStopped() then
            // knows this is a pause, not a cancel, and keeps the .part file.
            store.updateState(item.getId(), DownloadItem.STATE_PAUSED, "");
            DownloadScheduler.cancel(this, item.getId());
            refreshAll();
        } catch (RuntimeException e) {
            onActionFailed("pause", e);
        }
    }

    /** Queues a paused/failed item again; the worker resumes from the .part file. */
    private void resumeItem(DownloadItem item) {
        if (DownloadItem.STATE_DONE.equals(item.getState())) {
            return;
        }
        try {
            final DownloadStatusStore current = store;
            current.updateState(item.getId(), DownloadItem.STATE_QUEUED, "");
            final DownloadItem queued = current.get(item.getId());
            if (queued == null) {
                return;
            }
            DownloadScheduler.enqueue(this, queued);
            refreshAll();
        } catch (RuntimeException e) {
            onActionFailed("resume", e);
        }
    }

    /** Cancels the transfer, deletes its .part file and keeps the row as «لغو شد». */
    private void cancelItem(DownloadItem item) {
        if (DownloadItem.STATE_DONE.equals(item.getState())) {
            return;
        }
        try {
            store.updateState(item.getId(), DownloadItem.STATE_CANCELED, "");
            DownloadScheduler.cancel(this, item.getId());
            deleteFilesAsync(item.getId(), null);
            refreshAll();
        } catch (RuntimeException e) {
            onActionFailed("cancel", e);
        }
    }

    /** Removes the queue entry and the file(s) it owns. */
    private void removeItem(DownloadItem item) {
        try {
            DownloadScheduler.cancel(this, item.getId());
            store.remove(item.getId());
            deleteFilesAsync(item.getId(), item.getPath());
            refreshAll();
        } catch (RuntimeException e) {
            onActionFailed("remove", e);
        }
    }

    /** «پاک‌کردن موارد تمام‌شده»: drops every DONE row and its file. */
    private void clearDoneItems() {
        final DownloadStatusStore current = store;
        if (current == null) {
            return;
        }
        final List<DownloadItem> done = new ArrayList<>();
        try {
            for (DownloadItem item : current.list()) {
                if (DownloadItem.STATE_DONE.equals(item.getState())) {
                    done.add(item);
                }
            }
        } catch (RuntimeException e) {
            onActionFailed("list", e);
            return;
        }
        if (done.isEmpty()) {
            Toast.makeText(this, R.string.download_confirm_clear_none, Toast.LENGTH_SHORT).show();
            return;
        }
        final DialogInterface.OnClickListener positive = (dialog, which) -> {
            dismissActiveDialog();
            for (DownloadItem item : done) {
                try {
                    current.remove(item.getId());
                    deleteFilesAsync(item.getId(), item.getPath());
                } catch (RuntimeException e) {
                    onActionFailed("clear", e);
                    break;
                }
            }
            refreshAll();
        };
        showConfirm(getString(R.string.download_confirm_clear_title),
                getString(R.string.download_confirm_clear_message,
                        persianDigits(String.valueOf(done.size()))),
                positive);
    }

    private void confirmCancel(DownloadItem item) {
        showConfirm(getString(R.string.download_confirm_cancel_title),
                getString(R.string.download_confirm_cancel_message, displayTitle(item)),
                (dialog, which) -> {
                    dismissActiveDialog();
                    cancelItem(item);
                });
    }

    private void confirmDelete(DownloadItem item) {
        showConfirm(getString(R.string.download_confirm_delete_title),
                getString(R.string.download_confirm_delete_message, displayTitle(item)),
                (dialog, which) -> {
                    dismissActiveDialog();
                    removeItem(item);
                });
    }

    private void showConfirm(String title, String message, DialogInterface.OnClickListener positive) {
        dismissActiveDialog();
        try {
            final AlertDialog.Builder builder = new AlertDialog.Builder(this);
            builder.setTitle(title);
            builder.setMessage(message);
            builder.setPositiveButton(getString(R.string.download_confirm_yes), positive);
            builder.setNegativeButton(getString(R.string.download_confirm_no), (dialog, which) ->
                    dismissActiveDialog());
            final AlertDialog dialog = builder.create();
            dialog.setOnDismissListener(d -> activeDialog = null);
            activeDialog = dialog;
            dialog.show();
            if (dialog.getWindow() != null) {
                dialog.getWindow().getDecorView().setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
            }
        } catch (RuntimeException e) {
            Log.w(TAG, "cannot show the confirmation dialog", e);
            // Never dead-end the action because a dialog failed.
            dismissActiveDialog();
            positive.onClick(null, DialogInterface.BUTTON_POSITIVE);
        }
    }

    private void dismissActiveDialog() {
        final AlertDialog dialog = activeDialog;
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

    /**
     * Opens a finished download with the system viewer, exactly like
     * {@code MwriDownloadPlugin#openFile} (same FileProvider authority, same
     * read permission grant), so both entry points behave identically.
     */
    private void openFile(DownloadItem item) {
        if (!DownloadItem.STATE_DONE.equals(item.getState())) {
            Toast.makeText(this, R.string.download_action_not_done, Toast.LENGTH_SHORT).show();
            return;
        }
        final String path = item.getPath();
        final File file = path == null || path.isEmpty() ? null : new File(path);
        if (file == null) {
            Toast.makeText(this, R.string.download_action_no_file, Toast.LENGTH_SHORT).show();
            return;
        }
        final Uri uri;
        try {
            uri = FileProvider.getUriForFile(this, getPackageName() + ".fileprovider", file);
        } catch (IllegalArgumentException e) {
            // Same failure mode as the plugin: res/xml/file_paths.xml must declare
            // <external-files-path>, otherwise the provider refuses the path.
            Log.e(TAG, "FileProvider is not configured for " + file.getAbsolutePath(), e);
            Toast.makeText(this, R.string.download_action_no_file, Toast.LENGTH_SHORT).show();
            return;
        }
        final Intent view = new Intent(Intent.ACTION_VIEW);
        view.setDataAndType(uri, DownloadPaths.mimeTypeFor(file));
        view.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        try {
            startActivity(view);
        } catch (ActivityNotFoundException e) {
            Toast.makeText(this, R.string.download_action_no_app, Toast.LENGTH_SHORT).show();
        } catch (RuntimeException e) {
            Log.w(TAG, "could not open " + uri, e);
            Toast.makeText(this, R.string.download_action_failed, Toast.LENGTH_SHORT).show();
        }
    }

    private void deleteFilesAsync(String id, @Nullable String finalPath) {
        final String path = finalPath;
        // Captured outside the runnable so the task can never hold the activity.
        final Context appContext = getApplicationContext();
        try {
            fileExecutor.execute(() -> {
                try {
                    final File dir = DownloadPaths.downloadsDir(appContext);
                    if (dir != null) {
                        DownloadPaths.deleteQuietly(DownloadPaths.partFile(dir, id));
                    }
                    if (path != null && !path.isEmpty()) {
                        DownloadPaths.deleteQuietly(new File(path));
                    }
                } catch (RuntimeException e) {
                    Log.w(TAG, "could not delete the files of " + id, e);
                }
            });
        } catch (RuntimeException e) {
            Log.w(TAG, "cannot schedule the file deletion", e);
        }
    }

    private void onActionFailed(String action, RuntimeException error) {
        Log.w(TAG, action + " failed", error);
        Toast.makeText(this, R.string.download_action_failed, Toast.LENGTH_SHORT).show();
        refreshAll();
    }

    // =============================================================================================
    // View construction (all of it programmatic: no layout resources)
    // =============================================================================================

    private View buildContentView() {
        final FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(COLOR_BG);
        root.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        // Edge-to-edge is enforced from targetSdk 35 on; fitsSystemWindows keeps the
        // content clear of the status/navigation bars without an insets dependency.
        root.setFitsSystemWindows(true);
        rootView = root;

        final LinearLayout column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        column.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        root.addView(column, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        column.addView(buildHeader(), new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        column.addView(buildSummaryBar(), new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        column.addView(buildDivider(), new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, dp(1)));

        final FrameLayout content = new FrameLayout(this);
        content.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        column.addView(content, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f));

        final ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setClipToPadding(false);
        scroll.setPadding(dp(14), dp(12), dp(14), dp(14));
        scrollView = scroll;
        content.addView(scroll, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        final LinearLayout list = new LinearLayout(this);
        list.setOrientation(LinearLayout.VERTICAL);
        list.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        rowsContainer = list;
        // FrameLayout.LayoutParams (not ScrollView.LayoutParams): ScrollView's
        // checkLayoutParams() requires exactly FrameLayout.LayoutParams, and this
        // type is guaranteed to exist on every API level.
        scroll.addView(list, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT));

        final LinearLayout empty = buildEmptyState();
        emptyStateView = empty;
        content.addView(empty, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        updateEmptyState();
        return root;
    }

    private View buildHeader() {
        final LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        bar.setPadding(dp(14), dp(12), dp(14), dp(6));

        final TextView back = pillButton(getString(R.string.download_manager_back), COLOR_TEXT_DIM);
        back.setContentDescription(getString(R.string.download_manager_back));
        back.setOnClickListener(v -> finish());
        bar.addView(back, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, dp(36)));

        final TextView title = new TextView(this);
        title.setText(getString(R.string.download_manager_title));
        title.setTextColor(COLOR_TEXT);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f);
        title.setTypeface(title.getTypeface(), android.graphics.Typeface.BOLD);
        title.setGravity(Gravity.CENTER);
        title.setSingleLine(true);
        title.setEllipsize(android.text.TextUtils.TruncateAt.END);
        title.setPadding(dp(10), 0, dp(10), 0);
        bar.addView(title, new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        // Balances the back button so the title stays optically centred.
        final View spacer = new View(this);
        bar.addView(spacer, new LinearLayout.LayoutParams(dp(72), dp(36)));

        return bar;
    }

    private View buildSummaryBar() {
        final LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        bar.setPadding(dp(16), 0, dp(14), dp(10));

        final TextView space = new TextView(this);
        space.setText(getString(R.string.download_manager_space_used,
                formatBytes(0L)));
        space.setTextColor(COLOR_TEXT_DIM);
        space.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        space.setSingleLine(true);
        spaceUsedView = space;
        bar.addView(space, new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        final TextView clear = pillButton(getString(R.string.download_manager_clear_done), COLOR_GOLD);
        clear.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        clear.setOnClickListener(v -> clearDoneItems());
        clearDoneView = clear;
        bar.addView(clear, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, dp(32)));

        return bar;
    }

    private View buildDivider() {
        final View divider = new View(this);
        divider.setBackgroundColor(COLOR_DIVIDER);
        return divider;
    }

    private LinearLayout buildEmptyState() {
        final LinearLayout empty = new LinearLayout(this);
        empty.setOrientation(LinearLayout.VERTICAL);
        empty.setGravity(Gravity.CENTER);
        empty.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        empty.setPadding(dp(28), dp(24), dp(28), dp(24));
        empty.setVisibility(View.GONE);

        final TextView glyph = new TextView(this);
        // U+2B07, written as an escape so the compile never depends on the
        // source encoding for a glyph that must render exactly.
        glyph.setText("\u2B07");
        glyph.setTextColor(COLOR_MUTED_DIM);
        glyph.setTextSize(TypedValue.COMPLEX_UNIT_SP, 40f);
        glyph.setGravity(Gravity.CENTER);
        empty.addView(glyph, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        final TextView title = new TextView(this);
        title.setText(getString(R.string.download_manager_empty_title));
        title.setTextColor(COLOR_TEXT);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f);
        title.setTypeface(title.getTypeface(), android.graphics.Typeface.BOLD);
        title.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams titleParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        titleParams.topMargin = dp(12);
        empty.addView(title, titleParams);

        final TextView hint = new TextView(this);
        hint.setText(getString(R.string.download_manager_empty_hint));
        hint.setTextColor(COLOR_TEXT_DIM);
        hint.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
        hint.setGravity(Gravity.CENTER);
        hint.setLineSpacing(dp(4), 1f);
        LinearLayout.LayoutParams hintParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        hintParams.topMargin = dp(8);
        empty.addView(hint, hintParams);

        final TextView back = pillButton(getString(R.string.download_manager_back_app), COLOR_TEXT);
        back.setOnClickListener(v -> finish());
        LinearLayout.LayoutParams backParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, dp(38));
        backParams.topMargin = dp(18);
        empty.addView(back, backParams);

        return empty;
    }

    // =============================================================================================
    // Row
    // =============================================================================================

    /**
     * One queue entry: poster tile, title, meta line, state chip, thin progress
     * line and the per-state action buttons.
     *
     * <p>{@link #apply} is the only writer of the row's views. It compares each
     * value against what is already on screen and touches the view only when the
     * value changed, so a 1 s reconciliation (or a progress burst from the
     * worker) updates numbers in place — the list is never rebuilt.</p>
     */
    private final class Row {

        final String id;
        final LinearLayout card;
        final TextView posterView;
        final TextView titleView;
        final TextView metaView;
        final TextView chipView;
        final TextView detailView;
        final ProgressLine progress;
        final TextView playView;
        final TextView pauseView;
        final TextView resumeView;
        final TextView cancelView;
        final TextView deleteView;

        private String lastTitle;
        private String lastMeta;
        private String lastChip;
        private String lastDetail;
        private String lastState;

        Row(DownloadItem item) {
            this.id = item.getId();

            card = new LinearLayout(DownloadManagerActivity.this);
            card.setOrientation(LinearLayout.VERTICAL);
            card.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
            card.setBackground(cardBackground());
            card.setPadding(dp(12), dp(12), dp(12), dp(10));

            final LinearLayout header = new LinearLayout(DownloadManagerActivity.this);
            header.setOrientation(LinearLayout.HORIZONTAL);
            header.setGravity(Gravity.TOP);
            header.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);

            posterView = new TextView(DownloadManagerActivity.this);
            posterView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f);
            posterView.setTextColor(COLOR_TEXT);
            posterView.setGravity(Gravity.CENTER);
            posterView.setSingleLine(true);
            header.addView(posterView, new LinearLayout.LayoutParams(dp(52), dp(52)));

            final LinearLayout info = new LinearLayout(DownloadManagerActivity.this);
            info.setOrientation(LinearLayout.VERTICAL);
            info.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
            info.setPadding(dp(10), 0, 0, 0);
            header.addView(info, new LinearLayout.LayoutParams(
                    0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

            titleView = new TextView(DownloadManagerActivity.this);
            titleView.setTextColor(COLOR_TEXT);
            titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f);
            titleView.setTypeface(titleView.getTypeface(), android.graphics.Typeface.BOLD);
            titleView.setMaxLines(2);
            titleView.setEllipsize(android.text.TextUtils.TruncateAt.END);
            info.addView(titleView, new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

            metaView = new TextView(DownloadManagerActivity.this);
            metaView.setTextColor(COLOR_TEXT_DIM);
            metaView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
            metaView.setSingleLine(true);
            metaView.setEllipsize(android.text.TextUtils.TruncateAt.END);
            LinearLayout.LayoutParams metaParams = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            metaParams.topMargin = dp(3);
            info.addView(metaView, metaParams);

            chipView = new TextView(DownloadManagerActivity.this);
            chipView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
            chipView.setGravity(Gravity.CENTER);
            chipView.setPadding(dp(9), dp(3), dp(9), dp(3));
            chipView.setSingleLine(true);
            LinearLayout.LayoutParams chipParams = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            chipParams.topMargin = dp(6);
            info.addView(chipView, chipParams);

            card.addView(header, new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

            detailView = new TextView(DownloadManagerActivity.this);
            detailView.setTextColor(COLOR_MUTED);
            detailView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
            detailView.setVisibility(View.GONE);
            detailView.setPadding(0, dp(6), 0, 0);
            detailView.setMaxLines(2);
            detailView.setEllipsize(android.text.TextUtils.TruncateAt.END);
            card.addView(detailView, new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

            progress = new ProgressLine(DownloadManagerActivity.this);
            LinearLayout.LayoutParams progressParams = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, dp(4));
            progressParams.topMargin = dp(10);
            card.addView(progress, progressParams);

            final LinearLayout actions = new LinearLayout(DownloadManagerActivity.this);
            actions.setOrientation(LinearLayout.HORIZONTAL);
            actions.setGravity(Gravity.CENTER_VERTICAL);
            actions.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
            LinearLayout.LayoutParams actionsParams = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            actionsParams.topMargin = dp(9);
            card.addView(actions, actionsParams);

            playView = rowAction(getString(R.string.download_action_play), COLOR_GREEN,
                    ACTION_PLAY);
            pauseView = rowAction(getString(R.string.download_action_pause), COLOR_TEXT_DIM,
                    ACTION_PAUSE);
            resumeView = rowAction(getString(R.string.download_action_resume), COLOR_GOLD,
                    ACTION_RESUME);
            cancelView = rowAction(getString(R.string.download_action_cancel), COLOR_TEXT_DIM,
                    ACTION_CANCEL);
            deleteView = rowAction(getString(R.string.download_action_delete), COLOR_RED,
                    ACTION_DELETE);

            actions.addView(playView, actionParams());
            actions.addView(pauseView, actionParams());
            actions.addView(resumeView, actionParams());
            actions.addView(cancelView, actionParams());
            actions.addView(deleteView, actionParams());

            apply(item);
        }

        private TextView rowAction(String label, int color, int action) {
            final TextView view = pillButton(label, color);
            view.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
            view.setVisibility(View.GONE);
            view.setOnClickListener(v -> act(id, action));
            return view;
        }

        private LinearLayout.LayoutParams actionParams() {
            final LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT, dp(32));
            params.leftMargin = dp(6);
            params.rightMargin = dp(6);
            return params;
        }

        /** Idempotent: writes only what changed since the previous snapshot. */
        void apply(DownloadItem item) {
            final String state = item.getState();

            final String title = displayTitle(item);
            if (!title.equals(lastTitle)) {
                lastTitle = title;
                titleView.setText(title);
            }
            final String initial = initialOf(title);
            if (!initial.contentEquals(posterView.getText())) {
                posterView.setText(initial);
                posterView.setBackground(posterBackground(id));
            }

            final String meta = metaText(item);
            if (!meta.equals(lastMeta)) {
                lastMeta = meta;
                metaView.setText(meta);
            }

            // The chip colour is derived from the state, so the comparison key
            // carries both: two states can render the same label («در صف» twice
            // would not, but «در حال دانلود» with and without a percentage can).
            final String chip = chipText(item);
            final String chipKey = state + "|" + chip;
            if (!chipKey.equals(lastChip)) {
                lastChip = chipKey;
                chipView.setText(chip);
                chipView.setTextColor(colorForState(state));
                chipView.setBackground(chipBackground(colorForState(state)));
            }

            final String error = item.getError() == null ? "" : item.getError().trim();
            final String detail = DownloadItem.STATE_DONE.equals(state) ? "" : error;
            if (!detail.equals(lastDetail)) {
                lastDetail = detail;
                detailView.setText(detail);
                detailView.setVisibility(detail.isEmpty() ? View.GONE : View.VISIBLE);
            }

            progress.setPercent(item.percent());
            progress.setFillColor(colorForState(state));

            if (!state.equals(lastState)) {
                lastState = state;
                applyActionVisibility(state);
            }
        }

        private void applyActionVisibility(String state) {
            final boolean done = DownloadItem.STATE_DONE.equals(state);
            final boolean failed = DownloadItem.STATE_FAILED.equals(state);
            final boolean canceled = DownloadItem.STATE_CANCELED.equals(state);
            final boolean paused = DownloadItem.STATE_PAUSED.equals(state);
            final boolean active = DownloadItem.STATE_QUEUED.equals(state)
                    || DownloadItem.STATE_RUNNING.equals(state);

            // Exactly the buttons that make sense for this state: a paused row
            // offers «ادامه» rather than «توقف», an active one the opposite.
            setVisible(playView, done);
            setVisible(pauseView, active);
            setVisible(resumeView, paused || failed);
            setVisible(cancelView, active || paused);
            setVisible(deleteView, paused || failed || done || canceled);
        }
    }

    // =============================================================================================
    // Row content helpers
    // =============================================================================================

    private String displayTitle(DownloadItem item) {
        final String raw = item.getTitle() == null ? "" : item.getTitle().trim();
        return raw.isEmpty() ? getString(R.string.download_untitled) : raw;
    }

    private String metaText(DownloadItem item) {
        final String quality = item.getQuality() == null ? "" : item.getQuality().trim();
        final String size = sizeText(item);
        if (quality.isEmpty()) {
            return size;
        }
        // Middle dot separator: punctuation, identical in both languages.
        return quality + " \u00B7 " + size;
    }

    private String sizeText(DownloadItem item) {
        final long total = item.getTotal();
        if (total > 0L) {
            return formatBytes(total);
        }
        final long bytes = item.getBytes();
        if (bytes > 0L) {
            return formatBytes(bytes);
        }
        return getString(R.string.download_size_unknown);
    }

    private String chipText(DownloadItem item) {
        final String state = item.getState();
        if (DownloadItem.STATE_RUNNING.equals(state)) {
            if (item.getTotal() <= 0L) {
                return getString(R.string.download_state_running);
            }
            return getString(R.string.download_state_running_percent,
                    persianDigits(String.valueOf(item.percent())));
        }
        if (DownloadItem.STATE_QUEUED.equals(state)) {
            return getString(R.string.download_state_queued);
        }
        if (DownloadItem.STATE_PAUSED.equals(state)) {
            return getString(R.string.download_state_paused);
        }
        if (DownloadItem.STATE_DONE.equals(state)) {
            return getString(R.string.download_state_done);
        }
        if (DownloadItem.STATE_CANCELED.equals(state)) {
            return getString(R.string.download_state_canceled);
        }
        return getString(R.string.download_state_failed);
    }

    private int colorForState(String state) {
        if (DownloadItem.STATE_DONE.equals(state)) {
            return COLOR_GREEN;
        }
        if (DownloadItem.STATE_RUNNING.equals(state)) {
            return COLOR_GOLD;
        }
        if (DownloadItem.STATE_PAUSED.equals(state)) {
            return COLOR_MUTED;
        }
        if (DownloadItem.STATE_CANCELED.equals(state)) {
            return COLOR_MUTED_DIM;
        }
        if (DownloadItem.STATE_FAILED.equals(state)) {
            return COLOR_RED;
        }
        return COLOR_BLUE;
    }

    private static String initialOf(String title) {
        if (title == null) {
            return "?";
        }
        final String trimmed = title.trim();
        if (trimmed.isEmpty()) {
            return "?";
        }
        final int end = trimmed.offsetByCodePoints(0, 1);
        return trimmed.substring(0, end);
    }

    // =============================================================================================
    // Formatting
    // =============================================================================================

    /**
     * Human readable size with Persian digits and the Persian decimal separator
     * (U+066B). Numbers are formatted with {@link Locale#US} first so the digits
     * are ASCII before they are mapped, which keeps the result identical on every
     * device locale.
     */
    private String formatBytes(long bytes) {
        if (bytes <= 0L) {
            return getString(R.string.download_size_value,
                    persianDigits("0"), getString(R.string.download_unit_byte));
        }
        if (bytes < 1024L) {
            return getString(R.string.download_size_value,
                    persianDigits(String.valueOf(bytes)), getString(R.string.download_unit_byte));
        }
        final double kib = bytes / 1024.0d;
        final String unit;
        final double value;
        if (kib < 1024.0d) {
            unit = getString(R.string.download_unit_kilobyte);
            value = kib;
        } else {
            final double mib = kib / 1024.0d;
            if (mib < 1024.0d) {
                unit = getString(R.string.download_unit_megabyte);
                value = mib;
            } else {
                unit = getString(R.string.download_unit_gigabyte);
                value = mib / 1024.0d;
            }
        }
        final String pattern = value < 10.0d ? "%.1f" : "%.0f";
        return getString(R.string.download_size_value,
                persianDigits(String.format(Locale.US, pattern, value)), unit);
    }

    /** ASCII digits → Persian digits, and '.' → '٫'. Leaves everything else alone. */
    static String persianDigits(String text) {
        if (text == null || text.isEmpty()) {
            return "";
        }
        final StringBuilder out = new StringBuilder(text.length());
        for (int i = 0; i < text.length(); i++) {
            final char c = text.charAt(i);
            if (c >= '0' && c <= '9') {
                out.append((char) ('\u06F0' + (c - '0')));
            } else if (c == '.') {
                out.append('\u066B');
            } else if (c == ',') {
                out.append('\u066C');
            } else {
                out.append(c);
            }
        }
        return out.toString();
    }

    // =============================================================================================
    // Small view helpers
    // =============================================================================================

    private TextView pillButton(String label, int textColor) {
        final TextView view = new TextView(this);
        view.setText(label);
        view.setTextColor(textColor);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        view.setGravity(Gravity.CENTER);
        view.setPadding(dp(12), 0, dp(12), 0);
        view.setBackground(rounded(0x14FFFFFF, 16f, 0x22FFFFFF));
        view.setClickable(true);
        view.setFocusable(true);
        return view;
    }

    private GradientDrawable cardBackground() {
        return rounded(COLOR_CARD, 14f, COLOR_CARD_STROKE);
    }

    private GradientDrawable posterBackground(String id) {
        final int index = Math.abs((id == null ? 0 : id.hashCode()) % POSTER_COLORS.length);
        return rounded(POSTER_COLORS[index], 12f, 0x00000000);
    }

    /** State colour at ~16 % alpha; the text keeps the full-strength colour. */
    private GradientDrawable chipBackground(int color) {
        return rounded(withAlpha(color, 0x2A), 8f, withAlpha(color, 0x55));
    }

    private GradientDrawable rounded(int fill, float radiusDp, int strokeColor) {
        final GradientDrawable drawable = new GradientDrawable();
        drawable.setShape(GradientDrawable.RECTANGLE);
        drawable.setColor(fill);
        drawable.setCornerRadius(dpf(radiusDp));
        if (Color.alpha(strokeColor) > 0) {
            drawable.setStroke(dp(1), strokeColor);
        }
        return drawable;
    }

    private static int withAlpha(int color, int alpha) {
        return (color & 0x00FFFFFF) | ((alpha & 0xFF) << 24);
    }

    private void setVisible(View view, boolean visible) {
        if (view == null) {
            return;
        }
        final int target = visible ? View.VISIBLE : View.GONE;
        if (view.getVisibility() != target) {
            view.setVisibility(target);
        }
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    /** dp → px as a float, for APIs (corner radius, rects) that take pixels. */
    private float dpf(float value) {
        return value * getResources().getDisplayMetrics().density;
    }

    // =============================================================================================
    // Progress line
    // =============================================================================================

    /**
     * Thin 100 %-wide progress line drawn by hand.
     *
     * <p>Why not {@code ProgressBar}: a horizontal ProgressBar needs a layered
     * progress drawable whose fill is level-driven ({@code ClipDrawable}); this
     * view does the same thing in {@code onDraw} with two rounded rects, needs no
     * resource file and fills from the right in the RTL layout.</p>
     */
    private static final class ProgressLine extends View {

        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final RectF rect = new RectF();

        private int percent;
        private int trackColor = COLOR_TRACK;
        private int fillColor = COLOR_GOLD;

        ProgressLine(Context context) {
            super(context);
            paint.setStyle(Paint.Style.FILL);
        }

        void setPercent(int value) {
            final int clamped = Math.max(0, Math.min(100, value));
            if (clamped != percent) {
                percent = clamped;
                invalidate();
            }
        }

        void setFillColor(int color) {
            if (fillColor != color) {
                fillColor = color;
                invalidate();
            }
        }

        @Override
        protected void onDraw(Canvas canvas) {
            super.onDraw(canvas);
            final float width = getWidth();
            final float height = getHeight();
            if (width <= 0f || height <= 0f) {
                return;
            }
            final float radius = height / 2f;

            paint.setColor(trackColor);
            rect.set(0f, 0f, width, height);
            canvas.drawRoundRect(rect, radius, radius, paint);

            if (percent <= 0) {
                return;
            }
            // RTL: the bar grows from the right edge towards the left.
            final float filled = Math.min(width, Math.max(height, width * (percent / 100f)));
            paint.setColor(fillColor);
            rect.set(width - filled, 0f, width, height);
            canvas.drawRoundRect(rect, radius, radius, paint);
        }
    }
}
