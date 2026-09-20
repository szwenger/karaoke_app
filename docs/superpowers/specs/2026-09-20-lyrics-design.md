# Lyrics for YouTube-downloaded songs — design

Status: approved verbally during design discussion; written up for record and
implementation-plan handoff. Not yet implemented.

## Problem

Songs downloaded through this app's YouTube fallback (`POST /api/youtube/download`,
`src/youtube.js`) have no lyrics available anywhere in the app. A guest or admin who wants
to read along (or double-check a half-remembered verse) has no way to do that short of
leaving the app. This only applies to downloaded songs — the scanned library is read-only
(CLAUDE.md) and this feature never touches it.

## Scope

- Fetch lyrics automatically as part of the existing enrichment step, for downloaded songs
  only (never for scanned-library songs).
- Store fetched lyrics server-side, keyed by song id.
- Surface a `hasLyrics` flag on song records; lazily serve the actual text only when a guest
  opens the lyrics view.
- Add a lyrics button to the fullscreen now-playing view, shown only when the currently
  playing song has lyrics.
- Static plain-text display — explicitly NOT time-synced/karaoke-highlighted. That's a much
  bigger feature (needs synced `.lrc` timing data, a rendering engine, and is a poor fit for
  a "read along on your phone while the song plays on the TV" use case this is actually
  solving); out of scope here.
- Gated by a new `lyricsEnabled` setting, default ON (lyrics are unobtrusive — a hidden
  button on a screen nobody's forced to open — unlike `favoritesEnabled`/
  `catalogueEnabled`/`showRecommendations`, which default OFF because they add visible new UI
  surfaces everywhere).
- Also build (explicitly requested): a real multi-step progress indicator for the download
  and edit-metadata flows, replacing the current single static "this can take a minute" line.
  Lyrics fetching is one more slow step in both flows, and it's the thing that finally makes
  "just tell me it's stuck on cover art vs. actually stuck" worth building.

## Fetch chain

1. **lrclib.net** — free, no-auth, no rate-limit-policy friction. `GET
   https://lrclib.net/api/search?track_name=<title>&artist_name=<artist>`, take the first
   result's `plainLyrics`. (Not `/api/get`, which requires a duration this app can't always
   supply reliably for a YouTube rip.) A miss (empty array, or a result with a null/empty
   `plainLyrics` — lrclib serves instrumental tracks that way) falls through to step 2.
2. **Genius** — fallback, only attempted when lrclib found nothing AND a Genius API client
   token is configured. Genius's official search API (`api.genius.com/search`) returns a
   `song.url` pointing at a lyrics *page*, not lyrics text — there is no official text
   endpoint. Getting real text means fetching that page and scraping the lyrics container out
   of its HTML, same "unofficial, not guaranteed, may break if their markup changes" footing
   this codebase already accepts for `src/yandexMusic.js`. The token is a `config.local.json`
   key (`geniusApiToken`), same hand-editable/gitignored convention as `wifiSsid`/
   `wifiPassword` (`src/config.js`).
3. Both steps are best-effort and never throw. No token configured → step 2 is skipped
   entirely, same as Yandex already degrades when its API is unreachable. A total miss across
   both leaves the song with no stored lyrics and `hasLyrics: false` — never fails or delays
   the surrounding download/edit request.

New module: `src/lyrics.js`, modeled directly on `src/yandexMusic.js`'s shape —
`fetchLyrics(artist, title, { fetchImpl, geniusApiToken } = {})` returning
`{ lyrics, source: 'lrclib' | 'genius' } | null`. `source` is stored alongside the lyrics
text (see Storage) purely as forward-looking provenance info — not surfaced in the UI or used
for any decision in this spec.

## Storage

New `src/lyricsStore.js`, following the exact same pattern as `src/favorites.js` (which
itself follows `src/downloadedVideoIds.js`/`src/modePresets.js` — three existing precedents
for this "load-at-boot, save-on-every-change, plain JSON object in `/data`" shape):

