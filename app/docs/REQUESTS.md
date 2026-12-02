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

## sec-secrets

Owner: `sec-secrets`. Scope: `src/payments/routes.js`, `src/telegram/index.js`,
`src/proxy/mediaAggregator.js`, `src/auth/routes.js`, `SECURITY.md`,
`tools/scan-secrets.mjs`. **Not touched here: `src/proxy/routes.js`,
`src/utils/**`** (owned by `sec-guard` per the lead).

Secrets are now read from Worker `env` only (set with `wrangler secret put`), with
no constant fallback: `BITPAY_API_KEY`, `TMDB_API_KEY`, `TELEGRAM_BOT_TOKEN`,
`GEMINI_API_KEY`, `UPSTREAM_API_KEY`, `UPSTREAM_API_BASE`, `RESEND_API_KEY`.
Rotation table and pre-public checklist: `SECURITY.md`.

**Status (verified by `sec-secrets` after `sec-guard`'s rewrite): items 1–4 below
have all landed and `node tools/scan-secrets.mjs` is clean (exit 0).** The items are
kept as the coordination record of what changed where.

### 1. RESOLVED — remove the upstream host/key constants (`src/proxy/routes.js`)

Verified: the two globals are gone; the branch now reads
`env.UPSTREAM_API_BASE` / `env.UPSTREAM_API_KEY` and returns the Persian 503 when
either is missing; the image-proxy `Referer` literal is derived from
`UPSTREAM_API_BASE` (or omitted) instead of the hardcoded host.

Lines 15–16 were a leaked, load-bearing credential pair (a hardcoded upstream
API base URL and its API key). Their values are deliberately **not repeated here**
and must not be copied into any doc, test, ticket or log. If the exact original
lines are needed for the diff, find them locally with
`git log --oneline -- src/proxy/routes.js` (the removal commit is titled
*security: stop publishing backend source at the site root*); do not paste the
values anywhere. Replace the globals with env-only reads.

`handleProxyRoute(request, env, ctx)` **already receives `env`** (called from
`_worker.js` line 66 as `handleProxyRoute(request, env, ctx)`), so no signature
change and no `_worker.js` edit are needed — only the body uses shown below.

a) Delete the two `const` lines (15–16) entirely.

b) Inside the `if (url.pathname.startsWith('/api/proxy'))` branch, right after the
`endpoint` presence check (currently around line 30–35), add:

```js
            // Upstream content provider — env only, fail closed, never the hardcoded host.
            const upstreamApiBase = env && env.UPSTREAM_API_BASE;
            const upstreamApiKey = env && env.UPSTREAM_API_KEY;
            if (!upstreamApiBase || !upstreamApiKey) {
                return new Response(JSON.stringify({ error: 'سرویس محتوای بالادست پیکربندی نشده است.' }), {
                    status: 503,
                    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
                });
            }
```

c) Replace the target construction (currently around lines 40–45) with:

```js
            let targetUrl = `${upstreamApiBase}${cleanPath}`;
            if (!targetUrl.includes(upstreamApiKey)) {
                targetUrl = `${targetUrl}/${upstreamApiKey}/`;
            } else if (!targetUrl.endsWith('/')) {
                targetUrl = `${targetUrl}/`;
            }
```

Only the `/api/proxy` branch needs the 503 guard; streaming/image/subtitle routes
must keep working without the upstream key.

### 2. RESOLVED — `fetchTmdbBackdrop` signature (`src/proxy/routes.js:226`)

Verified: the call site now passes env first (`fetchTmdbBackdrop(env, rawTitle,
year, type)`); the function returns `{ backdrop: null }` when `TMDB_API_KEY` is
missing.

`fetchTmdbBackdrop` now takes `env` first (env-only `TMDB_API_KEY`, returns
`{ backdrop: null }` when missing). At the call site (around line 226) change:

```js
const data = await fetchTmdbBackdrop(rawTitle, year, type);
```

to:

```js
const data = await fetchTmdbBackdrop(env, rawTitle, year, type);
```

`env` is already in scope there (`handleProxyRoute(request, env, ctx)`), so this
is a one-argument edit; no caller outside `src/proxy/routes.js` calls it.

### 3. RESOLVED — SMS.ir key fallback (`src/utils/notifications.js:101`)

Verified: the SMS.ir key now comes from `env.SMSIR_API_KEY` only (the hardcoded
fallback is gone). The lead sets `SMSIR_API_KEY` as a Worker secret; the value
must be rotated (see `SECURITY.md` §3).

