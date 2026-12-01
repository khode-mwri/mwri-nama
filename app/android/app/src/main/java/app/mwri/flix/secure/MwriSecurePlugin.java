/*
 * SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 MwriFlix — https://mwri.app
 */

package app.mwri.flix.secure;

import android.app.KeyguardManager;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.appcompat.app.AppCompatActivity;
import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricPrompt;
import androidx.core.content.ContextCompat;
import androidx.fragment.app.FragmentActivity;
import androidx.security.crypto.EncryptedSharedPreferences;
import androidx.security.crypto.MasterKey;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

import java.io.IOException;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.util.Arrays;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * MwriSecure — encrypted session-token storage plus an optional biometric gate.
 *
 * <p>Contract: {@code app/docs/NATIVE-CONTRACT.md} §3.3 and §6.
 *
 * <p><b>Storage.</b> The D1 session token is the only secret this plugin owns. It lives in
 * {@link EncryptedSharedPreferences} (AES256-SIV for keys, AES256-GCM for values) whose master key
 * is generated inside {@code AndroidKeyStore} under the alias {@value #MASTER_KEY_ALIAS}. Nothing
 * is ever written to a plain file, {@code localStorage} is never touched from Java, and the token
 * never reaches a log line, an event payload or an error message — rejections carry a machine
 * readable {@code code} and a fixed sentence only.
 *
 * <p><b>Biometric gate.</b> The flag lives inside the same encrypted preferences. When it is on,
 * {@link #getToken(PluginCall)} returns {@code {token: null, locked: true}} until
 * {@link #unlockWithBiometric(PluginCall)} completes successfully <em>in this process</em>. The
 * process-wide unlocked flag is deliberately not persisted: a fresh process (or a restarted
 * WebView) must be re-authenticated. Disabling the gate while the session is still locked is
 * rejected with {@code LOCKED} unless biometrics have become unusable, so a page script cannot
 * simply switch the ceremony off and read the token back.
 *
 * <p><b>Threading.</b> Keystore/SharedPreferences work is disk + binder I/O, so every storage
 * operation runs on the single daemon {@link #WORKER} thread; only the biometric prompt itself
 * runs on the UI thread (it must, because {@link BiometricPrompt} is attached to the activity's
 * {@link androidx.fragment.app.FragmentManager}). Capacitor resolves plugin calls from any thread.
 *
 * <p><b>Token lifetime in memory.</b> The preference API takes a {@link String}, so one immutable
 * copy necessarily exists while a value is read or written. Everything this class controls is
 * zeroed instead: the validation buffer used by {@link #setToken(PluginCall)} is wiped in a
 * {@code finally} block and no token is cached in a field between calls.
 */
@CapacitorPlugin(name = "MwriSecure")
public class MwriSecurePlugin extends Plugin {

    private static final String TAG = "MwriSecure";

    /** Encrypted preferences file (the underlying file is still AES-GCM encrypted per value). */
    private static final String PREFS_FILE = "mwri_secure_store";
    /** AndroidKeyStore alias holding the AES256-GCM master key. */
    private static final String MASTER_KEY_ALIAS = "mwri_master_key";
    private static final String PREFS_KEY_TOKEN = "session_token";
    private static final String PREFS_KEY_GATE = "biometric_gate";

    private static final int MIN_TOKEN_LENGTH = 4;
    private static final int MAX_TOKEN_LENGTH = 8192;

    /*
     * Persian copy for the system biometric prompt. Kept as constants on purpose: strings.xml is
     * owned by the shell agent and this plugin must compile on its own. See REQUESTS.md ("auth")
     * for the optional move into res/values/strings.xml.
     */
    private static final String PROMPT_TITLE = "قفل موری‌فلیکس";
    private static final String PROMPT_SUBTITLE = "برای ادامه، هویت خود را با اثر انگشت یا چهره تأیید کنید";
    private static final String PROMPT_NEGATIVE = "انصراف";

    /**
     * Whether the biometric gate has been satisfied in this process. Static on purpose: the activity
     * (and therefore the plugin instance) is recreated on rotation, the unlock must survive that but
     * never a process death.
     */
    private static final AtomicBoolean UNLOCKED = new AtomicBoolean(false);

    /** Serialised storage executor: Keystore and SharedPreferences access never touches the UI thread. */
    private static final ExecutorService WORKER = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "mwri-secure-io");
        thread.setDaemon(true);
        return thread;
    });

    private static final Object PREFS_LOCK = new Object();
    private static SharedPreferences encryptedPrefs;

    /** Prompt currently on screen; only touched from the UI thread. */
    private BiometricPrompt activePrompt;
    /** Call waiting for the prompt result; only touched from the UI thread. */
    private PluginCall pendingUnlock;
    private final AtomicBoolean promptInFlight = new AtomicBoolean(false);

    @Override
    public void load() {
        // No wiring needed: storage is created lazily on the first call, off the UI thread.
    }

    // ---------------------------------------------------------------------------------------------
    // Contract methods (§6)
    // ---------------------------------------------------------------------------------------------

    /** {@code setToken({token})} -> {@code {ok: true}}. */
    @PluginMethod
    public void setToken(PluginCall call) {
        String raw = call.getString("token");
        String token = raw == null ? null : raw.trim();
        char[] probe = token == null ? new char[0] : token.toCharArray();
        try {
            if (!isPlausibleToken(probe)) {
                call.reject("TOKEN_INVALID: token must be 4-8192 printable characters", "TOKEN_INVALID");
                return;
            }
            onWorker(call, pending -> {
                SharedPreferences prefs = prefs();
                boolean stored = prefs.edit().putString(PREFS_KEY_TOKEN, token).commit();
                if (!stored) {
                    pending.reject("STORAGE_ERROR: the token could not be persisted", "STORAGE_ERROR");
                    return;
                }
                // A fresh token only arrives after a login / refresh / password reset, which means
                // the user was present seconds ago: do not lock them straight back out.
                UNLOCKED.set(true);
                JSObject result = new JSObject();
                result.put("ok", true);
                result.put("locked", false);
                pending.resolve(result);
            });
        } finally {
            Arrays.fill(probe, '\0');
        }
    }

    /** {@code getToken()} -> {@code {token, locked}}; {@code token} is always present (JSON null when absent/locked). */
    @PluginMethod
    public void getToken(PluginCall call) {
        onWorker(call, pending -> {
            SharedPreferences prefs = prefs();
            boolean gateEnabled = prefs.getBoolean(PREFS_KEY_GATE, false);
            boolean locked = gateEnabled && !UNLOCKED.get();
            String token = locked ? null : prefs.getString(PREFS_KEY_TOKEN, null);

            JSObject result = new JSObject();
            result.put("locked", locked);
            // JSONObject.NULL keeps the key present so JS sees null rather than undefined, which is
            // what distinguishes "locked / not stored" from a malformed response.
            result.put("token", token == null ? JSONObject.NULL : token);
            pending.resolve(result);
        });
    }

    /** {@code clearToken()} -> {@code {ok: true}}. */
    @PluginMethod
    public void clearToken(PluginCall call) {
        onWorker(call, pending -> {
            SharedPreferences prefs = prefs();
            boolean cleared = prefs.edit().remove(PREFS_KEY_TOKEN).commit();
            // The gate stays configured, but the secret is gone and the session is locked again.
            UNLOCKED.set(false);
            JSObject result = new JSObject();
            result.put("ok", cleared);
            pending.resolve(result);
        });
    }

    /** {@code isBiometricAvailable()} -> {@code {available, enrolled, reason}}. */
    @PluginMethod
    public void isBiometricAvailable(PluginCall call) {
        onWorker(call, pending -> {
            BioCapability capability = evaluateBiometrics(getContext());
            JSObject result = new JSObject();
            result.put("available", capability.available);
            result.put("enrolled", capability.enrolled);
            // Additive diagnostic field (the contract only requires available+enrolled).
            result.put("reason", capability.reason);
            pending.resolve(result);
        });
    }

    /**
     * {@code setBiometricGate({enabled})} -> {@code {ok: true}}.
     *
     * <p>Rejections: {@code BIOMETRIC_UNAVAILABLE} when enabling on a device that cannot satisfy the
     * gate; {@code LOCKED} when disabling a still-locked gate while biometrics are usable (call
     * {@link #unlockWithBiometric(PluginCall)} first); {@code STORAGE_ERROR} on storage failure.
     */
    @PluginMethod
    public void setBiometricGate(PluginCall call) {
        Boolean requested = call.getBoolean("enabled");
        if (requested == null) {
            call.reject("ENABLED_REQUIRED: missing boolean 'enabled'", "ENABLED_REQUIRED");
            return;
        }
        final boolean enabled = requested;
        onWorker(call, pending -> {
            SharedPreferences prefs = prefs();
            boolean currentlyEnabled = prefs.getBoolean(PREFS_KEY_GATE, false);
            BioCapability capability = evaluateBiometrics(getContext());
            if (enabled && (!capability.available || !capability.enrolled)) {
                // Enabling a gate that can never be satisfied would brick the stored session.
                pending.reject("BIOMETRIC_UNAVAILABLE: " + capability.reason, "BIOMETRIC_UNAVAILABLE");
                return;
            }
            if (!enabled && currentlyEnabled && !UNLOCKED.get() && capability.available && capability.enrolled) {
                // Turning the lock off while the session is still locked is itself a privileged
                // action: without this, any page script could flip the gate off and read the token
                // back, which would make the whole ceremony decorative. The UI is expected to call
                // unlockWithBiometric() first. When biometrics are no longer usable there is no
                // ceremony to perform, so disabling is allowed — that is the lockout escape hatch.
                pending.reject("LOCKED: unlock with biometrics before disabling the gate", "LOCKED");
                return;
            }
            if (!prefs.edit().putBoolean(PREFS_KEY_GATE, enabled).commit()) {
                pending.reject("STORAGE_ERROR: the gate flag could not be persisted", "STORAGE_ERROR");
                return;
            }
            // Turning the gate on locks the token immediately; turning it off means nothing is locked.
            UNLOCKED.set(!enabled);
            JSObject result = new JSObject();
            result.put("ok", true);
            result.put("enabled", enabled);
            result.put("locked", enabled);
            pending.resolve(result);
        });
    }

    /** {@code unlockWithBiometric()} -> {@code {unlocked: true}}. Rejects on cancel/error. */
    @PluginMethod
    public void unlockWithBiometric(PluginCall call) {
        if (getActivity() == null) {
            call.reject("NO_ACTIVITY: the app window is not available", "NO_ACTIVITY");
            return;
        }
        onWorker(call, pending -> {
            boolean gateEnabled = prefs().getBoolean(PREFS_KEY_GATE, false);
            if (!gateEnabled) {
                UNLOCKED.set(true);
                JSObject result = new JSObject();
                result.put("unlocked", true);
                result.put("gate", false);
                pending.resolve(result);
                return;
            }
            if (UNLOCKED.get()) {
                JSObject result = new JSObject();
                result.put("unlocked", true);
                result.put("gate", true);
                result.put("alreadyUnlocked", true);
                pending.resolve(result);
                return;
            }
            BioCapability capability = evaluateBiometrics(getContext());
            if (!capability.available || !capability.enrolled) {
                pending.reject("BIOMETRIC_UNAVAILABLE: " + capability.reason, "BIOMETRIC_UNAVAILABLE");
                return;
            }
            AppCompatActivity activity = getActivity();
            if (activity == null) {
                pending.reject("NO_ACTIVITY: the app window is not available", "NO_ACTIVITY");
                return;
            }
            try {
                activity.runOnUiThread(() -> showPrompt(activity, pending));
            } catch (RuntimeException e) {
                pending.reject("NO_ACTIVITY: the app window is not available", "NO_ACTIVITY");
            }
        });
    }

    // ---------------------------------------------------------------------------------------------
    // Biometric prompt (UI thread)
    // ---------------------------------------------------------------------------------------------

    private void showPrompt(FragmentActivity host, PluginCall call) {
        if (!promptInFlight.compareAndSet(false, true)) {
            call.reject("PROMPT_IN_PROGRESS: a biometric prompt is already showing", "PROMPT_IN_PROGRESS");
            return;
        }
        pendingUnlock = call;

        Executor mainExecutor = ContextCompat.getMainExecutor(host);
        BiometricPrompt.AuthenticationCallback callback = new BiometricPrompt.AuthenticationCallback() {
            @Override
            public void onAuthenticationError(int errorCode, @NonNull CharSequence errString) {
                promptInFlight.set(false);
                activePrompt = null;
                if (errorCode == BiometricPrompt.ERROR_CANCELED
                        || errorCode == BiometricPrompt.ERROR_USER_CANCELED
                        || errorCode == BiometricPrompt.ERROR_NEGATIVE_BUTTON) {
                    settleReject("CANCELED: the biometric prompt was dismissed", "CANCELED");
                } else if (errorCode == BiometricPrompt.ERROR_LOCKOUT
                        || errorCode == BiometricPrompt.ERROR_LOCKOUT_PERMANENT) {
                    settleReject("BIOMETRIC_LOCKOUT: too many attempts, try again later", "BIOMETRIC_LOCKOUT");
                } else {
                    settleReject("BIOMETRIC_ERROR: authentication could not be completed (" + errorCode + ")",
                            "BIOMETRIC_ERROR");
                }
            }

            @Override
            public void onAuthenticationFailed() {
                // A single non-matching attempt keeps the system dialog open, so the call must stay
                // pending. Only the error/success callbacks settle it.
                Log.w(TAG, "biometric attempt rejected by the system");
            }

            @Override
            public void onAuthenticationSucceeded(@NonNull BiometricPrompt.AuthenticationResult result) {
                promptInFlight.set(false);
                activePrompt = null;
                UNLOCKED.set(true);
                PluginCall pending = pendingUnlock;
                pendingUnlock = null;
                if (pending != null) {
                    JSObject out = new JSObject();
                    out.put("unlocked", true);
                    out.put("gate", true);
                    pending.resolve(out);
                }
            }
        };

        try {
            BiometricPrompt.PromptInfo promptInfo = new BiometricPrompt.PromptInfo.Builder()
                    .setTitle(PROMPT_TITLE)
                    .setSubtitle(PROMPT_SUBTITLE)
                    // BIOMETRIC_WEAK keeps face unlock on OEM devices that are not Class 3; the token
                    // is additionally protected at rest by the Keystore, so this is the right trade-off.
                    .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_WEAK)
                    .setNegativeButtonText(PROMPT_NEGATIVE)
                    .setConfirmationRequired(false)
                    .build();
            BiometricPrompt prompt = new BiometricPrompt(host, mainExecutor, callback);
            activePrompt = prompt;
            prompt.authenticate(promptInfo);
        } catch (RuntimeException e) {
            // Activity torn down between the posting and the prompt, or the fragment manager is gone.
            promptInFlight.set(false);
            activePrompt = null;
            pendingUnlock = null;
            call.reject("BIOMETRIC_ERROR: the biometric prompt could not be shown", "BIOMETRIC_ERROR");
        }
    }

    /** Settles the pending unlock call with a rejection (UI thread). */
    private void settleReject(String message, String code) {
        PluginCall pending = pendingUnlock;
        pendingUnlock = null;
        if (pending != null) {
            pending.reject(message, code);
        }
    }

    @Override
    protected void handleOnDestroy() {
        // The WebView (and the JS promise behind it) is being destroyed: never leave a call hanging.
        cancelActivePrompt();
        settleReject("CANCELED: the app window closed before unlock finished", "CANCELED");
        super.handleOnDestroy();
    }

    /** Dismisses the system dialog without triggering the callback (UI thread). */
    private void cancelActivePrompt() {
        BiometricPrompt prompt = activePrompt;
        activePrompt = null;
        promptInFlight.set(false);
        if (prompt != null) {
            try {
                prompt.cancelAuthentication();
            } catch (RuntimeException ignored) {
                // Already gone; nothing to dismiss.
            }
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Biometric capability detection
    // ---------------------------------------------------------------------------------------------

    /**
     * Result of the capability probe.
     *
     * <ul>
     *   <li>{@code available} — biometric hardware is present on the device.</li>
     *   <li>{@code enrolled} — an enrollment exists <em>and</em> is usable right now, which requires
     *       a secure lockscreen (checked explicitly: a device that reports an enrollment but has no
     *       keyguard credential is reported as {@code {available: true, enrolled: false}}).</li>
     *   <li>{@code reason} — machine readable detail for the UI.</li>
     * </ul>
     */
    private static final class BioCapability {

        final boolean available;
        final boolean enrolled;
        final String reason;

        BioCapability(boolean available, boolean enrolled, String reason) {
            this.available = available;
            this.enrolled = enrolled;
            this.reason = reason;
        }
    }

    private static BioCapability evaluateBiometrics(Context context) {
        if (context == null) {
            return new BioCapability(false, false, "NO_CONTEXT");
        }
        boolean hardware = hasBiometricHardware(context);
        boolean deviceSecure = isDeviceSecure(context);
        int status;
        try {
            status = BiometricManager.from(context).canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_WEAK);
        } catch (RuntimeException e) {
            // Some OEM implementations throw instead of returning an error code.
            return new BioCapability(hardware, false, "UNKNOWN");
        }
        switch (status) {
            case BiometricManager.BIOMETRIC_SUCCESS:
                if (!deviceSecure) {
                    // Enrolled biometrics with no secure lockscreen (OEM edge case, or the lock
                    // screen was removed after enrolling): the platform claims success but there is
                    // no credential behind the biometric, so the gate must not be offered.
                    return new BioCapability(true, false, "NO_SECURE_LOCKSCREEN");
                }
                return new BioCapability(true, true, "OK");
            case BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE:
                return new BioCapability(false, false, "NO_HARDWARE");
            case BiometricManager.BIOMETRIC_ERROR_HW_UNAVAILABLE:
                return new BioCapability(hardware, false, "HW_UNAVAILABLE");
            case BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED:
                if (!hardware) {
                    return new BioCapability(false, false, "NO_HARDWARE");
                }
                // Hardware is there but nothing usable is enrolled: either no enrollment at all, or
                // the enrollment exists while the device has no secure lockscreen. Either way the
                // caller must see {available: true, enrolled: false}.
                return new BioCapability(true, false, deviceSecure ? "NOT_ENROLLED" : "NO_SECURE_LOCKSCREEN");
            case BiometricManager.BIOMETRIC_ERROR_SECURITY_UPDATE_REQUIRED:
                return new BioCapability(hardware, false, "SECURITY_UPDATE_REQUIRED");
            // BiometricManager.BIOMETRIC_ERROR_NO_DEVICE_CREDENTIAL is not present in
            // androidx.biometric 1.1.0 (the version pinned in app/build.gradle), so it falls
            // through to the default branch below: the caller only consumes the
            // available/enrolled flags, not the reason string.
            default:
                return new BioCapability(hardware, false, "UNKNOWN");
        }
    }

    private static boolean hasBiometricHardware(Context context) {
        PackageManager packageManager = context.getPackageManager();
        if (packageManager == null) {
            return false;
        }
        // FEATURE_FINGERPRINT is API 23; FEATURE_FACE / FEATURE_IRIS are API 29 String constants and
        // are inlined at compile time, so referencing them is safe on minSdk 24.
        return packageManager.hasSystemFeature(PackageManager.FEATURE_FINGERPRINT)
                || packageManager.hasSystemFeature(PackageManager.FEATURE_FACE)
                || packageManager.hasSystemFeature(PackageManager.FEATURE_IRIS);
    }

    private static boolean isDeviceSecure(Context context) {
        KeyguardManager keyguardManager =
                (KeyguardManager) context.getSystemService(Context.KEYGUARD_SERVICE);
        return keyguardManager != null && keyguardManager.isDeviceSecure();
    }

    // ---------------------------------------------------------------------------------------------
    // Storage plumbing
    // ---------------------------------------------------------------------------------------------

    private interface StoredTask {
        void run(PluginCall call) throws GeneralSecurityException, IOException;
    }

    /** Runs {@code task} on the storage thread and turns any failure into a settled call. */
    private void onWorker(PluginCall call, StoredTask task) {
        WORKER.execute(() -> {
            try {
                task.run(call);
            } catch (Exception e) {
                // Only the exception type is logged: messages from the crypto stack may contain file
                // paths, and this class never lets anything token shaped near a log line.
                Log.w(TAG, "secure storage call failed: " + e.getClass().getSimpleName());
                call.reject("STORAGE_ERROR: secure storage is unavailable", "STORAGE_ERROR");
            }
        });
    }

    /**
     * Returns the encrypted preferences, creating them on first use.
     *
     * <p>If the master key is gone or no longer decrypts the file — an Android backup restore or a
     * lockscreen reset does exactly that — the file and the Keystore entry are wiped once and
     * recreated. The stored token is lost, which logs the user out: the only safe outcome, and far
     * better than a permanently unusable plugin.
     */
    private SharedPreferences prefs() throws GeneralSecurityException, IOException {
        synchronized (PREFS_LOCK) {
            if (encryptedPrefs == null) {
                Context context = storageContext();
                try {
                    encryptedPrefs = openVerifiedPrefs(context);
                } catch (GeneralSecurityException | IOException | RuntimeException first) {
                    Log.w(TAG, "encrypted storage unusable (" + first.getClass().getSimpleName()
                            + "), resetting keystore entry");
                    resetEncryptedStorage(context);
                    encryptedPrefs = openVerifiedPrefs(context);
                }
            }
            return encryptedPrefs;
        }
    }

    /** Application context keeps the static preferences from pinning a destroyed activity. */
    private Context storageContext() {
        Context context = getContext();
        Context applicationContext = context == null ? null : context.getApplicationContext();
        return applicationContext != null ? applicationContext : context;
    }

    private static SharedPreferences createPrefs(Context context) throws GeneralSecurityException, IOException {
        MasterKey masterKey = new MasterKey.Builder(context, MASTER_KEY_ALIAS)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build();
        return EncryptedSharedPreferences.create(
                context,
                PREFS_FILE,
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM);
    }

    /**
     * Opens the store and forces the lazily decrypted entries to be read once.
     *
     * <p>{@link EncryptedSharedPreferences} only touches the crypto stack when a value is read, so a
     * preferences file restored by Android backup (without its Keystore key) opens happily and then
     * fails on the first real read. Probing here turns that into a single recovery at open time
     * instead of a failure on every call.
     */
    private static SharedPreferences openVerifiedPrefs(Context context)
            throws GeneralSecurityException, IOException {
        SharedPreferences candidate = createPrefs(context);
        candidate.getBoolean(PREFS_KEY_GATE, false);
        candidate.getString(PREFS_KEY_TOKEN, null);
        return candidate;
    }

    private static void resetEncryptedStorage(Context context) {
        synchronized (PREFS_LOCK) {
            encryptedPrefs = null;
        }
        try {
            context.deleteSharedPreferences(PREFS_FILE);
        } catch (RuntimeException ignored) {
            // Best effort: the keystore reset below may still be enough.
        }
        try {
            KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
            keyStore.load(null);
            if (keyStore.containsAlias(MASTER_KEY_ALIAS)) {
                keyStore.deleteEntry(MASTER_KEY_ALIAS);
            }
        } catch (Exception ignored) {
            // Same best-effort rule; the caller surfaces STORAGE_ERROR if it still cannot work.
        }
    }

    /**
     * Rejects anything that clearly is not a session token: prevents an accidental account/session
     * blob from being persisted as the secret and keeps the stored value bounded.
     */
    private static boolean isPlausibleToken(char[] token) {
        if (token.length < MIN_TOKEN_LENGTH || token.length > MAX_TOKEN_LENGTH) {
            return false;
        }
        for (char value : token) {
            // Printable non-space ASCII only (JWT / opaque base64url tokens).
            if (value < 0x21 || value > 0x7E) {
                return false;
            }
        }
        return true;
    }
}
