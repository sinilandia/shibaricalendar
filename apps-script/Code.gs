/**
 * Shibari Calendar — Google Apps Script (V8 Runtime)
 *
 * Paste this entire file into your Google Sheet via:
 *   Extensions -> Apps Script -> Code.gs
 *
 * What it does:
 *   1. Scrapes public Helsinki, Tampere & Turku shibari schedule pages (plain HTTP, no external API keys).
 *   2. Writes sanitized, formula-safe plain text to the `Scraped` tab.
 *   3. Merges `Scraped` + `Overrides` + `Manual` into the `Published` tab (sorted by date & time).
 *   4. Diff-syncs upcoming events into your public secondary Google Calendar.
 *
 * Security:
 *   - Strict https:// + domain allowlist on all scraped/published URLs.
 *   - Formula-injection protection: strings starting with = + - @ \t \r are prefixed with '
 *     and ranges are formatted as plain text (@STRING@).
 *   - Per-site error isolation: if one org's site is temporarily down, its previous rows stay intact.
 */

const CONFIG = {
  TIMEZONE: 'Europe/Helsinki',
  DEFAULT_CITY: 'Helsinki',
  CALENDAR_TAG_KEY: 'shibari_cal_id',
  CALENDARS: [
    {
      id: 'helsinki',
      label: 'Helsinki',
      calendarId: 'b579be8068a80e2f48439a1de102cda39e149030d98c197326657fe9507ae1f6@group.calendar.google.com',
      matches: (ev) => (ev.city || CONFIG.DEFAULT_CITY) === 'Helsinki',
    },
    {
      id: 'tampere',
      label: 'Tampere',
      calendarId: 'ce59c80b645162f023c329705c69460b37a14f97a951a8e046f79f470d24ca30@group.calendar.google.com',
      matches: (ev) => (ev.city || '') === 'Tampere' || ev.org === 'rihmos',
    },
  ],
  SYNC_DAYS_BACK: 1,
  SYNC_DAYS_AHEAD: 365,
  CALENDAR_WRITE_SLEEP_MS: 250,
  USER_AGENT: 'Mozilla/5.0 (compatible; ShibariCalendarBot/1.0)',

  TABS: {
    SCRAPED: 'Scraped',
    OVERRIDES: 'Overrides',
    MANUAL: 'Manual',
    PUBLISHED: 'Published',
  },

  ALLOWED_DOMAINS: [
    'helsinkishibari.com',
    'www.helsinkishibari.com',
    'kakumeikan.fi',
    'www.kakumeikan.fi',
    'clubx.biletti.fi',
    'biletti.fi',
    'www.biletti.fi',
    'club-more.com',
    'www.club-more.com',
    'rihmos.fi',
    'www.rihmos.fi',
    'unisex.fi',
    'www.unisex.fi',
  ],

  SOURCES: {
    HS_WORKSHOPS: 'https://www.helsinkishibari.com/workshops',
    HS_PEER_ROPE: 'https://www.helsinkishibari.com/peer-rope',
    KAKUMEI_KAN: 'https://kakumeikan.fi/workshops/',
    KAKUMEI_KAN_API: 'https://kakumeikan.fi/wp-json/wc/store/v1/products?per_page=100',
    CLUBX: 'https://clubx.biletti.fi/',
    CLUB_MORE_API: 'https://club-more.com/wp-json/wp/v2/pages/229',
    CLUB_MORE_PAGE: 'https://club-more.com/bondageplaynight/',
    CLUB_MORE_CALENDAR: 'https://club-more.com/kalenteri/',
    RIHMOS: 'https://www.rihmos.fi/',
    RIHMOS_CALENDAR: 'https://www.rihmos.fi/#kalenteri',
    UNISEX_API: 'https://www.unisex.fi/wp-json/tribe/events/v1/events',
    UNISEX_PAGE: 'https://www.unisex.fi/tapahtumakalenteri/',
  },
};

const COLUMNS = [
  'event_id',
  'city',
  'org',
  'org_name',
  'title',
  'type',
  'beginner_friendly',
  'start_date',
  'end_date',
  'start_time',
  'end_time',
  'location',
  'status',
  'price',
  'notes',
  'url',
  'source_url',
  'last_seen',
];

const OVERRIDE_COLUMNS = COLUMNS.concat(['hidden']);

const MONTHS = {
  january: 1, tammikuu: 1, tammikuuta: 1, tammikuussa: 1,
  february: 2, helmikuu: 2, helmikuuta: 2, helmikuussa: 2,
  march: 3, maaliskuu: 3, maaliskuuta: 3, maaliskuussa: 3,
  april: 4, huhtikuu: 4, huhtikuuta: 4, huhtikuussa: 4,
  may: 5, toukokuu: 5, toukokuuta: 5, toukokuussa: 5,
  june: 6, kesäkuu: 6, kesäkuuta: 6, kesäkuussa: 6,
  july: 7, heinäkuu: 7, heinäkuuta: 7, heinäkuussa: 7,
  august: 8, elokuu: 8, elokuuta: 8, elokuussa: 8,
  september: 9, syyskuu: 9, syyskuuta: 9, syyskuussa: 9,
  october: 10, lokakuu: 10, lokakuuta: 10, lokakuussa: 10,
  november: 11, marraskuu: 11, marraskuuta: 11, marraskuussa: 11,
  december: 12, joulukuu: 12, joulukuuta: 12, joulukuussa: 12,
};

// ============================================================================
// Menu & Trigger Setup
// ============================================================================

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Shibari Calendar')
    .addItem('Run full scrape & sync', 'runFullScrapeAndSync')
    .addItem('Rebuild from Overrides & Manual', 'rebuildAndSyncOnly')
    .addSeparator()
    .addItem('Setup / verify tabs', 'setupSheets')
    .addItem('Install twice-daily triggers (06:00 & 18:00)', 'installDailyTrigger')
    .addToUi();
}

function setupSheets() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  ensureTab_(ss, CONFIG.TABS.SCRAPED, COLUMNS, '#1E3A5F');
  ensureTab_(ss, CONFIG.TABS.OVERRIDES, OVERRIDE_COLUMNS, '#5B3A66');
  ensureTab_(ss, CONFIG.TABS.MANUAL, COLUMNS, '#1F5C4B');
  ensureTab_(ss, CONFIG.TABS.PUBLISHED, COLUMNS, '#0F172A');
}

function ensureTab_(ss, name, headers, headerColor) {
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
  }
  const existing = sheet.getRange(1, 1, 1, headers.length).getValues()[0];
  const needsHeader = existing.some((val, i) => String(val).trim() !== headers[i]);
  if (needsHeader) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  }
  const headerRange = sheet.getRange(1, 1, 1, headers.length);
  headerRange
    .setFontWeight('bold')
    .setBackground(headerColor)
    .setFontColor('#FFFFFF');
  sheet.setFrozenRows(1);
  return sheet;
}

function installDailyTrigger() {
  const triggers = ScriptApp.getProjectTriggers();
  triggers.forEach((t) => {
    if (t.getHandlerFunction() === 'runFullScrapeAndSync') {
      ScriptApp.deleteTrigger(t);
    }
  });
  [6, 18].forEach((hour) => {
    ScriptApp.newTrigger('runFullScrapeAndSync')
      .timeBased()
      .inTimezone(CONFIG.TIMEZONE)
      .atHour(hour)
      .everyDays(1)
      .create();
  });
  Logger.log('Installed twice-daily (06:00 & 18:00 Europe/Helsinki) triggers for runFullScrapeAndSync.');
}

// ============================================================================
// Main Entrypoints
// ============================================================================

function runFullScrapeAndSync() {
  setupSheets();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const scrapedSheet = ss.getSheetByName(CONFIG.TABS.SCRAPED);
  const existingRows = readSheetObjects_(scrapedSheet, COLUMNS);
  const today = formatDateLocal_(new Date());

  const sources = [
    { key: 'clubx', label: 'ClubX Biletti', matchOrg: 'clubx', fn: () => scrapeClubX_(today) },
    { key: 'kakumei_kan', label: 'Kakumei Kan', matchOrg: 'kakumei_kan', fn: () => scrapeKakumeiKan_(today) },
    { key: 'hs_workshops', label: 'Helsinki Shibari Workshops', matchOrg: 'helsinki_shibari', matchPrefix: 'hs-ws-', fn: () => scrapeHelsinkiShibariWorkshops_(today) },
    { key: 'hs_peer_rope', label: 'Helsinki Shibari Peer Rope', matchOrg: 'helsinki_shibari', matchPrefix: 'hs-pr-', fn: () => scrapeHelsinkiShibariPeerRope_(today) },
    { key: 'club_more', label: 'Club More', matchOrg: 'club_more', fn: () => scrapeClubMore_(today) },
    { key: 'rihmos', label: 'Rihmos', matchOrg: 'rihmos', fn: () => scrapeRihmos_(today) },
    { key: 'unisex_tampere', label: 'Unisex Tampere', matchOrg: 'unisex_tampere', fn: () => scrapeUnisexTampere_(today) },
  ];

  const collected = [];
  const summary = [];

  sources.forEach((src) => {
    try {
      const items = src.fn();
      items.forEach((item) => collected.push(item));
      summary.push(`${src.label}: ${items.length} OK`);
      Logger.log(`[OK] ${src.label}: ${items.length} events`);
    } catch (err) {
      // Preserve previous rows for only this failing source
      const kept = existingRows.filter((row) => {
        if (src.matchPrefix) {
          return String(row.event_id).indexOf(src.matchPrefix) === 0;
        }
        return row.org === src.matchOrg;
      });
      kept.forEach((row) => collected.push(row));
      summary.push(`${src.label}: ERROR (kept ${kept.length} previous)`);
      Logger.log(`[ERROR] ${src.label}: ${err && err.stack ? err.stack : err}`);
    }
  });

  // Deduplicate by event_id (latest wins)
  const dedupedMap = {};
  collected.forEach((ev) => {
    if (ev && ev.event_id) {
      dedupedMap[ev.event_id] = normalizeEvent_(ev);
    }
  });
  const finalScraped = sortEvents_(Object.keys(dedupedMap).map((k) => dedupedMap[k]));

  writeSheetObjects_(scrapedSheet, COLUMNS, finalScraped);
  const published = mergePublished_();
  const calStats = syncGoogleCalendar_(published);

  Logger.log('Scrape summary: ' + summary.join(' | '));
  Logger.log('Published rows: ' + published.length + ' | Calendar: ' + JSON.stringify(calStats));
}

function rebuildAndSyncOnly() {
  setupSheets();
  const published = mergePublished_();
  const calStats = syncGoogleCalendar_(published);
  Logger.log('Rebuilt Published rows: ' + published.length + ' | Calendar: ' + JSON.stringify(calStats));
}

// ============================================================================
// Merge: Scraped + Overrides + Manual -> Published
// ============================================================================

