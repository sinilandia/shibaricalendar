#!/usr/bin/env python3
"""
Local / fallback Python scraper mirroring apps-script/Code.gs rules exactly.
Zero third-party dependencies — stdlib only.

Fetches live Helsinki, Tampere, and Turku shibari pages, writes data/published_snapshot.csv,
and calls build_from_csv.write_outputs() to generate site/data/events.json and site/events.ics.
"""

from __future__ import annotations

import csv
import html as html_lib
import json
import re
import ssl
import subprocess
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
    "RIHMOS": "https://www.rihmos.fi/",
    "RIHMOS_CALENDAR": "https://www.rihmos.fi/#kalenteri",
    "UNISEX_API": "https://www.unisex.fi/wp-json/tribe/events/v1/events",
    "UNISEX_PAGE": "https://www.unisex.fi/tapahtumakalenteri/",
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
    try:
        with urllib.request.urlopen(req, timeout=25) as resp:
            return resp.read().decode("utf-8", errors="replace")
    except urllib.error.URLError as exc:
        # macOS system Python 3.9 links LibreSSL 2.8.3 (no TLS 1.3); fall back to curl if needed.
        if isinstance(exc.reason, ssl.SSLError) and "TLSV1_ALERT_PROTOCOL_VERSION" in str(exc.reason):
            proc = subprocess.run(
                ["curl", "-sSL", "--fail", "--max-time", "25", "-A", USER_AGENT, url],
                capture_output=True,
                check=True,
            )
            return proc.stdout.decode("utf-8", errors="replace")
        raise


def strip_html(raw: str) -> str:
    s = re.sub(r"<script[\s\S]*?</script>", " ", raw or "", flags=re.I)
    s = re.sub(r"<style[\s\S]*?</style>", " ", s, flags=re.I)
    s = re.sub(r"<br\s*/?>", " ", s, flags=re.I)
    s = re.sub(r"</(p|li|div|h[1-6])>", " ", s, flags=re.I)
    s = re.sub(r"<[^>]+>", " ", s)
    return html_lib.unescape(s)


def clean_text(s: str) -> str:
    return re.sub(r"\s+", " ", s or "").strip()


def clean_multiline(s: str) -> str:
    text = (s or "").replace("\r\n", "\n").replace("\r", "\n")
    lines = [re.sub(r"[ \t]+", " ", ln).strip() for ln in text.split("\n")]
    joined = "\n".join(lines)
    joined = re.sub(r"\n{3,}", "\n\n", joined)
    return joined.strip()


def truncate(s: str, max_len: int = 1500) -> str:
    c = clean_text(s)
    if len(c) <= max_len:
        return c
    cut = c[: max_len - 1]
    if " " in cut:
        cut = cut.rsplit(" ", 1)[0]
    return cut + "…"


def truncate_multiline(s: str, max_len: int = 1500) -> str:
    c = clean_multiline(s)
    if len(c) <= max_len:
        return c
    cut = c[: max_len - 1]
    cut = re.sub(r"\s+\S*$", "", cut).rstrip()
    return cut + "…"


def html_to_readable_text(raw: str) -> str:
    s = re.sub(r"<script[\s\S]*?</script>", " ", raw or "", flags=re.I)
    s = re.sub(r"<style[\s\S]*?</style>", " ", s, flags=re.I)
    s = re.sub(r"<br\s*/?>", "\n", s, flags=re.I)
    s = re.sub(r'<span[^>]*class="p"[^>]*>', "\n\n", s, flags=re.I)
    s = re.sub(r"</(?:p|div|h[1-6]|blockquote)>", "\n\n", s, flags=re.I)
    s = re.sub(r"</li>", "\n", s, flags=re.I)
    s = re.sub(r"<li[^>]*>", "\n", s, flags=re.I)
    s = re.sub(r"</(?:td|th)>", " ", s, flags=re.I)
    s = re.sub(r"<[^>]+>", "", s)
    return clean_multiline(html_lib.unescape(s))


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
        raw_info = str(info_obj.get("fi") or info_obj.get("en") or "")
        plain_info = clean_text(strip_html(raw_info))
        readable_info = html_to_readable_text(raw_info)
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
        zip_city = " ".join(p for p in (clean_text(str(ev.get("venue_zip") or "")), clean_text(str(ev.get("venue_city") or ""))) if p)
        venue_parts = [
            clean_text(str(ev.get("venue_name") or "")),
            clean_text(str(ev.get("venue_address") or "")),
            zip_city,
        ]
        venue_location = ", ".join(p for p in venue_parts if p) or "ClubX, Mäkelänkatu 54A 203, 00510 Helsinki"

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
            "location": venue_location,
            "status": "sold_out" if ev.get("soldOut") is True else "open",
            "price": price,
            "notes": truncate_multiline(readable_info, 1500),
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


