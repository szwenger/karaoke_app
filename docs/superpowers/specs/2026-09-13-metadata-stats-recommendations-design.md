# Metadata/thumbnails + stats/recommendations — working notes

Status: Part 1 shipped (uncommitted). Part 2 (stats/recommendations) is mid-brainstorm —
this file is a checkpoint before a context compact, not a reviewed/approved spec yet.
Continue the brainstorming-skill flow from "Approaches" onward when resuming.

## Part 1 — Metadata capture + thumbnail fallback (DONE, uncommitted)

Implemented and tested (259/259 passing):

- `src/songIndex.js`: `ffprobe()` now also returns `videoStreamIndex` (first real video
  stream, excluding the `attached_pic` one) and `metadata` (the complete raw
  `format.tags` object, unfiltered — for a future song-info modal, not consumed anywhere
  yet). `buildSongRecord()` carries both through; `hasThumbnail` is now true if EITHER
  `thumbnailStreamIndex` (embedded cover) OR `videoStreamIndex` is present.
- `src/thumbnails.js`: `extractThumbnail()`/`ensureThumbnailExtracted()` try embedded
  cover art first, fall back to a video frame at a fixed 5s mark
  (`FALLBACK_FRAME_SEEK_SECONDS`) when there's no cover but there is a video stream.
  Always-on, no toggle (matches how cover extraction already behaved). `.m4a`
  (audio-only) files with no cover still correctly fall through to the frontend
  placeholder.
- `src/settings.js`: new key `allowHideThumbnailsToggle` (boolean, default `false`) —
  admin opt-in that *reveals* a personal per-device "hide thumbnails" toggle; the
  personal choice itself lives in `localStorage` (`karaoke.hideThumbnails`) and is
  independent of the admin flag (turning the admin flag off doesn't un-hide anyone's
  thumbnails, it just hides the control).
- `public/app.js`: `songThumbHtml()` and the now-playing bar's thumbnail logic both now
  check `!thumbnailsHiddenLocally()` too. New `initHideThumbnailsToggle()` /
  `updateHideThumbnailsRowVisibility()`.
- `public/index.html`, `public/i18n.js` (all 3 locales): new admin checkbox
  (`allow-hide-thumbnails-checkbox`, in the "Now Playing Bar" settings group) and new
  personal row (`hide-thumbnails-row`/`hide-thumbnails-checkbox`, in "This device",
  `hidden` by default).
- Existing cache entries (`.cache/song-scan-cache.json`) won't have `metadata`/
  `videoStreamIndex` until their mtime changes and forces a re-probe — same precedent as
  the earlier `thumbnailStreamIndex` rollout (delete the cache file once to force it
  everywhere immediately).
- Tests updated/added in `test/songIndex.test.js`, `test/thumbnails.test.js`,
  `test/settings.test.js`, `test/server.test.js` (three exact-match settings-state
  assertions needed the new key added, per the documented test-suite gotcha in
  CLAUDE.md).

Not yet done: CLAUDE.md itself hasn't been updated with an entry for this (deliberately
skipped so far, not asked for) — worth doing in the same pass as committing, given how
consistently this repo documents every feature there.

## Priority order (user's explicit instruction, 2026-09-13)

1. ~~Metadata + thumbnail fallback~~ (done above)
2. **Stats + recommendations** (this doc, in progress)
3. **Library rescan** — next-highest priority after stats. Not scoped yet at all. Likely
   need: an admin-triggered re-scan (today scanning only happens once at boot), probably
   to pick up new/changed files without a server restart, and/or to force cache
   invalidation so existing files get re-probed for the new `metadata`/thumbnail fields
   from Part 1. Needs its own brainstorm — don't assume scope, ask when starting it.

## Part 2 — Stats + recommendations (IN PROGRESS)

### Original request (verbatim intent)

1. Local, on-device user stats, viewable in the guest's own personal settings. Not
   shown to other users. Possibly accumulable into a future account system.
2. Server stats: log which user played which song when, plus "other useful stuff" —
   surfaced as most-played song of the week/month/year (and other interesting stats),
   viewable by all users.
3. Song recommendations, shown only when the search bar is empty: a few random songs
   when no stats exist yet; once stats exist, also "currently hot" and "best of all
   time" sections.
4. Everything granular/toggleable. Ask when unsure rather than guessing.

### Decisions already made (via AskUserQuestion, confirmed by user)

- **Persistence**: server stats persist to disk (survive restarts) — a gitignored
  log file, same *pattern* as `.cache/song-scan-cache.json` but NOT placed in `.cache/`
  itself, since that directory is documented as "gitignored, regenerated" (disposable) —
  a stats history is not disposable. Plan: new gitignored `data/stats-log.jsonl` (a
  separate top-level dir, not `.cache/`).
- **User attribution**: a new hidden per-device id (`karaoke.deviceId`, generated once
  via `crypto.randomUUID()`, stored in `localStorage`), NOT the self-reported display
  name — avoids the existing name-collision caveat that singer-identity/queue-ETA
  already accept for *display* purposes, but stats attribution wants real per-device
  accuracy. Sent alongside `addedBy`/`avatar` on `POST /api/queue`.
- **Time windows**: rolling windows (last 7/30/365 days from now), not calendar
  boundaries — avoids timezone/reset-edge-case handling entirely.
- **Personal local stats depth**: "richer breakdown", not just basic counts. Proposed
  (not yet confirmed with user): total songs sung, total time singing, top 3 artists
  sung, first-sung date, maybe a most-active-night/streak callout. Needs to be finalized
  and presented back to the user as part of the design.

### Key implementation facts gathered (grounding for the design)

