const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { log } = require('./log');
const { paths } = require('./paths');

// One cache dir, gitignored/regenerated — same treatment as .cache/song-scan-cache.json
// and public/vendor/. Keyed by song id (already a stable hash of the file's path relative
// to MEDIA_DIR, see src/songIndex.js), so it survives a rescan of unchanged files.
const THUMBNAIL_DIR = path.join(paths.cacheDir, 'thumbnails');

function getThumbnailCachePath(song, cacheDir = THUMBNAIL_DIR) {
  return path.join(cacheDir, `${song.id}.jpg`);
}

// Sidecar recording the source file's mtimeMs *at extraction time* — deliberately not baked
// into the cache filename itself (an earlier version of this did that, and it meant every
// existing cache entry became an orphan under a new name the moment this shipped, forcing a
// full re-extraction of the whole library on next view). A cache entry with no sidecar (or
// an unreadable one) is trusted as-is rather than treated as stale, so upgrading doesn't
// force mass regeneration — only a file whose mtime has *actually* moved since since this
// tracking began gets invalidated.
function getThumbnailMetaPath(song, cacheDir = THUMBNAIL_DIR) {
  return path.join(cacheDir, `${song.id}.meta.json`);
}

async function readThumbnailMeta(metaPath) {
  try {
    return JSON.parse(await fs.readFile(metaPath, 'utf8'));
  } catch {
    return null; // missing or corrupt — treated as "unknown", not "stale"
  }
}

