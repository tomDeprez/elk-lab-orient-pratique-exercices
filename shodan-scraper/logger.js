'use strict';

const fs = require('fs');
const path = require('path');

const LOGS_DIR = path.join(__dirname, 'logs');
fs.mkdirSync(LOGS_DIR, { recursive: true });

function getLogFile() {
  const date = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  return path.join(LOGS_DIR, `scraper-${date}.log`);
}

function write(entry) {
  const line = JSON.stringify({ ...entry, ts: new Date().toISOString() }) + '\n';
  fs.appendFileSync(getLogFile(), line, 'utf8');
}

// ── Public API ────────────────────────────────────────────────────────────────

const logger = {

  jobStart({ jobId, mode, query, country, headless, maxPages }) {
    write({ level: 'INFO', event: 'job_start', jobId, mode, query, country, headless, maxPages });
  },

  jobEnd({ jobId, mode, query, country, total, durationMs, file }) {
    write({ level: 'INFO', event: 'job_end', jobId, mode, query, country, total, durationMs, file });
  },

  jobError({ jobId, query, error }) {
    write({ level: 'ERROR', event: 'job_error', jobId, query, error });
  },

  request({ jobId, url, page }) {
    write({ level: 'INFO', event: 'request', jobId, url, page });
  },

  pageResult({ jobId, url, page, count, total }) {
    write({ level: 'INFO', event: 'page_result', jobId, url, page, count, total });
  },

  facet({ jobId, query, ports }) {
    write({ level: 'INFO', event: 'facet', jobId, query, portCount: ports.length,
      ports: ports.map(p => `${p.port}(${p.count})`).join(', ') });
  },

  portStart({ jobId, port, count, tick }) {
    write({ level: 'INFO', event: 'port_start', jobId, port, expectedCount: count, tick });
  },

  portEnd({ jobId, port, count, tick }) {
    write({ level: 'INFO', event: 'port_end', jobId, port, count, tick });
  },

  tick({ jobId, tick, date, query }) {
    write({ level: 'INFO', event: 'tick', jobId, tick, date, query });
  },

  jobStop({ jobId, total }) {
    write({ level: 'WARN', event: 'job_stop', jobId, total });
  },

  // List all log files with metadata
  listFiles() {
    if (!fs.existsSync(LOGS_DIR)) return [];
    return fs.readdirSync(LOGS_DIR)
      .filter(f => f.endsWith('.log'))
      .sort().reverse()
      .map(f => {
        const full = path.join(LOGS_DIR, f);
        const stat = fs.statSync(full);
        const lines = fs.readFileSync(full, 'utf8').trim().split('\n').filter(Boolean).length;
        return { name: f, path: full, size: stat.size, lines, mtime: stat.mtime };
      });
  },

  // Read a log file and return parsed entries
  readFile(filePath) {
    if (!filePath.startsWith(LOGS_DIR)) throw new Error('forbidden');
    return fs.readFileSync(filePath, 'utf8')
      .trim().split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  },

  // Tail last N lines from today's log
  tail(n = 100) {
    const file = getLogFile();
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8')
      .trim().split('\n').filter(Boolean).slice(-n)
      .map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  },
};

module.exports = logger;
