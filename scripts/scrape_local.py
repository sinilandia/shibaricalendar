#!/usr/bin/env python3
"""
Local / fallback Python scraper mirroring apps-script/Code.gs rules exactly.
Zero third-party dependencies — stdlib only.

Fetches all 5 live Helsinki shibari pages, writes data/published_snapshot.csv,
and calls build_from_csv.write_outputs() to generate site/data/events.json and site/events.ics.
"""

from __future__ import annotations

import csv
import html as html_lib
import json
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Dict, List, Optional
from zoneinfo import ZoneInfo

SCRIPT_DIR = Path(__file__).resolve().parent
ROOT_DIR = SCRIPT_DIR.parent
sys.path.insert(0, str(SCRIPT_DIR))

from build_from_csv import COLUMNS, sanitize_url, write_outputs  # noqa: E402

TZ_HELSINKI = ZoneInfo("Europe/Helsinki")
DEFAULT_CITY = "Helsinki"
USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"

SOURCES = {
    "HS_WORKSHOPS": "https://www.helsinkishibari.com/workshops",
    "HS_PEER_ROPE": "https://www.helsinkishibari.com/peer-rope",
    "KAKUMEI_KAN": "https://kakumeikan.fi/workshops/",
    "KAKUMEI_KAN_API": "https://kakumeikan.fi/wp-json/wc/store/v1/products?per_page=100",
    "CLUBX": "https://clubx.biletti.fi/",
    "CLUB_MORE_API": "https://club-more.com/wp-json/wp/v2/pages/229",
    "CLUB_MORE_PAGE": "https://club-more.com/bondageplaynight/",
    "CLUB_MORE_CALENDAR": "https://club-more.com/kalenteri/",
}

MONTHS = {
    "january": 1, "tammikuu": 1, "tammikuuta": 1, "tammikuussa": 1,
    "february": 2, "helmikuu": 2, "helmikuuta": 2, "helmikuussa": 2,
    "march": 3, "maaliskuu": 3, "maaliskuuta": 3, "maaliskuussa": 3,
    "april": 4, "huhtikuu": 4, "huhtikuuta": 4, "huhtikuussa": 4,
    "may": 5, "toukokuu": 5, "toukokuuta": 5, "toukokuussa": 5,
    "june": 6, "kesäkuu": 6, "kesäkuuta": 6, "kesäkuussa": 6,
    "july": 7, "heinäkuu": 7, "heinäkuuta": 7, "heinäkuussa": 7,
    "august": 8, "elokuu": 8, "elokuuta": 8, "elokuussa": 8,
    "september": 9, "syyskuu": 9, "syyskuuta": 9, "syyskuussa": 9,
    "october": 10, "lokakuu": 10, "lokakuuta": 10, "lokakuussa": 10,
    "november": 11, "marraskuu": 11, "marraskuuta": 11, "marraskuussa": 11,
    "december": 12, "joulukuu": 12, "joulukuuta": 12, "joulukuussa": 12,
}


def fetch_text(url: str) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=25) as resp:
        return resp.read().decode("utf-8", errors="replace")


def strip_html(raw: str) -> str:
    s = re.sub(r"<script[\s\S]*?</script>", " ", raw or "", flags=re.I)
    s = re.sub(r"<style[\s\S]*?</style>", " ", s, flags=re.I)
    s = re.sub(r"<br\s*/?>", " ", s, flags=re.I)
    s = re.sub(r"</(p|li|div|h[1-6])>", " ", s, flags=re.I)
    s = re.sub(r"<[^>]+>", " ", s)
    return html_lib.unescape(s)


def clean_text(s: str) -> str:
    return re.sub(r"\s+", " ", s or "").strip()


def truncate(s: str, max_len: int = 500) -> str:
    c = clean_text(s)
    if len(c) <= max_len:
        return c
    cut = c[: max_len - 1]
    if " " in cut:
        cut = cut.rsplit(" ", 1)[0]
    return cut + "…"


def slugify(s: str) -> str:
    s = (s or "").lower().replace("ä", "a").replace("ö", "o").replace("å", "a")
    s = re.sub(r"[^a-z0-9]+", "-", s).strip("-")
    return s


def fmt_ymd(y: int, m: int, d: int) -> str:
    date(y, m, d)  # validate calendar date
    return f"{y:04d}-{m:02d}-{d:02d}"


