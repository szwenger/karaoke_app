# Duplicate-version detection + picker — design

Status: approved by user, ready for implementation plan.

## Intent

The library has the same song ripped by multiple karaoke channels (e.g. `Sing King`,
`Kalinka Karaoke`, `karaoke.online`) with inconsistent filename/tagging conventions,
including a known artist/title ordering swap (see `docs/youtube-fallback.md`). Today these
show as unrelated separate search results. Goal: when a search result has other confident
duplicates elsewhere in the library, collapse them into one result; picking it pops up a
chooser (channel, title, thumbnail, per candidate) so the user picks a specific rip, or
cancels. Distinct from the existing `confirmDuplicateQueueAdd` / YouTube-download dedup
(`docs/youtube-fallback.md`'s "Duplicate detection" section) — that one is an exact-match
"you already have/added this" guard. This is fuzzy, cross-file, same-song-different-rip
grouping.

## Channel field

Single rule, no exceptions: **channel = the song's nearest containing folder under
`MEDIA_DIR`**.

- Scanned files: first path segment of `path.relative(mediaDir, filePath)`, computed in
  `buildSongRecord()` (`src/songIndex.js`) alongside `relativePath`. Confirmed against the
  real library structure — one folder per provider (`Sing King/`, `Kalinka Karaoke/`, etc.).
- Downloaded files: `POST /api/youtube/download` currently dumps everything flat into
  `karaoke_app-downloads/`. Change it to `karaoke_app-downloads/<channel>/<file>.mp4`
  (channel sanitized via the existing `sanitizeFilenameComponent`). The frontend already has
  `channel` from the YouTube search result (`src/youtube.js`'s `searchYoutube()` /
  `parseSearchLine()` already returns it) — thread it through the download request body.
  This was chosen over writing a `channel` tag into the file because `album` (the obvious
  slot) is already real MusicBrainz-enrichment data (`musicbrainz.js`'s `recordingToResult()`
  sets `album` to the actual release title) — repurposing it would silently clobber real
  metadata. No new tag, no new persisted store, one rule for every file.
- Files directly under `MEDIA_DIR` root with no subfolder, and pre-existing downloads made
  before this feature ships (flat in `karaoke_app-downloads/` with no per-channel
  subfolder): `channel` resolves to `null` or the flat folder name — acceptable known
  limitation, not worth a migration.

## Matching algorithm

Two things were initially proposed and both corrected after review:

- **Duration is NOT a correctness gate.** Channel intro/outro bumpers vary in length
  rip-to-rip, so a tight duration-equality check would cause real duplicates to be missed.
  Duration is only used, optionally, as a *wide* bucket (e.g. ±30s) purely to cut down
  pairwise comparison count on a large library — never to reject a match. If it's not needed
  for performance in practice, drop it and compare every song to every other.
- **Sole correctness signal: order-independent token overlap.** Normalize `artist + ' ' +
  title` into a lowercased, punctuation-stripped token set (reuse the existing noise-suffix
  strippers from `src/titleSplit.js`), Jaccard-similarity the two sets. Order-independence is
  what defeats the artist/title swap problem — "Artist / Title" and "Title / Artist" produce
  the identical bag. High threshold (e.g. ≥0.9), tuned toward zero false positives — a missed
  duplicate is cheap, a wrongly-merged pair of different songs is not. "95% confidence" from
  the original ask is this strict threshold, not a literal computed statistic.

New pure module `src/duplicateDetection.js`: `groupDuplicates(songs) -> Map<songId,
duplicateGroupId>` (or equivalent), no new dependency (Jaccard is a few lines).

## Where it's computed / data shape

Called from `SongIndex.setSongs()` (covers boot scan, rescan, and every download — download
already does `songIndex.setSongs([...songIndex.getAll(), record])`). Attaches
`duplicateGroupId` (string, or `null` if no group) directly onto each song record, so it
rides along for free through the existing `GET /api/songs?q=` response — no new field needed
on the request side, no separate lookup for the search list itself.

New endpoint: `GET /api/songs/:id/duplicates` — returns the full list of song records sharing
that song's `duplicateGroupId` (including the song itself), for the picker modal. 404 or
empty array if the song has no group.

## Settings gate

New boolean flag, default `true` (per user's explicit choice) — e.g.
`duplicateVersionPicker`. When off: search behaves exactly as today, no collapsing, no
popup, `duplicateGroupId` can still be computed/attached but frontend ignores it. Add to
`DEFAULTS`/`VALIDATORS` in `src/settings.js`, no dedicated setter (per existing convention).

## Frontend

- `renderSearchResults()` (`public/app.js`): when a result has `duplicateGroupId` set and
  the setting is on, collapse all results sharing that id into one card (representative =
  whichever one Fuse ranked highest), with a small badge (e.g. "3 versions").
- Tapping it: `GET /api/songs/:id/duplicates`, open a new modal (same shape/pattern as the
  existing YouTube-confirm modal) listing each candidate's channel, title, thumbnail (reuse
  the existing per-song thumbnail route), duration.
- Picking one calls the existing `queueSong(songId)` — no queue-side changes needed. Cancel
  closes with no action.

## Out of scope / not changing

- The existing exact-match `confirmDuplicateQueueAdd` guard and YouTube-download
  already-in-library check — unrelated, untouched.
- No retroactive migration of pre-existing flat `karaoke_app-downloads/` files into
  per-channel subfolders.
- No UI for manually merging/splitting a duplicate group if the heuristic gets it wrong —
  not requested; the settings flag is the escape hatch (turn it off) if it misbehaves on a
  real library.
