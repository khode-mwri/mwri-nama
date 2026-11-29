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

## shellfix

Owner: `app-shell` (this one fix was delegated by the lead).
Scope: `app/capacitor.config.json`, `MainActivity.java`, `app/native-bridge/index.js`.

### Why the app loads the remote origin

The app used to be configured with `server.hostname = "mwri.app"` and a locally
bundled copy of the site. Capacitor's `WebViewLocalServer` runs in HTML5 mode
and answers **every** request whose path has no file extension with
`index.html` (`WebViewLocalServer.java`, "Whether to route all requests to paths
without extensions back to `index.html`"). The site's own
`fetch("/api/proxy?...")`, `POST /api/auth/login`, etc. were therefore served
HTML instead of reaching Cloudflare, which produced:

* home feed stuck on «در حال بارگذاری جدیدترین‌ها...»,
* empty film/series lists,
* login error `Unexpected token '<', "<!DOCT…"`.

The app now loads the real origin directly, so `/api/*` requests go to the
network as normal and stay same-origin (`Origin: https://mwri.app`, which is
also what the backend's `isAuthorizedClientRequest()` expects).

`app/capacitor.config.json`:

    "server": {
      "url": "https://mwri.app",
      "allowNavigation": ["mwri.app", "*.mwri.app"],
      "cleartext": false
    }

Because the page is no longer an asset in `assets/public`, the bridge cannot be
injected by an HTML `<script>` tag in `www/index.html` any more. `MainActivity`
injects it instead:

* **Primary path** — `WebViewCompat.addDocumentStartJavaScript(webView, js,
  Collections.singleton("https://mwri.app"))` when
  `WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)`.
  Capacitor registers its own runtime the same way in `super.onCreate()`, and
  AndroidX applies document-start scripts in registration order, so
  `window.Capacitor` is normally defined before our script runs. `index.js` does
  not rely on that (see below).
* **Fallback path** — WebView without `DOCUMENT_START_SCRIPT` support:
  a `com.getcapacitor.WebViewListener.onPageLoaded()` calls
  `evaluateJavascript(js, null)`. In this path the site's own scripts have
  already run; see the `MwriNativeReady` note.

The script itself is still read from `assets/public/native-bridge.js`, so
`npm run sync:web` must run **before** `npx cap sync android` (the CI chain
already does `npm run sync`). Injection is wrapped in try/catch and logs under
the `MwriShell` tag; a missing/empty asset only produces a warning, it never
crashes the app.

### `window.MwriNativeReady`

`app/native-bridge/index.js` now publishes a tiny promise-like readiness flag
synchronously, *before* Capacitor is waited for:

    window.MwriNativeReady.then(function (MwriNative) { ... });
    window.MwriNativeReady.ready;     // true once resolved (either outcome)
    window.MwriNativeReady.isNative;  // true only in the native shell

The gate runs immediately when `window.Capacitor.isNativePlatform` already
exists, otherwise polls every 20 ms for up to 4 s (also waking on
`DOMContentLoaded`, `capacitorready`, `capacitor:ready`); on timeout it falls
back to `isNative = false` (plain website behaviour). `window.MwriNative` keeps
exactly its previous shape (`isNative`, `platform`, `version`, `plugin`, `call`,
`listen`, `toast`, `log`, `warn`) and is only defined once the gate resolved.

Feature-shim owners: on the **fallback** path (WebView < 83 / WebKit < 1.4.0)
Capacitor itself proxies the HTML document (`WebViewLocalServer#handleProxyRequest`
+ `getJavaScriptInjectedStream`) and injects its own runtime into it, so
`window.Capacitor` exists — but this bundle arrives from `onPageLoaded()` (which
fires from `onPageFinished`), i.e. after `DOMContentLoaded`/`load`. Any shim whose
bootstrap only listens for those events misses its moment there. `player.js`
already copes (`document.readyState !== 'loading'`), `download.js` installs its
click handler synchronously and `secure.js` polls. If a shim needs to know the
exact moment the bridge became available on that path, wait on
`window.MwriNativeReady` (or the `mwrinativeready` event) instead of bailing
synchronously. The primary path is unaffected: there the gate resolves
synchronously, before any shim below `index.js` in the concatenation runs.

### Documentation still to update (not edited here — owned by `app-release`)

`app/docs/NATIVE-CONTRACT.md` §2 still describes the old "hostname trick" and
says "Do not change this setting"; it should describe `server.url` + document-start
injection instead. `app/docs/RELEASE.md` is unaffected (same build commands).

### Nice to have — `www/` is only a bridge carrier now

Since the WebView navigates to the remote origin, `www/` no longer needs to
contain the full site (index.html, css, images). Shipping only
`native-bridge.js` in `webDir` would cut a few hundred KB from every APK. Not
done here to keep this fix reviewable; `sync-web.mjs` is unchanged.