function mergePublished_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const scraped = readSheetObjects_(ss.getSheetByName(CONFIG.TABS.SCRAPED), COLUMNS);
  const overrides = readSheetObjects_(ss.getSheetByName(CONFIG.TABS.OVERRIDES), OVERRIDE_COLUMNS);
  const manual = readSheetObjects_(ss.getSheetByName(CONFIG.TABS.MANUAL), COLUMNS);

  const overrideMap = {};
  overrides.forEach((ov) => {
    const id = String(ov.event_id || '').trim();
    if (id) overrideMap[id] = ov;
  });

  const merged = [];

  scraped.forEach((row) => {
    const id = String(row.event_id || '').trim();
    if (!id) return;
    const ov = overrideMap[id];
    if (ov && isTruthy_(ov.hidden)) return;

    const combined = {};
    COLUMNS.forEach((col) => {
      const ovVal = ov ? String(ov[col] === undefined || ov[col] === null ? '' : ov[col]).trim() : '';
      combined[col] = ovVal !== '' ? ovVal : row[col];
    });
    merged.push(normalizeEvent_(combined));
  });

  // Add manual rows (respect Overrides hidden/edits if same event_id)
  manual.forEach((row) => {
    const id = String(row.event_id || '').trim();
    if (!id) return;
    const ov = overrideMap[id];
    if (ov && isTruthy_(ov.hidden)) return;

    const combined = {};
    COLUMNS.forEach((col) => {
      const ovVal = ov ? String(ov[col] === undefined || ov[col] === null ? '' : ov[col]).trim() : '';
      combined[col] = ovVal !== '' ? ovVal : row[col];
    });
    merged.push(normalizeEvent_(combined));
  });

  const sorted = sortEvents_(merged);
  writeSheetObjects_(ss.getSheetByName(CONFIG.TABS.PUBLISHED), COLUMNS, sorted);
  return sorted;
}

// ============================================================================
// Google Calendar Diff-Sync
// ============================================================================

function syncGoogleCalendar_(publishedEvents) {
  const results = {};
  CONFIG.CALENDARS.forEach((calCfg) => {
    try {
      const matching = publishedEvents.filter((ev) => calCfg.matches(ev));
      results[calCfg.label] = syncSingleCalendar_(calCfg, matching);
    } catch (err) {
      results[calCfg.label] = { error: String(err && err.message ? err.message : err) };
      Logger.log(`[ERROR] Calendar sync (${calCfg.label}): ${err && err.stack ? err.stack : err}`);
    }
  });
  return results;
}

function syncSingleCalendar_(calCfg, cityEvents) {
  const cal = CalendarApp.getCalendarById(calCfg.calendarId);
  if (!cal) {
    throw new Error(`Could not open ${calCfg.label} Calendar ID: ${calCfg.calendarId}`);
  }

  const now = new Date();
  const windowStart = new Date(now.getTime() - CONFIG.SYNC_DAYS_BACK * 24 * 60 * 60 * 1000);
  const windowEnd = new Date(now.getTime() + CONFIG.SYNC_DAYS_AHEAD * 24 * 60 * 60 * 1000);

  const minDateStr = formatDateLocal_(windowStart);
  const maxDateStr = formatDateLocal_(windowEnd);

  const existingEvents = cal.getEvents(windowStart, windowEnd);
  const existingById = {};
  const idRegex = /\[shibari-cal-id:([^\]]+)\]/;

  existingEvents.forEach((calEv) => {
    let managedId = calEv.getTag(CONFIG.CALENDAR_TAG_KEY);
    if (!managedId) {
      // One-time migration fallback for events previously synced with visible footer tag
      const desc = calEv.getDescription() || '';
      const m = desc.match(idRegex);
      if (m) managedId = m[1].trim();
    }
    if (managedId) {
      existingById[String(managedId).trim()] = calEv;
    }
  });

  const desiredById = {};
  cityEvents.forEach((ev) => {
    if (!ev.event_id || !isValidIsoDate_(ev.start_date)) return;
    if (ev.start_date < minDateStr || ev.start_date > maxDateStr) return;
    desiredById[ev.event_id] = ev;
  });

  let created = 0;
  let updated = 0;
  let deleted = 0;
  let unchanged = 0;

  // Create or update desired events
  Object.keys(desiredById).forEach((id) => {
    const ev = desiredById[id];
    const spec = buildCalendarEventSpec_(ev);
    const existing = existingById[id];

    if (!existing) {
      const createdEv = spec.isAllDay
        ? cal.createAllDayEvent(spec.title, spec.start, spec.end, {
            description: spec.description,
            location: spec.location,
          })
        : cal.createEvent(spec.title, spec.start, spec.end, {
            description: spec.description,
            location: spec.location,
          });
      createdEv.setTag(CONFIG.CALENDAR_TAG_KEY, id);
      created++;
      Utilities.sleep(CONFIG.CALENDAR_WRITE_SLEEP_MS);
      return;
    }

    const sameTitle = existing.getTitle() === spec.title;
    const sameLoc = (existing.getLocation() || '') === spec.location;
    const sameDesc = (existing.getDescription() || '') === spec.description;
    const sameAllDay = existing.isAllDayEvent() === spec.isAllDay;
    const sameStart = Math.abs(existing.getStartTime().getTime() - spec.start.getTime()) < 60000;
    const sameEnd = Math.abs(existing.getEndTime().getTime() - spec.end.getTime()) < 60000;
    const hasTag = existing.getTag(CONFIG.CALENDAR_TAG_KEY) === id;

    if (sameTitle && sameLoc && sameDesc && sameAllDay && sameStart && sameEnd && hasTag) {
      unchanged++;
      return;
    }

    if (spec.isAllDay && existing.isAllDayEvent()) {
      existing.setTitle(spec.title);
      existing.setLocation(spec.location);
      existing.setDescription(spec.description);
      existing.setAllDayDates(spec.start, spec.end);
      existing.setTag(CONFIG.CALENDAR_TAG_KEY, id);
    } else if (!spec.isAllDay && !existing.isAllDayEvent()) {
      existing.setTitle(spec.title);
      existing.setLocation(spec.location);
      existing.setDescription(spec.description);
      existing.setTime(spec.start, spec.end);
      existing.setTag(CONFIG.CALENDAR_TAG_KEY, id);
    } else {
      // Switching between all-day and timed event requires recreate
      existing.deleteEvent();
      const recreatedEv = spec.isAllDay
        ? cal.createAllDayEvent(spec.title, spec.start, spec.end, {
            description: spec.description,
            location: spec.location,
          })
        : cal.createEvent(spec.title, spec.start, spec.end, {
            description: spec.description,
            location: spec.location,
          });
      recreatedEv.setTag(CONFIG.CALENDAR_TAG_KEY, id);
    }
    updated++;
    Utilities.sleep(CONFIG.CALENDAR_WRITE_SLEEP_MS);
  });

  // Delete events no longer present in this calendar's desired list (within window)
  Object.keys(existingById).forEach((id) => {
    if (!desiredById[id]) {
      existingById[id].deleteEvent();
      deleted++;
      Utilities.sleep(CONFIG.CALENDAR_WRITE_SLEEP_MS);
    }
  });

  return { created, updated, deleted, unchanged };
}

function buildCalendarEventSpec_(ev) {
  let prefix = '';
  if (ev.status === 'cancelled') prefix = '[CANCELLED] ';
  else if (ev.status === 'sold_out') prefix = '[SOLD OUT] ';
  else if (ev.status === 'full') prefix = '[FULL] ';

  const titleHasOrg = ev.org_name && String(ev.title || '').toLowerCase().indexOf(String(ev.org_name).toLowerCase()) !== -1;
  const title = titleHasOrg ? `${prefix}${ev.title}` : `${prefix}${ev.title} (${ev.org_name})`;
  const rawLoc = String(ev.location || '').trim();
  const cityStr = String(ev.city || CONFIG.DEFAULT_CITY).trim();
  let location = rawLoc || cityStr || CONFIG.DEFAULT_CITY;
  if (rawLoc && cityStr && rawLoc.toLowerCase().indexOf(cityStr.toLowerCase()) === -1) {
    location = `${rawLoc}, ${cityStr}`;
  }

  const lines = [];
  if (ev.status !== 'open') lines.push(`Status: ${ev.status.replace('_', ' ').toUpperCase()}`);
  if (ev.price) lines.push(`Price: ${ev.price}`);
  if (ev.notes) {
    if (lines.length) lines.push('');
    lines.push(ev.notes);
  }
  const safeUrl = sanitizeUrl_(ev.url) || sanitizeUrl_(ev.source_url);
  if (safeUrl) {
    if (lines.length) lines.push('');
    lines.push(`Tickets: ${safeUrl}`);
  }

  const hasTime = isValidTime_(ev.start_time);
  if (hasTime) {
    const start = makeHelsinkiDate_(ev.start_date, ev.start_time);
    let end;
    if (isValidTime_(ev.end_time)) {
      const endDate = isValidIsoDate_(ev.end_date) ? ev.end_date : ev.start_date;
      end = makeHelsinkiDate_(endDate, ev.end_time);
      if (end.getTime() <= start.getTime()) {
        end = new Date(start.getTime() + 2 * 60 * 60 * 1000);
      }
    } else {
      end = new Date(start.getTime() + 2 * 60 * 60 * 1000);
    }
    return { isAllDay: false, title, location, description: lines.join('\n'), start, end };
  }

  // All-day event (exclusive end date = day after end_date or start_date)
  const [sy, sm, sd] = ev.start_date.split('-').map(Number);
  const start = new Date(sy, sm - 1, sd);
  const endDateStr = isValidIsoDate_(ev.end_date) && ev.end_date >= ev.start_date ? ev.end_date : ev.start_date;
  const [ey, em, ed] = endDateStr.split('-').map(Number);
  const end = new Date(ey, em - 1, ed + 1);
  return { isAllDay: true, title, location, description: lines.join('\n'), start, end };
}

function makeHelsinkiDate_(isoDate, hhmm) {
  // Parse wall-clock date/time in Europe/Helsinki accurately including DST
  const [y, m, d] = isoDate.split('-').map(Number);
  const [hh, mm] = hhmm.split(':').map(Number);
  const utcGuess = new Date(Date.UTC(y, m - 1, d, hh, mm, 0));
  const tzOffsetStr = Utilities.formatDate(utcGuess, CONFIG.TIMEZONE, 'Z'); // e.g. +0200 or +0300
  const sign = tzOffsetStr[0] === '-' ? -1 : 1;
  const offH = Number(tzOffsetStr.slice(1, 3));
  const offM = Number(tzOffsetStr.slice(3, 5));
  const offsetMs = sign * (offH * 60 + offM) * 60 * 1000;
  return new Date(utcGuess.getTime() - offsetMs);
}

// ============================================================================
// Scrapers (5 Live Sources)
// ============================================================================

function fetchText_(url) {
  const res = UrlFetchApp.fetch(url, {
    muteHttpExceptions: true,
    followRedirects: true,
    headers: { 'User-Agent': CONFIG.USER_AGENT },
  });
  const code = res.getResponseCode();
  if (code < 200 || code >= 300) {
    throw new Error(`HTTP ${code} fetching ${url}`);
  }
  return res.getContentText('UTF-8');
}

