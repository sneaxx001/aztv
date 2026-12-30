#!/usr/bin/env python3
"""Check every AzTV channel source end to end, refresh canlitv.fun hashes and
write status.json.

For each HLS source:
  1. fetch the playlist with an Origin header (site runs on GitHub Pages and
     loads streams with XHR / hls.js, so CORS is mandatory);
  2. follow a master playlist to a playable variant (also CORS-checked);
  3. parse the media playlist (targetduration, PDT, EXT-X-MAP, ENDLIST/VOD);
  4. download the latest complete segment (+ init segment for fMP4) and
     validate it with ffprobe/ffmpeg when available;
  5. poll the media playlist until the sequence advances (proves the stream
     is genuinely live, not a frozen / VOD playlist);
  6. compute the PDT lag in seconds (server Date header is used to remove
     local clock error; sources without PDT fall back to the player's own
     virtual stream-clock anchor, so pdtLag stays null for them).

Channels that have a "canlitv" page path in channels.json get their
yayin2.canlitv.fun hash refreshed first:
    GET https://canlitv.com<page>                 -> player/index.php?id=NNN
    GET https://canlitv.com/player/index.php?id=NNN&mobile=1 -> window.OY src
If the hash changed, the canlitv.fun URL in channels.json is replaced in
place (position preserved) and the file is rewritten. The script is careful
never to remove sources: status.json only records health, the player keeps
every source and merely promotes fresh OK ones.

Run manually:
    python3 scripts/check_sources.py
    python3 scripts/check_sources.py --no-hash --only aztv
Runs automatically via .github/workflows/sources.yml.
"""
import argparse
import json
import os
import re
import shutil
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from threading import Lock

ROOT = Path(__file__).resolve().parent.parent
ORIGIN = "https://sneaxx001.github.io"
CANLITV_ROOT = "https://canlitv.com"
UA_DESKTOP = ("Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 (KHTML, like Gecko) "
              "Chrome/124.0 Safari/537.36")
UA_BROWSER = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
              "Chrome/124.0 Safari/537.36")
TIMEOUT = 15
HASH_TIMEOUT = 15
FFPROBE = shutil.which("ffprobe")
FFMPEG = shutil.which("ffmpeg")


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _ssl_ctx():
    return ssl.create_default_context()


def http_get(url, headers=None, timeout=TIMEOUT, max_bytes=None):
    """GET url, return dict with status/body/headers/timing/server clock."""
    hdrs = {"User-Agent": UA_DESKTOP, "Accept": "*/*"}
    if headers:
        hdrs.update(headers)
    req = urllib.request.Request(url, headers=hdrs)
    t0 = time.monotonic()
    w0 = time.time()  # epoch clock (time.monotonic() is not wall-clock!)
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=_ssl_ctx()) as r:
            body = r.read(max_bytes) if max_bytes else r.read()
            status = r.status
            resp_headers = r.headers
            final = r.geturl()
    except urllib.error.HTTPError as e:
        body = b""
        try:
            body = e.read(2048)
        except Exception:
            pass
        status = e.code
        resp_headers = e.headers
        final = e.geturl() if hasattr(e, "geturl") else url
    t1 = time.monotonic()
    w1 = time.time()
    acao = (resp_headers.get("Access-Control-Allow-Origin", "") if resp_headers else "") or ""
    ctype = (resp_headers.get("Content-Type", "") if resp_headers else "") or ""
    date_hdr = (resp_headers.get("Date", "") if resp_headers else "") or ""
    server_ms = None
    if date_hdr:
        try:
            dt = parsedate_to_datetime(date_hdr)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            server_ms = dt.timestamp() * 1000.0 + 500.0
        except Exception:
            server_ms = None
    mid_epoch_ms = ((w0 + w1) / 2.0) * 1000.0
    # clock offset = server clock - local clock (best when RTT is small)
    offset_ms = (server_ms - mid_epoch_ms) if server_ms is not None else None
    return {
        "status": status,
        "body": body,
        "acao": acao,
        "ctype": ctype,
        "final": final,
        "ms": int((t1 - t0) * 1000),
        "rtt_ms": int((t1 - t0) * 1000),
        "offset_ms": offset_ms,
        "t_end": w1,
        "date": date_hdr,
    }


def cors_ok(acao):
    if not acao:
        return False
    acao = acao.strip()
    return acao == "*" or ORIGIN in [x.strip() for x in acao.split(",")] or ORIGIN in acao


def site_headers(extra=None):
    h = {"User-Agent": UA_DESKTOP, "Origin": ORIGIN, "Referer": ORIGIN + "/aztv/"}
    if extra:
        h.update(extra)
    return h


