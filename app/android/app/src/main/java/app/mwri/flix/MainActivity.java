/*
 * SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 MwriFlix — https://mwri.app
 */

package app.mwri.flix;

import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import com.getcapacitor.WebViewListener;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.lang.ref.WeakReference;
import java.nio.charset.StandardCharsets;
import java.util.Collections;

import app.mwri.flix.client.AppSignature;
import app.mwri.flix.client.MwriClientPlugin;
import app.mwri.flix.download.MwriDownloadPlugin;
import app.mwri.flix.player.MwriPlayerPlugin;
import app.mwri.flix.secure.MwriSecurePlugin;

/**
 * MwriFlix Android shell.
 *
 * <p>Plugins must be registered BEFORE super.onCreate(), because BridgeActivity builds the plugin
 * registry during its own onCreate().
 *
 * <p>The app loads the interface bundled inside the APK ({@code https://localhost}) instead of the live
 * site, so a site outage cannot take the app down. The remote mirrors remain only as a last-resort
 * rescue in the fallback chain:
 * Capacitor's WebViewLocalServer answers every extensionless path with index.html, which swallowed
 * the site's own /api/* fetches. Since the page now comes from the network instead of
 * assets/public/index.html, the bridge shims cannot be injected by an HTML script tag any more -
 * they are injected from here, at document start, exactly like Capacitor injects its own runtime.
 * {@code npm run sync:web} still builds assets/public/native-bridge.js; this activity only injects
 * that file into the remote page.
 *
 * <h2>Startup resilience (black-screen fix)</h2>
 *
 * <p>{@code server.url} points at a Cloudflare-hosted site that is blocked or unreliable on some
 * Iranian ISPs. When the first navigation failed the WebView had nothing to render, so users saw a
 * black screen and the app never recovered. The shell now runs a three-step fallback chain:
 *
 * <pre>
 *   https://localhost (bundled)  ->  https://mwri.app  ->  https://www.mwri.app  ->  ...workers.dev
 *                                         (1.5 s between attempts, then a local offline page)
 * </pre>
 *
 * <p>Attempt 1 is Capacitor's own initial navigation to {@code server.url}; the shell adopts it
 * instead of issuing a second {@code loadUrl()} for the same URL (a cancelled navigation can be
 * reported as a spurious main-frame {@code ERROR_UNKNOWN}, which would advance the chain for no
 * reason). Later attempts are navigations started from here, tracked by {@link #generation}.
 * A main-frame {@code onReceivedError} whose code belongs to the connectivity / SSL / timeout
 * family (or a main-frame HTTP 5xx) marks the attempt as failed; after {@link #RETRY_DELAY_MS} the
 * next origin is tried. When the chain is exhausted - or the WebView never answers within
 * {@link #ATTEMPT_TIMEOUT_MS} - the local offline page in {@code res/raw/offline.html} is rendered
 * with {@code loadDataWithBaseURL}. That page is a real document (dark #070b16, logo, a Persian
 * "connection failed" headline + a retry button), so there is always something on screen.
 *
 * <p>The retry button calls the {@code MwriShell} JavaScript interface, which restarts the chain
 * from the primary origin on the UI thread. The interface is a static class holding only a
 * {@link WeakReference} to this activity, so it cannot leak the activity context.
 *
 * <h2>Splash screen</h2>
 *
 * <p>The splash is hidden right after the first confirmed page load and right after the offline
 * page is shown. The actual hide goes through Capacitor's SplashScreen plugin JS API
 * ({@code Capacitor.Plugins.SplashScreen.hide()}), and only when {@code bridge.getPlugin(...)}
 * confirms the plugin exists. Nothing waits on it: the plugin's {@code launchAutoHide} (1.2 s) is
 * the hard upper bound, so the splash can never spin forever.
 *
 * <h2>Bridge injection</h2>
 *
 * <p>The 65 KB native-bridge bundle is read on a worker thread in {@link #onCreate}, and
 * {@code addDocumentStartJavaScript} is called once per allowed origin (all three hosts of the
 * chain) as soon as the read finishes. The registration has to be in place before a document
 * starts loading; because the worker read can lose that race for the very first navigation, an
 * {@code onPageLoaded} listener is kept as a safety net (the shim guards double injection through
 * {@code window.MwriNativeReady}). Later attempts and later navigations are always covered by the
 * document-start registration.
 */
public class MainActivity extends BridgeActivity {

    private static final String TAG = "MwriShell";

    /**
     * App marker appended to the WebView User-Agent (see {@link #tagUserAgent()}).
     * The Worker matches the lowercase form {@code " mwriflixapp/"} only; keep the
     * two spellings in sync with {@code looksLikeAppRequest()} in
     * mwri-core/src/utils/security.js.
     */
    private static final String UA_APP_TOKEN = "MwriFlixApp/";

    /**
     * The bundled shell first: Capacitor serves {@code www/} from the APK at this origin, so the
     * app's first paint never needs the network. The remote mirrors stay as a last-resort rescue
     * if the bundled load is ever broken (a corrupted install), not as a dependency.
     */
    private static final String[] FALLBACK_URLS = {
        "https://localhost",
        "https://mwri.app",
        "https://www.mwri.app"
    };

