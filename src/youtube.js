const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { log } = require('./log');
const { stripBracketedSuffixesAnywhere } = require('./titleSplit');
const { paths } = require('./paths');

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
// subfolder, just inside paths.downloadsRoot (the app folder in a checkout).
const APP_LOCAL_MEDIA_ROOT = paths.downloadsRoot;

function getDownloadsDir(mediaDir) {
  return path.join(mediaDir, DOWNLOADS_DIRNAME);
}

// Never throws — resolves to `mediaDir` itself when it's set and actually
// reachable, otherwise APP_LOCAL_MEDIA_ROOT. Downloads always need somewhere
// to land regardless of whether the configured library is currently present.
async function resolveDownloadsRoot(mediaDir) {
  if (mediaDir) {
    try {
      await fs.access(mediaDir, fs.constants.W_OK);
      return mediaDir;
    } catch {
      // Worth a warning, not silence: a download landing in the app's own
      // folder instead of the real library (with no explanation) looked
      // exactly like a bug the one time this was actually hit for real.
      log.warn(`MEDIA_DIR (${mediaDir}) isn't reachable or is read-only — this download will land in the app's fallback folder instead of your library.`);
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

// "(Official Video)"/"(Official Audio)"/"[Lyrics]"-style markers on a raw
// YouTube video title — stripped for both the MusicBrainz lookup in
// src/server.js's resolveYoutubeArtistTitle() and, since these become the
// literal returned/saved title otherwise, its actual result. Matters because
// these markers are exactly what breaks an otherwise-correct MusicBrainz
// match: a real example hit this live — the raw title "You Owe Me - Malcolm
// Todd (Official Audio)" doesn't match MusicBrainz's recording title "You
// Owe Me" at all with the suffix left on, regardless of which artist/title
// order is tried. Uses the anywhere-in-string stripper, not just a trailing
// one — also confirmed live, against a real search result whose noise
// bracket wasn't the last thing in the string ("Umbrella (Orange Version)
// (Official Music Video) ft. JAŸ-Z": the trailing "ft. JAŸ-Z" credit text
// after the last bracket meant an end-anchored stripper never fired at all,
// so the noise bracket survived into the saved title/filename *and* broke
// this same title's own MusicBrainz tag/cover-art enrichment on download).
const YOUTUBE_NOISE_KEYWORDS = [
  'official video', 'official audio', 'official music video', 'official lyric video',
  'lyric video', 'lyrics', 'audio', 'video', 'visualizer',
];

function stripYoutubeNoiseSuffix(text) {
  return stripBracketedSuffixesAnywhere(text, YOUTUBE_NOISE_KEYWORDS);
}

// Strips characters Windows (and, for safety, POSIX-hostile ones too) can't
// have in a filename, trims, and collapses whitespace — the admin-confirmed
// Artist/Songname are free-text and become the actual saved filename, so
// this has to be defensive, not just a nicety.
function sanitizeFilenameComponent(str) {
  return String(str)
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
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
// Never throws — resolves `{ ok, reason }` on any failure (bad videoId,
// network error, missing binary, disk full, an aborted `signal`, etc.), `ok`
// true and `reason` null on success. `reason` is yt-dlp's own last stderr
// line — its actual failure cause (bot-check, age/region block, no format
// match, disk error, etc.) — threaded all the way back to the admin's
// download-modal error text (src/server.js's POST /api/youtube/download),
// instead of a bare boolean forcing a generic "download failed" with no way
// to tell those apart short of digging through logs. A generous timeout
// since this is a real download, not a metadata/thumbnail call like this
// codebase's other execFile timeouts.
//
// `signal` (an AbortSignal, optional) lets a caller cancel an in-progress
// download — passed straight through to execFile's own `signal` option,
// which is the stdlib's own way to kill a child process on abort (supported
// since Node 15.4), so no manual process-tracking/kill code is needed here.
function downloadYoutubeVideo(videoId, outPath, { execFileImpl = execFile, signal } = {}) {
  return new Promise((resolve) => {
    execFileImpl(
      'yt-dlp',
      [
        '-ciw',
        '-f', '137+bestaudio/248+bestaudio/247+bestaudio/136+bestaudio/best',
        '--merge-output-format', 'mp4',
        '--no-warnings',
        '-o', outPath.replace(/%/g, '%%'), // -o is a template: "100% Love" would be read as a field
        `https://www.youtube.com/watch?v=${videoId}`,
      ],
      { timeout: 10 * 60_000, signal },
      (err, stdout, stderr) => {
        if (!err) return resolve({ ok: true, reason: null });
        if (signal?.aborted) {
          log.info(`YouTube download canceled for video ${videoId}`);
          return resolve({ ok: false, reason: null });
        }
        // yt-dlp puts its actual failure reason on stderr — this is what
        // shows up in the console window launch.bat opens (un-minimize it
        // to read it), and, via `reason` below, in the admin's error text.
        const reason = stderr?.trim().split('\n').pop() || err.message;
        log.error(`YouTube download failed for video ${videoId}:`, err.message);
        if (stderr) log.error(stderr.trim());
        resolve({ ok: false, reason });
      },
    );
  });
}

// Sorts yt-dlp's error text into the few causes a guest can make sense of.
function downloadFailureKind(reason) {
  const text = String(reason ?? '');
  if (/not a bot|cookies|\b429\b|too many requests/i.test(text)) return 'blocked';
  if (/confirm your age|age.restricted/i.test(text)) return 'age';
  if (/unavailable|private video|removed|not available|members.only|requested format/i.test(text)) return 'unavailable';
  if (/getaddrinfo|resolve host|name resolution|timed? ?out|network|connection/i.test(text)) return 'offline';
  if (/ENOENT|not recognized/i.test(text)) return 'missing';
  return 'other';
}

// What yt-dlp, the tagging step and the cover download put after the
// "Artist - Title" stem: ".mp4", ".f137.mp4.part", ".temp.mp4",
// ".mp4.tagged.tmp.mp4", ".mp4.cover.tmp.jpg".
const DOWNLOAD_SUFFIX_RE = /^(\.f\d[\w-]*)?(\.temp)?\.(mp4|m4a|webm|mkv|part|ytdl)(\.(part|ytdl|tagged|cover)\b.*)?$/;

// Removes what a cancelled download left behind. Only the exact stem counts:
// matching by prefix also deleted "Artist - Hello World" when "Artist - Hello"
// was cancelled. Never throws; a failure just leaves an orphaned file.
async function cleanupPartialDownload(downloadDir, filenameStem) {
  let entries;
  try {
    entries = await fs.readdir(downloadDir);
  } catch {
    return;
  }
  await Promise.all(
    entries
      .filter((name) => name.startsWith(filenameStem) && DOWNLOAD_SUFFIX_RE.test(name.slice(filenameStem.length)))
      .map((name) => fs.rm(path.join(downloadDir, name), { force: true }).catch(() => {})),
  );
}

// Best-effort — ffmpeg can't edit container metadata in place, so this remuxes
// (stream-copies, no re-encode) to a temp file and swaps it over the
// original. A failure here must not undo an otherwise-successful download —
// callers should treat this as belt-and-suspenders enrichment, matching the
// pause/loop-file reset philosophy in src/playbackOrchestrator.js.
//
// `coverImagePath` (a real album-cover image already on disk — see
// src/musicbrainz.js's fetchCoverArt, written out by the caller) gets
// attached as a proper "attached pic" stream, not just left as a sidecar
// file — confirmed empirically with the exact ffmpeg idiom below (`-map 0
// -map 1 -c copy -c:v:1 mjpeg -disposition:v:1 attached_pic`): the result
// round-trips through ffprobe with `disposition.attached_pic === 1`, which
// is exactly what src/songIndex.js's buildSongRecord()/thumbnails.js already
// check for — so a downloaded file with real cover art gets a proper album
// thumbnail instead of a random freeze-frame grabbed from the karaoke video
// itself (its actual prior fallback).
async function applyMetadataTags(filePath, tags, { execFileImpl = execFile, coverImagePath = null } = {}) {
  const entries = Object.entries(tags || {}).filter(([, value]) => value != null);
  if (!entries.length && !coverImagePath) return false;
  const tmpPath = `${filePath}.tagged.tmp${path.extname(filePath)}`;
  const args = ['-y', '-i', filePath];
  if (coverImagePath) args.push('-i', coverImagePath, '-map', '0', '-map', '1', '-c', 'copy', '-c:v:1', 'mjpeg', '-disposition:v:1', 'attached_pic');
  else args.push('-c', 'copy');
  for (const [key, value] of entries) args.push('-metadata', `${key}=${value}`);
  args.push(tmpPath);
  const ok = await new Promise((resolve) => {
    execFileImpl('ffmpeg', args, { timeout: 60_000 }, (err, stdout, stderr) => {
      // Best-effort per the doc comment above, but a silent `false` here was
      // exactly the "downloads giving error msgs, but the logs are bare"
      // report — nothing recorded why tagging/cover-art failed, so a bad
      // ffmpeg build or a locked file looked identical to a totally silent
      // no-op. ffmpeg's real reason is on stderr, same convention as
      // downloadYoutubeVideo above.
      if (err) log.warn(`Tagging failed for ${filePath}:`, (stderr?.trim().split('\n').pop()) || err.message);
      resolve(!err);
    });
  });
  if (!ok) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    return false;
  }
  try {
    await fs.rename(tmpPath, filePath);
    return true;
  } catch (err) {
    log.warn(`Tagging succeeded but swapping the tagged file into place failed for ${filePath}:`, err.message);
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    return false;
  }
}

module.exports = {
  downloadFailureKind,
  DOWNLOADS_DIRNAME,
  APP_LOCAL_MEDIA_ROOT,
  getDownloadsDir,
  resolveDownloadsRoot,
  checkYtDlpAvailable,
  searchYoutube,
  parseSearchLine,
  sanitizeFilenameComponent,
  stripYoutubeNoiseSuffix,
  downloadYoutubeVideo,
  cleanupPartialDownload,
  applyMetadataTags,
};