# --------------------------------------------------------------------------
# canlitv.com hash refresh
# --------------------------------------------------------------------------
def refresh_canlitv_hash(page_path):
    """Return {"url": <m3u8>, "page": ..., "id": ...} or {"error": ...}."""
    page_url = CANLITV_ROOT + (page_path if page_path.startswith("/") else "/" + page_path)
    hdr = {"User-Agent": UA_DESKTOP, "Accept": "text/html,application/xhtml+xml",
           "Accept-Language": "tr,az;q=0.8,en;q=0.6"}
    try:
        r = http_get(page_url, headers=hdr, timeout=HASH_TIMEOUT, max_bytes=900000)
    except Exception as e:  # noqa: BLE001
        return {"error": f"page {type(e).__name__}: {e}"[:140]}
    if r["status"] != 200:
        return {"error": f"page HTTP {r['status']}"}
    html = r["body"].decode("utf-8", "ignore")
    m = re.search(r"player/index\.php\?id=(\d+)", html) or re.search(r'data-id=["\'](\d+)["\']', html)
    if not m:
        return {"error": "page: player id not found"}
    pid = m.group(1)
    player_url = f"{CANLITV_ROOT}/player/index.php?id={pid}&mobile=1"
    hdr2 = {"User-Agent": UA_DESKTOP, "Referer": page_url, "Accept": "*/*",
            "X-Requested-With": "XMLHttpRequest"}
    try:
        r2 = http_get(player_url, headers=hdr2, timeout=HASH_TIMEOUT, max_bytes=400000)
    except Exception as e:  # noqa: BLE001
        return {"error": f"player {type(e).__name__}: {e}"[:140], "id": pid}
    if r2["status"] != 200:
        return {"error": f"player HTTP {r2['status']}", "id": pid}
    txt = r2["body"].decode("utf-8", "ignore")
    m2 = re.search(r'window\.OY\s*=\s*(\{.*?\})\s*;', txt, re.S)
    src = None
    if m2:
        try:
            oy = json.loads(m2.group(1))
            src = oy.get("src")
        except Exception:
            src = None
    if not src:
        m3 = re.search(r'"src"\s*:\s*"(https?:[^"]+?\.m3u8[^"]*)"', txt)
        if m3:
            src = m3.group(1).replace("\\/", "/")
    if not src:
        return {"error": "player: src not found", "id": pid}
    src = src.replace("\\/", "/")
    if not src.startswith("http"):
        src = urllib.parse.urljoin(player_url, src)
    return {"url": src, "id": pid, "page": page_path}


def canlitv_host(u):
    try:
        h = urllib.parse.urlparse(u).hostname or ""
    except Exception:
        return False
    return "canlitv.fun" in h or "canlitv.com" in h


def hash_worker(ch):
    res = refresh_canlitv_hash(ch.get("canlitv") or "")
    return ch, res


def old_url_works(url):
    """True if the existing canlitv.fun URL still returns a playable manifest."""
    try:
        r = http_get(url, headers=site_headers(), timeout=10)
        return r["status"] == 200 and is_m3u8(r["body"].decode("utf-8", "ignore"))
    except Exception:  # noqa: BLE001
        return False


def refresh_hashes(channels, workers=4):
    targets = [c for c in channels if c.get("canlitv")]
    report = {"checked": len(targets), "updated": [], "unchanged": [], "failed": []}
    changed = False
    if not targets:
        return changed, report
    with ThreadPoolExecutor(max_workers=max(1, workers)) as ex:
        for ch, res in ex.map(hash_worker, targets):
            cid = ch.get("id", ch.get("name", "?"))
            if res.get("error"):
                report["failed"].append({"id": cid, "error": res["error"]})
                print(f"HASH FAIL {cid}: {res['error']}")
                continue
            new_url = res["url"]
            srcs = ch.setdefault("sources", [])
            idx = next((i for i, u in enumerate(srcs) if canlitv_host(u)), -1)
            old = srcs[idx] if idx >= 0 else None
            if idx < 0:
                srcs.insert(0, new_url)
                changed = True
                report["updated"].append({"id": cid, "old": None, "new": new_url})
                print(f"HASH NEW  {cid}: {new_url}")
            elif old != new_url and old_url_works(old):
                # Köhnə hash hələ işləyir: dəyişdirmirik (məs. canlitv.com
                # regiondan/edge-dən asılı olaraq fərqli hash qaytara bilər;
                # dəyişiklik yalnız köhnə URL sıradan çıxanda edilir).
                report["unchanged"].append(cid)
                print(f"HASH KEEP {cid}: old hash hələ işləyir")
            elif old != new_url:
                srcs[idx] = new_url
                changed = True
                report["updated"].append({"id": cid, "old": old, "new": new_url})
                print(f"HASH UPD  {cid}: {new_url}")
            else:
                report["unchanged"].append(cid)
    return changed, report


# --------------------------------------------------------------------------
# HLS parsing helpers
# --------------------------------------------------------------------------
def parse_attrs(s):
    out = {}
    for m in re.finditer(r'([A-Z0-9-]+)=("[^"]*"|[^,]*)', s):
        v = m.group(2).strip()
        if len(v) >= 2 and v[0] == v[-1] == '"':
            v = v[1:-1]
        out[m.group(1)] = v
    return out