def _format_minor_price(raw_amount: object, minor_unit: int) -> str:
    try:
        num = float(str(raw_amount))
    except (TypeError, ValueError):
        return ""
    if num <= 0:
        return ""
    val = num / (10 ** minor_unit)
    return str(int(round(val))) if val.is_integer() else f"{val:.2f}".replace(".", ",")


def extract_kakumei_kan_price(product: Optional[dict]) -> str:
    if not product or not isinstance(product.get("prices"), dict):
        return ""
    prices = product["prices"]
    raw_minor = prices.get("currency_minor_unit")
    minor = int(raw_minor) if raw_minor is not None else 2
    pr = prices.get("price_range")
    if isinstance(pr, dict) and pr.get("min_amount") is not None and pr.get("max_amount") is not None:
        lo = _format_minor_price(pr["min_amount"], minor)
        hi = _format_minor_price(pr["max_amount"], minor)
        if lo and hi and lo != hi:
            return f"{lo}–{hi} €"
        if lo:
            return f"{lo} €"
    single = _format_minor_price(prices.get("price"), minor)
    return f"{single} €" if single else ""


def extract_kakumei_kan_notes(product: Optional[dict]) -> str:
    if not product:
        return ""
    raw = str(product.get("description") or product.get("short_description") or "")
    if not raw:
        return ""
    return truncate_multiline(html_to_readable_text(raw), 1500)


def extract_kakumei_kan_location(product: Optional[dict]) -> str:
    if product:
        text = clean_text(strip_html(str(product.get("description") or product.get("short_description") or "")))
        m = re.search(r"\b([A-ZÄÖÅ][a-zäöå]+(?:katu|tie|kuja|ranta|polku|linja)\s+\d+[A-Za-z0-9/]*)", text)
        if m:
            return clean_text(m.group(1))
    return "Saariniemenkatu 3"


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
            "location": extract_kakumei_kan_location(product),
            "status": status,
            "price": extract_kakumei_kan_price(product),
            "notes": extract_kakumei_kan_notes(product),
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
            "location": "Eskus, Kaasutehtaankatu 1/33",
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
        full_notes = clean_multiline("\n\n".join(pending["notes"]))  # type: ignore[arg-type]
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
            "location": "Eskus, Kaasutehtaankatu 1/33",
            "status": "cancelled" if re.search(r"cancel|peruttu", combined, re.I) else "open",
            "price": "7 €",
            "notes": truncate_multiline(full_notes, 1500),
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
        notes_text = truncate_multiline("\n\n".join(p for p in note_parts if p), 1500)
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
                "notes": "",
                "url": SOURCES["CLUB_MORE_PAGE"],
                "source_url": SOURCES["CLUB_MORE_CALENDAR"],
                "last_seen": today,
            })
    except Exception as exc:
        print(f"[WARN] Club More /kalenteri/ skipped: {exc}", file=sys.stderr)

    return results


# 6. Unisex Tampere (The Events Calendar REST API)
def _html_to_lines_text(raw: str) -> str:
    s = re.sub(r"<script[\s\S]*?</script>", " ", raw or "", flags=re.I)
    s = re.sub(r"<style[\s\S]*?</style>", " ", s, flags=re.I)
    s = re.sub(r"<br\s*/?>|</(?:p|h[1-6]|li|div)>", "\n", s, flags=re.I)
    s = re.sub(r"<[^>]+>", " ", s)
    s = html_lib.unescape(s)
    lines = [clean_text(ln) for ln in s.splitlines()]
    return "\n".join(ln for ln in lines if ln)