// 1. ClubX Biletti (Nuxt devalue payload)
function scrapeClubX_(today) {
  const html = fetchText_(CONFIG.SOURCES.CLUBX);
  let scriptMatch = html.match(/<script[^>]+id="__NUXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
  if (!scriptMatch) {
    scriptMatch = html.match(/<script[^>]*>(\[\["ShallowReactive"[\s\S]*?)<\/script>/i);
  }
  if (!scriptMatch) {
    throw new Error('Could not locate Nuxt payload on clubx.biletti.fi');
  }

  const arr = JSON.parse(scriptMatch[1]);
  const resolve = (idx, depth) => {
    if (depth > 15 || typeof idx !== 'number' || idx < 0 || idx >= arr.length) return idx;
    const val = arr[idx];
    if (Array.isArray(val)) {
      if (val.length === 2 && typeof val[0] === 'string' &&
          (val[0] === 'ShallowReactive' || val[0] === 'Reactive' || val[0] === 'Ref' || val[0] === 'EmptyRef')) {
        return resolve(val[1], depth + 1);
      }
      return val.map((item) => (typeof item === 'number' && item >= 0 && item < arr.length ? resolve(item, depth + 1) : item));
    }
    if (val && typeof val === 'object') {
      const out = {};
      Object.keys(val).forEach((k) => {
        const ref = val[k];
        out[k] = typeof ref === 'number' && ref >= 0 && ref < arr.length ? resolve(ref, depth + 1) : ref;
      });
      return out;
    }
    return val;
  };

  const root = resolve(0, 0);
  const fetchEvents = root && root.data && root.data['fetch-events'];
  const evList = fetchEvents && Array.isArray(fetchEvents.data) ? fetchEvents.data : [];

  const results = [];
  evList.forEach((ev) => {
    const nm = ev.name && typeof ev.name === 'object' ? (ev.name.fi || ev.name.en || '') : String(ev.name || '');
    const infoObj = ev.info && typeof ev.info === 'object' ? ev.info : {};
    const rawInfo = String(infoObj.fi || infoObj.en || '');
    const plainInfo = stripHtml_(rawInfo);
    const readableInfo = htmlToReadableText_(rawInfo);
    const haystack = `${nm} ${plainInfo}`;

    if (!/shibari|ropeplay|sidonta/i.test(haystack)) return;

    const startIso = String(ev.start_time || '');
    if (!startIso) return;
    const startDt = new Date(startIso);
    if (isNaN(startDt.getTime())) return;

    const startDate = Utilities.formatDate(startDt, CONFIG.TIMEZONE, 'yyyy-MM-dd');
    const startTime = Utilities.formatDate(startDt, CONFIG.TIMEZONE, 'HH:mm');

    let endDate = startDate;
    let endTime = '';
    if (ev.end_time) {
      const endDt = new Date(String(ev.end_time));
      if (!isNaN(endDt.getTime())) {
        endDate = Utilities.formatDate(endDt, CONFIG.TIMEZONE, 'yyyy-MM-dd');
        endTime = Utilities.formatDate(endDt, CONFIG.TIMEZONE, 'HH:mm');
      }
    }

    let price = '';
    if (ev.tickets_starting !== undefined && ev.tickets_starting !== null && String(ev.tickets_starting).trim() !== '') {
      const num = parseFloat(String(ev.tickets_starting));
      if (!isNaN(num)) {
        const formatted = num % 1 === 0 ? String(Math.round(num)) : num.toFixed(2).replace('.', ',');
        price = `from ${formatted} €`;
      }
    }

    const type = /opetus|alkeis|kurssi|labwork|workshop/i.test(nm) ? 'class' : 'open_play';
    const beginner = /alkeis|perustaso|beginner|salonki|open level/i.test(`${nm} ${plainInfo}`) &&
                     !/vain jatkotaso/i.test(`${nm} ${plainInfo}`);

    const url = sanitizeUrl_(ev.url) || CONFIG.SOURCES.CLUBX;
    const notes = truncateMultiline_(readableInfo, 1500);
    const eventId = `clubx-${ev.id || slugify_(`${startDate}-${nm}`)}`;
    const venueZipCity = [cleanText_(ev.venue_zip), cleanText_(ev.venue_city)].filter(Boolean).join(' ');
    const venueParts = [cleanText_(ev.venue_name), cleanText_(ev.venue_address), venueZipCity].filter(Boolean);
    const venueLocation = venueParts.length ? venueParts.join(', ') : 'ClubX, Mäkelänkatu 54A 203, 00510 Helsinki';

    results.push({
      event_id: eventId,
      city: CONFIG.DEFAULT_CITY,
      org: 'clubx',
      org_name: 'Shibari Ropeplay',
      title: cleanText_(nm),
      type,
      beginner_friendly: beginner ? 'TRUE' : 'FALSE',
      start_date: startDate,
      end_date: endDate,
      start_time: startTime,
      end_time: endTime,
      location: venueLocation,
      status: ev.soldOut === true ? 'sold_out' : 'open',
      price,
      notes,
      url,
      source_url: CONFIG.SOURCES.CLUBX,
      last_seen: today,
    });
  });

  return results;
}

// 2. Kakumei Kan (WordPress / WooCommerce)
function normalizeKakumeiKanUrl_(url) {
  return String(url || '').trim().replace(/\/+$/, '').toLowerCase();
}

function probeUrlNoRedirect_(url) {
  try {
    const res = UrlFetchApp.fetch(url, {
      method: 'get',
      muteHttpExceptions: true,
      followRedirects: false,
      headers: { 'User-Agent': CONFIG.USER_AGENT },
    });
    const code = res.getResponseCode();
    const headers = res.getHeaders() || {};
    let location = '';
    const keys = Object.keys(headers);
    for (let i = 0; i < keys.length; i++) {
      if (keys[i].toLowerCase() === 'location') {
        const val = headers[keys[i]];
        const rawLoc = Array.isArray(val) ? val[0] : val;
        if (rawLoc) location = resolveUrl_(String(rawLoc), url);
        break;
      }
    }
    return { code, location };
  } catch (e) {
    Logger.log(`Kakumei Kan URL probe skipped for ${url}: ${e}`);
    return null;
  }
}

function extractKakumeiKanDate_(product) {
  if (!product) return '';
  const fields = [product.name, product.description, product.short_description];
  const dateRe = /\b(\d{1,2})\.(\d{1,2})\.(20\d{2})\b/;
  for (let i = 0; i < fields.length; i++) {
    const text = cleanText_(stripHtml_(fields[i]));
    if (!text) continue;
    const m = text.match(dateRe);
    if (!m) continue;
    const d = Number(m[1]);
    const mo = Number(m[2]);
    const y = Number(m[3]);
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d) {
      return formatYmd_(y, mo, d);
    }
  }
  return '';
}

function fetchKakumeiKanProductsByUrl_() {
  const byUrl = {};
  try {
    const raw = fetchText_(CONFIG.SOURCES.KAKUMEI_KAN_API);
    const products = JSON.parse(raw);
    if (!Array.isArray(products)) {
      Logger.log('Kakumei Kan Store API skipped: response was not an array');
      return byUrl;
    }
    products.forEach((p) => {
      if (!p || !p.permalink) return;
      const key = normalizeKakumeiKanUrl_(p.permalink);
      if (key) byUrl[key] = p;
    });
  } catch (e) {
    Logger.log('Kakumei Kan Store API skipped: ' + e);
  }
  return byUrl;
}

function extractKakumeiKanTimes_(product) {
  if (!product) return { start_time: '', end_time: '' };

  const kloRe = /(?:^|[^a-zäöå])klo\.?\s*(\d{1,2})(?:[:.](\d{2}))?\s*[-–—]\s*(\d{1,2})(?:[:.](\d{2}))?(?!\d)/i;
  const colonRe = /\b(\d{1,2}):(\d{2})\s*[-–—]\s*(\d{1,2}):(\d{2})\b/;
  const fields = [product.description, product.short_description];

  for (let i = 0; i < fields.length; i++) {
    const text = cleanText_(stripHtml_(fields[i]));
    if (!text) continue;
    const m = text.match(kloRe) || text.match(colonRe);
    if (!m) continue;

    const sh = Number(m[1]);
    const sm = m[2] !== undefined ? Number(m[2]) : 0;
    const eh = Number(m[3]);
    const em = m[4] !== undefined ? Number(m[4]) : 0;
    if (sh >= 0 && sh <= 23 && sm >= 0 && sm <= 59 && eh >= 0 && eh <= 23 && em >= 0 && em <= 59) {
      return {
        start_time: `${pad2_(sh)}:${pad2_(sm)}`,
        end_time: `${pad2_(eh)}:${pad2_(em)}`,
      };
    }
  }

  return { start_time: '', end_time: '' };
}

function formatMinorPrice_(rawAmount, minorUnit) {
  const num = Number(rawAmount);
  if (!isFinite(num) || num <= 0) return '';
  const val = num / Math.pow(10, minorUnit);
  return val % 1 === 0 ? String(Math.round(val)) : val.toFixed(2).replace('.', ',');
}

function extractKakumeiKanPrice_(product) {
  if (!product || !product.prices || typeof product.prices !== 'object') return '';
  const prices = product.prices;
  const minor = prices.currency_minor_unit !== undefined && prices.currency_minor_unit !== null
    ? Number(prices.currency_minor_unit)
    : 2;
  const pr = prices.price_range;
  if (pr && pr.min_amount !== undefined && pr.max_amount !== undefined) {
    const lo = formatMinorPrice_(pr.min_amount, minor);
    const hi = formatMinorPrice_(pr.max_amount, minor);
    if (lo && hi && lo !== hi) return `${lo}–${hi} €`;
    if (lo) return `${lo} €`;
  }
  const single = formatMinorPrice_(prices.price, minor);
  return single ? `${single} €` : '';
}

function extractKakumeiKanNotes_(product) {
  if (!product) return '';
  const raw = product.description || product.short_description || '';
  if (!raw) return '';
  return truncateMultiline_(htmlToReadableText_(String(raw)), 1500);
}

function extractKakumeiKanLocation_(product) {
  if (product) {
    const text = cleanText_(stripHtml_(String(product.description || product.short_description || '')));
    const m = text.match(/\b([A-ZÄÖÅ][a-zäöå]+(?:katu|tie|kuja|ranta|polku|linja)\s+\d+[A-Za-z0-9/]*)/);
    if (m) return cleanText_(m[1]);
  }
  return 'Saariniemenkatu 3';
}

function scrapeKakumeiKan_(today) {
  const html = fetchText_(CONFIG.SOURCES.KAKUMEI_KAN);
  const pMatches = html.match(/<p[^>]*class="[^"]*wp-block-paragraph[^"]*"[^>]*>[\s\S]*?<\/p>/gi) || [];

  const rawItems = [];
  let currentMonth = null;

  pMatches.forEach((pHtml) => {
    const plain = cleanText_(stripHtml_(pHtml));
    if (!plain) return;

    const monthKey = plain.toLowerCase().replace(/[^a-zäö]/g, '');
    if (MONTHS[monthKey] && plain.split(/\s+/).length <= 2) {
      currentMonth = MONTHS[monthKey];
      return;
    }

    const linkMatch = pHtml.match(/<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!linkMatch) return;

    const href = resolveUrl_(linkMatch[1], CONFIG.SOURCES.KAKUMEI_KAN);
    const dateMatch = plain.match(/^(\d{1,2})\.(?:(\d{1,2})\.)?(?:\s*[-–]\s*(\d{1,2})\.(\d{1,2})\.)?(\d{4})\s+(.*)$/);
    const singleDateMatch = plain.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})\s+(.*)$/);
    const rangeDateMatch = plain.match(/^(\d{1,2})\.\s*[-–]\s*(\d{1,2})\.(\d{1,2})\.(\d{4})\s+(.*)$/);

    let day, month, year, endDay = null, endMonth = null, rest = '';
    if (rangeDateMatch) {
      day = Number(rangeDateMatch[1]);
      endDay = Number(rangeDateMatch[2]);
      month = Number(rangeDateMatch[3]);
      endMonth = month;
      year = Number(rangeDateMatch[4]);
      rest = rangeDateMatch[5];
    } else if (singleDateMatch) {
      day = Number(singleDateMatch[1]);
      month = Number(singleDateMatch[2]);
      year = Number(singleDateMatch[3]);
      rest = singleDateMatch[4];
    } else if (dateMatch && dateMatch[2]) {
      day = Number(dateMatch[1]);
      month = Number(dateMatch[2]);
      year = Number(dateMatch[5]);
      rest = dateMatch[6];
    } else {
      return;
    }

    // Check href slug for year (to heal human typos like 30.12.2027 with slug /30-12-2026-...)
    let slugYear = null;
    const slugYearMatch = href.match(/\/(\d{1,2})-(\d{1,2})-(20\d{2})\b/);
    if (slugYearMatch) {
      slugYear = Number(slugYearMatch[3]);
    }

    rawItems.push({
      monthGroup: currentMonth || month,
      day,
      month,
      year,
      endDay,
      endMonth,
      slugYear,
      rest,
      href,
    });
  });

  // Majority year per monthGroup for secondary typo-healing
  const groupYearCounts = {};
  rawItems.forEach((it) => {
    const key = it.monthGroup;
    groupYearCounts[key] = groupYearCounts[key] || {};
    const y = it.slugYear || it.year;
    groupYearCounts[key][y] = (groupYearCounts[key][y] || 0) + 1;
  });

  const majorityYear = {};
  Object.keys(groupYearCounts).forEach((k) => {
    const counts = groupYearCounts[k];
    let bestY = null, bestC = -1;
    Object.keys(counts).forEach((y) => {
      if (counts[y] > bestC) {
        bestC = counts[y];
        bestY = Number(y);
      }
    });
    majorityYear[k] = bestY;
  });

  const productsByUrl = fetchKakumeiKanProductsByUrl_();
  const hasStoreProducts = Object.keys(productsByUrl).length > 0;
  const listedUrls = {};
  rawItems.forEach((it) => {
    listedUrls[normalizeKakumeiKanUrl_(it.href)] = true;
  });

  const results = [];
  rawItems.forEach((it) => {
    let year = it.year;
    if (it.slugYear && year === it.slugYear + 1) {
      year = it.slugYear;
    } else if (majorityYear[it.monthGroup] && year === majorityYear[it.monthGroup] + 1) {
      year = majorityYear[it.monthGroup];
    }

    let startDate = formatYmd_(year, it.month, it.day);
    let endDate = it.endDay ? formatYmd_(year, it.endMonth || it.month, it.endDay) : startDate;
    let effectiveHref = it.href;
    const hrefKey = normalizeKakumeiKanUrl_(effectiveHref);
    let product = productsByUrl[hrefKey];

    if (!product && hasStoreProducts && startDate >= today && /^https:\/\/(?:www\.)?kakumeikan\.fi\/tuote\//i.test(effectiveHref)) {
      const probe = probeUrlNoRedirect_(effectiveHref);
      if (probe) {
        if (probe.code === 404 || probe.code === 410) {
          return;
        }
        if (probe.code >= 300 && probe.code < 400 && probe.location) {
          const targetKey = normalizeKakumeiKanUrl_(probe.location);
          if (targetKey !== hrefKey) {
            if (listedUrls[targetKey] || !/\/tuote\//i.test(targetKey)) {
              return;
            }
            if (productsByUrl[targetKey]) {
              product = productsByUrl[targetKey];
              effectiveHref = product.permalink || probe.location;
              listedUrls[targetKey] = true;
              const redirectedDate = extractKakumeiKanDate_(product);
              if (redirectedDate) {
                startDate = redirectedDate;
                endDate = redirectedDate;
              }
            }
          }
        }
      }
    }

    let status = 'open';
    if (/sold\s*out|loppuunmyyty/i.test(it.rest)) status = 'sold_out';
    else if (/\bfull\b|täynnä/i.test(it.rest)) status = 'full';
    else if (/cancel|peruttu/i.test(it.rest)) status = 'cancelled';

    if (product && status === 'open') {
      const prodName = cleanText_(stripHtml_(product.name));
      if (/cancel|peruttu/i.test(prodName)) {
        status = 'cancelled';
      } else if (/sold\s*out|loppuunmyyty/i.test(prodName) || product.is_in_stock === false) {
        status = 'sold_out';
      } else if (/\bfull\b|täynnä/i.test(prodName)) {
        status = 'full';
      }
    }

    const title = cleanText_(
      it.rest
        .replace(/\b(SOLD\s*OUT|LOPPUUNMYYTY|CANCELLED|CANCELED|PERUTTU)\b/gi, '')
        .replace(/\(\s*(full|täynnä)\s*\)/gi, '')
    );

    const isOpenPlay = /\bjam\b|jamit|pikkujoulujamit|kirppis|\bpractice\b/i.test(title) && !/workshop/i.test(title);
    const type = isOpenPlay ? 'open_play' : 'class';
    const beginner = /alkeis|beginner|open level|all levels|intro/i.test(title) &&
                     !/intermediate|advanced|suspension/i.test(title);

    const eventId = `kakumeikan-${startDate}-${slugify_(title).slice(0, 42)}`;
    const times = extractKakumeiKanTimes_(product);

    results.push({
      event_id: eventId,
      city: CONFIG.DEFAULT_CITY,
      org: 'kakumei_kan',
      org_name: 'Kakumei Kan',
      title,
      type,
      beginner_friendly: beginner ? 'TRUE' : 'FALSE',
      start_date: startDate,
      end_date: endDate,
      start_time: times.start_time,
      end_time: times.end_time,
      location: extractKakumeiKanLocation_(product),
      status,
      price: extractKakumeiKanPrice_(product),
      notes: extractKakumeiKanNotes_(product),
      url: sanitizeUrl_(effectiveHref) || CONFIG.SOURCES.KAKUMEI_KAN,
      source_url: CONFIG.SOURCES.KAKUMEI_KAN,
      last_seen: today,
    });
  });

  return results;
}