def parse_master(text, base):
    """Return list of {url, bandwidth, resolution, codecs} from a master."""
    out = []
    lines = [l.strip() for l in text.splitlines()]
    for i, ln in enumerate(lines):
        if not ln.startswith("#EXT-X-STREAM-INF:"):
            continue
        attrs = parse_attrs(ln.split(":", 1)[1])
        uri = None
        for j in range(i + 1, len(lines)):
            l2 = lines[j]
            if not l2:
                continue
            if l2.startswith("#"):
                if l2.startswith("#EXT-X-STREAM-INF:"):
                    break
                continue
            uri = l2
            break
        if not uri:
            continue
        try:
            bw = int(float(attrs.get("BANDWIDTH", "0") or 0))
        except Exception:
            bw = 0
        out.append({
            "url": urllib.parse.urljoin(base, uri),
            "bandwidth": bw,
            "resolution": attrs.get("RESOLUTION"),
            "codecs": attrs.get("CODECS"),
        })
    return out


def parse_audio_renditions(text, base):
    """Return list of audio rendition URLs (#EXT-X-MEDIA:TYPE=AUDIO ... URI)."""
    out = []
    for ln in text.splitlines():
        ln = ln.strip()
        if not ln.startswith("#EXT-X-MEDIA:"):
            continue
        attrs = parse_attrs(ln.split(":", 1)[1])
        if attrs.get("TYPE", "").upper() != "AUDIO":
            continue
        uri = attrs.get("URI")
        if not uri:
            continue
        out.append({
            "url": urllib.parse.urljoin(base, uri),
            "default": attrs.get("DEFAULT", "YES").upper() != "NO",
            "group": attrs.get("GROUP-ID", ""),
        })
    out.sort(key=lambda a: 0 if a["default"] else 1)
    return out


def pick_variant(variants):
    """Pick a reasonable variant: highest bandwidth <= 2.5 Mbps, else lowest."""
    if not variants:
        return None
    ordered = sorted(variants, key=lambda v: v["bandwidth"] or 0)
    below = [v for v in ordered if 0 < v["bandwidth"] <= 2500000]
    if below:
        return below[-1]
    return ordered[0]


def parse_pdt(s):
    s = s.strip()
    # 2026-12-22T22:22:50.403+0400 -> +04:00 (fromisoformat compatibility)
    m = re.search(r"([+-]\d{2})(\d{2})$", s)
    if m:
        s = s[:m.start()] + m.group(1) + ":" + m.group(2)
    s = s.replace("Z", "+00:00")
    try:
        dt = datetime.fromisoformat(s)
    except Exception:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp() * 1000.0


def parse_media(text, base):
    """Parse a media playlist into a compact structure."""
    info = {
        "targetduration": 0.0, "media_sequence": 0, "endlist": False, "vod": False,
        "segments": [], "map": None, "pdt_ms": None, "pdt_idx": None,
        "edge_ms": None, "durations": [], "pdt_lines": 0,
    }
    lines = text.splitlines()
    pending_dur = None
    pending_pdt = None
    cur_pdt = None
    cur_pdt_idx = None
    cur_map = None
    idx = 0
    durs = []
    for raw in lines:
        ln = raw.strip()
        if not ln:
            continue
        if ln.startswith("#EXT-X-TARGETDURATION:"):
            try:
                info["targetduration"] = float(ln.split(":", 1)[1])
            except Exception:
                pass
        elif ln.startswith("#EXT-X-MEDIA-SEQUENCE:"):
            try:
                info["media_sequence"] = int(ln.split(":", 1)[1])
            except Exception:
                pass
        elif ln.startswith("#EXT-X-PLAYLIST-TYPE:"):
            if "VOD" in ln.upper():
                info["vod"] = True
        elif ln == "#EXT-X-ENDLIST" or ln.startswith("#EXT-X-ENDLIST"):
            info["endlist"] = True
        elif ln.startswith("#EXT-X-PROGRAM-DATE-TIME:"):
            info["pdt_lines"] += 1
            pdt = parse_pdt(ln.split(":", 1)[1])
            if pdt is not None:
                pending_pdt = pdt
        elif ln.startswith("#EXT-X-MAP:"):
            attrs = parse_attrs(ln.split(":", 1)[1])
            if attrs.get("URI"):
                cur_map = urllib.parse.urljoin(base, attrs["URI"])
        elif ln.startswith("#EXTINF:"):
            try:
                pending_dur = float(ln.split(":", 1)[1].split(",", 1)[0])
            except Exception:
                pending_dur = 0.0
        elif not ln.startswith("#"):
            seg_url = urllib.parse.urljoin(base, ln)
            d = pending_dur if pending_dur is not None else 0.0
            if pending_pdt is not None:
                cur_pdt = pending_pdt
                cur_pdt_idx = idx
                pending_pdt = None
            info["segments"].append(seg_url)
            durs.append(d)
            if cur_pdt is not None:
                info["pdt_ms"] = cur_pdt
                info["pdt_idx"] = cur_pdt_idx
            if cur_map is not None:
                info["map"] = cur_map
            pending_dur = None
            idx += 1
    info["durations"] = durs
    if info["pdt_ms"] is not None and info["pdt_idx"] is not None:
        remaining = sum(durs[info["pdt_idx"]:])
        info["edge_ms"] = info["pdt_ms"] + remaining * 1000.0
    return info