def _format_unisex_price(raw_cost: str) -> str:
    c = clean_text(raw_cost)
    if not c:
        return ""
    m_range = re.match(r"^(\d+(?:[.,]\d{1,2})?)\s*€?\s*[-–—]\s*(\d+(?:[.,]\d{1,2})?)\s*€$", c)
    if m_range:
        return f"{m_range.group(1)}–{m_range.group(2)} €"
    m_single = re.match(r"^(\d+(?:[.,]\d{1,2})?)\s*€$", c)
    if m_single:
        return f"{m_single.group(1)} €"
    return c


def _extract_unisex_theme(raw_title: str, desc_lines_text: str) -> str:
    # Pattern 1: "Opetusteemana: X." or "Opetusteemana X."
    m = re.search(r"Opetusteemana:?\s*([^.\n]+?)(?:\.|\s+Sidontakellarissa|$)", desc_lines_text, re.I)
    if m:
        theme = m.group(1).strip(" :-–—")
        if len(theme) > 70:
            short = re.split(r"\s*[–—:]\s*|\s*-\s+", theme, maxsplit=1)[0].strip()
            if 4 <= len(short) <= 70:
                theme = short
        return theme

    # Pattern 2: "Sidonnan workshop 25.1. klo 10:00–13:00 – Suspension perusteet"
    m = re.search(
        r"Sidonnan\s+workshop[^\n]{0,60}?klo\.?\s*\d{1,2}[:.]\d{2}\s*[-–—]\s*\d{1,2}[:.]\d{2}\s*[–—-]\s*([^\n]+)",
        desc_lines_text,
        re.I,
    )
    if not m:
        m = re.search(r"Sidonnan\s+workshop[^\n]{0,40}?\s+[–—-]\s+([^\n]+)", desc_lines_text, re.I)
    if m:
        theme = m.group(1).strip(" :-–—")
        if len(theme) > 80:
            theme = re.split(r"(?<=[.!?])\s+", theme, maxsplit=1)[0].strip()
        return theme
    return ""


