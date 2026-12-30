# CLAUDE.md

Guidance for Claude Code working in this repo. Detailed war-stories/bug histories that used
to live here are split into `docs/*.md` — this file stays a short index of rules +
architecture pointers. Read the linked doc before touching the file/feature it covers.

## Project status

Phases 1-4 done (shared backend core, song index/search, frontend webapp, admin/PIN + QR),
plus post-Phase-4 feature requests. Phase 5 in progress — mpv playback orchestration is
done, plus a YouTube-download fallback. `plan.md` is the authoritative design doc — read it
in full before starting implementation work; this file is a fast-reference summary, defer
to `plan.md` if anything here goes stale.

## Next up (start of next session)

1. **Search perf when thumbnail-on-the-go extraction is enabled**: search becomes "REALLY
   REALLY unresponsive" and can crash the app hard enough to force a page reload — bad
   enough to be the priority item. Suspect the synchronous embedded-vs-extracted thumbnail
   presence check is also heavy, not just the extraction itself. Investigate moving
   extraction to a subprocess/background worker so search, the duplicate-version picker,
   and general navigation stay responsive while thumbnails extract in the background —
   look at `src/thumbnails.js` and wherever search calls into it synchronously.
2. **Manual "fetch lyrics" button for the now-playing song**: a `?`-badged lyrics button
   next to the normal one (works for any song, not just YouTube-downloaded — no rename
   involved, so no metadata-editor dependency), shown when a song has no stored lyrics yet.
   Tapping it calls a new endpoint that runs `fetchLyricsImpl` for that song and stores the
   result under its current id (reuse the same lrclib→chord sites flow `src/lyrics.js` already
   has). A real "not found" result (lookup ran, found nothing) should mark the song as
   "lyrics not findable" (needs a persisted flag, likely in `LyricsStore`) and swap the
   button to an `x`-badged variant that shows a toast ("No lyrics could be found for this
   song") instead of retrying. A transient failure (network/connection error, not a genuine
   miss) should NOT set that flag — leave the `?` button in place so the guest/admin can
   just try again.
3. **Yandex Music metadata fallback is blocked** (measured 2026-12-29 from the desktop PC): its
   search API (`src/yandexMusic.js`) answers HTTP 451. Check from the laptop before replacing
   it. The Genius lyrics fallback had the same kind of problem (403, Cloudflare challenge) and
   was replaced on 2026-12-30 by chord sites, see `src/chordLyrics.js`.

4. **"New version available" notification** (requested 2026-12-30): compare the installed
   version with the newest GitHub release and offer three choices:
   - **Install**: download and run the new setup. If that is not directly possible, open the
     newest release's page in the browser.
   - **Hide** (an x): dismiss it for now; it may come back later.
   - **Don't show again for this version**: persist the skipped version; a newer one shows again.

## Rules

- **Feature toggles**: most guest/party-facing behavior is gated by a `Settings` flag — that's
  the convention, not the exception. If a request doesn't say whether new behavior should be
  toggleable (admin panel and/or `config.local.json`'s `defaultSettings`), ask before
  building it as always-on.
- **`docs/feedback.md` is a living doc**: it tracks each item's status inline (a
  `> **Implemented (...)**`/`> **Fixed (...)**` blockquote under the heading). Whenever you
  implement/fix/partially address something matching a section there, update that marker in
  the same change — check before finishing a task if unsure whether something maps to an
  item.
- **Never run `node src/server.js` / `npm start` / `launch.bat` from an assistant session**
  — always spawns a real fullscreen mpv on the real display. See
  `docs/mpv-notes.md`.
- **Never open a second mpv IPC connection** to a pipe a real running production
  `MpvClient` is using — it knocks the first connection off and kills the mpv process. See
  `docs/mpv-notes.md`.
- Don't give a CSS class an explicit `display` if it's also toggled via DOM `hidden` —
  author CSS beats the UA `[hidden]` rule. Sharper variant: `el.hidden = true` on an inline
  `<svg>` doesn't reflect to the `hidden` attribute at all in Chromium/Firefox, so
  `[hidden]`-based CSS never fires for svg elements regardless — drive svg visibility via a
  class instead. See `docs/frontend-notes.md`.
