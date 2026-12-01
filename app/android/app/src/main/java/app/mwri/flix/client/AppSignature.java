/*
 * SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 MwriFlix — https://mwri.app
 */

package app.mwri.flix.client;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.provider.Settings;
import android.util.Log;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;

/**
 * App identity fingerprints for the anti-clone attestation gate.
 *
 * <p>Three values, all safe to hand to a WebView:
 *
 * <ul>
 *   <li>{@link #signingCertificateSha256(Context)} — lowercase hex SHA-256 of the APK's signing
 *       certificate. This is the app's identity as far as the Worker is concerned: a repackaged
 *       clone is signed with the attacker's key, so its digest differs from ours and
 *       {@code verifyAppAttestation()} on the server can refuse it. The same value is public by
 *       construction (it is inside every installed APK), which is why sending it as a request
 *       header leaks nothing.</li>
 *   <li>{@link #androidIdHash(Context)} — {@code sha256(ANDROID_ID + packageName)}, lowercase hex.
 *       A per-install value that the server may use to notice one clone making many accounts. The
 *       <b>raw ANDROID_ID never leaves this class</b>: it is read once, mixed with the package name
 *       and hashed; only the digest is returned, logged or put in a plugin result.</li>
 *   <li>{@link #versionName(Context)} / {@link #packageName(Context)} — informational, sent with
 *       the header as {@code <digest>.<versionName>} so the server can log which build called.</li>
 * </ul>
 *
 * <p><b>Why {@code GET_SIGNATURES} and not {@code GET_SIGNING_CERTIFICATES}.</b> The latter exists
 * since API 28 and needs a second code path plus {@code SigningInfo}; for a single-signer APK both
 * return the same certificate bytes. This project signs every release with one key, so the legacy
 * constant (deprecated on API 28+, still functional, and available on every supported API level,
 * minSdk 24) keeps this class to one code path and one failure mode. If signing ever moves to
 * multiple signers or key rotation, index 0 of {@code PackageInfo.signatures} is the signer the
 * package manager reports first — that would need an explicit review.
 *
 * <p><b>Threading / caching.</b> {@code PackageManager} and {@code Settings} reads are cheap binder
 * calls but not free, and the attestation is requested on every document start. Both fingerprints
 * are therefore computed once and cached for the process lifetime. Nothing here touches disk,
 * {@code SharedPreferences} or the keystore: a value that cannot be computed is simply {@code null}
 * and the caller degrades (the server gate is fail-open by contract).
 */
public final class AppSignature {

    private static final String TAG = "MwriClient";
    private static final String HEX_DIGITS = "0123456789abcdef";

    /** Guards the lazy caches below. */
    private static final Object LOCK = new Object();

    /** Successful results only: a failure is retried on the next call. */
    private static volatile String cachedSignature;
    private static volatile String cachedAndroidIdHash;
    private static volatile String cachedVersionName;
    private static volatile String cachedPackageName;

    private AppSignature() {
    }

    // ---------------------------------------------------------------------------------------------
    // Public API
    // ---------------------------------------------------------------------------------------------

    /**
     * Lowercase hex SHA-256 of the signing certificate's DER bytes, or {@code null} when the
     * PackageManager cannot provide it.
     */
    public static String signingCertificateSha256(Context context) {
        String cached = cachedSignature;
        if (cached != null) {
            return cached;
        }
        synchronized (LOCK) {
            if (cachedSignature != null) {
                return cachedSignature;
            }
            // Never cache a failure: a transient PackageManager hiccup at startup must not
            // disable the header for the whole process.
            cachedSignature = computeSigningCertificateSha256(context);
            return cachedSignature;
        }
    }

    /**
     * {@code sha256(ANDROID_ID + packageName)} as lowercase hex, or {@code null} when even the
     * package name is unavailable. The raw ANDROID_ID is not returned, logged or stored anywhere.
     *
     * <p>On API 26+ {@code ANDROID_ID} is already scoped to (signing key, user, device) — which is
     * helpful here: a clone signed with another key sees a different value than the real build on
     * the same device.
     */
    public static String androidIdHash(Context context) {
        String cached = cachedAndroidIdHash;
        if (cached != null) {
            return cached;
        }
        synchronized (LOCK) {
            if (cachedAndroidIdHash != null) {
                return cachedAndroidIdHash;
            }
            String packageName = packageName(context);
            if (packageName == null || packageName.isEmpty()) {
                return null;
            }
            String androidId = readAndroidId(context);
            // Empty string when the platform withholds the value (rare, always non-null in
            // practice): hashing the bare package name is still a stable, non-identifying value.
            cachedAndroidIdHash = sha256Hex(androidId + packageName);
            return cachedAndroidIdHash;
        }
    }

