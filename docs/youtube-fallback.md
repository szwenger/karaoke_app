# YouTube download fallback — detailed history

Moved out of CLAUDE.md. Read before touching `src/youtube.js`, `src/musicbrainz.js`,
`src/yandexMusic.js`, or the `/api/youtube/*` routes in `src/server.js`.

If a search finds nothing locally, "Search YouTube" (unless restricted) lets anyone find and
download a video, confirm/edit Artist/Songname, and auto-queue it. Two access-control
settings: `youtubeDownloadsEnabled` (full kill switch) + `restrictDownloadsToAdmin`
(download-only restriction; search/preview stays gated only by the kill switch).

## src/youtube.js

`checkYtDlpAvailable()` (boot-time, warn-don't-fail). `searchYoutube(query)` shells
`yt-dlp "ytsearchN:<query>" --dump-json --flat-playlist --no-warnings --skip-download`;
confirmed empirically (yt-dlp 2026.08.19) which fields flat-playlist mode actually returns:
`id`, `title`, `channel` (fallback `uploader`), `duration`, `thumbnails[]` with no singular
`thumbnail` field — always take the array's last (largest) entry. `downloadYoutubeVideo()`
uses this project's known-working format selector:
`-ciw -f 137+bestaudio/248+bestaudio/247+bestaudio/136+bestaudio/best --merge-output-format mp4`
— specific itags for progressively-lower-than-1080p video-only streams, trading "always
literal highest quality" for "good enough, smaller files." `applyMetadataTags()` is a
best-effort ffmpeg remux (`-c copy -metadata k=v`, temp file + rename since container tags
can't be edited in-place) — a failure here must never undo an otherwise-successful download.
Downloads land in `MEDIA_DIR/karaoke_app-downloads/`.

## src/musicbrainz.js

`lookupRecording(artist, title)` enriches embedded tags only — never overrides the
confirmed Artist/Songname or filename (this app's song index already treats filename as
authoritative over tags, see the Song index entry in CLAUDE.md, and that doesn't change for
a downloaded file). Requires a real identifying `User-Agent` (API policy) and
Lucene-escapes query values. Never throws — resolves `null` on any failure.

**Real bug found by real test downloads (2026-09-15)**: MusicBrainz enforces ~1 req/sec and
answers a `503` when exceeded — confirmed empirically (the exact same query that 200s in
isolation 503s when fired right after another request). That `503` used to be treated
identically to "no match," so real downloads of hugely popular, obviously-catalogued songs
(Akon, Sabrina Carpenter) came back with zero MusicBrainz enrichment — not a coverage gap,
just an unhandled rate limit. Fixed with one retry after a short wait (respects
`Retry-After` if MusicBrainz sends one, else ~1.1s) — no general backoff/queue library, this
app makes exactly one of these calls per download.

**Metadata scope (2026-09-15)**: `lookupRecording` now also returns `comment` (a
`musicbrainz.org/recording/<mbid>` link), `recordingId`, `releaseGroupId`, `releaseId`.
`releaseGroupId`/`releaseId` aren't tags themselves — they're for `fetchCoverArt` below.
`comment` exists because mp4's muxer only round-trips a fixed whitelist of tag names
(confirmed empirically: `country`, `musicbrainz_trackid`, etc. get silently dropped by
ffmpeg's mov muxer; `title`/`artist`/`album`/`date`/`genre`/`comment` survive) — rather than
flatten fields that wouldn't survive into the file anyway, the MBID link is a permanent
breadcrumb a future song-info view could use to pull the rest on demand. Genre/tags/ISRC
were tried and dropped: MusicBrainz's recording-search response never carries them without
a second per-recording lookup (`inc=genres+tags+isrcs`), and that second call came back
empty even for the Beatles' "Hey Jude" — not worth another rate-limited request for a field
that's realistically always empty.

**Relaxed-match fallback (2026-09-15)**: `lookupRecording`'s strict exact-phrase query can miss
entirely on a decorated YouTube title even after noise-stripping — confirmed empirically: the
real recording title for Rihanna's "Umbrella" is literally just "Umbrella", so a Lucene phrase
query for "Umbrella (Orange Version) ft. JAY-Z" (6 words) can't match a 1-word field *at all*,
zero results regardless of which words are "extra." When the strict query finds nothing,
`lookupRecording` now retries with `buildRelaxedQuery` — same strict quoted artist, but the
title becomes an unquoted, punctuation-stripped term group, which MusicBrainz will match
loosely. **MusicBrainz's own `score` field is not a safe trust gate for this** — confirmed
empirically live: `artist:"Rihanna" AND recording:(Some Completely Made Up Nonexistent Song
Title XYZ123)` returned `score: 100` for "Get Up, Stand Up," a real Rihanna recording that has
nothing to do with the query. The actual safety net is `titleSimilarity()`: a relaxed match is
only trusted when the *title MusicBrainz actually returned* shares enough tokens (≥50% of the
shorter title's tokens, threshold picked with margin around the two real measured cases: 1.0 for
a genuine match, 0.33 for the confirmed-wrong one) with what was searched for. The artist clause
is never relaxed — this app already has a confirmed artist from the download modal, a wrong
artist match would be a much worse failure than a wrong title, and there's no reason to guess at
the one piece of information that's already certain.

`fetchCoverArt(releaseGroupId, releaseId)` hits the Cover Art Archive (`coverartarchive.org`,
Internet Archive-run, a separate host from MusicBrainz's own API and not subject to its
1/sec limit) — release-group front image first, falling back to the specific release's own
front image. Never throws, same enrichment-only contract. `src/youtube.js`'s
`applyMetadataTags` attaches the result as a real "attached pic" mjpeg stream (confirmed
empirically with `ffmpeg -i in.mp4 -i cover.jpg -map 0 -map 1 -c copy -c:v:1 mjpeg
-disposition:v:1 attached_pic`) rather than leaving it as a sidecar file — this is exactly
what `src/songIndex.js`'s `buildSongRecord()`/`thumbnails.js` already check for, so a
downloaded file with real cover art gets a proper album thumbnail instead of a random
freeze-frame grabbed from the karaoke video itself (the prior fallback). Only attempted for
a MusicBrainz match (Yandex has no MBIDs to look art up by); a fetch/write/attach failure is
best-effort and the temp cover file is always cleaned up.

## Artist/Songname swap bug (2026-09-15)

**Real bug found by a real user's library**: duplicate library entries with Artist/Songname
swapped, traced back to `public/app.js`'s `splitYoutubeTitle()` — a same-tick, no-network
"Artist - Title" split of the raw YouTube video title, used only to *prefill* the confirm
modal. YouTube titles don't reliably follow that convention: many "(Official Audio)"-style
self-uploads use "Title - Artist" instead, and a naive split can't tell the two apart from
the string alone (`sanitizeFilenameComponent(artist) - sanitizeFilenameComponent(title)`
then becomes the literal saved filename, baking the swap in permanently). Confirmed against
a real failing case: "You Owe Me - Malcolm Todd (Official Audio)" naively split to artist
"You Owe Me", title "Malcolm Todd (Official Audio)".

Fixed with a new `GET /api/youtube/resolve-title?title=&channel=` route (same access gating
as search — everyone who can search gets a corrected guess, only the actual download stays
admin-gated), backed by `resolveYoutubeArtistTitle()` in `src/server.js`: tries the naive
split against MusicBrainz, and if that's not confirmed but the swapped order is, uses that
instead — confirmed against the real API for the case above (swapped+cleaned query scores
100, original order finds nothing). The YouTube channel name (often the artist's own
channel) is a tie-breaker only when MusicBrainz confirms neither order.

Both halves get their trailing "(Official Audio)"/"(Lyrics)"/etc. noise stripped
(`stripYoutubeNoiseSuffix` in `src/youtube.js`) before being queried *and* before being
returned — required for either MusicBrainz query to match at all (the real failing title
above doesn't match MusicBrainz's clean recording title with the suffix left on, in either
order), and also avoids relocating that noise onto the artist field when the raw halves get
swapped. `public/app.js`'s `openYoutubeConfirmModal()` calls this endpoint right after the
synchronous naive prefill and quietly reprefills the fields if it disagrees — best-effort,
silent (no spinner/note), and only while the fields still hold the untouched naive guess,
never once the user has started editing.

The same "Artist - Title" split regex and trailing-bracket-suffix stripper are shared with
`src/songIndex.js`'s filename parsing via the new `src/titleSplit.js` (`splitArtistTitle`,
`stripTrailingBracketedSuffix`) — same underlying pattern, different keyword lists
(`KARAOKE_SUFFIX_KEYWORDS` vs `YOUTUBE_NOISE_KEYWORDS`). **Not extended to the local library
scan with a live MusicBrainz lookup**: validating thousands of scanned files against it at 1
req/sec would take hours at boot, unlike the YouTube-download path's one interactive lookup
per user action.

### Scan-time swap correction (2026-09-15)

`songIndex.js`'s own known "Title - Artist" ordering ambiguity (see its `parseFilename`
comment) got a real fix once a real user started running an external tool that rewrites
embedded ARTIST/TITLE tags on existing library files with actually-reliable values (rather
than a provider's own brand-name junk, the reason filename parsing was made to win over
probed tags in the first place). `reconcileSwap()` in `songIndex.js` corroborates, never
blindly trusts: it only swaps the filename-derived artist/title when the probed tag pair
matches the filename's two halves in the *opposite* order (order-independent comparison,
same trick as the duplicate-version detection below) — a brand-name tag that matches neither
order is still ignored exactly as before. `buildSongRecord()` now also takes an optional
`channelOrderOverrides` map (`{ "channel folder name": "title-artist" }`, from
`config.local.json`'s new `channelFilenameOrder` key — see README) as a second-line fallback
for files with no reliable tags yet (or that will never get any): consulted only when the
probed-tag check above can't settle it either way, same "don't merge conflicting signals,
whichever settles it first wins outright" shape as the MusicBrainz→Yandex fallback above.

**Superseded (2026-09-17):** that map is now the `order` field of a per-folder
`channelParserRules` entry (see README's rule table and the "Per-folder parser rules"
section of `songIndex.js`); `resolveChannelParserRules()` in `config.js` still folds the
old `channelFilenameOrder` key in. The same entry adds opt-in parsing rules built against
the real MusisiKaraoke folder (compilations by duration, bracket-aware split, trailing
noise, full-width chars, per-file order exceptions). A folder with only an `order` rule
keeps the exact legacy parse — verified as 0 artist/title differences across the 7,702
cached non-Musisi files.

## src/yandexMusic.js

Second-choice enrichment, consulted only when MusicBrainz resolves `null` — MusicBrainz's
catalog skews Western/English, and this library's real Russian/CIS files hit that gap in
practice (a real download with an all-caps channel-style artist + Cyrillic title came back
untagged). Same never-throws, enrichment-only contract. Calls the same undocumented
`api.music.yandex.net/search` endpoint community clients use for anonymous search (no
login/token needed, just an `X-Yandex-Music-Client` header). **Not verified against a real
successful response** — every live request from this session's sandboxed network hit `451
Unavailable For Legal Reasons` on that API host specifically (the plain web frontend
returned 200 from the same network, so it's a block on that host, plausibly geo/sanctions
related, not something this app can work around). Response parsing is based on reading the
unofficial library's own model definitions, not a confirmed real response. Whoever next
touches this from a non-blocked network should confirm a real response actually parses as
expected. Resolves `null` on any shape mismatch too (optional chaining, no assertions), so a
parsing bug here fails silently into "no enrichment," not a crash.

## src/server.js routes

`GET /api/youtube/search?q=` returns `{results, ytDlpAvailable}`, not a bare array — found
via real user testing: a missing `yt-dlp` and a genuine "found nothing" both resolve `[]`,
and shipping just the array made the button look like it silently did nothing when yt-dlp
wasn't installed. `POST /api/youtube/download {videoId, artist, title}` gated by
`requireYoutubeEnabled` then `requireAdminForDownloads`. On success: MusicBrainz lookup +
tagging, both best-effort.

**Real bug found by a real user's download**: tags used to be MusicBrainz's result
directly, so a legitimate `null` (obscure/non-English artist, real report) meant
`applyMetadataTags` was never even called — the file came back with zero tags, not even the
just-confirmed Artist/Songname. Fixed by always building tags with the confirmed
`artist`/`title` as a floor (`{artist, title, album: null, date: null, ...mbTags}` —
spreading `null` is a no-op) and always calling `applyMetadataTags`. Yandex fallback layered
on the same fix: MusicBrainz tried first, Yandex only if that's `null` — **not merged**,
whichever source finds something wins outright (a mismatched partial merge, e.g.
MusicBrainz's title + Yandex's album, was judged worse than picking one consistent source).

Downloaded songs go through `buildSongRecord()` — the exact function a normal scan uses, so
a download is indistinguishable from a scanned file — then
`songIndex.setSongs([...songIndex.getAll(), record])` (same object reference threaded
through `createApp`/`attachWebSocketServer`/`PlaybackOrchestrator`, so it's searchable
everywhere immediately) followed by `queue.add(record.id)` to auto-queue it.

**Deliberately simple progress UX**: no live WS download-progress messages — a real design
choice, not an oversight; judged not worth the complexity for a first version.

**Test-suite gotcha found shipping this** (not YouTube-specific): an exact
`assert.deepEqual(...)` against a whole settings-state object anywhere in the suite must be
updated in the same change that adds a new setting key — an un-updated assertion throws
mid-test, which can skip that test's own `ws.close()` cleanup in a WS-based test and leave
`node --test`'s process hanging indefinitely, indistinguishable at first glance from a real
deadlock.

## Duplicate detection (2026-09-13)

Frontend-only, no new routes. Already-in-queue (search tap-to-add) gated by
`confirmDuplicateQueueAdd` (default `false`) via one shared `queueSong()`. Already-in-library
(YouTube confirm modal only, always on — guards a real cost, a wasted download) does an
exact match after normalizing case/punctuation/diacritics against the existing
`GET /api/songs?q=` results (deliberately not fuzzy — candidates are already Fuse-narrowed).

## Already-downloaded video-id filter (2026-09-19)

`src/downloadedVideoIds.js`'s `DownloadedVideoIds` tracks every video ID this app's own
fallback has downloaded (same in-memory-plus-fs-backing shape as `src/modePresets.js`'s
`CustomModePresets`, persisted to `data/youtube-downloaded-ids.json`). `GET /api/youtube/search`
filters its results against it before responding, and `POST /api/youtube/download` records the
id on success — always on, no settings flag, same reasoning as the exact-match "Duplicate
detection" above: it only ever helps, there's no heuristic to misfire.

Deliberately scoped to what *this app* has downloaded, not any external `yt-dlp
--download-archive` a channel folder might already have from a separate, manual bulk-download
process (e.g. an entire channel ripped ahead of time outside this app). Wiring an external
archive file in would need knowing where each one lives per channel, and this app's own
`searchYoutube()` isn't channel-scoped at all — it's a plain `ytsearchN:<query>` across all of
YouTube — so there's no existing per-channel concept to hang that on.

## Duplicate-version detection + picker (2026-09-15)

Full design: `docs/superpowers/specs/2026-09-15-duplicate-version-detection-design.md`.
Distinct from the "Duplicate detection" section above (that one is exact-match, this one is
fuzzy cross-file grouping of different rips of the same song). `src/duplicateDetection.js`
groups songs via order-independent Jaccard token overlap on `artist + title` (handles the
artist/title-swap issue above by construction — order doesn't matter). Duration is
deliberately not a correctness gate (channel intro/outro bumpers vary rip-to-rip).
`SongIndex.setSongs()` attaches the result as `duplicateGroupId` on every song record.
`channel` (`src/songIndex.js`'s `resolveChannel`) is always the song's nearest containing
folder — including for YouTube downloads, which now land in
`karaoke_app-downloads/<channel>/` instead of flat, so the same rule covers every file with
no new tag or persisted store. Gated end-to-end by `settings.duplicateVersionPicker`
(default on).
