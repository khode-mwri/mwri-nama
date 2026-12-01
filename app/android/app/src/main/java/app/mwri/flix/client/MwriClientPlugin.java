/*
 * SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 MwriFlix — https://mwri.app
 */

package app.mwri.flix.client;

import android.content.Context;
import android.util.Log;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * MwriClient — app identity attestation for the anti-clone gate.
 *
 * <p>One method, one purpose: tell the WebView which build it is running, so
 * {@code app/native-bridge/client.js} can put the value on the same-origin
 * {@code /api/*} calls as {@code X-Mwri-App: <signatureSha256>.<versionName>}.
 * The Worker then decides whether that build may use the API
 * ({@code verifyAppAttestation()} in mwri-core/src/utils/security.js; fail-open
 * while {@code APP_SIGNATURE_SHA256} is unbound).
 *
 * <p><b>What is returned</b> — exactly four keys, never anything else:
 *
 * <pre>
 * {
 *   "signatureSha256": "&lt;64 lowercase hex&gt;" | null,   signing certificate digest
 *   "packageName":     "app.mwri.flix",                      informational
 *   "versionName":     "1.4.2" | null,                       informational
 *   "androidIdHash":   "&lt;64 lowercase hex&gt;" | null      sha256(ANDROID_ID + packageName)
 * }
 * </pre>
 *
 * <p>The raw {@code ANDROID_ID} is computed inside {@link AppSignature} and
 * never returned, logged or put in an event: only its hash leaves this plugin.
 * {@code null} (JSON null, not a missing key) means "the platform would not tell
 * us" — the JS side then sends no header rather than a bogus one.
 *
 * <p><b>Threading.</b> The PackageManager/Settings reads are binder calls, so
 * the whole body runs on a single daemon worker thread and resolves the call
 * from there; Capacitor accepts a resolve from any thread and the UI thread is
 * never blocked. Results are cached process-wide in {@link AppSignature}, so
 * repeated calls (one per document start) do not repeat the reads.
 *
 * <p>Registered manually in {@code MainActivity.onCreate()} together with
 * {@code MwriPlayer}, {@code MwriDownload} and {@code MwriSecure} — this class
 * is deliberately not in {@code capacitor.plugins.json}.
 */
@CapacitorPlugin(name = "MwriClient")
public class MwriClientPlugin extends Plugin {

    private static final String TAG = "MwriClient";

    /** Serialised worker: one fingerprinted read at a time, never on the UI thread. */
    private static final ExecutorService WORKER = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "mwri-client-id");
        thread.setDaemon(true);
        return thread;
    });

    @Override
    public void load() {
        // Nothing to wire up: everything is computed lazily on the first call.
    }

    /**
     * {@code getAttestation()} -> {@code {signatureSha256, packageName, versionName, androidIdHash}}.
     *
     * <p>Never rejects: a device that cannot report its identity gets JSON nulls,
     * which the JS shim treats as "send no header". A rejection here would only
     * add an unhandled promise rejection to the page for no benefit.
     */
    @PluginMethod
    public void getAttestation(PluginCall call) {
        final Context context = storageContext();
        try {
            WORKER.execute(() -> {
                try {
                    call.resolve(buildAttestation(context));
                } catch (RuntimeException e) {
                    // Only the exception type: a message could carry a path or a value.
                    Log.w(TAG, "getAttestation failed: " + e.getClass().getSimpleName());
                    call.resolve(emptyAttestation());
                }
            });
        } catch (RuntimeException e) {
            // Executor already shut down (process teardown): answer instead of hanging the call.
            Log.w(TAG, "getAttestation could not be scheduled: " + e.getClass().getSimpleName());
            call.resolve(emptyAttestation());
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Internals
    // ---------------------------------------------------------------------------------------------

    /**
     * Assembles the four keys.
     *
     * <p>The `catch (Exception)` is deliberate insurance: org.json's
     * {@code put(String, Object)} declares {@code JSONException} in the platform
     * implementation, while Capacitor's {@code JSObject} overrides the overloads
     * without it. Catching {@code Exception} compiles under both shapes (a
     * {@code catch (Exception)} is legal even when nothing checked is thrown) and
     * keeps this class independent of which artefact wins. The existing
     * {@code MwriSecurePlugin} calls {@code put(String, String)} the same way,
     * so this is belt and braces, not a known gap.
     */
    private static JSObject buildAttestation(Context context) {
        JSObject result = new JSObject();
        try {
            result.put("signatureSha256", nullable(AppSignature.signingCertificateSha256(context)));
            result.put("packageName", nullable(AppSignature.packageName(context)));
            result.put("versionName", nullable(AppSignature.versionName(context)));
            result.put("androidIdHash", nullable(AppSignature.androidIdHash(context)));
        } catch (Exception e) {
            Log.w(TAG, "attestation assembly failed: " + e.getClass().getSimpleName());
            return emptyAttestation();
        }
        return result;
    }

    /**
     * Every key present, every value JSON null. The JS shim then treats it as
     * "no signature" and sends no header (which is the fail-open behaviour the
     * Worker expects from an old or broken client).
     */
    private static JSObject emptyAttestation() {
        JSObject result = new JSObject();
        try {
            result.put("signatureSha256", JSONObject.NULL);
            result.put("packageName", JSONObject.NULL);
            result.put("versionName", JSONObject.NULL);
            result.put("androidIdHash", JSONObject.NULL);
        } catch (Exception ignored) {
            // Nothing sensible left to do; an empty object is still valid JSON.
        }
        return result;
    }

    /** JSON null (key present) instead of an absent key: JS can tell "unknown" from "malformed". */
    private static Object nullable(String value) {
        return value == null ? JSONObject.NULL : value;
    }

    /** Application context, so the plugin never pins a destroyed activity. */
    private Context storageContext() {
        Context context = getContext();
        if (context == null) {
            return null;
        }
        Context applicationContext = context.getApplicationContext();
        return applicationContext != null ? applicationContext : context;
    }
}
