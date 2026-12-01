# =============================================================================
# MwriFlix — R8 / ProGuard rules for the release build
# =============================================================================
# SPDX-License-Identifier: GPL-3.0-only
# Copyright (C) 2026 MwriFlix — https://mwri.app
#
# How to read this file
# ---------------------
# R8 sees every *direct* reference and rewrites/removes what it cannot prove is
# used. What it cannot see are the call sites of the opposite direction:
#
#   * Capacitor: the Java plugin registry is built from annotations and native
#     calls arrive by method name (@PluginMethod), so a renamed or removed
#     plugin class boots fine and then fails at runtime with "plugin not
#     implemented";
#   * the WebView: @JavascriptInterface methods are called by string name from
#     remote page content;
#   * WorkManager: Worker classes are instantiated by class name stored in the
#     database, not by a new-expression;
#   * nextlib/media3: the FFmpeg renderers are reached through native (JNI)
#     frames and per-ABI .so files, which resolve Java members by name.
#
# Each section below keeps exactly one of those boundaries. Everything is
# additive: nothing here disables minification for the app's own code as a
# whole, so class/field/method names of our non-reflective classes stay shrunk.
#
# Verify a release change with:
#   gradlew assembleRelease            (or the CI release job)
#   adb install -r app/build/outputs/apk/release/app-arm64-v8a-release.apk
# then smoke-test: cold start, catalogue, player (MKV + AC-3), a download,
# the biometric prompt and the attestation header (app/docs/PINS.md).
# =============================================================================

# -----------------------------------------------------------------------------
# 1. Metadata the reflective paths above need to keep
# -----------------------------------------------------------------------------
# @CapacitorPlugin / @PluginMethod are read at runtime, so the annotations must
# survive shrinking. Generic signatures and inner-class links are kept because
# plugin payloads are serialised through generic collections (List<...>,
# Map<String, Object>) and Capacitor reflects over enclosing/target classes.
# SourceFile/LineNumberTable come from proguard-android.txt already; they are the
# reason a release stack trace still maps with mapping.txt.
-keepattributes *Annotation*,Signature,InnerClasses,EnclosingMethod

# -----------------------------------------------------------------------------
# 2. Capacitor bridge
# -----------------------------------------------------------------------------
# The bridge is small and entirely reflective from the JS side (it builds the
# plugin list and the promise plumbing from annotations), so it is kept whole
# instead of guessing which members are reachable. This is a size trade-off
# (tens of KB), not a correctness one: the alternative is untestable here
# because Gradle cannot run in this environment.
-keep class com.getcapacitor.** { *; }

# Any plugin of ours (or of a future native feature) that the registry builds
# from @CapacitorPlugin(..): keep the class, its members and its annotations.
-keep @com.getcapacitor.annotation.CapacitorPlugin class * { *; }
-keep @interface com.getcapacitor.annotation.CapacitorPlugin

# @PluginMethod dispatch: Capacitor looks the method up by name in the plugin
# instance, so both the annotated methods and the (PluginCall) signature stay.
-keepclassmembers class * extends com.getcapacitor.Plugin {
    @com.getcapacitor.PluginMethod <methods>;
    public void *(com.getcapacitor.PluginCall);
}

# -----------------------------------------------------------------------------
# 3. MwriFlix native plugins (the four classes registered in MainActivity)
# -----------------------------------------------------------------------------
# Listed explicitly as well as through the annotation rule above: if the
# annotation attribute is ever dropped by a tooling change, these must still
# survive. Members are kept because the JS side reaches them by name.
-keep class app.mwri.flix.client.MwriClientPlugin { *; }
-keep class app.mwri.flix.secure.MwriSecurePlugin { *; }
-keep class app.mwri.flix.player.MwriPlayerPlugin { *; }
-keep class app.mwri.flix.download.MwriDownloadPlugin { *; }

# -----------------------------------------------------------------------------
# 4. WebView JavascriptInterface
# -----------------------------------------------------------------------------
# MainActivity$ShellJsInterface.retry() is called from the local offline page by
# name (window.MwriShell.retry()). An obfuscated name breaks the retry button
# silently, so the annotated method and its declaring class stay.
-keepclassmembers class app.mwri.flix.MainActivity$ShellJsInterface {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class app.mwri.flix.MainActivity$ShellJsInterface { *; }

# -----------------------------------------------------------------------------
# 5. WorkManager (download queue)
# -----------------------------------------------------------------------------
# DownloadWorker is instantiated by class name from the persisted WorkSpec, not
# by a constructor call R8 can see. The AndroidX rule is not guaranteed to cover
# a subclass in the app module, so it is stated here.
-keep class * extends androidx.work.ListenableWorker {
    public <init>(android.content.Context, androidx.work.WorkerParameters);
}
-keepnames class app.mwri.flix.download.DownloadWorker

# -----------------------------------------------------------------------------
# 6. Media3 / nextlib renderers
# -----------------------------------------------------------------------------
# nextlib-media3ext appends its FFmpeg software renderers as a fallback; those
# classes cross the JNI boundary (per-ABI libavcodec etc.) and are resolved by
# name from native code, which R8 cannot analyse. Keeping the package is what
# keeps AC-3/E-AC-3/DTS audio and HEVC video playable in the release APK.
-keep class io.github.anilbeesetti.nextlib.** { *; }

# The optional/absent codec classes nextlib probes for are not a build error;
# silence the warnings so a dependency bump cannot fail the release build.
-dontwarn io.github.anilbeesetti.nextlib.**

# Media3 ships its own consumer rules for the renderer factories and extensions;
# PlayerActivity implements androidx.media3.common.Player.Listener directly, so
# nothing there needs a keep rule of its own.

# -----------------------------------------------------------------------------
# 7. Small, standard keep rules for the JNI/reflection shims we rely on
# -----------------------------------------------------------------------------
# Native methods keep their names through JNI registration (-keepclasseswithmembernames
# is already in proguard-android.txt, repeated here so this file stands alone).
-keepclasseswithmembernames class * {
    native <methods>;
}
# Enum valueOf()/values() are reflective entry points used by JSON and media code.
-keepclassmembers enum * {
    public static **[] values();
    public static ** valueOf(java.lang.String);
}

# =============================================================================
# Deliberately NOT here
# =============================================================================
# - No -dontobfuscate and no blanket "-keep class app.mwri.flix.** { *; }": the
#   app's own non-reflective code (player UI, download paths, the fallback chain
#   in MainActivity) is exactly what minification is for.
# - No keystore, signing config or attestation hash: those are release secrets,
#   set in CI (app/docs/RELEASE.md) and in the Worker (mwri-core), never in the
#   APK source.
# =============================================================================
