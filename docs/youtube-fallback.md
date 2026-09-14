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