def scrape_unisex_tampere(today: str) -> List[Dict[str, str]]:
    month_start = f"{today[:7]}-01"
    rope_kw_re = re.compile(r"shibari|kinbaku|kinkabu|k[oö]ysi|sidon|sitomis|bondage|rope", re.I)
    title_fallback_re = re.compile(
        r"shibari|kinbaku|sidontakellari|sidonnan\s+workshop|k[oö]ysisidon|k[oö]ysikellari|"
        r"k[oö]ysity[oö]paja|k[oö]ysiworkshop|k[oö]ysipikadeitit|k[oö]ysitreffit",
        re.I,
    )

    raw_events: List[dict] = []
    page = 1
    max_pages = 10
    while page <= max_pages:
        url = f"{SOURCES['UNISEX_API']}?per_page=50&start_date={month_start}&page={page}"
        try:
            data = json.loads(fetch_text(url))
        except urllib.error.HTTPError as exc:
            if exc.code == 404:
                break
            raise
        if not isinstance(data, dict):
            break
        evs = data.get("events") or []
        if not evs:
            break
        raw_events.extend(evs)
        total_pages = int(data.get("total_pages") or 1)
        if page >= total_pages:
            break
        page += 1

    results: List[Dict[str, str]] = []
    for ev in raw_events:
        if not isinstance(ev, dict):
            continue
        raw_title = clean_text(html_lib.unescape(str(ev.get("title") or "")))
        if not raw_title:
            continue

        cat_slugs = {
            str(c.get("slug") or "").lower()
            for c in (ev.get("categories") or [])
            if isinstance(c, dict)
        }
        tag_slugs = [
            str(t.get("slug") or "").lower()
            for t in (ev.get("tags") or [])
            if isinstance(t, dict)
        ]

        raw_desc = str(ev.get("description") or "")
        desc_lines_text = _html_to_lines_text(raw_desc)
        desc_plain = clean_text(desc_lines_text)
        desc_readable = html_to_readable_text(raw_desc)

        haystack = f"{raw_title} {' '.join(tag_slugs)} {desc_plain}"
        in_rope_cat = "koysisidontaa" in cat_slugs and bool(rope_kw_re.search(haystack))
        in_title_fallback = bool(title_fallback_re.search(raw_title))
        if not (in_rope_cat or in_title_fallback):
            continue

        title = raw_title
        if re.match(r"^(?:Sidontakellari|Sidonnan\s+workshop)$", raw_title, re.I):
            theme = _extract_unisex_theme(raw_title, desc_lines_text)
            if theme and theme.lower() not in raw_title.lower():
                title = f"{raw_title} — {theme}"

        sd_raw = str(ev.get("start_date") or "")
        if len(sd_raw) < 10:
            continue
        ed_raw = str(ev.get("end_date") or sd_raw)
        start_date = sd_raw[:10]
        end_date = ed_raw[:10] if len(ed_raw) >= 10 else start_date

        all_day = bool(ev.get("all_day"))
        start_time = sd_raw[11:16] if (not all_day and len(sd_raw) >= 16) else ""
        end_time = ed_raw[11:16] if (not all_day and len(ed_raw) >= 16) else ""

        is_open_play = bool(
            re.search(r"pikadeitit|treffit|\bjam\b|jamit|vapaa\s+sidonta|rope\s+friday|open\s+play", title, re.I)
        )
        ev_type = "open_play" if is_open_play else "class"

        beginner = bool(
            re.search(
                r"alkeet|alkeiskurssi|minialkeet|aloittelija|beginner|perusteet|"
                r"matalan\s+kynnyksen|bedroom\s+bondage|intiimin\s+sidonnan",
                f"{title} {desc_plain}",
                re.I,
            )
            and not re.search(r"jatko|semenawa|vain\s+kokeneille|advanced", title, re.I)
        )

        ev_status_raw = str(ev.get("event_status") or "").lower()
        if ev_status_raw == "canceled" or re.search(r"\b(?:cancelled|canceled|peruttu)\b", title, re.I):
            status = "cancelled"
        elif re.search(r"sold\s*out|loppuunmyyty", title, re.I):
            status = "sold_out"
        elif re.search(r"\bfull\b|täynnä", title, re.I):
            status = "full"
        else:
            status = "open"

        venue = ev.get("venue") if isinstance(ev.get("venue"), dict) else {}
        city = clean_text(str(venue.get("city") or "")) or "Tampere"
        loc_parts = [clean_text(str(venue.get("venue") or "")), clean_text(str(venue.get("address") or ""))]
        location = ", ".join(p for p in loc_parts if p) or "Unisex, Rautatienkatu 22"

        results.append({
            "event_id": f"unisex-{ev.get('id') or slugify(f'{start_date}-{title}')}",
            "city": city,
            "org": "unisex_tampere",
            "org_name": "Unisex Tampere",
            "title": title,
            "type": ev_type,
            "beginner_friendly": "TRUE" if beginner else "FALSE",
            "start_date": start_date,
            "end_date": end_date,
            "start_time": start_time,
            "end_time": end_time,
            "location": location,
            "status": status,
            "price": _format_unisex_price(str(ev.get("cost") or "")),
            "notes": truncate_multiline(desc_readable, 1500),
            "url": sanitize_url(str(ev.get("url") or "")) or SOURCES["UNISEX_PAGE"],
            "source_url": SOURCES["UNISEX_PAGE"],
            "last_seen": today,
        })

    return results


# 7. Rihmos (Tampere + visiting-city blocks like "RIKU GOES TURKU")
FI_WEEKDAYS = {"ma": 0, "ti": 1, "ke": 2, "to": 3, "pe": 4, "la": 5, "su": 6}


def _rihmos_norm_year(yr_str: str) -> int:
    y = int(yr_str)
    return 2000 + y if y < 100 else y


def _rihmos_extract_time(text: str) -> tuple[str, str]:
    # Strip "(ovet auki ...)" parentheticals so door-open times never override start/end
    cleaned = re.sub(r"\([^)]*ovet\s+auki[^)]*\)", " ", text, flags=re.I)
    m_range = re.search(
        r"(?:klo\.?\s*)?(\d{1,2})(?:[:.](\d{2}))?\s*[-–—]\s*(\d{1,2})(?:[:.](\d{2}))?",
        cleaned,
        re.I,
    )
    if m_range:
        sh, sm = int(m_range.group(1)), int(m_range.group(2) or 0)
        eh, em = int(m_range.group(3)), int(m_range.group(4) or 0)
        if 0 <= sh <= 23 and 0 <= sm <= 59 and 0 <= eh <= 23 and 0 <= em <= 59:
            return (f"{sh:02d}:{sm:02d}", f"{eh:02d}:{em:02d}")
    m_open = re.search(r"klo\.?\s*(\d{1,2})(?:[:.](\d{2}))?\s*→", cleaned, re.I)
    if m_open:
        sh, sm = int(m_open.group(1)), int(m_open.group(2) or 0)
        if 0 <= sh <= 23 and 0 <= sm <= 59:
            return (f"{sh:02d}:{sm:02d}", "")
    return ("", "")


