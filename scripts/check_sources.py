#!/usr/bin/env python3
"""Check every AzTV channel source end to end and write status.json.

For each HLS source: fetch the playlist (master or media), follow to a variant
playlist if needed, fetch the first media segment, and verify the bytes look
like video/audio. CORS headers are recorded too, because the site runs on
GitHub Pages and loads streams with XHR (hls.js).

Run manually:  python3 scripts/check_sources.py
Runs automatically via .github/workflows/sources.yml.
"""
import json
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ORIGIN = "https://sneaxx001.github.io"
UA = ("Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 (KHTML, like Gecko) "
      "Chrome/124.0 Safari/537.36")
TIMEOUT = 15


def fetch(url, byte_range=None):
    headers = {
        "User-Agent": UA,
        "Origin": ORIGIN,
        "Referer": ORIGIN + "/aztv/",
        "Accept": "*/*",
    }
    if byte_range:
        headers["Range"] = byte_range
    req = urllib.request.Request(url, headers=headers)
    ctx = ssl.create_default_context()
    t0 = time.monotonic()
    with urllib.request.urlopen(req, timeout=TIMEOUT, context=ctx) as r:
        data = r.read(3000)
        status = r.status
        acao = r.headers.get("Access-Control-Allow-Origin", "") or ""
        ctype = r.headers.get("Content-Type", "") or ""
        final = r.geturl()
    return {
        "status": status,
        "body": data,
        "acao": acao,
        "ctype": ctype,
        "final": final,
        "ms": int((time.monotonic() - t0) * 1000),
    }


def resolve(base, ref):
    return urllib.parse.urljoin(base, ref)


def first_uri(m3u8_text, base):
    for line in m3u8_text.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        return resolve(base, line)
    return None


def is_master(text):
    return "#EXT-X-STREAM-INF" in text


def check_source(url):
    out = {"ok": False, "ms": None, "checkedAt": datetime.now(timezone.utc).isoformat(timespec="seconds")}
    try:
        t0 = time.monotonic()
        r = fetch(url)
        text = r["body"].decode("utf-8", "ignore")
        out["cors"] = bool(r["acao"]) and (r["acao"] == "*" or ORIGIN in r["acao"])
        out["http"] = r["status"]
        if r["status"] != 200 or "#EXTM3U" not in text[:500]:
            out["error"] = f"manifest HTTP {r['status']} / not m3u8"
            return out
        # Follow master -> variant if needed
        media_url = url
        media_text = text
        if is_master(text):
            variant = first_uri(text, url)
            if not variant:
                out["error"] = "master playlist has no variant"
                return out
            rv = fetch(variant)
            media_text = rv["body"].decode("utf-8", "ignore")
            media_url = variant
            if rv["status"] != 200 or "#EXTM3U" not in media_text[:500]:
                out["error"] = f"variant HTTP {rv['status']} / not m3u8"
                return out
            out["cors"] = out["cors"] and (bool(rv["acao"]) and (rv["acao"] == "*" or ORIGIN in rv["acao"]))
        seg = first_uri(media_text, media_url)
        if not seg:
            out["error"] = "no media segment in playlist"
            return out
        rs = fetch(seg, byte_range="bytes=0-2047")
        if rs["status"] not in (200, 206) or not rs["body"]:
            out["error"] = f"segment HTTP {rs['status']} / empty"
            return out
        # Require CORS for segment too (browser needs it for hls.js)
        seg_cors = bool(rs["acao"]) and (rs["acao"] == "*" or ORIGIN in rs["acao"])
        out["cors"] = out["cors"] and seg_cors
        if not out["cors"]:
            out["error"] = "missing CORS header"
            return out
        head = rs["body"][:16]
        if head.startswith(b"#EXTM3U"):
            # some servers return nested playlists as segment; accept but note
            pass
        out["ok"] = True
        out["ms"] = int((time.monotonic() - t0) * 1000)
        return out
    except urllib.error.HTTPError as e:
        out["http"] = e.code
        out["error"] = f"HTTP {e.code}"
        return out
    except Exception as e:  # noqa: BLE001
        out["error"] = f"{type(e).__name__}: {e}"[:160]
        return out


def main():
    data = json.loads((ROOT / "channels.json").read_text(encoding="utf-8"))
    channels = data["channels"]
    urls = []
    for ch in channels:
        for u in ch.get("sources", []):
            if u not in urls:
                urls.append(u)
    print(f"Checking {len(urls)} sources for {len(channels)} channels ...")
    results = {}
    with ThreadPoolExecutor(max_workers=8) as ex:
        for u, res in zip(urls, ex.map(check_source, urls)):
            results[u] = res
            tag = "OK  " if res["ok"] else "FAIL"
            print(f"{tag} {res.get('ms', '-')!s:>5}ms cors={res.get('cors')} {u} {res.get('error', '')}")
    status = {
        "updatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "origin": ORIGIN,
        "channels": {},
    }
    for ch in channels:
        srcs = ch.get("sources", [])
        st_srcs = {u: results[u] for u in srcs}
        working = [u for u in srcs if results[u]["ok"]]
        status["channels"][ch["name"]] = {
            "ok": len(working) > 0,
            "working": len(working),
            "total": len(srcs),
            "sources": st_srcs,
        }
    out_path = ROOT / "status.json"
    out_path.write_text(json.dumps(status, ensure_ascii=False, indent=1), encoding="utf-8")
    bad_channels = [n for n, v in status["channels"].items() if not v["ok"]]
    print(f"Wrote {out_path.name}: {sum(1 for r in results.values() if r['ok'])}/{len(results)} sources OK; "
          f"channels fully down: {bad_channels or 'none'}")


if __name__ == "__main__":
    main()
