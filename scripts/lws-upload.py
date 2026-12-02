#!/usr/bin/env python3
"""
LWS deployment uploader for gloprofas.org — uploads the staged package
(site.zip + one-time extract.php) into the hosting web root over FTP(S),
triggers the one-time extractor, and verifies the live site.

Python stdlib only (ftplib/ssl/urllib) — the sandbox has no ssh/sftp binaries.

Usage:
  python3 scripts/lws-upload.py --host HOST --user USER --password PASS
                               [--remote-dir htdocs] [--plain-ftp-only]
                               [--skip-extract] [--zip PATH]

Credentials can also be passed via env: LWS_FTP_HOST / LWS_FTP_USER / LWS_FTP_PASSWORD.

Steps:
  1. Connect (FTPS explicit TLS preferred; automatic plain-FTP fallback with warning)
  2. cd into the web root (default: htdocs) and verify it is writable
  3. Upload site.zip + extract.php in binary mode (streaming, with progress)
  4. Trigger https://gloprofas.org/extract.php?key=<deploy key> once
  5. Verify: new footer button markup, new assistant API contract,
     resource endpoints, SPA fallback, and that the extractor self-removed.
"""

import argparse
import os
import ssl
import sys
import time
import urllib.error
import urllib.request
from ftplib import FTP, FTP_TLS, error_perm

SITE = "gloprofas.org"
# NB: extract.php reads $_GET['k'] (not 'key') — keep in sync with deploy/lws/extract.php
EXTRACT_URL = f"https://{SITE}/extract.php?k=glp-deploy-7f3a9c1e"
CHUNK = 64 * 1024


def human(n: int) -> str:
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1024 or unit == "GB":
            return f"{n:.1f}{unit}" if unit != "B" else f"{n}B"
        n /= 1024
    return f"{n:.1f}GB"


def connect(host: str, port: int, user: str, password: str, plain_only: bool):
    """FTPS-first connect with plain-FTP fallback. Returns (ftp, mode)."""
    ctx = ssl.create_default_context()
    if not plain_only:
        try:
            ftp = FTP_TLS(context=ctx, timeout=60)
            ftp.connect(host, port)
            ftp.auth()  # upgrade to TLS before login
            ftp.login(user, password)
            ftp.prot_p()  # encrypted data channel
            return ftp, "FTPS (explicit TLS)"
        except Exception as e:  # noqa: BLE001 — report and fall back
            print(f"[!] FTPS handshake failed ({e.__class__.__name__}: {e})")
            print("[!] Falling back to plain FTP (credentials will transit in the clear).")
    ftp = FTP(timeout=60)
    ftp.connect(host, port)
    ftp.login(user, password)
    return ftp, "plain FTP"


def upload(ftp, local_path: str, remote_name: str) -> None:
    size = os.path.getsize(local_path)
    sent = [0]
    last = [0.0]

    def cb(block):
        sent[0] += len(block)
        now = time.time()
        if now - last[0] > 0.5 or sent[0] == size:
            print(f"\r    {human(sent[0])} / {human(size)}", end="", flush=True)
            last[0] = now

    with open(local_path, "rb") as fh:
        # STOR replaces any previous partial upload; rest semantics not needed.
        ftp.storbinary(f"STOR {remote_name}", fh, blocksize=CHUNK, callback=cb)
    print()


def check_url(url: str, expect: str | None = None, data: bytes | None = None,
              method: str = "GET", timeout: int = 60) -> tuple[int, str]:
    req = urllib.request.Request(url, data=data, method=method)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            body = r.read().decode("utf-8", "replace")
            if expect and expect not in body:
                return r.status, f"MISSING MARKER {expect!r}"
            return r.status, "ok"
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")[:120]
    except Exception as e:  # noqa: BLE001
        return 0, f"{e.__class__.__name__}: {e}"


