#!/usr/bin/env python3
"""Robust LWS redeploy: temp-name uploads with retries + atomic renames.

Plain-FTP and sometimes FTPS STOR hang waiting for the 150 response (flaky
PASV data channels on the shared host). Failed STORs truncate the target,
so we NEVER STOR directly to a live file:
  1. STOR zz-<name>.tmp with fresh-connection retries until size verifies
  2. RNFR/RNTO rename into place (control-channel only, reliable)
The guard .htaccess denies direct web access to zz-* and site.zip during
the whole window; extraction replaces it with the clean version from the zip.
"""
import os
import ssl
import sys
import time
from ftplib import FTP_TLS

HOST, PORT = "gloprofas.org", 21
import os as _os
USER = _os.environ.get("LWS_FTP_USER", "")
PW = _os.environ.get("LWS_FTP_PASSWORD", "")
if not USER or not PW:
    raise SystemExit("set LWS_FTP_USER / LWS_FTP_PASSWORD")

ctx = ssl.create_default_context()
ctx.check_hostname = False
ctx.verify_mode = ssl.CERT_NONE


def fresh():
    ftp = FTP_TLS(context=ctx, timeout=120)
    ftp.connect(HOST, PORT)
    ftp.auth()
    ftp.login(USER, PW)
    ftp.prot_p()
    return ftp


def stor_retry(local, tmp, attempts=8, label=""):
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
                print(f"  [{label}] attempt {i}: OK ({size} bytes, {time.time()-t0:.1f}s)")
                return True
            print(f"  [{label}] attempt {i}: SIZE MISMATCH remote={remote} local={size}")
        except Exception as e:  # noqa: BLE001 — retry any failure
            print(f"  [{label}] attempt {i}: {e.__class__.__name__}: {str(e)[:60]}")
        time.sleep(6)
    return False


def main():
    stage = "/home/z/my-project/public/lws-redeploy-7f3a9c1e"
    guard = "/tmp/htaccess-deploy-temp.conf"

    # ---- 1) guard .htaccess (restores routing + blocks zz-* and site.zip) ----
    print("[1] uploading guard .htaccess (also restores live routing)")
    if not stor_retry(guard, "zz-htaccess.tmp", label="guard"):
        sys.exit("FAILED: guard upload")
    ftp = fresh()
    try:
        ftp.delete(".htaccess")  # current one is truncated/broken
    except Exception:
        pass
    ftp.rename("zz-htaccess.tmp", ".htaccess")
    print("  renamed into place")
    ftp.quit()
    time.sleep(1)

    # ---- 2) site.zip ----
    print("[2] uploading site.zip (15.9 MB)")
    if not stor_retry(os.path.join(stage, "site.zip"), "zz-site.zip.tmp",
                      attempts=10, label="zip"):
        sys.exit("FAILED: zip upload")
    print("  zip verified server-side")

    # ---- 3) extract.php ----
    print("[3] uploading extract.php")
    if not stor_retry(os.path.join(stage, "extract.php"), "zz-extract.php.tmp",
                      label="extract"):
        sys.exit("FAILED: extract.php upload")

    # ---- 4) rename into place ----
    ftp = fresh()
    ftp.rename("zz-extract.php.tmp", "extract.php")
    ftp.rename("zz-site.zip.tmp", "site.zip")
    print("[4] both files renamed into place")
    # clean any leftovers from failed attempts
    for junk in ("zz-site.zip.tmp", "zz-extract.php.tmp", "zz-htaccess.tmp"):
        try:
            ftp.delete(junk)
        except Exception:
            pass
    ftp.quit()


if __name__ == "__main__":
    main()
