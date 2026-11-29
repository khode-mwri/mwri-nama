# Native change requests

Shared files (`app/android/app/build.gradle`, `AndroidManifest.xml`,
`app/android/app/src/main/res/values/**`, `MainActivity.java`, `app/scripts/**`)
are owned by `app-shell` (the lead). Feature agents append their needs here
instead of editing those files.

Convention: one `## <feature>` section per agent; every item says **BLOCKING**
or **nice to have** and gives the exact lines to paste.

## downloader

Owner: `app-downloader`
Scope: `app/android/app/src/main/java/app/mwri/flix/download/**`,
`app/native-bridge/download.js`, `app/android/app/src/main/res/drawable/ic_download_*`.

Files shipped by this scope (no shell change needed for them):

    app/android/app/src/main/java/app/mwri/flix/download/DownloadItem.java
    app/android/app/src/main/java/app/mwri/flix/download/DownloadStatusStore.java
    app/android/app/src/main/java/app/mwri/flix/download/DownloadPaths.java
    app/android/app/src/main/java/app/mwri/flix/download/DownloadScheduler.java
    app/android/app/src/main/java/app/mwri/flix/download/DownloadWorker.java
    app/android/app/src/main/java/app/mwri/flix/download/MwriDownloadPlugin.java
    app/android/app/src/main/java/app/mwri/flix/download/DownloadStrings.java
    app/android/app/src/main/res/drawable/ic_download_notification.xml
    app/android/app/src/main/res/drawable/ic_download_cancel.xml
    app/native-bridge/download.js

`MainActivity.java` already registers `app.mwri.flix.download.MwriDownloadPlugin`
— nothing to change there.

### 1. RESOLVED — WorkManager dependency (`app/android/app/build.gradle`)

Now declared by the shell:

    implementation "androidx.work:work-runtime:2.10.0"

Nothing left to do. For the record: the download package was checked against the
real `work-runtime` jars on this machine (2.8.1 and 2.11.1, via `javap`) — every
API it uses (`Worker#getForegroundInfo()`, `ForegroundInfo(int, Notification, int)`,
`setForegroundAsync`, `setProgressAsync`, `WorkManager#createCancelPendingIntent(UUID)`,
`OneTimeWorkRequest.Builder#setBackoffCriteria/setInputData/setConstraints/addTag`)
exists with the same signature from 2.8.1 through 2.11.1, so the pinned 2.10.0 is
compatible. `androidx.core` (`NotificationCompat`, `FileProvider`,
`ContextCompat`, `ActivityCompat`) also arrives transitively via `appcompat` —
no extra dependency needed. Neither 2.10.0 nor its transitive artifacts are in the
local Gradle cache yet, so the first build needs network access.

### 2. BLOCKING — foreground service type for Android 14+ (`AndroidManifest.xml`)

Progress notifications are posted by WorkManager's own foreground service. The
WorkManager AAR (verified in `work-runtime-2.11.1.aar`) declares it **without** a
`foregroundServiceType`:

    <service android:name="androidx.work.impl.foreground.SystemForegroundService" ... />

Because the app targets SDK 36, `setForegroundAsync()` on Android 14+ throws
unless the merged service declares the type it actually uses. Inside
`<application>` add:

        <service
            android:name="androidx.work.impl.foreground.SystemForegroundService"
            android:foregroundServiceType="dataSync"
            tools:node="merge" />

and on the `<manifest ...>` element add the tools namespace:

        xmlns:tools="http://schemas.android.com/tools"

The permissions the worker needs (`INTERNET`, `ACCESS_NETWORK_STATE`,
`POST_NOTIFICATIONS`, `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_DATA_SYNC`,
`WAKE_LOCK`) are already declared — nothing else is required. `POST_NOTIFICATIONS`
is requested at runtime from `MwriDownloadPlugin` on the first `enqueue`
(Android 13+).

### 3. BLOCKING for `openFile` — FileProvider root (`res/xml/file_paths.xml`)

`openFile` serves `getExternalFilesDir(Environment.DIRECTORY_MOVIES)/MwriFlix/<safeName>.<ext>`
through the existing `${applicationId}.fileprovider`. The current XML maps
`<external-path>` (= external storage root) and `<cache-path>` only; an
app-specific *external files* directory needs its own root. Add:

        <external-files-path name="mwri_downloads" path="." />

Without it `FileProvider.getUriForFile()` throws
`IllegalArgumentException: Failed to find configured root` and `openFile` rejects
with code `PROVIDER_PATH_MISSING`. Downloads still complete and are listed; only
"open/play" fails. (Storing into the public Movies/Download collection instead
was rejected: it needs scoped-storage/MediaStore handling and makes
cancel/delete much more fragile.)

### 4. RESOLVED — `download.js` is already in the bridge bundle

`app/scripts/sync-web.mjs` lists it in `BRIDGE_ORDER`
(`['index.js', 'secure.js', 'player.js', 'download.js']`) and injects
`<script src="native-bridge.js" defer>`. Nothing left to do. The shim installs
nothing and defines no globals unless `window.Capacitor.isNativePlatform()` is
true, so the website is untouched; it also retries on `DOMContentLoaded`/`load`
in case the Capacitor bridge is not available when the deferred script runs.

### 5. Nice to have — Persian strings in `res/values/strings.xml`

`DownloadStrings.java` keeps the copy inline (it is compiled and working) so the
feature does not depend on a strings.xml edit. Move it to resources when
convenient; channel ids must stay as they are, otherwise notifications get
recreated:

    <string name="download_channel_progress">دانلودهای در حال انجام</string>
    <string name="download_channel_done">پایان دانلود</string>
    <string name="download_notif_progress">دانلود %1$d٪ — %2$s از %3$s</string>
    <string name="download_notif_preparing">در حال آماده‌سازی دانلود…</string>
    <string name="download_notif_complete">دانلود کامل شد</string>
    <string name="download_notif_failed">دانلود ناموفق بود</string>
    <string name="download_action_stop">توقف</string>

### Contract notes for the shell / release owners

* Progress events are `downloadProgress` with exactly
  `{ id, state, bytes, total, percent }` — the field set from NATIVE-CONTRACT §5.
* `list` additionally returns `url, movieId, posterUrl, quality, kind, error,
  wifiOnly, percent, updatedAt`; extra keys are additive and safe to ignore.
* A finished item's `path` is an app-private absolute path
  (`/storage/emulated/0/Android/data/app.mwri.flix/files/Movies/MwriFlix/...`).
  It is not browsable from a file manager on Android 11+; open downloads through
  `openFile` only.
* Downloads are per-item resumable: a `PAUSED`/interrupted item keeps its
  `.part` file and resumes with an HTTP `Range` request.
