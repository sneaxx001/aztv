#!/usr/bin/env python3
"""Build epg.json for AzTV from the free epg.today weekly guide (rucis.xml.gz).

epg.today serves no CORS headers, so the TV app cannot fetch it directly.
This script filters the guide to the AzTV channels that have real programme
titles there and writes a small same-origin epg.json. Generic placeholder
titles (just the channel name) are dropped. Run weekly via GitHub Actions.
"""
import gzip
import html
import io
import json
import re
import sys
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from pathlib import Path

URL = "https://epg.today/free/rucis.xml.gz"
# epg.today channel id -> AzTV channel name (must match index.html CHANNELS)
IDMAP = {
    "1355": "Az TV",
    "1353": "ATV (Azad TV)",
    "1351": "İctimai TV",
    "1360": "Space TV",
    "1354": "Mədəniyyət TV",
}
GENERIC = {"aztv", "az tv", "atv", "atv az", "space tv", "space",
           "ictimai tv", "itv", "medeniyyet tv", "mədəniyyət tv", "medeniyyet"}


def parse_time(s):
    return datetime.strptime(s.strip(), "%Y%m%d%H%M%S %z")


def main():
    out_path = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parent.parent / "epg.json"
    print(f"Downloading {URL} ...")
    req = urllib.request.Request(URL, headers={"User-Agent": "Mozilla/5.0 AzTV-EPG/1.0"})
    with urllib.request.urlopen(req, timeout=120) as r:
        gz = r.read()
    print(f"Downloaded {len(gz)} bytes (gz), parsing ...")
    now = datetime.now(timezone.utc)
    lo = now - timedelta(hours=6)
    hi = now + timedelta(days=8)
    channels = {name: [] for name in IDMAP.values()}
    xml_bytes = gzip.decompress(gz)
    context = ET.iterparse(io.BytesIO(xml_bytes), events=("end",))
    for event, elem in context:
        if elem.tag != "programme":
            continue
        cid = elem.get("channel")
        if cid in IDMAP:
            title_el = elem.find("title")
            title = ""
            if title_el is not None and title_el.text:
                title = re.sub(r"\s+", " ", html.unescape(title_el.text)).strip()
            if title and title.lower() not in GENERIC:
                try:
                    start = parse_time(elem.get("start") or "")
                    stop = parse_time(elem.get("stop") or "")
                except Exception:
                    start = stop = None
                if start and stop and lo <= stop and start <= hi:
                    channels[IDMAP[cid]].append({
                        "s": int(start.timestamp() * 1000),
                        "e": int(stop.timestamp() * 1000),
                        "t": title,
                    })
        elem.clear()
    valid_until = None
    for name, progs in channels.items():
        progs.sort(key=lambda p: p["s"])
        # drop overlapping duplicates keeping the first
        dedup = []
        last_end = -1
        for p in progs:
            if p["s"] >= last_end:
                dedup.append(p)
                last_end = p["e"]
        channels[name] = dedup
        if dedup:
            end = dedup[-1]["e"]
            valid_until = end if valid_until is None else max(valid_until, end)
        print(f"{name}: {len(dedup)} programmes")
    data = {
        "generatedAt": now.isoformat(),
        "validUntil": datetime.fromtimestamp(valid_until / 1000, tz=timezone.utc).isoformat() if valid_until else None,
        "source": "epg.today free weekly (rucis)",
        "channels": channels,
    }
    out_path.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"Wrote {out_path} ({out_path.stat().st_size} bytes), validUntil={data['validUntil']}")


if __name__ == "__main__":
    main()
