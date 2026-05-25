'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const { scrapeShodan, scrapeByPort, scrapeContinuous, scrapeMultiStream, formatShodanDate } = require('./scraper');
const logger = require('./logger');

const app = express();
const PORT = 3001;
const DATA_DIR = path.join(__dirname, 'data');

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ── File helpers ──────────────────────────────────────────────────────────────

/** Extract country code from a Shodan query string */
function extractCountry(query) {
  const m = query.match(/country[:\s]+"?([A-Z]{2})"?/i);
  return m ? m[1].toUpperCase() : 'UNKNOWN';
}

/** Return a stream opened for appending to data/<COUNTRY>/<file>.ndjson */
function openDataStream(country, jobId) {
  const dir = path.join(DATA_DIR, country);
  fs.mkdirSync(dir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const file = path.join(dir, `shodan_${country}_${ts}_${jobId}.ndjson`);
  const stream = fs.createWriteStream(file, { flags: 'a', encoding: 'utf8' });
  return { stream, file };
}

/** Write an array of results to an open stream */
function writeResults(stream, results, meta = {}) {
  for (const r of results) {
    stream.write(JSON.stringify({ ...r, ...meta }) + '\n');
  }
}

// ── Job store ─────────────────────────────────────────────────────────────────
const jobs = new Map();

function makeJob(id, meta) {
  return { id, status: 'running', listeners: [], results: [], stopped: false, ...meta };
}

// ── SSE ───────────────────────────────────────────────────────────────────────
app.get('/api/progress/:jobId', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  const job = jobs.get(req.params.jobId);
  if (!job) { res.write(`data: ${JSON.stringify({ error: 'not found' })}\n\n`); return; }

  const send = (d) => res.write(`data: ${JSON.stringify(d)}\n\n`);
  job.listeners.push(send);
  req.on('close', () => { job.listeners = job.listeners.filter(l => l !== send); });
});

function broadcast(job, data) {
  job.listeners.forEach(l => l(data));
}

// ── Simple scrape ─────────────────────────────────────────────────────────────
app.post('/api/scrape', async (req, res) => {
  const { query, maxPages = 5, headless = true } = req.body;
  if (!query) return res.status(400).json({ error: 'query required' });

  const jobId = Date.now().toString();
  const country = extractCountry(query);
  const { stream, file } = openDataStream(country, jobId);
  const job = makeJob(jobId, { query, mode: 'simple', country, file });
  jobs.set(jobId, job);
  res.json({ jobId });

  broadcast(job, { type: 'file', file });
  logger.jobStart({ jobId, mode: 'simple', query, country, headless, maxPages });
  const t0 = Date.now();

  try {
    const results = await scrapeShodan({
      query, maxPages: parseInt(maxPages), headless,
      onProgress: (evt) => {
        if (evt.type === 'page')    logger.request({ jobId, url: evt.url, page: evt.page });
        if (evt.type === 'results') logger.pageResult({ jobId, url: '', page: evt.page, count: evt.count, total: evt.total });
        broadcast(job, evt);
      },
    });
    const meta = { scraped_at: new Date().toISOString(), query, country };
    writeResults(stream, results, meta);
    stream.end();
    job.results = results;
    job.status = 'done';
    logger.jobEnd({ jobId, mode: 'simple', query, country, total: results.length, durationMs: Date.now() - t0, file });
    broadcast(job, { type: 'done', total: results.length, file });
  } catch (err) {
    stream.end();
    job.status = 'error';
    logger.jobError({ jobId, query, error: err.message });
    broadcast(job, { type: 'error', message: err.message });
  }
});

