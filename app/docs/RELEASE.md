# MwriFlix — Release Runbook (Android APK)

**Audience:** whoever cuts a MwriFlix release. Read §2 once, then §3 for every release.
**Scope:** this document covers the Android APK pipeline (GitHub Actions). It does not cover the
Cloudflare Workers deploy — see §6, which you must still read before adding files/folders to the repo.

Related: [`NATIVE-CONTRACT.md`](./NATIVE-CONTRACT.md) (§1 ground rules, §7 file ownership, §8 verification).

- Workflow: [`.github/workflows/build-apk.yml`](../../.github/workflows/build-apk.yml)
- Package: `app.mwri.flix` · minSdk 24 (Android 7.0) · target/compileSdk 36
- Artifact: `MwriFlix-<versionName>-<run_number>.apk`

---

## When a build is triggered

The owner asks for every build explicitly. After a change lands, the lead asks
"build now?" and only then starts a run. Nothing is released on a timer.

| Situation | Run this | Result |
| --- | --- | --- |
| quick compile check | `workflow_dispatch` (publish = false) | signed APK as an artifact, no Release |
| batched beta | `workflow_dispatch` with `publish = true` and a version | pre-release with v7/v8/universal + SHA256SUMS |
| ordinary push to `main` | automatic | unsigned debug APK as an artifact |

Tags no longer publish on their own: a release is always a deliberate dispatch,
so several changes ship together instead of one release per commit.

## 1. Trigger matrix — what runs when

| Trigger | Build | Signing | GitHub Release | Where the APK ends up |
|---|---|---|---|---|
| `push` of a tag matching **`v*`** (e.g. `v1.0.1`, `v1.2.0-beta.1`) | `assembleRelease` | **required** (all four secrets) | **yes** — prerelease if the tag contains `-` | Release page + workflow artifact |
| `workflow_dispatch` (manual run, optional `version_name` input) | `assembleRelease` | **required** | no | Workflow artifact only |
| `pull_request` → `main` | `assembleDebug` only | **never** (secrets are not available to PRs) | no | Workflow artifact only (`apk-debug-run-<n>`), 30-day retention |

Also:

- **Concurrency:** a newer commit on the same PR/ref cancels the older run. Tag runs are deliberately
  *not* cancelled, so a release upload cannot be torn down mid-flight.
- **Job timeout:** 40 min for the build job, 10 min for the publish job.
- **Version label resolution order:** `version_name` input → tag with the leading `v` stripped →
  `versionName` declared in `app/android/app/build.gradle` → `0.0.0`.
- **versionCode policy:** CI passes `-PappVersionCode=$((1000 + github.run_number))` and
  `-PappVersionName=<label>` to Gradle, so every run ships a strictly larger versionCode and
  sideloaded updates install over the previous build — no manual bumping. See §4.4.
- **Checksums:** the build job writes the SHA-256 of the APK into the run's **job summary**
  (`Actions → run → Summary`), into `SHA256SUMS.txt` next to the APK, and into the release notes.
- **PR safety:** `assembleDebug` never decodes a keystore and never fails because secrets are missing.

---

## 2. One-time setup: the signing keystore

> **Stop and read §5 first.** The keystore is the app's permanent identity. Losing it or replacing it
> cannot be undone.

### 2.1 Generate the key (once, ever)

Run from a machine that has a JDK (`keytool` ships with JDK 17/21). Keep the file out of every repo
directory, e.g. `~/keys/mwriflix-release.jks`.

```bash
keytool -genkeypair -v \
  -keystore mwriflix-release.jks \
  -storetype PKCS12 \
  -alias mwriflix \
  -keyalg RSA \
  -keysize 4096 \
  -validity 10000 \
  -dname "CN=MwriFlix, OU=Android, O=khode-mwri, L=Tehran, C=IR"
```

- `-validity 10000` ≈ 27 years. Never use a short validity: an expired key cannot sign updates.
- `-alias mwriflix` is the value for the `KEY_ALIAS` secret. Any ASCII alias works — but it must never change.
- `PKCS12` is the modern default. CI auto-detects the actual type (`JKS` or `PKCS12`) with `keytool`, so
  either works; do not rename the file to change the type.
