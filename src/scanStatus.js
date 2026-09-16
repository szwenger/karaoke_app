const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// One shared file for all three triggers (boot, rescan, optimize) — only one
// is ever active at a time in this single-server app, so a fixed well-known
// path is enough. See docs/superpowers/specs/2026-09-15-boot-scan-splash-design.md.
const DEFAULT_STATUS_PATH = path.join(os.tmpdir(), 'karaoke-scan-status.json');
const DEFAULT_CANCEL_PATH = path.join(os.tmpdir(), 'karaoke-scan-cancel.flag');

// Best-effort, same graceful-degradation convention as scanCache.js/log.js —
// a failed write just means the splash window (if one is even open) shows
// stale progress for one tick; it must never affect the real operation.
function writeStatus({ phase, done = 0, total = 0, finished = false, error = null }, statusPath = DEFAULT_STATUS_PATH) {
  try {
    fs.writeFileSync(statusPath, JSON.stringify({ phase, done, total, finished, error }));
  } catch {
    // disk full/permissions/missing dir — nothing watching it is worse off than before this existed
  }
}

function isCancelled(cancelPath = DEFAULT_CANCEL_PATH) {
  return fs.existsSync(cancelPath);
}

function clearCancelFlag(cancelPath = DEFAULT_CANCEL_PATH) {
  try {
    fs.unlinkSync(cancelPath);
  } catch {
    // already gone, or never existed — fine either way
  }
}

module.exports = { writeStatus, isCancelled, clearCancelFlag, DEFAULT_STATUS_PATH, DEFAULT_CANCEL_PATH };
