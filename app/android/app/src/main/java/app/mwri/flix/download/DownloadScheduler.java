/*
 * SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 MwriFlix — https://mwri.app
 */

package app.mwri.flix.download;

import android.content.Context;
import android.util.Log;

import androidx.work.BackoffPolicy;
import androidx.work.Constraints;
import androidx.work.Data;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.WorkManager;

import java.util.concurrent.TimeUnit;

/**
 * Builds and enqueues the WorkManager request for one download item.
 *
 * <p>One unique work name per item ({@code mwri-dl-<id>}) with
 * {@link ExistingWorkPolicy#KEEP}: re-enqueueing while a transfer is alive
 * (resume pressed twice, duplicate click) never starts a second writer for the
 * same file. Counting up from the initial 30 s, exponential backoff gives
 * 30 s, 60 s, 120 s, 240 s between the {@link DownloadWorker}'s retries.</p>
 */
final class DownloadScheduler {

    private static final String TAG = "MwriDownloadScheduler";

    static final String TAG_ALL = "mwri-dl";
    static final String INPUT_ID = "itemId";
    private static final String INPUT_URL = "url";
    private static final long INITIAL_BACKOFF_SECONDS = 30L;

    private DownloadScheduler() {
    }

    static String uniqueName(String id) {
        return TAG_ALL + "-" + id;
    }

    static OneTimeWorkRequest buildRequest(DownloadItem item) {
        final Constraints constraints = new Constraints.Builder()
                // UNMETERED for "wifi only": WorkManager cannot express "Wi-Fi
                // transport only", so the worker re-checks the transport itself.
                .setRequiredNetworkType(item.isWifiOnly() ? NetworkType.UNMETERED : NetworkType.CONNECTED)
                .setRequiresStorageNotLow(true)
                .build();

        final Data input = new Data.Builder()
                .putString(INPUT_ID, item.getId())
                .putString(INPUT_URL, item.getUrl())
                .build();

        return new OneTimeWorkRequest.Builder(DownloadWorker.class)
                .setInputData(input)
                .setConstraints(constraints)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, INITIAL_BACKOFF_SECONDS, TimeUnit.SECONDS)
                .addTag(TAG_ALL)
                .addTag(uniqueName(item.getId()))
                .build();
    }

    /** Enqueues (or keeps) the unique work request for {@code item}. */
    static void enqueue(Context context, DownloadItem item) {
        if (context == null || item == null || item.getId().isEmpty()) {
            return;
        }
        try {
            WorkManager.getInstance(context.getApplicationContext())
                    .enqueueUniqueWork(uniqueName(item.getId()), ExistingWorkPolicy.KEEP, buildRequest(item));
        } catch (RuntimeException e) {
            Log.e(TAG, "could not enqueue download " + item.getId(), e);
            throw e;
        }
    }

    /** Cancels the unique work request for {@code id}; safe when it never ran. */
    static void cancel(Context context, String id) {
        if (context == null || id == null || id.isEmpty()) {
            return;
        }
        try {
            WorkManager.getInstance(context.getApplicationContext()).cancelUniqueWork(uniqueName(id));
        } catch (RuntimeException e) {
            Log.w(TAG, "could not cancel download " + id, e);
        }
    }
}