def _rihmos_extract_price(anchor_text: str) -> str:
    if not anchor_text:
        return ""
    sliding = re.findall(r"→\s*(\d+(?:[.,]\d{1,2})?)\s*€", anchor_text)
    if len(sliding) >= 2:
        nums = sorted({float(x.replace(",", ".")) for x in sliding})
        lo = str(int(nums[0])) if nums[0].is_integer() else f"{nums[0]:.2f}".replace(".", ",")
        hi = str(int(nums[-1])) if nums[-1].is_integer() else f"{nums[-1]:.2f}".replace(".", ",")
        return f"{lo}–{hi} €" if lo != hi else f"{lo} €"

    # Match pair/participant pricing cleanly
    m_pair = re.search(r"(\d+(?:[.,]\d{1,2})?)\s*€\s*/\s*(?:osallistuja|hlö)[^•|\n]{0,30}?(\d+(?:[.,]\d{1,2})?)\s*€\s*/\s*pari", anchor_text, re.I)
    if m_pair:
        return f"{m_pair.group(1)} € / {m_pair.group(2)} € (pari)"

    m_unit = re.search(r"(\d+(?:[.,]\d{1,2})?)\s*€\s*/\s*(pari|osallistuja|hlö)", anchor_text, re.I)
    if m_unit:
        val, unit = m_unit.group(1), m_unit.group(2).lower()
        return f"{val} € / pari" if unit == "pari" else f"{val} €"

    m_any = re.search(r"(\d+(?:[.,]\d{1,2})?)\s*€", anchor_text)
    return f"{m_any.group(1)} €" if m_any else ""


def _rihmos_infer_year_and_heal_date(
    wd_str: str,
    day: int,
    month: int,
    explicit_year: Optional[str],
    current_year: int,
    current_month: Optional[int],
    anchor_text: str,
) -> tuple[int, int, int]:
    if explicit_year:
        year = _rihmos_norm_year(explicit_year)
    else:
        m_ay = re.search(rf"\b{day}\.{month}\.(\d{{2,4}})\b", anchor_text)
        if m_ay:
            year = _rihmos_norm_year(m_ay.group(1))
        else:
            year = current_year + 1 if (current_month and month < current_month) else current_year

    target_wd = FI_WEEKDAYS.get(wd_str.lower())
    if target_wd is not None:
        try:
            actual_wd = date(year, month, day).weekday()
        except ValueError:
            actual_wd = -1
        if actual_wd != target_wd and anchor_text:
            for am in re.finditer(rf"\b{re.escape(wd_str)}\s+(\d{{1,2}})\.(\d{{1,2}})\.(?:(\d{{2,4}}))?", anchor_text, re.I):
                cd, cm = int(am.group(1)), int(am.group(2))
                cy = _rihmos_norm_year(am.group(3)) if am.group(3) else year
                try:
                    if date(cy, cm, cd).weekday() == target_wd:
                        return (cy, cm, cd)
                except ValueError:
                    continue
    return (year, month, day)


def _rihmos_status(text: str) -> str:
    if re.search(r"peruttu|cancel(?:led|ed)?", text, re.I):
        return "cancelled"
    if re.search(r"loppuunmyyty|sold\s*out", text, re.I):
        return "sold_out"
    if re.search(r"\btäynnä\b|\bfull\b", text, re.I):
        return "full"
    return "open"


