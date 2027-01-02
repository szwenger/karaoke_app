const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const Fuse = require('fuse.js');
const { wrapProbeWithCache } = require('./scanCache');
const { cyrillicToLatin } = require('./transliterate');
const { splitArtistTitle, splitArtistTitleOutsideBrackets, stripTrailingBracketedSuffix } = require('./titleSplit');
const { groupDuplicates } = require('./duplicateDetection');
const { buildArtistCatalog } = require('./artistCatalog');

const SUPPORTED_EXTENSIONS = new Set(['.mkv', '.mp4', '.m4a']);

// Trailing "(Karaoke Version)" / "(Караоке)" / "[Karaoke]"-style markers:
// confirmed present on ~97% of a real ~8000-file library sample (Sing King,
// Kalinka Karaoke), so this isn't a rare edge case — it's the dominant
// pattern.
const KARAOKE_SUFFIX_KEYWORDS = ['karaoke', 'караоке'];

function stripTrailingKaraokeSuffix(text) {
  return stripTrailingBracketedSuffix(text, KARAOKE_SUFFIX_KEYWORDS);
}

// "Artist - Title.ext" is the common karaoke-rip convention; anything else
// falls back to the whole filename (sans extension) as the title, no artist.
function parseFilename(filePath) {
  const base = path.basename(filePath, path.extname(filePath));
  const split = splitArtistTitle(base);
  if (split) return { artist: split.artist, title: stripTrailingKaraokeSuffix(split.title) };
  return { artist: null, title: stripTrailingKaraokeSuffix(base.trim()) };
}

