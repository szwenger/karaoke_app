const fs = require('node:fs');
const path = require('node:path');
const { paths } = require('./paths');

// One log file per server run instead of one ever-growing file — easier to hand over "the
// log from tonight's party" and easier to grep. Capped at MAX_SESSION_LOGS: this app runs
// via launch.bat/tray, not systemd, so nothing else ever cleans these up.
const LOGS_DIR = paths.logDir;
const MAX_SESSION_LOGS = 10;
// ponytail: flat 5MB-then-rotate-once per session file, not real multi-generation rotation —
// fine for a log that's read by a human after a party, not machine-parsed at scale. A single
// session hitting this is already unusual since INFO-level events are the only high-frequency
// ones and this is a courtesy cap, not a hard guarantee.
const MAX_SIZE_BYTES = 5 * 1024 * 1024;

function sessionLogPath(dir = LOGS_DIR, at = new Date()) {
  return path.join(dir, `server-${at.toISOString().replace(/[:.]/g, '-')}.log`);
}

// Best-effort, same as the rest of this module (permissions/disk-full just mean logging
// degrades, never throws). Only ever called for the default session path (see
// ensureDirReady below) — a caller-supplied logPath (tests, or any future one-off logger)
// never has sibling session files pruned out from under it.
function pruneOldSessionLogs(dir = LOGS_DIR, keep = MAX_SESSION_LOGS - 1) {
  try {
    const sessionFiles = fs.readdirSync(dir).filter((f) => /^server-.*\.log$/.test(f));
    const byAge = sessionFiles
      .map((f) => ({ f, mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const { f } of byAge.slice(keep)) fs.rmSync(path.join(dir, f), { force: true });
  } catch {
    // dir doesn't exist yet, or unreadable — nothing to prune
  }
}

const DEFAULT_LOG_PATH = sessionLogPath();

// Prefix messages with a `[component]` tag (see thumbnails.js for an example) — format()
// just joins whatever args it's given, so `[timestamp] [LEVEL] [component] message` stays
// plain-text grep/findstr-filterable by level (`grep '\[WARN\]'`) and by component
// (`grep '\[thumbnails\]'`) without needing a real query layer.
function format(level, args) {
  const message = args.map((a) => (a instanceof Error ? a.stack || a.message : String(a))).join(' ');
  return `[${new Date().toISOString()}] [${level}] ${message}\n`;
}

// Factory rather than a bare singleton so tests can point a logger at a throwaway file
// instead of this repo's real logs/ dir — same injectable-path convention as
// scanCache.js's `cachePath` / thumbnails.js's `cacheDir` params.
function createLogger(logPath = DEFAULT_LOG_PATH) {
  let dirReady = false;
  function ensureDirReady() {
    if (dirReady) return;
    dirReady = true;
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      if (logPath === DEFAULT_LOG_PATH) pruneOldSessionLogs(path.dirname(logPath));
      const stat = fs.statSync(logPath, { throwIfNoEntry: false });
      if (stat && stat.size > MAX_SIZE_BYTES) fs.renameSync(logPath, `${logPath}.old`);
    } catch {
      // best-effort (permissions, disk full) — console output below is still the fallback
    }
  }
  return {
    // Routine/successful events — this can be called once per request (e.g. a thumbnail
    // cache hit), so unlike warn/error below it must never block the event loop: fs.appendFile
    // is async/fire-and-forget rather than appendFileSync. Worst case under real disk pressure
    // is a dropped or delayed log line, never a stalled request.
    info(...args) {
      console.log(...args);
      ensureDirReady();
      fs.appendFile(logPath, format('INFO', args), () => {});
    },
    warn(...args) {
      console.warn(...args);
      ensureDirReady();
      try {
        fs.appendFileSync(logPath, format('WARN', args));
      } catch {
        // disk full/permissions — swallow, console output already happened
      }
    },
    error(...args) {
      console.error(...args);
      ensureDirReady();
      try {
        fs.appendFileSync(logPath, format('ERROR', args));
      } catch {
        // disk full/permissions — swallow, console output already happened
      }
    },
  };
}

module.exports = { log: createLogger(), createLogger, format, DEFAULT_LOG_PATH, sessionLogPath, pruneOldSessionLogs };
