const fs = require('node:fs');
const path = require('node:path');

// Errors/warnings only (see CLAUDE.md) — console.log's existing boot-progress
// lines (scan progress, "mpv IPC connected", etc.) stay plain console.log,
// untouched. This exists so a real failure survives past the terminal
// scrollback: launch.bat's tray already redirects stdout/stderr to
// %TEMP%\karaoke-server-std{out,err}.log, but that only happens when
// launched via the tray — this also writes a stable, repo-local file for a
// plain `npm start`/dev run, and is regardless a nicer place to grep than a
// raw console transcript (timestamped, warnings/errors only).
const DEFAULT_LOG_PATH = path.join(__dirname, '..', 'logs', 'server.log');
// ponytail: flat 5MB-then-rotate-once, not real multi-generation rotation —
// fine for a log that's warnings/errors only and gets read by a human after
// a party, not machine-parsed at scale.
const MAX_SIZE_BYTES = 5 * 1024 * 1024;

function format(level, args) {
  const message = args.map((a) => (a instanceof Error ? a.stack || a.message : String(a))).join(' ');
  return `[${new Date().toISOString()}] [${level}] ${message}\n`;
}

// Factory rather than a bare singleton so tests can point a logger at a
// throwaway file instead of this repo's real logs/server.log — same
// injectable-path convention as scanCache.js's `cachePath` / thumbnails.js's
// `cacheDir` params.
function createLogger(logPath = DEFAULT_LOG_PATH) {
  let dirReady = false;
  function ensureDirReady() {
    if (dirReady) return;
    dirReady = true;
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      const stat = fs.statSync(logPath, { throwIfNoEntry: false });
      if (stat && stat.size > MAX_SIZE_BYTES) fs.renameSync(logPath, `${logPath}.old`);
    } catch {
      // best-effort (permissions, disk full) — console output below is
      // still the fallback either way.
    }
  }
  function append(level, args) {
    ensureDirReady();
    try {
      fs.appendFileSync(logPath, format(level, args));
    } catch {
      // disk full/permissions — swallow, console output already happened
    }
  }
  return {
    warn(...args) {
      console.warn(...args);
      append('WARN', args);
    },
    error(...args) {
      console.error(...args);
      append('ERROR', args);
    },
  };
}

module.exports = { log: createLogger(), createLogger, format, DEFAULT_LOG_PATH };