// 3. Helsinki Shibari Workshops (Squarespace)
function scrapeHelsinkiShibariWorkshops_(today) {
  const html = fetchText_(CONFIG.SOURCES.HS_WORKSHOPS);
  const blocks = extractSquarespaceTextBlocks_(html);

  let bestBlock = null;
  let bestYear = 0;
  blocks.forEach((blk) => {
    const m = blk.match(/(?:Fall|Autumn|Spring|Summer|Winter)\s+(20\d{2})/i);
    if (m) {
      const y = Number(m[1]);
      if (y >= bestYear && /\b(?:January|February|March|April|May|June|July|August|September|October|November|December)\b/i.test(blk)) {
        bestYear = y;
        bestBlock = blk;
      }
    }
  });
  if (!bestBlock) {
    throw new Error('Could not locate seasonal workshop block on helsinkishibari.com/workshops');
  }

  const pMatches = bestBlock.match(/<p[^>]*>[\s\S]*?<\/p>/gi) || [];
  let currentMonth = null;
  const results = [];

  pMatches.forEach((pHtml) => {
    const plain = cleanText_(stripHtml_(pHtml));
    if (!plain) return;

    const mKey = plain.toLowerCase().replace(/[^a-zäö]/g, '');
    if (MONTHS[mKey] && plain.split(/\s+/).length <= 2) {
      currentMonth = MONTHS[mKey];
      return;
    }

    const rangeMatch = plain.match(/^(\d{1,2})\.\s*[-–]\s*(\d{1,2})\.(\d{1,2})\.(20\d{2})?\s+(.+)$/);
    const singleMatch = plain.match(/^(\d{1,2})\.(\d{1,2})\.(20\d{2})?\s+(.+)$/);

    let day, month, year, endDay = null, rest = '';
    if (rangeMatch) {
      day = Number(rangeMatch[1]);
      endDay = Number(rangeMatch[2]);
      month = Number(rangeMatch[3]);
      year = rangeMatch[4] ? Number(rangeMatch[4]) : bestYear;
      rest = rangeMatch[5];
    } else if (singleMatch) {
      day = Number(singleMatch[1]);
      month = Number(singleMatch[2]);
      year = singleMatch[3] ? Number(singleMatch[3]) : bestYear;
      rest = singleMatch[4];
    } else {
      return;
    }

    if (month < 1 || month > 12 || day < 1 || day > 31) return;
    const startDate = formatYmd_(year, month, day);
    const endDate = endDay ? formatYmd_(year, month, endDay) : startDate;

    let status = 'open';
    const noteParts = [];
    if (/cancel|peruttu/i.test(rest)) {
      status = 'cancelled';
      if (/postponed/i.test(rest)) {
        const pm = rest.match(/postponed[^)]*/i);
        if (pm) noteParts.push(cleanText_(pm[0]));
      }
    } else if (/sold\s*out|loppuunmyyty/i.test(rest)) {
      status = 'sold_out';
    } else if (/\bfull\b|waiting\s*list|täynnä/i.test(rest)) {
      status = 'full';
      if (/waiting\s*list/i.test(rest)) noteParts.push('Waiting list available.');
    }

    const title = cleanText_(
      rest
        .replace(/\(\s*(?:FULL|CANCELLED|CANCELED|SOLD\s*OUT)[^)]*\)/gi, '')
        .replace(/\b(?:CANCELLED|CANCELED)\b\s*(?:\([^)]*\))?/gi, '')
    );

    const linkMatch = pHtml.match(/<a[^>]+href="([^"]+)"/i);
    const url = linkMatch ? (sanitizeUrl_(resolveUrl_(linkMatch[1], CONFIG.SOURCES.HS_WORKSHOPS)) || CONFIG.SOURCES.HS_WORKSHOPS) : CONFIG.SOURCES.HS_WORKSHOPS;

    const beginner = /alkeet|beginner|intro|selftying|self-tie/i.test(title) &&
                     !/suspension|jatkokurssi|intermediate/i.test(title);

    results.push({
      event_id: `hs-ws-${startDate}-${slugify_(title).slice(0, 40)}`,
      city: CONFIG.DEFAULT_CITY,
      org: 'helsinki_shibari',
      org_name: 'Helsinki Shibari',
      title,
      type: 'class',
      beginner_friendly: beginner ? 'TRUE' : 'FALSE',
      start_date: startDate,
      end_date: endDate,
      start_time: '',
      end_time: '',
      location: 'Eskus, Kaasutehtaankatu 1/33',
      status,
      price: '',
      notes: noteParts.join(' '),
      url,
      source_url: CONFIG.SOURCES.HS_WORKSHOPS,
      last_seen: today,
    });
  });

  return results;
}