// Extracts a single frame as a standalone jpg — either the embedded cover-art stream
// (found via songIndex.js's ffprobe, disposition attached_pic=1) or, as a fallback for
// files with no cover art, a real frame from the video stream a few seconds in
// (`seekSeconds` set). Never rejects — resolves false on any failure so callers can treat
// "no thumbnail" and "extraction failed" the same way.
//
// The jpg comes through stdout and ffmpeg is stopped as soon as it is complete: ffmpeg 9
// has the cover at once but then reads the rest of the song before it exits, which on a
// network drive took longer than the timeout.
function extractThumbnail(filePath, streamIndex, outPath, { seekSeconds, run = execFile } = {}) {
  return new Promise((resolve) => {
    // -ss before -i is a fast (input-side) seek — fine here since we just want
    // *a* representative frame, not an exact one.
    const seekArgs = seekSeconds != null ? ['-ss', String(seekSeconds)] : [];
    const startedAt = Date.now();
    const chunks = [];
    let tail = Buffer.alloc(0);
    let complete = false;
    const child = run(
      'ffmpeg',
      [...seekArgs, '-i', filePath, '-map', `0:${streamIndex}`, '-frames:v', '1', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1'],
      { timeout: 10_000, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 },
      async (err) => {
        if (complete) {
          try {
            await fs.writeFile(outPath, Buffer.concat(chunks));
            return resolve(true);
          } catch (writeErr) {
            err = writeErr;
          }
        }
        err ??= new Error('ffmpeg wrote no complete picture');
        // Previously swallowed entirely — logged now because a silent failure here (e.g.
        // ffmpeg timing out under disk contention from another process touching the same
        // file) looks identical from the outside to "extraction never ran at all". See the
        // failure-cooldown in ensureThumbnailExtracted for why this no longer retries (and
        // re-logs) on every single subsequent view of the same song.
        log.warn(`[thumbnails] extraction failed for ${filePath} after ${Date.now() - startedAt}ms: ${err.message}`);
        resolve(false);
      },
    );
    child.stdout?.on('data', (chunk) => {
      chunks.push(chunk);
      tail = Buffer.concat([tail, chunk]).subarray(-2);
      // FF D9 ends a jpg and can't occur inside its picture data.
      if (!complete && tail.length === 2 && tail[0] === 0xff && tail[1] === 0xd9) {
        complete = true;
        child.kill();
      }
    });
  });
}

// 5s wasn't far enough in — real repro: Sing King's entire catalog has a branded logo
// intro that runs well past 5s, so every one of their songs got the same logo frame as
// its "cover". 30s is still cheap to seek to and reliably past any intro across the
// libraries seen so far (Sing King, Kalinka Karaoke, MusisiKaraoke).
const FALLBACK_FRAME_SEEK_SECONDS = 30;

// A song whose extraction just failed (e.g. ffmpeg timing out because something else is
// touching the same file) is *not* cached as failed on disk — deliberately, so it's
// automatically retried once the underlying cause clears rather than staying broken until a
// mtime change or a manual cache clear. But without a cooldown, every single request for
// that song (a page of search results can render a dozen thumbnails at once) would each
// independently spawn ffmpeg and independently re-hit the same failure. This in-memory map makes "retry, just not immediately" cheap: a request
// within the cooldown window returns null straight away, no ffmpeg, no repeat log line.
const FAILURE_COOLDOWN_MS = 60_000;
const recentFailures = new Map(); // song.id -> Date.now() it last failed

// `extract`/`cacheDir` are injectable purely so tests can fake ffmpeg and avoid touching the
// real project .cache/ dir (same pattern as scanMediaFolder's injectable `probe` in
// src/songIndex.js and scanCache.js's `cachePath`); `now` likewise, so the cooldown above is
// testable without a real 60s wait.
async function ensureThumbnailExtracted(
  song,
  { extract = extractThumbnail, cacheDir = THUMBNAIL_DIR, now = Date.now, allowExtraction = true } = {},
) {
  const outPath = getThumbnailCachePath(song, cacheDir);
  const metaPath = getThumbnailMetaPath(song, cacheDir);
  // Embedded cover art wins when present; otherwise fall back to a real video
  // frame (see songIndex.js's videoStreamIndex) rather than showing a placeholder.
  const usingFallbackFrame = song.thumbnailStreamIndex == null;
  const streamIndex = song.thumbnailStreamIndex ?? song.videoStreamIndex;
  const cacheHit = await fs.access(outPath).then(() => true, () => false);
  if (cacheHit) {
    // allowExtraction=false (settings.js's thumbnailExtractionEnabled) means
    // "don't do new extraction work", not "don't serve what's already
    // there" — a stale-but-cached frame beats a placeholder, so skip the
    // staleness re-check entirely rather than invalidating into a miss this
    // call isn't allowed to fill back in.
    if (!allowExtraction) return outPath;
    const meta = await readThumbnailMeta(metaPath);
    const mtimeStale = meta != null && song.mtimeMs != null && meta.mtimeMs !== song.mtimeMs;
    // Only meaningful for the fallback-frame path — a cover-art extraction never used
    // seekSeconds, so a missing/mismatched value there says nothing about staleness.
    // Real repro: FALLBACK_FRAME_SEEK_SECONDS moved 5 -> 30 (5s landed on Sing King's
    // logo intro for their whole catalog) after thousands of frames were already
    // cached at the old seek point — those need to be caught here, not left stuck.
    const seekStale = usingFallbackFrame && meta?.seekSeconds !== FALLBACK_FRAME_SEEK_SECONDS;
    if (!mtimeStale && !seekStale) return outPath; // no sidecar + cover-art path (legacy/pre-tracking entry) is trusted as-is
    log.info(`[thumbnails] cache stale for ${song.id} (${mtimeStale ? `mtime ${meta.mtimeMs} -> ${song.mtimeMs}` : `seek ${meta?.seekSeconds} -> ${FALLBACK_FRAME_SEEK_SECONDS}`}), re-extracting`);
  }
  if (!allowExtraction) return null; // no cache yet, and extraction is disabled — nothing to serve
  const lastFailedAt = recentFailures.get(song.id);
  if (lastFailedAt != null && now() - lastFailedAt < FAILURE_COOLDOWN_MS) return null;
  if (streamIndex == null) return null;
  await fs.mkdir(cacheDir, { recursive: true });
  // Extract to a private temp file and rename into place on success, rather than having
  // ffmpeg write outPath directly — two concurrent first-time requests for the same song
  // (e.g. two guests searching the same trending song at once) would otherwise both spawn
  // ffmpeg against the *same* outPath, racing writes into one file. Since the cache check
  // above is a plain existence/mtime check, whatever got left behind — corrupt or not —
  // would then be served as "cached" forever.
  const tempPath = path.join(cacheDir, `.tmp-${song.id}-${process.pid}-${crypto.randomUUID()}.jpg`);
  const ok = await extract(song.filePath, streamIndex, tempPath, {
    seekSeconds: usingFallbackFrame ? FALLBACK_FRAME_SEEK_SECONDS : null,
  });
  if (!ok) {
    recentFailures.set(song.id, now());
    await fs.rm(tempPath, { force: true });
    return null;
  }
  recentFailures.delete(song.id);
  try {
    await fs.rename(tempPath, outPath);
  } catch {
    // Unlike POSIX, Windows' rename() refuses to replace an existing destination — if a
    // concurrent request already won the race and renamed its own temp file into place
    // first, that result is equally valid; just drop ours.
    await fs.rm(tempPath, { force: true });
  }
  // Best-effort — a failed sidecar write just means this entry falls back to "trust as-is"
  // (same as any pre-tracking legacy entry) next time, never a hard failure.
  await fs.writeFile(metaPath, JSON.stringify({ mtimeMs: song.mtimeMs, seekSeconds: usingFallbackFrame ? FALLBACK_FRAME_SEEK_SECONDS : null })).catch(() => {});
  log.info(`[thumbnails] extracted for ${song.id} -> ${outPath}`);
  return outPath;
}

module.exports = { THUMBNAIL_DIR, getThumbnailCachePath, extractThumbnail, ensureThumbnailExtracted };
