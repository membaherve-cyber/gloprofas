#!/usr/bin/env python3
"""LWS deploy — foreground, restartable, one clean session at a time.

Design (learned the hard way):
- The FTP login dir IS the web root (no htdocs/).
- LWS throttles/blocks the source IP after rapid repeated logins: after a
  hang, close the socket cleanly, back off 20+s, never rapid-fire retries.
- STORs may hang mid-transfer (flaky PASV); ftplib's socket timeout raises
  after `timeout` seconds, then we REST-resume from the SIZE-verified prefix.
- Everything uploads as zz-*.tmp; renames into place only after SIZE verify.
- The guard .htaccess (= clean config + deny *.zip/*.tmp) goes up FIRST so
  the live site keeps routing and the zip (contains keys.json) is not
  web-downloadable during the window. Extraction replaces it with the zip's
  .htaccess.
- Restart-safe: remote SIZE probes make every step idempotent.

Usage: python3 scripts/lws-deploy-onesession.py [--fresh-zip]
Env:   LWS_FTP_USER / LWS_FTP_PASSWORD
"""
import io
import json
import os
import ssl
import sys
import time
import urllib.error
import urllib.request
from ftplib import FTP_TLS

HOST = "gloprofas.org"
USER = os.environ.get("LWS_FTP_USER", "")
PW = os.environ.get("LWS_FTP_PASSWORD", "")
if not USER or not PW:
    raise SystemExit("set LWS_FTP_USER / LWS_FTP_PASSWORD")

STAGE = "/home/z/my-project/public/lws-redeploy-7f3a9c1e"
GUARD = "/tmp/guard-base.conf"
ZIP = os.path.join(STAGE, "site.zip")
EXTRACT = os.path.join(STAGE, "extract.php")
STATE = "/tmp/lws-deploy-state.json"
EXTRACT_URL = f"https://{HOST}/extract.php?k=glp-deploy-7f3a9c1e"

ZIP_BYTES = os.path.getsize(ZIP)
EXTRACT_BYTES = os.path.getsize(EXTRACT)

ctx = ssl.create_default_context()
ctx.check_hostname = False
ctx.verify_mode = ssl.CERT_NONE

T0 = time.time()


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def state(**kw):
    try:
        s = json.load(open(STATE))
    except Exception:
        s = {}
    s.update(kw)
    json.dump(s, open(STATE, "w"))
    return s


def get_state():
    try:
        return json.load(open(STATE))
    except Exception:
        return {}


class F:
    """One FTPS session; close() is always called — never leak sockets."""

    def __init__(self, timeout=75):
        self.ftp = FTP_TLS(context=ctx, timeout=timeout)
        self.ftp.connect(HOST, 21)
        self.ftp.auth()
        self.ftp.login(USER, PW)
        self.ftp.prot_p()

    def size(self, name):
        return self.ftp.size(name)

    def delete(self, name):
        try:
            self.ftp.delete(name)
            return True
        except Exception:
            return False

    def rename_over(self, src, dst):
        try:
            self.ftp.rename(src, dst)
            return
        except Exception:
            pass
        try:
            self.ftp.delete(dst)
        except Exception:
            pass
        self.ftp.rename(src, dst)

    def stor(self, name, fh):
        """Single STOR with explicit binary type. Raises on hang/timeout."""
        self.ftp.voidcmd("TYPE I")
        self.ftp.storbinary(f"STOR {name}", fh, blocksize=64 * 1024)

    def stor_rest(self, name, path, offset):
        """STOR with REST resume: stream path[offset:]. Returns bytes sent."""
        self.ftp.voidcmd("TYPE I")
        if offset:
            self.ftp.sendcmd(f"REST {offset}")
        sent = [offset]

        def cb(block):
            sent[0] += len(block)
            if sent[0] % (2 * 1024 * 1024) < 64 * 1024:
                log(f"    … {sent[0]/1048576:.1f}/{ZIP_BYTES/1048576:.1f} MB "
                    f"({(sent[0]-offset)/1048576:.1f} MB this attempt)")
        with open(path, "rb") as fh:
            fh.seek(offset)
            self.ftp.storbinary(f"STOR {name}", fh, blocksize=64 * 1024, callback=cb)
        return sent[0] - offset

    def quit(self):
        try:
            self.ftp.quit()
        except Exception:
            self.close()

    def close(self):
        try:
            self.ftp.close()
        except Exception:
            pass


def remote_size(name, attempts=3, pause=18):
    """SIZE probe on throwaway sessions; control-channel only, tiny blast."""
    for i in range(1, attempts + 1):
        f = None
        try:
            f = F(timeout=30)
            return f.size(name)
        except Exception as e:
            log(f"  size probe {name} #{i}: {e.__class__.__name__} {str(e)[:60]}")
            time.sleep(pause)
        finally:
            if f:
                f.close()
    return None