- **Running `npm test` in the background**: never pipe it through `tail`
  (`npm test 2>&1 | tail -80`) — `tail` buffers its entire input and only prints once the
  upstream process exits, so a backgrounded run like that shows *zero* output the whole time
  it's running, indistinguishable from a hang. Redirect straight to a file instead
  (`npm test > out.log 2>&1`) so output streams and can be polled. Also pass
  `-- --test-timeout=30000` (or similar) so one wedged test fails instead of blocking the
  whole suite indefinitely — see `docs/testing-gotchas.md` for the known WS/async patterns
  that can hang a test.

## Commands

- `npm install` — installs deps. The Chromium used at runtime by `src/idleOverlay.js`
  (never throws if missing) is a separate `npx playwright install chromium` (`launch.sh`
  does it on first run). Runs `postinstall`
  (`scripts/copy-vendor.js`) copying vendor JS into `public/vendor/` (gitignored,
  regenerate with `node scripts/copy-vendor.js` if missing).
- `npm start` — runs `src/server.js`, serves frontend + WS on `$PORT`/3000. Set `$MEDIA_DIR`
  for a real song index (large folders mean a multi-minute boot-time scan — watch for
  `Song index: scanning...` progress logs rather than assuming a hang).
- `launch.bat` — Windows double-click launcher (folder picker, hands off to a hidden tray
  process). Full detail, known bugs/fixes, and cmd.exe quirks: `docs/launcher-and-tray.md`.
- `launch.sh` — Linux launcher; hands off to the tray host `scripts/linux/tray.py`
  (logic in `tray_core.py`, tests: `python3 -m unittest discover -s scripts/linux`). The
  "never run" rule above covers both. Detail: `docs/launcher-and-tray.md`.
- `npm test` — `node --test`, auto-discovers `test/*.test.js`. No linter configured. CI
  (`.github/workflows/test.yml`) runs it on Windows and Linux.
- Playwright is a runtime dependency now (idle overlay), not wired into any test file —
  still used ad hoc from its cache for manual frontend verification.

**Test-writing gotchas** (WS race conditions, `once()` vs `'error'`, shared test-server
instances, Express 4 async-handler behavior, etc.) — all in `docs/testing-gotchas.md`, read
before writing or debugging any test.

## What this is

Self-hosted karaoke system. One host machine = server + video engine + HDMI display driver.
Phones join over LAN/hotspot, use a mobile webapp (no install) to search, queue (FIFO), and
— if admin — reorder the queue and adjust key/speed live. Windows-first; Linux is also
supported, macOS planned later.

## Core architectural rule: shared core vs. platform adapters

Business logic must never branch on `process.platform`. Everything OS-specific sits behind
one adapter interface, implemented per platform in `platform/<os>.js`:

```js
module.exports = {
  async startHotspotOrGetNetworkInfo() { /* returns { ip, ssid?, instructions? } */ },
  async stopHotspot() { /* no-op if using "existing network" mode */ },
  getMpvBinaryPath() { /* OS-specific mpv location or PATH lookup */ },
  getMpvIpcPath() { /* named pipe (Windows) or unix socket (Linux/macOS) */ },
  async checkRubberbandSupport() { /* boot-time warning if false */ },
  getSystemFontPath() { /* OS font file path for ffmpeg drawtext, or null */ },
  getMpvEnvOverrides() { /* env vars to merge into the spawned mpv child */ },
};
```

Implemented in `platform/windows.js` and `platform/linux.js`; `platform/mac.js` is a stub
until Phase 7. The one sanctioned `process.platform` branch lives in
`platform/index.js`. The two problems that actually need this layer: WiFi hotspot creation
(no unified cross-OS API; macOS has no supported programmatic path at all) and media
playback with pitch-shifting (mpv needs direct host display/audio access, can't be
containerized).

## Architecture

- **Backend** (`src/server.js`): Node/Express + `ws`, in-memory state, no database.
  Server-authoritative FIFO queue (`src/queue.js`), full snapshot broadcast on every change.
  REST: `GET/POST /api/queue`, `DELETE /api/queue/:id` (admin), `POST /api/queue/reorder`
  (admin). `Queue.reorder()` takes the client's full ordered id list and 409s unless it's an
  exact permutation of the *current* set — the whole race-safety strategy, no locking.
- **Reliability hardening**: crash safety net, WS error handling, dead-connection reaper +
  heartbeat, command timeouts, exponential reconnect backoff. Detail:
  `docs/reliability-hardening.md`.