def extract_squarespace_text_blocks(html_src: str) -> List[str]:
    marker = "data-sqsp-text-block-content>"
    blocks: List[str] = []
    idx = 0
    while True:
        pos = html_src.find(marker, idx)
        if pos == -1:
            break
        start = pos + len(marker)
        depth = 1
        cursor = start
        while depth > 0 and cursor < len(html_src):
            next_open = html_src.find("<div", cursor)
            next_close = html_src.find("</div>", cursor)
            if next_close == -1:
                break
            if next_open != -1 and next_open < next_close:
                depth += 1
                cursor = next_open + 4
            else:
                depth -= 1
                if depth == 0:
                    blocks.append(html_src[start:next_close])
                cursor = next_close + 6
        idx = cursor
    return blocks


# 1. ClubX Biletti
def scrape_clubx(today: str) -> List[Dict[str, str]]:
    html_src = fetch_text(SOURCES["CLUBX"])
    m = re.search(r'<script[^>]+id="__NUXT_DATA__"[^>]*>([\s\S]*?)</script>', html_src, re.I)
    if not m:
        m = re.search(r'<script[^>]*>(\[\["ShallowReactive"[\s\S]*?)</script>', html_src, re.I)
    if not m:
        raise RuntimeError("Could not locate Nuxt payload on clubx.biletti.fi")

    arr = json.loads(m.group(1))

    def resolve(idx, depth=0):
        if depth > 15 or not isinstance(idx, int) or idx < 0 or idx >= len(arr):
            return idx
        val = arr[idx]
        if isinstance(val, list):
            if (
                len(val) == 2
                and isinstance(val[0], str)
                and val[0] in ("ShallowReactive", "Reactive", "Ref", "EmptyRef")
            ):
                return resolve(val[1], depth + 1)
            return [resolve(x, depth + 1) if isinstance(x, int) and 0 <= x < len(arr) else x for x in val]
        if isinstance(val, dict):
            return {k: (resolve(v, depth + 1) if isinstance(v, int) and 0 <= v < len(arr) else v) for k, v in val.items()}
        return val

    root = resolve(0, 0)
    ev_list = root.get("data", {}).get("fetch-events", {}).get("data", [])

    results: List[Dict[str, str]] = []
    for ev in ev_list:
        nm_obj = ev.get("name")
        title = (nm_obj.get("fi") or nm_obj.get("en") or "") if isinstance(nm_obj, dict) else str(nm_obj or "")
        info_obj = ev.get("info") if isinstance(ev.get("info"), dict) else {}
        plain_info = clean_text(strip_html(str(info_obj.get("fi") or info_obj.get("en") or "")))
        haystack = f"{title} {plain_info}"
        if not re.search(r"shibari|ropeplay|sidonta", haystack, re.I):
            continue

        start_iso = str(ev.get("start_time") or "")
        if not start_iso:
            continue
        start_utc = datetime.fromisoformat(start_iso.replace("Z", "+00:00"))
        start_local = start_utc.astimezone(TZ_HELSINKI)
        start_date = start_local.strftime("%Y-%m-%d")
        start_time = start_local.strftime("%H:%M")

        end_date = start_date
        end_time = ""
        if ev.get("end_time"):
            end_utc = datetime.fromisoformat(str(ev["end_time"]).replace("Z", "+00:00"))
            end_local = end_utc.astimezone(TZ_HELSINKI)
            end_date = end_local.strftime("%Y-%m-%d")
            end_time = end_local.strftime("%H:%M")

        price = ""
        ts = ev.get("tickets_starting")
        if ts is not None and str(ts).strip() != "":
            try:
                num = float(str(ts))
                formatted = str(int(round(num))) if num.is_integer() else f"{num:.2f}".replace(".", ",")
                price = f"from {formatted} €"
            except ValueError:
                pass

        ev_type = "class" if re.search(r"opetus|alkeis|kurssi|labwork|workshop", title, re.I) else "open_play"
        beginner = bool(
            re.search(r"alkeis|perustaso|beginner|salonki|open level", haystack, re.I)
            and not re.search(r"vain jatkotaso", haystack, re.I)
        )
        url = sanitize_url(str(ev.get("url") or "")) or SOURCES["CLUBX"]
        event_id = f"clubx-{ev.get('id') or slugify(f'{start_date}-{title}')}"

        results.append({
            "event_id": event_id,
            "city": DEFAULT_CITY,
            "org": "clubx",
            "org_name": "Shibari Ropeplay",
            "title": clean_text(title),
            "type": ev_type,
            "beginner_friendly": "TRUE" if beginner else "FALSE",
            "start_date": start_date,
            "end_date": end_date,
            "start_time": start_time,
            "end_time": end_time,
            "location": "ClubX, Vallila",
            "status": "sold_out" if ev.get("soldOut") is True else "open",
            "price": price,
            "notes": truncate(plain_info, 500),
            "url": url,
            "source_url": SOURCES["CLUBX"],
            "last_seen": today,
        })

    return results