- Passwords: use long, ASCII-safe passwords. Avoid characters that shells mangle (`$`, `` ` ``, `"`,
  `\`); the CI passes them through `-P` arguments.
- On Windows/PowerShell, run the same `keytool` line in PowerShell and quote `-dname` the same way.

Make a note of: **keystore file**, **store password**, **key alias**, **key password** (PKCS12 usually
uses the same password for both, but treat them as two separate values).

### 2.2 Verify the keystore before trusting it with a release

```bash
keytool -list -v -keystore mwriflix-release.jks -alias mwriflix
```

You must see `Your keystore contains 1 entry`, the alias `mwriflix`, and a long validity window.
CI performs this same check (non-verbose) and fails the release with
`::error title=Keystore check failed::` if the password or alias does not match.

### 2.3 Back it up — three copies, two media, one offline

1. Password manager entry (file + password + alias), and
2. an encrypted archive on external/offline storage (USB stick, safe), and
3. a second offline copy in a different physical location.

Do **not** rely on the GitHub secret as the backup: it is not downloadable, and if the repository or
the secret is ever deleted the key is gone.

### 2.4 Base64-encode the keystore

```bash
# Linux / Git Bash
base64 -w0 mwriflix-release.jks > keystore.b64

# macOS
base64 -i mwriflix-release.jks | tr -d '\n' > keystore.b64

# Windows PowerShell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("$PWD\mwriflix-release.jks")) |
  Set-Content -NoNewline keystore.b64
```

Then copy the **entire** single-line content of `keystore.b64` (PowerShell: `Get-Content .\keystore.b64 -Raw | Set-Clipboard`).
CI strips whitespace/CR characters, so a wrapped blob is tolerated — but do not paste anything else.

### 2.5 Add exactly four repository secrets

GitHub → repository **Settings → Secrets and variables → Actions → New repository secret**:

| Secret name | Value |
|---|---|
| `ANDROID_KEYSTORE_BASE64` | full content of `keystore.b64` from §2.4 |
| `KEYSTORE_PASSWORD` | the `-storepass` password of the keystore |
| `KEY_ALIAS` | the key alias, e.g. `mwriflix` |
| `KEY_PASSWORD` | the `-keypass` password of that key |

Rules:

- These four names are hard-coded in the workflow. Do not rename or split them.
- Repository secrets (not environment secrets) are what the workflow reads.
- No secret is ever echoed: CI passes them through environment variables into Gradle's
  `-Pandroid.injected.signing.*` properties, then deletes the decoded keystore in an `always()` step.
- If the org/repo default workflow token is restricted to read-only, the publish job may fail with
  `403 Resource not accessible by integration` — fix under **Settings → Actions → General →
  Workflow permissions → Read and write permissions**.

---

## 3. Cutting a release

### 3.1 Tag flow (the normal path)

```bash
git switch main
git pull --ff-only
# make sure the version you are about to ship is what you want (see §4 "versionCode")
git tag -a v1.0.1 -m "MwriFlix 1.0.1"
git push origin v1.0.1
```

- Only tags starting with `v` trigger the pipeline.
- The tag name (minus `v`) becomes the APK file label: `MwriFlix-1.0.1-<run_number>.apk`.
- `versionCode` is derived automatically (`1000 + run_number`) — never hand-edit it (§4.4).
- **Prerelease:** any `-` in the tag (e.g. `v1.1.0-beta.1`, `v1.1.0-rc1`) publishes a GitHub
  prerelease that is not marked "latest". Use this for test builds; plain `v1.1.0` publishes a stable
  release.
- Never move or delete a tag that already has a release: the APK bytes were signed against that
  version's notes/checksum. If you need to fix something, cut the next version.

### 3.2 Manual flow (artifact only, no release page)

GitHub → **Actions → Build MwriFlix APK → Run workflow**:

- Branch: `main`
- `version_name` (optional): label for the APK file, e.g. `1.0.2-hotfix`. Empty = `versionName`
  from `app/android/app/build.gradle`.

No GitHub Release is created; grab the APK from the run's **Artifacts** section.

### 3.3 Watch it

1. `Actions → Build MwriFlix APK → <run>`.
2. Open the **Summary** page: resolved version, build type, APK size, package/versionName/versionCode,
   and the **SHA-256** to publish next to the download link.
3. Typical duration: first run with a cold Gradle cache ~10–15 min; warm runs ~4–7 min. Hard cap 40 min.

### 3.4 Where the APK ends up

| Path | Contents | Retention |
|---|---|---|
| Run → **Artifacts** → `apk-release-run-<n>` / `apk-debug-run-<n>` | `MwriFlix-<versionName>-<run_number>.apk` + `SHA256SUMS.txt` | 30 days |
| Run → **Summary** | markdown table incl. SHA-256 | as long as the run is kept |
| **Releases** page (tag runs only) | the `.apk`, `SHA256SUMS.txt`, generated release notes + checksum block | permanent |

The APK file name is always `MwriFlix-<versionName>-<run_number>.apk`; the artifact *bundle* name adds
the build type so a debug download can never be mistaken for a release.

### 3.5 Verify a download before shipping it to users

```bash
sha256sum -c SHA256SUMS.txt
# or
sha256sum MwriFlix-1.0.1-42.apk
```

```powershell
Get-FileHash .\MwriFlix-1.0.1-42.apk -Algorithm SHA256
```

The value must equal the one in the run summary / release notes.

### 3.6 Smoke-test on a device

```bash
adb install -r MwriFlix-1.0.1-42.apk

# the installed build must report the same versionName/versionCode as the run summary
adb shell dumpsys package app.mwri.flix | grep -E "versionName|versionCode"   # bash / Git Bash
adb shell dumpsys package app.mwri.flix | Select-String "version"            # PowerShell
```

Then check: cold start reaches `https://mwri.app` inside the app (no blank screen), native player opens
a movie, download queue survives a restart, and the session token survives clearing the app's WebView
data. If the install fails with `INSTALL_FAILED_VERSION_DOWNGRADE`, see §4.4.

---

## 4. Prerequisites before the first CI run (and known gaps)

The workflow is only as good as the repo state; these are the things that will bite the first run:

1. **Repo state.** `app/` (including `app/android/gradle/wrapper/gradle-wrapper.jar` and
   `app/package-lock.json`) is committed, but **this workflow file and `app/docs/RELEASE.md` must be
   committed too** — GitHub only runs workflows that exist on the pushed ref. `tools/` is still
   untracked and is not needed by CI.
2. **`gradlew` executable bit.** The git index currently records `app/android/gradlew` as mode
   `100644`, i.e. not executable. Fix it once with
   `git update-index --chmod=+x app/android/gradlew` and commit; the workflow also runs
   `chmod +x ./gradlew` as a belt-and-braces measure, so a tag build will not fail on it.
3. **Lockfile / dependency install.** `app/package-lock.json` is committed and in sync, so CI runs
   `npm ci` and caches npm on the lockfile (reproducible installs). If a dependency changes, run
   `npm install` in `app/` locally and commit the regenerated lockfile — otherwise `npm ci` aborts with
   `EUSAGE` ("lock file is out of sync") before the build even starts.
4. **Version metadata contract.** `app/android/app/build.gradle` (owned by the shell/lead agent) reads
   `-PappVersionName` / `-PappVersionCode`; that is how this pipeline stamps every APK:
   - `versionName` = the resolved label (§1) — the same string that appears in the APK file name;
   - `versionCode` = `VERSION_CODE_BASE + github.run_number` (`1000 + run`, see the workflow `env:`), so
     it increases on every run and sideloaded updates pass Android's downgrade check with no manual
     bumping.
   The run summary prints the **requested** and the **packaged** versionName/versionCode. If they differ,
   the run emits `::warning title=Label differs from packaged version::` or
   `::warning title=versionCode not injected::` — that means build.gradle no longer reads those
   properties (or a local build fell back to the defaults `1` / `"1.0"`). Keep the property names as-is:
   they are the CI contract.
   `versionCode` can only go backwards if the workflow's run counter resets (workflow file deleted and
   re-created, repository transferred). If that ever happens, raise `VERSION_CODE_BASE` in the workflow
   `env:` block by a large step (e.g. `100000`) before the next release.