def is_m3u8(text):
    return "#EXTM3U" in text[:1000]


# --------------------------------------------------------------------------
# Segment validation & single-source check
# --------------------------------------------------------------------------
_host_locks = {}
_host_locks_guard = Lock()


def host_lock(url):
    try:
        host = (urllib.parse.urlparse(url).hostname or "").lower()
    except Exception:
        host = ""
    with _host_locks_guard:
        lk = _host_locks.get(host)
        if lk is None:
            lk = _host_locks[host] = Lock()
        return lk


def download(url, timeout=20):
    """Download a full segment / init section, return (body, headers dict, status)."""
    hdrs = {"User-Agent": UA_DESKTOP, "Origin": ORIGIN, "Referer": ORIGIN + "/aztv/", "Accept": "*/*"}
    req = urllib.request.Request(url, headers=hdrs)
    t0 = time.monotonic()
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=_ssl_ctx()) as r:
            body = r.read()
            h = {"acao": r.headers.get("Access-Control-Allow-Origin", "") or "",
                 "ctype": r.headers.get("Content-Type", "") or "",
                 "status": r.status, "final": r.geturl()}
    except urllib.error.HTTPError as e:
        h = {"acao": (e.headers.get("Access-Control-Allow-Origin", "") if e.headers else "") or "",
             "ctype": (e.headers.get("Content-Type", "") if e.headers else "") or "",
             "status": e.code, "final": url}
        body = b""
    h["ms"] = int((time.monotonic() - t0) * 1000)
    return body, h


def validate_media(data, label):
    """Run ffprobe (+ ffmpeg null decode) on bytes. Returns (ok, codecs, err)."""
    # Fast structural sanity checks (also used when ffprobe is unavailable)
    if len(data) < 188:
        return False, "", "segment too small"
    looks_ts = data[0] == 0x47 and (len(data) < 189 or data[188] == 0x47)
    looks_mp4 = b"ftyp" in data[:64] or b"moof" in data or b"styp" in data
    if not (looks_ts or looks_mp4):
        return False, "", "segment is not MPEG-TS/fMP4"
    if not FFPROBE:
        return True, "ts" if looks_ts else "fmp4", ""
    fd, tmp = tempfile.mkstemp(prefix="aztv-seg-", suffix=".bin")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        try:
            p = subprocess.run(
                [FFPROBE, "-v", "error", "-show_entries",
                 "stream=codec_type,codec_name,width,height:format=format_name,duration",
                 "-of", "json", tmp],
                capture_output=True, timeout=20)
        except subprocess.TimeoutExpired:
            return False, "", "ffprobe timeout"
        if p.returncode != 0:
            err = (p.stderr or b"").decode("utf-8", "ignore").strip().splitlines()
            return False, "", "ffprobe: " + (err[-1] if err else "failed")[:120]
        try:
            j = json.loads((p.stdout or b"{}").decode("utf-8", "ignore"))
        except Exception:
            return False, "", "ffprobe: bad json"
        streams = j.get("streams") or []
        if not streams:
            return False, "", "ffprobe: no audio/video streams"
        kinds = []
        seen = set()
        for st in streams:
            k = st.get("codec_type") or "?"
            c = st.get("codec_name") or "?"
            if k in ("video", "audio") and (k, c) not in seen:
                seen.add((k, c))
                kinds.append(f"{k}:{c}")
        codecs = ",".join(kinds)
        if not any(k.startswith("video:") for k in kinds):
            return False, codecs, "ffprobe: no video stream"
        if FFMPEG:
            # Decode a few video frames to rawvideo: proves real frames decode
            # without muxer timestamp complaints (null muxer + -t can emit
            # harmless "non monotonically increasing dts" / "no frame" errors).
            try:
                p2 = subprocess.run(
                    [FFMPEG, "-v", "error", "-nostdin", "-i", tmp, "-map", "0:v:0",
                     "-frames:v", "3", "-an", "-sn", "-dn", "-f", "rawvideo",
                     "-pix_fmt", "gray", "pipe:1"],
                    capture_output=True, timeout=25)
            except subprocess.TimeoutExpired:
                return False, codecs, "ffmpeg decode timeout"
            if p2.returncode != 0 or not p2.stdout:
                # Bəzi canlı enkoderlər (məs. catcast) seqmenti GOP ortasında
                # kəsir: ilk kadrlar SPS/PPS-siz gəlir, amma seqmentin içində
                # IDR + SPS/PPS var və brauzer hls.js onları dekod edə bilir.
                # Belə halda "tolerant" rejimdə yenidən yoxlayırıq: yalnız
                # həqiqətən heç bir kadr çıxmazsa mənbə xətalı sayılır.
                p3 = None
                try:
                    p3 = subprocess.run(
                        [FFMPEG, "-v", "error", "-nostdin", "-err_detect",
                         "ignore_err", "-fflags", "+discardcorrupt", "-i", tmp,
                         "-map", "0:v:0", "-frames:v", "3", "-an", "-sn", "-dn",
                         "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"],
                        capture_output=True, timeout=25)
                except subprocess.TimeoutExpired:
                    return False, codecs, "ffmpeg decode timeout"
                # ffmpeg zədəli ilk paketlərə görə "decode error rate ... exceeds
                # maximum" xəbərdarlığı ilə rc=69 (AVERROR) qaytara bilər, amma
                # yenə də real kadrlar çıxarır (catcast seqmentləri). Ona görə
                # tolerant rejimdə əsas meyar çıxan kadr baytlarının olmasıdır.
                if p3 is None or len(p3.stdout or b"") < 1024:
                    err = (p2.stderr or b"").decode("utf-8", "ignore").strip()
                    first = err.splitlines()[-1] if err else f"rc={p2.returncode}, 0 bytes"
                    return False, codecs, "ffmpeg decode: " + first[:110]
        return True, codecs, ""
    finally:
        try:
            os.unlink(tmp)
        except Exception:
            pass