That file is out of `sec-secrets` scope. The line

```js
const smsirKey = env.SMSIR_API_KEY || '…hardcoded SMS.ir token…';
```

is a live credential (leaked in git history, 1 commit) and must become:

```js
const smsirKey = env.SMSIR_API_KEY;
```

No other change in `sendSmsOtp` is needed; missing `SMSIR_API_KEY` already falls
through to Kavenegar/IPPanel or the Persian failure path. The lead is setting
`SMSIR_API_KEY` as a Worker secret; the value must be rotated (see `SECURITY.md`
§3).

### 4. RESOLVED — OTP logged when no SMS provider is configured

Verified: the OTP code is no longer logged; the no-provider path now logs only a
Persian, value-free configuration error.

`src/utils/notifications.js` (~line 198) logs the OTP code itself when no
provider key is set (`[SMS Gateway Pending API Key] Code for …`). Before the repo
goes public, mask it (e.g. log only the last two digits or drop the code). Out of
`sec-secrets` scope.

### Verification

After 1–3 land: `node tools/scan-secrets.mjs` must print `clean` and exit 0
(the scanner scans `src/proxy/routes.js` and `src/utils/**` too), and
`/api/proxy?endpoint=movie/123` must return 503, not fetch the upstream host,
when `UPSTREAM_API_BASE`/`UPSTREAM_API_KEY` are unset.

## sec-guard

Owner: `sec-guard`. Scope: `src/utils/security.js`, `src/proxy/routes.js`,
`src/utils/notifications.js`, `tools/test-guard.mjs` (new). This section is the
record of the pre-public-release hardening; none of it needs a native/UI change.

### 1. The curl/AI-scraper bypass is closed

`isAuthorizedClientRequest` in `src/utils/helpers.js` returned `true` when a
request had neither `Origin` nor `Referer` — which is exactly what curl,
`python-requests` and AI agents send. Every one of them had a free pass to
`/api/proxy`, `/api/stream` and `/api/extra-sources`.

`src/utils/security.js` now exports the hardened guard used by the proxy routes:

* accepted: `Sec-Fetch-Site: same-origin | none`, or `Origin`/`Referer` on
  `mwri.app`, `*.mwri.app`, `*.workers.dev`, `localhost`, `127.0.0.1`;
* rejected: everything else (no bypass for missing headers).

`Sec-Fetch-Site` is client-controlled and forgeable; it is a browser
convenience, not the security boundary. The data protections are the endpoint
whitelist, the session/admin checks and the per-IP rate limits below.

Escape hatch for trusted automation: `X-Mwri-Client` must equal
`HMAC_SHA256(CLIENT_SIGNING_KEY, "mwri-client" + floor(Date.now()/86400000))`
(daily UTC bucket, hex). It is only honoured by
`isAuthorizedClientRequestWithEnv(request, env)` and only when the optional
`CLIENT_SIGNING_KEY` secret is bound; otherwise the header is ignored and the
request falls back to the origin check (fail closed, nothing logged to clients).
No change breaks the site or the app: the Android shell loads the remote
`https://mwri.app` origin, so it sends `Origin`/`Referer: https://mwri.app` and
`Sec-Fetch-Site: same-origin` (see §shellfix above).

### 2. `/api/proxy` only forwards known upstream shapes

