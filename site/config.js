window.SHIBARI_CALENDAR_CONFIG = {
  siteTitle: 'Shibari Calendar',
  subtitle: 'Shibari classes and jams in Helsinki',
  timezone: 'Europe/Helsinki',
  dataUrl: './data/events.json',
  icsPath: './events.ics',
  googleCalendar: {
    addUrl:
      'https://calendar.google.com/calendar/u/0?cid=YjU3OWJlODA2OGE4MGUyZjQ4NDM5YTFkZTEwMmNkYTM5ZTE0OTAzMGQ5OGMxOTczMjY2NTdmZTk1MDdhZTFmNkBncm91cC5jYWxlbmRhci5nb29nbGUuY29t',
    icalUrl:
      'https://calendar.google.com/calendar/ical/b579be8068a80e2f48439a1de102cda39e149030d98c197326657fe9507ae1f6%40group.calendar.google.com/public/basic.ics',
    embedUrl:
      'https://calendar.google.com/calendar/embed?src=b579be8068a80e2f48439a1de102cda39e149030d98c197326657fe9507ae1f6%40group.calendar.google.com&ctz=Europe%2FHelsinki',
  },
  allowedDomains: [
    'helsinkishibari.com',
    'www.helsinkishibari.com',
    'kakumeikan.fi',
    'www.kakumeikan.fi',
    'clubx.biletti.fi',
    'biletti.fi',
    'www.biletti.fi',
    'club-more.com',
    'www.club-more.com',
  ],
  organizations: [
    {
      id: 'helsinki_shibari',
      name: 'Helsinki Shibari',
      shortName: 'Helsinki Shibari',
      area: 'Eskus, Suvilahti',
      color: '#0F766E',
      shape: 'circle',
      url: 'https://www.helsinkishibari.com/workshops',
    },
    {
      id: 'kakumei_kan',
      name: 'Kakumei Kan',
      shortName: 'Kakumei Kan',
      area: 'Hakaniemi',
      color: '#BE185D',
      shape: 'diamond',
      url: 'https://kakumeikan.fi/workshops/',
    },
    {
      id: 'clubx',
      name: 'Shibari Ropeplay',
      shortName: 'Shibari Ropeplay',
      area: 'Vallila',
      color: '#6D28D9',
      shape: 'triangle',
      url: 'https://clubx.biletti.fi/',
    },
    {
      id: 'club_more',
      name: 'Club More',
      shortName: 'Club More',
      area: 'Vallila',
      color: '#334155',
      shape: 'square',
      url: 'https://club-more.com/bondageplaynight/',
    },
  ],
};
