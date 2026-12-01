# Certificate pinning for `mwri.app` — how to fill the template

Status: **prepared, switched off.** `app/android/app/src/main/res/xml/network_security_config.xml`
exists but is not referenced from `AndroidManifest.xml`, so nothing is pinned today and nothing can
break. This file is the procedure for turning it on, and the reasons the rules are what they are.

Why it is not already on: the pins are the base64 SHA-256 hashes of the **SubjectPublicKeyInfo** of
the certificate chain that Cloudflare serves for `mwri.app` *right now*. That value cannot be
guessed, written down from memory or taken from documentation — it has to be measured against the
live chain, and re-measured whenever the edge certificate changes. Hardcoding a placeholder that
looks like a hash is worse than pinning nothing, because the app would then fail closed against the
real site.

> Pinning is **not** the anti-clone control. A repackaged clone can edit its own APK and its own
> pins. Clones are refused by the Worker (`X-Mwri-App` attestation gate,
> `mwri-core/src/utils/security.js`). Pinning only hardens this client's trust decision.

## 1. Measure the current pins

Cloudflare serves an edge certificate for `mwri.app`, usually signed by an intermediate (Google
Trust Services, Let's Encrypt, DigiCert, …). A pin may be the leaf **or** any CA in the chain — and
pinning the intermediate is normally the better choice, because Cloudflare rotates leaves far more
often than it rotates the intermediate.

```bash
# Leaf certificate only (what `s_client` shows without -showcerts):
openssl s_client -connect mwri.app:443 | openssl x509 -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64

# The full chain, one pin per certificate (leaf first, then intermediates):
openssl s_client -showcerts -connect mwri.app:443 </dev/null \
  | openssl crl2pkcs7 -nocrl -certfile /dev/stdin \
  | openssl pkcs7 -print_certs -noout
```

For each certificate block you want to pin, write it to a file (`cert.pem`) and run:

```bash
openssl x509 -in cert.pem -pubkey -noout \
  | openssl pkey -pubin -outform der \
  | openssl dgst -sha256 -binary | base64
```

Record, next to each value: the subject, the issuer, and the `notAfter` date. Cross-check the same
chain from a different network (mobile data vs. home connection): Cloudflare can present different
edge certificates in different regions, and a pin that only matches one region breaks everyone
else. If two regions disagree on the intermediate, pin the **intermediate CA** that both chains
share, or pin two leaves from both chains.

## 2. Get a backup pin (this is the part people skip, and it is the part that matters)

`network_security_config` fails **closed**: if no pin in the `pin-set` matches, the connection is
refused and the app cannot use the API at all. There is no "ask the user", no toast, no fallback —
the shell would show its offline page forever. That means:

* **Never ship a single pin.** Ship at least two.
* The second pin must belong to a **different key pair**: a certificate you control and keep ready
  (for example a key held by the team and installable at the edge within minutes), or the
  intermediate CA plus a second, independent CA that the chain could plausibly move to.
* The second pin does not have to be in use yet. `pin-set` matches if *any* listed pin appears in
  the chain.

If you cannot name a concrete backup key that could be live within the certificate rotation window,
**do not enable pinning.** An unpinned app behind a forged CA is a smaller problem than an app that
cannot reach its own backend.

## 3. Fill in the template

In `app/android/app/src/main/res/xml/network_security_config.xml`:

1. Replace `REPLACE_WITH_BASE64_SPKI_SHA256_OF_THE_LIVE_CHAIN` with the measured value.
2. Replace `REPLACE_WITH_BASE64_SPKI_SHA256_OF_THE_BACKUP_KEY` with the backup value.
3. Set `expiration` to a real date — **the date the pin-set stops being enforced**, so keep it at or
   below the earliest `notAfter` of the pinned certificates, and refresh it with every release. An
   expired `pin-set` is ignored by the platform (the app silently goes back to unpinned), which is
   the safe failure mode; a *wrong* pin is the unsafe one.
4. Uncomment the `<domain-config>` block.
5. In `AndroidManifest.xml`, add `android:networkSecurityConfig="@xml/network_security_config"` to
   `<application>` and delete the TODO comment above it.

Keep `cleartextTrafficPermitted="true"` in `base-config`: a network security config overrides
`android:usesCleartextTraffic="true"`, and the content hosts serve plain `http://` media that the
native player loads. Removing it breaks playback, not security.

## 4. Verify on a device before shipping

You cannot verify a pin from a desk; the failure mode is "the app looks fine until the certificate
changes". Do all four:

1. **Happy path.** Install the release APK, open the app, browse the catalogue, start playback,
   finish a login (`/api/auth/login`) — every one of those is a pinned connection.
2. **Offline page still works.** Enable airplane mode and reopen: the offline page (`res/raw/offline.html`)
   must appear, not a blank screen.
3. **The pin is actually enforced.** Point the device at a proxy with a self-signed certificate for
   `mwri.app` (e.g. mitmproxy with a user-installed CA). Chrome will load the site; the app must
   refuse to connect. If the app loads it, the config is not wired in (check the merged manifest:
   `aapt2 dump xmltree app-release.apk --file AndroidManifest.xml | grep -i networkSecurityConfig`).
4. **Rotation drill.** Put the backup certificate in front of the edge and confirm the app still
   connects — that is the only way to know the backup pin is real.

## 5. Maintenance

* Check the pins when the edge chain changes (Cloudflare rotates universally trusted certificates on
  its own schedule). `openssl s_client` against the live host, then compare with the recorded values.
* Add monitoring: a simple scheduled `openssl s_client` against `mwri.app:443` that compares the
  observed SPKI hashes with the recorded ones and alerts when they differ. Without it, the first
  sign of a rotation is users reporting a dead app.
* Ship the next app release with the new pin **before** the old certificate expires, not after.

## 6. Optional alternative (not implemented)

If pinning ever needs to be per-request instead of trust-store-wide, an OkHttp-style
`CertificatePinner` on the networking layer does the same job with clearer errors, but the app makes
its HTTP calls through the WebView, not through an OkHttp client, so `network_security_config` is the
only lever that covers `/api/*` today.

## Related

* Anti-clone attestation: `X-Mwri-App` header from `app/native-bridge/client.js` +
  `MwriClient.getAttestation()`; server gate in `mwri-core/src/utils/security.js`
  (`verifyAppAttestation`), fail-open while `APP_SIGNATURE_SHA256` is unbound. When
  `APP_GATE=on`, a request *without* the header is refused only if it carries the shell's own
  ` MwriFlixApp/<versionName>` User-Agent token (`MainActivity.tagUserAgent()`); browsers —
  including the Telegram/Instagram in-app WebViews — are never classified as the app.
* Release signing: `app/docs/RELEASE.md`. The attestation fingerprint is the SHA-256 of the
  **release signing certificate**, which is why a debug build reports a different value than the
  APK users install. Read it off the shipped APK with
  `apksigner verify --print-certs app-arm64-v8a-release.apk` (the line
  `Signer #1 certificate SHA-256 digest`) or `keytool -printcert -jarfile app.apk`; that hex string
  is exactly the value `APP_SIGNATURE_SHA256` must hold.