```js
class LyricsStore {
  // { [songId]: { lyrics: string, source: 'lrclib' | 'genius', fetchedAt: number } }
  async get(songId) {}
  async set(songId, { lyrics, source }) {}
  has(songId) {}
  static async load(lyricsPath = DEFAULT_LYRICS_PATH) {}
}
```

Persisted to `data/lyrics.json`. A song's id is a hash of its path relative to `MEDIA_DIR`
(CLAUDE.md's Song index note); a downloaded song later renamed via the edit-metadata route
gets a new id (existing behavior, unrelated to this feature) and its lyrics are simply
re-fetched and stored under the new id — no migration needed, same as everything else keyed
by song id.

## Trigger points

Appended to the end of the existing enrichment chain in both places that already do
MusicBrainz → Yandex → cover-art enrichment for a downloaded file:

- `POST /api/youtube/download` (`src/server.js` ~L877) — after `applyMetadataTagsImpl`
  succeeds/fails, before the response is sent.
- `POST /api/library/downloaded-songs/:id/metadata` (`src/server.js` ~L1032) — same
  placement, after re-tagging.

Both call `fetchLyrics(artist, title, { geniusApiToken })` and, on a hit, `lyricsStore.set(...)`
before building the final song record. Both are wrapped the same best-effort way as the
existing MusicBrainz/Yandex/cover-art calls — a lyrics-fetch failure must never fail an
otherwise-successful download or edit.

## Surfacing

- New `hasLyrics` boolean added alongside `isDownloaded`/`isFavorite` wherever those are
  already attached to a song response (`GET /api/songs`, `GET /api/songs/recommendations`,
  `GET /api/artists/:key/songs`, `GET /api/songs/:id`) — same shape as
  `withIsFavorite(songs)`, a parallel `withHasLyrics(songs)` helper reading from
  `lyricsStore.has(song.id)`.
- New lazy-fetch route: `GET /api/songs/:id/lyrics` → `{ lyrics: string }` or 404 if none
  stored. Only called when the lyrics panel is actually opened — same lazy-load convention as
  thumbnails (`GET /api/songs/:id/thumbnail`), not pushed proactively over WS or embedded in
  every song list response (lyrics text can be a few KB; no reason to ship it to every guest's
  song list render).

## Frontend

**Lyrics button**: a third button in the fullscreen now-playing view (`#now-playing-fullscreen`,
`public/index.html` ~L1110), alongside the existing play/pause and skip buttons, same visual
size as the skip button. Shown only when the currently-playing song's `hasLyrics` is true
(mirrors how the favorite star's visibility already tracks `favoritesEnabled` +
per-song state). Deliberately placed as a **sibling of** `.np-fs-controls.playback-controls-only`,
not inside it — same reasoning already applied to `#now-playing-favorite-button`: viewing
lyrics isn't a playback control, so it must stay usable even when an admin sets
`restrictPlaybackControlsToAdmin` and hides play/pause/skip from guests.

Tapping it opens a fullscreen scrollable panel (reuses the existing fullscreen-overlay
pattern the cover view already uses to open/close) showing the plain lyrics text in the
Manrope body font already used throughout the app (confirmed Cyrillic-capable — matters since
a meaningful share of this library is Russian/CIS content, per the Yandex fallback existing
for the same reason). No highlighting, no scroll-sync, no editing. Closes the same way the
existing fullscreen cover view closes.

Lyrics text is fetched lazily (`GET /api/songs/:id/lyrics`) the moment the panel is opened,
not prefetched. This is not the same case as `#search-results` thumbnails (which must never
lazy-load — a real visible-pop regression was found and fixed there): those are always-visible
images in a list a guest is actively scrolling, where deferred loading is user-visible churn.
A lyrics panel is a hidden detail view nobody has opened yet — fetching only on open is the
same "don't fetch what isn't shown" default every other on-demand detail view in this app
already uses (duplicate-version picker's `GET /api/artists/:key/songs`, the edit-metadata
modal, etc.).

## Progress bar (download + edit-metadata modals)

Today `#youtube-confirm-progress` (download modal) is a single static "This can take a
minute" line shown/hidden as one unit; the edit-metadata modal (`#edit-song-modal`) has no
in-flight indicator at all. Both are replaced with a step list:

- **Download modal**: Downloading video → Merging → Metadata lookup → Cover art → Lyrics →
  Tagging.
- **Edit-metadata modal**: Renaming → Metadata lookup → Cover art → Lyrics → Tagging.

Each step renders as a row with a pending/active/done state (spinner while active, checkmark
once done — reuses the existing `.spinner` element already used by
`#youtube-confirm-progress`/`#duplicate-picker-loading`, no new visual language). Driven by a
new WebSocket broadcast message type, `jobProgress`, reusing the existing broadcast pipe
(`broadcast()` in `src/server.js`, same helper `queue`/`playback`/`settings`/`nowPlaying`
already go through — no new transport):

```js
broadcast({ type: 'jobProgress', progressId, step: 'metadata', status: 'active' | 'done' });
```

`progressId` is a client-generated id (e.g. `crypto.randomUUID()`), sent as part of the
`POST /api/youtube/download` / `POST /api/library/downloaded-songs/:id/metadata` request body
and echoed back in every `jobProgress` message for that request, so the frontend can filter
incoming broadcasts to just its own in-flight job (every other client silently ignores
`jobProgress` messages whose `progressId` doesn't match anything it's tracking — same
filter-by-id shape the frontend already applies to nothing else today, but a simple one-line
check). The server emits one `active` message when each step starts and one `done` message
when it finishes, in sequence, for both routes — six `broadcast()` calls added to the
download route, five to the edit-metadata route, interleaved with the existing enrichment
calls already there.

A step that best-effort-fails (e.g. cover art not found) still emits `done` — the UI step
list shows progress through the pipeline, not success/failure of each individual lookup (the
existing `metadataFound` boolean in the final response already covers "was anything found at
all"; this is not duplicating that).

## Settings

New `lyricsEnabled` flag in `src/settings.js`'s `DEFAULTS`/`VALIDATORS`, default `true`,
`(v) => typeof v === 'boolean'` — same single-flag-pair convention as every other setting,
no dedicated setter. When off: no lyrics fetch is attempted on download/edit (the enrichment
step is skipped outright, not just hidden in the UI — no point spending a network round-trip
on data nobody can see), and the fullscreen lyrics button never renders regardless of
per-song `hasLyrics` state (mirrors `updateFavoritesVisibility()`'s pattern for
`favoritesEnabled`). Admin settings panel gets a new checkbox row, same shape as the existing
`favorites-enabled-checkbox` row.

## Testing approach (high-level — full breakdown belongs in the implementation plan)

- `src/lyrics.js`: unit tests with an injected `fetchImpl`, mirroring
  `test/yandexMusic.test.js`'s shape — lrclib hit, lrclib miss → Genius hit (with a fake
  token), lrclib miss + no token configured → null, network error → null, never throws.
- `src/lyricsStore.js`: same test shape as `test/favorites.test.js` (load/save round-trip,
  corrupt-file handling, get/set, load() seeding).
- `src/server.js`: extend the existing download/edit-metadata route tests
  (`test/server.test.js`) with a stubbed `fetchLyrics` to assert `hasLyrics`/lyrics-store
  writes happen on success and are skipped (no throw) on failure; new tests for
  `GET /api/songs/:id/lyrics` (200 with text, 404 when none stored) and the new `jobProgress`
  broadcast sequence for both routes.
- `public/app.js`: pure-helper-level tests (same `test/app.test.js` convention already used
  for `rememberSongsById`) for whatever step-list-rendering logic can be extracted as a pure
  function; DOM-dependent wiring (button visibility, panel open/close, WS message filtering)
  covered by existing manual-verification convention this app already uses for frontend work
  without a browser-automation test harness in `test/`.

## Open questions / deliberately deferred

None outstanding — all prior open points (source order, storage shape, trigger points, UI
placement, progress-bar scope) were resolved during the design discussion and are reflected
above.
