# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project status

Phases 1 (shared backend core), 2 (song index + search), 3 (frontend webapp), and 4
(admin/PIN flow + QR generation) are done, plus a round of post-Phase-4 feature requests
(theme toggle, in-app QR modal, settings-gated queue controls, scan caching), and Phase 5
is in progress — its first and most load-bearing piece, actual mpv playback orchestration
(nothing played anything before this), is done — see `plan.md` → Build Phases for what's
done and what's next. `plan.md` is the authoritative design doc — read it in full before
starting any implementation work; the summary below exists so you don't have to re-read it
on every task, but defer to `plan.md` itself if anything here goes stale.

## Commands

- `npm install` — install dependencies (`express`, `ws`, `fuse.js`, `sortablejs`; no dev
  dependencies — tests use Node's built-in `node:test` runner). Also runs `postinstall`
  (`scripts/copy-vendor.js`), which copies browser-ready third-party scripts (currently
  just Sortable.js) from `node_modules` into `public/vendor/` so the frontend can
  `<script src>` them with no bundler. `public/vendor/` is gitignored (regenerated, same
  treatment as `node_modules`) — if it's ever missing, re-run
  `node scripts/copy-vendor.js` directly rather than assuming something's broken.
- `npm start` — run the server (`src/server.js`), serves the frontend at `/` and listens
  on `$PORT` or 3000. Set `$MEDIA_DIR` to a folder of mkv/mp4/m4a files to get a non-empty
  song index; without it the server still starts, just with an empty index (same
  graceful-degradation pattern as a missing mpv connection). Pointing it at a large
  folder means the app is unreachable until the boot-time scan finishes (minutes, not
  seconds, for a few thousand files) — watch the console for `Song index: scanning...`
  progress lines rather than assuming it's hung.
- `launch.bat` (repo root, Windows) — double-click launcher for non-CLI use: prompts for
  and persists `MEDIA_DIR` via `setx` on first run, starts the server in its own console
  window, polls until it's reachable, then opens both the main app and `/host.html` (the
  one to put on a TV) in the default browser. Not run from `npm`/`node` directly; it's a
  convenience wrapper around the same `npm start`.

  **Batch gotcha found on a real first launch, not by reading the script:** a `MEDIA_DIR`
  value ending in a backslash (e.g. `D:\`, the script's own example) breaks
  `setx MEDIA_DIR "!MEDIA_DIR!"` — Windows' argument parsing treats a backslash right
  before a closing quote as escaping that quote, so the persisted value ends up with a
  literal `"` baked into it. Every later launch then hits `if "%MEDIA_DIR%"=="" (` with
  that corrupted value, which breaks cmd's parser outright (a parse-time error, not a
  runtime one) — the window closes instantly with no chance to reach the final `pause`.
  Confirmed by reproducing against a real `cmd.exe`, not by inspection. Fixed by using
  `if not defined MEDIA_DIR` (no string comparison on the value at all, so it can't be
  broken by whatever garbage might already be stored) and by stripping a trailing
  backslash from the typed path *before* it reaches `setx`, re-normalizing a bare drive
  letter to a trailing forward slash (`D:/`, not `D:\`) rather than putting the backslash
  back — a forward slash is a valid Windows/Node path separator that can't trigger the
  same quote-escaping problem. See `plan.md`'s Phase 5 interim section for the full
  reproduction trace. If you touch this file again: don't re-introduce a bare
  `"%MEDIA_DIR%"==""`-style comparison, and don't let a user-typed value reach a
  double-quoted `setx`/command-line argument with a trailing backslash.
- `npm test` — run the whole test suite (`node --test`, auto-discovers `test/*.test.js`).
- `node --test test/queue.test.js` — run a single test file the same way.
- No linter/formatter configured yet.
- No browser-automation tooling is a project dependency (Playwright was used ad hoc from
  its global npx cache to verify the Phase 3 frontend, not installed here) — if you need
  to visually verify a frontend change, check whether Playwright or similar is available
  the same way before assuming you need to add a new dependency for it.

### Test-writing gotcha specific to this codebase

Tests that open a raw `ws` WebSocket and expect an immediate server-sent message must
register the `open` and `message` listeners **synchronously, before awaiting either one**
(see `test/server.test.js`). The server can send its first message in the same tick the
handshake completes, and `ws` can deliver `open` then `message` back-to-back in one
synchronous callback — a `message` listener attached only after `await`ing `open` can miss
an already-fired event, since EventEmitter never replays events to late listeners. This
caused a real hang (not a timeout) when first written; wrong pattern is
`await once(ws,'open'); await once(ws,'message')`, right pattern is
`const p = once(ws,'message'); await once(ws,'open'); await p`.

Separately, if a test uses the global `fetch`, call `server.closeAllConnections()` before
`server.close()` in teardown — undici's keep-alive pool can otherwise leave a socket open
past the end of the test.

A third, distinct gotcha (`test/mpv.test.js`): `node:events`' `once(emitter, name)` has a
documented special case — it *also* implicitly races against that emitter's `'error'`
event, and **rejects** if `'error'` fires first, even when `'error'` already has its own
separate `.on()` listener elsewhere. `MpvClient` legitimately emits `'error'` on every
failed connection attempt (see the mpv control entry below), so `await once(client,
'disconnect')` in a test scenario where every attempt fails (e.g. no server listening at
all) hits an unhandled promise rejection and **crashes the whole test process** — not a
timeout, not a failure, a crash, with zero test output. Don't use `once()` for a
non-`'error'` event on an emitter that's concurrently emitting `'error'`; instead have a
persistent `.on(name, ...)` listener push into an array and poll/wait on that array's
length (see `waitForLength()` in `test/mpv.test.js`).

A fourth gotcha, in `test/server.test.js`'s own `startServer()` helper: `createApp()` and
`attachWebSocketServer()` each default an unpassed `playback`/`settings` argument to
their *own* `new PlaybackController(null)`/`new Settings()` — correct in production,
where `main()` always constructs one and passes the same instance to both, but the test
helper was calling both with the raw (possibly `undefined`) argument, so a test that
didn't explicitly construct and pass a shared instance got two independent ones. A change
made through one (e.g. `POST /api/settings`, routed through `createApp`'s instance) then
never reached the other's WS `'change'` listener, and a test awaiting that broadcast hung
forever — `startServer()` now does `playback ?? new PlaybackController(null)` /
`settings ?? new Settings()` once and passes the same instance to both calls. If you add
another stateful, broadcast-driving object to `createApp`/`attachWebSocketServer`, share
it the same way in the test helper — don't let each call default independently. The same
class of bug recurred for `queue` itself while adding `orchestrator` tests:
`startServer()` used to always construct its own internal `Queue`, with no way to inject
one — a test that built a `PlaybackOrchestrator` against its *own* separately-constructed
`Queue` before calling `startServer()` found its orchestrator silently watching a queue
nothing ever wrote to (`POST /api/queue` went through `startServer()`'s different
instance), so `nowPlaying` stayed `null` forever. `startServer()` now accepts an optional
`queue` too — when constructing any object outside `startServer()` that itself takes
`queue` as a constructor argument, always pass that same `queue` back into `startServer()`
rather than let it construct another one.

A fifth gotcha, in `test/playbackOrchestrator.test.js` and `test/server.test.js`: a fake
mpv client passed to `PlaybackOrchestrator` must be a real `EventEmitter` (or otherwise
have a working `.on()`), not a plain `{ setProperty, sendCommand }` object — the
orchestrator's constructor unconditionally calls `mpv?.on('event', ...)`, and a plain
object has no `.on` method, so construction throws immediately. `new EventEmitter()` with
`sendCommand`/`setProperty` attached as properties (see `fakeMpv()` in
`test/playbackOrchestrator.test.js`) is the pattern to copy.

### Frontend gotcha specific to this codebase

Don't give a CSS class an explicit `display` value if that class is also used on elements
toggled with the DOM `hidden` property/attribute. The browser's default `[hidden] {
display: none}` rule is user-agent-origin CSS, and author-origin CSS always wins over UA
CSS regardless of specificity or source order — so `.badge { display: inline-block }`
silently defeated `el.hidden = true` on badge elements (they stayed visible). Found by
actually screenshotting the page (see `plan.md` → Phase 3), not by code review. Fix
pattern: add an explicit `.your-class[hidden] { display: none }` override, as done for
`.badge` in `public/styles.css`. Check for this whenever a class with its own `display`
gets toggled via `.hidden` — it recurred with `.modal-overlay` in Phase 4 (caught this
time by reviewing the CSS before shipping, since the pattern was already known) and will
recur again for any future `display`-setting class toggled the same way.

## What this is

A self-hosted karaoke system. One host machine acts as server, video engine, and HDMI
display driver to a TV. Phones join over local WiFi and use a mobile webapp (no install)
to search a song library, join a FIFO queue, and — if granted admin rights — reorder the
queue and adjust playback key/speed live. Windows-first, with Linux and macOS adapters
planned later (see Build Phases in `plan.md`).

## Core architectural rule: shared core vs. platform adapters

This is the single most important design constraint in the project. Business logic must
never branch on `process.platform`. Everything OS-specific is isolated behind one adapter
interface, implemented per platform in `platform/<os>.js`:

```js
module.exports = {
  async startHotspotOrGetNetworkInfo() { /* returns { ip, ssid?, instructions? } */ },
  async stopHotspot() { /* no-op if using "existing network" mode */ },
  getMpvBinaryPath() { /* OS-specific mpv location or PATH lookup */ },
  getMpvIpcPath() { /* named pipe (Windows) or unix socket (Linux/macOS) path for --input-ipc-server */ },
  async checkRubberbandSupport() { /* returns boolean, used at boot for a warning */ },
};
```

Implemented for Windows in `platform/windows.js`; `platform/linux.js` and `platform/mac.js`
are stubs that throw "not implemented" until their respective phases (6 and 7). The one
sanctioned `process.platform` branch lives in `platform/index.js`, which picks the adapter
— nothing else in the codebase should reference `process.platform`.

Windows' `startHotspotOrGetNetworkInfo()` does not yet drive Mobile Hotspot
programmatically (no scriptable start/stop exists outside the WinRT
`NetworkOperatorTetheringManager` API or the Settings GUI — see the comment in
`platform/windows.js`); it detects whether the hotspot is already on and returns its IP,
or hands back manual instructions otherwise. Automating the actual start/stop is a known
follow-up.

The two problems that actually require this adapter layer (everything else — Express,
WebSocket, queue logic, search — is already cross-platform and does not need adapting):

1. **WiFi hotspot creation** — no unified API exists across OSes (Windows Mobile Hotspot
   API / `netsh wlan hostednetwork`, Linux `nmcli`, macOS has **no supported programmatic
   path** — Internet Sharing is GUI-only). Whether to build native per-OS hotspot control
   or require phones to join an existing WiFi network is an open decision that must be
   settled before/during Phase 0 — it changes the adapter interface shape, so don't
   implement hotspot logic without checking `plan.md`'s "Open Questions" section first.
2. **Media playback with pitch-shifting** — mpv needs direct host display/audio access,
   so it runs natively on each host; it cannot be containerized (Docker on macOS runs in
   a Linux VM with no GPU/display passthrough).

## Architecture

- **Backend** (`src/server.js`, implemented): Node/Express + `ws`, in-memory state (no
  database). Server-authoritative FIFO queue (`src/queue.js`); broadcasts the full queue
  snapshot to all connected phones over WebSocket on every change (`{ type: 'queue',
  queue: [...] }`). REST surface: `GET/POST /api/queue`, `DELETE /api/queue/:id` (admin),
  `POST /api/queue/reorder` (admin).
- **Race-safety** (implemented): `Queue.reorder()` takes the client's full ordered list of
  ids and rejects with `ConflictError` (→ HTTP 409) unless it's an exact permutation of the
  queue's *current* ids. A concurrent add/remove between the client's last fetch and its
  reorder call changes the id set and forces a 409 → refetch-and-retry, rather than
  trusting client-supplied positions. This is the whole race-safety strategy; there's no
  separate locking.
- **mpv control** (`src/mpv.js`, implemented): JSON IPC client over the path
  `getMpvIpcPath()` returns — get/set property, auto-reconnect with **exponential backoff**
  (base `reconnectDelayMs`, doubling each failed attempt up to `maxReconnectDelayMs`,
  default 30s, resetting to the base on a successful connect), request/response correlated
  by `request_id`. This is IPC only, never spawns anything (see `src/mpvProcess.js` below
  for that) — deliberately kept a thin, dumb client so it's easy to point at a fake IPC
  server in tests (see `test/mpv.test.js`).
- **mpv process** (`src/mpvProcess.js`, implemented, Phase 5): actually launches mpv now
  — before this, only the IPC *client* above existed, connecting to a pipe nothing ever
  created; there was no way for a real TV to show anything. `startMpv()` in `server.js`
  resolves the binary via `platform.getMpvBinaryPath()`, spawns it with
  `--idle=yes --force-window=yes --fullscreen --af=rubberband` (`buildMpvArgs()`, an
  `extraArgs` param lets callers override any of these — used in tests/verification to
  swap in `--vo=null --ao=null --no-fullscreen` for a fully headless run), then connects
  `MpvClient` to the same pipe. Spawn failure is non-fatal, same graceful-degradation
  pattern as everything else in this app: the server still starts, `MpvClient` just keeps
  retrying the pipe with backoff in case mpv starts some other way. Also runs
  `platform.checkRubberbandSupport()` at boot now (previously implemented in the adapter
  but never actually called anywhere) and warns if it's missing, since key/pitch changes
  depend on it and now that real files actually play, that gap would otherwise go
  unnoticed until someone tried it live.
- **Playback orchestrator** (`src/playbackOrchestrator.js`, implemented, Phase 5): the
  piece that actually decides what plays. Pulls the first `Queue` item, resolves it via
  `SongIndex`, dequeues it (a playing song is *removed* from the queue, not marked — the
  queue means "waiting", not "waiting or playing"), and sends `loadfile` over mpv IPC;
  watches for mpv's `end-file` event to know a song finished and advance again. State is
  `{ nowPlaying }` — `{id, songId, title, artist, startedAt} | null`; broadcast over
  WebSocket as `{type:'nowPlaying', nowPlaying}`, and merged into `GET /api/playback`
  alongside speed/key for convenience on initial fetch.
  - **Auto-advance** (`settings.autoAdvance`, default `true` — see Settings below) governs
    two triggers: the queue going from empty to non-empty, and a song ending naturally. An
    explicit admin `next()` (`POST /api/playback/next`, unconditionally admin-gated, *not*
    tied to `restrictQueueControlsToAdmin`) works regardless of the setting — it stops
    whatever's playing (if anything) and always advances once mpv confirms the stop,
    tracked via an internal `#skipRequested` flag checked in the same `end-file` handler
    that natural completion goes through, rather than two separate advance code paths.
    Toggling `autoAdvance` from off to on with a non-empty, idle queue starts playback
    immediately, not just on the next queue change.
  - A queued `songId` that no longer resolves in `SongIndex` (e.g. the library was
    rescanned and the file's gone) is dropped and skipped over, not stuck on forever.
  - **Verified against real mpv, not just a fake IPC server**: spawned actual mpv
    (`--vo=null --ao=null`, kept headless deliberately — see below) with two real 2-second
    synthetic audio files and drove the full orchestrator through it — auto-advance across
    both real end-of-file events, manual skip, and auto-advance-off correctly *not*
    advancing after natural completion. Every transition matched expectations exactly; see
    `plan.md`'s Phase 5 section for the full trace. This is the same `MpvClient`/
    `spawnMpv`/`PlaybackOrchestrator` code `server.js` uses, wired together directly
    rather than through the HTTP layer — not a separate reimplementation.
  - **Not verified in this session**: the actual visible/audible experience — production
    `startMpv()` spawns with `--fullscreen`, which takes over the display immediately on
    boot (even idle, before any song loads, because of `--force-window=yes`), so booting
    the real production server was deliberately left for the user to do themselves with
    their own display connected, rather than surprising them with a fullscreen window
    takeover during an assistant-run verification pass.
- **Playback controls** (`src/playback.js`, implemented): `PlaybackController` wraps an
  `MpvClient` and is the source of truth for current speed/key — mpv itself has no
  reliable getter for the rubberband filter's runtime pitch state. Two mechanisms,
  confirmed empirically against a real mpv+rubberband instance (see `plan.md` → Phase 3),
  not from documentation:
  - **Speed** (tempo): mpv's standard `speed` property. Pitch stays constant automatically
    because `audio-pitch-correction` (on by default) uses the already-loaded rubberband
    filter for it — no extra wiring needed for that part.
  - **Key** (pitch only, tempo unaffected): `af-command all pitch-scale <value>`, where
    `all` is required as the target — the filter's own name (e.g. `"rubberband"`) is *not*
    a valid label unless explicitly assigned via `--af=@label:rubberband`, and using it
    directly fails silently with "error running command". `semitonesToPitchScale()`
    converts the ±12-semitone UI range to the multiplicative scale rubberband expects.
  REST: `GET /api/playback`, `POST /api/playback/speed` `{speed}`, `POST /api/playback/key`
  `{semitones}` (400 on out-of-range input, 503 if mpv isn't connected). Changes broadcast
  over WebSocket as `{type:'playback', speed, keySemitones}`, same pattern as queue
  changes.
- **Song index** (`src/songIndex.js`, implemented): boot-time recursive scan of
  `$MEDIA_DIR` for mkv/mp4/m4a, filename parsing (`"Artist - Title.ext"`, requiring
  whitespace around the hyphen so a name like "a-ha" or "Blink-182" isn't split on its own
  internal hyphen; strips a trailing `"(Karaoke Version)"`/`"(Караоке)"`-style marker)
  takes priority over `ffprobe` tags, which are only a last-resort fallback. Probes run
  with limited concurrency (default 8), not sequentially. Song ids are a hash of the path
  *relative to* `MEDIA_DIR`, so they stay stable if the media folder moves (e.g. a USB
  drive remounting under a different letter/path) as long as its internal structure
  doesn't change. Search is `GET /api/songs?q=...` (Fuse.js, empty query returns
  everything); `GET /api/songs/:id` looks up one song. `$MEDIA_DIR` is a stopgap for the
  still-open "media folder location" question below — there's no frontend yet to drive a
  real first-run config step. `scanMediaFolder`'s `onProgress(done, total)` callback (used
  by `buildSongIndex()` in `server.js`, throttled to one log line per 10s) exists because a
  multi-minute scan with zero output in between is indistinguishable from a hang — a real
  user hit exactly this confusion pointing `MEDIA_DIR` at a ~8000-file drive and reported
  "nothing happens" after several minutes of legitimately-still-scanning silence.

  All of the above (filename-first precedence, hyphen-in-name handling, karaoke-suffix
  stripping, and probe concurrency) came from testing against the user's real ~8000-file
  library (Sing King, Kalinka Karaoke, MusisiKaraoke, karaoke.online), not synthetic data
  — see `plan.md` → Phase 2 for the specifics and numbers. Two things found there and
  *not* auto-fixed, worth knowing before touching this code again:
  - **Embedded tags are unreliable in this domain.** Providers that write title/artist
    tags at all (MusisiKaraoke, karaoke.online) put their own brand/channel name in
    ARTIST regardless of the actual performer, and a verbatim copy of the filename in
    TITLE. Don't reintroduce "prefer probed tags" as the default without new evidence.
  - **Filename artist/title ordering isn't consistent across providers.** Most use
    "Artist - Title"; MusisiKaraoke and karaoke.online use "Title - Artist". There's no
    reliable way to detect which convention a given file follows from the filename alone,
    so those two providers get artist/title swapped. Left as a known limitation rather
    than guessed at, because it doesn't break search (Fuse.js matches both fields) and a
    wrong per-provider heuristic risks being worse than an honest, consistent swap.
