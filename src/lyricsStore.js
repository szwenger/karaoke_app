const fs = require('node:fs/promises');
const path = require('node:path');
const { log } = require('./log');
const { paths } = require('./paths');

// { [songId]: { lyrics: string, source: 'lrclib' | 'akkordov' | 'mychords' | 'amdm', fetchedAt: number } }
// Same load-at-boot/save-on-every-change, /data (not disposable) convention
// as src/downloadedVideoIds.js/src/modePresets.js.
const DEFAULT_LYRICS_PATH = path.join(paths.dataDir, 'lyrics.json');

async function loadLyrics(lyricsPath = DEFAULT_LYRICS_PATH) {
  try {
    const parsed = JSON.parse(await fs.readFile(lyricsPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (err) {
    if (err.code !== 'ENOENT') log.warn(`Failed to read ${lyricsPath} — starting with no stored lyrics:`, err.message);
    return {};
  }
}

async function saveLyrics(lyrics, lyricsPath = DEFAULT_LYRICS_PATH) {
  await fs.mkdir(path.dirname(lyricsPath), { recursive: true });
  await fs.writeFile(lyricsPath, JSON.stringify(lyrics, null, 2), 'utf8');
}

class LyricsStore {
  #lyrics;
  #path;

  #writeChain = Promise.resolve();

  constructor(lyrics = {}, lyricsPath = DEFAULT_LYRICS_PATH) {
    this.#lyrics = lyrics;
    this.#path = lyricsPath;
  }

  static async load(lyricsPath = DEFAULT_LYRICS_PATH) {
    return new LyricsStore(await loadLyrics(lyricsPath), lyricsPath);
  }

  has(songId) {
    return Object.hasOwn(this.#lyrics, songId);
  }

  get(songId) {
    return this.#lyrics[songId];
  }

  async set(songId, { lyrics, source }) {
    this.#lyrics = { ...this.#lyrics, [songId]: { lyrics, source, fetchedAt: Date.now() } };
    // Chained, not fire-and-forget (same convention as StatsLog/settings
    // persistence) — two concurrent set()s (e.g. two overlapping downloads)
    // each write a full-snapshot JSON.stringify of #lyrics, and unchained
    // writes can resolve out of order: a slower write started from an
    // earlier snapshot can finish last and silently overwrite a newer one
    // on disk, permanently losing an entry that's still fine in memory
    // until the next restart reloads from disk.
    const snapshot = this.#lyrics;
    this.#writeChain = this.#writeChain.then(() => saveLyrics(snapshot, this.#path));
    await this.#writeChain;
  }
}

module.exports = { LyricsStore, loadLyrics, saveLyrics, DEFAULT_LYRICS_PATH };