def probe_audio(data, has_audio):
    """Return (missing, silent, max_db). Detects video-only streams and
    audio tracks that decode to digital silence (e.g. GunAz source 1)."""
    if not has_audio:
        return True, False, None
    if not FFMPEG:
        return False, False, None
    fd, tmp = tempfile.mkstemp(prefix="aztv-aud-", suffix=".bin")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        try:
            p = subprocess.run(
                [FFMPEG, "-v", "info", "-nostdin", "-i", tmp, "-vn", "-af",
                 "volumedetect", "-f", "null", "-"],
                capture_output=True, timeout=25)
        except subprocess.TimeoutExpired:
            return False, False, None
        err = (p.stderr or b"").decode("utf-8", "ignore")
        mv = re.search(r"max_volume:\s*(-?[\d.]+)\s*dB", err)
        if not mv:
            return False, False, None
        max_db = float(mv.group(1))
        return False, (max_db <= -70.0), max_db
    finally:
        try:
            os.unlink(tmp)
        except Exception:
            pass


YODA_CHANNELS = {"idman": "idmantele", "azertv": "azertv", "medeniyyet": "medeniyyettele"}


def resolve_media_url(url):
    """Yoda official player pages embed a short-lived, client-IP-bound token.
    Resolve e.g. https://yodaplayer.yodacdn.net/idman/index.php to the stream
    master URL. Returns None if the page/token cannot be resolved."""
    m = re.match(r"https?://yodaplayer\.yodacdn\.net/([a-z0-9_-]+)/index\.php", url, re.I)
    if not m:
        return url
    cid = YODA_CHANNELS.get(m.group(1).lower())
    if not cid:
        return url
    pg = http_get(url, headers=site_headers())
    html = pg["body"].decode("utf-8", "ignore")
    tok = re.search(r'data-token="([^"]+)"', html)
    if pg["status"] != 200 or not tok:
        return None
    return f"https://str2.yodacdn.net/{cid}/index.m3u8?token={tok.group(1)}"