// 4. Helsinki Shibari Peer Rope & Play Night (ONLY published dates & themes!)
function scrapeHelsinkiShibariPeerRope_(today) {
  const html = fetchText_(CONFIG.SOURCES.HS_PEER_ROPE);
  const blocks = extractSquarespaceTextBlocks_(html);

  let programBlock = null;
  let programYear = 0;
  blocks.forEach((blk) => {
    const m = blk.match(/Program\s+(20\d{2})/i);
    if (m) {
      const y = Number(m[1]);
      if (y >= programYear) {
        programYear = y;
        programBlock = blk;
      }
    }
  });

  // If no program is currently published, return empty (NEVER auto-generate Friday dates!)
  if (!programBlock) return [];

  const tokens = programBlock.match(/<(?:h3|p)[^>]*>[\s\S]*?<\/(?:h3|p)>/gi) || [];
  const results = [];
  let pending = null;

  const flushPending = () => {
    if (!pending) return;
    const fullNotes = cleanMultiline_(pending.notes.join('\n\n'));
    const combined = `${pending.title} ${fullNotes}`;
    const isPlayNight = /play\s*night|not recommended for.*beginner/i.test(combined);
    const title = pending.title.replace(/\s*\(NEW!\)\s*$/i, '').trim();
    const displayTitle = /play\s*night|peer\s*rope/i.test(title) ? title : `Peer Rope — ${title}`;

    results.push({
      event_id: `hs-pr-${pending.startDate}-${slugify_(title).slice(0, 36)}`,
      city: CONFIG.DEFAULT_CITY,
      org: 'helsinki_shibari',
      org_name: 'Helsinki Shibari',
      title: displayTitle,
      type: 'open_play',
      beginner_friendly: isPlayNight ? 'FALSE' : 'TRUE',
      start_date: pending.startDate,
      end_date: pending.startDate,
      start_time: '19:00',
      end_time: '23:00',
      location: 'Eskus, Kaasutehtaankatu 1/33',
      status: /cancel|peruttu/i.test(combined) ? 'cancelled' : 'open',
      price: '7 €',
      notes: truncateMultiline_(fullNotes, 1500),
      url: `${CONFIG.SOURCES.HS_PEER_ROPE}#program`,
      source_url: CONFIG.SOURCES.HS_PEER_ROPE,
      last_seen: today,
    });
    pending = null;
  };

  tokens.forEach((tok) => {
    const plain = cleanText_(stripHtml_(tok));
    if (!plain) return;

    const isH3 = /^<h3/i.test(tok);
    const mKey = plain.toLowerCase().replace(/[^a-zäö]/g, '');
    if (isH3 || (MONTHS[mKey] && plain.split(/\s+/).length <= 2)) {
      flushPending();
      return;
    }

    // Match paragraph beginning with DD.MM. Title (with optional <br> description inside same <p>)
    const brSplit = tok.replace(/<\/?p[^>]*>/gi, '').split(/<br\s*\/?>/i);
    const firstLine = cleanText_(stripHtml_(brSplit[0] || ''));
    const dateMatch = firstLine.match(/^(\d{1,2})\.(\d{1,2})\.(20\d{2})?\s+(.+)$/);

    if (dateMatch && Number(dateMatch[2]) >= 1 && Number(dateMatch[2]) <= 12) {
      flushPending();
      const day = Number(dateMatch[1]);
      const month = Number(dateMatch[2]);
      const year = dateMatch[3] ? Number(dateMatch[3]) : programYear;
      const restTitle = cleanText_(dateMatch[4]);
      const inlineNotes = brSplit.slice(1).map((s) => cleanText_(stripHtml_(s))).filter(Boolean);
      pending = {
        startDate: formatYmd_(year, month, day),
        title: restTitle,
        notes: inlineNotes,
      };
    } else if (pending) {
      // Continuation paragraph (e.g. Play Night description)
      pending.notes.push(plain);
    }
  });
  flushPending();

  return results;
}

// 5. Club More (/wp-json/wp/v2/pages/229 + /kalenteri/)
function scrapeClubMore_(today) {
  let contentHtml = '';
  try {
    const jsonText = fetchText_(CONFIG.SOURCES.CLUB_MORE_API);
    const data = JSON.parse(jsonText);
    contentHtml = (data && data.content && data.content.rendered) || '';
  } catch (e) {
    contentHtml = fetchText_(CONFIG.SOURCES.CLUB_MORE_PAGE);
  }

  const yearMatch = stripHtml_(contentHtml).match(/Opetusten\s+teemat\s+(20\d{2})/i);
  const currentYear = Number(Utilities.formatDate(new Date(), CONFIG.TIMEZONE, 'yyyy'));
  const baseYear = yearMatch ? Number(yearMatch[1]) : currentYear;

  const byDate = {};
  const results = [];

  // Split sections by <h1 class="wp-block-heading"> containing weekday + DD.MM
  const parts = contentHtml.split(/(?=<h1[^>]*>)/i);
  parts.forEach((section) => {
    const h1Match = section.match(/^<h1[^>]*>([\s\S]*?)<\/h1>/i);
    if (!h1Match) return;
    const h1Text = cleanText_(stripHtml_(h1Match[1]));
    const dateMatch = h1Text.match(/(\d{1,2})\.(\d{1,2})(?:\.(20\d{2}))?/);
    if (!dateMatch) return;

    const day = Number(dateMatch[1]);
    const month = Number(dateMatch[2]);
    const year = dateMatch[3] ? Number(dateMatch[3]) : baseYear;
    if (month < 1 || month > 12 || day < 1 || day > 31) return;

    const timeMatch = h1Text.match(/(\d{1,2})[.:](\d{2})\s*[-–]\s*(\d{1,2})[.:](\d{2})/);
    const startTime = timeMatch ? `${pad2_(timeMatch[1])}:${timeMatch[2]}` : '17:30';
    const endTime = timeMatch ? `${pad2_(timeMatch[3])}:${timeMatch[4]}` : '21:00';

    const restHtml = section.slice(h1Match[0].length).split(/<hr\b/i)[0];
    const h2Match = restHtml.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
    const theme = h2Match ? cleanText_(stripHtml_(h2Match[1])) : '';
    const afterH2 = h2Match ? restHtml.slice(restHtml.indexOf(h2Match[0]) + h2Match[0].length) : restHtml;

    const noteBlocks = [];
    const liMatches = afterH2.match(/<li[^>]*>[\s\S]*?<\/li>/gi) || [];
    liMatches.forEach((li) => {
      const t = cleanText_(stripHtml_(li));
      if (t) noteBlocks.push(t);
    });
    const pMatches = afterH2.match(/<p[^>]*>[\s\S]*?<\/p>/gi) || [];
    pMatches.forEach((p) => {
      const t = cleanText_(stripHtml_(p));
      if (t) noteBlocks.push(t);
    });
    const notesText = truncateMultiline_(noteBlocks.join('\n\n'), 1500);

    const priceMatch = notesText.match(/(\d+(?:[.,]\d{1,2})?\s*€)/);
    const price = priceMatch ? cleanText_(priceMatch[1]) : '';

    const isNoGroup = /ei\s+ryhmäopetusta/i.test(theme);
    const title = theme
      ? (isNoGroup ? `Bondage playnight (${theme})` : `Bondage playnight — ${theme}`)
      : 'Bondage playnight';

    const type = isNoGroup ? 'open_play' : 'class';
    const beginner = /alkeet|ei\s+taitovaatimuksia|aloittelija|beginner/i.test(`${theme} ${notesText}`);
    const startDate = formatYmd_(year, month, day);

    byDate[startDate] = true;
    results.push({
      event_id: `clubmore-${startDate}`,
      city: CONFIG.DEFAULT_CITY,
      org: 'club_more',
      org_name: 'Club More',
      title,
      type,
      beginner_friendly: beginner ? 'TRUE' : 'FALSE',
      start_date: startDate,
      end_date: startDate,
      start_time: startTime,
      end_time: endTime,
      location: 'Vallila',
      status: 'open',
      price,
      notes: notesText,
      url: CONFIG.SOURCES.CLUB_MORE_PAGE,
      source_url: CONFIG.SOURCES.CLUB_MORE_PAGE,
      last_seen: today,
    });
  });

  // Also check /kalenteri/ for future Bondage playnight dates not yet detailed on /bondageplaynight/
  try {
    const calHtml = fetchText_(CONFIG.SOURCES.CLUB_MORE_CALENDAR);
    const liEvents = calHtml.match(/<li[^>]*itemtype="http:\/\/schema\.org\/Event"[^>]*>[\s\S]*?<\/li>/gi) || [];
    liEvents.forEach((li) => {
      const nameMatch = li.match(/itemprop="name"[^>]*>([\s\S]*?)<\//i);
      const name = nameMatch ? cleanText_(stripHtml_(nameMatch[1])) : '';
      if (!/bondage\s*playnight/i.test(name)) return;

      const sdMatch = li.match(/itemprop="startDate"[^>]*content="([^"]+)"/i);
      if (!sdMatch) return;
      const dt = new Date(sdMatch[1]);
      if (isNaN(dt.getTime())) return;

      const startDate = Utilities.formatDate(dt, CONFIG.TIMEZONE, 'yyyy-MM-dd');
      if (byDate[startDate]) return;
      byDate[startDate] = true;

      const timeRange = name.match(/(\d{1,2})[.:](\d{2})\s*[-–]\s*(\d{1,2})[.:](\d{2})/);
      const startTime = timeRange ? `${pad2_(timeRange[1])}:${timeRange[2]}` : Utilities.formatDate(dt, CONFIG.TIMEZONE, 'HH:mm');
      const endTime = timeRange ? `${pad2_(timeRange[3])}:${timeRange[4]}` : '21:00';

      results.push({
        event_id: `clubmore-${startDate}`,
        city: CONFIG.DEFAULT_CITY,
        org: 'club_more',
        org_name: 'Club More',
        title: 'Bondage playnight',
        type: 'open_play',
        beginner_friendly: 'FALSE',
        start_date: startDate,
        end_date: startDate,
        start_time: startTime,
        end_time: endTime,
        location: 'Vallila',
        status: 'open',
        price: '10 €',
        notes: '',
        url: CONFIG.SOURCES.CLUB_MORE_PAGE,
        source_url: CONFIG.SOURCES.CLUB_MORE_CALENDAR,
        last_seen: today,
      });
    });
  } catch (e) {
    Logger.log('Club More /kalenteri/ skipped: ' + e);
  }

  return results;
}

