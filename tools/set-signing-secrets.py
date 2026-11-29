"""Upload the release signing secrets to GitHub Actions (libsodium sealed box).

Reads the token from C:\\Users\\moohm\\.mwri\\gh_token.txt and the keystore from
C:\\Users\\moohm\\.mwri\\mwri-release.jks. Never prints secret values.
"""
import base64
import json
import os
import sys
import urllib.request

from nacl.public import PublicKey, SealedBox

BASE = r"C:\Users\moohm\.mwri"
REPO = "khode-mwri/mwri-nama"

TOKEN = open(os.path.join(BASE, "gh_token.txt")).read().strip()


def api(method, path, data=None):
    req = urllib.request.Request(
        "https://api.github.com" + path,
        method=method,
        headers={
            "Authorization": "Bearer " + TOKEN,
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        },
    )
    body = None
    if data is not None:
        req.add_header("Content-Type", "application/json")
        body = json.dumps(data).encode()
    try:
        with urllib.request.urlopen(req, body) as resp:
            raw = resp.read()
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        print("HTTP", e.code, e.read().decode()[:300], file=sys.stderr)
        raise


pk = api("GET", f"/repos/{REPO}/actions/secrets/public-key")
key_id = pk["key_id"]
sealed = SealedBox(PublicKey(base64.b64decode(pk["key"])))
print("public key id:", key_id)


def put(name, value):
    encrypted = base64.b64encode(sealed.encrypt(value.encode())).decode()
    api("PUT", f"/repos/{REPO}/actions/secrets/{name}", {"encrypted_value": encrypted, "key_id": key_id})
    print("  set", name)


keystore = open(os.path.join(BASE, "mwri-release.jks"), "rb").read()
password = open(os.path.join(BASE, "keystore-password.txt")).read().strip()
alias = open(os.path.join(BASE, "keystore-alias.txt")).read().strip()

put("ANDROID_KEYSTORE_BASE64", base64.b64encode(keystore).decode())
put("KEYSTORE_PASSWORD", password)
put("KEY_ALIAS", alias)
put("KEY_PASSWORD", password)

existing = api("GET", f"/repos/{REPO}/actions/secrets")
print("\nsecrets now on the repo:", ", ".join(sorted(s["name"] for s in existing["secrets"])))
