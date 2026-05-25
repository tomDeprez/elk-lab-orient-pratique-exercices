'use strict';

const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const cheerio = require('cheerio');
const fs = require('fs');
const path = require('path');

puppeteer.use(StealthPlugin());

const COOKIES_FILE = path.join(__dirname, 'cookies.json');
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';

// ── Date helpers ──────────────────────────────────────────────────────────────

/** Format a Date to Shodan's "Date:" filter format: Mon, 23 Mar 2026 09:27:20 */
function formatShodanDate(d = new Date()) {
  return d.toUTCString().replace(' GMT', '');
}

/** Build the base query appending the date token if requested */
function buildQuery(baseQuery, date) {
  if (!date) return baseQuery;
  return `${baseQuery} Date: ${formatShodanDate(date)}`;
}

// ── HTML parsers ──────────────────────────────────────────────────────────────

/** Parse one Shodan search results page → array of result objects */
function parsePage(html) {
  const $ = cheerio.load(html);
  const results = [];

  $('.result').each((_, el) => {
    const heading = $(el).find('.heading');

    const hostLink = heading.find('a.title').attr('href') || '';
    const ip = hostLink.replace('/host/', '').trim();
    const title = heading.find('a.title').text().trim();

    const extHref = heading.find('a.text-danger').attr('href') || '';
    const portMatch = extHref.match(/:(\d+)\/?$/);
    const port = portMatch ? parseInt(portMatch[1]) : null;
    const scheme = extHref.startsWith('https') ? 'https' : 'http';
    const timestamp = heading.find('.timestamp').text().trim();

    const hostnames = [];
    $(el).find('.hostnames').each((_, h) => hostnames.push($(h).text().trim()));

    const org = $(el).find('.filter-org').first().text().trim();

    const locationLinks = $(el).find('.result-details li').filter((_, li) => $(li).find('img.flag').length > 0);
    const locationText = locationLinks.first().text().replace(/\s+/g, ' ').trim();

    const components = [];
    $(el).find('.http-tech').each((_, c) => {
      const label = $(c).attr('aria-label');
      if (label) components.push(label);
    });

    const tags = [];
    $(el).find('a.tag').each((_, t) => tags.push($(t).text().trim()));

    const banner = $(el).find('.banner-data pre').text().trim();

    const ssl = {};
    const sslBlock = $(el).find('.tile-ssl');
    if (sslBlock.length) {
      sslBlock.find('li').each((_, li) => {
        const text = $(li).text().replace(/\s+/g, ' ').trim();
        if (text.includes('Common Name:') && !ssl.commonName)
          ssl.commonName = $(li).find('strong').text().trim();
        if (text.includes('Organization:'))
          ssl.organization = $(li).find('strong').text().trim();
      });
    }

    if (ip) results.push({
      ip, port, scheme, title, timestamp,
      hostnames, org, location: locationText,
      components, tags, banner,
      ssl: Object.keys(ssl).length ? ssl : null,
    });
  });

  const hasNext = $('a.button:contains("Next")').length > 0;
  return { results, hasNext };
}

/** Parse /search/facet?...&facet=port → [{ port, count }] */
function parseFacetPorts(html) {
  const $ = cheerio.load(html);
  const ports = [];
  $('.facet-row').each((_, el) => {
    const href = $(el).find('.name a').attr('href') || '';
    const m = href.match(/port%3A(\d+)|port:(\d+)/i);
    const count = parseInt($(el).find('.value').text().trim()) || 0;
    if (m) ports.push({ port: parseInt(m[1] || m[2]), count });
  });
  return ports; // sorted by count desc (Shodan default)
}

// ── Browser factory ───────────────────────────────────────────────────────────

async function launchBrowser(headless = true) {
  const cookies = JSON.parse(fs.readFileSync(COOKIES_FILE, 'utf8'));

  const browser = await puppeteer.launch({
    headless,
    env: { ...process.env, DISPLAY: process.env.DISPLAY || ':0' },
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
  });

  const page = await browser.newPage();
  await page.setUserAgent(USER_AGENT);
  await page.setExtraHTTPHeaders({
    'accept-language': 'fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7',
    'sec-ch-ua': '"Google Chrome";v="137", "Chromium";v="137", "Not/A)Brand";v="24"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Linux"',
    'upgrade-insecure-requests': '1',
  });
  await page.setCookie(...cookies);

  return { browser, page };
}

async function delay(min = 800, max = 1800) {
  await new Promise(r => setTimeout(r, min + Math.random() * (max - min)));
}

// ── Core scrape functions ─────────────────────────────────────────────────────

/** Fetch port facet list for a given query string */
async function fetchPortFacet(page, query) {
  const url = `https://www.shodan.io/search/facet?query=${encodeURIComponent(query)}&facet=port`;
  await page.goto(url, { waitUntil: 'networkidle2', timeout: 3000000 });
  await delay(600, 1200);
  const html = await page.content();
  return parseFacetPorts(html);
}