def main() -> int:
    ap = argparse.ArgumentParser(description="Upload the GLOPROFAS package to LWS.")
    ap.add_argument("--host", default=os.environ.get("LWS_FTP_HOST", ""))
    ap.add_argument("--port", type=int, default=21)
    ap.add_argument("--user", default=os.environ.get("LWS_FTP_USER", ""))
    ap.add_argument("--password", default=os.environ.get("LWS_FTP_PASSWORD", ""))
    ap.add_argument("--remote-dir", default="htdocs",
                    help="hosting web root relative to the FTP login dir (default: htdocs)")
    ap.add_argument("--zip", default=os.path.join(
        os.path.dirname(__file__), "..", "public", "lws-redeploy-7f3a9c1e", "site.zip"))
    ap.add_argument("--extract", default=os.path.join(
        os.path.dirname(__file__), "..", "public", "lws-redeploy-7f3a9c1e", "extract.php"))
    ap.add_argument("--plain-ftp-only", action="store_true")
    ap.add_argument("--skip-extract", action="store_true",
                    help="upload only; do not trigger the extractor")
    args = ap.parse_args()

    if not (args.host and args.user and args.password):
        print("error: --host/--user/--password (or LWS_FTP_HOST/USER/PASSWORD) required")
        return 2

    zip_path = os.path.abspath(args.zip)
    extract_path = os.path.abspath(args.extract)
    for p in (zip_path, extract_path):
        if not os.path.isfile(p):
            print(f"error: missing file {p}")
            return 2

    print(f"[1/5] Connecting to {args.host}:{args.port} as {args.user} …")
    try:
        ftp, mode = connect(args.host, args.port, args.user, args.password, args.plain_ftp_only)
    except Exception as e:  # noqa: BLE001
        print(f"error: connection failed: {e.__class__.__name__}: {e}")
        return 1
    print(f"    connected ({mode}); server: {ftp.getwelcome().splitlines()[0]}")

    ok = True
    try:
        # Land in the web root.
        try:
            ftp.cwd(args.remote_dir)
            print(f"    cwd → {args.remote_dir}")
        except error_perm:
            print(f"error: cannot cd into {args.remote_dir!r} (list: try --remote-dir .)")
            for name in ftp.nlst():
                print(f"      - {name}")
            return 1

        print("[2/5] Uploading site.zip …")
        upload(ftp, zip_path, "site.zip")
        print("[3/5] Uploading extract.php …")
        upload(ftp, extract_path, "extract.php")

        # Sanity: sizes match server-side.
        for local, remote in ((zip_path, "site.zip"), (extract_path, "extract.php")):
            try:
                ftp_size = ftp.size(remote)
                if ftp_size not in (None, os.path.getsize(local)):
                    print(f"error: {remote} size mismatch local={os.path.getsize(local)} remote={ftp_size}")
                    ok = False
            except error_perm:
                pass  # some servers do not support SIZE on text mode; binary STOR is fine
        ftp.quit()
    except Exception as e:  # noqa: BLE001
        print(f"error during transfer: {e.__class__.__name__}: {e}")
        return 1
    if not ok:
        return 1

    if args.skip_extract:
        print("done (upload only; extractor NOT triggered).")
        return 0

    print("[4/5] Triggering one-time extractor …")
    for attempt in range(3):
        status, body = check_url(EXTRACT_URL, expect="extracted OK", timeout=120)
        print(f"    → HTTP {status}: {body[:80]}")
        if status == 200 and body == "ok":
            break
        time.sleep(5)
    else:
        print("error: extractor did not confirm success — check manually before retrying.")
        return 1

    print("[5/5] Verifying the live site …")
    checks = [
        ("homepage footer button", f"https://{SITE}/", "min-h-11"),
        ("new assistant contract", f"https://{SITE}/api/assistant",
         '"engine"', b'{"message":"hello","locale":"en"}'),
        ("assistant conversationId", f"https://{SITE}/api/assistant",
         "conversationId", b'{"message":"hello","locale":"en"}'),
        ("resources overview", f"https://{SITE}/api/resources/overview", None),
        ("resources articles", f"https://{SITE}/api/resources/articles", None),
        ("SPA fallback", f"https://{SITE}/anything-deep", "GLOPROFAS"),
        ("extract.php self-removed", f"https://{SITE}/extract.php", None),
    ]
    failures = []
    for label, url, expect, data in checks:
        status, body = check_url(url, expect=expect, data=data)
        note = ""
        if label == "extract.php self-removed":
            note = " (403/404 expected)"
        print(f"    {label:32s} HTTP {status} {body if status != 200 else 'ok'}{note}")
        if label == "extract.php self-removed":
            if status == 200:
                failures.append(label)
        elif status != 200:
            failures.append(label)

    if failures:
        print(f"FAILED checks: {', '.join(failures)}")
        return 1
    print("Live site updated and verified.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
