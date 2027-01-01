const fs = require('node:fs/promises');
const path = require('node:path');
const { log } = require('./log');
const { paths } = require('./paths');
const { writeJsonAtomic } = require('./atomicWrite');

// Global (no accounts — see CLAUDE.md's "Explicitly out of scope") set of
// favorited song ids, keyed by addedAt timestamp so the Browse tab's
// "Favorites only" sort (src/server.js's sortSongs) can show most-recently-
// favorited first. Lives in /data, same not-disposable convention as
// src/downloadedVideoIds.js/modePresets.js.
const DEFAULT_FAVORITES_PATH = path.join(paths.dataDir, 'favorites.json');

async function loadFavorites(favoritesPath = DEFAULT_FAVORITES_PATH) {
  try {
    const parsed = JSON.parse(await fs.readFile(favoritesPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (err) {
    if (err.code !== 'ENOENT') log.warn(`Failed to read ${favoritesPath} — starting with no favorites:`, err.message);
    return {}; // missing/corrupt file — first boot, or hand-edited away — start empty
  }
}

async function saveFavorites(favorites, favoritesPath = DEFAULT_FAVORITES_PATH) {
  await writeJsonAtomic(favoritesPath, favorites);
}

// Same in-memory-object-plus-fs-backing shape as src/modePresets.js's
// CustomModePresets: one shared instance, mutated through add()/remove(),
// each write persisted to disk before resolving.
class Favorites {
  #favorites;
  #path;

  constructor(favorites = {}, favoritesPath = DEFAULT_FAVORITES_PATH) {
    this.#favorites = favorites;
    this.#path = favoritesPath;
  }

  static async load(favoritesPath = DEFAULT_FAVORITES_PATH) {
    return new Favorites(await loadFavorites(favoritesPath), favoritesPath);
  }

  has(songId) {
    return Object.hasOwn(this.#favorites, songId);
  }

  // Most-recently-added first, per the Browse tab's "Favorites only" sort.
  ids() {
    return Object.entries(this.#favorites)
      .sort((a, b) => b[1] - a[1])
      .map(([songId]) => songId);
  }

  async add(songId) {
    if (this.has(songId)) return;
    this.#favorites = { ...this.#favorites, [songId]: Date.now() };
    await saveFavorites(this.#favorites, this.#path);
  }

  // A song whose file was renamed has a new id.
  async replaceSong(oldId, newId) {
    if (oldId === newId || !this.has(oldId)) return;
    const { [oldId]: addedAt, ...rest } = this.#favorites;
    this.#favorites = { ...rest, [newId]: addedAt };
    await saveFavorites(this.#favorites, this.#path);
  }

  // Returns false (no throw) for an id that was never favorited, so the
  // route handler can turn that into a plain 404.
  async remove(songId) {
    if (!this.has(songId)) return false;
    const { [songId]: _removed, ...rest } = this.#favorites;
    this.#favorites = rest;
    await saveFavorites(this.#favorites, this.#path);
    return true;
  }
}

module.exports = { Favorites, loadFavorites, saveFavorites, DEFAULT_FAVORITES_PATH };
