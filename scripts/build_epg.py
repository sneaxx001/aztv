#!/usr/bin/env python3
"""Build epg.json for AzTV from several public guide sources and merge them.

Sources (in priority order; higher priority wins on overlapping time slots):
  1. operativmm.az live-TV page embedded guide (today, Azerbaijani titles)
  2. epg.today free weekly guide (rucis.xml.gz)
  3. epg.iptvx.one/epg.xml.gz (multi-day, covers more channels)

Every source is optional: if one is down or rate-limited, the others still
build a valid epg.json. Output is filtered to a window around now and written
same-origin so the TV site can fetch it without CORS issues.
Run weekly/daily via GitHub Actions (.github/workflows/epg.yml).
"""
import gzip
import html
import io
import json
import re
import sys
import time
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from pathlib import Path

UA = "Mozilla/5.0 (compatible; AzTV-EPG/2.0)"

# epg.today channel id -> AzTV channel name (must match channels.json)
TODAY_IDMAP = {
    "1355": "Az TV",
    "1353": "ATV (Azad TV)",
    "1351": "İctimai TV",
    "1360": "Space TV",
    "1354": "Mədəniyyət TV",
}
TODAY_URL = "https://epg.today/free/rucis.xml.gz"

# epg.iptvx.one channel id -> AzTV channel name (must match channels.json)
IPTVX_IDMAP = {
    "aztv": "Az TV",
    "ictimai-tv": "İctimai TV",
    "cbc-az": "CBC",
    "cbc-sport": "CBC Sport",
    "medeniyyet": "Mədəniyyət TV",
    "xezer": "Xəzər TV",
    "idman": "İdman TV",
}
IPTVX_URL = "https://epg.iptvx.one/epg.xml.gz"

# operativmm.az channel slug -> AzTV channel name
OPER_URL = "https://operativmm.az/az/canli-tv"
OPER_SLUGS = {
    "aztv": "Az TV",
    "ictimai": "İctimai TV",
    "atv": "ATV (Azad TV)",
    "xezer-tv": "Xəzər TV",
    "space-tv": "Space TV",
    "baku-tv": "Baku TV",
    "real-tv": "Real TV",
    "arb": "ARB",
    "arb24": "ARB 24",
    "idman-tv": "İdman TV",
    "cbc-sport": "CBC Sport",
    "medeniyyet": "Mədəniyyət TV",
}

GENERIC = {"aztv", "az tv", "atv", "atv az", "space tv", "space",
           "ictimai tv", "itv", "medeniyyet tv", "mədəniyyət tv", "medeniyyet",
           "xəzər tv", "xezer tv", "xezer", "xəzər", "cbc sport", "cbc",
           "idman", "idman tv", "arb", "arb 24", "baku tv", "real tv",
           "dünya tv", "dunya tv"}


def log(*a):
    print(*a, flush=True)


def clean_title(t):
    t = html.unescape(t or "")
    t = re.sub(r"\s+", " ", t).strip()
    t = re.sub(r"^[\s⋗»►▶•·\-–—]+", "", t)
    return t.strip()


def fetch(url, timeout=120):
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=180 if timeout > 120 else timeout) as r:
        return r.read()


def parse_xmltv_time(s):
    return datetime.strptime(s.strip(), "%Y%m%d%H%M%S %z")


def empty_channels():
    return {}


def add_prog(channels, name, start_ms, end_ms, title):
    if not (title and start_ms and end_ms and end_ms > start_ms):
        return
    channels.setdefault(name, []).append({"s": int(start_ms), "e": int(end_ms), "t": title})


def load_today(channels):
    log(f"[epg.today] downloading {TODAY_URL} ...")
    gz = fetch(TODAY_URL, timeout=120)
    n = 0
    with gzip.GzipFile(fileobj=io.BytesIO(gz)) as f:
        context = ET.iterparse(f, events=("end",))
        for event, elem in context:
            if elem.tag != "programme":
                continue
            cid = elem.get("channel")
            if cid in TODAY_IDMAP:
                name = TODAY_IDMAP[cid]
                title_el = elem.find("title")
                title = clean_title(title_el.text if title_el is not None else "")
                if title and title.lower() not in GENERIC:
                    try:
                        start = parse_xmltv_time(elem.get("start") or "")
                        stop = parse_xmltv_time(elem.get("stop") or "")
                    except Exception:
                        start = stop = None
                    if start and stop:
                        add_prog(channels, name, start.timestamp() * 1000,
                                 stop.timestamp() * 1000, title)
                        n += 1
            elem.clear()
    log(f"[epg.today] programmes: {n}")


