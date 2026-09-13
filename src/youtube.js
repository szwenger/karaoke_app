const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { log } = require('./log');

// The YouTube-download fallback for songs missing from the local library:
// search (metadata only, no download) -> admin/user picks one and confirms an
// editable Artist/Songname -> download -> src/musicbrainz.js enriches tags ->
// src/songIndex.js's buildSongRecord() indexes it like any scanned file (see
// src/server.js's POST /api/youtube/download). Same execFile-based,
// never-reject, injectable-function conventions as src/thumbnails.js and
// src/idleScreen.js.

const DOWNLOADS_DIRNAME = 'karaoke_app-downloads';

// Fallback root when MEDIA_DIR is unset or the drive it points at isn't
// actually mounted right now (e.g. a USB library drive unplugged) — found via
// a real download attempt in exactly that state, which failed with
// `ENOENT ... mkdir '\\?'` from trying to create a folder on a nonexistent
// drive. `getDownloadsDir()` is applied to this the same way as a real
// MEDIA_DIR, so the download still lands in a `karaoke_app-downloads`
// subfolder, just inside the app's own directory instead of the library.
const APP_LOCAL_MEDIA_ROOT = path.join(__dirname, '..');

function getDownloadsDir(mediaDir) {
  return path.join(mediaDir, DOWNLOADS_DIRNAME);
}

// Never throws — resolves to `mediaDir` itself when it's set and actually
// reachable, otherwise APP_LOCAL_MEDIA_ROOT. Downloads always need somewhere
// to land regardless of whether the configured library is currently present.
async function resolveDownloadsRoot(mediaDir) {
  if (mediaDir) {
    try {
      await fs.access(mediaDir);
      return mediaDir;
    } catch {
      // drive not mounted — fall through to the local fallback
    }
  }
  return APP_LOCAL_MEDIA_ROOT;
}

// Boot-time-only, same warn-don't-fail shape as platform.checkRubberbandSupport()
// — a missing yt-dlp just means the feature quietly does nothing (search
// resolves [], download resolves false) rather than crashing the server.
function checkYtDlpAvailable({ execFileImpl = execFile } = {}) {
  return new Promise((resolve) => {
    execFileImpl('yt-dlp', ['--version'], { timeout: 10_000 }, (err) => resolve(!err));
  });
}

// yt-dlp's `--dump-json --flat-playlist` prints one JSON object per line for
// a ytsearchN: pseudo-URL — confirmed against the real installed yt-dlp
// (2026.08.19), not assumed from docs: each line carries at least `id`,
// `title`, `channel`, `duration`, and a `thumbnails` array (smallest-first;
// no singular `thumbnail` field is present in flat-playlist mode), so this
// always reads the array's last (largest) entry.
function parseSearchLine(line) {
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    return null;
  }
  if (!entry?.id) return null;
  const thumbnails = Array.isArray(entry.thumbnails) ? entry.thumbnails : [];
  return {
    videoId: entry.id,
    title: entry.title || entry.id,
    channel: entry.channel || entry.uploader || null,
    duration: typeof entry.duration === 'number' ? entry.duration : null,
    thumbnailUrl: thumbnails.length ? thumbnails[thumbnails.length - 1].url : null,
  };
}

// Never throws — resolves [] on a missing binary, network failure, or a
// query that turns up nothing, same convention as every other external call
// in this app. `limit` mirrors the `ytsearchN:` prefix yt-dlp itself expects.
function searchYoutube(query, { execFileImpl = execFile, limit = 10 } = {}) {
  return new Promise((resolve) => {
    if (!query || !query.trim()) return resolve([]);
    execFileImpl(
      'yt-dlp',
      [`ytsearch${limit}:${query}`, '--dump-json', '--flat-playlist', '--no-warnings', '--skip-download'],
      { timeout: 30_000, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout) return resolve([]);
        const results = stdout
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
          .map(parseSearchLine)
          .filter(Boolean);
        resolve(results);
      },
    );
  });
}