// ============================================================================
// 6. Unisex Tampere (The Events Calendar REST API)
// ============================================================================

function htmlToLinesText_(html) {
  const s = decodeEntities_(
    String(html || '')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<br\s*\/?>|<\/(?:p|h[1-6]|li|div)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  );
  return s
    .split('\n')
    .map((ln) => cleanText_(ln))
    .filter((ln) => ln)
    .join('\n');
}

function formatUnisexPrice_(rawCost) {
  const c = cleanText_(rawCost);
  if (!c) return '';
  const mRange = c.match(/^(\d+(?:[.,]\d{1,2})?)\s*€?\s*[-–—]\s*(\d+(?:[.,]\d{1,2})?)\s*€$/);
  if (mRange) return `${mRange[1]}–${mRange[2]} €`;
  const mSingle = c.match(/^(\d+(?:[.,]\d{1,2})?)\s*€$/);
  if (mSingle) return `${mSingle[1]} €`;
  return c;
}

function extractUnisexTheme_(descLinesText) {
  const m1 = descLinesText.match(/Opetusteemana:?\s*([^.\n]+?)(?:\.|\s+Sidontakellarissa|$)/i);
  if (m1) {
    let theme = m1[1].replace(/^[\s:\-–—]+|[\s:\-–—]+$/g, '');
    if (theme.length > 70) {
      const short = theme.split(/\s*[–—:]\s*|\s+-\s+/)[0].trim();
      if (short.length >= 4 && short.length <= 70) theme = short;
    }
    return theme;
  }

  let m2 = descLinesText.match(
    /Sidonnan\s+workshop[^\n]{0,60}?klo\.?\s*\d{1,2}[:.]\d{2}\s*[-–—]\s*\d{1,2}[:.]\d{2}\s*[–—-]\s*([^\n]+)/i
  );
  if (!m2) {
    m2 = descLinesText.match(/Sidonnan\s+workshop[^\n]{0,40}?\s+[–—-]\s+([^\n]+)/i);
  }
  if (m2) {
    let theme = m2[1].replace(/^[\s:\-–—]+|[\s:\-–—]+$/g, '');
    if (theme.length > 80) {
      theme = theme.split(/(?<=[.!?])\s+/)[0].trim();
    }
    return theme;
  }
  return '';
}

function scrapeUnisexTampere_(today) {
  const monthStart = today.slice(0, 7) + '-01';
  const ropeKwRe = /shibari|kinbaku|kinkabu|k[oö]ysi|sidon|sitomis|bondage|rope/i;
  const titleFallbackRe = /shibari|kinbaku|sidontakellari|sidonnan\s+workshop|k[oö]ysisidon|k[oö]ysikellari|k[oö]ysity[oö]paja|k[oö]ysiworkshop|k[oö]ysipikadeitit|k[oö]ysitreffit/i;

  const rawEvents = [];
  let page = 1;
  const maxPages = 10;
  while (page <= maxPages) {
    const url = `${CONFIG.SOURCES.UNISEX_API}?per_page=50&start_date=${encodeURIComponent(monthStart)}&page=${page}`;
    const resp = UrlFetchApp.fetch(url, {
      muteHttpExceptions: true,
      headers: { 'User-Agent': CONFIG.USER_AGENT },
    });
    const code = resp.getResponseCode();
    if (code === 404) break;
    if (code < 200 || code >= 300) {
      throw new Error(`Unisex API HTTP ${code} on page ${page}`);
    }
    const data = JSON.parse(resp.getContentText());
    if (!data || !Array.isArray(data.events) || !data.events.length) break;
    data.events.forEach((ev) => rawEvents.push(ev));
    const totalPages = Number(data.total_pages || 1);
    if (page >= totalPages) break;
    page++;
  }

  const results = [];
  rawEvents.forEach((ev) => {
    if (!ev || typeof ev !== 'object') return;
    const rawTitle = cleanText_(decodeEntities_(String(ev.title || '')));
    if (!rawTitle) return;

    const catSlugs = (Array.isArray(ev.categories) ? ev.categories : [])
      .filter((c) => c && typeof c === 'object')
      .map((c) => String(c.slug || '').toLowerCase());
    const tagSlugs = (Array.isArray(ev.tags) ? ev.tags : [])
      .filter((t) => t && typeof t === 'object')
      .map((t) => String(t.slug || '').toLowerCase());

    const rawDesc = String(ev.description || '');
    const descLinesText = htmlToLinesText_(rawDesc);
    const descPlain = cleanText_(descLinesText);
    const descReadable = htmlToReadableText_(rawDesc);
    const haystack = `${rawTitle} ${tagSlugs.join(' ')} ${descPlain}`;

    const inRopeCat = catSlugs.indexOf('koysisidontaa') !== -1 && ropeKwRe.test(haystack);
    const inTitleFallback = titleFallbackRe.test(rawTitle);
    if (!inRopeCat && !inTitleFallback) return;

    let title = rawTitle;
    if (/^(?:Sidontakellari|Sidonnan\s+workshop)$/i.test(rawTitle)) {
      const theme = extractUnisexTheme_(descLinesText);
      if (theme && rawTitle.toLowerCase().indexOf(theme.toLowerCase()) === -1) {
        title = `${rawTitle} — ${theme}`;
      }
    }

    const sdRaw = String(ev.start_date || '');
    if (sdRaw.length < 10) return;
    const edRaw = String(ev.end_date || sdRaw);
    const startDate = sdRaw.slice(0, 10);
    const endDate = edRaw.length >= 10 ? edRaw.slice(0, 10) : startDate;
    const allDay = ev.all_day === true;
    const startTime = !allDay && sdRaw.length >= 16 ? sdRaw.slice(11, 16) : '';
    const endTime = !allDay && edRaw.length >= 16 ? edRaw.slice(11, 16) : '';

    const isOpenPlay = /pikadeitit|treffit|\bjam\b|jamit|vapaa\s+sidonta|rope\s+friday|open\s+play/i.test(title);
    const beginner =
      /alkeet|alkeiskurssi|minialkeet|aloittelija|beginner|perusteet|matalan\s+kynnyksen|bedroom\s+bondage|intiimin\s+sidonnan/i.test(`${title} ${descPlain}`) &&
      !/jatko|semenawa|vain\s+kokeneille|advanced/i.test(title);

    const evStatusRaw = String(ev.event_status || '').toLowerCase();
    let status = 'open';
    if (evStatusRaw === 'canceled' || /\b(?:cancelled|canceled|peruttu)\b/i.test(title)) {
      status = 'cancelled';
    } else if (/sold\s*out|loppuunmyyty/i.test(title)) {
      status = 'sold_out';
    } else if (/\bfull\b|täynnä/i.test(title)) {
      status = 'full';
    }

    const venue = ev.venue && typeof ev.venue === 'object' ? ev.venue : {};
    const city = cleanText_(String(venue.city || '')) || 'Tampere';
    const locParts = [cleanText_(String(venue.venue || '')), cleanText_(String(venue.address || ''))].filter(Boolean);
    const location = locParts.length ? locParts.join(', ') : 'Unisex, Rautatienkatu 22';

    results.push({
      event_id: `unisex-${ev.id || slugify_(`${startDate}-${title}`)}`,
      city: city,
      org: 'unisex_tampere',
      org_name: 'Unisex Tampere',
      title: title,
      type: isOpenPlay ? 'open_play' : 'class',
      beginner_friendly: beginner ? 'TRUE' : 'FALSE',
      start_date: startDate,
      end_date: endDate,
      start_time: startTime,
      end_time: endTime,
      location: location,
      status: status,
      price: formatUnisexPrice_(String(ev.cost || '')),
      notes: truncateMultiline_(descReadable, 1500),
      url: sanitizeUrl_(String(ev.url || '')) || CONFIG.SOURCES.UNISEX_PAGE,
      source_url: CONFIG.SOURCES.UNISEX_PAGE,
      last_seen: today,
    });
  });

  return results;
}

// ============================================================================
// 7. Rihmos (Tampere + visiting-city blocks like "RIKU GOES TURKU")
// ============================================================================

const FI_WEEKDAYS_ = { ma: 1, ti: 2, ke: 3, to: 4, pe: 5, la: 6, su: 0 };

function rihmosNormYear_(yrStr) {
  const y = Number(yrStr);
  return y < 100 ? 2000 + y : y;
}

function rihmosExtractTime_(text) {
  const cleaned = String(text || '').replace(/\([^)]*ovet\s+auki[^)]*\)/gi, ' ');
  const mRange = cleaned.match(/(?:klo\.?\s*)?(\d{1,2})(?:[:.](\d{2}))?\s*[-–—]\s*(\d{1,2})(?:[:.](\d{2}))?/i);
  if (mRange) {
    const sh = Number(mRange[1]);
    const sm = Number(mRange[2] || 0);
    const eh = Number(mRange[3]);
    const em = Number(mRange[4] || 0);
    if (sh >= 0 && sh <= 23 && sm >= 0 && sm <= 59 && eh >= 0 && eh <= 23 && em >= 0 && em <= 59) {
      return [pad2_(sh) + ':' + pad2_(sm), pad2_(eh) + ':' + pad2_(em)];
    }
  }
  const mOpen = cleaned.match(/klo\.?\s*(\d{1,2})(?:[:.](\d{2}))?\s*→/i);
  if (mOpen) {
    const sh = Number(mOpen[1]);
    const sm = Number(mOpen[2] || 0);
    if (sh >= 0 && sh <= 23 && sm >= 0 && sm <= 59) {
      return [pad2_(sh) + ':' + pad2_(sm), ''];
    }
  }
  return ['', ''];
}

function rihmosExtractPrice_(anchorText) {
  if (!anchorText) return '';
  const sliding = [];
  const slRe = /→\s*(\d+(?:[.,]\d{1,2})?)\s*€/g;
  let sm;
  while ((sm = slRe.exec(anchorText)) !== null) {
    sliding.push(Number(sm[1].replace(',', '.')));
  }
  if (sliding.length >= 2) {
    sliding.sort((a, b) => a - b);
    const lo = sliding[0];
    const hi = sliding[sliding.length - 1];
    const fmt = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace('.', ','));
    return lo !== hi ? `${fmt(lo)}–${fmt(hi)} €` : `${fmt(lo)} €`;
  }

  const mPair = anchorText.match(/(\d+(?:[.,]\d{1,2})?)\s*€\s*\/\s*(?:osallistuja|hlö)[^•|\n]{0,30}?(\d+(?:[.,]\d{1,2})?)\s*€\s*\/\s*pari/i);
  if (mPair) return `${mPair[1]} € / ${mPair[2]} € (pari)`;

  const mUnit = anchorText.match(/(\d+(?:[.,]\d{1,2})?)\s*€\s*\/\s*(pari|osallistuja|hlö)/i);
  if (mUnit) {
    return mUnit[2].toLowerCase() === 'pari' ? `${mUnit[1]} € / pari` : `${mUnit[1]} €`;
  }

  const mAny = anchorText.match(/(\d+(?:[.,]\d{1,2})?)\s*€/);
  return mAny ? `${mAny[1]} €` : '';
}