def load_iptvx(channels):
    log(f"[epg.iptvx] downloading {IPTVX_URL} (large file) ...")
    raw = fetch(IPTVX_URL, timeout=240)
    n = 0
    with gzip.GzipFile(fileobj=io.BytesIO(raw)) as f:
        context = ET.iterparse(f, events=("end",))
        for event, elem in context:
            if elem.tag != "programme":
                continue
            name = IPTVX_IDMAP.get(elem.get("channel") or "")
            if name:
                title_el = elem.find("title")
                title = clean_title(title_el.text if title_el is not None else "")
                if title and title.lower() not in GENERIC:
                    try:
                        start = parse_xmltv_time(elem.get("start") or "")
                        stop = parse_xmltv_time(elem.get("stop") or "")
                    except Exception:
                        start = stop = None
                    if start and stop:
                        add_prog(channels, name, start.timestamp() * 1000,
                                 stop.timestamp() * 1000, title)
                        n += 1
            elem.clear()
    log(f"[epg.iptvx] programmes: {n}")


def load_operativmm(channels):
    log(f"[operativmm] downloading {OPER_URL} ...")
    page = fetch(OPER_URL, timeout=40).decode("utf-8", "ignore")
    key = "tvPlayer(JSON.parse('"
    p = page.find(key)
    if p < 0:
        raise ValueError("embedded guide JSON not found")
    i = p + len(key)
    end = page.find("')", i)
    raw = page[i:end]
    # JS single-quoted string -> JSON string -> actual JSON document
    js = json.loads('"' + raw + '"')
    data = json.loads(js)
    n = 0
    for ch in data.get("channels", []):
        name = OPER_SLUGS.get(ch.get("slug") or "")
        if not name:
            continue
        for item in ch.get("guide") or []:
            try:
                s, e, title = item[0], item[1], clean_title(str(item[2]))
            except Exception:
                continue
            if title and title.lower() not in GENERIC:
                add_prog(channels, name, s * 1000, e * 1000, title)
                n += 1
    log(f"[operativmm] programmes: {n}")


def subtract(free, a, b):
    out = []
    for s, e in free:
        if b <= s or a >= e:
            out.append((s, e))
        else:
            if s < a:
                out.append((s, a))
            if e > b:
                out.append((b, e))
    return out


def merge_sources(source_channels, lo_ms, hi_ms):
    """Overlay programme lists: earlier source in the list wins overlaps."""
    merged = {}
    for chans in source_channels:
        for name, progs in chans.items():
            timeline = merged.setdefault(name, [])
            for p in progs:
                s, e, title = p["s"], p["e"], p["t"]
                if e <= lo_ms or s >= hi_ms:
                    continue
                free = [(max(s, lo_ms), min(e, hi_ms))]
                for ex in timeline:
                    if not free:
                        break
                    free = subtract(free, ex["s"], ex["e"])
                for fs, fe in free:
                    if fe > fs:
                        timeline.append({"s": int(fs), "e": int(fe), "t": title})
    out = {}
    for name, tl in merged.items():
        tl.sort(key=lambda p: p["s"])
        out[name] = tl
    return out


def main():
    out_path = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parent.parent / "epg.json"
    now = datetime.now(timezone.utc)
    lo_ms = (now - timedelta(hours=6)).timestamp() * 1000
    hi_ms = (now + timedelta(days=6)).timestamp() * 1000

    sources = []
    loaded = []
    for label, fn in (("operativmm", load_operativmm), ("epg.today", load_today), ("epg.iptvx", load_iptvx)):
        chans = {}
        try:
            fn(chans)
        except Exception as e:  # noqa: BLE001
            log(f"[{label}] WARNING failed, skipped: {type(e).__name__}: {e}")
            continue
        if chans:
            sources.append(chans)
            loaded.append(label)

    if not sources:
        log("ERROR: no EPG source succeeded; leaving existing epg.json untouched")
        return 1

    channels = merge_sources(sources, lo_ms, hi_ms)
    valid_until = None
    total = 0
    for name, progs in channels.items():
        total += len(progs)
        if progs:
            end = max(p["e"] for p in progs)
            valid_until = end if valid_until is None else max(valid_until, end)
        log(f"  {name}: {len(progs)} programmes")
    if total == 0:
        log("ERROR: merged guide is empty; leaving existing epg.json untouched")
        return 1

    # drop empty channels
    channels = {k: v for k, v in channels.items() if v}
    data = {
        "generatedAt": now.isoformat(timespec="seconds"),
        "validUntil": datetime.fromtimestamp(valid_until / 1000, tz=timezone.utc).isoformat(timespec="seconds"),
        "sources": loaded,
        "channels": channels,
    }
    out_path.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    log(f"Wrote {out_path} ({out_path.stat().st_size} bytes), channels={len(channels)}, programmes={total}, "
        f"sources={loaded}, validUntil={data['validUntil']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
