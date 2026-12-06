const fs = require('node:fs/promises');
const path = require('node:path');
const { log } = require('./log');
const { paths } = require('./paths');

// Tracks every YouTube video ID this app's own download fallback has ever
// downloaded (see src/server.js's POST /api/youtube/download) so a later
// search doesn't keep re-offering something already sitting in the library —
// see docs/youtube-fallback.md. Lives in /data (not .cache/), same
// not-disposable convention as src/modePresets.js/settingsPersistence.js.
//
// Deliberately scoped to what THIS app has downloaded, not any external
// yt-dlp --download-archive a channel folder might already have from a
// separate, manual bulk-download process (e.g. a whole channel ripped ahead
// of time) — wiring those in would need knowing where each one lives on
// disk, which isn't something this app tracks or asks for today.
const DEFAULT_IDS_PATH = path.join(paths.dataDir, 'youtube-downloaded-ids.json');

async function loadDownloadedVideoIds(idsPath = DEFAULT_IDS_PATH) {
  try {
    const parsed = JSON.parse(await fs.readFile(idsPath, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    if (err.code !== 'ENOENT') log.warn(`Failed to read ${idsPath} — already-downloaded YouTube videos may be re-offered in search:`, err.message);
    return []; // missing/corrupt file — first boot, or hand-edited away — start empty
  }
}

async function saveDownloadedVideoIds(ids, idsPath = DEFAULT_IDS_PATH) {
  await fs.mkdir(path.dirname(idsPath), { recursive: true });
  await fs.writeFile(idsPath, JSON.stringify(ids, null, 2), 'utf8');
}

// Same in-memory-plus-fs-backing shape as src/modePresets.js's
// CustomModePresets: one shared instance, mutated through add(), each write
// persisted to disk before resolving.
class DownloadedVideoIds {
  #ids;
  #path;

  constructor(ids = [], idsPath = DEFAULT_IDS_PATH) {
    this.#ids = new Set(ids);
    this.#path = idsPath;
  }

  static async load(idsPath = DEFAULT_IDS_PATH) {
    return new DownloadedVideoIds(await loadDownloadedVideoIds(idsPath), idsPath);
  }

  has(videoId) {
    return this.#ids.has(videoId);
  }

  async add(videoId) {
    if (this.#ids.has(videoId)) return;
    this.#ids.add(videoId);
    await saveDownloadedVideoIds([...this.#ids], this.#path);
  }
}

module.exports = { DownloadedVideoIds, loadDownloadedVideoIds, saveDownloadedVideoIds, DEFAULT_IDS_PATH };
