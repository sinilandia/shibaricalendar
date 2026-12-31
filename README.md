# Shibari Calendar

A calendar aggregating shibari classes and jams in Helsinki, Tampere, and Turku.

**Live site:** https://sinilandia.github.io/shibaricalendar/

- **List View & Calendar View** with search, date presets, organizer chips, and event-type / beginner-friendly filters
- **Google Calendar & `.ics` subscription** so events stay up to date in your own calendar app
- **Light / Dark mode** (auto-detected with manual toggle) in a Nordic Aurora Liquid Glass layout

## Event Sources

Automatically synced **twice daily** (`06:00` & `18:00` `Europe/Helsinki`) from 7 public pages across 6 organizers (Helsinki, Tampere & Turku):

1. **Helsinki Shibari Workshops** *(Helsinki)* — https://www.helsinkishibari.com/workshops
2. **Helsinki Shibari Peer Rope & Play Night** *(Helsinki)* — https://www.helsinkishibari.com/peer-rope *(published dates & themes only)*
3. **Kakumei Kan** *(Helsinki)* — https://kakumeikan.fi/workshops/ + WooCommerce Store API *(extracts event times and live `sold_out` status, auto-heals year typos, and skips redirected/stale listings)*
4. **Shibari Ropeplay** *(Helsinki)* — https://clubx.biletti.fi/ *(filtered for shibari/rope, converted from UTC to `Europe/Helsinki`)*
5. **Club More** *(Helsinki)* — https://club-more.com/bondageplaynight/ + https://club-more.com/kalenteri/
6. **Rihmos** *(Tampere & Turku visits)* — https://www.rihmos.fi/#kalenteri *(parses calendar entries and linked in-page details, prefixes visiting-city events like `Riku goes Turku — ...`, and heals weekday typos against detail sections)*
7. **Unisex Tampere** *(Tampere)* — https://www.unisex.fi/tapahtumakalenteri/ *(via The Events Calendar REST API; two-tier shibari/rope filter to exclude non-rope events, enriches generic titles with themes, classifies `Sidontakellari` as `class`)*

Event titles and descriptions are displayed in their original published language (FI / EN).

## Missing an Event or Feedback?

Missing your shibari event or something tied up wrong? [Open a GitHub issue](https://github.com/sinilandia/shibaricalendar/issues/new) or contact **sinilandia**.

## How It Works

- **Google Apps Script** ([apps-script/Code.gs](apps-script/Code.gs)): Runs twice daily (`06:00` & `18:00` `Europe/Helsinki`), scrapes the sources above into the Google Sheet (`Scraped` + `Overrides` + `Manual` → `Published`), and diff-syncs upcoming events to separate public Google Calendars for **Helsinki** and **Tampere** (Tampere also includes Rihmos's Turku visits). Event sync IDs are stored in hidden `CalendarEvent` metadata tags (`setTag`/`getTag`), keeping public calendar descriptions clean.
- **GitHub Actions** ([.github/workflows/deploy.yml](.github/workflows/deploy.yml)): Runs twice daily (`05:00` & `17:00 UTC`) and on every push to `main`. Builds `site/data/events.json` (all cities) and `site/events.ics` (kept **Helsinki-only** for backwards compatibility with existing `.ics` subscribers) from the published `Published` tab CSV via [scripts/build_from_csv.py](scripts/build_from_csv.py) (falling back to [scripts/scrape_local.py](scripts/scrape_local.py) if `PUBLISHED_SHEET_CSV_URL` isn't set), then deploys `site/` to GitHub Pages. The **Calendar View** tab embeds both city calendars separately in alphabetical order with per-calendar Google Calendar / `basic.ics` links.

## Managing Events & Updating Scripts

The backing Google Sheet has 4 tabs:

- **`Scraped`** *(auto-updated twice daily)* — managed by the scraper; do not edit manually.
- **`Overrides`** *(manual fixes, never overwritten)* — copy an `event_id` from `Scraped`, fill in only the columns to fix (e.g. `start_date`, `start_time`, `price`, `beginner_friendly`, or `status`), or set `hidden` to `TRUE` to remove an event.
- **`Manual`** *(manual additions, never overwritten)* — add one-off visiting teachers, pop-ups, or events from other Finnish cities. Adding another `city` (e.g. `Tampere` or `Turku`) automatically reveals a city filter bar on the website.
- **`Published`** — generated output published as CSV for GitHub Actions.

After updating [apps-script/Code.gs](apps-script/Code.gs):

1. Open the Google Sheet → **Extensions → Apps Script**, replace `Code.gs`, and save.
2. Reload the Sheet and run **Shibari Calendar → Run full scrape & sync** (or **Rebuild from Overrides & Manual** after editing overrides/manual rows).
3. To set or refresh the schedule, run **Shibari Calendar → Install twice-daily triggers (06:00 & 18:00)**.

## Local Testing

```bash
python3 scripts/scrape_local.py
python3 -m http.server 8000 --directory site
```

Then open `http://localhost:8000`.

## Privacy & Security

- Cookie-free, privacy-friendly visit counting via [GoatCounter](https://www.goatcounter.com) (no cookies, no personal data stored; only `localStorage` for your Light/Dark mode preference).
- Strict `https://` + domain allowlist enforced in [apps-script/Code.gs](apps-script/Code.gs), [scripts/build_from_csv.py](scripts/build_from_csv.py), and [site/app.js](site/app.js).
- Formula-injection guard (`safeCell_`) prefixes scraped values starting with `=`, `+`, `-`, `@`, `\t`, or `\r` before writing to Sheets.
- Pure DOM text rendering (`textContent`, zero `innerHTML`) prevents XSS.