# 2. Kakumei Kan
def normalize_kakumei_kan_url(url: str) -> str:
    return (url or "").strip().rstrip("/").lower()


def probe_url_no_redirect(url: str) -> Optional[tuple[int, str]]:
    class _NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            return None

    opener = urllib.request.build_opener(_NoRedirect())
    req = urllib.request.Request(url, method="GET", headers={"User-Agent": USER_AGENT})
    try:
        with opener.open(req, timeout=15) as resp:
            loc = resp.headers.get("Location") or ""
            return (resp.status, urllib.parse.urljoin(url, loc) if loc else "")
    except urllib.error.HTTPError as exc:
        loc = exc.headers.get("Location") if exc.headers else ""
        return (exc.code, urllib.parse.urljoin(url, loc) if loc else "")
    except Exception as exc:
        print(f"[WARN] Kakumei Kan URL probe skipped for {url}: {exc}", file=sys.stderr)
        return None


def extract_kakumei_kan_date(product: Optional[dict]) -> str:
    if not product:
        return ""
    date_re = re.compile(r"\b(\d{1,2})\.(\d{1,2})\.(20\d{2})\b")
    for field in ("name", "description", "short_description"):
        text = clean_text(strip_html(str(product.get(field) or "")))
        if not text:
            continue
        m = date_re.search(text)
        if not m:
            continue
        try:
            return fmt_ymd(int(m.group(3)), int(m.group(2)), int(m.group(1)))
        except ValueError:
            continue
    return ""


def fetch_kakumei_kan_products_by_url() -> Dict[str, dict]:
    by_url: Dict[str, dict] = {}
    try:
        raw = fetch_text(SOURCES["KAKUMEI_KAN_API"])
        products = json.loads(raw)
        if not isinstance(products, list):
            print("[WARN] Kakumei Kan Store API skipped: response was not a list", file=sys.stderr)
            return by_url
        for p in products:
            if not isinstance(p, dict) or not p.get("permalink"):
                continue
            key = normalize_kakumei_kan_url(str(p["permalink"]))
            if key:
                by_url[key] = p
    except Exception as exc:
        print(f"[WARN] Kakumei Kan Store API skipped: {exc}", file=sys.stderr)
    return by_url


def extract_kakumei_kan_times(product: Optional[dict]) -> tuple[str, str]:
    if not product:
        return ("", "")

    klo_re = re.compile(
        r"(?:^|[^a-zäöå])klo\.?\s*(\d{1,2})(?:[:.](\d{2}))?\s*[-–—]\s*(\d{1,2})(?:[:.](\d{2}))?(?!\d)",
        re.I,
    )
    colon_re = re.compile(r"\b(\d{1,2}):(\d{2})\s*[-–—]\s*(\d{1,2}):(\d{2})\b")

    for field in ("description", "short_description"):
        text = clean_text(strip_html(str(product.get(field) or "")))
        if not text:
            continue
        m = klo_re.search(text) or colon_re.search(text)
        if not m:
            continue

        sh = int(m.group(1))
        sm = int(m.group(2)) if m.group(2) is not None else 0
        eh = int(m.group(3))
        em = int(m.group(4)) if m.group(4) is not None else 0
        if 0 <= sh <= 23 and 0 <= sm <= 59 and 0 <= eh <= 23 and 0 <= em <= 59:
            return (f"{sh:02d}:{sm:02d}", f"{eh:02d}:{em:02d}")

    return ("", "")