/** Scrape one query (max N pages) using an existing page object */
async function scrapeQuery(page, query, maxPages = 1, onProgress) {
  const allResults = [];
  for (let p = 1; p <= maxPages; p++) {
    const url = `https://www.shodan.io/search?query=${encodeURIComponent(query)}&page=${p}`;
    if (onProgress) onProgress({ type: 'page', page: p, url });
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 3000000 });
    await delay(800, 1600);
    const html = await page.content();
    const { results, hasNext } = parsePage(html);
    allResults.push(...results);
    if (onProgress) onProgress({ type: 'results', page: p, count: results.length, total: allResults.length });
    if (!hasNext) break;
  }
  return allResults;
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Simple scrape (original mode).
 */
async function scrapeShodan({ query, maxPages = 5, headless = true, onProgress } = {}) {
  const { browser, page } = await launchBrowser(headless);
  try {
    return await scrapeQuery(page, query, maxPages, onProgress);
  } finally {
    await browser.close();
  }
}

/**
 * Port-by-port mode: fetch facets first, then scrape each port.
 * @param {object} opts
 * @param {string}  opts.baseQuery   - Query without port filter
 * @param {number}  opts.maxPages    - Pages per port
 * @param {boolean} opts.headless
 * @param {function} opts.onProgress - callback(event)
 */
async function scrapeByPort({ baseQuery, maxPages = 1, headless = true, onProgress } = {}) {
  const { browser, page } = await launchBrowser(headless);
  const allResults = [];

  try {
    if (onProgress) onProgress({ type: 'facet_start', query: baseQuery });
    const ports = await fetchPortFacet(page, baseQuery);
    if (onProgress) onProgress({ type: 'facet_done', ports });

    for (const { port, count } of ports) {
      const portQuery = `${baseQuery} port:${port}`;
      if (onProgress) onProgress({ type: 'port_start', port, count, query: portQuery });

      const results = await scrapeQuery(page, portQuery, maxPages, onProgress);
      allResults.push(...results);

      if (onProgress) onProgress({ type: 'port_done', port, count: results.length, total: allResults.length });
    }
  } finally {
    await browser.close();
  }

  return allResults;
}

/**
 * Continuous mode: iterate over seconds starting from startDate.
 * Each second → fetch port facets → scrape each port.
 * Calls onProgress for every event; reads job.stopped to abort.
 *
 * @param {object} opts
 * @param {string}  opts.baseQuery   - Base query without Date / port
 * @param {Date}    opts.startDate   - Datetime to start from
 * @param {number}  opts.maxPages    - Pages per port query
 * @param {boolean} opts.headless
 * @param {boolean} opts.portByPort  - Also break down by port
 * @param {function} opts.isStopped  - () => boolean
 * @param {function} opts.onProgress - callback(event)
 */
async function scrapeContinuous({
  baseQuery,
  startDate = new Date(),
  maxPages = 2,
  headless = true,
  portByPort = true,
  isStopped,
  onProgress,
} = {}) {
  const { browser, page } = await launchBrowser(headless);
  const allResults = [];
  let current = new Date(startDate);
  let tickCount = 0;

  try {
    while (!isStopped || !isStopped()) {
      const dateStr = formatShodanDate(current);
      const timedQuery = `${baseQuery} Date: ${dateStr}`;
      tickCount++;

      if (onProgress) onProgress({ type: 'tick', tick: tickCount, date: dateStr, query: timedQuery });

      if (portByPort) {
        // Get port list for this second
        const ports = await fetchPortFacet(page, timedQuery);
        if (onProgress) onProgress({ type: 'facet_done', tick: tickCount, date: dateStr, ports });

        for (const { port, count } of ports) {
          if (isStopped && isStopped()) break;
          const portQuery = `${timedQuery} port:${port}`;
          if (onProgress) onProgress({ type: 'port_start', tick: tickCount, date: dateStr, port, count });

          const results = await scrapeQuery(page, portQuery, maxPages, null);
          const tagged = results.map(r => ({ ...r, shodan_date: dateStr, tick: tickCount }));
          allResults.push(...tagged);
          if (onProgress) onProgress({ type: 'port_done', tick: tickCount, date: dateStr, port, results: tagged });
        }
      } else {
        const results = await scrapeQuery(page, timedQuery, maxPages, onProgress);
        const tagged = results.map(r => ({ ...r, shodan_date: dateStr, tick: tickCount }));
        allResults.push(...tagged);
        if (onProgress) onProgress({ type: 'tick_done', tick: tickCount, date: dateStr, count: tagged.length, total: allResults.length });
      }

      // Advance 1 second
      current = new Date(current.getTime() + 1000);
    }
  } finally {
    await browser.close();
    if (onProgress) onProgress({ type: 'continuous_stopped', total: allResults.length });
  }

  return allResults;
}