- **Admin auth** (`src/auth.js`, implemented): random 4-digit PIN generated at boot
  (`AdminAuth`), no real accounts. `POST /api/admin/login {pin}` issues an opaque
  in-memory token (`Authorization: Bearer <token>`); `GET /api/admin/session` (itself
  admin-gated) lets a phone check whether a token it already has (from `localStorage`)
  is still valid — tokens don't survive a server restart, only the process lifetime, same
  as the PIN itself. `POST /api/playback/speed`/`key`/`next` are unconditionally
  admin-gated. `DELETE /api/queue/:id` and `POST /api/queue/reorder` are only
  *conditionally* admin-gated — see Settings below, this changed after initial Phase 4
  delivery. `GET /api/queue`, `POST /api/queue` (add), and all of `/api/songs` stay open.
  No rate limiting on login attempts — deliberate, not an oversight: this is a courtesy
  gate for a private LAN/hotspot with people already in the room, not a defense against a
  real attacker (see `plan.md` → Phase 4 and its Explicitly Out of Scope section).
- **Settings** (`src/settings.js`, implemented): small `Settings` class, same
  EventEmitter-with-`change`-broadcast shape as `Queue`/`PlaybackController`. Two flags,
  both **default to the permissive/automatic option**: `restrictQueueControlsToAdmin`
  (`false` — open to everyone; added by explicit request after Phase 4 shipped
  reorder/remove as unconditionally admin-only, the ask was "open by default, admin
  opt-in to restrict," not the reverse) and `autoAdvance` (`true` — see the Playback
  orchestrator entry above). A single `update(partial)` method (PATCH semantics — merges
  only the given keys, validates all of them before applying any, rejects unknown keys)
  replaced the original one-setter-per-field design once a second field showed up; add any
  future setting to `DEFAULTS`/`VALIDATORS` in `src/settings.js` rather than growing more
  dedicated setter methods. `GET /api/settings` is public (every client needs the current
  values to decide what UI to show); `POST /api/settings` is admin-gated and passes
  `req.body` straight to `update()`. `requireAdminIfRestricted()` in `server.js` wraps
  `DELETE /api/queue/:id` and `POST /api/queue/reorder`, checking
  `settings.getState().restrictQueueControlsToAdmin` per request rather than gating
  unconditionally; `autoAdvance` has no route gating at all — `PlaybackOrchestrator` just
  reads it directly. Changes broadcast over WebSocket as `{type:'settings',
  restrictQueueControlsToAdmin, autoAdvance}`, sent as part of the initial four-message
  burst (`queue`, `playback`, `settings`, `nowPlaying`, in that order) on a new WS
  connection.
