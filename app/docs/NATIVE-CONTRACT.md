# MwriFlix App — Native Contract (v1)

This document is the **interface contract** between the web bundle and the native
Android layer. Every native plugin, bridge shim and UI screen must follow it.
Do not change the contract without updating this file in the same commit.

---

## 1. Ground rules for all agents

1. **Write only inside your assigned scope.** Never edit files owned by another
   agent (see §7). If you need a shared change, add it to `app/docs/REQUESTS.md`
   instead of editing the file yourself.
2. **Java only.** The generated Android project is Java; do not introduce Kotlin.
3. **Package root:** `app.mwri.flix`. Native code lives under
   `app/android/app/src/main/java/app/mwri/flix/<feature>/`.
4. **No new Gradle dependencies** — every dependency you are allowed to use is
   already declared in `app/android/app/build.gradle`. If something is missing,
   write it in `REQUESTS.md`.
5. **Everything must compile.** Assume `./gradlew assembleDebug` will be run on
   your code by CI. No placeholder classes, no `TODO` in a method body that must
   return a value.
6. **Every plugin method returns** either a resolved `JSObject`/`JSArray` or
   rejects with a `PluginCall.reject("message")`. Never leave a call unresolved.
7. **Permissions are already declared** in `AndroidManifest.xml`. Do not edit the
   manifest; request runtime permissions from code where needed.
8. **RTL/Persian:** all user-facing strings are Persian, stored in
   `res/values/strings.xml` only if native; JS-side strings stay in JS.
9. **No hardcoded user data.** No tokens, no account IDs, no URLs of secrets.

---

## 2. Runtime model

```
MainActivity (Capacitor BridgeActivity)
   └── WebView  https://mwri.app  (hostname trick => same-origin API calls)
          │
          ├── window.MwriNative.*   ← bridge shim injected by scripts/sync-web.mjs
          │        (only exists inside the app; undefined on the website)
          │
          └── Capacitor plugins
                 ├── MwriPlayer     (native ExoPlayer screen)
                 ├── MwriDownload   (queue / offline)
                 │      └── DownloadManagerActivity  (native «دانلودهای من» screen, no WebView)
                 └── MwriSecure     (token storage, biometrics)
```

**Detection:** the shim sets `window.MwriNative.isNative === true`.
The website must never behave differently when `window.MwriNative` is absent or
`isNative !== true`. All web-side hooks are guarded.

**Why the hostname trick:** the site's backend guards `/api/proxy`,
`/api/stream` and `/api/probe` with `isAuthorizedClientRequest()`, which only
allows Origin/Referer of `mwri.app`, `*.mwri.app`, `*.workers.dev`, `localhost`,
`127.0.0.1` — or no Origin at all. Capacitor's default origin is
`https://localhost`, which is **not** in that list. Setting
`server.hostname = "mwri.app"` makes the WebView origin `https://mwri.app`, so
`Sec-Fetch-Site: same-origin` and the guard passes. Do not change this setting.

---

## 3. Bridge shim (`app/native-bridge/*.js`)

The shim is plain JS (no bundler, no imports) and is injected into the WebView at
the end of `<body>` **before** `js/app.min.js` runs its first interaction.
Files are concatenated by `scripts/sync-web.mjs` into `www/native-bridge.js`.

Order: `index.js` → `client.js` → `secure.js` → `player.js` → `download.js`. `client.js`
must run before the others because it patches `window.fetch` with the
`X-Mwri-App` attestation header.

### 3.1 Player interception

`app.js` calls exactly one entry point today:

```js
window.mxPlayer.play(movie, url, quality, allSources)
```

The shim must replace it when native is available:

```js
const original = window.mxPlayer.play.bind(window.mxPlayer);
window.mxPlayer.play = function (movie, url, quality, allSources) {
  if (!window.MwriNative?.isNative) return original(movie, url, quality, allSources);
  window.MwriNative.player.open({ movie, url, quality, sources: allSources });
};
```

Requirements:

- Resume position is read from `localStorage["mwri_progress_<movieId>"]`
  (`{currentTime, duration, updatedAt}`), never from a native store.
