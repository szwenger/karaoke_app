const fs = require('node:fs');
const path = require('node:path');
const { log } = require('./log');
const { paths } = require('./paths');

// User-editable, gitignored (see .gitignore's existing config.local.json
// entry) local config — currently just the optional WiFi credentials for the
// second, WiFi-join QR code shown on mpv's idle screen (see src/hostInfo.js
// and src/idleScreen.js). Replaced an earlier
// launch.bat prompt that persisted these via `setx` env vars: a plain JSON
// file the user can hand-edit is simpler than a two-prompt cmd.exe flow (and
// ran into real cmd.exe bugs doing it that way — see CLAUDE.md), and this is
// a hotspot password, not a secret worth more ceremony than that.
const CONFIG_PATH = paths.configPath;

// Missing or invalid file both resolve to "no config" rather than throwing —
// same graceful-degradation convention as a missing MEDIA_DIR or mpv
// connection elsewhere in this app.
function loadConfig(configPath = CONFIG_PATH) {
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    // ENOENT (no config.local.json at all) is the common, expected case —
    // only warn when the file exists but couldn't actually be used (bad
    // JSON, permissions), which otherwise silently drops an admin's hand-
    // edited WiFi credentials/parser rules with zero explanation.
    if (err.code !== 'ENOENT') log.warn(`Failed to read ${configPath} — starting with no local config overrides:`, err.message);
    return {};
  }
}

// Per-folder filename parser rules (see the "Per-folder parser rules" section
// in songIndex.js). The older `channelFilenameOrder` key
// ({ "folder": "title-artist" }) still works: it's folded in as that folder's
// `order`, with an explicit `channelParserRules` entry winning over it.
function resolveChannelParserRules(config) {
  const rules = {};
  for (const [channel, order] of Object.entries(config.channelFilenameOrder || {})) rules[channel] = { order };
  for (const [channel, entry] of Object.entries(config.channelParserRules || {})) rules[channel] = { ...rules[channel], ...entry };
  return rules;
}

module.exports = { loadConfig, resolveChannelParserRules, CONFIG_PATH };
