(function () {
  'use strict';

  var cfg = window.SHIBARI_CALENDAR_CONFIG;
  var TZ = (cfg && cfg.timezone) || 'Europe/Helsinki';
  var ALLOWED_DOMAINS = (cfg && cfg.allowedDomains) || [];
  var ORGS = (cfg && cfg.organizations) || [];
  var ORG_MAP = {};
  ORGS.forEach(function (o) { ORG_MAP[o.id] = o; });

  var DAY_NAMES = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
  var MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var MONTH_LONG = [
    'JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE',
    'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER',
  ];

  var state = {
    events: [],
    syncedAt: null,
    tab: 'list',
    city: 'all',
    timePreset: 'all',
    typeFilter: 'all',
    selectedOrgs: [],
    search: '',
    hideUnavailable: false,
    showPast: false,
    expandedIds: {},
  };

  var toastTimer = null;

  function sanitizeUrl(raw) {
    if (!raw) return '';
    try {
      var parsed = new URL(String(raw).trim());
      if (parsed.protocol !== 'https:') return '';
      if (ALLOWED_DOMAINS.indexOf(parsed.hostname.toLowerCase()) === -1) return '';
      return parsed.href;
    } catch (e) {
      return '';
    }
  }

  function showToast(msg) {
    var el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      el.classList.add('hidden');
    }, 3500);
  }

  function getHelsinkiTodayISO() {
    try {
      var fmt = new Intl.DateTimeFormat('en-CA', {
        timeZone: TZ,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      });
      return fmt.format(new Date());
    } catch (e) {
      return new Date().toISOString().slice(0, 10);
    }
  }

  function parseISODate(iso) {
    var parts = String(iso).split('-');
    return new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
  }

  function toISODate(dt) {
    return (
      dt.getFullYear() + '-' +
      String(dt.getMonth() + 1).padStart(2, '0') + '-' +
      String(dt.getDate()).padStart(2, '0')
    );
  }

  function getWeekBounds(todayISO) {
    var d = parseISODate(todayISO);
    var dow = (d.getDay() + 6) % 7; // Mon=0 .. Sun=6
    var start = new Date(d.getFullYear(), d.getMonth(), d.getDate() - dow);
    var end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6);
    return { start: toISODate(start), end: toISODate(end) };
  }

  var TODAY_ISO = getHelsinkiTodayISO();
  var WEEK_BOUNDS = getWeekBounds(TODAY_ISO);
  var MONTH_PREFIX = TODAY_ISO.slice(0, 7);
  var MONTH_START_ISO = MONTH_PREFIX + '-01';

  function getTheme() {
    return document.documentElement.getAttribute('data-mode') === 'dark' ? 'dark' : 'light';
  }

  function setTheme(mode, persist) {
    document.documentElement.setAttribute('data-mode', mode);
    document.getElementById('theme-icon').textContent = mode === 'dark' ? '☀' : '☾';
    document.getElementById('theme-label').textContent = mode === 'dark' ? 'Light' : 'Dark';
    if (persist) {
      try { localStorage.setItem('shibari-calendar-theme', mode); } catch (e) {}
    }
  }

  function matchesCity(ev) {
    if (state.city === 'all') return true;
    return (ev.city || 'Helsinki') === state.city;
  }

  function matchesTime(ev) {
    if (state.timePreset === 'week') {
      return ev.start_date <= WEEK_BOUNDS.end && (ev.end_date || ev.start_date) >= WEEK_BOUNDS.start;
    }
    if (state.timePreset === 'month') {
      return ev.start_date.indexOf(MONTH_PREFIX) === 0;
    }
    return true;
  }

  function matchesType(ev, key) {
    if (key === 'class') return ev.type === 'class';
    if (key === 'open_play') return ev.type === 'open_play';
    if (key === 'beginner') return ev.beginner_friendly === true;
    return true;
  }

  function matchesOrg(ev) {
    if (state.selectedOrgs.length === 0) return true;
    return state.selectedOrgs.indexOf(ev.org) !== -1;
  }

  function isPastEvent(ev) {
    return (ev.end_date || ev.start_date) < TODAY_ISO;
  }

  function matchesPast(ev) {
    var end = ev.end_date || ev.start_date;
    if (state.showPast) return end >= MONTH_START_ISO;
    return end >= TODAY_ISO;
  }

  function matchesAvailability(ev) {
    if (!state.hideUnavailable) return true;
    return ev.status === 'open';
  }

  function matchesSearch(ev) {
    var q = state.search.trim().toLowerCase();
    if (!q) return true;
    var org = ORG_MAP[ev.org] || { name: ev.org_name || '' };
    var hay = [
      ev.title, ev.notes, ev.price, ev.location, ev.city, ev.org_name, org.name,
    ].join(' ').toLowerCase();
    return hay.indexOf(q) !== -1;
  }

  function getFilteredEvents() {
    return state.events.filter(function (ev) {
      return (
        matchesPast(ev) &&
        matchesCity(ev) &&
        matchesTime(ev) &&
        matchesType(ev, state.typeFilter) &&
        matchesOrg(ev) &&
        matchesAvailability(ev) &&
        matchesSearch(ev)
      );
    });
  }

  function hasActiveFilters() {
    return (
      state.city !== 'all' ||
      state.timePreset !== 'all' ||
      state.typeFilter !== 'all' ||
      state.selectedOrgs.length > 0 ||
      state.search.trim() !== '' ||
      state.hideUnavailable ||
      state.showPast
    );
  }

  function clearFilters() {
    state.city = 'all';
    state.timePreset = 'all';
    state.typeFilter = 'all';
    state.selectedOrgs = [];
    state.search = '';
    state.hideUnavailable = false;
    state.showPast = false;
    document.getElementById('search-input').value = '';
    document.getElementById('hide-unavailable').checked = false;
    document.getElementById('show-past').checked = false;
    renderAll();
  }

  function renderTabs() {
    var isList = state.tab === 'list';
    document.getElementById('tab-list').setAttribute('aria-selected', isList ? 'true' : 'false');
    document.getElementById('tab-calendar').setAttribute('aria-selected', isList ? 'false' : 'true');
    document.getElementById('panel-list').classList.toggle('hidden', !isList);
    document.getElementById('panel-calendar').classList.toggle('hidden', isList);
  }

  function renderCityFilters() {
    var container = document.getElementById('city-filters');
    container.textContent = '';

    var preferred = (cfg && Array.isArray(cfg.cities)) ? cfg.cities : [];
    var citySet = {};
    preferred.forEach(function (c) { if (c) citySet[c] = true; });
    state.events.forEach(function (ev) {
      citySet[ev.city || 'Helsinki'] = true;
    });

    var cities = [];
    preferred.forEach(function (c) {
      if (citySet[c] && cities.indexOf(c) === -1) cities.push(c);
    });
    Object.keys(citySet).sort().forEach(function (c) {
      if (cities.indexOf(c) === -1) cities.push(c);
    });

    if (cities.length <= 1) {
      container.classList.add('hidden');
      return;
    }

    var pool = state.events.filter(function (ev) {
      return matchesPast(ev) && matchesTime(ev) && matchesType(ev, state.typeFilter) && matchesAvailability(ev) && matchesSearch(ev);
    });

    container.classList.remove('hidden');
    ['all'].concat(cities).forEach(function (cityKey) {
      var count = cityKey === 'all'
        ? pool.length
        : pool.filter(function (ev) { return (ev.city || 'Helsinki') === cityKey; }).length;
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chip';
      btn.setAttribute('aria-pressed', state.city === cityKey ? 'true' : 'false');

      var labelSpan = document.createElement('span');
      labelSpan.textContent = cityKey === 'all' ? 'All cities' : cityKey;
      var countSpan = document.createElement('span');
      countSpan.className = 'chip-count';
      countSpan.textContent = '(' + count + ')';

      btn.appendChild(labelSpan);
      btn.appendChild(countSpan);
      btn.addEventListener('click', function () {
        state.city = cityKey;
        if (cityKey !== 'all' && state.selectedOrgs.length > 0) {
          state.selectedOrgs = state.selectedOrgs.filter(function (orgId) {
            var meta = ORG_MAP[orgId];
            return !meta || !Array.isArray(meta.cities) || meta.cities.indexOf(cityKey) !== -1;
          });
        }
        renderAll();
      });
      container.appendChild(btn);
    });
  }

  function renderTimeButtons() {
    document.querySelectorAll('[data-time]').forEach(function (btn) {
      var key = btn.getAttribute('data-time');
      btn.setAttribute('aria-pressed', key === state.timePreset ? 'true' : 'false');
      if (key === 'all') {
        btn.textContent = state.showPast ? 'All dates' : 'All upcoming';
      }
    });
  }

  function renderTypeFilters() {
    var container = document.getElementById('type-filters');
    container.textContent = '';

    var pool = state.events.filter(function (ev) {
      return matchesPast(ev) && matchesCity(ev) && matchesTime(ev) && matchesOrg(ev) && matchesAvailability(ev) && matchesSearch(ev);
    });

    var options = [
      { key: 'all', label: 'All' },
      { key: 'class', label: 'Classes & Workshops' },
      { key: 'open_play', label: 'Peer Rope & Jams' },
      { key: 'beginner', label: 'Beginner-friendly' },
    ];

    options.forEach(function (opt) {
      var count = pool.filter(function (ev) { return matchesType(ev, opt.key); }).length;
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chip';
      btn.setAttribute('aria-pressed', state.typeFilter === opt.key ? 'true' : 'false');

      var labelSpan = document.createElement('span');
      labelSpan.textContent = opt.label;
      var countSpan = document.createElement('span');
      countSpan.className = 'chip-count';
      countSpan.textContent = '(' + count + ')';

      btn.appendChild(labelSpan);
      btn.appendChild(countSpan);
      btn.addEventListener('click', function () {
        state.typeFilter = opt.key;
        renderAll();
      });
      container.appendChild(btn);
    });
  }

  function makeOrgMarker(orgMeta) {
    var shape = (orgMeta && orgMeta.shape) || 'circle';
    var marker = document.createElement('span');
    marker.className = 'org-marker org-marker--' + shape;
    marker.setAttribute('aria-hidden', 'true');
    marker.style.backgroundColor = (orgMeta && orgMeta.color) || '#64748B';
    return marker;
  }

  function renderOrgFilters() {
    var container = document.getElementById('org-filters');
    container.textContent = '';

    var pool = state.events.filter(function (ev) {
      return matchesPast(ev) && matchesCity(ev) && matchesTime(ev) && matchesType(ev, state.typeFilter) && matchesAvailability(ev) && matchesSearch(ev);
    });

    ORGS.forEach(function (org) {
      var count = pool.filter(function (ev) { return ev.org === org.id; }).length;
      if (state.city !== 'all' && Array.isArray(org.cities) && org.cities.indexOf(state.city) === -1 && count === 0) {
        return;
      }
      var active = state.selectedOrgs.indexOf(org.id) !== -1;

      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'org-chip';
      btn.dataset.org = org.id;
      btn.style.setProperty('--org-color', org.color);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');

      var marker = makeOrgMarker(org);

      var nameSpan = document.createElement('span');
      nameSpan.textContent = org.name;

      var countSpan = document.createElement('span');
      countSpan.className = 'chip-count';
      countSpan.textContent = '(' + count + ')';

      btn.appendChild(marker);
      btn.appendChild(nameSpan);
      btn.appendChild(countSpan);

      btn.addEventListener('click', function () {
        var idx = state.selectedOrgs.indexOf(org.id);
        if (idx === -1) state.selectedOrgs.push(org.id);
        else state.selectedOrgs.splice(idx, 1);
        renderAll();
      });
      container.appendChild(btn);
    });
  }

  function makeBadge(text, cls) {
    var el = document.createElement('span');
    el.className = 'badge ' + cls;
    el.textContent = text;
    return el;
  }

  function formatEventDateLabel(ev) {
    var s = parseISODate(ev.start_date);
    var startStr = String(s.getDate()).padStart(2, '0') + ' ' + MONTH_SHORT[s.getMonth()];
    if (ev.end_date && ev.end_date > ev.start_date) {
      var e = parseISODate(ev.end_date);
      if (e.getMonth() === s.getMonth()) {
        return String(s.getDate()).padStart(2, '0') + '–' + String(e.getDate()).padStart(2, '0') + ' ' + MONTH_SHORT[e.getMonth()];
      }
      return startStr + '–' + String(e.getDate()).padStart(2, '0') + ' ' + MONTH_SHORT[e.getMonth()];
    }
    return startStr;
  }

  function renderEventList() {
    var container = document.getElementById('event-list');
    container.textContent = '';

    var filtered = getFilteredEvents();
    var bar = document.getElementById('active-filter-bar');
    if (hasActiveFilters()) {
      bar.classList.remove('hidden');
      var totalInScope = state.events.filter(matchesPast).length;
      document.getElementById('filter-count-label').textContent =
        'Showing ' + filtered.length + ' of ' + totalInScope + ' events';
    } else {
      bar.classList.add('hidden');
    }

    if (filtered.length === 0) {
      var empty = document.createElement('div');
      empty.className = 'glass-card state-card';
      var title = document.createElement('p');
      title.className = 'state-title';
      title.textContent = state.events.length === 0
        ? 'No upcoming events published right now'
        : 'No events match your current filters';
      var sub = document.createElement('p');
      sub.className = 'state-sub';
      sub.textContent = state.events.length === 0
        ? 'Check back soon or browse the organization websites linked in the footer.'
        : 'Try widening your time range, clearing the search box, or showing full/sold-out events.';
      empty.appendChild(title);
      empty.appendChild(sub);

      if (hasActiveFilters()) {
        var clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.className = 'btn btn-primary';
        clearBtn.textContent = 'Clear all filters';
        clearBtn.addEventListener('click', clearFilters);
        empty.appendChild(clearBtn);
      }

      container.appendChild(empty);
      return;
    }

    // Group by YYYY-MM
    var groups = [];
    var groupMap = {};
    filtered.forEach(function (ev) {
      var key = ev.start_date.slice(0, 7);
      if (!groupMap[key]) {
        groupMap[key] = { key: key, items: [] };
        groups.push(groupMap[key]);
      }
      groupMap[key].items.push(ev);
    });

    groups.forEach(function (grp) {
      var section = document.createElement('section');
      section.className = 'month-group';

      var parts = grp.key.split('-');
      var header = document.createElement('h2');
      header.className = 'month-header';
      var mName = document.createElement('span');
      mName.textContent = MONTH_LONG[Number(parts[1]) - 1] + ' ' + parts[0];
      var mCount = document.createElement('span');
      mCount.className = 'month-count';
      mCount.textContent = grp.items.length + (grp.items.length === 1 ? ' event' : ' events');
      header.appendChild(mName);
      header.appendChild(mCount);
      section.appendChild(header);

      grp.items.forEach(function (ev) {
        var orgMeta = ORG_MAP[ev.org] || {
          name: ev.org_name || 'Organization',
          area: '',
          color: '#64748B',
          shape: 'circle',
        };
        var dt = parseISODate(ev.start_date);
        var hasNotes = Boolean(ev.notes && ev.notes.trim());
        var isExpanded = Boolean(state.expandedIds[ev.event_id]);

        var past = isPastEvent(ev);
        var card = document.createElement('article');
        card.className = 'glass-card event-card' + (ev.status !== 'open' ? ' unavailable' : '') + (past ? ' past' : '');
        card.dataset.org = ev.org;
        card.dataset.status = ev.status || 'open';
        card.style.setProperty('--org-color', orgMeta.color);

        var row = document.createElement('div');
        row.className = 'event-row';

        // Date/time column
        var dateCol = document.createElement('div');
        dateCol.className = 'event-date';
        var dow = document.createElement('span');
        dow.className = 'event-dow';
        dow.textContent = DAY_NAMES[dt.getDay()];
        var day = document.createElement('span');
        day.className = 'event-day';
        day.textContent = formatEventDateLabel(ev);
        dateCol.appendChild(dow);
        dateCol.appendChild(day);
        if (ev.start_time) {
          var tm = document.createElement('span');
          tm.className = 'event-time';
          tm.textContent = ev.end_time ? (ev.start_time + '–' + ev.end_time) : ev.start_time;
          dateCol.appendChild(tm);
        }

        // Body column
        var body = document.createElement('div');
        body.className = 'event-body';

        var meta = document.createElement('div');
        meta.className = 'event-meta';
        var orgPill = document.createElement('span');
        orgPill.className = 'org-pill';
        var marker = makeOrgMarker(orgMeta);
        var orgName = document.createElement('span');
        orgName.className = 'event-org-name';
        orgName.textContent = (ORG_MAP[ev.org] && ORG_MAP[ev.org].name) || ev.org_name || orgMeta.name;
        orgPill.appendChild(marker);
        orgPill.appendChild(orgName);
        meta.appendChild(orgPill);

        var place = ev.location || orgMeta.area || '';
        var evCity = ev.city || 'Helsinki';
        if (evCity && place.toLowerCase().indexOf(evCity.toLowerCase()) === -1) {
          place = place ? (place + ', ' + evCity) : evCity;
        }
        if (place) {
          var area = document.createElement('span');
          area.className = 'event-area';
          area.textContent = '· ' + place;
          meta.appendChild(area);
        }

        if (past) meta.appendChild(makeBadge('PAST', 'badge-neutral'));
        if (ev.status === 'sold_out') meta.appendChild(makeBadge('SOLD OUT', 'badge-danger'));
        if (ev.status === 'full') meta.appendChild(makeBadge('FULL', 'badge-warn'));
        if (ev.status === 'cancelled') meta.appendChild(makeBadge('CANCELLED', 'badge-danger'));

        var titleEl;
        if (hasNotes) {
          titleEl = document.createElement('button');
          titleEl.type = 'button';
          titleEl.className = 'event-title-btn';
          titleEl.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
          titleEl.textContent = ev.title;
          titleEl.addEventListener('click', function () {
            state.expandedIds[ev.event_id] = !state.expandedIds[ev.event_id];
            renderEventList();
          });
        } else {
          titleEl = document.createElement('div');
          titleEl.className = 'event-title-btn';
          titleEl.style.cursor = 'default';
          titleEl.textContent = ev.title;
        }

        var badges = document.createElement('div');
        badges.className = 'event-badges';
        badges.appendChild(makeBadge(ev.type === 'class' ? 'Class' : 'Peer Rope & Jam', 'badge-neutral'));
        if (ev.beginner_friendly) badges.appendChild(makeBadge('Beginner-friendly', 'badge-beginner'));
        if (ev.price) badges.appendChild(makeBadge(ev.price, 'badge-neutral'));

        body.appendChild(meta);
        body.appendChild(titleEl);
        body.appendChild(badges);

        if (hasNotes && isExpanded) {
          var notesBox = document.createElement('div');
          notesBox.className = 'event-notes';
          notesBox.textContent = ev.notes;
          body.appendChild(notesBox);
        }

        // Actions column
        var actions = document.createElement('div');
        actions.className = 'event-actions';

        var safeHref = sanitizeUrl(ev.url) || sanitizeUrl(ev.source_url);
        if (safeHref) {
          var link = document.createElement('a');
          link.className = 'btn btn-secondary';
          link.href = safeHref;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          link.textContent = 'Tickets →';
          actions.appendChild(link);
        }

        if (hasNotes) {
          var expandBtn = document.createElement('button');
          expandBtn.type = 'button';
          expandBtn.className = 'expand-btn';
          expandBtn.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
          expandBtn.textContent = isExpanded ? 'Show less ▴' : 'Read more ▾';
          expandBtn.addEventListener('click', function () {
            state.expandedIds[ev.event_id] = !state.expandedIds[ev.event_id];
            renderEventList();
          });
          actions.appendChild(expandBtn);
        }

        row.appendChild(dateCol);
        row.appendChild(body);
        row.appendChild(actions);
        card.appendChild(row);
        section.appendChild(card);
      });

      container.appendChild(section);
    });
  }

  function renderFooter() {
    var syncedEl = document.getElementById('last-synced');
    if (state.syncedAt) {
      try {
        var formatted = new Intl.DateTimeFormat('en-GB', {
          timeZone: TZ,
          day: '2-digit',
          month: 'short',
          year: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        }).format(new Date(state.syncedAt));
        syncedEl.textContent = 'Last synced: ' + formatted + ' (Helsinki time)';
      } catch (e) {
        syncedEl.textContent = 'Last synced: ' + state.syncedAt;
      }
    }

    var orgsEl = document.getElementById('footer-orgs');
    orgsEl.textContent = '';
    ORGS.forEach(function (org) {
      var safeOrgUrl = sanitizeUrl(org.url);
      if (!safeOrgUrl) return;
      var a = document.createElement('a');
      a.className = 'footer-org-link';
      a.dataset.org = org.id;
      a.href = safeOrgUrl;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      var marker = makeOrgMarker(org);
      var txt = document.createElement('span');
      txt.textContent = org.shortName;
      a.appendChild(marker);
      a.appendChild(txt);
      orgsEl.appendChild(a);
    });
  }

  function renderAll() {
    renderTabs();
    renderCityFilters();
    renderTimeButtons();
    renderTypeFilters();
    renderOrgFilters();
    renderEventList();
  }

  function initStaticConfig() {
    if (cfg && cfg.siteTitle) document.getElementById('site-title').textContent = cfg.siteTitle;
    if (cfg && cfg.subtitle) document.getElementById('site-subtitle').textContent = cfg.subtitle;

    var gcal = (cfg && cfg.googleCalendar) || {};
    var addBtn = document.getElementById('btn-add-gcal');
    if (gcal.addUrl) addBtn.href = gcal.addUrl;

    var iframe = document.getElementById('gcal-iframe');
    if (gcal.embedUrl) iframe.src = gcal.embedUrl;

    setTheme(getTheme(), false);
  }

  function loadEvents() {
    var dataUrl = (cfg && cfg.dataUrl) || './data/events.json';
    fetch(dataUrl, { cache: 'no-store' })
      .then(function (resp) {
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        return resp.json();
      })
      .then(function (data) {
        state.events = Array.isArray(data.events) ? data.events : [];
        state.syncedAt = data.synced_at || null;
        renderFooter();
        renderAll();
      })
      .catch(function () {
        var container = document.getElementById('event-list');
        container.textContent = '';
        var card = document.createElement('div');
        card.className = 'glass-card state-card';
        var title = document.createElement('p');
        title.className = 'state-title';
        title.textContent = 'Could not load event list';
        var sub = document.createElement('p');
        sub.className = 'state-sub';
        sub.textContent = 'If opening index.html directly from Finder, serve the site folder locally or view it on GitHub Pages. You can still use the Calendar View tab.';
        card.appendChild(title);
        card.appendChild(sub);
        container.appendChild(card);
        renderFooter();
      });
  }

  function loadVisitorCounter() {
    var gcCode = cfg && cfg.goatcounterCode;
    var wrap = document.getElementById('retro-counter');
    var digitsEl = document.getElementById('retro-counter-digits');
    if (!gcCode || !wrap || !digitsEl) return;

    var url = 'https://' + encodeURIComponent(String(gcCode).trim()) + '.goatcounter.com/counter/TOTAL.json';
    setTimeout(function () {
      fetch(url, { mode: 'cors', cache: 'no-store' })
        .then(function (resp) {
          if (!resp.ok) throw new Error('HTTP ' + resp.status);
          return resp.json();
        })
        .then(function (data) {
          var digits = String((data && data.count) || '').replace(/[^0-9]/g, '');
          if (!digits) return;
          var padded = digits.padStart(5, '0');
          digitsEl.textContent = '';
          for (var i = 0; i < padded.length; i++) {
            var cell = document.createElement('span');
            cell.className = 'retro-digit';
            cell.textContent = padded.charAt(i);
            digitsEl.appendChild(cell);
          }
          wrap.title = Number(digits).toLocaleString() + ' total visits (updates periodically)';
          wrap.classList.remove('hidden');
        })
        .catch(function () {
          // Stay hidden gracefully if disabled, blocked, or offline.
        });
    }, 400);
  }

  function wireControls() {
    document.getElementById('btn-theme-toggle').addEventListener('click', function () {
      setTheme(getTheme() === 'dark' ? 'light' : 'dark', true);
    });

    document.getElementById('btn-ics').addEventListener('click', function () {
      var icsAbsUrl = new URL((cfg && cfg.icsPath) || './events.ics', window.location.href).href;
      if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(icsAbsUrl)
          .then(function () {
            showToast('Copied .ics feed URL — paste it into Apple Calendar, Outlook, or Google Calendar to subscribe.');
          })
          .catch(function () {
            window.location.href = (cfg && cfg.icsPath) || './events.ics';
          });
      } else {
        window.location.href = (cfg && cfg.icsPath) || './events.ics';
      }
    });

    document.getElementById('tab-list').addEventListener('click', function () {
      state.tab = 'list';
      renderTabs();
    });
    document.getElementById('tab-calendar').addEventListener('click', function () {
      state.tab = 'calendar';
      renderTabs();
    });

    document.querySelectorAll('[data-time]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.timePreset = btn.getAttribute('data-time');
        renderAll();
      });
    });

    document.getElementById('search-input').addEventListener('input', function (e) {
      state.search = e.target.value;
      renderAll();
    });

    document.getElementById('hide-unavailable').addEventListener('change', function (e) {
      state.hideUnavailable = e.target.checked;
      renderAll();
    });

    document.getElementById('show-past').addEventListener('change', function (e) {
      state.showPast = e.target.checked;
      renderAll();
    });

    document.getElementById('btn-clear-filters').addEventListener('click', clearFilters);
  }

  initStaticConfig();
  wireControls();
  renderFooter();
  loadEvents();
  loadVisitorCounter();
})();