- **mpv control** (`src/mpv.js`): JSON IPC client, auto-reconnect w/ backoff, never spawns
  anything. **mpv process** (`src/mpvProcess.js`): actually spawns mpv, handles
  fullscreen-focus-loss crashes, clean shutdown, auto-respawn. **Playback controls**
  (`src/playback.js`): speed via mpv's `speed` property, key via mpv's `pitch` property (not
  `af-command pitch-scale` — that's a dead no-op on the installed build, verified by
  measuring actual output, not just IPC success). **Playback orchestrator**
  (`src/playbackOrchestrator.js`): drives what plays — dequeues on start (not on completion),
  auto-advance, optional intermission with audio fade, idle-screen loading, mpv-disconnect
  state reset. Full detail + every real bug found against real mpv: `docs/mpv-notes.md`.
- **Song index** (`src/songIndex.js`): boot-time recursive scan of `$MEDIA_DIR`
  (mkv/mp4/m4a). Filename parsing (`"Artist - Title.ext"`) takes priority over ffprobe tags
  (tags are unreliable in this domain — providers put their own brand in ARTIST). Song ids
  are a hash of the path *relative to* `MEDIA_DIR` (stable across drive-letter remounts).
  Search via Fuse.js (`GET /api/songs?q=`). Thumbnails extracted lazily
  (`src/thumbnails.js`), cached to `.cache/thumbnails/`. Scan results cached
  (`src/scanCache.js`, `.cache/song-scan-cache.json`, key = `relativePath::size::mtimeMs`,
  no absolute path — survives drive-letter changes) — measured 250x faster on a rescan.
- **Admin auth** (`src/auth.js`): random 4-digit PIN at boot, opaque bearer token, no real
  accounts, no rate limiting (courtesy gate for a private LAN, not attacker defense). The
  host machine's own tab auto-admits via `trustLoopback` (loopback-only,
  `main()`-constructed only — never in a shared test helper, or every test request becomes
  "admin").
- **Settings** (`src/settings.js`): EventEmitter, ~18 flags, all default to the
  permissive/classic option except `installBannerEnabled` (default off). Single
  `update(partial)` (PATCH, validates before applying, rejects unknown keys) — add new
  settings to `DEFAULTS`/`VALIDATORS`, don't write dedicated setters. The class itself is
  in-memory only; `main()` layers persistence on top (`src/settingsPersistence.js`):
  every live change auto-saves to `data/settings.json` (chained, not fire-and-forget, so
  rapid successive changes can't race each other's write), and boot seeds the constructor
  from that file over `config.local.json`'s `defaultSettings` (seeded from
  `config.example.json`) — the persisted live state wins where both set the same key.
  `conditionalAdmin()` is a small generic factory wrapping routes with a given settings flag
  rather than one bespoke middleware per setting.