    /** Bridge bundle copied into assets/public/ by `cap sync android`. */
    private static final String BRIDGE_ASSET = "public/native-bridge.js";

    /** Name of the JavaScript interface used by the offline page. */
    private static final String JS_INTERFACE_NAME = "MwriShell";

    /**
     * Base URL for the offline page. It is the bundled shell origin so that the page needs no
     * network at all and Capacitor's document-start runtime still applies to the data document.
     */
    private static final String ERROR_PAGE_BASE_URL = "https://localhost/";

    /** Delay between a failed origin and the next one (and before the offline page). */
    private static final long RETRY_DELAY_MS = 1500L;

    /**
     * How long a started navigation may stay unanswered before it is treated as failed. This is
     * the "no callback at all" safety net (a black-holed TCP connect on a filtered ISP can sit in
     * SYN retries far longer than a user is willing to stare at a black screen). While the WebView
     * reports real load progress the watchdog is extended (at most {@link #MAX_WATCHDOG_EXTENSIONS}
     * times), so a slow but reachable origin is not cut off.
     */
    private static final long ATTEMPT_TIMEOUT_MS = 12000L;

    /** Upper bound for watchdog extensions while {@code WebView.getProgress() > 0}. */
    private static final int MAX_WATCHDOG_EXTENSIONS = 2;

    /**
     * Grace window after {@code onPageFinished} before success is final. Some WebView versions
     * deliver a main-frame {@code onReceivedError} right after {@code onPageFinished}; without
     * this window that late error would either be ignored (leaving the blank WebView error
     * document on screen) or restart the chain after a good page. Error wins inside the window.
     */
    private static final long SUCCESS_GRACE_MS = 600L;

    /**
     * Absolute last-resort offline page. {@code res/raw/offline.html} is the real one; this string
     * (ASCII source, Persian text as \\u escapes so no compiler-encoding dependency) is used only
     * when the raw resource cannot be read, which must still never produce a black screen.
     */
    private static final String FALLBACK_ERROR_HTML =
        "<!doctype html><html lang=\"fa\" dir=\"rtl\"><head><meta charset=\"utf-8\">"
            + "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">"
            + "<title>MwriFlix</title><style>"
            + "html,body{margin:0;height:100%;background:#070b16;color:#eef1f7;"
            + "font-family:system-ui,-apple-system,'Segoe UI',Tahoma,sans-serif}"
            + "main{min-height:100%;display:flex;flex-direction:column;align-items:center;"
            + "justify-content:center;gap:14px;padding:24px;text-align:center}"
            + "h1{font-size:1.35rem;margin:0}p{margin:0;color:#a9b1c2;font-size:.95rem;"
            + "line-height:1.7}button{margin-top:8px;border:0;border-radius:10px;"
            + "padding:12px 22px;font-size:1rem;font-weight:700;color:#070b16;"
            + "background:linear-gradient(135deg,#2dd4bf,#8b5cf6);cursor:pointer}</style></head><body><main>"
            + "<div style=\"font-size:2rem;font-weight:800;letter-spacing:.06em\">MwriFlix</div>"
            + "<h1>\u0627\u062a\u0635\u0627\u0644 \u0628\u0631\u0642\u0631\u0627\u0631 \u0646\u0634\u062f</h1>"
            + "<p>\u062f\u0633\u062a\u0631\u0633\u06cc \u0628\u0647 \u0633\u0631\u0648\u0631 "
            + "\u0628\u0631\u0642\u0631\u0627\u0631 \u0646\u0634\u062f\u061b "
            + "\u0627\u062a\u0635\u0627\u0644 \u0631\u0627 \u0628\u0631\u0631\u0633\u06cc "
            + "\u06a9\u0646\u06cc\u062f \u0648 \u062f\u0648\u0628\u0627\u0631\u0647 "
            + "\u062a\u0644\u0627\u0634 \u06a9\u0646\u06cc\u062f.</p>"
            + "<button onclick=\"try{if(window.MwriShell&&typeof MwriShell.retry==='function')"
            + "{MwriShell.retry()}else{location.assign('https://localhost/')}}"
            + "catch(e){location.assign('https://localhost/')}\">"
            + "\u062a\u0644\u0627\u0634 \u062f\u0648\u0628\u0627\u0631\u0647</button>"
            + "</main></body></html>";

    // ---------------------------------------------------------------------------------------
    // Runtime state
    // ---------------------------------------------------------------------------------------

    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    /** Filled by the worker thread in {@link #preloadShellAssets()}. */
    private volatile String bridgeScript;
    private volatile String offlineHtml;

    private WebView webView;

    // Bridge injection bookkeeping.
    private boolean bridgeRegistered;
    private boolean bridgeInjectedOnPageLoad;

    // Splash bookkeeping.
    private boolean splashHidden;

    // Fallback-chain state machine.
    private boolean chainStarted;
    private boolean loading;
    private boolean errorPageVisible;
    private int currentAttempt = -1;
    private int generation;
    private int watchdogExtensions;
    private Runnable pendingRetry;
    private Runnable pendingSuccess;
    private boolean destroyed;