def check_source(url, advance_timeout=None):
    out = {"ok": False, "ms": None, "checkedAt": now_iso()}
    t0 = time.monotonic()
    try:
        eff_url = resolve_media_url(url)
        if not eff_url:
            out["error"] = "yoda player token alınmadı"
            return out
        r = http_get(eff_url, headers=site_headers())
        out["http"] = r["status"]
        off_info = None
        if r.get("offset_ms") is not None:
            off_info = (r["rtt_ms"], r["offset_ms"])
        txt = r["body"].decode("utf-8", "ignore")
        if r["status"] != 200 or not is_m3u8(txt):
            out["error"] = f"manifest HTTP {r['status']}" + ("" if is_m3u8(txt) else " / not m3u8")
            out["cors"] = cors_ok(r["acao"])
            return out
        cors = cors_ok(r["acao"])
        media_url = r["final"] or eff_url
        media_txt = txt
        variant_used = None
        audio_rendition_url = None
        # Follow master playlists (max 2 levels)
        for _ in range(2):
            if "#EXT-X-STREAM-INF" not in media_txt:
                break
            variants = parse_master(media_txt, media_url)
            pick = pick_variant(variants)
            if not pick:
                out["error"] = "master playlist has no variant"
                out["cors"] = cors
                return out
            audios = parse_audio_renditions(media_txt, media_url)
            if audios:
                audio_rendition_url = audios[0]["url"]
            variant_used = pick["url"]
            rv = http_get(pick["url"], headers=site_headers())
            vtxt = rv["body"].decode("utf-8", "ignore")
            if rv["status"] != 200 or not is_m3u8(vtxt):
                out["http"] = rv["status"]
                out["error"] = f"variant HTTP {rv['status']} / not m3u8"
                out["cors"] = cors and cors_ok(rv["acao"])
                return out
            cors = cors and cors_ok(rv["acao"])
            if rv.get("offset_ms") is not None and (off_info is None or rv["rtt_ms"] < off_info[0]):
                off_info = (rv["rtt_ms"], rv["offset_ms"])
            media_url = rv["final"] or pick["url"]
            media_txt = vtxt
            out["variants"] = len(variants)
            break
        if "#EXT-X-STREAM-INF" in media_txt:
            out["error"] = "playlist is still a master"
            out["cors"] = cors
            return out
        media = parse_media(media_txt, media_url)
        targets = media["segments"]
        if not targets:
            out["error"] = "no media segment in playlist"
            out["cors"] = cors
            return out
        out["cors"] = cors
        out["endlist"] = bool(media["endlist"] or media["vod"])
        out["targetDuration"] = media["targetduration"] or None
        out["segments"] = len(targets)
        last_dur = media["durations"][-1] if media["durations"] else None
        out["segDur"] = round(last_dur, 2) if last_dur else None
        if out["endlist"]:
            out["live"] = False
            out["advanced"] = False
            out["error"] = "VOD/ENDLIST (canlı deyil)"
            return out
        # Pick the latest complete segment: try last, fall back to previous
        seg_urls = targets[-2:] if len(targets) >= 2 else targets[:]
        seg_urls = list(reversed(seg_urls))
        seg_body = b""
        seg_ok = False
        seg_err = ""
        codecs = ""
        for su in seg_urls:
            try:
                with host_lock(su):
                    body, h = download(su)
                if h["status"] not in (200, 206) or not body:
                    seg_err = f"segment HTTP {h['status']}"
                    continue
                cors = cors and cors_ok(h["acao"])
                if not cors_ok(h["acao"]):
                    seg_err = "segment missing CORS"
                    continue
                init_body = b""
                if media["map"]:
                    try:
                        with host_lock(media["map"]):
                            ib, ih = download(media["map"])
                        if ih["status"] not in (200, 206) or not ib:
                            seg_err = f"init segment HTTP {ih['status']}"
                            continue
                        cors = cors and cors_ok(ih["acao"])
                        if not cors_ok(ih["acao"]):
                            seg_err = "init segment missing CORS"
                            continue
                        init_body = ib
                    except Exception as e:  # noqa: BLE001
                        seg_err = f"init segment {type(e).__name__}: {e}"[:120]
                        continue
                cand = init_body + body
                # Son seqment bəzən zədəli ola bilər (məs. catcast GOP ortası
                # kəsimi): yalnız o seqmenti yoxlamaq əvəzinə, əvvəlki seqmentə
                # də keçib real kadr dekodunu təsdiqləyirik.
                vok, vcodecs, verr = validate_media(cand, eff_url)
                if not vok:
                    seg_err = verr or "segment validation failed"
                    continue
                seg_body = cand
                codecs = vcodecs
                seg_ok = True
                break
            except Exception as e:  # noqa: BLE001
                seg_err = f"segment {type(e).__name__}: {e}"[:120]
                continue
        out["cors"] = cors
        if not seg_ok:
            out["error"] = seg_err or "segment download failed"
            return out
        if not cors:
            out["error"] = "missing CORS header"
            return out
        out["bytes"] = len(seg_body)
        # Ayrı audio rendition (məs. Son Ümid: video və audio ayrı playlist-lərdə)
        audio_body = b""
        if audio_rendition_url and "audio:" not in codecs:
            audio_err = ""
            try:
                ra = http_get(audio_rendition_url, headers=site_headers())
                atxt = ra["body"].decode("utf-8", "ignore")
                if ra["status"] != 200 or not is_m3u8(atxt):
                    audio_err = f"audio playlist HTTP {ra['status']} / not m3u8"
                else:
                    cors = cors and cors_ok(ra["acao"])
                    am = parse_media(atxt, ra["final"] or audio_rendition_url)
                    asegs = am["segments"]
                    if not asegs:
                        audio_err = "audio playlist has no segment"
                    else:
                        for asu in list(reversed(asegs[-2:])):
                            try:
                                with host_lock(asu):
                                    ab, ah = download(asu)
                                if ah["status"] not in (200, 206) or not ab:
                                    audio_err = f"audio segment HTTP {ah['status']}"
                                    continue
                                if not cors_ok(ah["acao"]):
                                    audio_err = "audio segment missing CORS"
                                    continue
                                cors = cors and cors_ok(ah["acao"])
                                ainit = b""
                                if am["map"]:
                                    with host_lock(am["map"]):
                                        ib, ih = download(am["map"])
                                    if ih["status"] not in (200, 206) or not ib:
                                        audio_err = f"audio init HTTP {ih['status']}"
                                        continue
                                    if not cors_ok(ih["acao"]):
                                        audio_err = "audio init missing CORS"
                                        continue
                                    cors = cors and cors_ok(ih["acao"])
                                    ainit = ib
                                audio_body = ainit + ab
                                audio_err = ""
                                break
                            except Exception as e:  # noqa: BLE001
                                audio_err = f"audio segment {type(e).__name__}: {e}"[:120]
            except Exception as e:  # noqa: BLE001
                audio_err = f"audio playlist {type(e).__name__}: {e}"[:120]
            out["cors"] = cors
            if audio_err:
                out["error"] = audio_err
                return out
            codecs = codecs + ",audio:aac"
            out["audioRendition"] = True
        if codecs:
            out["codecs"] = codecs
        if not cors:
            out["error"] = "missing CORS header"
            return out
        if FFPROBE and codecs and ":" in codecs:
            has_audio = "audio:" in codecs
            missing, silent, max_db = probe_audio(audio_body if audio_body else seg_body, has_audio)
            if max_db is not None:
                out["audioDb"] = round(max_db, 1)
            if missing:
                out["audioMissing"] = True
            elif silent:
                out["audioSilent"] = True
        out["ms"] = int((time.monotonic() - t0) * 1000)
        # PDT lag
        if media["edge_ms"] is not None:
            local_now_ms = time.time() * 1000.0
            if off_info is not None:
                local_now_ms += off_info[1]
            lag = (local_now_ms - media["edge_ms"]) / 1000.0
            out["pdtLag"] = round(lag, 1)
            if lag < -3.0:
                out["pdtFuture"] = True  # etibarsız/gələcəyə aid PDT (player virtual lövbərə keçir)
        else:
            out["pdtLag"] = None
        # Live check: poll the playlist until the sequence advances
        td = media["targetduration"] or 4.0
        budget = advance_timeout if advance_timeout is not None else min(24.0, max(11.0, td * 2.2 + 2.0))
        t_adv = time.monotonic()
        advanced = False
        last_seq = media["media_sequence"]
        last_tail = targets[-1]
        polls = 0
        while time.monotonic() - t_adv < budget:
            time.sleep(min(1.5, max(0.6, td * 0.3)))
            polls += 1
            r2 = http_get(media_url, headers=site_headers())
            if r2["status"] != 200:
                continue
            t2 = r2["body"].decode("utf-8", "ignore")
            if not is_m3u8(t2):
                continue
            m2 = parse_media(t2, media_url)
            if not m2["segments"]:
                continue
            seq2 = m2["media_sequence"]
            tail2 = m2["segments"][-1]
            if seq2 > last_seq or (seq2 == last_seq and tail2 != last_tail) or \
                    (m2["endlist"] or m2["vod"]):
                advanced = True
                out["seqDelta"] = max(0, seq2 - last_seq)
                if m2["endlist"] or m2["vod"]:
                    out["endlist"] = True
                break
        out["advanced"] = advanced
        out["live"] = bool(advanced and not out.get("endlist"))
        out["ms"] = int((time.monotonic() - t0) * 1000)
        if not out["live"]:
            out["error"] = "playlist VOD/ENDLIST oldu" if out.get("endlist") else "playlist irəliləmir (donmuş/stale)"
            out["ok"] = False
            return out
        out["ok"] = True
        return out
    except urllib.error.HTTPError as e:
        out["http"] = e.code
        out["error"] = f"HTTP {e.code}"
        return out
    except Exception as e:  # noqa: BLE001
        out["error"] = f"{type(e).__name__}: {e}"[:160]
        return out