- When the native player reports progress, the shim writes the same
  `localStorage` key so the web UI stays consistent when the user goes back.
- On `ended`, the shim removes that key (same behaviour as `player.js`).
- If `MwriNative.player.open()` fails for any reason, the shim **must** fall
  back to `original(...)` and show a toast, so playback never dead-ends.
- Direct `http://` media URLs must be passed through untouched: the native
  player fetches from the user's Iranian IP, which is the only way these hosts
  are reachable. Never rewrite them to `/api/stream`.

### 3.2 Download interception

The website's download buttons are plain `<a href="…mkv">`. The shim intercepts
clicks on anchors whose `href` matches the media allow-pattern
(`/\.(mkv|mp4|m4v|avi|webm)(\?|$)/i`) and routes them to
`MwriNative.download.enqueue(...)`. `event.preventDefault()` must be called only
after the native call is issued.

The same shim also adds one fixed «دانلودها» button that calls
`MwriNative.download.openManager()` — see §5.2. It exists only where the native
plugin installed, so the website is unaffected.

### 3.3 Secure storage

The web app keeps the session token in `localStorage["mwri_d1_session_token"]`.
In the app, the shim mirrors it into `MwriSecure` (Keystore-encrypted) so that
the token survives WebView data clearing, and restores it on boot before
`auth.min.js` reads it. Mirroring must be write-through and must never block the
UI; failures are logged, not thrown.

---

## 4. `MwriPlayer` plugin

`app/android/app/src/main/java/app/mwri/flix/player/`

| Method | Payload | Result |
|---|---|---|
| `open` | `{ url, title, subtitleUrl?, startPositionSec?, movieId?, quality?, sources?: [{quality,url}] }` | `{ opened: true }` |
| `close` | — | `{ closed: true }` |
| `setSpeed` | `{ speed }` | `{ speed }` |
| `isPlaying` | — | `{ playing: boolean }` |

Events (via `notifyListeners`, listener name in brackets):

- `playerProgress` — `{ movieId, position, duration }`, max 1 event / 2 s.
- `playerEnded` — `{ movieId }`.
- `playerClosed` — `{ movieId, position, duration }` (always fired on exit).
- `playerError` — `{ movieId, code, message }` (code: `NETWORK`, `CODEC`, `UNKNOWN`).

**Codec policy (this is the whole point of the native player):**

- MKV container: supported by Media3 out of the box.
- H.264/AVC video: guaranteed.
- HEVC/H.265: use the platform decoder; if `MediaCodecList` reports no decoder,
  report `playerError{code:"CODEC"}` so the shim can fall back to the web player.
- AC-3/E-AC-3/DTS audio: Media3 ships software decoders for AC-3/E-AC-3 only in
  the `media3-decoder-*` extensions. If `Media3` cannot open the audio track,
  open the video with audio muted rather than failing the whole playback, and
  surface `{ audioUnsupported: true }` in the open result.

**Screen requirements:** fullscreen black, immersive, keep-screen-on, hardware
volume keys, double-tap ±10 s, 10 s seek buttons, subtitle track selection,
speed 0.5–2.0, aspect fit/fill, PiP on leaving the app, lock-touch toggle.
Reuse the visual language of the web player (dark `#0b0d12`, accent red/gold).

---

## 5. `MwriDownload` plugin

`app/android/app/src/main/java/app/mwri/flix/download/`

| Method | Payload | Result |
|---|---|---|
| `enqueue` | `{ url, title, movieId, posterUrl?, quality?, kind? }` | `{ id }` |
| `list` | — | `{ items: [{id,title,movieId,state,bytes,total,path,createdAt}] }` |
| `pause` / `resume` / `cancel` / `remove` | `{ id }` | `{ ok: true }` |
| `openFile` | `{ id }` | `{ ok: true }` |
| `openManager` | — | `{ ok: true }` (the screen is starting; the call does not wait for it) |

Events: `downloadProgress` `{ id, state, bytes, total, percent }`.
`state` ∈ `QUEUED | RUNNING | PAUSED | DONE | FAILED | CANCELED`.