- **Mode presets** (`src/modes.js`, `src/modePresets.js`): the pre-launch Mode Selector
  (gated by `showModeSelector`) offers built-in presets (`MODE_PRESETS`, hardcoded
  data — "Non-Stop Karaoke" is the app's real `DEFAULTS`) plus admin-created custom ones.
  `GET/POST/DELETE /api/modes` — POST snapshots the *current live* `settings.getState()`
  (filtered to `MODE_SETTINGS_KEYS`, same as a built-in preset) under an admin-given name;
  DELETE only ever matches a custom preset's id, since built-ins never enter that store.
  Custom presets persist to `data/mode-presets.json` via `CustomModePresets`, same
  not-disposable `/data` convention as the stats log and settings snapshot above.
- **YouTube download fallback** (`src/youtube.js`, `src/musicbrainz.js`,
  `src/yandexMusic.js`): search-miss fallback, gated by `youtubeDownloadsEnabled` +
  `restrictDownloadsToAdmin`. Full detail: `docs/youtube-fallback.md`.
- **Duplicate-version detection** (`src/duplicateDetection.js`): fuzzy cross-file grouping of
  different rips of the same song (distinct from the exact-match dedup above), surfaced as a
  version-picker popup in search. Gated by `duplicateVersionPicker` (default on). Full
  detail: `docs/youtube-fallback.md`.
- **Artist catalogue** (`src/artistCatalog.js`): full-page A-Z/А-Я artist index + per-artist
  song page, opened from the header book button, gated by `catalogueEnabled` (default off).
  Built once per `SongIndex.setSongs()`; `GET /api/artists`, `GET /api/artists/:key/songs`
  (namespaced keys `artist:` / `special:unknown` / `special:compilations:<channel>`).
  Collaborations are credited to every artist, but `&`/`and`/`,`/`и`/`x` only split when
  every piece is a standalone artist elsewhere in the library. Relies on the song record's
  `isCompilation` flag. Spec: `docs/superpowers/specs/2026-09-17-catalogue-design.md`.
- **Main-search filters**: filter icon at the right edge of the search bar (Search tab
  only, not the catalogue/recommendations), gated by `searchFiltersEnabled` (default off,
  admin opt-in — the flag only gates the icon, no per-filter admin toggle). Lets a guest
  hide individual channels and/or all compilations from their own results; choices are
  per-device (`localStorage`, `public/app.js`'s `SEARCH_FILTERS_KEY`), applied client-side
  in `filterSongsForDisplay()` against the same search response (no re-fetch), and outlive
  the admin setting being toggled off, same as the other personal per-device settings. The
  channel list comes from `GET /api/songs/channels` (public, ungated, same convention as
  `GET /api/artists`), and the compilation check reuses the catalogue's `isCompilation` flag.
- **Stats & recommendations** (`src/statsLog.js`): append-only JSONL play log
  (`data/stats-log.jsonl`, not disposable like `.cache/`), gated by `logServerStats`.
  Party/personal stats views gated by `showPartyStats`/`showPersonalStats` (admin opt-in,
  pulled into their own settings submenu to avoid clutter). Recommendations
  (`GET /api/songs/recommendations`, gated by `showRecommendations`): hot/all-time/random,
  resolved back against the live `SongIndex`, dropping anything no longer found. Admin
  "Stats data" group (export/import JSONL, delete by local-date range / by song / all):
  deletes rewrite the log via temp file + rename, and all file writes are serialized
  through `StatsLog`'s write chain so a play recorded mid-delete isn't lost. Tests must
  pass a temp `logPath` to any `StatsLog` they mutate — the default is the real
  `data/stats-log.jsonl`.
- **QR code / idle screen** (`src/hostInfo.js`, `src/idleScreen.js`, `src/idleOverlay.js`,
  `src/idleOverlayTemplates.js`, `src/qrCard.js`): mpv itself shows the join screen while
  idle (a baked looping background+QR video, plus a live headless-Chromium "up next" overlay
  layered on top, gracefully degrading to no overlay if Chromium is unavailable — the baked
  QR always still shows). Full detail: `docs/idle-screen.md`.
- **Frontend** (`public/*`): mobile-first vanilla JS single page, no bundler. Search/Queue
  tabs, persistent now-playing bar, theme (auto/light/dark), installable PWA, i18n
  (en/de/ru). Full detail: `docs/frontend-notes.md`.

## Build order matters

Phases are gated (full detail in `plan.md` → Build Phases): Phase 0 Windows risk spikes
(hotspot, mpv+rubberband, CPU load) must resolve before Phase 1 core work. Platform adapter
interface defined in Phase 1, Windows-first. Linux (6)/macOS (7) come after Windows is fully
working — don't assume a spike result transfers between OSes. macOS has no programmatic
hotspot API — permanent limitation to design around, not defer indefinitely.

## Explicitly out of scope

No persistent accounts beyond the PIN scheme, no song-library editing UI (index is
read-only), no internet-facing exposure (LAN/hotspot only, plain HTTP — no TLS).

## Packaging

Release packaging is staged: Linux `.rpm`/`.deb` first, then Windows, then macOS. Spec:
`docs/superpowers/specs/2026-12-06-release-packaging-design.md`. An installed copy's folder is
read-only, so every new writable path must go through `src/paths.js`, and every new runtime
file must be in the allowlist in `scripts/packaging/build-linux.sh` and
`scripts/packaging/build-windows.ps1`. Windows bundles pinned, checksummed Node, mpv, ffmpeg and
yt-dlp (`packaging/windows/deps.json`); bump a version there and in `THIRD-PARTY.txt` together
(a test checks they agree).

## Session handoff
Chats do not sync between devices. Follow the HANDOFF.md convention from `C:\Users\Simon\Documents\02_Dev\CLAUDE.md`: read `HANDOFF.md` at session start if present; at the end of a meaningful session (or when the user switches device) rewrite it (goal, state, next steps, how to verify, uncommitted work, decisions, open questions; under ~60 lines, no secrets). Commit or push only when asked.
