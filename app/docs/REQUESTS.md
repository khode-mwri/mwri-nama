# Requests for lead-owned files

Feature agents may not edit shared files (`app/scripts/**`, `app/android/app/build.gradle`,
`app/android/app/src/main/AndroidManifest.xml`, `MainActivity.java`, `res/values/**`,
`app/capacitor.config.json`, the site bundle). Anything they need from those files is listed under
their own section below. Each section is owned by the agent that created it; the lead applies the
change and may delete the section afterwards.

## auth

Owner: `app-auth`. Scope: `app/android/app/src/main/java/app/mwri/flix/secure/**`,
`app/native-bridge/secure.js`.

Status: **nothing blocking.** While implementing `MwriSecure`, these were already in place and
verified, so no action is needed — recording them so the assumptions are auditable:

| Need | File | State |
|---|---|---|
| `androidx.security:security-crypto:1.1.0` | `app/android/app/build.gradle` | present |
| `androidx.biometric:biometric:1.1.0` | `app/android/app/build.gradle` | present |
| `registerPlugin(MwriSecurePlugin.class)` before `super.onCreate()` | `MainActivity.java` | present (`app.mwri.flix.secure.MwriSecurePlugin`) |
| `android.permission.USE_BIOMETRIC` | `AndroidManifest.xml` | present (`USE_FINGERPRINT` is merged in transitively by `androidx.biometric`) |
| shim concatenation order `index.js → secure.js → player.js → download.js` | `app/scripts/sync-web.mjs` | present (`BRIDGE_ORDER`) |
| `<script src="native-bridge.js" defer>` injected before `js/api.min.js` | `app/scripts/sync-web.mjs` (`injectBridgeTag`) | present |

### 1. Optional — move the biometric prompt copy into `res/values/strings.xml`

The plugin currently holds three Persian strings as Java constants so it compiles without touching a
lead-owned file:

```xml
<string name="mwri_secure_prompt_title">قفل موری‌فلیکس</string>
<string name="mwri_secure_prompt_subtitle">برای ادامه، هویت خود را با اثر انگشت یا چهره تأیید کنید</string>
<string name="mwri_secure_prompt_negative">انصراف</string>
```

If the lead adds these to `res/values/strings.xml`, tell `app-auth` and the three constants in
`MwriSecurePlugin.java` will be switched to `R.string.*` (single-file change, no shared-file edit).

### 2. Optional — persist the token on the web side

`js/auth.js` currently keeps the session token **only in memory**
(`authManager.sessionToken`) and relies on the HttpOnly cookie; it never writes
`localStorage["mwri_d1_session_token"]` (it only reads it once in the constructor and removes it
after `/api/auth/me`). `app/native-bridge/secure.js` already covers that gap: it mirrors
`authManager.sessionToken` to the plugin on every `auth:change` event, so no web change is required.
If `auth.js` is ever changed to persist the token itself, keep this policy intact, which
`secure.js` implements and relies on:

- `localStorage.removeItem('mwri_d1_session_token')` **with** `cinemahub_active_session` still
  present = "cookie established", keep the encrypted backup;
- removing `cinemahub_active_session` (logout, 401) = clear the encrypted backup.

### 3. Needed from whoever owns the app UI (settings/profile screen)

The native side is complete but nothing in the web UI drives it yet. Two small hooks are requested:

1. **Settings toggle** — call `window.MwriNative.secure.setBiometricGate(true|false)` and fall back
   to a Persian explanation when it rejects with `BIOMETRIC_UNAVAILABLE`
   (the result of `isBiometricAvailable()` carries a `reason`: `NO_HARDWARE`, `NOT_ENROLLED`,
   `NO_SECURE_LOCKSCREEN`, `HW_UNAVAILABLE`, …). Turning the gate off while the session is locked is
   rejected with `LOCKED`; call `unlockWithBiometric()` first, then retry.
2. **Boot unlock** — if `window.MwriNative.secure.getToken()` resolves with
   `{ locked: true }`, show the unlock screen and call
   `window.MwriNative.secure.unlockWithBiometric()`. On success the shim re-runs the restore and
   writes the token back into `localStorage`, then dispatches `auth:change` so the UI re-syncs.

### 4. Review notes for the lead (no action required)

- `getToken` always includes `locked`; `isBiometricAvailable` adds an additive `reason` field. Both
  are additive to contract §6, which only fixes `{token}` / `{available, enrolled}`.
- Failure rejections carry a `code`: `TOKEN_INVALID`, `STORAGE_ERROR`, `NO_ACTIVITY`,
  `BIOMETRIC_UNAVAILABLE`, `PROMPT_IN_PROGRESS`, `CANCELED`, `BIOMETRIC_LOCKOUT`,
  `BIOMETRIC_ERROR`, `ENABLED_REQUIRED`, `LOCKED`.
- `AndroidManifest.xml` has `android:allowBackup="true"`, so the encrypted preferences file can be
  restored without its Keystore key. The plugin detects that (verified read at open time) and resets
  the store once instead of failing forever; the user is logged out rather than stuck.
- Verification once CI can build: `cd app && npm run sync && cd android && ./gradlew assembleDebug`,
  then on a device with a lockscreen: log in → `isBiometricAvailable()` → gate on → kill the app →
  `getToken()` must return `{token: null, locked: true}` → unlock → token present; then clear the
  app's WebView data (`adb shell pm clear app.mwri.flix` is too destructive while testing, use
  Settings → Apps → Storage → Clear storage) and confirm the token is restored on the next start.
