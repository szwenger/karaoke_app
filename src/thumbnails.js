const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');

// One cache dir, gitignored/regenerated — same treatment as .cache/song-scan-cache.json
// and public/vendor/. Keyed by song id (already a stable hash of the file's path relative
// to MEDIA_DIR, see src/songIndex.js), so it survives a rescan of unchanged files.
const THUMBNAIL_DIR = path.join(__dirname, '..', '.cache', 'thumbnails');

function getThumbnailCachePath(songId, cacheDir = THUMBNAIL_DIR) {
  return path.join(cacheDir, `${songId}.jpg`);
}

// Extracts the single embedded cover-art stream (found via songIndex.js's ffprobe,
// disposition attached_pic=1) as a standalone jpg. Never rejects — resolves false on any
// failure so callers can treat "no thumbnail" and "extraction failed" the same way.
function extractThumbnail(filePath, streamIndex, outPath) {
  return new Promise((resolve) => {
    execFile(
      'ffmpeg',
      ['-y', '-i', filePath, '-map', `0:${streamIndex}`, '-frames:v', '1', outPath],
      { timeout: 10_000 },
      (err) => resolve(!err),
    );
  });
}

// `extract` is injectable purely so tests can fake it without a real ffmpeg binary (same
// pattern as scanMediaFolder's injectable `probe` in src/songIndex.js); `cacheDir` likewise,
// so tests never touch the real project .cache/ dir (same pattern as scanCache.js's
// explicit `cachePath` parameter).
async function ensureThumbnailExtracted(song, { extract = extractThumbnail, cacheDir = THUMBNAIL_DIR } = {}) {
  const outPath = getThumbnailCachePath(song.id, cacheDir);
  try {
    await fs.access(outPath);
    return outPath; // already extracted on a previous request
  } catch {
    // not cached yet, fall through and extract
  }
  await fs.mkdir(cacheDir, { recursive: true });
  const ok = await extract(song.filePath, song.thumbnailStreamIndex, outPath);
  return ok ? outPath : null;
}

module.exports = { THUMBNAIL_DIR, getThumbnailCachePath, extractThumbnail, ensureThumbnailExtracted };