def scrape_kakumei_kan(today: str) -> List[Dict[str, str]]:
    html_src = fetch_text(SOURCES["KAKUMEI_KAN"])
    p_matches = re.findall(r'<p[^>]*class="[^"]*wp-block-paragraph[^"]*"[^>]*>[\s\S]*?</p>', html_src, re.I)

    raw_items: List[Dict[str, object]] = []
    current_month: Optional[int] = None

    for p_html in p_matches:
        plain = clean_text(strip_html(p_html))
        if not plain:
            continue

        m_key = re.sub(r"[^a-zäö]", "", plain.lower())
        if m_key in MONTHS and len(plain.split()) <= 2:
            current_month = MONTHS[m_key]
            continue

        link_m = re.search(r'<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)</a>', p_html, re.I)
        if not link_m:
            continue
        href = urllib.parse.urljoin(SOURCES["KAKUMEI_KAN"], link_m.group(1))

        range_m = re.match(r"^(\d{1,2})\.\s*[-–]\s*(\d{1,2})\.(\d{1,2})\.(\d{4})\s+(.+)$", plain)
        single_m = re.match(r"^(\d{1,2})\.(\d{1,2})\.(\d{4})\s+(.+)$", plain)
        end_day: Optional[int] = None
        if range_m:
            day, end_day, month, year, rest = (
                int(range_m.group(1)),
                int(range_m.group(2)),
                int(range_m.group(3)),
                int(range_m.group(4)),
                range_m.group(5),
            )
        elif single_m:
            day, month, year, rest = (
                int(single_m.group(1)),
                int(single_m.group(2)),
                int(single_m.group(3)),
                single_m.group(4),
            )
        else:
            continue

        slug_year_m = re.search(r"/(\d{1,2})-(\d{1,2})-(20\d{2})\b", href)
        slug_year = int(slug_year_m.group(3)) if slug_year_m else None

        raw_items.append({
            "month_group": current_month or month,
            "day": day,
            "month": month,
            "year": year,
            "end_day": end_day,
            "slug_year": slug_year,
            "rest": rest,
            "href": href,
        })

    # Majority year per month group for typo healing
    group_counts: Dict[int, Counter] = {}
    for it in raw_items:
        mg = int(it["month_group"])  # type: ignore[arg-type]
        group_counts.setdefault(mg, Counter())[int(it["slug_year"] or it["year"])] += 1  # type: ignore[arg-type]
    majority_year = {mg: cnt.most_common(1)[0][0] for mg, cnt in group_counts.items() if cnt}

    products_by_url = fetch_kakumei_kan_products_by_url()
    has_store_products = bool(products_by_url)
    listed_urls = {normalize_kakumei_kan_url(str(it["href"])) for it in raw_items}
    results: List[Dict[str, str]] = []
    for it in raw_items:
        year = int(it["year"])  # type: ignore[arg-type]
        slug_year = it["slug_year"]
        maj = majority_year.get(int(it["month_group"]))  # type: ignore[arg-type]
        if slug_year and year == int(slug_year) + 1:
            year = int(slug_year)
        elif maj and year == maj + 1:
            year = maj

        month = int(it["month"])  # type: ignore[arg-type]
        day = int(it["day"])  # type: ignore[arg-type]
        start_date = fmt_ymd(year, month, day)
        end_date = fmt_ymd(year, month, int(it["end_day"])) if it["end_day"] else start_date  # type: ignore[arg-type]
        effective_href = str(it["href"])
        href_key = normalize_kakumei_kan_url(effective_href)
        product = products_by_url.get(href_key)

        if (
            not product
            and has_store_products
            and start_date >= today
            and re.match(r"^https://(?:www\.)?kakumeikan\.fi/tuote/", effective_href, re.I)
        ):
            probe = probe_url_no_redirect(effective_href)
            if probe is not None:
                code, location = probe
                if code in (404, 410):
                    continue
                if 300 <= code < 400 and location:
                    target_key = normalize_kakumei_kan_url(location)
                    if target_key != href_key:
                        if target_key in listed_urls or "/tuote/" not in target_key:
                            continue
                        if target_key in products_by_url:
                            product = products_by_url[target_key]
                            effective_href = str(product.get("permalink") or location)
                            listed_urls.add(target_key)
                            redirected_date = extract_kakumei_kan_date(product)
                            if redirected_date:
                                start_date = redirected_date
                                end_date = redirected_date

        rest = str(it["rest"])
        if re.search(r"sold\s*out|loppuunmyyty", rest, re.I):
            status = "sold_out"
        elif re.search(r"\bfull\b|täynnä", rest, re.I):
            status = "full"
        elif re.search(r"cancel|peruttu", rest, re.I):
            status = "cancelled"
        else:
            status = "open"

        if product and status == "open":
            prod_name = clean_text(strip_html(str(product.get("name") or "")))
            if re.search(r"cancel|peruttu", prod_name, re.I):
                status = "cancelled"
            elif re.search(r"sold\s*out|loppuunmyyty", prod_name, re.I) or product.get("is_in_stock") is False:
                status = "sold_out"
            elif re.search(r"\bfull\b|täynnä", prod_name, re.I):
                status = "full"

        title = clean_text(
            re.sub(
                r"\(\s*(?:full|täynnä)\s*\)",
                "",
                re.sub(r"\b(?:SOLD\s*OUT|LOPPUUNMYYTY|CANCELLED|CANCELED|PERUTTU)\b", "", rest, flags=re.I),
                flags=re.I,
            )
        )
        is_open_play = bool(re.search(r"\bjam\b|jamit|pikkujoulujamit|kirppis|\bpractice\b", title, re.I) and not re.search(r"workshop", title, re.I))
        beginner = bool(
            re.search(r"alkeis|beginner|open level|all levels|intro", title, re.I)
            and not re.search(r"intermediate|advanced|suspension", title, re.I)
        )

        start_time, end_time = extract_kakumei_kan_times(product)

        results.append({
            "event_id": f"kakumeikan-{start_date}-{slugify(title)[:42]}",
            "city": DEFAULT_CITY,
            "org": "kakumei_kan",
            "org_name": "Kakumei Kan",
            "title": title,
            "type": "open_play" if is_open_play else "class",
            "beginner_friendly": "TRUE" if beginner else "FALSE",
            "start_date": start_date,
            "end_date": end_date,
            "start_time": start_time,
            "end_time": end_time,
            "location": "Hakaniemi",
            "status": status,
            "price": "",
            "notes": "",
            "url": sanitize_url(effective_href) or SOURCES["KAKUMEI_KAN"],
            "source_url": SOURCES["KAKUMEI_KAN"],
            "last_seen": today,
        })

    return results


