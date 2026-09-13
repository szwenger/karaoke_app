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

// Extracts a single frame as a standalone jpg — either the embedded cover-art stream
// (found via songIndex.js's ffprobe, disposition attached_pic=1) or, as a fallback for
// files with no cover art, a real frame from the video stream a few seconds in
// (`seekSeconds` set). Never rejects — resolves false on any failure so callers can treat
// "no thumbnail" and "extraction failed" the same way.
function extractThumbnail(filePath, streamIndex, outPath, { seekSeconds } = {}) {
  return new Promise((resolve) => {
    // -ss before -i is a fast (input-side) seek — fine here since we just want
    // *a* representative frame, not an exact one.
    const seekArgs = seekSeconds != null ? ['-ss', String(seekSeconds)] : [];
    execFile(
      'ffmpeg',
      ['-y', ...seekArgs, '-i', filePath, '-map', `0:${streamIndex}`, '-frames:v', '1', outPath],
      { timeout: 10_000 },
      (err) => resolve(!err),
    );
  });
}

// A frame grabbed 5s in is a reasonable stand-in cover across typical karaoke videos —
// early enough to still be cheap to seek to, late enough to usually be past a black/logo
// intro frame.
const FALLBACK_FRAME_SEEK_SECONDS = 5;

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
  // Embedded cover art wins when present; otherwise fall back to a real video
  // frame (see songIndex.js's videoStreamIndex) rather than showing a placeholder.
  const usingFallbackFrame = song.thumbnailStreamIndex == null;
  const streamIndex = song.thumbnailStreamIndex ?? song.videoStreamIndex;
  if (streamIndex == null) return null;
  await fs.mkdir(cacheDir, { recursive: true });
  const ok = await extract(song.filePath, streamIndex, outPath, {
    seekSeconds: usingFallbackFrame ? FALLBACK_FRAME_SEEK_SECONDS : null,
  });
  return ok ? outPath : null;
}

module.exports = { THUMBNAIL_DIR, getThumbnailCachePath, extractThumbnail, ensureThumbnailExtracted };