`validateProxyEndpoint()` accepts exactly what `js/api.js` requests, with an
optional `?count=<n>` (≤ 200 chars overall, `..`, `//`, `\`, NUL and encoded
traversal rejected):

    movie/by/filtres/<genre>/<order>[/<offset>]
    serie/by/filtres/<genre>/<order>[/<offset>]
    season/by/serie/<id>
    genre[/<segment>]            (the site calls genre/all)
    search/<query>               (decoded query 1–80 chars)
    movie/<id>
    serie/<id>

Anything else is answered 400 with a generic Persian message that never echoes
the rejected value. Upstream credentials come from `UPSTREAM_API_BASE` /
`UPSTREAM_API_KEY`; when either is unset the route returns 503 and never falls
back to a hardcoded host or key (see §sec-secrets).

### 3. Route auth matrix

| route | guard | session | other |
|---|---|---|---|
| `/api/proxy` | hardened guard (env-aware) | no (catalog stays browsable) | endpoint whitelist, rate limit 120/min/IP |
| `/api/stream` | hardened guard | **any logged-in user**, else 401 | rate limit 30/min/IP |
| `/api/extra-sources` | — | **any logged-in user**, else 401 | rate limit 10/min/IP, cache after auth |
| `/api/probe` | — | **admin only**, else 403 | endpoint is inert (see §4) |
| `/img`, `/sub-proxy`, `/tmdb-backdrop`, `/enamad-logo` | unchanged | — | — |

Verified legitimate flows (no `STRICT_CLIENT_GUARD` flag needed — all of them
were checked in code, not assumed):

* The site player sends `?token=<session>` (`js/player.js:563-566`), which
  `getSessionToken()` accepts **only** on `/api/stream`; the login response also
  sets the HttpOnly `token` cookie, so a same-origin `<video>` request is
  authenticated either way. Bearer/cookie paths are untouched.
* `checkSubscriptionAccess()` in `js/app.js` already forces login (+ active
  subscription) before the player or a download opens, so no UI flow loses
  playback.
* `/api/extra-sources` is fetched from the details page for anonymous visitors
  too; they now receive 401, `js/api.js` catches it and returns empty arrays, so
  the details page still renders (upstream qualities from `/api/proxy` remain).
  The F2M `.mkv`/`.mp4` list — the VIP-ish asset — is no longer anonymisable.
* Range/HEAD handling and the outbound `Referer` fallback for `/api/stream` are
  unchanged.

Old/third-party players that hardcoded `/api/stream?url=…` URLs now get 401;
that is the intended effect (they were the free-video vector), not a regression
of a site flow.

### 4. Admin-only `/api/probe` — currently unreachable, by design

There is **no** `/api/probe` handler in this codebase and `_worker.js` does not
route that path (checked with grep + `git log -S'/api/probe'`: only
`NATIVE-CONTRACT.md` mentions it). The admin gate was still added in
`handleProxyRoute` so that if a probe is ever (re)introduced it cannot be reached
by anonymous visitors; for admins it answers 404 "not available". If the probe
is wanted, `_worker.js` (lead-owned) must add the path to the proxy dispatch and
its handler must stay admin-only.

### 5. Per-IP rate limits (best effort)

Enforced in `src/proxy/routes.js`, keyed by `CF-Connecting-IP` (the same
`getClientIp()` the D1 brute-force limiter uses). Defaults: proxy 120/min,
stream 30/min, extra-sources 10/min. Override per environment with
`RATE_LIMIT_PROXY_PER_MIN`, `RATE_LIMIT_STREAM_PER_MIN`,
`RATE_LIMIT_EXTRA_SOURCES_PER_MIN` (`0` disables a bucket).

The D1 `rate_limits` table is intentionally **not** used for per-request
counting: one D1 write per proxy request would burn the free-plan 100k
writes/day with a single scraper and take the site down. The counter lives in an
in-isolate `Map` plus a `caches.default` bucket shared inside a PoP. Isolates
are short-lived and cache eviction is not a lock, so this is a speed-bump; a
distributed attacker can exceed it. It still stops trivial enumeration loops.

### 6. Error bodies

No route echoes upstream URLs, hostnames, `err.message` or stack traces any
more; failures return generic Persian messages (`/api/proxy` 502,
`/api/stream` 502, `/api/extra-sources` keeps its empty-array JSON shape,
`/api/probe` generic 403/404).

### 7. Blocking follow-ups for the lead (outside my scope)

1. `src/utils/helpers.js:84` still exports the old `isAuthorizedClientRequest`
   with the "no Origin && no Referer ⇒ true" bypass. **No route imports that
   function any more** (`src/proxy/routes.js` imports the hardened one from
   `security.js`), but in a public repo it is a loaded gun — delete it before the
   repo goes public. The file itself stays imported for the two URL allowlist
   helpers (`isAllowedStreamUrl`, `isAllowedImageUrl`) and by
   `mediaAggregator.js` (`cleanTitleForSearch`, `parseF2MQuality`); only the dead
   guard should go. The same file keeps the upstream content hostname in
   `allowedMediaDomains`/`allowedImageDomains` (`helpers.js:154,204`) — a
   validation allowlist, not a credential, but it re-publishes the content host;
   consider moving that list to configuration.
2. `/api/probe`: decide remove-from-docs vs. implement admin-only; the guard is
   in place either way (§4).
3. `js/api.js` `getExtraSources()` sends no `Authorization` header (it relies on
   the login cookie). That works, but users who clear cookies while keeping the
   `mwri_d1_session_token` localStorage value see 401 → empty extra sources.
   Sending `Authorization: Bearer` there would make it resilient (frontend
   change, out of my scope).
4. `app/docs/NATIVE-CONTRACT.md` §1/§2 still describes `/api/probe` as a live
   guarded endpoint and the old "no Origin at all" allowance; stale after this
   change (owned by `app-release`).
5. Frontend (list-only, owner `app-shell`/frontend): `js/app.js:105` (and the
   bundled `js/app.min.js`, function `getProxiedImageUrl`) still contains the
   upstream content hostname as a string literal. It is a hostname, not a
   credential, and the same host is already visible in every poster URL in the
   browser, but if the goal is "the content DB host is not published in the
   repo" it belongs on the list. `js/api.js`/`api.min.js` contain no host string
   (re-checked by `sec-secrets`).

### 8. Secrets / configuration

Already required (lead is setting them): `UPSTREAM_API_BASE`,
`UPSTREAM_API_KEY`, `SMSIR_API_KEY`, `RESEND_API_KEY`.
Optional new secret for the escape hatch: `CLIENT_SIGNING_KEY`.

    wrangler secret put CLIENT_SIGNING_KEY   # optional; enables X-Mwri-Client HMAC

`UPSTREAM_API_BASE` must be an `https:` URL including the API path, e.g.
`https://<content-host>/api/`; a malformed or private-host value fails closed
with 503 instead of being fetched.

`src/utils/notifications.js` was also folded in: the hardcoded SMS.ir key
fallback is gone (`env.SMSIR_API_KEY` only, rotate the leaked value) and the
no-provider path no longer logs or returns the OTP — it throws a generic Persian
error instead.

### Verification

`node tools/test-guard.mjs` — 33/33 PASS, exit 0. It proves curl rejection,
same-origin acceptance, HMAC behaviour, the endpoint whitelist (valid + traversal
+ unknown shapes), 403/401/400/503/429 route behaviour, the logged-in
`?token=` player flow, HEAD, and that upstream failures leak nothing.

## web-player

Owner: `web-player` (this round).
Scope: `js/player.js`, `js/player-compat.js`, `js/downloads.js` (new),
`index.html` (player markup + download modal), `style.css`.

### 1. BLOCKING for a complete source-quality sheet — `js/app.js` (owned by another agent)

The player only ever receives the sources of the *tab that was active when the
user pressed play*:

    js/app.js:2976   window.mxPlayer.play(this.selectedMovie, url, quality, activeTab.items);
    js/app.js:3459   window.mxPlayer.play(epMovie, url, quality, sources);

Inside the player, «زیرنویس» → «نسخه‌ها و کیفیت‌های دیگر این عنوان»
(`openSubtitleSheet`) and the download manager (`mxPlayer.availableSources`) can
only list what was passed in. Someone who presses play on a «دوبله فارسی» row
therefore never sees the «زیرنویس چسبیده» or «نسخه پرده‌ای» versions of the same
title: they exist in another tab of the page sheet, but are invisible from the
player.

Fix — pass every tab instead of the active one. Exactly one expression changes:
`renderTabItems` already closes over `tabs`.

    // js/app.js, next to `const tabs = [];` (around line 2907):
    const allSourceItems = tabs.reduce((acc, t) => acc.concat(t.items), []);

    // js/app.js:2976 — use it instead of activeTab.items:
    window.mxPlayer.play(this.selectedMovie, url, quality, allSourceItems);

The episode branch (js/app.js:3459) already passes that episode's whole source
list, so it needs nothing. The player de-duplicates by URL and filters the
currently playing source out of the list, so a longer array is safe.

### 2. Nice to have — `data-quality` on every download row

`js/downloads.js` labels a row from the rendered `.source-label` text when
`data-quality` is absent. Episode rows (js/app.js:3437) set it; the movie rows
(js/app.js:2953) set it on `.btn-play-online` as well, so nothing is required —
only keep those two attributes when the markup is refactored.

### 3. No shell/Android change requested

The player and the download manager are pure web files. Inside the app they call
`window.MwriNative.download.openManager()` and `.removeButton()` (both owned by
`app-downloader`) and fall back to the web UI when those do not exist, so no
`MainActivity` / manifest / `app/scripts` edit is needed for this round.