function rihmosInferYearAndHealDate_(wdStr, day, month, explicitYear, currentYear, currentMonth, anchorText) {
  let year;
  if (explicitYear) {
    year = rihmosNormYear_(explicitYear);
  } else {
    const ayRe = new RegExp(`\\b${day}\\.${month}\\.(\\d{2,4})\\b`);
    const mAy = anchorText ? anchorText.match(ayRe) : null;
    if (mAy) {
      year = rihmosNormYear_(mAy[1]);
    } else {
      year = currentMonth && month < currentMonth ? currentYear + 1 : currentYear;
    }
  }

  const targetWd = FI_WEEKDAYS_[String(wdStr || '').toLowerCase()];
  if (targetWd !== undefined) {
    const dt = new Date(Date.UTC(year, month - 1, day));
    if (dt.getUTCMonth() + 1 !== month || dt.getUTCDate() !== day || dt.getUTCDay() !== targetWd) {
      if (anchorText) {
        const candRe = new RegExp(`\\b${wdStr}\\s+(\\d{1,2})\\.(\\d{1,2})\\.(?:(\\d{2,4}))?`, 'gi');
        let cm;
        while ((cm = candRe.exec(anchorText)) !== null) {
          const cd = Number(cm[1]);
          const cmo = Number(cm[2]);
          const cy = cm[3] ? rihmosNormYear_(cm[3]) : year;
          const cdt = new Date(Date.UTC(cy, cmo - 1, cd));
          if (cdt.getUTCMonth() + 1 === cmo && cdt.getUTCDate() === cd && cdt.getUTCDay() === targetWd) {
            return [cy, cmo, cd];
          }
        }
      }
    }
  }
  return [year, month, day];
}

function rihmosStatus_(text) {
  if (/peruttu|cancel(?:led|ed)?/i.test(text)) return 'cancelled';
  if (/loppuunmyyty|sold\s*out/i.test(text)) return 'sold_out';
  if (/\btäynnä\b|\bfull\b/i.test(text)) return 'full';
  return 'open';
}

function rihmosBuildEvent_(opts) {
  const isOpenPlay = /\bjam\b|jamit|bileet/i.test(opts.rawTitle);
  const beginner =
    /alkeis|alkeet|matalan\s+kynnyksen|jamit|\bjam\b|makuuhuone/i.test(opts.rawTitle) &&
    !/vain\s+kokeneille|advanced/i.test(opts.rawTitle);
  const cleanedAnchor = opts.anchorText
    ? cleanMultiline_(opts.anchorText)
    : '';
  const anchorLower = cleanText_(cleanedAnchor).toLowerCase();
  const rawTitleClean = cleanText_(opts.rawTitle);
  const titlePrefixRe = rawTitleClean
    ? new RegExp(`^${rawTitleClean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[—–:\\-]?\\s*`, 'i')
    : null;
  const notesParts = [];
  const seenNotes = {};
  opts.inlineNotes.forEach((n) => {
    let cleanedN = cleanText_(n);
    if (titlePrefixRe) {
      cleanedN = cleanText_(cleanedN.replace(titlePrefixRe, ''));
    }
    if (!cleanedN) return;
    const key = cleanedN.toLowerCase();
    if (anchorLower.indexOf(key) !== -1 || seenNotes[key]) return;
    seenNotes[key] = true;
    notesParts.push(cleanedN);
  });
  if (cleanedAnchor) {
    notesParts.push(cleanedAnchor);
  }
  const url = opts.anchorId ? `${CONFIG.SOURCES.RIHMOS}#${opts.anchorId}` : CONFIG.SOURCES.RIHMOS_CALENDAR;

  return {
    event_id: `rihmos-${opts.startDate}-${slugify_(opts.title).slice(0, 40)}`,
    city: opts.city,
    org: 'rihmos',
    org_name: 'Rihmos',
    title: cleanText_(opts.title),
    type: isOpenPlay ? 'open_play' : 'class',
    beginner_friendly: beginner ? 'TRUE' : 'FALSE',
    start_date: opts.startDate,
    end_date: opts.startDate,
    start_time: opts.startTime,
    end_time: opts.endTime,
    location: opts.location,
    status: rihmosStatus_(opts.statusText),
    price: rihmosExtractPrice_(opts.anchorText),
    notes: truncateMultiline_(notesParts.join('\n\n'), 1500),
    url: sanitizeUrl_(url) || CONFIG.SOURCES.RIHMOS_CALENDAR,
    source_url: CONFIG.SOURCES.RIHMOS_CALENDAR,
    last_seen: opts.today,
  };
}

function scrapeRihmos_(today) {
  const html = UrlFetchApp.fetch(CONFIG.SOURCES.RIHMOS, {
    headers: { 'User-Agent': CONFIG.USER_AGENT },
  }).getContentText();

  // Pre-index in-page anchor sections (lowercased keys)
  const anchors = {};
  const anchorRe = /<div[^>]+data-scroll-id="([^"]+)"[^>]*>([\s\S]*?)(?=<div[^>]+data-scroll-id=|<hr\b)/gi;
  let am;
  while ((am = anchorRe.exec(html)) !== null) {
    const aid = am[1].trim().toLowerCase();
    const bodyText = htmlToReadableText_(am[2]);
    if (aid && bodyText) anchors[aid] = bodyText;
  }

  const calMatch = html.match(/<div[^>]+data-scroll-id="kalenteri"[\s\S]*?(?=<div[^>]+data-scroll-id="ilmo")/i);
  if (!calMatch) throw new Error('Could not locate #kalenteri section on rihmos.fi');

  const calHtml = calMatch[0];
  const todayY = Number(today.slice(0, 4));
  const todayM = Number(today.slice(5, 7));
  let currentMonth = null;
  let currentYear = null;
  let visitCity = null;
  let visitPrefix = '';
  let visitLocation = '';
  const visitPendingLocIndices = [];

  const results = [];
  const containers = calHtml.split(/(?=<div[^>]+class="container-component[^"]*")/i);

  containers.forEach((chunk) => {
    const cm = chunk.match(/^<div[^>]+class="([^"]*container-component[^"]*)"/i);
    if (!cm) return;
    if (cm[1].indexOf('style-7') === -1) {
      visitCity = null;
      visitPrefix = '';
      visitLocation = '';
      visitPendingLocIndices.length = 0;
    }

    const pRe = /<p[^>]*class="([^"]*)"[^>]*>([\s\S]*?)<\/p>/gi;
    let pm;
    while ((pm = pRe.exec(chunk)) !== null) {
      const pCls = pm[1];
      const pInner = pm[2];

      if (pCls.indexOf('style-16') !== -1) {
        const plainP = cleanText_(stripHtml_(pInner));
        const gm = plainP.match(/RIKU\s+GOES\s+([A-ZÄÖÅa-zäöå]+)/i);
        if (gm) {
          visitCity = gm[1].charAt(0).toUpperCase() + gm[1].slice(1).toLowerCase();
          visitPrefix = `Riku goes ${visitCity}`;
          visitLocation = '';
          visitPendingLocIndices.length = 0;
        }
        continue;
      }

      if (pCls.indexOf('style-2') !== -1) {
        const plainP = cleanText_(stripHtml_(pInner));
        const firstWord = plainP ? plainP.split(/\s+/)[0].toLowerCase().replace(/[^a-zäö]/g, '') : '';
        if (MONTHS[firstWord]) {
          const newM = MONTHS[firstWord];
          if (currentYear === null) {
            if (newM < todayM - 2) currentYear = todayY + 1;
            else if (newM > todayM + 9) currentYear = todayY - 1;
            else currentYear = todayY;
          } else if (currentMonth !== null && newM < currentMonth) {
            currentYear++;
          }
          currentMonth = newM;
          visitCity = null;
          visitPrefix = '';
          visitLocation = '';
          visitPendingLocIndices.length = 0;
        }
        continue;
      }

      if (pCls.indexOf('style-4') === -1) continue;

      // Split by <span class="p"> so nested <span> tags (e.g. colored ◆/★) never truncate a block
      const pParts = pInner.split(/<span[^>]*class="p"[^>]*>/i);
      const spans = pParts.length > 1 ? pParts.slice(1).filter((x) => cleanText_(stripHtml_(x))) : [pInner];

      spans.forEach((sp) => {
        if (visitCity) {
          const spNorm = sp.replace(/(\d{1,2}\.\d{2}|→)\s*(?=<strong><a|<a)/gi, '$1<SPLIT>');
          spNorm.split('<SPLIT>').forEach((sub) => {
            if (!cleanText_(stripHtml_(sub))) return;
            const linkM = sub.match(/<a[^>]+href="#([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
            if (!linkM) return;
            const anchorId = linkM[1].trim();
            const rawTitle = cleanText_(stripHtml_(linkM[2])).replace(/:+$/, '').trim();
            const subPlain = cleanText_(stripHtml_(sub.replace(/<br\s*\/?>/gi, ' ')));
            const dm = subPlain.match(/\b(Ma|Ti|Ke|To|Pe|La|Su)\s+(\d{1,2})\.(\d{1,2})\.(?:(\d{2,4}))?/i);
            if (!dm) return;

            const anchorText = anchors[anchorId.toLowerCase()] || '';
            const [y, mNum, dNum] = rihmosInferYearAndHealDate_(
              dm[1], Number(dm[2]), Number(dm[3]), dm[4], currentYear || todayY, currentMonth, anchorText
            );
            const startDate = formatYmd_(y, mNum, dNum);
            const [st, et] = rihmosExtractTime_(subPlain);

            if (!visitLocation && anchorText) {
              const lm = anchorText.match(/([A-ZÄÖÅ][a-zäöå]+(?:katu|tie)\s+\d+(?:\s*\([^)]+\))?)/);
              if (lm) {
                visitLocation = cleanText_(lm[1]);
                visitPendingLocIndices.forEach((idx) => {
                  results[idx].location = visitLocation;
                });
                visitPendingLocIndices.length = 0;
              }
            }
            const loc = visitLocation || visitCity;
            const inlineNotes = [];
            const emM = sub.match(/<mark[^>]*>([\s\S]*?)<\/mark>/i);
            if (emM) inlineNotes.push(stripHtml_(emM[1]));

            const fullTitle = rawTitle ? `${visitPrefix} — ${rawTitle}` : visitPrefix;
            if (!visitLocation) visitPendingLocIndices.push(results.length);
            results.push(rihmosBuildEvent_({
              today: today,
              startDate: startDate,
              startTime: st,
              endTime: et,
              title: fullTitle,
              rawTitle: rawTitle,
              city: visitCity,
              location: loc,
              anchorId: anchorId,
              anchorText: anchorText,
              inlineNotes: inlineNotes,
              statusText: subPlain,
            }));
          });
        } else {
          const lines = sp
            .split(/<br\s*\/?>/i)
            .map((ln) => cleanText_(stripHtml_(ln)))
            .filter(Boolean);
          if (!lines.length) return;
          const dm = lines[0].match(/^(MA|TI|KE|TO|PE|LA|SU)\s+(\d{1,2})\.(\d{1,2})\.(?:(\d{2,4}))?(?:\s|$)/i);
          if (!dm) return;

          const linkM = sp.match(/<a[^>]+href="#([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
          const anchorId = linkM ? linkM[1].trim() : '';
          let mainTitle = linkM ? cleanText_(stripHtml_(linkM[2])) : '';
          if (!mainTitle && lines.length >= 2) {
            mainTitle = lines[1].replace(/^[◆◉★•\s]+/, '').trim();
          }
          if (!mainTitle) return;

          const anchorText = anchors[anchorId.toLowerCase()] || '';
          const [y, mNum, dNum] = rihmosInferYearAndHealDate_(
            dm[1], Number(dm[2]), Number(dm[3]), dm[4], currentYear || todayY, currentMonth, anchorText
          );
          const startDate = formatYmd_(y, mNum, dNum);
          const blockPlain = lines.join(' ');

          const subItems = [];
          lines.slice(1).forEach((ln) => {
            if (ln.indexOf('◆') !== -1) {
              const [stSub, etSub] = rihmosExtractTime_(ln);
              if (stSub && etSub) {
                const subName = ln
                  .replace(/^[◆◉★•\s]+/, '')
                  .replace(/\s*klo\.?\s*\d{1,2}(?:[:.]\d{2})?\s*[-–—]\s*\d{1,2}(?:[:.]\d{2})?.*$/i, '')
                  .trim();
                if (subName) subItems.push([subName, stSub, etSub]);
              }
            }
          });

          const inlineNotes = [];
          lines.slice(1).forEach((ln) => {
            if (/kuvaaminen|fasilitoija|early\s+bird/i.test(ln)) {
              inlineNotes.push(ln.replace(/^[◆◉★•\s]+/, ''));
            }
          });

          if (subItems.length >= 2) {
            subItems.forEach(([subName, stSub, etSub]) => {
              const evTitle = `${mainTitle}: ${subName}`;
              results.push(rihmosBuildEvent_({
                today: today,
                startDate: startDate,
                startTime: stSub,
                endTime: etSub,
                title: evTitle,
                rawTitle: evTitle,
                city: 'Tampere',
                location: 'Rihmos, Näsilinnankatu 22 A',
                anchorId: anchorId,
                anchorText: anchorText,
                inlineNotes: inlineNotes,
                statusText: blockPlain,
              }));
            });
          } else {
            const [st, et] = rihmosExtractTime_(blockPlain);
            results.push(rihmosBuildEvent_({
              today: today,
              startDate: startDate,
              startTime: st,
              endTime: et,
              title: mainTitle,
              rawTitle: mainTitle,
              city: 'Tampere',
              location: 'Rihmos, Näsilinnankatu 22 A',
              anchorId: anchorId,
              anchorText: anchorText,
              inlineNotes: inlineNotes,
              statusText: blockPlain,
            }));
          }
        }
      });
    }
  });

  return results;
}