- **Scan cache** (`src/scanCache.js`, implemented): persists probed song metadata to
  `.cache/song-scan-cache.json` (gitignored, regenerated) so a rescan of the same files
  skips `ffprobe` entirely — measured **250x faster** on a 40-file real sample (1001ms →
  4ms) in this session. The cache key is deliberately `relativePath::size::mtimeMs` with
  **no `mediaDir` or absolute path in it** — that's what lets the same USB drive hit the
  cache even if it comes back under a different drive letter next time (the whole point,
  per the request that prompted this). Caches `null` probe results too, not just truthy
  ones — a file with no embedded tags is the majority case for this app's real libraries
  (see the Song index entry above), so skipping that case would defeat most of the
  benefit. `wrapProbeWithCache()` wraps the real probe function before it reaches
  `buildSongRecord()`; the directory walk itself is never skipped (needed to correctly
  detect added/removed files), only the expensive per-file probing.
- **QR code / host display** (`src/hostInfo.js`, `public/host.html`, implemented):
  `buildHostInfo()` resolves a LAN URL once at boot — tries the platform adapter's hotspot
  IP detection first, then falls back to scanning `os.networkInterfaces()` — and renders
  it as a QR code (`qrcode` package, data URL, no network call). `public/host.html` is a
  separate page (open it in a browser on the host machine, put that on the TV) showing
  the QR code and PIN large. `GET /api/admin/display-info` (intentionally public, not
  gated — it's the same info meant to be visible to the whole room) serves `{pin, url,
  qrDataUrl}` to it.

  The network-interface fallback needed two real fixes, both found by actually booting
  the server on this dev machine and reading the logged PIN/URL line, not by code review:
  a naive "first non-internal IPv4" pick returned a 169.254.x.x (link-local/APIPA)
  address from a Tailscale adapter — unreachable from any other device — and even after
  excluding link-local addresses, it then picked a WSL/Hyper-V `vEthernet` adapter over
  the real Wi-Fi adapter, purely because of `os.networkInterfaces()`'s object-key
  iteration order. Fixed by deprioritizing interface names matching
  `VIRTUAL_ADAPTER_NAME_PATTERN` (vEthernet, Hyper-V, WSL, Tailscale, VPN, Docker, etc.)
  rather than trusting scan order — see `src/hostInfo.js`. This is exactly the kind of
  dev-machine-specific network quirk that's easy to miss without booting the real thing;
  keep that habit for anything touching network interface enumeration.
- **Frontend** (`public/index.html`, `public/app.js`, `public/styles.css`, implemented):
  mobile-first single page, vanilla JS, no bundler/build step, served via
  `express.static`. Search tab (debounced `GET /api/songs?q=`, tap to add — a successful
  add also flashes the button to a green checkmark for ~1.5s via `flashAdded()`, on top
  of the toast, which is easy to miss) and Queue tab (live via WebSocket, remove buttons,
  Sortable.js-driven drag-and-drop reorder posting the new id order to `POST
  /api/queue/reorder` and refetching on a 409 conflict, speed/key sliders).

  A Now Playing card (above the playback controls, Queue tab) shows the current song's
  title/artist or a "Nothing playing" placeholder, driven by the `nowPlaying` WS messages
  from `PlaybackOrchestrator`; its Skip button is `.admin-only` (unconditionally, matching
  `POST /api/playback/next`'s own gating) and separately `disabled` whenever nothing's
  playing, regardless of admin status. The admin settings panel gained a second checkbox,
  `autoAdvance`, wired through the same generic `SETTINGS_CHECKBOXES` map in `app.js` as
  `restrictQueueControlsToAdmin` — add a future settings checkbox there rather than
  writing another one-off wiring block.

  Two distinct visibility conditions, driven by different state, easy to conflate:
  - `.admin-only` (CSS class + `body.is-admin`, driven purely by `state.isAdmin`) — the
    speed/key sliders, the Skip button, and the admin settings panel (`.admin-settings`).
    Always admin-only, unaffected by the setting below.
  - `.queue-controls-only` (CSS class + `body.queue-controls-visible`, driven by
    `queueControlsVisible()` = `state.isAdmin || !state.settings.restrictQueueControlsToAdmin`)
    — the drag handle and remove button on each queue item. Visible to everyone by
    default; an admin can restrict it via the settings-panel checkbox
    (`#restrict-queue-controls-checkbox`), which `POST`s to `/api/settings` and relies on
    the WS `'settings'` broadcast (not an optimistic local update) to actually change
    `state.settings` and re-render — keeps one source of truth. Both conditions use the
    same "stays in the DOM, CSS-hidden" approach (simpler than conditional templates)
    plus Sortable's own `disabled` option as a second layer for the drag case.

  The header's Admin button opens a PIN-entry modal (`#admin-modal`) wired to
  `src/auth.js`'s login flow; a successful login's token is cached in `localStorage` and
  re-checked against `GET /api/admin/session` on every page load (a stale token from a
  previous server run gets silently cleared, not surfaced as an error). A QR button
  (`#qr-toggle`) opens a modal (`#qr-modal`) fetching the same public
  `GET /api/admin/display-info` that `host.html` uses — added by explicit request so a
  phone in-hand doesn't need to navigate to a separate page to find the join code.

  A theme toggle (`#theme-toggle`) switches `<html data-theme>` between `light`/`dark`,
  persisted to `localStorage`; with nothing stored yet it follows
  `prefers-color-scheme` once, then always explicit after the first toggle — a plain
  two-state toggle, not a three-way light/dark/system picker, per what was asked for.
  `styles.css`'s custom properties are light-first at `:root`, with a
  `prefers-color-scheme: dark` media query (guarded `:not([data-theme="light"])`) and an
  explicit `[data-theme="dark"]` block providing the same dark values — the redundancy
  is deliberate (the explicit block must win over the media query once the user has
  toggled). Any new themed color needs both blocks kept in sync, not just one.

  `public/app.js` structures its pure helpers (`escapeHtml`, `formatSpeed`, `formatKey`,
  `songLabel`) to also load under `node:test` (checks `typeof document === 'undefined'`
  and exports via `module.exports` in that branch) — see `test/app.test.js`; that's the
  only part of the frontend with automated test coverage, since there's no DOM-testing
  library (jsdom etc.) in the project. Verified manually with Playwright (driven ad hoc
  from its global npx cache — see Commands above) at both desktop and iPhone-13 viewport
  sizes, in both themes, and across two isolated browser contexts to confirm a
  guest-session's WS-driven UI actually reacts to another (admin) session's settings
  change; screenshots aren't kept in the repo.