def check_source_safe(url, advance_timeout=None):
    try:
        return check_source(url, advance_timeout=advance_timeout)
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "ms": None, "checkedAt": now_iso(), "error": f"{type(e).__name__}: {e}"[:160]}


# --------------------------------------------------------------------------
# main
# --------------------------------------------------------------------------
def main():
    ap = argparse.ArgumentParser(description="AzTV mənbə yoxlayıcısı")
    ap.add_argument("--no-hash", action="store_true", help="canlitv hash yeniləməsini keç")
    ap.add_argument("--only", action="append", default=[], help="yalnız bu kanal id-ləri (təkrar istifadə olunur)")
    ap.add_argument("--advance-timeout", type=float, default=None, help="canlılıq gözləmə limiti (san)")
    ap.add_argument("--workers", type=int, default=6)
    ap.add_argument("--hash-workers", type=int, default=4)
    ap.add_argument("--no-write-channels", action="store_true", help="channels.json-u yeniləmə (test üçün)")
    ap.add_argument("--carry-geo", action="store_true",
                    help="HTTP 401/403/451 (geo-blok) alan mənbələr üçün əvvəlki status.json-dakı "
                         "təzə OK nəticəsini saxla (GitHub Actions runner-ları üçün)")
    args = ap.parse_args()

    ch_path = ROOT / "channels.json"
    data = json.loads(ch_path.read_text(encoding="utf-8"))
    channels = data["channels"]

    print(f"Checking {len(channels)} channels ...", flush=True)

    hash_report = None
    channels_changed = False
    if not args.no_hash:
        t0 = time.monotonic()
        channels_changed, hash_report = refresh_hashes(channels, workers=args.hash_workers)
        print(f"Hash refresh: {len(hash_report['updated'])} updated, {len(hash_report['unchanged'])} unchanged, "
              f"{len(hash_report['failed'])} failed ({time.monotonic() - t0:.1f}s)", flush=True)
        if channels_changed:
            data["updatedAt"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            if not args.no_write_channels:
                ch_path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
                print(f"Updated {ch_path.name} (hash changed)", flush=True)

    selected = channels
    if args.only:
        wanted = set(args.only)
        selected = [c for c in channels if c.get("id") in wanted or c.get("name") in wanted]
        if not selected:
            print("No channels matched --only", args.only, file=sys.stderr)
            return 2

    urls = []
    for ch in selected:
        for u in ch.get("sources", []):
            if u not in urls:
                urls.append(u)
    print(f"Checking {len(urls)} sources for {len(selected)} channels ...", flush=True)

    results = {}
    with ThreadPoolExecutor(max_workers=max(1, args.workers)) as ex:
        futs = {u: ex.submit(check_source_safe, u, args.advance_timeout) for u in urls}
        for u in urls:
            res = futs[u].result()
            results[u] = res
            tag = "OK  " if res.get("ok") else "FAIL"
            extra = []
            if res.get("codes") or res.get("codecs"):
                extra.append(f"codecs={res.get('codecs')}")
            if res.get("pdtLag") is not None:
                extra.append(f"pdtLag={res['pdtLag']}s")
            if res.get("audioSilent"):
                extra.append(f"audioSILENT({res.get('audioDb')}dB)")
            if res.get("audioMissing"):
                extra.append("audioMISSING")
            extra.append(f"adv={res.get('advanced')}")
            ms_txt = str(res["ms"]) if res.get("ms") is not None else "-"
            print(f"{tag} {ms_txt:>6}ms cors={res.get('cors')} {' '.join(extra)} {u} {res.get('error', '')}",
                  flush=True)

    out_path = ROOT / "status.json"
    carried = []
    if args.carry_geo:
        prev = None
        try:
            prev = json.loads(out_path.read_text(encoding="utf-8"))
        except Exception:
            prev = None
        prev_src = {}
        if prev and isinstance(prev.get("channels"), dict):
            for pch in prev["channels"].values():
                for pu, pr in (pch.get("sources") or {}).items():
                    prev_src[pu] = pr
        now_ts = time.time()

        def geo_suspect(res):
            """Runner-dən geo-blok / şəbəkə maneəsi ola biləcək xətalar."""
            if res.get("http") in (401, 403, 451):
                return True
            err = res.get("error") or ""
            if re.search(r"HTTP (401|403|451)\b", err):
                return True
            # DNS/bağlantı/timeout xətaları (məs. GH runner-dən region hostlarına)
            return bool(re.match(r"^(URLError|TimeoutError|socket\.timeout|IncompleteRead|"
                                 r"ConnectionResetError|ConnectionRefusedError|RemoteDisconnected|"
                                 r"ssl\.|http\.client\.)", err))

        for u, res in results.items():
            if res.get("ok") or not geo_suspect(res):
                continue
            pr = prev_src.get(u)
            if not pr or not pr.get("ok") or not pr.get("checkedAt"):
                continue
            try:
                ct = datetime.fromisoformat(str(pr["checkedAt"]).replace("Z", "+00:00"))
                if ct.tzinfo is None:
                    ct = ct.replace(tzinfo=timezone.utc)
                age = now_ts - ct.timestamp()
            except Exception:
                continue
            if age > 72 * 3600:
                continue
            # checkedAt dəyişməz qalır (real yoxlama vaxtı); yalnız carry faktı əlavə olunur
            kept = dict(pr)
            kept["carried"] = True
            kept["carriedAt"] = now_iso()
            results[u] = kept
            carried.append(u)
            print(f"CARRY {u} (geo HTTP {res.get('http') or res.get('error')}; əvvəlki OK: {pr['checkedAt']})")

    status = {
        "updatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "origin": ORIGIN,
        "checker": 2,
        "channels": {},
    }
    if carried:
        status["geoBlockedCarried"] = len(carried)
    if hash_report is not None:
        status["hashRefresh"] = {
            "updated": [x["id"] for x in hash_report["updated"]],
            "unchanged": hash_report["unchanged"],
            "failed": hash_report["failed"],
        }
    for ch in channels:
        srcs = ch.get("sources", [])
        st_srcs = {}
        for u in srcs:
            if u in results:
                st_srcs[u] = results[u]
        if args.only and ch not in selected:
            continue
        working = [u for u in srcs if st_srcs.get(u, {}).get("ok")]
        status["channels"][ch["name"]] = {
            "ok": len(working) > 0,
            "working": len(working),
            "total": len(srcs),
            "sources": st_srcs,
        }
    out_path.write_text(json.dumps(status, ensure_ascii=False, indent=1), encoding="utf-8")
    ok_count = sum(1 for r in results.values() if r.get("ok"))
    bad_channels = [n for n, v in status["channels"].items() if not v["ok"]]
    print(f"Wrote {out_path.name}: {ok_count}/{len(results)} sources OK; "
          f"channels with no working source: {bad_channels or 'none'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