- `PlaybackOrchestrator`'s `#nowPlaying` (src/playbackOrchestrator.js:384-394) ALREADY
  carries `addedBy`/`avatar` through from the queue item that started playing (copied
  explicitly, not a spread — see line ~393-394). Adding `deviceId` there too is a small,
  same-shape addition, not new plumbing.
- `Queue.add(songId, addedBy, avatar)` (src/queue.js) would need a 4th `deviceId` param.
- `src/server.js`'s `POST /api/queue` route needs to read `deviceId` from the request
  body and pass it through.
- The actual "a play happened" event should be logged from
  `PlaybackOrchestrator`'s successful `#tryAdvance()` (where `#nowPlaying` gets set) —
  that's the single place a song genuinely starts playing, already dequeued, already has
  the resolved `SongIndex` record. This is the natural hook point for a
  `statsLog.recordPlay({songId, title, artist, deviceId, addedBy, startedAt})` call.
- `GET /api/songs/:id` already returns the full song record as-is (`res.json(song)`) —
  Part 1's `metadata` field rides along for free; no relevance to stats directly but
  confirms the "expose via existing route" pattern that a future stats/recommendations
  route should probably also just follow (plain `res.json(...)`, no gating middleware
  needed unless a kill switch is added — see Open Questions).

### Proposed approach (not yet presented to user)

**Approach A (recommended)**: a small `src/statsLog.js` module — in-memory array of play
records, loaded from `data/stats-log.jsonl` at boot, appended to (both in-memory array
and disk, via `fs.appendFile`, append-only so no read-modify-write per play) on every
real play. Aggregation (top-N for a given rolling window) is a plain `Array.filter` +
count + sort over the in-memory array, computed on-demand per request — no incremental
counters, no cache invalidation logic. Given this is a home-party app (hundreds to low
thousands of plays over months, not millions), this is comfortably fast with zero
moving parts beyond "an array and a JSONL file" — same complexity tier as
`scanCache.js`.

**Approach B (rejected, noted for completeness)**: an embedded DB (e.g. `node:sqlite`)
for proper indexed time-window queries. Rejected: this app's explicit, repeated
architectural stance is "in-memory state, no database" (see CLAUDE.md's Architecture
intro) — introducing one just for stats, when Approach A is simple and fast enough at
this app's real scale, would be the first exception to that stance for no real benefit.

### Proposed new surfaces (draft, not yet reviewed with user)

- `src/statsLog.js`: `recordPlay(entry)`, `getTopSongs({windowDays, limit})`,
  `getPartyStats()` (misc aggregates — total plays, unique devices seen, etc. — exact
  list still open, see below).
- `GET /api/stats/party` (public, always available — no kill-switch-style 404 gating;
  if logging is off there's just nothing to show): party-wide aggregates for the
  week/month/year most-played + "other interesting stats".
- `GET /api/songs/recommendations` (public): `{hot: [...], bestOfAllTime: [...], random:
  [...]}`, each capped at a small N (e.g. 5). `random` is always populated (fallback for
  no-stats-yet); `hot`/`bestOfAllTime` empty until real data exists.
- New `Settings` keys (draft, defaults TBD — this codebase's strong convention is new
  UI-surface features default OFF/admin-opt-in, e.g. `showQueueEta`/`showModeSelector`/
  `installBannerEnabled` — likely applies to all three below, but should be confirmed
  rather than assumed given the user's explicit "ask, don't guess" instruction):
  - `logServerStats` — kill switch for collection itself (privacy/off switch,
    independent of whether any view is shown).
  - `showPartyStats` — gates the guest-facing party stats panel.
  - `showRecommendations` — gates the search-tab-empty recommendations section.
  - Personal local-stats collection: leaning toward always-on/no toggle (it's
    local-only, never leaves the device, same category as theme/language prefs) —
    NOT yet confirmed with user.

### Open questions / not yet asked

1. Exact list of "other interesting" party stats beyond top-song-by-window (e.g. total
   plays all-time, unique singers/devices seen, most active day, busiest hour, average
   songs per night, longest single-night session). Need to propose a concrete list and
   get user reaction, per their "if you can come up with something" invitation.
2. Exact list of personal "richer breakdown" stats (draft above) — needs confirmation.
3. Default values for the three new settings keys above (logServerStats/showPartyStats/
   showRecommendations) — draft leans "off by default" per repo convention, not
   confirmed.
4. Whether `logServerStats` being off should also blank out recommendations (hot/
   best-of-all-time can't exist without logging) — probably just falls out naturally
   (empty aggregates → those sections just don't render, `random` fallback still works),
   worth stating explicitly in the design rather than assuming.
5. Where exactly the party stats panel lives in the UI (new modal? section within the
   existing settings sheet? its own tab?) — not discussed yet.
6. Whether a song's play should require reaching some minimum duration/completion to
   "count", or whether starting is enough (current lean: starting is enough — matches
   how streaming services generally count a "play", simplest to implement, and
   completion-rate could itself be one of the "interesting stats" rather than a gate).

## Next steps on resume

1. Present the two open "what should we track" lists (party stats, personal stats) to
   the user, get their reaction/edits.
2. Confirm settings defaults (question 3 above) if still ambiguous after that.
3. Present the full design in chat sections (per brainstorming skill), get approval.
4. Write the real spec doc (this file can be replaced/promoted, or a new one written
   once the design is actually settled — this one is explicitly a mid-brainstorm
   checkpoint, not a final spec).
5. Self-review, user review, then invoke writing-plans for the implementation plan.
6. After stats ships: brainstorm the library-rescan feature (next priority, unscoped).
