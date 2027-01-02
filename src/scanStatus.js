const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// One shared file for all three triggers (boot, rescan, optimize) — only one
// is ever active at a time in this single-server app, so a fixed well-known
// path is enough.
const DEFAULT_STATUS_PATH = path.join(os.tmpdir(), 'karaoke-scan-status.json');
const DEFAULT_CANCEL_PATH = path.join(os.tmpdir(), 'karaoke-scan-cancel.flag');

// Best-effort, same graceful-degradation convention as scanCache.js/log.js —
// a failed write just means the splash window (if one is even open) shows
// stale progress for one tick; it must never affect the real operation.
// `progress` (0..1, boot only) is the splash's cue to render one continuous
// bar across the whole boot sequence instead of a per-step indeterminate
// sweep — see BOOT_STAGES in server.js. Rescan/optimize never pass it, so
// splash.ps1 falls back to their own done/total file-count fraction.
function writeStatus({ phase, done = 0, total = 0, finished = false, error = null, progress = null }, statusPath = DEFAULT_STATUS_PATH) {
  try {
    fs.writeFileSync(statusPath, JSON.stringify({ phase, done, total, finished, error, progress }));
  } catch {
    // disk full/permissions/missing dir — nothing watching it is worse off than before this existed
  }
}

function isCancelled(cancelPath = DEFAULT_CANCEL_PATH) {
  return fs.existsSync(cancelPath);
}

function requestCancel(cancelPath = DEFAULT_CANCEL_PATH) {
  fs.writeFileSync(cancelPath, '');
}

function clearCancelFlag(cancelPath = DEFAULT_CANCEL_PATH) {
  try {
    fs.unlinkSync(cancelPath);
  } catch {
    // already gone, or never existed — fine either way
  }
}

module.exports = { writeStatus, isCancelled, requestCancel, clearCancelFlag, DEFAULT_STATUS_PATH, DEFAULT_CANCEL_PATH };