# 3. Helsinki Shibari Workshops
def scrape_hs_workshops(today: str) -> List[Dict[str, str]]:
    html_src = fetch_text(SOURCES["HS_WORKSHOPS"])
    blocks = extract_squarespace_text_blocks(html_src)

    best_block: Optional[str] = None
    best_year = 0
    for blk in blocks:
        m = re.search(r"(?:Fall|Autumn|Spring|Summer|Winter)\s+(20\d{2})", blk, re.I)
        if m and re.search(r"\b(?:January|February|March|April|May|June|July|August|September|October|November|December)\b", blk, re.I):
            y = int(m.group(1))
            if y >= best_year:
                best_year = y
                best_block = blk
    if not best_block:
        raise RuntimeError("Could not locate seasonal workshop block on helsinkishibari.com/workshops")

    results: List[Dict[str, str]] = []
    for p_html in re.findall(r"<p[^>]*>[\s\S]*?</p>", best_block, re.I):
        plain = clean_text(strip_html(p_html))
        if not plain:
            continue

        m_key = re.sub(r"[^a-zäö]", "", plain.lower())
        if m_key in MONTHS and len(plain.split()) <= 2:
            continue

        range_m = re.match(r"^(\d{1,2})\.\s*[-–]\s*(\d{1,2})\.(\d{1,2})\.(20\d{2})?\s+(.+)$", plain)
        single_m = re.match(r"^(\d{1,2})\.(\d{1,2})\.(20\d{2})?\s+(.+)$", plain)
        end_day: Optional[int] = None
        if range_m:
            day, end_day, month = int(range_m.group(1)), int(range_m.group(2)), int(range_m.group(3))
            year = int(range_m.group(4)) if range_m.group(4) else best_year
            rest = range_m.group(5)
        elif single_m:
            day, month = int(single_m.group(1)), int(single_m.group(2))
            year = int(single_m.group(3)) if single_m.group(3) else best_year
            rest = single_m.group(4)
        else:
            continue

        if not (1 <= month <= 12 and 1 <= day <= 31):
            continue
        start_date = fmt_ymd(year, month, day)
        end_date = fmt_ymd(year, month, end_day) if end_day else start_date

        status = "open"
        notes: List[str] = []
        if re.search(r"cancel|peruttu", rest, re.I):
            status = "cancelled"
            pm = re.search(r"postponed[^)]*", rest, re.I)
            if pm:
                notes.append(clean_text(pm.group(0)))
        elif re.search(r"sold\s*out|loppuunmyyty", rest, re.I):
            status = "sold_out"
        elif re.search(r"\bfull\b|waiting\s*list|täynnä", rest, re.I):
            status = "full"
            if re.search(r"waiting\s*list", rest, re.I):
                notes.append("Waiting list available.")

        title = clean_text(
            re.sub(
                r"\b(?:CANCELLED|CANCELED)\b\s*(?:\([^)]*\))?",
                "",
                re.sub(r"\(\s*(?:FULL|CANCELLED|CANCELED|SOLD\s*OUT)[^)]*\)", "", rest, flags=re.I),
                flags=re.I,
            )
        )
        link_m = re.search(r'<a[^>]+href="([^"]+)"', p_html, re.I)
        url = sanitize_url(urllib.parse.urljoin(SOURCES["HS_WORKSHOPS"], link_m.group(1))) if link_m else ""
        if not url:
            url = SOURCES["HS_WORKSHOPS"]

        beginner = bool(
            re.search(r"alkeet|beginner|intro|selftying|self-tie", title, re.I)
            and not re.search(r"suspension|jatkokurssi|intermediate", title, re.I)
        )

        results.append({
            "event_id": f"hs-ws-{start_date}-{slugify(title)[:40]}",
            "city": DEFAULT_CITY,
            "org": "helsinki_shibari",
            "org_name": "Helsinki Shibari",
            "title": title,
            "type": "class",
            "beginner_friendly": "TRUE" if beginner else "FALSE",
            "start_date": start_date,
            "end_date": end_date,
            "start_time": "",
            "end_time": "",
            "location": "Eskus, Suvilahti",
            "status": status,
            "price": "",
            "notes": " ".join(notes),
            "url": url,
            "source_url": SOURCES["HS_WORKSHOPS"],
            "last_seen": today,
        })

    return results


