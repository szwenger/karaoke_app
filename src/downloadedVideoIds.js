const fs = require('node:fs/promises');
const path = require('node:path');
const { log } = require('./log');
const { paths } = require('./paths');
const { writeJsonAtomic } = require('./atomicWrite');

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
    if (Array.isArray(parsed)) return Object.fromEntries(parsed.map((id) => [id, null])); // written before song ids were kept
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err) {
    if (err.code !== 'ENOENT') log.warn(`Failed to read ${idsPath} — already-downloaded YouTube videos may be re-offered in search:`, err.message);
    return {}; // missing/corrupt file — first boot, or hand-edited away — start empty
  }
}

async function saveDownloadedVideoIds(ids, idsPath = DEFAULT_IDS_PATH) {
  await writeJsonAtomic(idsPath, ids);
}

// Same in-memory-plus-fs-backing shape as src/modePresets.js's
// CustomModePresets: one shared instance, mutated through add(), each write
// persisted to disk before resolving.
class DownloadedVideoIds {
  #ids;
  #path;

  // { [videoId]: id of the song it became, or null if that wasn't recorded }
  constructor(ids = {}, idsPath = DEFAULT_IDS_PATH) {
    this.#ids = { ...ids };
    this.#path = idsPath;
  }

  static async load(idsPath = DEFAULT_IDS_PATH) {
    return new DownloadedVideoIds(await loadDownloadedVideoIds(idsPath), idsPath);
  }

  has(videoId) {
    return Object.hasOwn(this.#ids, videoId);
  }

  songId(videoId) {
    return this.has(videoId) ? this.#ids[videoId] : null;
  }

  async add(videoId, songId = null) {
    if (this.has(videoId) && this.#ids[videoId] === songId) return;
    this.#ids[videoId] = songId;
    await saveDownloadedVideoIds(this.#ids, this.#path);
  }

  // A song whose file was renamed has a new id.
  async replaceSong(oldId, newId) {
    const videoId = Object.keys(this.#ids).find((id) => this.#ids[id] === oldId);
    if (videoId) await this.add(videoId, newId);
  }
}

module.exports = { DownloadedVideoIds, loadDownloadedVideoIds, saveDownloadedVideoIds, DEFAULT_IDS_PATH };