- **i18n** (`public/i18n.js`, implemented): English/German/Russian, added mid-Phase-3 by
  request. Same load-both-in-browser-and-node:test pattern as `app.js`; see
  `test/i18n.test.js`, which asserts all three locales carry the exact same key set — the
  actual failure mode of a hand-maintained translation table is a key added to one locale
  and forgotten in the others, not a syntax error, so that test is the one worth keeping
  green. Only static UI chrome is translated (labels, buttons, empty states, aria-labels,
  the connection-dot title) — dynamic error text from the server (validation messages,
  "mpv is not connected", etc.) stays in English; translating those properly would mean
  the API returning error codes instead of message strings, which wasn't worth doing in
  this pass. Locale picked via `<select id="lang-select">`, persisted to `localStorage`
  (per-viewer, not server state — correctly so, this is display preference, not shared
  queue/playback state), defaulting to the browser's language if it's one of the three,
  else English. `applyTranslations()` only updates static `[data-i18n*]` elements already
  in the DOM; anything with translated text baked into generated HTML (search/queue item
  aria-labels, the query-dependent search-empty message) must be re-rendered on language
  switch too — done via a `document.addEventListener('i18n:applied', ...)` hook in
  `app.js`'s `initLanguage()`. If you add a new user-facing string anywhere in the
  frontend, add its key to all three locale objects in `public/i18n.js` in the same pass,
  not just English — the key-set test will fail otherwise, which is the point.

## Build order matters

Phases are gated, not just sequential (full detail in `plan.md` → Build Phases):

- Phase 0 (Windows risk spikes: hotspot, mpv+rubberband availability, CPU load under
  simultaneous decode+pitch-shift) must be resolved or have a chosen fallback **before**
  Phase 1 shared-core work starts. A failed hotspot spike is what forces the "join
  existing WiFi" fallback.
- The platform adapter interface is defined in Phase 1, Windows-first.
- Linux (Phase 6) and macOS (Phase 7) adapters come after Windows is fully working end
  to end — don't assume a spike result (e.g. rubberband availability, hotspot behavior)
  transfers between OSes; each platform re-validates on real hardware.
- macOS has no programmatic hotspot API — this is a permanent platform limitation to
  design around (existing-network mode, or a documented manual Internet Sharing step),
  not something to defer indefinitely.

## Explicitly out of scope

No persistent accounts beyond the PIN scheme, no song-library editing UI (index is
read-only from the configured media folder), no internet-facing exposure (LAN/hotspot
only), no installer/packaging polish until the functional cross-platform core works.