// ---- Per-folder parser rules ------------------------------------------------
// config.local.json's `channelParserRules` (see resolveChannelParserRules in
// config.js), keyed by channel folder name. Everything below only runs for a
// folder that has an entry — every other folder goes through parseFilename()
// above, unchanged. Built for folders whose naming is too messy for the
// global convention (real case: MusisiKaraoke — trailing junk after the
// karaoke marker, " - " inside the marker, full-width quotes, hour-long
// compilation videos).

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// "＂Encanto＂" / "f＊ck" (Windows-filename-safe stand-ins for " and *) →
// plain ASCII, so a search for the normal character matches.
function normalizeFullwidth(text) {
  return text.replace(/[！-～]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
}

// Strips any of `phrases` from the very end of `text` (whole word,
// case-insensitive), repeatedly. Never strips down to an empty string.
function stripTrailingPhrases(text, phrases) {
  let result = text;
  for (;;) {
    const before = result;
    for (const phrase of phrases) {
      const next = result.replace(new RegExp(`(^|[\\s)\\]])${escapeRegExp(phrase)}\\s*$`, 'iu'), '$1').trim();
      if (next) result = next;
    }
    if (result === before) return result;
  }
}

// The filename with the extension, full-width chars, trailing noise
// ("HIQH QUALITY", "plus Lirik") and karaoke marker all removed. Noise and
// marker are stripped interleaved: the noise sits *after* the marker, which
// otherwise blocks the end-anchored marker strip entirely.
function cleanBaseName(filePath, rules) {
  let base = path.basename(filePath, path.extname(filePath)).trim();
  if (rules.normalizeFullwidth) base = normalizeFullwidth(base);
  for (;;) {
    const before = base;
    base = stripTrailingPhrases(stripTrailingKaraokeSuffix(base), rules.stripTrailingNoise || []);
    if (base === before) return base;
  }
}

const PARSING_RULE_KEYS = ['normalizeFullwidth', 'stripTrailingNoise', 'splitOutsideBrackets'];

function parseFilenameWithRules(filePath, rules) {
  const base = cleanBaseName(filePath, rules);
  const split = rules.splitOutsideBrackets ? splitArtistTitleOutsideBrackets(base) : splitArtistTitle(base);
  if (split) return { artist: split.artist, title: split.title };
  return { artist: null, title: base };
}

// orderExceptions: { "<filename prefix>": "artist-title" | "title-artist" } —
// for the few files in a folder that don't follow the folder's own order.
function resolveOrder(rules, filePath) {
  const base = path.basename(filePath);
  const hit = Object.entries(rules.orderExceptions || {}).find(([prefix]) => base.startsWith(prefix));
  return hit ? hit[1] : rules.order;
}

// Real metadata source: ffprobe's format tags + duration, plus (via
// -show_streams, same subprocess rather than a second one) whether the file
// carries an embedded cover-art stream — detected by the standard
// "attached_pic" disposition flag ffprobe reports for it — and, separately,
// its actual video stream (if any), used as a thumbnail fallback for files
// with no cover art (see thumbnails.js). `metadata` is the complete raw tags
// object as ffprobe returns it, unfiltered — not consumed by search/display
// today, just carried through onto the song record for a future song-info
// view. Resolves to null (never rejects) on any failure so
// callers can fall back to filename parsing uniformly, whether ffprobe is
// missing, errors, or the file just has no tags.
function ffprobe(filePath) {
  return new Promise((resolve) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath],
      { timeout: 10_000 },
      (err, stdout) => {
        if (err) return resolve(null);
        try {
          const parsed = JSON.parse(stdout);
          const tags = parsed.format?.tags || {};
          const rawDuration = parsed.format?.duration;
          const streams = parsed.streams || [];
          const attachedPic = streams.find((s) => s.disposition?.attached_pic === 1);
          const videoStream = streams.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
          // date tags are inconsistent in shape ("2005", "2005-06-01", etc.) —
          // only the leading 4-digit year is ever surfaced to the frontend.
          const rawDate = tags.date || tags.DATE || tags.year || tags.YEAR || null;
          const yearMatch = rawDate ? String(rawDate).match(/\d{4}/) : null;
          resolve({
            title: tags.title || tags.TITLE || null,
            artist: tags.artist || tags.ARTIST || null,
            album: tags.album || tags.ALBUM || null,
            genre: tags.genre || tags.GENRE || null,
            year: yearMatch ? yearMatch[0] : null,
            duration: rawDuration ? Number(rawDuration) : null,
            thumbnailStreamIndex: attachedPic ? attachedPic.index : null,
            videoStreamIndex: videoStream ? videoStream.index : null,
            metadata: tags,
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

// The song's nearest containing folder under mediaDir — used as the
// "channel" label for duplicate-version detection.
// A file directly in mediaDir's root (no subfolder) has no channel. Known
// limitation: a provider folder nested more than one level deep (e.g.
// "Sing King/2020/Song.mp4") resolves to "2020", not "Sing King" — not
// observed in this app's real library layout (flat, one folder per
// provider), not worth guarding against speculatively.
function resolveChannel(relativePath) {
  const dir = path.dirname(relativePath);
  return dir === '.' || dir === '' ? null : path.basename(dir);
}

function normalizeForCompare(text) {
  return String(text || '').toLowerCase().trim().replace(/\s+/g, ' ');
}

// Filename ordering isn't consistent across providers — most use
// "Artist - Title", some use "Title - Artist" — and there's no reliable way
// to tell which convention a given file follows from the filename alone. Two
// corroborating signals, tried in order, can: probed tags (when they've been
// written or corrected by an actually-reliable source, not the provider's
// original brand-name junk — see the comment above buildSongRecord) and a
// per-channel `order` / per-file `orderExceptions` parser rule in
// config.local.json (for files with no reliable tags yet, or that will never
// have any). Neither is trusted blindly: a tag pair
// that matches neither the filename order nor its swap (e.g. "Musisi
// Karaoke" as ARTIST) is noise and is ignored, same as before this existed.
function reconcileSwap(guess, probed, order) {
  if (!guess.artist) return guess; // filename didn't parse into two segments at all
  if (probed?.artist && probed?.title) {
    const gArtist = normalizeForCompare(guess.artist);
    const gTitle = normalizeForCompare(guess.title);
    const pArtist = normalizeForCompare(probed.artist);
    const pTitle = normalizeForCompare(probed.title);
    const straight = pArtist === gArtist && pTitle === gTitle;
    const swapped = pArtist === gTitle && pTitle === gArtist;
    if (straight) return guess;
    if (swapped) return { artist: guess.title, title: guess.artist };
  }
  if (order === 'title-artist') {
    return { artist: guess.title, title: guess.artist };
  }
  return guess;
}

// Filename parsing wins over probed tags, not the other way around. Checked
// against a real ~8000-file library across 3 providers with embedded tags:
// every one wrote its own brand/channel name as the ARTIST tag ("Musisi
// Karaoke", "Karaoke.online") regardless of the actual performer, and TITLE
// as a verbatim copy of the messy filename. Probed tags are only a fallback
// for the rare file whose name doesn't parse into "A - B" shape at all — or,
// via reconcileSwap() above, a corroborating signal for which of the two
// filename halves is actually the artist.
//
// Resolves to null for a file its folder's parser rules exclude (a
// compilation with `compilationsIncluded: false`) — scanMediaFolder drops those.
async function buildSongRecord(mediaDir, filePath, probe, channelParserRules) {
  const relativePath = path.relative(mediaDir, filePath);
  const channel = resolveChannel(relativePath);
  const rules = channel ? channelParserRules?.[channel] : null;
  const probed = (await probe(filePath)) || {};
  let filenameGuess;
  let isCompilation = false;
  if (!rules) {
    filenameGuess = reconcileSwap(parseFilename(filePath), probed, null);
  } else if (rules.compilationThresholdMinutes != null && probed.duration > rules.compilationThresholdMinutes * 60) {
    // Duration, not filename, decides: compilation names ("1 HOUR KARAOKE
    // SONGS...", "TOP 15 Karaoke Songs") have no usable pattern.
    if (rules.compilationsIncluded === false) return null;
    isCompilation = true;
    filenameGuess = { artist: `Channel: ${channel}`, title: `Compilation: ${cleanBaseName(filePath, rules)}` };
  } else {
    // A folder with only order-type rules (e.g. migrated from the old
    // channelFilenameOrder key) keeps the exact legacy parse.
    const guess = PARSING_RULE_KEYS.some((key) => rules[key]) ? parseFilenameWithRules(filePath, rules) : parseFilename(filePath);
    filenameGuess = reconcileSwap(guess, probed, resolveOrder(rules, filePath));
    // After the swap, not before: only then is it known which half is the artist
    // ("Christina Perri Acoustic Piano") — a title can legitimately end in "Piano".
    if (filenameGuess.artist && rules.artistSuffixesToStrip) {
      filenameGuess = { ...filenameGuess, artist: stripTrailingPhrases(filenameGuess.artist, rules.artistSuffixesToStrip) };
    }
  }
  // Threaded onto the record so thumbnails.js can key its extraction cache on
  // it (see getThumbnailCachePath) — a file re-tagged with a new embedded
  // cover changes its mtime, which is what lets a stale extracted-frame
  // thumbnail get replaced automatically instead of caching forever.
  const mtimeMs = await fs.stat(filePath).then((s) => s.mtimeMs).catch(() => null);
  return {
    id: makeId(relativePath),
    filePath,
    mtimeMs,
    title: filenameGuess.title || probed.title,
    // ignoreProbedArtist: for a folder whose ARTIST tag is always the
    // provider's brand ("Musisi Karaoke") — no artist beats a wrong one.
    artist: filenameGuess.artist || (rules?.ignoreProbedArtist ? null : probed.artist),
    // No filename equivalent for these — probed tags or nothing.
    album: probed.album ?? null,
    genre: probed.genre ?? null,
    year: probed.year ?? null,
    channel,
    // Explicit flag rather than matching the `Channel: X` artist string — the
    // artist catalogue (src/artistCatalog.js) and the planned search filters
    // key off this.
    isCompilation,
    duration: probed.duration ?? null,
    // A thumbnail is available if there's embedded cover art OR a real video
    // stream to grab a frame from (see thumbnails.js) — audio-only files
    // (.m4a with no attached pic) are the only case where this stays false.
    hasThumbnail: probed.thumbnailStreamIndex != null || probed.videoStreamIndex != null,
    thumbnailStreamIndex: probed.thumbnailStreamIndex ?? null,
    videoStreamIndex: probed.videoStreamIndex ?? null,
    metadata: probed.metadata ?? {},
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

// Each ffprobe call only reads a container header (no decode), so it's cheap
// per-call but there can be thousands of files — sequential probing measured
// ~32 minutes against a real ~8000-file library on a USB drive. Concurrency 8
// measured ~6.4x faster (~5 min); going higher (tried 24) gave no further
// improvement, i.e. this is I/O-bound past that point, not CPU-bound.
const DEFAULT_PROBE_CONCURRENCY = 8;

async function mapWithConcurrency(items, limit, fn, onItemDone, isCancelled) {
  const results = new Array(items.length);
  let nextIndex = 0;
  let completed = 0;
  async function worker() {
    for (;;) {
      if (isCancelled?.()) return;
      const index = nextIndex++;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
      completed++;
      onItemDone?.(completed, items.length);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// A multi-thousand-file scan takes minutes (see the concurrency comment
// above) with zero output otherwise — found via real use that this is
// genuinely indistinguishable from a hang without something in between
// "started" and "found N songs". onFilesFound fires once, right after the
// (fast) directory walk completes and before any probing starts, so a
// caller can warn upfront about scan time; onProgress is optional and
// unthrottled here; callers should throttle their own logging (see
// buildSongIndex in server.js), since calling back on every single file
// would just trade one silent wait for a different kind of flood.
//
// `cache`, if given (see src/scanCache.js), is a plain object threaded
// through to wrap the probe function — repeated scans of the same files
// (by relative path + size + mtime, not by mediaDir) skip ffprobe entirely
// on a cache hit. Mutated in place; the caller owns loading/saving it.
async function scanMediaFolder(
  mediaDir,
  { probe = ffprobe, concurrency = DEFAULT_PROBE_CONCURRENCY, onProgress, onFilesFound, cache, channelParserRules, isCancelled, subfolder = '' } = {},
) {
  const filePaths = await walk(path.join(mediaDir, subfolder));
  onFilesFound?.(filePaths.length);
  const effectiveProbe = cache ? wrapProbeWithCache(probe, cache, mediaDir) : probe;
  const songs = await mapWithConcurrency(
    filePaths,
    concurrency,
    (filePath) => buildSongRecord(mediaDir, filePath, effectiveProbe, channelParserRules),
    onProgress,
    isCancelled,
  );
  // null = excluded by a parser rule; undefined (a cancelled scan's unstarted
  // slots) is left for the caller, as before.
  return songs.filter((song) => song !== null);
}

// Lowercase words without accents or punctuation, for matching "oasis wonderwall"
// across the separate artist and title fields.
function toWords(text) {
  return String(text ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

const nameKey = (song) => (song.title && song.artist ? JSON.stringify([song.title, song.artist]) : null);

class SongIndex {
  #songs = [];
  #byId = new Map();
  #byName = new Map();
  #words = []; // per song, same order as #songs: { plain, translit }
  #fuse;
  #fuseWithTranslit;
  #catalog = { artists: [], songsByKey: new Map() };

  constructor(songs = []) {
    this.setSongs(songs);
  }

  setSongs(songs) {
    const groupIdBySongId = groupDuplicates(songs);
    // titleTranslit/artistTranslit (src/transliterate.js) are a no-op
    // passthrough for already-Latin text, computed once here rather than
    // per-search — cheap at scan time, and lets the
    // russianTransliterationSearch setting (src/settings.js) toggle live via
    // #fuse vs #fuseWithTranslit with no rebuild.
    this.#songs = songs.map((song) => ({
      ...song,
      duplicateGroupId: groupIdBySongId.get(song.id) || null,
      titleTranslit: cyrillicToLatin(song.title),
      artistTranslit: cyrillicToLatin(song.artist),
    }));
    this.#byId = new Map();
    this.#byName = new Map();
    for (const song of this.#songs) {
      const name = nameKey(song);
      if (!this.#byId.has(song.id)) this.#byId.set(song.id, song);
      if (name && !this.#byName.has(name)) this.#byName.set(name, song);
    }
    this.#words = this.#songs.map((song) => {
      const plain = toWords(`${song.artist ?? ''} ${song.title ?? ''}`).join(' ');
      return { plain, translit: `${plain} ${toWords(`${song.artistTranslit ?? ''} ${song.titleTranslit ?? ''}`).join(' ')}` };
    });
    this.#fuse = new Fuse(this.#songs, { keys: ['title', 'artist'], threshold: 0.35 });
    this.#fuseWithTranslit = new Fuse(this.#songs, { keys: ['title', 'artist', 'titleTranslit', 'artistTranslit'], threshold: 0.35 });
    // Artist catalogue (src/artistCatalog.js) — rebuilt with everything else
    // here, so a rescan refreshes it automatically. Built from the enriched
    // records, so catalogue songs carry duplicateGroupId like search results.
    this.#catalog = buildArtistCatalog(this.#songs);
  }

  getAll() {
    return this.#songs;
  }

  getById(id) {
    return this.#byId.get(id) || null;
  }

  // The song a logged play belongs to. Ids are a hash of the path, so the same
  // song has another id on another system (\ or /) or after moving to another
  // folder; an imported stats log is then matched by title and artist.
  findPlayed(play) {
    return this.getById(play.songId) || this.#byName.get(nameKey(play)) || null;
  }

  getArtists() {
    return this.#catalog.artists;
  }

  getArtistSongs(key) {
    return this.#catalog.songsByKey.get(key) || null;
  }

  // useTranslit (default true, matching settings.js's russianTransliterationSearch
  // default) lets a Latin-letter query like "Lazarev" fuzzy-match a Cyrillic
  // title/artist ("Лазарев") via the precomputed translit fields above.
  search(query, useTranslit = true) {
    if (typeof query !== 'string' || !query.trim()) return this.#songs;
    const fuse = useTranslit ? this.#fuseWithTranslit : this.#fuse;
    const fuzzy = fuse.search(query).map((result) => result.item);
    // Fuse compares the whole query with one field at a time, so it can't find
    // "artist title" on its own. Songs containing every word come from here.
    const words = toWords(query);
    const field = useTranslit ? 'translit' : 'plain';
    const exact = new Set(words.length ? this.#songs.filter((_, i) => words.every((w) => this.#words[i][field].includes(w))) : []);
    if (words.length > 1 && !exact.size && !fuzzy.length) {
      // A typo in an "artist title" query: every word has to match some field.
      const matches = words.map((w) => new Set(fuse.search(w).map((result) => result.item)));
      return [...matches[0]].filter((song) => matches.every((m) => m.has(song)));
    }
    if (words.length < 2) return [...new Set([...fuzzy, ...exact])];
    return [...new Set([...fuzzy.filter((s) => exact.has(s)), ...exact, ...fuzzy])];
  }
}

module.exports = {
  scanMediaFolder,
  buildSongRecord,
  parseFilename,
  ffprobe,
  SongIndex,
  SUPPORTED_EXTENSIONS,
  mapWithConcurrency,
  DEFAULT_PROBE_CONCURRENCY,
};
