package app.mwri.flix;

import android.os.Build;
import android.os.Bundle;
import android.util.Log;
import android.webkit.WebView;

import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.WebViewListener;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.Collections;

import app.mwri.flix.download.MwriDownloadPlugin;
import app.mwri.flix.player.MwriPlayerPlugin;
import app.mwri.flix.secure.MwriSecurePlugin;

/**
 * MwriFlix Android shell.
 *
 * Plugins must be registered BEFORE super.onCreate(), because BridgeActivity
 * builds the plugin registry during its own onCreate().
 *
 * The app loads the real origin ({@code https://mwri.app}) instead of a local
 * copy of the site: Capacitor's WebViewLocalServer answers every extensionless
 * path with index.html, which swallowed the site's own /api/* fetches. Since the
 * page now comes from the network instead of assets/public/index.html, the
 * bridge shims cannot be injected by an HTML script tag any more - they are
 * injected from here, at document start, exactly like Capacitor injects its own
 * runtime. `npm run sync:web` still builds assets/public/native-bridge.js; this
 * activity only injects that file into the remote page.
 */
public class MainActivity extends BridgeActivity {

    private static final String TAG = "MwriShell";
    private static final String REMOTE_ORIGIN = "https://mwri.app";
    private static final String BRIDGE_ASSET = "public/native-bridge.js";

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(MwriPlayerPlugin.class);
        registerPlugin(MwriDownloadPlugin.class);
        registerPlugin(MwriSecurePlugin.class);

        super.onCreate(savedInstanceState);

        // Capacitor registers its own document-start runtime in super.onCreate(),
        // so window.Capacitor is normally already defined when our script runs.
        // The shim does not rely on that (it waits for Capacitor), see
        // app/native-bridge/index.js.
        injectBridge();
    }

    /**
     * Injects assets/public/native-bridge.js into the remote page before any of
     * its own scripts run. Never throws: a missing bridge must not crash the app.
     */
    private void injectBridge() {
        final String js = readBridgeAsset();
        if (js == null || js.trim().isEmpty()) {
            Log.w(TAG, "bridge asset missing or empty (" + BRIDGE_ASSET + "); continuing as a plain web wrapper");
            return;
        }

        WebView webView = null;
        try {
            if (getBridge() != null) {
                webView = getBridge().getWebView();
            }
        } catch (Throwable t) {
            Log.w(TAG, "cannot access the bridge WebView", t);
        }
        if (webView == null) {
            Log.w(TAG, "bridge WebView is not available yet; skipping document-start injection");
            return;
        }

        try {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                WebViewCompat.addDocumentStartJavaScript(
                    webView,
                    js,
                    Collections.singleton(REMOTE_ORIGIN)
                );
                Log.i(TAG, "native bridge injected at document start for " + REMOTE_ORIGIN
                    + " (" + js.length() + " chars)");
                return;
            }

            // Old WebView (< 83 / WebKit < 1.4.0): no document-start script
            // support, so inject on every finished page load instead. The shim
            // runs after the site's scripts in this path, which is why index.js
            // additionally exposes window.MwriNativeReady.
            Log.i(TAG, "DOCUMENT_START_SCRIPT not supported (SDK " + Build.VERSION.SDK_INT
                + "); falling back to onPageLoaded injection");
            getBridge().addWebViewListener(new WebViewListener() {
                @Override
                public void onPageLoaded(WebView view) {
                    if (view == null) {
                        return;
                    }
                    try {
                        view.evaluateJavascript(js, null);
                        Log.i(TAG, "native bridge injected on page load (fallback path)");
                    } catch (Throwable t) {
                        Log.w(TAG, "fallback bridge injection failed", t);
                    }
                }
            });
        } catch (Throwable t) {
            // A failing privacy/security policy on the allowed origin, a dead
            // WebView or a missing asset all land here; none may crash the app.
            Log.w(TAG, "native bridge injection failed; continuing as a plain web wrapper", t);
        }
    }

    /** Reads the bridge bundle copied into assets/public/ by `cap sync android`. */
    private String readBridgeAsset() {
        InputStream in = null;
        BufferedReader reader = null;
        try {
            in = getAssets().open(BRIDGE_ASSET);
            reader = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = reader.readLine()) != null) {
                sb.append(line).append('\n');
            }
            return sb.toString();
        } catch (Throwable t) {
            Log.w(TAG, "cannot read " + BRIDGE_ASSET, t);
            return null;
        } finally {
            if (reader != null) {
                try {
                    reader.close();
                } catch (Throwable ignored) {
                    // nothing to do
                }
            }
            if (in != null) {
                try {
                    in.close();
                } catch (Throwable ignored) {
                    // nothing to do
                }
            }
        }
    }
}