# 4. Helsinki Shibari Peer Rope & Play Night (published dates & themes ONLY!)
def scrape_hs_peer_rope(today: str) -> List[Dict[str, str]]:
    html_src = fetch_text(SOURCES["HS_PEER_ROPE"])
    blocks = extract_squarespace_text_blocks(html_src)

    program_block: Optional[str] = None
    program_year = 0
    for blk in blocks:
        m = re.search(r"Program\s+(20\d{2})", blk, re.I)
        if m:
            y = int(m.group(1))
            if y >= program_year:
                program_year = y
                program_block = blk

    if not program_block:
        return []

    tokens = re.findall(r"<(?:h3|p)[^>]*>[\s\S]*?</(?:h3|p)>", program_block, re.I)
    results: List[Dict[str, str]] = []
    pending: Optional[Dict[str, object]] = None

    def flush():
        nonlocal pending
        if not pending:
            return
        full_notes = clean_text(" ".join(pending["notes"]))  # type: ignore[arg-type]
        raw_title = str(pending["title"])
        combined = f"{raw_title} {full_notes}"
        is_play_night = bool(re.search(r"play\s*night|not recommended for.*beginner", combined, re.I))
        title = re.sub(r"\s*\(NEW!\)\s*$", "", raw_title, flags=re.I).strip()
        display_title = title if re.search(r"play\s*night|peer\s*rope", title, re.I) else f"Peer Rope — {title}"
        s_date = str(pending["start_date"])
        results.append({
            "event_id": f"hs-pr-{s_date}-{slugify(title)[:36]}",
            "city": DEFAULT_CITY,
            "org": "helsinki_shibari",
            "org_name": "Helsinki Shibari",
            "title": display_title,
            "type": "open_play",
            "beginner_friendly": "FALSE" if is_play_night else "TRUE",
            "start_date": s_date,
            "end_date": s_date,
            "start_time": "19:00",
            "end_time": "23:00",
            "location": "Eskus, Suvilahti",
            "status": "cancelled" if re.search(r"cancel|peruttu", combined, re.I) else "open",
            "price": "7 €",
            "notes": truncate(full_notes, 500),
            "url": f"{SOURCES['HS_PEER_ROPE']}#program",
            "source_url": SOURCES["HS_PEER_ROPE"],
            "last_seen": today,
        })
        pending = None

    for tok in tokens:
        plain = clean_text(strip_html(tok))
        if not plain:
            continue

        is_h3 = bool(re.match(r"^<h3", tok, re.I))
        m_key = re.sub(r"[^a-zäö]", "", plain.lower())
        if is_h3 or (m_key in MONTHS and len(plain.split()) <= 2):
            flush()
            continue

        inner = re.sub(r"</?p[^>]*>", "", tok, flags=re.I)
        br_split = re.split(r"<br\s*/?>", inner, flags=re.I)
        first_line = clean_text(strip_html(br_split[0] if br_split else ""))
        date_m = re.match(r"^(\d{1,2})\.(\d{1,2})\.(20\d{2})?\s+(.+)$", first_line)

        if date_m and 1 <= int(date_m.group(2)) <= 12:
            flush()
            day, month = int(date_m.group(1)), int(date_m.group(2))
            year = int(date_m.group(3)) if date_m.group(3) else program_year
            inline_notes = [clean_text(strip_html(s)) for s in br_split[1:] if clean_text(strip_html(s))]
            pending = {
                "start_date": fmt_ymd(year, month, day),
                "title": clean_text(date_m.group(4)),
                "notes": inline_notes,
            }
        elif pending is not None:
            pending["notes"].append(plain)  # type: ignore[union-attr]

    flush()
    return results


