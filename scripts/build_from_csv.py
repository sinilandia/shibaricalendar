#!/usr/bin/env python3
"""
Build site/data/events.json and site/events.ics from a published Google Sheet CSV
(or a local CSV snapshot). Zero third-party dependencies — stdlib only.

Usage:
    python3 scripts/build_from_csv.py --csv-url "https://docs.google.com/spreadsheets/.../pub?output=csv"
    python3 scripts/build_from_csv.py --csv-file data/published_snapshot.csv
    PUBLISHED_SHEET_CSV_URL="..." python3 scripts/build_from_csv.py
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import os
import re
import sys
import urllib.parse
import urllib.request
from datetime import date, datetime, time, timedelta, timezone
from pathlib import Path
from typing import Dict, List, Optional
from zoneinfo import ZoneInfo

TZ_HELSINKI = ZoneInfo("Europe/Helsinki")

ALLOWED_DOMAINS = {
    "helsinkishibari.com",
    "www.helsinkishibari.com",
    "kakumeikan.fi",
    "www.kakumeikan.fi",
    "clubx.biletti.fi",
    "biletti.fi",
    "www.biletti.fi",
    "club-more.com",
    "www.club-more.com",
    "rihmos.fi",
    "www.rihmos.fi",
    "unisex.fi",
    "www.unisex.fi",
}

COLUMNS = [
    "event_id",
    "city",
    "org",
    "org_name",
    "title",
    "type",
    "beginner_friendly",
    "start_date",
    "end_date",
    "start_time",
    "end_time",
    "location",
    "status",
    "price",
    "notes",
    "url",
    "source_url",
    "last_seen",
]

ROOT_DIR = Path(__file__).resolve().parent.parent
SITE_DIR = ROOT_DIR / "site"
OUT_JSON = SITE_DIR / "data" / "events.json"
OUT_ICS = SITE_DIR / "events.ics"


def sanitize_url(raw: str) -> str:
    s = (raw or "").strip()
    if not s:
        return ""
    parsed = urllib.parse.urlparse(s)
    if parsed.scheme.lower() != "https":
        return ""
    host = (parsed.hostname or "").lower()
    if host not in ALLOWED_DOMAINS:
        return ""
    return s


def strip_formula_guard(val: Optional[str]) -> str:
    s = "" if val is None else str(val).strip()
    if len(s) >= 2 and s[0] == "'" and s[1] in "=+-@\t\r":
        return s[1:]
    return s


def is_truthy(val: object) -> bool:
    return str(val or "").strip().lower() in {"true", "yes", "1"}


def is_valid_iso_date(val: str) -> bool:
    if not re.match(r"^\d{4}-\d{2}-\d{2}$", val):
        return False
    try:
        date.fromisoformat(val)
        return True
    except ValueError:
        return False


def is_valid_time(val: str) -> bool:
    if not re.match(r"^\d{2}:\d{2}$", val):
        return False
    hh, mm = int(val[:2]), int(val[3:5])
    return 0 <= hh <= 23 and 0 <= mm <= 59


def normalize_row(raw: Dict[str, str]) -> Optional[Dict[str, object]]:
    cleaned = {k: strip_formula_guard(v) for k, v in raw.items() if k}
    if is_truthy(cleaned.get("hidden", "")):
        return None

    start_date = cleaned.get("start_date", "")
    title = cleaned.get("title", "")
    event_id = cleaned.get("event_id", "")
    if not event_id or not title or not is_valid_iso_date(start_date):
        return None

    end_date = cleaned.get("end_date", "")
    if not is_valid_iso_date(end_date) or end_date < start_date:
        end_date = start_date

    start_time = cleaned.get("start_time", "")
    if not is_valid_time(start_time):
        start_time = ""

    end_time = cleaned.get("end_time", "")
    if not is_valid_time(end_time):
        end_time = ""

    status = cleaned.get("status", "open").lower()
    if status not in {"open", "full", "sold_out", "cancelled"}:
        status = "open"

    ev_type = cleaned.get("type", "open_play").lower()
    if ev_type not in {"class", "open_play"}:
        ev_type = "open_play"

    url = sanitize_url(cleaned.get("url", ""))
    source_url = sanitize_url(cleaned.get("source_url", ""))
    if not url:
        url = source_url

    return {
        "event_id": event_id,
        "city": cleaned.get("city", "") or "Helsinki",
        "org": cleaned.get("org", ""),
        "org_name": cleaned.get("org_name", ""),
        "title": title,
        "type": ev_type,
        "beginner_friendly": is_truthy(cleaned.get("beginner_friendly", "")),
        "start_date": start_date,
        "end_date": end_date,
        "start_time": start_time,
        "end_time": end_time,
        "location": cleaned.get("location", ""),
        "status": status,
        "price": cleaned.get("price", ""),
        "notes": cleaned.get("notes", ""),
        "url": url,
        "source_url": source_url,
        "last_seen": cleaned.get("last_seen", ""),
    }


def sort_events(events: List[Dict[str, object]]) -> List[Dict[str, object]]:
    return sorted(
        events,
        key=lambda e: (
            str(e["start_date"]),
            str(e["start_time"]) or "99:99",
            str(e["title"]).lower(),
        ),
    )


def ics_escape(text: str) -> str:
    return (
        str(text or "")
        .replace("\\", "\\\\")
        .replace(";", "\\;")
        .replace(",", "\\,")
        .replace("\r\n", "\n")
        .replace("\r", "\n")
        .replace("\n", "\\n")
    )


def fold_ics_line(line: str) -> str:
    # RFC 5545: fold at 75 octets using CRLF + single space
    encoded = line.encode("utf-8")
    if len(encoded) <= 75:
        return line
    parts: List[str] = []
    cur = bytearray()
    first = True
    for ch in line:
        cb = ch.encode("utf-8")
        limit = 75 if first else 74
        if len(cur) + len(cb) > limit:
            parts.append(cur.decode("utf-8"))
            cur = bytearray(cb)
            first = False
        else:
            cur.extend(cb)
    if cur:
        parts.append(cur.decode("utf-8"))
    return "\r\n ".join(parts)


def build_ics(events: List[Dict[str, object]], dtstamp_utc: datetime) -> str:
    dtstamp = dtstamp_utc.strftime("%Y%m%dT%H%M%SZ")
    lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Shibari Calendar//Helsinki//EN",
        "CALSCALE:GREGORIAN",
        "METHOD:PUBLISH",
        "X-WR-CALNAME:Shibari Calendar",
        "X-WR-TIMEZONE:Europe/Helsinki",
        "X-WR-CALDESC:Shibari classes, workshops and peer rope in Helsinki",
    ]

    for ev in events:
        status = str(ev["status"])
        prefix = ""
        if status == "cancelled":
            prefix = "[CANCELLED] "
        elif status == "sold_out":
            prefix = "[SOLD OUT] "
        elif status == "full":
            prefix = "[FULL] "

        org_name = str(ev.get("org_name") or "").strip()
        title_str = str(ev.get("title") or "").strip()
        title_has_org = bool(org_name) and org_name.lower() in title_str.lower()
        summary = f"{prefix}{title_str}" if title_has_org else f"{prefix}{title_str} ({org_name})"
        raw_loc = str(ev["location"] or "").strip()
        city_str = str(ev["city"] or "Helsinki").strip()
        if raw_loc and city_str and city_str.lower() not in raw_loc.lower():
            location = f"{raw_loc}, {city_str}"
        else:
            location = raw_loc or city_str or "Helsinki"

        desc_parts: List[str] = []
        if status != "open":
            desc_parts.append(f"Status: {status.replace('_', ' ').upper()}")
        if ev["price"]:
            desc_parts.append(f"Price: {ev['price']}")
        if ev["notes"]:
            if desc_parts:
                desc_parts.append("")
            desc_parts.append(str(ev["notes"]))
        if ev["url"]:
            if desc_parts:
                desc_parts.append("")
            desc_parts.append(f"Tickets: {ev['url']}")
        description = "\n".join(desc_parts)

        uid = f"{ev['event_id']}@shibari-calendar.local"
        lines.append("BEGIN:VEVENT")
        lines.append(fold_ics_line(f"UID:{ics_escape(uid)}"))
        lines.append(f"DTSTAMP:{dtstamp}")

        s_date = date.fromisoformat(str(ev["start_date"]))
        e_date = date.fromisoformat(str(ev["end_date"]))
        s_time = str(ev["start_time"])
        e_time = str(ev["end_time"])

        if s_time:
            sh, sm = int(s_time[:2]), int(s_time[3:5])
            start_local = datetime.combine(s_date, time(sh, sm), tzinfo=TZ_HELSINKI)
            if e_time:
                eh, em = int(e_time[:2]), int(e_time[3:5])
                end_local = datetime.combine(e_date, time(eh, em), tzinfo=TZ_HELSINKI)
                if end_local <= start_local:
                    end_local = start_local + timedelta(hours=2)
            else:
                end_local = start_local + timedelta(hours=2)
            lines.append(f"DTSTART:{start_local.astimezone(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}")
            lines.append(f"DTEND:{end_local.astimezone(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}")
        else:
            lines.append(f"DTSTART;VALUE=DATE:{s_date.strftime('%Y%m%d')}")
            lines.append(f"DTEND;VALUE=DATE:{(e_date + timedelta(days=1)).strftime('%Y%m%d')}")

        lines.append(fold_ics_line(f"SUMMARY:{ics_escape(summary)}"))
        lines.append(fold_ics_line(f"LOCATION:{ics_escape(location)}"))
        lines.append(fold_ics_line(f"DESCRIPTION:{ics_escape(description)}"))
        if ev["url"]:
            lines.append(fold_ics_line(f"URL:{ev['url']}"))
        if status == "cancelled":
            lines.append("STATUS:CANCELLED")
        else:
            lines.append("STATUS:CONFIRMED")
        lines.append("END:VEVENT")

    lines.append("END:VCALENDAR")
    return "\r\n".join(lines) + "\r\n"


def write_outputs(raw_rows: List[Dict[str, str]], keep_past: bool = False) -> Dict[str, object]:
    now_utc = datetime.now(timezone.utc)
    today_local = now_utc.astimezone(TZ_HELSINKI).date()
    cutoff = today_local - timedelta(days=1)
    month_start = today_local.replace(day=1)

    deduped: Dict[str, Dict[str, object]] = {}
    for raw in raw_rows:
        ev = normalize_row(raw)
        if not ev:
            continue
        if not keep_past and date.fromisoformat(str(ev["end_date"])) < month_start:
            continue
        deduped[str(ev["event_id"])] = ev

    events = sort_events(list(deduped.values()))
    # Keep site/events.ics strictly Helsinki-only so existing subscribers never receive other cities
    ics_events = [
        ev
        for ev in events
        if (str(ev.get("city") or "Helsinki") == "Helsinki")
        and (keep_past or date.fromisoformat(str(ev["end_date"])) >= cutoff)
    ]

    payload = {
        "site_title": "Shibari Calendar",
        "timezone": "Europe/Helsinki",
        "synced_at": now_utc.isoformat().replace("+00:00", "Z"),
        "count": len(events),
        "events": events,
    }

    OUT_JSON.parent.mkdir(parents=True, exist_ok=True)
    OUT_JSON.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    ics_content = build_ics(ics_events, now_utc)
    OUT_ICS.parent.mkdir(parents=True, exist_ok=True)
    with OUT_ICS.open("w", encoding="utf-8", newline="") as f:
        f.write(ics_content)

    return payload


def fetch_csv_url(url: str) -> str:
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme.lower() != "https" or (parsed.hostname or "").lower() != "docs.google.com":
        raise ValueError(f"Refusing non-Google-Sheets CSV URL: {url}")
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (compatible; ShibariCalendarBuild/1.0)"})
    with urllib.request.urlopen(req, timeout=25) as resp:
        return resp.read().decode("utf-8-sig")


def main() -> int:
    parser = argparse.ArgumentParser(description="Build site JSON and ICS from Published Sheet CSV.")
    parser.add_argument("--csv-url", default=os.environ.get("PUBLISHED_SHEET_CSV_URL", "").strip())
    parser.add_argument("--csv-file", default="")
    parser.add_argument("--keep-past", action="store_true", help="Include events older than yesterday")
    args = parser.parse_args()

    if args.csv_file:
        text = Path(args.csv_file).read_text(encoding="utf-8-sig")
    elif args.csv_url:
        text = fetch_csv_url(args.csv_url)
    else:
        print("Error: provide --csv-url, --csv-file, or PUBLISHED_SHEET_CSV_URL.", file=sys.stderr)
        return 1

    reader = csv.DictReader(io.StringIO(text))
    rows = [dict(r) for r in reader]
    payload = write_outputs(rows, keep_past=args.keep_past)
    print(f"Built {payload['count']} events -> {OUT_JSON} and {OUT_ICS}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