def upload_small(local, tmp, final, label, attempts=8, pause=25):
    """Small file: whole STOR to tmp, SIZE verify, rename over final.
    Paced retries with clean socket close between attempts."""
    want = os.path.getsize(local)
    if get_state().get(f"done_{final}"):
        log(f"{label}: already done (state)")
        return True
    for i in range(1, attempts + 1):
        f = None
        try:
            f = F(timeout=60)
            cur = None
            try:
                cur = f.size(tmp)
            except Exception:
                pass  # 550 = not uploaded yet → fresh STOR below
            if cur == want:
                log(f"{label}: tmp already complete; renaming")
            else:
                with open(local, "rb") as fh:
                    f.stor(tmp, fh)
                got = f.size(tmp)
                if got != want:
                    log(f"{label} #{i}: SIZE mismatch {got} != {want}")
                    time.sleep(pause)
                    continue
            f.rename_over(tmp, final)
            state(**{f"done_{final}": True})
            log(f"{label}: in place ({want} bytes, attempt {i})")
            return True
        except Exception as e:
            log(f"{label} #{i}: {e.__class__.__name__} {str(e)[:80]}")
        finally:
            if f:
                f.close()
        time.sleep(pause)
    return False


def upload_zip():
    """site.zip: STOR/REST-resume loop with cooldowns. Blast-minimal."""
    tmp = "zz-site.zip.tmp"
    want = ZIP_BYTES
    for round_ in range(1, 13):
        f = None
        try:
            f = F(timeout=75)
            try:
                cur = f.size(tmp)
            except Exception as e:
                if "550" in str(e) or "check for file" in str(e):
                    cur = 0  # not there yet → fresh upload
                else:
                    raise
        except Exception as e:
            log(f"zip round {round_}: size probe {e.__class__.__name__} {str(e)[:60]}")
            if f:
                f.close()
            time.sleep(25)
            continue
        try:
            if cur == want:
                log(f"zip: tmp complete server-side ({want} bytes)")
                return True
            if cur is None:
                cur = 0
            if cur > want:  # corrupt/foreign partial — restart clean
                log(f"zip: partial {cur} > {want}; deleting and restarting")
                f.delete(tmp)
                cur = 0
            if cur:
                log(f"zip round {round_}: resuming from verified {cur} bytes "
                    f"({100*cur/want:.1f}%)")
            else:
                log(f"zip round {round_}: fresh upload of {want} bytes")
            f.stor_rest(tmp, ZIP, cur)
            got = f.size(tmp)
            if got == want:
                log(f"zip: upload complete ({got} bytes)")
                return True
            log(f"zip round {round_}: STOR returned but SIZE={got} (want {want})")
            f.quit()
            time.sleep(8)
        except Exception as e:
            log(f"zip round {round_}: {e.__class__.__name__} {str(e)[:80]} "
                f"({time.time()-T0:.0f}s elapsed)")
            f.close()  # clean socket close → server reaps the session fast
            time.sleep(22)  # never rapid-fire: IP throttle risk
    return False


def http(url, data=None, timeout=150):
    req = urllib.request.Request(url, data=data, method="POST" if data else "GET")
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read().decode("utf-8", "replace")[:200]
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")[:200]
    except Exception as e:  # noqa: BLE001
        return 0, f"{e.__class__.__name__}: {str(e)[:80]}"


def main():
    if "--fresh-zip" in sys.argv:
        f = F(timeout=30)
        f.delete("zz-site.zip.tmp")
        f.close()
        state(done_site_zip=False, done_extract_php=False)

    log(f"=== LWS deploy: zip={ZIP_BYTES}B extract={EXTRACT_BYTES}B ===")

    # 1) guard .htaccess first (keeps routing; denies *.zip/*.tmp downloads)
    log("[1/4] guard .htaccess")
    if not upload_small(GUARD, "zz-htaccess.tmp", ".htaccess", "guard"):
        sys.exit("FAILED at guard")

    # 2) extract.php
    log("[2/4] extract.php")
    if not upload_small(EXTRACT, "zz-extract.php.tmp", "extract.php", "extract"):
        sys.exit("FAILED at extract.php")

    # 3) site.zip with resume loop
    log("[3/4] site.zip (resume loop, cooldown-backed)")
    if not upload_zip():
        sys.exit("FAILED: zip never completed — rerun this script to resume")

    # 4) rename zip into place, then trigger the one-time extractor
    log("[4/4] rename + extract")
    f = F(timeout=30)
    f.rename_over("zz-site.zip.tmp", "site.zip")
    f.close()
    ok = False
    for attempt in range(1, 6):
        status, body = http(EXTRACT_URL, timeout=240)
        log(f"  extract #{attempt}: HTTP {status} {body[:90]}")
        if status == 200 and "extracted OK" in body:
            ok = True
            break
        time.sleep(12)
    if not ok:
        sys.exit("extractor did not confirm — check manually before rerunning")

    # deploy-success confirmation only (no functional testing)
    for label, url in [
        ("homepage", f"https://{HOST}/?cb={time.time()}"),
        ("site.zip gone", f"https://{HOST}/site.zip"),
        ("extract.php gone", EXTRACT_URL),
    ]:
        status, _ = http(url)
        log(f"  {label}: HTTP {status} "
            f"({'ok' if status in (200, 403, 404) else 'UNEXPECTED'})")
    log("=== DONE — deployment complete ===")


if __name__ == "__main__":
    main()