// ── Port-by-port scrape ───────────────────────────────────────────────────────
app.post('/api/scrape-ports', async (req, res) => {
  const { baseQuery, maxPages = 1, headless = true } = req.body;
  if (!baseQuery) return res.status(400).json({ error: 'baseQuery required' });

  const jobId = Date.now().toString();
  const country = extractCountry(baseQuery);
  const { stream, file } = openDataStream(country, jobId);
  const job = makeJob(jobId, { query: baseQuery, mode: 'ports', country, file });
  jobs.set(jobId, job);
  res.json({ jobId });

  broadcast(job, { type: 'file', file });
  logger.jobStart({ jobId, mode: 'ports', query: baseQuery, country, headless, maxPages });
  const t0 = Date.now();

  try {
    const results = await scrapeByPort({
      baseQuery, maxPages: parseInt(maxPages), headless,
      onProgress: (evt) => {
        if (evt.type === 'facet_done') logger.facet({ jobId, query: baseQuery, ports: evt.ports });
        if (evt.type === 'port_start') logger.portStart({ jobId, port: evt.port, count: evt.count, tick: null });
        if (evt.type === 'page')       logger.request({ jobId, url: evt.url, page: evt.page });
        if (evt.type === 'port_done' && evt.results && evt.results.length) {
          logger.portEnd({ jobId, port: evt.port, count: evt.results.length, tick: null });
          const meta = { scraped_at: new Date().toISOString(), query: baseQuery, country, port_scraped: evt.port };
          writeResults(stream, evt.results, meta);
          job.results.push(...evt.results);
        }
        broadcast(job, evt);
      },
    });
    stream.end();
    job.results = results;
    job.status = 'done';
    logger.jobEnd({ jobId, mode: 'ports', query: baseQuery, country, total: results.length, durationMs: Date.now() - t0, file });
    broadcast(job, { type: 'done', total: results.length, file });
  } catch (err) {
    stream.end();
    job.status = 'error';
    logger.jobError({ jobId, query: baseQuery, error: err.message });
    broadcast(job, { type: 'error', message: err.message });
  }
});

// ── Continuous scrape ─────────────────────────────────────────────────────────
app.post('/api/scrape-continuous', async (req, res) => {
  const { baseQuery, startDate, maxPages = 1, headless = true, portByPort = true } = req.body;
  if (!baseQuery) return res.status(400).json({ error: 'baseQuery required' });

  const jobId = Date.now().toString();
  const country = extractCountry(baseQuery);
  const { stream, file } = openDataStream(country, jobId);
  const job = makeJob(jobId, { query: baseQuery, mode: 'continuous', country, file });
  jobs.set(jobId, job);
  res.json({ jobId });

  broadcast(job, { type: 'file', file });
  logger.jobStart({ jobId, mode: 'continuous', query: baseQuery, country, headless, maxPages });
  const t0 = Date.now();

  const start = startDate ? new Date(startDate) : new Date();

  try {
    await scrapeContinuous({
      baseQuery,
      startDate: start,
      maxPages: parseInt(maxPages),
      headless,
      portByPort,
      isStopped: () => job.stopped,
      onProgress: (evt) => {
        if (evt.type === 'tick')       logger.tick({ jobId, tick: evt.tick, date: evt.date, query: evt.query });
        if (evt.type === 'facet_done') logger.facet({ jobId, query: baseQuery, ports: evt.ports });
        if (evt.type === 'port_start') logger.portStart({ jobId, port: evt.port, count: evt.count, tick: evt.tick });
        if (evt.type === 'page')       logger.request({ jobId, url: evt.url, page: evt.page });
        if (evt.type === 'port_done' && evt.results && evt.results.length) {
          logger.portEnd({ jobId, port: evt.port, count: evt.results.length, tick: evt.tick });
          const meta = { scraped_at: new Date().toISOString(), query: baseQuery, country,
            shodan_date: evt.date, tick: evt.tick, port_scraped: evt.port };
          writeResults(stream, evt.results, meta);
          job.results.push(...evt.results);
        }
        if (evt.type === 'tick_done' && evt.results && evt.results.length) {
          const meta = { scraped_at: new Date().toISOString(), query: baseQuery, country,
            shodan_date: evt.date, tick: evt.tick };
          writeResults(stream, evt.results, meta);
          job.results.push(...evt.results);
        }
        broadcast(job, evt);
      },
    });
    stream.end();
    job.status = job.stopped ? 'stopped' : 'done';
    if (job.stopped) logger.jobStop({ jobId, total: job.results.length });
    else logger.jobEnd({ jobId, mode: 'continuous', query: baseQuery, country, total: job.results.length, durationMs: Date.now() - t0, file });
    broadcast(job, { type: 'done', total: job.results.length, file });
  } catch (err) {
    stream.end();
    job.status = 'error';
    logger.jobError({ jobId, query: baseQuery, error: err.message });
    broadcast(job, { type: 'error', message: err.message });
  }
});