def _rihmos_build_event(
    today: str,
    start_date: str,
    start_time: str,
    end_time: str,
    title: str,
    raw_title: str,
    city: str,
    location: str,
    anchor_id: str,
    anchor_text: str,
    inline_notes: List[str],
    status_text: str,
) -> Dict[str, str]:
    is_open_play = bool(re.search(r"\bjam\b|jamit|bileet", raw_title, re.I))
    beginner = bool(
        re.search(r"alkeis|alkeet|matalan\s+kynnyksen|jamit|\bjam\b|makuuhuone", raw_title, re.I)
        and not re.search(r"vain\s+kokeneille|advanced", raw_title, re.I)
    )
    cleaned_anchor = clean_multiline(anchor_text) if anchor_text else ""
    anchor_lower = clean_text(cleaned_anchor).lower()
    raw_title_clean = clean_text(raw_title)
    notes_parts: List[str] = []
    seen_notes: set[str] = set()
    for n in inline_notes:
        cleaned_n = clean_text(n)
        if raw_title_clean:
            cleaned_n = clean_text(
                re.sub(rf"^{re.escape(raw_title_clean)}\s*[—–:\-]?\s*", "", cleaned_n, flags=re.I)
            )
        if not cleaned_n:
            continue
        key = cleaned_n.lower()
        if key in anchor_lower or key in seen_notes:
            continue
        seen_notes.add(key)
        notes_parts.append(cleaned_n)
    if cleaned_anchor:
        notes_parts.append(cleaned_anchor)
    url = f"{SOURCES['RIHMOS']}#{anchor_id}" if anchor_id else SOURCES["RIHMOS_CALENDAR"]

    return {
        "event_id": f"rihmos-{start_date}-{slugify(title)[:40]}",
        "city": city,
        "org": "rihmos",
        "org_name": "Rihmos",
        "title": clean_text(title),
        "type": "open_play" if is_open_play else "class",
        "beginner_friendly": "TRUE" if beginner else "FALSE",
        "start_date": start_date,
        "end_date": start_date,
        "start_time": start_time,
        "end_time": end_time,
        "location": location,
        "status": _rihmos_status(status_text),
        "price": _rihmos_extract_price(anchor_text),
        "notes": truncate_multiline("\n\n".join(notes_parts), 1500),
        "url": sanitize_url(url) or SOURCES["RIHMOS_CALENDAR"],
        "source_url": SOURCES["RIHMOS_CALENDAR"],
        "last_seen": today,
    }