5. **SDK image.** CI explicitly installs `platforms;android-36` and `build-tools;36.0.0` (ndk not
   needed). If Google renames those packages, the `sdkmanager` step fails — bump `ANDROID_PLATFORM` /
   `ANDROID_BUILD_TOOLS` in the workflow `env:` block.
6. **Signing injection.** Signing relies on AGP's supported `-Pandroid.injected.signing.*` path because
   no `signingConfig` block exists in `app/android/app/build.gradle`. If anyone adds an explicit
   `signingConfig` to the `release` buildType, injection is ignored and the workflow's `apksigner verify`
   step fails the run on purpose (`::error title=Unsigned release APK::`) — never publish an unsigned APK.
7. **Action majors.** The workflow pins `checkout@v4`, `setup-java@v4`, `setup-node@v4`,
   `android-actions/setup-android@v3`, `gradle/actions/setup-gradle@v4`, `upload-artifact@v4`,
   `download-artifact@v4`. These are the Node-20-era majors; GitHub is deprecating that runtime, so if a
   run starts warning about (or refusing) Node 20, bump to the Node-24 majors and re-verify.
8. **Release publishing needs `gh`** (preinstalled on `ubuntu-latest`) and the job-scoped
   `contents: write` permission. The publishing job is separate from the build job precisely so the
   build never holds write permission.