// ── Multi-stream continuous scrape ────────────────────────────────────────────
app.post('/api/scrape-multistream', async (req, res) => {
  const { baseQuery, startDate, maxPages = 1, headless = true, portByPort = true, streamCount = 4 } = req.body;
  if (!baseQuery) return res.status(400).json({ error: 'baseQuery required' });

  const jobId = Date.now().toString();
  const country = extractCountry(baseQuery);
  const { stream, file } = openDataStream(country, jobId);
  const job = makeJob(jobId, { query: baseQuery, mode: 'multistream', country, file });
  jobs.set(jobId, job);
  res.json({ jobId });

  const start = startDate ? new Date(startDate) : new Date(Date.now() - 3600 * 1000);

  broadcast(job, { type: 'file', file });
  broadcast(job, { type: 'multistream_start', streamCount, startDate: start.toISOString() });
  logger.jobStart({ jobId, mode: `multistream(${streamCount})`, query: baseQuery, country, headless, maxPages });
  const t0 = Date.now();

  try {
    await scrapeMultiStream({
      baseQuery,
      startDate: start,
      maxPages: parseInt(maxPages),
      headless,
      portByPort,
      streamCount: parseInt(streamCount),
      isStopped: () => job.stopped,
      onProgress: (evt) => {
        if (evt.type === 'tick')       logger.tick({ jobId, tick: evt.tick, date: evt.date, query: evt.query, stream: evt.streamId });
        if (evt.type === 'facet_done') logger.facet({ jobId, ports: evt.ports, stream: evt.streamId });
        if (evt.type === 'port_start') logger.portStart({ jobId, port: evt.port, count: evt.count, tick: evt.tick, stream: evt.streamId });
        if (evt.type === 'port_done' && evt.results && evt.results.length) {
          logger.portEnd({ jobId, port: evt.port, count: evt.results.length, tick: evt.tick, stream: evt.streamId });
          const meta = { scraped_at: new Date().toISOString(), query: baseQuery, country,
            shodan_date: evt.date, tick: evt.tick, port_scraped: evt.port, stream: evt.streamId };
          writeResults(stream, evt.results, meta);
          job.results.push(...evt.results);
        }
        if (evt.type === 'tick_done' && evt.results && evt.results.length) {
          const meta = { scraped_at: new Date().toISOString(), query: baseQuery, country,
            shodan_date: evt.date, tick: evt.tick, stream: evt.streamId };
          writeResults(stream, evt.results, meta);
          job.results.push(...evt.results);
        }
        broadcast(job, evt);
      },
    });
    stream.end();
    job.status = job.stopped ? 'stopped' : 'done';
    if (job.stopped) logger.jobStop({ jobId, total: job.results.length });
    else logger.jobEnd({ jobId, mode: `multistream(${streamCount})`, query: baseQuery, country, total: job.results.length, durationMs: Date.now() - t0, file });
    broadcast(job, { type: 'done', total: job.results.length, file });
  } catch (err) {
    stream.end();
    job.status = 'error';
    logger.jobError({ jobId, query: baseQuery, error: err.message });
    broadcast(job, { type: 'error', message: err.message });
  }
});