// ============================================================================
// Sheet I/O & Security Helpers
// ============================================================================

function readSheetObjects_(sheet, columns) {
  if (!sheet) return [];
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const values = sheet.getRange(2, 1, lastRow - 1, columns.length).getValues();
  return values
    .filter((row) => row.some((cell) => String(cell).trim() !== ''))
    .map((row) => {
      const obj = {};
      columns.forEach((col, i) => {
        let val = row[i];
        if (val instanceof Date) {
          if (col === 'start_date' || col === 'end_date' || col === 'last_seen') {
            val = Utilities.formatDate(val, CONFIG.TIMEZONE, 'yyyy-MM-dd');
          } else if (col === 'start_time' || col === 'end_time') {
            val = Utilities.formatDate(val, CONFIG.TIMEZONE, 'HH:mm');
          } else {
            val = val.toISOString();
          }
        }
        obj[col] = stripFormulaGuard_(val);
      });
      return obj;
    });
}

function writeSheetObjects_(sheet, columns, rows) {
  const lastRow = sheet.getLastRow();
  if (lastRow > 1) {
    sheet.getRange(2, 1, lastRow - 1, columns.length).clearContent();
  }
  if (!rows.length) return;

  const matrix = rows.map((obj) => columns.map((col) => safeCell_(obj[col])));
  const range = sheet.getRange(2, 1, matrix.length, columns.length);
  range.setNumberFormat('@STRING@');
  range.setValues(matrix);
}

function safeCell_(val) {
  if (val === undefined || val === null) return '';
  if (typeof val === 'boolean') return val ? 'TRUE' : 'FALSE';
  const s = String(val);
  if (/^[=+\-@\t\r]/.test(s)) {
    return "'" + s;
  }
  return s;
}

function stripFormulaGuard_(val) {
  if (val === undefined || val === null) return '';
  if (typeof val === 'boolean') return val ? 'TRUE' : 'FALSE';
  const s = String(val);
  if (s.length >= 2 && s[0] === "'" && /^[=+\-@\t\r]/.test(s[1])) {
    return s.slice(1);
  }
  return s;
}

function sanitizeUrl_(raw) {
  if (!raw) return '';
  const s = String(raw).trim();
  if (!/^https:\/\//i.test(s)) return '';
  const hostMatch = s.match(/^https:\/\/([^/:?#]+)/i);
  if (!hostMatch) return '';
  const host = hostMatch[1].toLowerCase();
  if (CONFIG.ALLOWED_DOMAINS.indexOf(host) === -1) return '';
  return s;
}

function resolveUrl_(href, base) {
  const s = String(href || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  const originMatch = base.match(/^(https?:\/\/[^/]+)/i);
  const origin = originMatch ? originMatch[1] : '';
  if (s.startsWith('/')) return origin + s;
  return origin + '/' + s;
}

function normalizeEvent_(ev) {
  return {
    event_id: cleanText_(ev.event_id),
    city: cleanText_(ev.city) || CONFIG.DEFAULT_CITY,
    org: cleanText_(ev.org),
    org_name: cleanText_(ev.org_name),
    title: cleanText_(ev.title),
    type: ev.type === 'class' ? 'class' : 'open_play',
    beginner_friendly: isTruthy_(ev.beginner_friendly) ? 'TRUE' : 'FALSE',
    start_date: cleanText_(ev.start_date),
    end_date: cleanText_(ev.end_date) || cleanText_(ev.start_date),
    start_time: cleanText_(ev.start_time),
    end_time: cleanText_(ev.end_time),
    location: cleanText_(ev.location),
    status: normalizeStatus_(ev.status),
    price: cleanText_(ev.price),
    notes: cleanMultiline_(ev.notes),
    url: sanitizeUrl_(ev.url) || sanitizeUrl_(ev.source_url),
    source_url: sanitizeUrl_(ev.source_url),
    last_seen: cleanText_(ev.last_seen),
  };
}

function normalizeStatus_(s) {
  const v = String(s || 'open').trim().toLowerCase();
  if (v === 'full' || v === 'sold_out' || v === 'cancelled') return v;
  return 'open';
}

function sortEvents_(events) {
  return events.slice().sort((a, b) => {
    const dc = String(a.start_date || '').localeCompare(String(b.start_date || ''));
    if (dc !== 0) return dc;
    const tc = String(a.start_time || '99:99').localeCompare(String(b.start_time || '99:99'));
    if (tc !== 0) return tc;
    return String(a.title || '').localeCompare(String(b.title || ''));
  });
}

function extractSquarespaceTextBlocks_(html) {
  const marker = 'data-sqsp-text-block-content>';
  const results = [];
  let idx = 0;
  while ((idx = html.indexOf(marker, idx)) !== -1) {
    const start = idx + marker.length;
    let depth = 1;
    let cursor = start;
    while (depth > 0 && cursor < html.length) {
      const nextOpen = html.indexOf('<div', cursor);
      const nextClose = html.indexOf('</div>', cursor);
      if (nextClose === -1) break;
      if (nextOpen !== -1 && nextOpen < nextClose) {
        depth++;
        cursor = nextOpen + 4;
      } else {
        depth--;
        if (depth === 0) {
          results.push(html.slice(start, nextClose));
        }
        cursor = nextClose + 6;
      }
    }
    idx = cursor;
  }
  return results;
}

function stripHtml_(html) {
  return decodeEntities_(
    String(html || '')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<\/(p|li|div|h[1-6])>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  );
}

function decodeEntities_(s) {
  return String(s || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#8211;|&ndash;/gi, '–')
    .replace(/&#8212;|&mdash;/gi, '—')
    .replace(/&#8217;|&rsquo;/gi, '’')
    .replace(/&#8220;|&ldquo;/gi, '“')
    .replace(/&#8221;|&rdquo;/gi, '”')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
}

function cleanText_(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function cleanMultiline_(s) {
  return String(s || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((ln) => ln.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function truncate_(s, maxLen) {
  const clean = cleanText_(s);
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen - 1).replace(/\s+\S*$/, '') + '…';
}

function truncateMultiline_(s, maxLen) {
  const clean = cleanMultiline_(s);
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen - 1).replace(/\s+\S*$/, '').trim() + '…';
}

function htmlToReadableText_(html) {
  const s = String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<span[^>]*class="p"[^>]*>/gi, '\n\n')
    .replace(/<\/(?:p|div|h[1-6]|blockquote)>/gi, '\n\n')
    .replace(/<\/li>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n')
    .replace(/<\/(?:td|th)>/gi, ' ')
    .replace(/<[^>]+>/g, '');
  return cleanMultiline_(decodeEntities_(s));
}

function slugify_(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/ä/g, 'a')
    .replace(/ö/g, 'o')
    .replace(/å/g, 'a')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function pad2_(n) {
  return String(Number(n)).padStart(2, '0');
}

function formatYmd_(y, m, d) {
  return `${y}-${pad2_(m)}-${pad2_(d)}`;
}

function formatDateLocal_(dt) {
  return Utilities.formatDate(dt, CONFIG.TIMEZONE, 'yyyy-MM-dd');
}

function isValidIsoDate_(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '').trim());
}

function isValidTime_(s) {
  return /^\d{2}:\d{2}$/.test(String(s || '').trim());
}

function isTruthy_(v) {
  const s = String(v || '').trim().toLowerCase();
  return s === 'true' || s === 'yes' || s === '1';
}