---

## 5. ⚠️ THE KEYSTORE WARNING — read this twice

> **The signing keystore is the app's identity. Treat it like the production database password.**

**If you lose the keystore** (`ANDROID_KEYSTORE_BASE64`, the file, or its passwords):

- You can **never publish an update for `app.mwri.flix` again**. Android only installs an update whose
  signature matches the installed app; a new key produces `INSTALL_FAILED_UPDATE_INCOMPATIBLE`.
- Every installed user must **uninstall and reinstall**, losing their session token, download queue,
  playback positions and settings. On Google Play the app cannot be updated at all — you would have to
  ship a new package name and lose the install base and reviews.
- There is **no recovery**: no support ticket, no Google service, no "reset" restores a signing key.

**If you change or regenerate the keystore** (new alias, new password on a *new* key, "let's just make a
fresh one"): same consequence as losing it — installed users' updates break permanently.

**If the keystore leaks:** anyone can sign a malicious "update" for `app.mwri.flix` that Android will
trust. That is worse than a normal credential leak. Keep the file out of the repo, out of backups that
are shared, out of chat, out of CI logs, and out of tickets.

Operational rules:

- One keystore, one alias, for the lifetime of the package. Never regenerate "to be clean".
- Never commit `*.jks` / `*.keystore` / `*.p12` (already blocked by root `.gitignore` and
  `.assetsignore`; the CI copy at `app/android/keystore.jks` exists only inside the runner and is
  deleted in an `always()` step).
- Rotating a *password* is only possible by re-exporting the same key material — if in doubt, leave the
  existing secrets untouched and keep the offline backups current.
- If a key is suspected compromised, plan a **new package identity** deliberately (new applicationId),
  not a silent key swap under the same id.

---

## 6. `.assetsignore` safety rule (Cloudflare Workers assets)

`wrangler.json` serves this repository as the Worker's static assets:

```json
"assets": { "directory": ".", "binding": "ASSETS" }
```

**The repo root is the website's public document root.** Everything that is not excluded by
[`.assetsignore`](../../.assetsignore) is uploaded and is publicly downloadable at
`https://<worker>/<path>` — including files nobody intended to publish.

Current `.assetsignore` (the Android entries were added for this app):

```
_worker.js
.git*
README.md
wrangler.json*

# --- Android app / build artifacts (must never be published as site assets) ---
app/
tools/
node_modules/
*.apk
*.aab
*.jks
*.keystore
*.map
```

Why the Android entries exist:

| Rule | Why it must never be published |
|---|---|
| `app/` | the whole Capacitor/Android project: Java plugin sources, Gradle files/wrapper, `local.properties` path leaks, the generated `www/` copy, and a full copy of the site assets. Publishing it would leak app internals and roughly double the deploy size. |
| `tools/` | developer/ops scripts, not site content. |
| `node_modules/` | ~tens of thousands of files; would explode deploy size and time. |
| `*.apk`, `*.aab` | build outputs. A signed APK on the website is a public binary nobody can unpublish safely, it bloats the deploy, and it would also silently shadow the checksum/artifact flow (§3.4). |
| `*.jks`, `*.keystore` | **defense in depth.** If a signing key is ever committed by mistake, this rule is the last thing standing between that key and a public URL. Never remove it. |
| `*.map` | source maps would de-minify (`style.min.css`, `js/app.min.js`) the whole site. |
| `.git*` | hides `.git`, `.gitignore`, and — importantly — **`.github/`**, so CI config and this workflow are not published. |
| `_worker.js`, `wrangler.json*`, `README.md` | backend config/code and repo docs are not site content. |

### Rule when you add a new top-level folder or file

1. **Ask: is this part of the public website?**
   - **No** (native app, tooling, docs, CI, build output, secrets) → add it to `.assetsignore` in the
     **same commit** that introduces it: a directory as `folder/`, a file by name, and add a defensive
     extension rule (`*.jks`-style) when it can produce secret-bearing files. Then re-check §6's list so
     the comment block stays accurate.
   - **Yes** (a new page/asset directory served by the site) → do not ignore it, deploy, and confirm it
     actually renders at the expected URL.
2. `.assetsignore` lives at the root of the assets directory and applies to `wrangler deploy`. It is not
   itself published. It has no effect on GitHub Actions.
3. **This workflow must never create top-level files in the repo.** Everything it writes
   (`dist/`, `app/android/app/build/`, `app/android/keystore.jks`) exists only on the ephemeral runner,
   and `app/` is already excluded. If you ever reproduce the build locally, remember that a `dist/`
   folder at the repo root is **not** in `.assetsignore` — either build outside the repo or add it.
4. Verify before/after a deploy: run `npx wrangler deploy --dry-run` and watch the reported upload size
   (a sudden jump means something new got included), then request the suspicious path on the deployed
   worker and confirm it returns 404.
5. The Android pipeline does **not** deploy anything to Cloudflare: it only reads the site files through
   `npm run sync:web`. A red or green APK run cannot break the Workers deploy.

---

## 7. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `::error title=Missing signing secret::` | one of the four secrets is missing on a tag/dispatch run. Add it (§2.5). PR runs never need secrets. |
| `::error title=Corrupt keystore::` | `ANDROID_KEYSTORE_BASE64` decodes to 0 bytes — re-encode (§2.4), paste the whole blob. |
| `::error title=Keystore check failed::` | `KEYSTORE_PASSWORD` / `KEY_ALIAS` do not belong to that keystore file. Re-check with `keytool -list -v` (§2.2). |
| `::error title=Unsigned release APK::` | AGP signing injection was ignored (e.g. an explicit `signingConfig` was added) — see §4.6. Do not ship the APK. |
| `::error title=No APK produced::` | the Gradle step failed earlier (compile error, missing SDK platform, plugin registration). Read the `assembleRelease`/`assembleDebug` log. |
| `::error title=sdkmanager not found::` | the `Set up Android SDK` step failed. Re-run; if it persists, bump the action major (§4.7). |
| `Failed to find package 'tools'` | an older `setup-android` invocation tried to install the removed `tools` package; the workflow already overrides `packages: platform-tools` (§4.5). |
| `403 Resource not accessible by integration` when creating the release | workflow token is read-only at the org/repo level — §2.5 last bullet. |
| `INSTALL_FAILED_UPDATE_INCOMPATIBLE` on a device | the APK was signed with a different key than the installed app. This is the §5 disaster; stop and investigate before publishing anything. |
| `INSTALL_FAILED_VERSION_DOWNGRADE` on a device | the APK's `versionCode` is not larger than the installed one: the workflow run counter was reset (see §4.4), or the installed build came from a local `assembleRelease` with the default `versionCode 1`. |
| PR job skipped signing as expected, but the artifact is huge | debug APKs are larger (`assembleDebug`, no minification). Expected. |
| `Label differs from packaged version` / `versionCode not injected` warning | `app/android/app/build.gradle` stopped reading `-PappVersionName` / `-PappVersionCode`. The run summary shows requested vs packaged values (§4.4). |
| npm cache warning mentioning `package-lock.json` | the lockfile is not on the ref being built (e.g. it was committed after the tag). `app/package-lock.json` is committed on `main`; re-tag from a commit that contains it. |
| `npm ci` aborts with `EUSAGE` / "lock file is out of sync" | `app/package.json` changed without regenerating `app/package-lock.json`. Run `npm install` in `app/` and commit the lockfile (§4.3). |
| A tag build was re-run and the release now lists two APKs | each run attaches a new `…-<run_number>.apk` and keeps the previous asset. Re-running is idempotent for the *checksum file* but not for differently named APK assets — delete the stale asset on the release page if you need a single download. |