### 5.1 Native manager screen

`app/android/app/src/main/java/app/mwri/flix/download/DownloadManagerActivity.java`
(registered as `.download.DownloadManagerActivity` in `AndroidManifest.xml` with
`android:exported="false"`, `android:parentActivityName=".MainActivity"`,
`android:launchMode="singleTop"`, theme `AppTheme.NoActionBar`) is the user-facing
half of the queue: «دانلودهای من».

- **No WebView, no new dependency.** Plain Android views built in code (a
  `ScrollView` + `LinearLayout` of row cards, plus one hand-drawn progress line);
  the feature owns no layout/drawable resource file. Same approach as
  `PlayerActivity`.
- **Rows** (newest first): poster tile with the title's initial, title, quality ·
  size (Persian digits), a state chip (`در صف` / `در حال دانلود ۴۵٪` / `متوقف` /
  `تمام‌شده` / `خطا` / `لغو شد`), an optional error line, a thin progress bar and
  the per-state actions: `پخش` (`openFile`), `توقف`, `ادامه`, `لغو`, `حذف`.
- **Top bar:** «فضای مصرف‌شده» (sum of `bytes`, i.e. what the queue occupies on
  disk) and «پاک‌کردن موارد تمام‌شده» (removes every `DONE` row and its file,
  behind a confirmation).
- **Data:** reads `DownloadStatusStore` only (the same instance the plugin and the
  worker use) and never mutates a `DownloadItem` directly — every state change
  goes through `store.updateState/markDone/remove` plus
  `DownloadScheduler.enqueue/cancel`, exactly like the plugin, so the web layer,
  the notification's stop action and this screen can never disagree.
- **Live updates:** the screen registers a `DownloadStatusStore.Listener` in
  `onStart()` and removes it in `onStop()`. The listener fires on the thread that
  mutated the store (usually the worker), so it only records the item id and posts
  a drain to the UI thread; the drain re-reads each id and calls `Row#apply`,
  which writes a view only when the rendered value actually changed (numbers
  update in place, the list is never rebuilt). A 1 s tick while resumed is the
  reconciliation safety net for missed notifications and restart normalisation;
  nothing polls while the screen is not visible.
- **Back:** hardware back / the top-bar «بازگشت» finish the activity, which
  returns to the WebView shell. The empty state carries its own
  «بازگشت به برنامه» button.
- All copy lives in `res/values/strings.xml` under the `download_*` prefix.

### 5.2 Entry point inside the app

`app/native-bridge/download.js` adds one small fixed button (id
`mwri-downloads-fab`, `data-mwri="downloads-fab"`) to the page **only when the
native plugin installed**:

- bottom-left, `bottom: calc(76px + env(safe-area-inset-bottom, 0px))` — i.e. 12 px
  above the site's 64 px `.mobile-bottom-nav`;
- `z-index: 95`: above the bottom nav (90), below `.modal-backdrop` (1000) and the
  player modals (100000), so it never covers a dialog;
- it is a `<button>` with an accessible label, adds no nav item and no layout
  change, and the site may drop it at any time with
  `window.MwriNative.download.removeButton()`;
