# Third-party components · اعلان اجزای ثالث

MwriFlix is distributed under the **GNU General Public License v3.0** (see
[LICENSE](LICENSE)). That choice is driven by the Android player, which bundles
FFmpeg through NextLib, and FFmpeg is licensed under the GPL when built with its
GPL components enabled.

The complete corresponding source of this application is this repository
(<https://github.com/khode-mwri/mwri-nama>), which is what GPLv3 asks us to make
available to everyone who receives an APK built from it.

## Bundled in the Android app

| Component | License | Where | What it does |
| --- | --- | --- | --- |
| **NextLib** (`nextlib-media3ext` 0.8.4) | **GPL-3.0** | `app/android/app/build.gradle` | Prebuilt Media3 FFmpeg renderers and the `libmedia3ext.so` bridge |
| **FFmpeg** (libavcodec, libavutil, libswresample, libswscale) | **GPL-3.0** (as built by NextLib) | `jni/<abi>/*.so` inside the APK | Software decoders for AC-3 / E-AC-3 / DTS / TrueHD audio and HEVC video |
| **AndroidX Media3 / ExoPlayer** 1.5.1 | Apache-2.0 | `app/android/app/build.gradle` | Player engine |
| **AndroidX WorkManager** 2.10.0 | Apache-2.0 | — | Resumable downloads |
| **AndroidX Security Crypto** 1.1.0 | Apache-2.0 | — | Encrypted token storage |
| **AndroidX Biometric** 1.1.0 | Apache-2.0 | — | Biometric unlock |
| **Capacitor** 8 | MIT | `app/` | WebView shell and plugin bridge |

## Build-time and server-side

| Component | License | Where |
| --- | --- | --- |
| **esbuild** | MIT | `tools/build-frontend.mjs` (frontend bundles) |
| **Cloudflare Workers / D1** | platform terms | server runtime, not redistributed |

## Replacing the GPL-covered part

The FFmpeg decoders exist only to play codecs the device cannot decode in
hardware. Removing them means removing `nextlib-media3ext` from
`app/android/app/build.gradle` and the `NextRenderersFactory` in
`PlayerActivity`, after which the project no longer needs a GPL-compatible
license for the app itself. An LGPL-licensed FFmpeg build is the alternative if
the codec support is wanted without the GPL obligations.

## Source offer

If you received an APK and want the exact source it was built from: the commit
is recorded in the release notes and the tag (`v<version>`) points at it.
`git clone https://github.com/khode-mwri/mwri-nama && git checkout v<version>`
reproduces it.