    // ---------------------------------------------------------------------------------------
    // Lifecycle
    // ---------------------------------------------------------------------------------------

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Start reading the bridge + offline page before super.onCreate() so the 65 KB asset read
        // has the whole WebView construction time to finish on the worker thread. Nothing on the
        // UI thread ever blocks on it.
        preloadShellAssets();

        registerPlugin(MwriPlayerPlugin.class);
        registerPlugin(MwriDownloadPlugin.class);
        registerPlugin(MwriSecurePlugin.class);
        // App identity for the anti-clone gate: native-bridge/client.js reads
        // it once per document and puts it on the same-origin /api/* calls as
        // `X-Mwri-App`. Registered like the other custom plugins (not via
        // capacitor.plugins.json); it must exist before the bridge builds its
        // registry, hence before super.onCreate().
        registerPlugin(MwriClientPlugin.class);

        super.onCreate(savedInstanceState);

        Log.i(TAG, "onCreate: bridge ready=" + (getBridge() != null));

        configureWebView();
        installShellWebViewClient();
        installJsInterface();
        installBridgeFallbackListener();
        startFallbackChain();
    }

    @Override
    public void onDestroy() {
        destroyed = true;
        Log.i(TAG, "onDestroy: stopping the fallback chain and shell callbacks");
        try {
            mainHandler.removeCallbacksAndMessages(null);
        } catch (Throwable t) {
            Log.w(TAG, "cannot clear shell callbacks", t);
        }
        pendingRetry = null;
        pendingSuccess = null;

        final WebView wv = webView;
        webView = null;
        if (wv != null) {
            try {
                wv.removeJavascriptInterface(JS_INTERFACE_NAME);
            } catch (Throwable t) {
                Log.w(TAG, "cannot remove the " + JS_INTERFACE_NAME + " JsInterface", t);
            }
        }
        super.onDestroy();
    }

    // ---------------------------------------------------------------------------------------
    // WebView configuration
    // ---------------------------------------------------------------------------------------

    /**
     * Aggressive caching + storage flags, and mixed content hard-blocked (the native player, not
     * the WebView, is responsible for plain http:// media). Applied right after super.onCreate()
     * so it also covers re-creations.
     */
    private void configureWebView() {
        final WebView wv = resolveWebView();
        if (wv == null) {
            Log.w(TAG, "configureWebView: the bridge WebView is not available");
            return;
        }
        webView = wv;

        try {
            final WebSettings settings = wv.getSettings();
            settings.setJavaScriptEnabled(true);
            settings.setDomStorageEnabled(true);
            settings.setDatabaseEnabled(true);
            settings.setCacheMode(WebSettings.LOAD_DEFAULT);
            settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
            Log.i(TAG, "webview settings: js=on domStorage=on database=on cache=LOAD_DEFAULT "
                + "mixedContent=NEVER_ALLOW");
        } catch (Throwable t) {
            Log.w(TAG, "cannot apply the WebView settings", t);
        }

        tagUserAgent();

        // A dark WebView background removes the white/black flash while a page is still blank.
        try {
            wv.setBackgroundColor(0xFF070B16);
            Log.i(TAG, "webview background set to #070b16");
        } catch (Throwable t) {
            Log.w(TAG, "cannot set the WebView background", t);
        }
    }

    private WebView resolveWebView() {
        try {
            final Bridge bridge = getBridge();
            if (bridge == null) {
                return null;
            }
            return bridge.getWebView();
        } catch (Throwable t) {
            Log.w(TAG, "cannot access the bridge WebView", t);
            return null;
        }
    }

    /**
     * Appends a stable token to the WebView User-Agent:
     * {@code " MwriFlixApp/<versionName>"}.
     *
     * <p>Why it exists: the Worker's attestation gate ({@code verifyAppAttestation} in
     * mwri-core/src/utils/security.js) refuses a request only when it comes from
     * <em>this</em> app. The obvious marker — an Android WebView adds {@code "; wv)"} to
     * its UA — is wrong, because every in-app browser on Android is a WebView too:
     * Telegram, Instagram and friends would be classified as "the app" and users
     * logging in from those browsers would be refused once {@code APP_GATE=on}. A
     * positive token identifies our shell and nothing else.
     *
     * <p>Consequence for the gate's threat model, stated where it matters: a clone that
     * drops the injected bridge can also drop this token, so the marker is only a
     * second lock on the same door as {@code X-Mwri-App}. It catches a repackage that
     * kept the shell (and therefore the token) but stripped the header.
     *
     * <p>The suffix is appended, never prepended, so the existing UA checks in
     * {@code js/player.js} ({@code /android/i}) keep working, and it is idempotent
     * across activity re-creations.
     */
    private void tagUserAgent() {
        final WebView wv = webView;
        if (wv == null) {
            return;
        }
        try {
            final WebSettings settings = wv.getSettings();
            final String current = settings.getUserAgentString();
            if (current == null || current.isEmpty()) {
                Log.w(TAG, "webview UA is empty; leaving it alone");
                return;
            }
            if (current.contains(UA_APP_TOKEN)) {
                Log.i(TAG, "webview UA already tagged as the app shell");
                return;
            }
            final String versionName = AppSignature.versionName(this);
            final String suffix = " MwriFlixApp/" + (versionName == null ? "0" : versionName);
            settings.setUserAgentString(current + suffix);
            Log.i(TAG, "webview UA tagged as the app shell (MwriFlixApp/" + versionName + ")");
        } catch (Throwable t) {
            // A missing UA token only disables the APP_GATE=on extra check; the
            // X-Mwri-App header is independent of it.
            Log.w(TAG, "cannot tag the webview User-Agent", t);
        }
    }

    /**
     * Replaces Capacitor's {@link BridgeWebViewClient} with a subclass that forwards every
     * callback to {@code super} (local server interception, bridge listener dispatch, intent
     * launching) and additionally feeds main-frame failures into the fallback chain.
     *
     * <p>{@link Bridge#setWebViewClient(BridgeWebViewClient)} is the supported hook for this; the
     * Capacitor client is a plain class with a public constructor, so subclassing is safe and no
     * reflection is involved.
     */
    private void installShellWebViewClient() {
        final Bridge bridge = getBridge();
        if (bridge == null) {
            Log.w(TAG, "installShellWebViewClient: bridge is null, fallback chain disabled");
            return;
        }
        try {
            final BridgeWebViewClient previous = bridge.getWebViewClient();
            final String previousName = previous == null ? "none" : previous.getClass().getSimpleName();
            bridge.setWebViewClient(new ShellWebViewClient(bridge, this));
            Log.i(TAG, "WebViewClient installed (previous: " + previousName + ")");
        } catch (Throwable t) {
            Log.w(TAG, "cannot install the fallback WebViewClient; the shell runs without retries", t);
        }
    }

    /** Exposes {@code MwriShell.retry()} to the offline page. Never holds the activity strongly. */
    private void installJsInterface() {
        final WebView wv = webView;
        if (wv == null) {
            Log.w(TAG, "installJsInterface: the bridge WebView is not available");
            return;
        }
        try {
            wv.addJavascriptInterface(new ShellJsInterface(this), JS_INTERFACE_NAME);
            Log.i(TAG, "JsInterface '" + JS_INTERFACE_NAME + "' installed");
        } catch (Throwable t) {
            Log.w(TAG, "cannot install the retry JsInterface", t);
        }
    }

    // ---------------------------------------------------------------------------------------
    // Offline page / retry
    // ---------------------------------------------------------------------------------------

    /**
     * Renders the local offline page. Called when every origin failed (and by {@link
     * #navigateToAttempt(int)} if the WebView itself is gone). The HTML is read from
     * {@code res/raw/offline.html} on the worker thread; if that failed, it is read here, and if
     * even that fails a built-in minimal page is used - the screen is never left blank.
     */
    private void showErrorPage() {
        if (destroyed) {
            return;
        }
        cancelPendingCallbacks();
        loading = false;
        errorPageVisible = true;

        Log.w(TAG, "all " + FALLBACK_URLS.length + " origins failed; showing the local offline page");

        String html = offlineHtml;
        if (html == null || html.trim().isEmpty()) {
            html = readRawResource(R.raw.offline, "offline page");
            offlineHtml = html;
        }
        if (html == null || html.trim().isEmpty()) {
            Log.w(TAG, "res/raw/offline.html is unavailable; using the built-in minimal page");
            html = FALLBACK_ERROR_HTML;
        }

        // Hide the splash here too: the offline page is a real, readable screen.
        hideSplashOnce();

        final WebView wv = webView;
        if (wv == null) {
            Log.e(TAG, "no WebView to render the offline page");
            return;
        }
        try {
            wv.loadDataWithBaseURL(ERROR_PAGE_BASE_URL, html, "text/html", "UTF-8", null);
            Log.i(TAG, "offline page rendered via loadDataWithBaseURL (" + html.length() + " chars)");
        } catch (Throwable t) {
            Log.w(TAG, "loadDataWithBaseURL failed; trying a base-less data load", t);
            try {
                wv.loadDataWithBaseURL(null, html, "text/html", "UTF-8", null);
                Log.i(TAG, "offline page rendered without a base URL");
            } catch (Throwable t2) {
                Log.e(TAG, "cannot render the offline page at all", t2);
            }
        }
    }

    /** Invoked from the offline page's retry button (through the {@code MwriShell} interface). */
    private void retryFromErrorPage() {
        if (destroyed) {
            return;
        }
        Log.i(TAG, "retry requested by the offline page; restarting the chain at " + FALLBACK_URLS[0]);
        errorPageVisible = false;
        loading = false;
        chainStarted = true;
        navigateToAttempt(0);
    }

    // ---------------------------------------------------------------------------------------
    // Fallback chain state machine
    // ---------------------------------------------------------------------------------------

    private void startFallbackChain() {
        if (chainStarted) {
            return;
        }
        chainStarted = true;

        final WebView wv = webView;
        if (wv == null) {
            Log.w(TAG, "startFallbackChain: the bridge WebView is not available");
            showErrorPage();
            return;
        }

        // Capacitor's Bridge constructor already called loadUrl(server.url) before super.onCreate()
        // returned, so attempt 1 is in flight. Adopting it (instead of issuing a second loadUrl for
        // the same URL) avoids cancelling that navigation - a cancelled main-frame navigation can
        // surface as a spurious onReceivedError(ERROR_UNKNOWN).
        currentAttempt = 0;
        generation += 1;
        loading = true;
        errorPageVisible = false;
        watchdogExtensions = 0;
        Log.i(TAG, "adopted Capacitor's initial load of " + FALLBACK_URLS[0]
            + " as attempt 1/" + FALLBACK_URLS.length
            + " (chain: " + FALLBACK_URLS.length + " origins, " + RETRY_DELAY_MS
            + " ms between attempts, " + ATTEMPT_TIMEOUT_MS + " ms per attempt)");
        armAttemptWatchdog(generation);
    }

    /**
     * A navigation that neither finishes nor reports an error must not strand the app on a blank
     * WebView (a filtered ISP can silently black-hole TCP connects). The runnable self-cancels as
     * soon as the attempt succeeds, fails or the generation moves on.
     */
    private void armAttemptWatchdog(final int attemptGeneration) {
        mainHandler.postDelayed(new Runnable() {
            @Override
            public void run() {
                if (destroyed || attemptGeneration != generation || !loading) {
                    return;
                }
                final int progress = currentProgress();
                if (progress > 0 && watchdogExtensions < MAX_WATCHDOG_EXTENSIONS) {
                    watchdogExtensions += 1;
                    Log.i(TAG, "origin " + (currentAttempt + 1) + "/" + FALLBACK_URLS.length
                        + " is still loading (" + progress + "%); extending the watchdog ("
                        + watchdogExtensions + "/" + MAX_WATCHDOG_EXTENSIONS + ")");
                    armAttemptWatchdog(attemptGeneration);
                    return;
                }
                Log.w(TAG, "origin " + (currentAttempt + 1) + "/" + FALLBACK_URLS.length
                    + " did not answer within " + ATTEMPT_TIMEOUT_MS + " ms (progress " + progress
                    + "%); treating it as failed");
                onMainFrameLoadFailure(-1, "no response within " + ATTEMPT_TIMEOUT_MS + " ms");
            }
        }, ATTEMPT_TIMEOUT_MS);
    }

    /** Current WebView progress (0 while nothing has been received), or -1 when unavailable. */
    private int currentProgress() {
        final WebView wv = webView;
        if (wv == null) {
            return -1;
        }
        try {
            return wv.getProgress();
        } catch (Throwable t) {
            return -1;
        }
    }

    private void navigateToAttempt(int index) {
        if (destroyed) {
            return;
        }
        if (index < 0 || index >= FALLBACK_URLS.length) {
            showErrorPage();
            return;
        }
        final WebView wv = webView;
        cancelPendingCallbacks();
        if (wv == null) {
            Log.w(TAG, "navigateToAttempt: the bridge WebView is not available");
            showErrorPage();
            return;
        }

        currentAttempt = index;
        generation += 1;
        loading = true;
        errorPageVisible = false;
        watchdogExtensions = 0;
        final String url = FALLBACK_URLS[index];

        Log.i(TAG, "loading origin " + (index + 1) + "/" + FALLBACK_URLS.length + ": " + url);
        try {
            wv.loadUrl(url);
        } catch (Throwable t) {
            Log.w(TAG, "loadUrl threw for " + url, t);
            onMainFrameLoadFailure(-1, "loadUrl threw " + t.getClass().getSimpleName());
            return;
        }
        armAttemptWatchdog(generation);
    }

    /**
     * A main-frame load failed. Keeps the attempt bookkeeping and schedules either the next origin
     * or the offline page after {@link #RETRY_DELAY_MS}.
     */
    private void onMainFrameLoadFailure(int code, String detail) {
        if (destroyed || !chainStarted) {
            return;
        }
        if (!loading) {
            Log.d(TAG, "late main-frame failure ignored (no attempt in flight): " + code + ", " + detail);
            return;
        }
        loading = false;
        if (pendingSuccess != null) {
            mainHandler.removeCallbacks(pendingSuccess);
            pendingSuccess = null;
        }

        final int failedAttempt = currentAttempt;
        final int failedGeneration = generation;
        final String failedUrl = (failedAttempt >= 0 && failedAttempt < FALLBACK_URLS.length)
            ? FALLBACK_URLS[failedAttempt]
            : "(unknown)";
        final boolean hasNext = failedAttempt + 1 < FALLBACK_URLS.length;

        Log.w(TAG, "origin " + (failedAttempt + 1) + "/" + FALLBACK_URLS.length + " failed ("
            + code + ", " + detail + "): " + failedUrl);
        if (hasNext) {
            Log.i(TAG, "next attempt " + FALLBACK_URLS[failedAttempt + 1] + " in " + RETRY_DELAY_MS + " ms");
        } else {
            Log.i(TAG, "chain exhausted; offline page in " + RETRY_DELAY_MS + " ms");
        }

        final long retryDelayMs = RETRY_DELAY_MS << Math.min(Math.max(failedAttempt, 0), 2);
        pendingRetry = new Runnable() {
            @Override
            public void run() {
                pendingRetry = null;
                if (destroyed || failedGeneration != generation) {
                    return;
                }
                if (hasNext) {
                    navigateToAttempt(failedAttempt + 1);
                } else {
                    showErrorPage();
                }
            }
        };
        mainHandler.postDelayed(pendingRetry, retryDelayMs);
    }

    /** Confirms a page load (or the offline page) and hides the splash. */
    private void onPageLoadFinished(String url) {
        if (destroyed || !chainStarted) {
            return;
        }
        if (errorPageVisible) {
            Log.i(TAG, "offline page finished loading: " + url);
            hideSplashOnce();
            return;
        }
        if (!loading) {
            Log.d(TAG, "page finished outside an attempt (site navigation): " + url);
            return;
        }

        final int finishedGeneration = generation;
        if (pendingSuccess != null) {
            mainHandler.removeCallbacks(pendingSuccess);
            pendingSuccess = null;
        }
        pendingSuccess = new Runnable() {
            @Override
            public void run() {
                pendingSuccess = null;
                if (destroyed || finishedGeneration != generation || !loading) {
                    return;
                }
                loading = false;
                // A confirmed load wins over a failure that was scheduled but has not fired yet.
                if (pendingRetry != null) {
                    mainHandler.removeCallbacks(pendingRetry);
                    pendingRetry = null;
                }
                final String loadedUrl = (currentAttempt >= 0 && currentAttempt < FALLBACK_URLS.length)
                    ? FALLBACK_URLS[currentAttempt]
                    : "(unknown)";
                Log.i(TAG, "origin loaded successfully: " + loadedUrl + "; fallback chain stopped");
                hideSplashOnce();
            }
        };
        mainHandler.postDelayed(pendingSuccess, SUCCESS_GRACE_MS);
        Log.i(TAG, "page finished (" + url + "); confirming success in " + SUCCESS_GRACE_MS + " ms");
    }

    private void cancelPendingCallbacks() {
        if (pendingRetry != null) {
            mainHandler.removeCallbacks(pendingRetry);
            pendingRetry = null;
        }
        if (pendingSuccess != null) {
            mainHandler.removeCallbacks(pendingSuccess);
            pendingSuccess = null;
        }
    }

    /**
     * Main-frame error family that means "this origin is not reachable from here" rather than
     * "this page has a bug": unknown, DNS, connect, I/O, timeout and SSL handshake. Everything
     * else (bad URL, unsupported scheme, file errors, ...) is left alone.
     */
    private static boolean isConnectivityErrorCode(int code) {
        switch (code) {
            case WebViewClient.ERROR_UNKNOWN:
            case WebViewClient.ERROR_HOST_LOOKUP:
            case WebViewClient.ERROR_CONNECT:
            case WebViewClient.ERROR_IO:
            case WebViewClient.ERROR_TIMEOUT:
            case WebViewClient.ERROR_FAILED_SSL_HANDSHAKE:
                return true;
            default:
                return false;
        }
    }

    // ---------------------------------------------------------------------------------------
    // Splash
    // ---------------------------------------------------------------------------------------

    /**
     * Best-effort splash hide. Uses the SplashScreen plugin's documented JS API, and only when the
     * plugin is actually registered. Never blocks: the plugin's launchAutoHide (1.2 s from
     * capacitor.config.json) guarantees the launch splash disappears even if this call cannot.
     */
    private void hideSplashOnce() {
        if (splashHidden) {
            return;
        }
        splashHidden = true;
        try {
            final Bridge bridge = getBridge();
            final boolean pluginRegistered = bridge != null && bridge.getPlugin("SplashScreen") != null;
            final WebView wv = webView;
            if (!pluginRegistered) {
                Log.i(TAG, "splash: SplashScreen plugin not registered; launchAutoHide covers it");
                return;
            }
            if (wv == null) {
                Log.i(TAG, "splash: no WebView to ask the plugin; launchAutoHide covers it");
                return;
            }
            wv.evaluateJavascript(
                "(function(){try{var C=window.Capacitor;"
                    + "if(C&&C.Plugins&&C.Plugins.SplashScreen"
                    + "&&typeof C.Plugins.SplashScreen.hide==='function'){C.Plugins.SplashScreen.hide();}"
                    + "}catch(e){}})();",
                null
            );
            Log.i(TAG, "splash: hide() requested through the SplashScreen plugin");
        } catch (Throwable t) {
            Log.w(TAG, "splash: hide request failed; launchAutoHide covers it", t);
        }
    }

    // ---------------------------------------------------------------------------------------
    // Bridge injection
    // ---------------------------------------------------------------------------------------

    /** Reads the bridge bundle and the offline page on a worker thread (UI thread stays free). */
    private void preloadShellAssets() {
        final Thread loader = new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    final String bridge = readBridgeAsset();
                    bridgeScript = bridge;
                    final String offline = readRawResource(R.raw.offline, "offline page");
                    offlineHtml = offline;
                    Log.i(TAG, "assets preloaded: bridge="
                        + (bridge == null ? "missing" : bridge.length() + " chars")
                        + ", offline=" + (offline == null ? "missing" : offline.length() + " chars"));
                    if (bridge != null && !bridge.trim().isEmpty()) {
                        runOnUiThread(new Runnable() {
                            @Override
                            public void run() {
                                registerBridgeForAllOrigins();
                            }
                        });
                    } else {
                        Log.w(TAG, "bridge asset missing or empty (" + BRIDGE_ASSET
                            + "); continuing as a plain web wrapper");
                    }
                } catch (Throwable t) {
                    Log.w(TAG, "asset preload failed", t);
                }
            }
        }, "mwri-assets");
        loader.setDaemon(true);
        loader.start();
        Log.i(TAG, "asset preload started on a worker thread");
    }

    /**
     * Registers the bridge as a document-start script for every origin in the chain (one call per
     * allowed origin, as required by {@link WebViewCompat#addDocumentStartJavaScript}). Retries are
     * harmless: called once per process from the asset worker.
     */
    private void registerBridgeForAllOrigins() {
        if (destroyed || bridgeRegistered) {
            return;
        }
        final WebView wv = webView;
        final String js = bridgeScript;
        if (wv == null) {
            Log.w(TAG, "bridge document-start registration skipped: no WebView");
            return;
        }
        if (js == null || js.trim().isEmpty()) {
            Log.w(TAG, "bridge document-start registration skipped: asset missing or empty");
            return;
        }

        try {
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                Log.i(TAG, "DOCUMENT_START_SCRIPT not supported by this WebView; relying on the "
                    + "page-load injection");
                return;
            }
            int registered = 0;
            for (String origin : FALLBACK_URLS) {
                try {
                    WebViewCompat.addDocumentStartJavaScript(wv, js, Collections.singleton(origin));
                    registered += 1;
                    Log.i(TAG, "bridge document-start script registered for " + origin
                        + " (" + js.length() + " chars)");
                } catch (IllegalArgumentException e) {
                    Log.w(TAG, "document-start origin rule rejected: " + origin, e);
                } catch (Throwable t) {
                    Log.w(TAG, "document-start registration failed for " + origin, t);
                }
            }
            bridgeRegistered = registered > 0;
            Log.i(TAG, "bridge document-start registration done ("
                + registered + "/" + FALLBACK_URLS.length + " origins)");
        } catch (Throwable t) {
            Log.w(TAG, "bridge document-start registration failed", t);
        }
    }

    /**
     * Safety net for the startup race: if the worker read finishes after the first document
     * started, document-start registration is too late for that one document. Capacitor's
     * {@link WebViewListener} still fires on every finished page, so inject there while the
     * document-start registration is missing (or for the first page after it became available).
     * The shim itself is idempotent ({@code window.MwriNativeReady}), so double injection is safe.
     */
    private void installBridgeFallbackListener() {
        final Bridge bridge = getBridge();
        if (bridge == null) {
            Log.w(TAG, "installBridgeFallbackListener: bridge is null");
            return;
        }
        try {
            bridge.addWebViewListener(new WebViewListener() {
                @Override
                public void onPageLoaded(WebView view) {
                    if (view == null) {
                        return;
                    }
                    if (bridgeRegistered && bridgeInjectedOnPageLoad) {
                        // Document-start covers every later document; nothing to do.
                        return;
                    }
                    final String js = bridgeScript;
                    if (js == null || js.trim().isEmpty()) {
                        return;
                    }
                    try {
                        view.evaluateJavascript(js, null);
                        bridgeInjectedOnPageLoad = true;
                        Log.i(TAG, "bridge injected on page load (race safety net"
                            + (bridgeRegistered ? ", first page only" : "") + ")");
                    } catch (Throwable t) {
                        Log.w(TAG, "page-load bridge injection failed", t);
                    }
                }
            });
            Log.i(TAG, "bridge page-load safety net registered");
        } catch (Throwable t) {
            Log.w(TAG, "cannot register the bridge page-load safety net", t);
        }
    }

    // ---------------------------------------------------------------------------------------
    // Asset reading
    // ---------------------------------------------------------------------------------------

    /** Reads the bridge bundle copied into assets/public/ by `cap sync android`. */
    private String readBridgeAsset() {
        InputStream in = null;
        BufferedReader reader = null;
        try {
            in = getAssets().open(BRIDGE_ASSET);
            reader = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8));
            final StringBuilder sb = new StringBuilder();
            String line;
            while ((line = reader.readLine()) != null) {
                sb.append(line).append('\n');
            }
            return sb.toString();
        } catch (Throwable t) {
            Log.w(TAG, "cannot read " + BRIDGE_ASSET, t);
            return null;
        } finally {
            closeQuietly(reader);
            closeQuietly(in);
        }
    }

    /** Reads a res/raw resource as UTF-8. Used for {@code R.raw.offline}. */
    private String readRawResource(int resId, String label) {
        InputStream in = null;
        try {
            in = getResources().openRawResource(resId);
            final ByteArrayOutputStream out = new ByteArrayOutputStream();
            final byte[] buffer = new byte[8192];
            int read;
            while ((read = in.read(buffer)) != -1) {
                out.write(buffer, 0, read);
            }
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        } catch (Throwable t) {
            Log.w(TAG, "cannot read " + label + " (res/raw)", t);
            return null;
        } finally {
            closeQuietly(in);
        }
    }

    private static void closeQuietly(Closeable closeable) {
        if (closeable == null) {
            return;
        }
        try {
            closeable.close();
        } catch (Throwable ignored) {
            // nothing to do
        }
    }

    // ---------------------------------------------------------------------------------------
    // WebViewClient / JsInterface helpers
    // ---------------------------------------------------------------------------------------

    /**
     * Capacitor's client plus the fallback-chain hooks. Every override calls {@code super} first,
     * so the local server, the bridge listener list and {@code launchIntent} keep working exactly
     * as Capacitor expects.
     */
    private static final class ShellWebViewClient extends BridgeWebViewClient {

        private final WeakReference<MainActivity> activityRef;

        ShellWebViewClient(Bridge bridge, MainActivity activity) {
            super(bridge);
            this.activityRef = new WeakReference<MainActivity>(activity);
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            super.onReceivedError(view, request, error);
            final MainActivity activity = activityRef.get();
            if (activity == null || request == null || !request.isForMainFrame()) {
                return;
            }
            activity.onMainFrameLoadError(error, request.getUrl() == null ? null : request.getUrl().toString());
        }

        @Override
        public void onReceivedHttpError(WebView view, WebResourceRequest request,
                                        WebResourceResponse errorResponse) {
            super.onReceivedHttpError(view, request, errorResponse);
            final MainActivity activity = activityRef.get();
            if (activity == null || request == null || !request.isForMainFrame()) {
                return;
            }
            activity.onMainFrameHttpError(errorResponse, request.getUrl() == null ? null : request.getUrl().toString());
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            super.onPageFinished(view, url);
            final MainActivity activity = activityRef.get();
            if (activity != null) {
                activity.onPageLoadFinished(url);
            }
        }
    }

    /** Main-frame error classification; kept on the activity so all state stays in one place. */
    private void onMainFrameLoadError(WebResourceError error, String failingUrl) {
        if (!isCurrentAttemptOrigin(failingUrl)) {
            Log.d(TAG, "main-frame error for a stale origin ignored: " + failingUrl);
            return;
        }
        if (error == null) {
            onMainFrameLoadFailure(WebViewClient.ERROR_UNKNOWN, "unknown (null error)");
            return;
        }
        final int code = error.getErrorCode();
        final String description = String.valueOf(error.getDescription());
        if (!isConnectivityErrorCode(code)) {
            Log.d(TAG, "main-frame error " + code + " (" + description
                + ") is not a connectivity/SSL/timeout failure; keeping the page");
            return;
        }
        Log.w(TAG, "main-frame connectivity error: code=" + code + ", description=" + description
            + ", url=" + failingUrl);
        onMainFrameLoadFailure(code, description);
    }

    /** Main-frame HTTP 429/5xx means the origin answered with a server error page, not the app. */
    private void onMainFrameHttpError(WebResourceResponse errorResponse, String failingUrl) {
        if (!isCurrentAttemptOrigin(failingUrl)) {
            Log.d(TAG, "main-frame HTTP error for a stale origin ignored: " + failingUrl);
            return;
        }
        final int status = errorResponse == null ? 0 : errorResponse.getStatusCode();
        if (status != 429 && status < 500) {
            Log.d(TAG, "main-frame HTTP " + status + " is not a server failure; keeping the page");
            return;
        }
        Log.w(TAG, "main-frame HTTP error " + status + " for " + failingUrl);
        onMainFrameLoadFailure(status, "HTTP " + status);
    }

    /**
     * Protects the new attempt from a late error callback of the previous one: a failure is only
     * accepted when its host belongs to the origin currently loading. Unknown/unparsable URLs are
     * accepted (never drop a real failure because of a parsing detail).
     */
    private boolean isCurrentAttemptOrigin(String failingUrl) {
        if (failingUrl == null || failingUrl.isEmpty()) {
            return true;
        }
        if (currentAttempt < 0 || currentAttempt >= FALLBACK_URLS.length) {
            return true;
        }
        try {
            final String failingHost = Uri.parse(failingUrl).getHost();
            final String expectedHost = Uri.parse(FALLBACK_URLS[currentAttempt]).getHost();
            if (failingHost == null || expectedHost == null) {
                return true;
            }
            return expectedHost.equalsIgnoreCase(failingHost);
        } catch (Throwable t) {
            return true;
        }
    }

    /**
     * The offline page's retry button. Static + {@link WeakReference}: the interface is exposed to
     * remote page content, so it must not keep the activity alive or expose anything else.
     */
    private static final class ShellJsInterface {

        private final WeakReference<MainActivity> activityRef;

        ShellJsInterface(MainActivity activity) {
            this.activityRef = new WeakReference<MainActivity>(activity);
        }

        @JavascriptInterface
        public void retry() {
            final MainActivity activity = activityRef.get();
            if (activity == null) {
                Log.w(TAG, "retry(): the activity is gone");
                return;
            }
            Log.i(TAG, "retry() called from the offline page");
            activity.mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    activity.retryFromErrorPage();
                }
            });
        }
    }
}