- `window.MwriNative.download.openManager()` is available regardless of the
  button (that is what the site's own downloads page should call).

Rules:

- WorkManager with a unique work name per item; retry with exponential backoff.
- **Resumable**: HTTP `Range` from the partial file size; server may ignore
  Range — then restart from zero instead of corrupting the file.
- Files land in `getExternalFilesDir(Environment.DIRECTORY_MOVIES)/MwriFlix`.
- Foreground service + notification with progress, `POST_NOTIFICATIONS` runtime
  request on Android 13+.
- Wi-Fi-only option stored per item, default off.
- Max 2 concurrent downloads.

---

## 6. `MwriSecure` plugin

`app/android/app/src/main/java/app/mwri/flix/secure/`

| Method | Payload | Result |
|---|---|---|
| `setToken` | `{ token }` | `{ ok: true }` |
| `getToken` | — | `{ token: string \| null }` |
| `clearToken` | — | `{ ok: true }` |
| `isBiometricAvailable` | — | `{ available, enrolled }` |
| `setBiometricGate` | `{ enabled }` | `{ ok: true }` |
| `unlockWithBiometric` | — | `{ unlocked }` |

Implementation: `EncryptedSharedPreferences` (AES256-GCM, MasterKey in
`AndroidKeyStore`) + `androidx.biometric.BiometricPrompt` on the activity.
Never log the token, never expose it to `console.log`, never write it to a file
without `EncryptedSharedPreferences`.

---


## 6b. `MwriClient` plugin

| Method | Payload | Result |
|---|---|---|
| `getAttestation` | — | `{ signatureSha256, packageName, versionName, androidIdHash }` |

`androidIdHash` is `sha256(ANDROID_ID + packageName)` — the raw id never leaves the
device. `signatureSha256` is the signing certificate digest; the shell also appends
` MwriFlixApp/<versionName>` to the WebView user agent. The Worker compares the
`X-Mwri-App` header against `APP_SIGNATURE_SHA256`; when that secret is unset the
gate is fail-open, and a browser (no header, no UA token) is never refused.

## 7. File ownership (write scopes)

| Agent | May write |
|---|---|
| `app-player` | `app/android/app/src/main/java/app/mwri/flix/player/**`, `app/native-bridge/player.js`, `app/android/app/src/main/res/drawable/player_*` |
| `app-downloader` | `app/android/app/src/main/java/app/mwri/flix/download/**`, `app/native-bridge/download.js`, `app/android/app/src/main/res/drawable/ic_download_*` |
| `app-auth` | `app/android/app/src/main/java/app/mwri/flix/secure/**`, `app/native-bridge/secure.js` |
| `app-shell` (owner: lead) | `app/package.json`, `app/capacitor.config.json`, `app/scripts/**`, `app/native-bridge/index.js`, `app/android/app/build.gradle`, `app/android/app/src/main/AndroidManifest.xml`, `MainActivity.java`, `res/values/**`, icons/splash |
| `app-release` | `.github/workflows/build-apk.yml`, `app/docs/**` |

Shared files (`build.gradle`, manifest, `strings.xml`, `MainActivity.java`) are
**lead-owned**. Submit requested lines via `app/docs/REQUESTS.md`.

Exception, once, for the download manager (§5.1/§5.2): the feature added exactly
three lead-owned lines and nothing else —

1. `AndroidManifest.xml`: one `<activity android:name=".download.DownloadManagerActivity" …>`
   entry (no permission, no new `<service>`);
2. `res/values/strings.xml`: the `download_*` strings for the manager;
3. `app/docs/NATIVE-CONTRACT.md`: this section.

`MainActivity.java` is untouched: the activity is started from
`MwriDownloadPlugin#openManager()` (already a registered plugin) and from the
bridge button, so no new `registerPlugin` call is needed. Proguard is untouched
as well — see §5.1's note below.

> **R8:** `DownloadManagerActivity` needs **no** keep rule. It is a manifest
> component (AGP feeds manifest component names to R8) and it is also referenced
> directly by `new Intent(context, DownloadManagerActivity.class)` inside the
> kept `MwriDownloadPlugin`, so neither R8 nor resource shrinking can remove it.
> Do not add `-keep class app.mwri.flix.download.DownloadManagerActivity`; it
> would only grow the APK.

Plugin registration happens in `MainActivity.java` (lead-owned). Each plugin
class must be importable and constructible with the signature:

```java
public class MwriPlayerPlugin extends Plugin {
    @Override public void load() { }
}
```

and must be registered by the lead as
`registerPlugin(MwriPlayerPlugin.class);` inside `onCreate` **before**
`super.onCreate(savedInstanceState)`.

---

## 8. Verification

- Local: `cd app && npm run sync && cd android && ./gradlew assembleDebug`
  (CI runs the same on `ubuntu-latest` with JDK 21 + SDK 36).
- No agent may claim "done" without a successful compile, or — when no SDK is
  available — without stating explicitly that it is unverified and why.
- `app/www/` is generated and git-ignored; never hand-edit it.