def scrape_rihmos(today: str) -> List[Dict[str, str]]:
    html_src = fetch_text(SOURCES["RIHMOS"])

    # Pre-index in-page anchor sections (lowercased keys)
    anchors: Dict[str, str] = {}
    for am in re.finditer(
        r'<div[^>]+data-scroll-id="([^"]+)"[^>]*>([\s\S]*?)(?=<div[^>]+data-scroll-id=|<hr\b)',
        html_src,
        re.I,
    ):
        aid = am.group(1).strip().lower()
        body_text = html_to_readable_text(am.group(2))
        if aid and body_text:
            anchors[aid] = body_text

    cal_m = re.search(
        r'<div[^>]+data-scroll-id="kalenteri"[\s\S]*?(?=<div[^>]+data-scroll-id="ilmo")',
        html_src,
        re.I,
    )
    if not cal_m:
        raise RuntimeError("Could not locate #kalenteri section on rihmos.fi")

    cal_html = cal_m.group(0)
    today_y, today_m = int(today[:4]), int(today[5:7])
    current_month: Optional[int] = None
    current_year: Optional[int] = None
    visit_city: Optional[str] = None
    visit_prefix = ""
    visit_location = ""
    visit_pending_loc_indices: List[int] = []

    results: List[Dict[str, str]] = []
    container_parts = re.split(r'(?=<div[^>]+class="container-component[^"]*")', cal_html, flags=re.I)

    for chunk in container_parts:
        cm = re.match(r'^<div[^>]+class="([^"]*container-component[^"]*)"', chunk, re.I)
        if not cm:
            continue
        cls = cm.group(1)
        if "style-7" not in cls:
            visit_city = None
            visit_prefix = ""
            visit_location = ""
            visit_pending_loc_indices.clear()

        for pm in re.finditer(r'<p[^>]*class="([^"]*)"[^>]*>([\s\S]*?)</p>', chunk, re.I):
            p_cls, p_inner = pm.group(1), pm.group(2)

            if "style-16" in p_cls:
                plain_p = clean_text(strip_html(p_inner))
                gm = re.search(r"RIKU\s+GOES\s+([A-ZÄÖÅa-zäöå]+)", plain_p, re.I)
                if gm:
                    visit_city = gm.group(1).capitalize()
                    visit_prefix = f"Riku goes {visit_city}"
                    visit_location = ""
                    visit_pending_loc_indices.clear()
                continue

            if "style-2" in p_cls:
                plain_p = clean_text(strip_html(p_inner))
                first_word = re.sub(r"[^a-zäö]", "", plain_p.split()[0].lower()) if plain_p else ""
                if first_word in MONTHS:
                    new_m = MONTHS[first_word]
                    if current_year is None:
                        if new_m < today_m - 2:
                            current_year = today_y + 1
                        elif new_m > today_m + 9:
                            current_year = today_y - 1
                        else:
                            current_year = today_y
                    elif current_month is not None and new_m < current_month:
                        current_year += 1
                    current_month = new_m
                    visit_city = None
                    visit_prefix = ""
                    visit_location = ""
                    visit_pending_loc_indices.clear()
                continue

            if "style-4" not in p_cls:
                continue

            # Split by <span class="p"> so nested <span> tags (e.g. colored ◆/★) never truncate a block
            p_parts = re.split(r'<span[^>]*class="p"[^>]*>', p_inner, flags=re.I)
            spans = [x for x in p_parts[1:] if clean_text(strip_html(x))] if len(p_parts) > 1 else [p_inner]

            for sp in spans:
                if visit_city:
                    # Handle visiting-city blocks where multiple items can be glued together without <span class="p">
                    sp_norm = re.sub(r"(\d{1,2}\.\d{2}|→)\s*(?=<strong><a|<a)", r"\1<SPLIT>", sp, flags=re.I)
                    sub_chunks = [x for x in sp_norm.split("<SPLIT>") if clean_text(strip_html(x))]
                    for sub in sub_chunks:
                        am = re.search(r'<a[^>]+href="#([^"]+)"[^>]*>([\s\S]*?)</a>', sub, re.I)
                        if not am:
                            continue
                        anchor_id = am.group(1).strip()
                        raw_title = clean_text(strip_html(am.group(2))).rstrip(":").strip()
                        sub_plain = clean_text(strip_html(sub.replace("<br />", " ").replace("<br>", " ")))
                        dm = re.search(r"\b(Ma|Ti|Ke|To|Pe|La|Su)\s+(\d{1,2})\.(\d{1,2})\.(?:(\d{2,4}))?", sub_plain, re.I)
                        if not dm:
                            continue
                        anchor_text = anchors.get(anchor_id.lower(), "")
                        y, m_num, d_num = _rihmos_infer_year_and_heal_date(
                            dm.group(1),
                            int(dm.group(2)),
                            int(dm.group(3)),
                            dm.group(4),
                            current_year or today_y,
                            current_month,
                            anchor_text,
                        )
                        start_date = fmt_ymd(y, m_num, d_num)
                        st, et = _rihmos_extract_time(sub_plain)

                        # Capture venue location once found in any sibling anchor for this visit
                        if not visit_location and anchor_text:
                            lm = re.search(r"([A-ZÄÖÅ][a-zäöå]+(?:katu|tie)\s+\d+(?:\s*\([^)]+\))?)", anchor_text)
                            if lm:
                                visit_location = clean_text(lm.group(1))
                                for pending_idx in visit_pending_loc_indices:
                                    results[pending_idx]["location"] = visit_location
                                visit_pending_loc_indices.clear()
                        loc = visit_location or visit_city

                        inline_notes: List[str] = []
                        em_m = re.search(r"<mark[^>]*>([\s\S]*?)</mark>", sub, re.I)
                        if em_m:
                            inline_notes.append(strip_html(em_m.group(1)))

                        full_title = f"{visit_prefix} — {raw_title}" if raw_title else visit_prefix
                        if not visit_location:
                            visit_pending_loc_indices.append(len(results))
                        results.append(
                            _rihmos_build_event(
                                today=today,
                                start_date=start_date,
                                start_time=st,
                                end_time=et,
                                title=full_title,
                                raw_title=raw_title,
                                city=visit_city,
                                location=loc,
                                anchor_id=anchor_id,
                                anchor_text=anchor_text,
                                inline_notes=inline_notes,
                                status_text=sub_plain,
                            )
                        )
                else:
                    lines = [
                        clean_text(strip_html(ln))
                        for ln in re.split(r"<br\s*/?>", sp, flags=re.I)
                    ]
                    lines = [ln for ln in lines if ln]
                    if not lines:
                        continue
                    dm = re.match(r"^(MA|TI|KE|TO|PE|LA|SU)\s+(\d{1,2})\.(\d{1,2})\.(?:(\d{2,4}))?(?:\s|$)", lines[0], re.I)
                    if not dm:
                        continue

                    am = re.search(r'<a[^>]+href="#([^"]+)"[^>]*>([\s\S]*?)</a>', sp, re.I)
                    anchor_id = am.group(1).strip() if am else ""
                    main_title = clean_text(strip_html(am.group(2))) if am else ""
                    if not main_title:
                        # Fallback to line after date without symbols
                        if len(lines) >= 2:
                            main_title = re.sub(r"^[◆◉★•\s]+", "", lines[1]).strip()
                    if not main_title:
                        continue

                    anchor_text = anchors.get(anchor_id.lower(), "")
                    y, m_num, d_num = _rihmos_infer_year_and_heal_date(
                        dm.group(1),
                        int(dm.group(2)),
                        int(dm.group(3)),
                        dm.group(4),
                        current_year or today_y,
                        current_month,
                        anchor_text,
                    )
                    start_date = fmt_ymd(y, m_num, d_num)
                    block_plain = " ".join(lines)

                    # Detect multi-workshop day (≥2 lines with ◆ and a time range)
                    sub_items: List[tuple[str, str, str]] = []
                    for ln in lines[1:]:
                        if "◆" in ln:
                            st_sub, et_sub = _rihmos_extract_time(ln)
                            if st_sub and et_sub:
                                sub_name = re.sub(r"^[◆◉★•\s]+", "", ln)
                                sub_name = re.sub(r"\s*klo\.?\s*\d{1,2}(?:[:.]\d{2})?\s*[-–—]\s*\d{1,2}(?:[:.]\d{2})?.*$", "", sub_name, flags=re.I).strip()
                                if sub_name:
                                    sub_items.append((sub_name, st_sub, et_sub))

                    inline_notes = []
                    for ln in lines[1:]:
                        if re.search(r"kuvaaminen|fasilitoija|early\s+bird", ln, re.I):
                            inline_notes.append(re.sub(r"^[◆◉★•\s]+", "", ln))

                    if len(sub_items) >= 2:
                        for sub_name, st_sub, et_sub in sub_items:
                            ev_title = f"{main_title}: {sub_name}"
                            results.append(
                                _rihmos_build_event(
                                    today=today,
                                    start_date=start_date,
                                    start_time=st_sub,
                                    end_time=et_sub,
                                    title=ev_title,
                                    raw_title=ev_title,
                                    city="Tampere",
                                    location="Rihmos, Näsilinnankatu 22 A",
                                    anchor_id=anchor_id,
                                    anchor_text=anchor_text,
                                    inline_notes=inline_notes,
                                    status_text=block_plain,
                                )
                            )
                    else:
                        st, et = _rihmos_extract_time(block_plain)
                        results.append(
                            _rihmos_build_event(
                                today=today,
                                start_date=start_date,
                                start_time=st,
                                end_time=et,
                                title=main_title,
                                raw_title=main_title,
                                city="Tampere",
                                location="Rihmos, Näsilinnankatu 22 A",
                                anchor_id=anchor_id,
                                anchor_text=anchor_text,
                                inline_notes=inline_notes,
                                status_text=block_plain,
                            )
                        )

    return results


def main() -> int:
    today = datetime.now(timezone.utc).astimezone(TZ_HELSINKI).strftime("%Y-%m-%d")
    scrapers = [
        ("ClubX Biletti", scrape_clubx),
        ("Kakumei Kan", scrape_kakumei_kan),
        ("Helsinki Shibari Workshops", scrape_hs_workshops),
        ("Helsinki Shibari Peer Rope", scrape_hs_peer_rope),
        ("Club More", scrape_club_more),
        ("Rihmos", scrape_rihmos),
        ("Unisex Tampere", scrape_unisex_tampere),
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