// Strips characters Windows (and, for safety, POSIX-hostile ones too) can't
// have in a filename, trims, and collapses whitespace — the admin-confirmed
// Artist/Songname are free-text and become the actual saved filename, so
// this has to be defensive, not just a nicety.
function sanitizeFilenameComponent(str) {
  return String(str)
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Format selector and -ciw flags are the user's own long-standing yt-dlp
// recipe for their existing karaoke library (137/248/247/136 = specific
// itags for progressively lower-than-1080p video-only streams, each paired
// with bestaudio) — reused as-is rather than a generic bestvideo/bestaudio
// selector, deliberately trading "always the literal best" for "good enough,
// smaller files," matching what the rest of that person's library already
// looks like. `-c` (continue) lets an interrupted download resume rather
// than restart; `-i` (ignore-errors)/`-w` (no-overwrites) are harmless for a
// single video like this (they matter more for the playlist/channel use this
// recipe was written for) but kept for parity with the known-working command.
// Never throws — resolves false on any failure (bad videoId, network error,
// missing binary, disk full, etc.); a generous timeout since this is a real
// download, not a metadata/thumbnail call like this codebase's other
// execFile timeouts.
function downloadYoutubeVideo(videoId, outPath, { execFileImpl = execFile } = {}) {
  return new Promise((resolve) => {
    execFileImpl(
      'yt-dlp',
      [
        '-ciw',
        '-f', '137+bestaudio/248+bestaudio/247+bestaudio/136+bestaudio/best',
        '--merge-output-format', 'mp4',
        '--no-warnings',
        '-o', outPath,
        `https://www.youtube.com/watch?v=${videoId}`,
      ],
      { timeout: 10 * 60_000 },
      (err, stdout, stderr) => {
        // The function itself still only ever resolves a boolean (never
        // throws — see the doc comment above), but a bare `false` gave no
        // way to find out *why* a real download failed short of adding
        // ad-hoc instrumentation after the fact. yt-dlp puts its actual
        // failure reason (bot-check, age/region block, no PATH match, disk
        // error, etc.) on stderr, so log it here — this is what shows up in
        // the console window launch.bat opens (un-minimize it to read it).
        if (err) {
          log.error(`YouTube download failed for video ${videoId}:`, err.message);
          if (stderr) log.error(stderr.trim());
        }
        resolve(!err);
      },
    );
  });
}

// Best-effort — ffmpeg can't edit container metadata in place, so this remuxes
// (stream-copies, no re-encode) to a temp file and swaps it over the
// original. A failure here must not undo an otherwise-successful download —
// callers should treat this as belt-and-suspenders enrichment, matching the
// pause/loop-file reset philosophy in src/playbackOrchestrator.js.
async function applyMetadataTags(filePath, tags, { execFileImpl = execFile } = {}) {
  const entries = Object.entries(tags || {}).filter(([, value]) => value != null);
  if (!entries.length) return false;
  const tmpPath = `${filePath}.tagged.tmp${path.extname(filePath)}`;
  const args = ['-y', '-i', filePath, '-c', 'copy'];
  for (const [key, value] of entries) args.push('-metadata', `${key}=${value}`);
  args.push(tmpPath);
  const ok = await new Promise((resolve) => {
    execFileImpl('ffmpeg', args, { timeout: 60_000 }, (err) => resolve(!err));
  });
  if (!ok) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    return false;
  }
  try {
    await fs.rename(tmpPath, filePath);
    return true;
  } catch {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    return false;
  }
}

module.exports = {
  DOWNLOADS_DIRNAME,
  APP_LOCAL_MEDIA_ROOT,
  getDownloadsDir,
  resolveDownloadsRoot,
  checkYtDlpAvailable,
  searchYoutube,
  parseSearchLine,
  sanitizeFilenameComponent,
  downloadYoutubeVideo,
  applyMetadataTags,
};