# 5. Club More
def scrape_club_more(today: str) -> List[Dict[str, str]]:
    try:
        data = json.loads(fetch_text(SOURCES["CLUB_MORE_API"]))
        content_html = data.get("content", {}).get("rendered", "")
    except Exception:
        content_html = fetch_text(SOURCES["CLUB_MORE_PAGE"])

    year_m = re.search(r"Opetusten\s+teemat\s+(20\d{2})", strip_html(content_html), re.I)
    base_year = int(year_m.group(1)) if year_m else datetime.now(TZ_HELSINKI).year

    by_date = set()
    results: List[Dict[str, str]] = []

    for section in re.split(r"(?=<h1[^>]*>)", content_html, flags=re.I):
        h1_m = re.match(r"^<h1[^>]*>([\s\S]*?)</h1>", section, re.I)
        if not h1_m:
            continue
        h1_text = clean_text(strip_html(h1_m.group(1)))
        d_m = re.search(r"(\d{1,2})\.(\d{1,2})(?:\.(20\d{2}))?", h1_text)
        if not d_m:
            continue

        day, month = int(d_m.group(1)), int(d_m.group(2))
        year = int(d_m.group(3)) if d_m.group(3) else base_year
        if not (1 <= month <= 12 and 1 <= day <= 31):
            continue

        t_m = re.search(r"(\d{1,2})[.:](\d{2})\s*[-–]\s*(\d{1,2})[.:](\d{2})", h1_text)
        start_time = f"{int(t_m.group(1)):02d}:{t_m.group(2)}" if t_m else "17:30"
        end_time = f"{int(t_m.group(3)):02d}:{t_m.group(4)}" if t_m else "21:00"

        rest_html = re.split(r"<hr\b", section[len(h1_m.group(0)):], maxsplit=1, flags=re.I)[0]
        h2_m = re.search(r"<h2[^>]*>([\s\S]*?)</h2>", rest_html, re.I)
        theme = clean_text(strip_html(h2_m.group(1))) if h2_m else ""
        after_h2 = rest_html[h2_m.end():] if h2_m else rest_html

        note_parts = [clean_text(strip_html(x)) for x in re.findall(r"<(?:li|p)[^>]*>([\s\S]*?)</(?:li|p)>", after_h2, re.I)]
        notes_text = truncate(" ".join(p for p in note_parts if p), 500)
        price_m = re.search(r"(\d+(?:[.,]\d{1,2})?\s*€)", notes_text)
        price = clean_text(price_m.group(1)) if price_m else ""

        is_no_group = bool(re.search(r"ei\s+ryhmäopetusta", theme, re.I))
        title = f"Bondage playnight ({theme})" if (theme and is_no_group) else (f"Bondage playnight — {theme}" if theme else "Bondage playnight")
        beginner = bool(re.search(r"alkeet|ei\s+taitovaatimuksia|aloittelija|beginner", f"{theme} {notes_text}", re.I))
        start_date = fmt_ymd(year, month, day)

        by_date.add(start_date)
        results.append({
            "event_id": f"clubmore-{start_date}",
            "city": DEFAULT_CITY,
            "org": "club_more",
            "org_name": "Club More",
            "title": title,
            "type": "open_play" if is_no_group else "class",
            "beginner_friendly": "TRUE" if beginner else "FALSE",
            "start_date": start_date,
            "end_date": start_date,
            "start_time": start_time,
            "end_time": end_time,
            "location": "Vallila",
            "status": "open",
            "price": price,
            "notes": notes_text,
            "url": SOURCES["CLUB_MORE_PAGE"],
            "source_url": SOURCES["CLUB_MORE_PAGE"],
            "last_seen": today,
        })

    # Upcoming dates from /kalenteri/ not yet detailed on /bondageplaynight/
    try:
        cal_html = fetch_text(SOURCES["CLUB_MORE_CALENDAR"])
        for li in re.findall(r'<li[^>]*itemtype="http://schema\.org/Event"[^>]*>[\s\S]*?</li>', cal_html, re.I):
            nm_m = re.search(r'itemprop="name"[^>]*>([\s\S]*?)</', li, re.I)
            name = clean_text(strip_html(nm_m.group(1))) if nm_m else ""
            if not re.search(r"bondage\s*playnight", name, re.I):
                continue
            sd_m = re.search(r'itemprop="startDate"[^>]*content="([^"]+)"', li, re.I)
            if not sd_m:
                continue
            dt = datetime.fromisoformat(sd_m.group(1)).astimezone(TZ_HELSINKI)
            start_date = dt.strftime("%Y-%m-%d")
            if start_date in by_date:
                continue
            by_date.add(start_date)

            tr = re.search(r"(\d{1,2})[.:](\d{2})\s*[-–]\s*(\d{1,2})[.:](\d{2})", name)
            start_time = f"{int(tr.group(1)):02d}:{tr.group(2)}" if tr else dt.strftime("%H:%M")
            end_time = f"{int(tr.group(3)):02d}:{tr.group(4)}" if tr else "21:00"

            results.append({
                "event_id": f"clubmore-{start_date}",
                "city": DEFAULT_CITY,
                "org": "club_more",
                "org_name": "Club More",
                "title": "Bondage playnight",
                "type": "open_play",
                "beginner_friendly": "FALSE",
                "start_date": start_date,
                "end_date": start_date,
                "start_time": start_time,
                "end_time": end_time,
                "location": "Vallila",
                "status": "open",
                "price": "10 €",
                "notes": "Check club-more.com/bondageplaynight/ for monthly teaching themes.",
                "url": SOURCES["CLUB_MORE_PAGE"],
                "source_url": SOURCES["CLUB_MORE_CALENDAR"],
                "last_seen": today,
            })
    except Exception as exc:
        print(f"[WARN] Club More /kalenteri/ skipped: {exc}", file=sys.stderr)

    return results


