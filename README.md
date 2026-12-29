# Shibari Calendar

A zero-cost (€0/month), zero-Google-Cloud aggregator for shibari classes, workshops, peer rope, and bondage play nights in Helsinki.

**Design:** Nordic Aurora Liquid Glass (auto Light/Dark mode + manual toggle, tabbed `List View` | `Calendar View`).

## What's already pre-wired
- **Google Sheet:** `1qguoB44dziJWLwhqsEMmbdS-r0-bslHQSozdR7Zc7cI`
- **Google Calendar:** `b579be8068a80e2f48439a1de102cda39e149030d98c197326657fe9507ae1f6@group.calendar.google.com`
- **Sources (5 live pages, plain HTTP — no headless browser needed):**
  1. Helsinki Shibari Workshops — `https://www.helsinkishibari.com/workshops`
  2. Helsinki Shibari Peer Rope & Play Night — `https://www.helsinkishibari.com/peer-rope` *(only published dates & themes — never auto-generates Fridays)*
  3. Kakumei Kan — `https://kakumeikan.fi/workshops/` *(auto-heals year typos like `30.12.2027` → `2026-12-30`)*
  4. Shibari Ropeplay — `https://clubx.biletti.fi/` *(filtered for shibari/rope, converted from UTC to `Europe/Helsinki`)*
  5. Club More — `https://club-more.com/bondageplaynight/` + `https://club-more.com/kalenteri/`

## 3 Quick Setup Steps (~5 minutes)

### 1. Paste `apps-script/Code.gs` into your Google Sheet
1. Open your **Shibari calendar** Google Sheet.
2. Go to **Extensions → Apps Script**.
3. Replace the contents of `Code.gs` with [apps-script/Code.gs](apps-script/Code.gs) and click **Save**.
4. Reload the Google Sheet — you'll see a new **Shibari Calendar** menu in the top bar:
   - Click **Shibari Calendar → Run full scrape & sync** (approve the one-time *"Google hasn't verified this app"* prompt via **Advanced → Go to [project]**).
   - This creates the 4 tabs (`Scraped`, `Overrides`, `Manual`, `Published`), populates them, and diff-syncs upcoming events into your public Google Calendar.
   - Click **Shibari Calendar → Install twice-daily triggers (06:00 & 18:00)** so it updates every morning and evening automatically.

### 2. Publish ONLY the `Published` tab as CSV
1. In your Google Sheet, go to **File → Share → Publish to web**.
2. Choose **`Published`** (instead of *Entire Document*) and **`Comma-separated values (.csv)`**.
3. Click **Publish** and copy the generated CSV URL.

*(Tip: Only you and Apps Script can edit the Sheet. Visitors/bots cannot inject formulas or modify cells.)*

### 3. Push to GitHub & enable GitHub Pages
1. Create a public GitHub repo (e.g. `shibari-calendar`) and push this folder to `main`.
2. In GitHub: **Settings → Pages → Build and deployment → Source: `GitHub Actions`**.
3. In GitHub: **Settings → Secrets and variables → Actions → Variables** tab, add a variable named:
   - `PUBLISHED_SHEET_CSV_URL` = *(the CSV URL you copied in step 2)*
4. Go to **Actions → Build & Deploy Shibari Calendar → Run workflow**.

*(Even before setting `PUBLISHED_SHEET_CSV_URL`, the GitHub Action falls back to `scripts/scrape_local.py` so the site works right away!)*

## Managing Events in Your Sheet
- **`Scraped`** *(auto-updated twice daily)* — leave this tab alone; the scraper manages it.
- **`Overrides`** *(yours, never overwritten)* — copy any `event_id` from `Scraped`, fill in only the columns you want to fix (e.g. change `start_date`, `price`, `beginner_friendly`, or `status`), or set `hidden` to `TRUE` to remove an event. Then click **Shibari Calendar → Rebuild from Overrides & Manual**.
- **`Manual`** *(yours, never overwritten)* — add one-off visiting teachers, pop-ups, or events from other Finnish cities!

## Expanding to Other Cities Later
The Sheet schema and website already include a `city` column (`Helsinki` by default). As soon as any event has a different city (e.g. `Tampere` or `Turku`), a **city filter chip bar** appears automatically on the website.

## Local Testing
```bash
python3 scripts/scrape_local.py
python3 -m http.server 8000 --directory site
```
Then open `http://localhost:8000`.

## Security Notes
- Strict `https://` + domain allowlist enforced in `Code.gs`, `scripts/build_from_csv.py`, and `site/app.js`.
- Formula-injection guard (`safeCell_`) prevents scraped strings starting with `=`, `+`, `-`, `@`, `\t`, or `\r` from executing in Sheets.
- Pure DOM text rendering (`textContent`, zero `innerHTML`) prevents XSS.
