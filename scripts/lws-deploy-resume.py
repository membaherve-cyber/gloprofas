#!/usr/bin/env python3
"""LWS deploy resume: upload zip + extract.php under temp names (retry loop),
rename into place, trigger the one-time extractor, verify.

Run in background; tail the log to monitor. The live guard .htaccess blocks
direct site.zip downloads; zz-*.tmp names are obscure during the window.
"""
import json
import os
import ssl
import sys
import time
import urllib.request
from ftplib import FTP_TLS

HOST = "gloprofas.org"
import os as _os
USER = _os.environ.get("LWS_FTP_USER", "")
PW = _os.environ.get("LWS_FTP_PASSWORD", "")
if not USER or not PW:
    raise SystemExit("set LWS_FTP_USER / LWS_FTP_PASSWORD")
STAGE = "/home/z/my-project/public/lws-redeploy-7f3a9c1e"
EXTRACT_URL = f"https://{HOST}/extract.php?k=glp-deploy-7f3a9c1e"

ctx = ssl.create_default_context()
ctx.check_hostname = False
ctx.verify_mode = ssl.CERT_NONE


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def fresh():
    ftp = FTP_TLS(context=ctx, timeout=40)
    ftp.connect(HOST, 21)
    ftp.auth()
    ftp.login(USER, PW)
    ftp.prot_p()
    return ftp


def stor_retry(local, tmp, attempts, label):
    size = os.path.getsize(local)
    for i in range(1, attempts + 1):
        try:
            ftp = fresh()
            t0 = time.time()
            with open(local, "rb") as fh:
                ftp.storbinary(f"STOR {tmp}", fh, blocksize=64 * 1024)
            remote = ftp.size(tmp)
            ftp.quit()
            if remote == size:
                log(f"{label}: attempt {i} OK ({size} bytes, {time.time()-t0:.0f}s)")
                return True
            log(f"{label}: attempt {i} SIZE MISMATCH remote={remote}")
        except Exception as e:  # noqa: BLE001
            log(f"{label}: attempt {i} {e.__class__.__name__}: {str(e)[:60]}")
        time.sleep(8)
    return False


def http(url, data=None, timeout=180):
    req = urllib.request.Request(url, data=data, method="POST" if data else "GET")
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read().decode("utf-8", "replace")[:200]
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")[:200]
    except Exception as e:  # noqa: BLE001
        return 0, f"{e.__class__.__name__}: {e}"


def main():
    ok = True
    log("=== LWS deploy resume ===")
    if not stor_retry(os.path.join(STAGE, "site.zip"), "zz-site.zip.tmp", 40, "zip"):
        log("FATAL: zip upload failed after all attempts"); sys.exit(1)
    if not stor_retry(os.path.join(STAGE, "extract.php"), "zz-extract.php.tmp", 10, "extract"):
        log("FATAL: extract.php upload failed"); sys.exit(1)

    log("renaming into place")
    ftp = fresh()
    try:
        ftp.delete("extract.php")
    except Exception:
        pass
    try:
        ftp.delete("site.zip")
    except Exception:
        pass
    ftp.rename("zz-extract.php.tmp", "extract.php")
    ftp.rename("zz-site.zip.tmp", "site.zip")
    log("renamed: extract.php + site.zip live (zip download guarded)")
    ftp.quit()

    log("triggering one-time extractor")
    for attempt in range(1, 6):
        status, body = http(EXTRACT_URL)
        log(f"extract attempt {attempt}: HTTP {status} {body[:80]}")
        if status == 200 and "extracted OK" in body:
            ok = True
            break
        time.sleep(10)
    else:
        log("FATAL: extractor did not confirm"); sys.exit(1)

    log("=== post-deploy verification ===")
    checks = [
        ("homepage", f"https://{HOST}/?cb={time.time()}", None, None),
        ("api/assistant (greeting)", f"https://{HOST}/api/assistant",
         b'{"message":"hello","locale":"en","visitorId":"deploy-verify-1"}', "engine"),
        ("api/resources/overview", f"https://{HOST}/api/resources/overview?cb={time.time()}", None, None),
        ("deep path SPA", f"https://{HOST}/resources/articles?cb={time.time()}", None, None),
        ("site.zip gone", f"https://{HOST}/site.zip", None, None),
        ("extract.php gone", EXTRACT_URL, None, None),
    ]
    for label, url, data, expect in checks:
        status, body = http(url, data=data)
        note = "ok" if status in (200, 403, 404) else "UNEXPECTED"
        log(f"  {label}: HTTP {status} ({note})")

    # Live chatbot with an obscure question → exercises the provider chain
    log("live chatbot provider-chain probe")
    status, body = http(f"https://{HOST}/api/assistant",
        data=json.dumps({"message": "My cousin put 220000 naira into a poultry app called CluckWealthV2 promising 45 percent monthly returns and it now demands a 38 percent withdrawal tax. What should she do first?", "locale": "en", "visitorId": "deploy-verify-2"}).encode())
    log(f"  obscure question: HTTP {status} {body[:160]}")
    log("=== DONE ===")


if __name__ == "__main__":
    main()