// ── Stop ──────────────────────────────────────────────────────────────────────
app.post('/api/stop/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'not found' });
  job.stopped = true;
  res.json({ ok: true });
});

// ── Results / download ────────────────────────────────────────────────────────
app.get('/api/results/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'not found' });
  res.json({ status: job.status, query: job.query, country: job.country, file: job.file, results: job.results });
});

app.get('/api/download/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job || !job.file) return res.status(404).json({ error: 'no file' });
  // Stream the file directly (includes everything written so far)
  res.setHeader('Content-Type', 'application/x-ndjson');
  res.setHeader('Content-Disposition', `attachment; filename="${path.basename(job.file)}"`);
  fs.createReadStream(job.file).pipe(res);
});

// ── Download any saved file by path ──────────────────────────────────────────
app.get('/api/files/download', (req, res) => {
  const filePath = req.query.path;
  if (!filePath || !filePath.startsWith(DATA_DIR)) return res.status(403).json({ error: 'forbidden' });
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'not found' });
  res.setHeader('Content-Type', 'application/x-ndjson');
  res.setHeader('Content-Disposition', `attachment; filename="${path.basename(filePath)}"`);
  fs.createReadStream(filePath).pipe(res);
});

// ── List saved files ──────────────────────────────────────────────────────────
app.get('/api/files', (req, res) => {
  if (!fs.existsSync(DATA_DIR)) return res.json([]);
  const countries = fs.readdirSync(DATA_DIR).filter(f =>
    fs.statSync(path.join(DATA_DIR, f)).isDirectory()
  );
  const files = [];
  for (const country of countries) {
    const dir = path.join(DATA_DIR, country);
    fs.readdirSync(dir).filter(f => f.endsWith('.ndjson')).forEach(f => {
      const full = path.join(dir, f);
      const stat = fs.statSync(full);
      files.push({ country, name: f, path: full, size: stat.size, mtime: stat.mtime });
    });
  }
  files.sort((a, b) => new Date(b.mtime) - new Date(a.mtime));
  res.json(files);
});

// ── Logstash push (from file) ─────────────────────────────────────────────────
app.post('/api/send-logstash/:jobId', async (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job || !job.results.length) return res.status(404).json({ error: 'no results' });
  const net = require('net');
  const { host = 'localhost', port = 5000 } = req.body;
  const client = net.createConnection({ host, port }, () => {
    job.results.forEach(r =>
      client.write(JSON.stringify({ ...r, scraped_at: new Date().toISOString(), query: job.query }) + '\n')
    );
    client.end();
  });
  client.on('end', () => res.json({ sent: job.results.length, host, port }));
  client.on('error', err => res.status(500).json({ error: err.message }));
});

// ── Logs ─────────────────────────────────────────────────────────────────────
app.get('/api/logs', (req, res) => {
  res.json(logger.listFiles());
});

app.get('/api/logs/tail', (req, res) => {
  const n = parseInt(req.query.n) || 200;
  res.json(logger.tail(n));
});

app.get('/api/logs/read', (req, res) => {
  try {
    res.json(logger.readFile(req.query.path));
  } catch (err) {
    res.status(403).json({ error: err.message });
  }
});

app.get('/api/logs/download', (req, res) => {
  try {
    const entries = logger.readFile(req.query.path);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="${path.basename(req.query.path)}"`);
    res.send(entries.map(e => JSON.stringify(e)).join('\n'));
  } catch (err) {
    res.status(403).json({ error: err.message });
  }
});

// ── Current date ──────────────────────────────────────────────────────────────
app.get('/api/now', (req, res) => {
  res.json({ date: formatShodanDate(new Date()), iso: new Date().toISOString() });
});

app.listen(PORT, () => {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  console.log(`Shodan Scraper → http://localhost:${PORT}`);
  console.log(`Data directory  → ${DATA_DIR}`);
});