    /** The manifest versionName, or {@code null}. */
    public static String versionName(Context context) {
        String cached = cachedVersionName;
        if (cached != null) {
            return cached;
        }
        synchronized (LOCK) {
            if (cachedVersionName != null) {
                return cachedVersionName;
            }
            cachedVersionName = readVersionName(context);
            return cachedVersionName;
        }
    }

    /** The applicationId, or {@code null}. */
    public static String packageName(Context context) {
        String cached = cachedPackageName;
        if (cached != null) {
            return cached;
        }
        synchronized (LOCK) {
            if (cachedPackageName != null) {
                return cachedPackageName;
            }
            Context base = applicationContext(context);
            if (base == null) {
                return null;
            }
            try {
                String name = base.getPackageName();
                cachedPackageName = name == null || name.isEmpty() ? null : name;
            } catch (RuntimeException e) {
                Log.w(TAG, "package name unavailable: " + e.getClass().getSimpleName());
                return null;
            }
            return cachedPackageName;
        }
    }

    /** Lowercase hex SHA-256 of a UTF-8 string. Used for the ANDROID_ID digest. */
    public static String sha256Hex(String text) {
        if (text == null) {
            return null;
        }
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            return toHex(digest.digest(text.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException e) {
            // SHA-256 is mandatory in every Android runtime; kept for completeness only.
            Log.w(TAG, "SHA-256 unavailable: " + e.getClass().getSimpleName());
            return null;
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Internals
    // ---------------------------------------------------------------------------------------------

    private static Context applicationContext(Context context) {
        if (context == null) {
            return null;
        }
        Context applicationContext = context.getApplicationContext();
        return applicationContext != null ? applicationContext : context;
    }

    @SuppressWarnings("deprecation")
    private static String computeSigningCertificateSha256(Context context) {
        Context base = applicationContext(context);
        if (base == null) {
            return null;
        }
        try {
            PackageManager packageManager = base.getPackageManager();
            if (packageManager == null) {
                return null;
            }
            // See the class comment: GET_SIGNATURES on purpose, one code path for minSdk 24+.
            PackageInfo info = packageManager.getPackageInfo(base.getPackageName(), PackageManager.GET_SIGNATURES);
            Signature[] signatures = info == null ? null : info.signatures;
            if (signatures == null || signatures.length == 0 || signatures[0] == null) {
                Log.w(TAG, "no signing certificate on this package");
                return null;
            }
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            String hex = toHex(digest.digest(signatures[0].toByteArray()));
            Log.i(TAG, "signing certificate fingerprint computed (" + hex.length() + " hex chars)");
            return hex;
        } catch (PackageManager.NameNotFoundException e) {
            Log.w(TAG, "cannot read the package info");
            return null;
        } catch (NoSuchAlgorithmException e) {
            Log.w(TAG, "SHA-256 unavailable");
            return null;
        } catch (RuntimeException e) {
            // Some OEM package managers throw instead of returning null.
            Log.w(TAG, "signing certificate unavailable: " + e.getClass().getSimpleName());
            return null;
        }
    }

    private static String readVersionName(Context context) {
        Context base = applicationContext(context);
        if (base == null) {
            return null;
        }
        try {
            PackageManager packageManager = base.getPackageManager();
            if (packageManager == null) {
                return null;
            }
            PackageInfo info = packageManager.getPackageInfo(base.getPackageName(), 0);
            String versionName = info == null ? null : info.versionName;
            return versionName == null || versionName.isEmpty() ? null : versionName;
        } catch (PackageManager.NameNotFoundException e) {
            return null;
        } catch (RuntimeException e) {
            Log.w(TAG, "versionName unavailable: " + e.getClass().getSimpleName());
            return null;
        }
    }

    /**
     * The raw ANDROID_ID, for the hash in {@link #androidIdHash(Context)} only.
     *
     * <p>Returns {@code ""} rather than {@code null} so the hash input is always well defined; the
     * value never leaves this method's caller.
     */
    private static String readAndroidId(Context context) {
        Context base = applicationContext(context);
        if (base == null) {
            return "";
        }
        try {
            String androidId = Settings.Secure.getString(base.getContentResolver(), Settings.Secure.ANDROID_ID);
            return androidId == null ? "" : androidId;
        } catch (RuntimeException e) {
            // A provider that is not ready (or a stripped ROM) must not fail the plugin call.
            Log.w(TAG, "ANDROID_ID unavailable: " + e.getClass().getSimpleName());
            return "";
        }
    }

    private static String toHex(byte[] bytes) {
        if (bytes == null || bytes.length == 0) {
            return "";
        }
        StringBuilder out = new StringBuilder(bytes.length * 2);
        for (byte value : bytes) {
            int unsigned = value & 0xFF;
            out.append(HEX_DIGITS.charAt(unsigned >>> 4));
            out.append(HEX_DIGITS.charAt(unsigned & 0x0F));
        }
        return out.toString();
    }
}
