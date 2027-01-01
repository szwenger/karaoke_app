const fs = require('node:fs/promises');
const path = require('node:path');
const { log } = require('./log');
const { paths } = require('./paths');
const { writeJsonAtomic } = require('./atomicWrite');

// Snapshot of the live Settings state (src/settings.js), auto-saved on every
// admin-panel change so it survives a server restart — see CLAUDE.md's
// Settings entry. Lives in /data, not .cache/: this is real party
// configuration an admin set on purpose, not a regenerable cache (same
// not-disposable convention as src/statsLog.js's play log).
const DEFAULT_STATE_PATH = path.join(paths.dataDir, 'settings.json');

// Missing/corrupt file resolves to {} (no persisted overrides) rather than
// throwing — same graceful-degradation convention as loadConfig()/loadScanCache().
async function loadPersistedSettings(statePath = DEFAULT_STATE_PATH) {
  try {
    return JSON.parse(await fs.readFile(statePath, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') log.warn(`Failed to read ${statePath} — starting with no persisted settings overrides (every setting reverts to its default):`, err.message);
    return {};
  }
}

async function savePersistedSettings(state, statePath = DEFAULT_STATE_PATH) {
  await writeJsonAtomic(statePath, state);
}

module.exports = { loadPersistedSettings, savePersistedSettings, DEFAULT_STATE_PATH };
