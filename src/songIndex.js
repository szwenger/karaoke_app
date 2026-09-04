const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const Fuse = require('fuse.js');

const SUPPORTED_EXTENSIONS = new Set(['.mkv', '.mp4', '.m4a']);

// "Artist - Title.ext" is the common karaoke-rip convention; anything else
// falls back to the whole filename (sans extension) as the title, no artist.
function parseFilename(filePath) {
  const base = path.basename(filePath, path.extname(filePath));
  // Require whitespace around the hyphen so a hyphen inside a name (e.g.
  // "a-ha", "Blink-182") isn't mistaken for the artist/title separator.
  const match = base.match(/^(.+?)\s+-\s+(.+)$/);
  if (match) return { artist: match[1].trim(), title: match[2].trim() };
  return { artist: null, title: base.trim() };
}

// Real metadata source: ffprobe's format tags + duration. Resolves to null
// (never rejects) on any failure so callers can fall back to filename
// parsing uniformly, whether ffprobe is missing, errors, or the file just
// has no tags.
function ffprobe(filePath) {
  return new Promise((resolve) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-print_format', 'json', '-show_format', filePath],
      { timeout: 10_000 },
      (err, stdout) => {
        if (err) return resolve(null);
        try {
          const parsed = JSON.parse(stdout);
          const tags = parsed.format?.tags || {};
          const rawDuration = parsed.format?.duration;
          resolve({
            title: tags.title || tags.TITLE || null,
            artist: tags.artist || tags.ARTIST || null,
            duration: rawDuration ? Number(rawDuration) : null,
          });
        } catch {
          resolve(null);
        }
      },
    );
  });
}

function makeId(relativePath) {
  return crypto.createHash('sha1').update(relativePath).digest('hex').slice(0, 16);
}

async function buildSongRecord(mediaDir, filePath, probe) {
  const relativePath = path.relative(mediaDir, filePath);
  const filenameGuess = parseFilename(filePath);
  const probed = (await probe(filePath)) || {};
  return {
    id: makeId(relativePath),
    filePath,
    title: probed.title || filenameGuess.title,
    artist: probed.artist || filenameGuess.artist,
    duration: probed.duration ?? null,
  };
}

async function walk(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walk(fullPath)));
    } else if (SUPPORTED_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      files.push(fullPath);
    }
  }
  return files;
}

async function scanMediaFolder(mediaDir, { probe = ffprobe } = {}) {
  const filePaths = await walk(mediaDir);
  const songs = [];
  for (const filePath of filePaths) {
    songs.push(await buildSongRecord(mediaDir, filePath, probe));
  }
  return songs;
}

class SongIndex {
  #songs = [];
  #fuse;

  constructor(songs = []) {
    this.setSongs(songs);
  }

  setSongs(songs) {
    this.#songs = songs;
    this.#fuse = new Fuse(songs, { keys: ['title', 'artist'], threshold: 0.35 });
  }

  getAll() {
    return this.#songs;
  }

  getById(id) {
    return this.#songs.find((song) => song.id === id) || null;
  }

  search(query) {
    if (!query || !query.trim()) return this.#songs;
    return this.#fuse.search(query).map((result) => result.item);
  }
}

module.exports = { scanMediaFolder, buildSongRecord, parseFilename, ffprobe, SongIndex, SUPPORTED_EXTENSIONS };