/**
 * Multi-stream continuous mode: N browsers run in parallel, each claiming the
 * next available second from a shared counter (JS single-thread → no race).
 * Starts 1 hour before now by default. If a stream catches up to real time
 * it waits CATCH_UP_WAIT_MS before resuming.
 *
 * @param {object}   opts
 * @param {string}   opts.baseQuery    - Base query without Date / port
 * @param {Date}     opts.startDate    - Start datetime (default: now - 1h)
 * @param {number}   opts.maxPages     - Pages per port query
 * @param {boolean}  opts.headless
 * @param {boolean}  opts.portByPort
 * @param {number}   opts.streamCount  - Number of parallel browsers
 * @param {function} opts.isStopped    - () => boolean
 * @param {function} opts.onProgress   - callback(event)
 */
async function scrapeMultiStream({
  baseQuery,
  startDate,
  maxPages = 1,
  headless = true,
  portByPort = true,
  streamCount = 4,
  isStopped,
  onProgress,
} = {}) {
  const CATCH_UP_WAIT_MS = 10 * 60 * 1000; // 10 min

  // Shared counter — safe because JS is single-threaded
  let nextDate = new Date(startDate || Date.now() - 3600 * 1000);
  let globalTick = 0;
  const allResults = [];

  function claimNextSecond() {
    const date = new Date(nextDate);
    nextDate = new Date(nextDate.getTime() + 1000);
    globalTick++;
    return { date, tick: globalTick };
  }

  async function runStream(streamId) {
    const { browser, page } = await launchBrowser(headless);
    try {
      while (!isStopped || !isStopped()) {
        const { date, tick } = claimNextSecond();

        // Caught up to real time → wait 10 min then retry same second
        if (date >= new Date()) {
          if (onProgress) onProgress({ type: 'stream_wait', streamId, tick, date: formatShodanDate(date), waitMs: CATCH_UP_WAIT_MS });
          await new Promise(r => setTimeout(r, CATCH_UP_WAIT_MS));
          if (isStopped && isStopped()) break;
          continue;
        }

        const dateStr = formatShodanDate(date);
        const timedQuery = `${baseQuery} Date: ${dateStr}`;
        if (onProgress) onProgress({ type: 'tick', tick, date: dateStr, streamId, query: timedQuery });

        if (portByPort) {
          const ports = await fetchPortFacet(page, timedQuery);
          if (onProgress) onProgress({ type: 'facet_done', tick, date: dateStr, streamId, ports });

          for (const { port, count } of ports) {
            if (isStopped && isStopped()) break;
            const portQuery = `${timedQuery} port:${port}`;
            if (onProgress) onProgress({ type: 'port_start', tick, date: dateStr, streamId, port, count });
            const results = await scrapeQuery(page, portQuery, maxPages, null);
            const tagged = results.map(r => ({ ...r, shodan_date: dateStr, tick, stream: streamId }));
            allResults.push(...tagged);
            if (onProgress) onProgress({ type: 'port_done', tick, date: dateStr, streamId, port, results: tagged, count: tagged.length });
          }
        } else {
          const results = await scrapeQuery(page, timedQuery, maxPages, null);
          const tagged = results.map(r => ({ ...r, shodan_date: dateStr, tick, stream: streamId }));
          allResults.push(...tagged);
          if (onProgress) onProgress({ type: 'tick_done', tick, date: dateStr, streamId, count: tagged.length, total: allResults.length });
        }
      }
    } finally {
      await browser.close();
    }
  }

  // Launch all streams in parallel
  await Promise.all(Array.from({ length: streamCount }, (_, i) => runStream(i + 1)));

  if (onProgress) onProgress({ type: 'continuous_stopped', total: allResults.length });
  return allResults;
}

// ── CLI ───────────────────────────────────────────────────────────────────────

if (require.main === module) {
  const query = process.argv[2] || 'country:"SE"';
  const maxPages = parseInt(process.argv[3]) || 2;
  console.log(`Scraping: "${query}" (max ${maxPages} pages)`);
  scrapeShodan({
    query, maxPages, headless: true,
    onProgress: (evt) => {
      if (evt.type === 'page') console.log(`  → Page ${evt.page}: ${evt.url}`);
      if (evt.type === 'results') console.log(`  ✓ ${evt.count} results (total: ${evt.total})`);
    },
  }).then((results) => {
    const file = `shodan_${Date.now()}.json`;
    fs.writeFileSync(file, JSON.stringify(results, null, 2));
    console.log(`\nDone! ${results.length} results → ${file}`);
  }).catch(console.error);
}

module.exports = { scrapeShodan, scrapeByPort, scrapeContinuous, scrapeMultiStream, formatShodanDate, buildQuery };