def main() -> int:
    today = datetime.now(timezone.utc).astimezone(TZ_HELSINKI).strftime("%Y-%m-%d")
    scrapers = [
        ("ClubX Biletti", scrape_clubx),
        ("Kakumei Kan", scrape_kakumei_kan),
        ("Helsinki Shibari Workshops", scrape_hs_workshops),
        ("Helsinki Shibari Peer Rope", scrape_hs_peer_rope),
        ("Club More", scrape_club_more),
    ]

    all_rows: List[Dict[str, str]] = []
    for label, fn in scrapers:
        try:
            items = fn(today)
            print(f"[OK] {label}: {len(items)} events")
            all_rows.extend(items)
        except Exception as exc:
            print(f"[ERROR] {label}: {exc}", file=sys.stderr)

    # Deduplicate by event_id
    deduped = {row["event_id"]: row for row in all_rows}
    rows = sorted(
        deduped.values(),
        key=lambda r: (r["start_date"], r["start_time"] or "99:99", r["title"].lower()),
    )

    csv_path = ROOT_DIR / "data" / "published_snapshot.csv"
    csv_path.parent.mkdir(parents=True, exist_ok=True)
    with csv_path.open("w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=COLUMNS)
        writer.writeheader()
        writer.writerows(rows)
    print(f"Wrote {len(rows)} total scraped rows -> {csv_path}")

    payload = write_outputs(rows, keep_past=False)
    print(f"Built {payload['count']} events -> site/data/events.json & site/events.ics")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
