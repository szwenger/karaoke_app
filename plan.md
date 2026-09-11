# Karaoke System — Project Plan (Cross-Platform, Windows-First)

## Overview

Self-hosted karaoke system. The host machine is the server, video engine, and display
driver (via HDMI to TV). Phones connect over local WiFi and use a mobile webapp (no app
install) to search a song library, join a FIFO queue, and — if granted admin rights —
reorder the queue and adjust playback key/speed live.

**Starting environment for this build:** Windows (fresh repo, built from scratch).
Song files (mkv/mp4/m4a) live on an external USB flash drive.

**Goal:** a shared core that runs unmodified on Windows, macOS, and Linux, with a thin
platform-specific adapter layer for the two things that are genuinely OS-specific:
hotspot creation and media playback.

## Why Cross-Platform Is Harder Than "Just Use Docker"

Docker only helps portability of the backend logic, which was never the hard part —
Node/Express is already cross-platform. The two genuinely OS-specific problems are:

1. **WiFi hotspot creation** — no unified API exists across OSes.
   - Windows: Mobile Hotspot API (WinRT) or legacy `netsh wlan hostednetwork`.
   - Linux: `nmcli` (scriptable, reliable).
   - macOS: **no supported programmatic path at all.** Internet Sharing is GUI-only;
     Apple provides no public API for it.
2. **Video/audio playback with pitch-shifting** — mpv needs direct host display/audio
   access. Docker on macOS runs in a Linux VM with no path to host GPU/display —
   containerizing the player is not viable on any platform, so it must run natively
   on each host regardless of packaging choice.

**Open decision to lock in before Phase 1** (see "Open Questions" below): whether to
build native hotspot support per-OS, or sidestep the problem by requiring phones to
join an existing WiFi network the host is already on. This changes the shape of the
platform adapter interface, so it should be settled early rather than retrofitted.

## Architecture

```
┌───────────────────────────────────────────────────┐
│ Host machine (Windows first, then Linux/macOS)     │
│                                                     │
│  ── shared core (OS-agnostic) ──────────────────   │
│  Node.js backend (Express + ws)                    │
│   ├─ song index (ffprobe scan of USB mount)        │
│   ├─ Fuse.js search                                │
│   ├─ queue state (FIFO, admin can reorder)         │
│   ├─ mpv JSON IPC client (--input-ipc-server)      │
│   └─ admin PIN / token auth                        │
│  Mobile webapp (search, queue, admin controls)     │
│  QR code generation                                │
│                                                     │
│  ── platform adapter layer (per-OS) ─────────────  │
│  platform/windows.js   platform/linux.js   platform/mac.js
│   ├─ hotspot start/stop (or "join existing WiFi" mode)
│   └─ mpv binary path / af=rubberband availability check
│                                                     │
│  mpv ──HDMI──> TV                                  │
│   └─ librubberband af filter (pitch shift)         │
└───────────────────────────────────────────────────┘
        │ WiFi (hotspot or existing network)
        ▼
  Phones (any number) → mobile webapp
   - browse/search songs
   - add to queue
   - admin phones: reorder queue, set key/speed
```

## Core Components (Shared, OS-Agnostic)

1. **Backend** — Node/Express + WebSocket. In-memory state (queue, connected clients,
   admin tokens). Broadcasts queue updates to all connected phones live.
2. **Song index** — scan the configured media folder at boot, `ffprobe` for metadata,
   fallback to filename parsing if tags are inconsistent. Fuse.js for fuzzy search.
3. **Queue** — server-authoritative FIFO array. Regular phones append; admin phones and
   the host can reorder (drag-and-drop client-side → new order pushed to server).
   Needs server-side locking/ordering so concurrent adds from multiple phones don't race.
4. **Admin auth** — random PIN generated at boot, shown on the TV/host screen. Phones
   enter the PIN once, get an admin token stored in `localStorage`, sent as a header on
   privileged requests. No real user accounts.
5. **QR code** — generated at boot (`qrcode` npm package), displayed next to the PIN,
   encodes the host's LAN/hotspot IP and port.
6. **Frontend webapp** — mobile-first single page: search/browse, add-to-queue, live
   queue view via WebSocket, admin view (reorder, key/speed sliders).

## Platform Adapter Interface

Define a small interface every platform module implements, so the shared core never
branches on OS directly:

```js
// platform/<os>.js
module.exports = {
  async startHotspotOrGetNetworkInfo() { /* returns { ip, ssid?, instructions? } */ },
  async stopHotspot() { /* no-op if using "existing network" mode */ },
  getMpvBinaryPath() { /* OS-specific mpv location or PATH lookup */ },
  async checkRubberbandSupport() { /* returns boolean, used at boot for a warning */ },
};
```

The backend calls this interface only — no `process.platform` checks scattered through
business logic.

## Build Phases

### Phase 0 — Risk Spikes (Windows-first, do before writing shared core)
- **Hotspot spike (Windows):** test Mobile Hotspot API / `netsh wlan hostednetwork`
  end-to-end — confirm multiple phones can join and reach the host IP.
  - **Result (2026-09-04): PASSED.** Legacy `netsh wlan hostednetwork` is unsupported
    by this machine's driver (Intel AX200 reports "Hosted network supported: No"), but
    the modern **Windows Mobile Hotspot** feature works: enabled via Settings, host got
    `192.168.137.1`, one phone joined and received `192.168.137.185`, ping succeeded
    4/4 (27–65ms RTT). Resolves Open Question 1 below — no "join existing WiFi"
    fallback needed on Windows. Not yet tested: a second simultaneous phone client.
- **mpv + rubberband spike (Windows):** confirm a Windows mpv build with librubberband
  is obtainable (check mpv Windows builds/`af=help` output). If unavailable, decide
  fallback (bundle a build, or use a separate rubberband/SoundTouch process).
  - **Result (2026-09-04): PASSED.** Installed the shinchiro Windows build (mpv
    v0.41.0) via `winget install shinchiro.mpv`, landing at
    `C:\Program Files\MPV Player\mpv.exe` (not on PATH by default — relevant for
    `getMpvBinaryPath()`). Build features list `rubberband` and `rubberband-3`; a live
    `af=rubberband` filter loaded cleanly against a test audio stream with no errors.
- **CPU load spike:** 1080p decode + pitch-shift simultaneously on the Windows dev
  machine, check for dropped frames/glitches.
  - **Result (2026-09-04): PASSED, proxy test.** No real song files available yet, so
    tested against a downloaded 4K AV1 file (heavier than expected real content: 4x the
    pixels of 1080p, and AV1 software decode costs more per pixel than the H.264/H.265
    expected in real mkv/mp4 rips). Software decode (`--hwdec=no`) + `af=rubberband`
    pitch-shift used ~5.3 of 16 logical cores (~33%) sustained over 27s real-time
    playback, zero dropped-frame log messages. Ran with `--vo=null --ao=null` (no real
    GPU render/compositing or audio device), so not a full production replica.
    **Still needs a final confirm** once real song files exist: a real 1080p H.264/H.265
    file with `--vo=gpu` to an actual display, eyeballing for visible stutter.
- **Gate:** don't proceed to Phase 1 until these are confirmed or a fallback is chosen
  — a failed hotspot spike is what triggers the "join existing WiFi" decision below.
  **All three spikes have passing results as of 2026-09-04 — gate cleared to start
  Phase 1**, with the CPU spike's final real-file confirmation as a follow-up rather
  than a blocker.

### Phase 1 — Shared Backend Core
- Express + WebSocket server.
- mpv IPC wrapper (property get/set, reconnect handling).
- Queue data structure + broadcast-on-change logic, with race-safe add/reorder.
- Platform adapter interface defined, Windows implementation written first.

### Phase 2 — Song Index + Search — DONE (2026-09-04)
- Boot-time scan of the configured media folder, `ffprobe` metadata extraction.
- Fallback rules for inconsistently tagged/named files.
- Fuse.js search endpoint.
- **Result:** implemented in `src/songIndex.js`, wired into `src/server.js` via
  `GET /api/songs` (search) and `GET /api/songs/:id`. Media folder is configured via a
  `MEDIA_DIR` env var for now — see Open Question 3 below, not fully resolved.
  - Small synthetic smoke test (real ffprobe, real small audio files with/without tags)
    caught a first bug: the filename-fallback regex split on *any* hyphen, so
    `a-ha - Take On Me.m4a` parsed as artist "a" / title "ha - Take On Me". Fixed by
    requiring whitespace around the separator hyphen; regression test added.
  - Once the real ~8000-file USB library (Sing King, Kalinka Karaoke, MusisiKaraoke,
    karaoke.online, mostly `.mkv`) was plugged in, ran the index against real data and
    found three more things a synthetic test wouldn't have surfaced:
    1. **Performance:** sequential `ffprobe` calls measured ~32 minutes for the full
       library on this USB drive (0.2-0.4s/file × 8077). Fixed with bounded concurrency
       (default 8; measured ~6.4x faster on a 60-file sample, ~5 min extrapolated for the
       full library — tried concurrency 24 too, no further gain, i.e. I/O-bound past 8).
    2. **Title noise:** ~97% of real filenames carry a trailing `"(Karaoke Version)"` /
       `"(Караоке)"`-style marker (confirmed across the sampled library, not a guess).
       Added stripping for it.
    3. **Tag reliability:** the two providers that embed title/artist tags at all
       (MusisiKaraoke, karaoke.online) write their own brand/channel name as ARTIST
       regardless of the real performer, and a verbatim copy of the filename as TITLE —
       actively worse than filename parsing. Flipped precedence so filename parsing wins
       over probed tags (previously the reverse), probed tags now only fill gaps when the
       filename itself doesn't parse into "A - B" shape.
  - **Known limitation, left unfixed:** filename artist/title ordering isn't consistent
    across providers — most use "Artist - Title", but MusisiKaraoke and karaoke.online use
    "Title - Artist". No reliable way to detect which convention a given file follows from
    the name alone, so those two providers get artist/title swapped (e.g. "24K Magic -
    Bruno Mars (Karaoke...)" → artist "24K Magic", title "Bruno Mars"). Not auto-fixed: a
    wrong per-provider heuristic risks being worse than a consistent, honest swap, and it
    doesn't break search since Fuse.js matches both fields. Revisit if/when a config step
    or per-folder override becomes worth building.

### Phase 3 — Frontend Webapp — DONE (2026-09-04)
- Mobile-first single page: search/browse, add-to-queue, queue view.
- Admin controls: reorder, key/speed.
- WebSocket client for live updates.
- **Result:** vanilla JS/HTML/CSS, no bundler, served via `express.static`
  (`public/index.html`, `public/app.js`, `public/styles.css`). Search tab (debounced
  search, tap to add) and Queue tab (live via WebSocket, remove, drag-and-drop reorder,
  speed/key sliders). No admin gating yet — Phase 4 adds that.
  - **Key/speed backend work needed first:** the plan only had "admin controls: reorder,
    key/speed" as a UI bullet, but no backend existed yet to actually change mpv's speed
    or pitch. Added `src/playback.js` + `POST /api/playback/speed` and
    `POST /api/playback/key`. The actual mpv+rubberband control mechanism was found by
    spawning a real mpv instance and probing it via IPC (see `src/mpv.js`'s `MpvClient`),
    not from documentation — my first guesses at the af-command syntax were wrong.
    Confirmed: `speed` is mpv's normal property (pitch stays constant automatically, since
    `audio-pitch-correction` uses the already-loaded rubberband filter for it); pitch-only
    change is `af-command all pitch-scale <value>` — the filter's own name is *not* a
    valid label unless explicitly assigned, only the special `all` target works
    out of the box.
  - **Drag-and-drop needed a real library, not hand-rolled touch code:** native HTML5
    drag-and-drop is unreliable on touch devices, which is the entire target audience
    here (phones). Added Sortable.js as a dependency, but since phones may be on a hotspot
    with **no internet access at all** (a core scenario per this plan), it can't be loaded
    from a CDN — `scripts/copy-vendor.js` (run via `postinstall`) copies its UMD build from
    `node_modules` into `public/vendor/`, gitignored and regenerated on `npm install`.
  - **Real bug: queue items showed a raw id hash, not a song title.** `Queue` only stores
    an opaque `songId` on purpose (`src/queue.js` doesn't know about songs) — the frontend
    needs the server to resolve it against the song index before responding. Added
    `enrichQueueSnapshot()` in `src/server.js`, applied to `GET /api/queue` and both the WS
    broadcast and initial-connect payloads. Caught by actually building and using the
    queue view, not by code review.
  - **Real bug: a CSS class defeated the `hidden` attribute.** `.badge { display:
    inline-block }` silently out-cascaded the browser's default `[hidden]{display:none}`
    (author CSS always beats user-agent CSS, regardless of source order or specificity),
    so the "Queue N" count badge stayed visible even when JS set `.hidden = true` on it.
    Caught by taking and looking at an actual screenshot (Playwright, driven ad hoc from
    its already-installed global npx cache — no new project dependency), not by running
    the test suite; nothing in `node:test` would have caught a purely visual bug like
    this. Fixed with an explicit `.badge[hidden] { display: none }` override.
  - **Manual verification:** no browser-automation tooling was a project dependency
    before this; Playwright was available globally already (with cached Chromium), so it
    was used directly rather than adding a new devDependency for a one-off verification
    pass. Verified: search → add → queue shows resolved title/artist, remove button, live
    WS broadcast on both add and remove, speed slider drag updates the live label,
    mpv-not-connected correctly surfaces as an inline error (no mpv process is spawned by
    this app yet, so this is the expected state without real hardware attached), zero
    console errors, both desktop and iPhone-13 viewport sizes. Not verified: literal touch
    drag-and-drop gesture simulation (Sortable.js is a mature, dedicated library for this;
    the reorder *endpoint* itself is covered by `node:test`).
  - **Mid-phase addition: i18n (English/German/Russian).** Requested after the core
    frontend was built and verified; added at that point rather than earlier so all UI
    strings existed already to translate in one pass. See `public/i18n.js` and the CLAUDE.md
    entry for details (key-set-parity test, `i18n:applied` re-render hook, what's
    deliberately left untranslated).

### Phase 4 — Admin/PIN Flow + QR Generation — DONE (2026-09-04)
- PIN generation and display, token issuance, QR code generation on boot.
- **Result:** `src/auth.js` (`AdminAuth`: 4-digit PIN, in-memory bearer tokens, an Express
  middleware), `src/hostInfo.js` (resolves a LAN URL + QR data URL once at boot), and
  `public/host.html` (a separate page — open on the host machine, put on the TV — showing
  the QR code and PIN large). Gated `DELETE /api/queue/:id`, `POST /api/queue/reorder`,
  `POST /api/playback/speed`, `POST /api/playback/key` behind the new
  `POST /api/admin/login {pin}` → `Authorization: Bearer <token>` flow; `GET
  /api/admin/session` lets a returning phone check a `localStorage`-cached token is still
  valid (tokens don't survive a server restart). `GET /api/admin/display-info` is
  deliberately public — it's exactly what's shown on the TV already. Main app
  (`public/index.html`/`app.js`) gained an Admin button + PIN modal in the header;
  admin-only controls (drag handle, remove button, speed/key sliders) are hidden for
  guests via a `body.is-admin` CSS class plus Sortable's own `disabled` option as a second
  layer.
  - **No rate limiting on PIN attempts, deliberately.** 4 digits (10,000 combinations)
    is trivially brute-forceable by a script with no limiter — acceptable here because
    only people already on the host's LAN/hotspot (i.e. already invited) can even reach
    the login endpoint, and this is a courtesy gate per the plan's "no real security
    requirement" framing, not a defense against a determined attacker. Revisit if that
    threat model ever changes (e.g. if this stops being LAN-only).
  - **DELETE was folded into admin, by inference.** The plan's Core Components section
    says "regular phones append; admin phones and the host can reorder" — remove/delete
    isn't mentioned either way. Treated it as admin-only anyway (same "modify someone
    else's queue entry" class of action as reorder), since letting any phone delete
    anyone's queued song seemed like an obvious griefing vector at a party. Worth
    reconsidering if that reading turns out wrong.
  - **Two real network-detection bugs, found by actually booting the server on this dev
    machine and reading the logged PIN/URL, not by code review or unit tests alone:**
    1. The network-interface fallback (used when the platform adapter doesn't already
       know the hotspot IP) picked a 169.254.x.x link-local/APIPA address from a
       Tailscale adapter — unreachable from any other device. Fixed by excluding
       169.254.0.0/16 outright.
    2. Even after that fix, it then picked a WSL/Hyper-V `vEthernet` adapter
       (172.30.80.1) over the real Wi-Fi adapter (192.168.0.5), purely because of
       `os.networkInterfaces()`'s object-key iteration order — nothing about the address
       itself was wrong. Fixed by deprioritizing interface names matching a
       virtual-adapter pattern (vEthernet, Hyper-V, WSL, Tailscale, VPN, Docker, etc.)
       rather than trusting scan order at all. Both fixes and regression tests are in
       `src/hostInfo.js` / `test/hostInfo.test.js`. This class of bug — multiple
       real+virtual adapters on one machine — is very easy to miss with mocked unit tests
       alone; it only showed up once the actual boot log was read on real hardware. Any
       future adapter/network code on this project should get the same real-boot check,
       not just unit tests with hand-picked fixtures.
  - **Manual verification:** Playwright again (see Phase 3), covering: host.html shows
    the correct PIN and a QR image; guest view has sliders disabled and no drag
    handle/remove button on a real queue item; wrong PIN shows an inline error without
    closing the modal; correct PIN unlocks, persists across a reload (session-check
    flow), and actually enables a real remove action end to end; logging out reverts to
    the guest view. Zero unexpected console errors (the one seen was the intentionally
    triggered wrong-PIN 401, same pattern as the mpv-503 case in Phase 3).

### Interim — first real double-click launch (2026-09-04)

Between Phase 4 and Phase 5: the user tried actually launching the app outside a CLI for
the first time (connecting an external display), which surfaced two real gaps no test
suite had caught, plus prompted a small deliverable neither Phase 1-4 covered:

- **`launch.bat` added** (repo root, Windows) — there was no non-CLI way to start this at
  all before. Prompts for and permanently saves `MEDIA_DIR` via `setx` on first run,
  starts the server in its own console window, polls until reachable, then opens both the
  main app and `/host.html` in the default browser. Caught and fixed a real quoting bug
  while writing it (nested quotes around the script's own path would've broken if it ever
  lived somewhere with spaces) before ever running it.
- **Pointed `MEDIA_DIR` at the full ~8000-file `D:\` drive and it looked hung.** It
  wasn't — `Song index: found 8077 song(s) in D:\` and `karaoke server listening...`
  both eventually printed — but the boot-time scan (Phase 2's ~5-minute estimate,
  confirmed accurate here) produces **zero console output** while it runs, which is
  genuinely indistinguishable from a hang. Fixed with a time-throttled (one line per 10s,
  not per-file) `onProgress` callback threaded through `scanMediaFolder` →
  `buildSongIndex()` in `server.js`. While diagnosing this live, a competing scan was
  accidentally started against the same drive to investigate — confirmed via per-process
  CPU-time tracking that it wasn't the cause and wasn't slowing down the user's real scan,
  then killed before it could interfere further.
- **The mpv reconnect loop floods the console.** With no mpv process auto-spawned yet
  (see mpv control in `CLAUDE.md`), every user before Phase 5 sees
  "mpv IPC disconnected, retrying..." at a fixed 2s interval — the user's own real log
  had dozens of these within a couple of minutes. Fixed with exponential backoff (2s → 4s
  → ... capped at 30s, resetting to 2s on a successful connect) in `src/mpv.js`.
- **A genuine Node.js testing pitfall found writing the backoff test:** `events.once()`
  implicitly races against an emitter's `'error'` event and rejects if it fires first,
  even with a separate `.on('error', ...)` listener already registered — crashed the test
  process outright (unhandled rejection, zero output) the first time this was written,
  reliably, in the "no server listening at all" scenario where every attempt legitimately
  errors. Documented in `CLAUDE.md`; fixed by polling a persistent listener's array
  instead of `once()` for events on emitters that also emit `'error'`.

Two leftover `node --test` processes from earlier in this session were also found still
running (from an unrelated earlier crash) while investigating the "hung" report and
cleaned up — unrelated to the app itself, a housekeeping note only.

### Interim — feedback from showing the frontend to a real second user (2026-09-04)

The user showed the Phase 3/4 frontend to their wife, which produced five concrete
requirements, plus one more added moments later. All implemented and tested (79 tests
passing) in the same pass:

1. **Better visible feedback when adding a song.** The toast alone was easy to miss.
   Added a transient green-checkmark flash on the "+" button itself
   (`flashAdded()` in `app.js`, ~1.5s), on top of the existing toast.
2. **Light/dark theme toggle.** `styles.css` previously only had dark values despite
   declaring `color-scheme: light dark` — the light half of that declaration was a lie
   until now. Added a real light palette, a `data-theme` attribute + toggle button, and
   `prefers-color-scheme` as the default before the first explicit toggle. See CLAUDE.md
   for the light-first/dark-override CSS structure and why both blocks must stay in sync.
3. **Queue reorder/remove open to everyone by default, admin can restrict.** Phase 4
   had shipped these as unconditionally admin-only — the ask was the opposite default
   with an admin opt-in, not a bug in Phase 4 so much as a real requirement that only
   surfaced once someone besides the primary user actually tried the app. Added
   `src/settings.js` (`Settings`, defaults `restrictQueueControlsToAdmin: false`),
   `GET`/`POST /api/settings`, and conditional gating (`requireAdminIfRestricted()`) in
   place of the previous unconditional `adminAuth.middleware()` on those two routes.
   Verified with two separate Playwright browser contexts — one acting as admin toggling
   the setting, a completely independent one (fresh, no admin token) confirming it lost
   both the UI controls *and* server-side access (401 on a direct API call) — not just
   that the admin's own page updated.
4. **Local cache for scanned libraries ("same flash drive reused").** `src/scanCache.js`
   — see CLAUDE.md for the key design (relative path + size + mtime, no mediaDir/absolute
   path, so a drive-letter change on replug still hits the cache) and the 250x measured
   speedup. This is what actually makes requirement 5 below sustainable — the first scan
   of a large library is still slow, but every subsequent one on the same files is now
   nearly instant.
5. **Startup console warning for long scan times**, to prevent the exact "nothing
   happens" confusion from the previous Interim section happening to someone else.
   `scanMediaFolder()` gained an `onFilesFound(total)` callback, fired once right after
   the (fast) directory walk completes and before any probing starts, so
   `buildSongIndex()` in `server.js` can print an upfront "found N files, this can take a
   while" line rather than only the periodic heartbeat added last time.
6. **QR code reachable from inside the app, not only the separate host.html page**
   (added as a follow-up message right after the other five). A QR button in the header
   opens a modal (`#qr-modal`) that fetches the same public `GET /api/admin/display-info`
   `host.html` already used — no new backend endpoint needed, `host.html` still exists
   unchanged for the dedicated TV display use case.

One real bug surfaced while testing #3, in the *test* infrastructure, not production
code: `test/server.test.js`'s `startServer()` helper passed `playback`/`settings`
straight through to both `createApp()` and `attachWebSocketServer()`, and when a test
didn't explicitly construct one, each call defaulted to its own separate instance — so a
settings change made through one was invisible to the other's WS broadcast listener,
and a test awaiting that broadcast hung forever with zero output. Production `main()`
was never affected (it always constructs and shares one instance correctly); see
CLAUDE.md's testing-gotchas section for the fix and why it's worth remembering for any
future stateful/broadcasting object added to `createApp`/`attachWebSocketServer`.

### Phase 5 — Windows Integration Testing — IN PROGRESS (started 2026-09-04)
- Real files, real TV via HDMI, multiple real phones joining the Windows-hosted
  hotspot (or existing network, depending on Phase 0 outcome).
- Latency check on key/speed changes; queue race testing with concurrent adds.

**Gap found opening this phase, addressed first:** none of Phases 1-4 ever made mpv
actually play anything. Phase 1 built only an IPC *client* (`src/mpv.js`) that connects to
a pipe — nothing spawned mpv or loaded a file into it, and nothing decided what should
play next. Without that, there was nothing for a real TV to show, so "Phase 5" would have
been untestable as originally scoped. Confirmed with the user before proceeding (two
decisions: build the playback wiring now, and auto-advance defaults on but is admin-
toggleable) rather than assume, since the exact behavior (auto-play vs. manual, whether
removing the currently-playing item does something special) is real product design with
real consequences for a live test session, not an implementation detail.

**Result — playback wiring, done:**
- `src/mpvProcess.js`: actually spawns mpv (`spawnMpv()`/`buildMpvArgs()`) with
  `--idle=yes --force-window=yes --fullscreen --af=rubberband`; `server.js`'s `startMpv()`
  calls this before connecting `MpvClient`, and also finally wires up
  `platform.checkRubberbandSupport()` at boot (implemented in Phase 1's adapter, never
  actually called anywhere until now) to warn if it's missing.
- `src/playbackOrchestrator.js` (`PlaybackOrchestrator`): dequeues the first `Queue` item,
  resolves it via `SongIndex`, sends `loadfile` over mpv IPC, and watches mpv's
  `end-file` event to advance again. A playing song is *removed* from the queue (tracked
  separately as `nowPlaying`), not left in place — the queue means "waiting", not
  "waiting or playing". Auto-advance (`settings.autoAdvance`, default on) governs whether
  a queue-empty-to-non-empty transition or a natural song-end triggers the next song
  automatically; an explicit admin skip (`POST /api/playback/next`) works either way and
  is unconditionally admin-gated (not tied to `restrictQueueControlsToAdmin` — skipping
  wasn't part of that request). See CLAUDE.md for the exact trigger logic
  (`#skipRequested` flag, single `end-file` handler for both natural and manual
  advancement) and the "song no longer in the index" dead-queue-entry handling.
- Frontend: a Now Playing card (title/artist or "Nothing playing"), an admin-only Skip
  button, and a second admin-settings checkbox for auto-advance.
- 98 tests passing, including a real spawned-mpv, real-IPC-event orchestrator test (not
  just a fake IPC server) — see below.

**Real verification — against actual spawned mpv, not a fake IPC server:** two real
2-second synthetic audio files, real mpv spawned headless (`--vo=null --ao=null`, so no
window/audio during the test — see below on why full production spawning was left to the
user), driven through the actual `MpvClient`/`spawnMpv`/`PlaybackOrchestrator` code
`server.js` uses (not a separate reimplementation). Every transition matched exactly:
  - Auto-advance: queueing both songs auto-loaded the first; it played the full 2s, its
    real `end-file` event fired, the orchestrator auto-loaded the second; that one also
    completed and correctly left the queue empty and `nowPlaying` null.
  - Manual skip (`next()`): stopped the currently-playing song, correctly went idle with
    an empty queue behind it.
  - Auto-advance off: queueing a song did *not* auto-start it; an explicit `next()` did
    start it; when that song naturally ended, it correctly did *not* auto-advance,
    confirming the setting actually gates natural completion, not just the initial
    queue-empty trigger.

**Deliberately not done in this session: booting the real production server with a real
window.** `startMpv()`'s defaults include `--fullscreen`, which takes over the display
immediately at boot — even before any song loads, because `--force-window=yes` opens a
window in idle mode too. Actually seeing that (on a TV via HDMI, which is the whole point
of this phase) needs the user's own hardware and their own decision to trigger a
full-screen takeover of a display, not an assistant-run verification pass surprising them
with one. `npm start` / `launch.bat` are ready for that whenever the user connects a
display and runs it themselves.

**Still to do in this phase:** the actual real-TV/real-phone/real-hotspot session
(user-driven, needs physical hardware), latency measurement on key/speed changes with
real audio playing, and concurrent-add queue race testing under real multi-phone load.

### Interim — `launch.bat` instant-close bug, found on the user's real first launch (2026-09-05)
The user's actual first double-click of `launch.bat` closed the window instantly instead
of prompting for `MEDIA_DIR`. Root cause, confirmed by reproducing the exact failure
against a real `cmd.exe` (not guessed from reading the script):
- The user typed a path ending in a backslash (`D:\` — which the script's own example
  text suggested: `"e.g. D:\ or D:\Sing King"`).
- `setx MEDIA_DIR "!MEDIA_DIR!" >nul` expanded to `setx MEDIA_DIR "D:\" >nul`. Windows'
  argument parsing treats a backslash immediately before a closing quote as *escaping*
  that quote, so the trailing `\"` became a literal `"` embedded in the persisted value
  instead of closing the string — confirmed directly via
  `[Environment]::GetEnvironmentVariable("MEDIA_DIR","User")`, which showed `D:"` (a
  literal embedded quote character), not `D:\`.
- Every later launch then hit `if "%MEDIA_DIR%"=="" (` with that corrupted value, which
  breaks cmd's parser outright (`"=="" ( was unexpected at this time.`) — a parse-time
  error, not a runtime one, so it happens before any `pause` can be reached and the
  window just vanishes. This is the real mechanism behind the trailing-backslash batch
  pitfall — it doesn't corrupt the `if` comparison directly (a trailing backslash inside
  `"%VAR%"` compares fine), it corrupts the value at the `setx` step, and *that*
  corrupted value is what breaks later parsing.
- Separately (and independently of the above), the original prompt text itself —
  `"Enter the path ... (e.g. D:\ or D:\Sing King): "` — had unbalanced parens relative to
  its position inside a nested `if (...)` block on some inputs; removed for safety even
  though the quote-corruption above turned out to be the actual reproducible cause.

**Fix:** `if not defined MEDIA_DIR` replaces the quoted `""`-comparison entirely (immune
to whatever garbage might already be stored, since it doesn't do string comparison on the
value at all); a trailing backslash is stripped from the typed input *before* it ever
reaches the `setx` line, with a bare drive letter (`D:`) re-normalized to `D:/` (forward
slash — Windows and Node both accept it, and it can never trigger the quote-escaping
problem the way a trailing backslash can). Also cleared the user's already-corrupted
persisted `MEDIA_DIR` (`[Environment]::SetEnvironmentVariable("MEDIA_DIR", $null,
"User")`) so the fixed script has a clean first run. Verified by reproducing the original
crash against real `cmd.exe` first (not just reasoning about the script), then confirming
the fixed script handles the exact same input (`D:\`) cleanly end-to-end, including what
a spawned child process (i.e. what `npm start` would actually inherit) sees for
`MEDIA_DIR` — not just what a same-process `echo` displays, since those can differ when a
variable inside a parenthesized block is modified via plain `set` and then displayed with
`%...%` (immediate) expansion instead of `!...!` (delayed).

### Interim — open playback controls, mini-player, idle display, 2-window launch (2026-09-05)

A feature round requested directly by the user, on top of the working Phase 5 build:
play/pause/skip open to everyone by default (admin-restrictable, mirroring
`restrictQueueControlsToAdmin`); a persistent Spotify-style bottom "now playing" bar with
an optional embedded-cover-art thumbnail; a calming animated idle background on the TV
display; cutting `launch.bat` down to two visible windows instead of three; and a WiFi-join
QR code alongside the existing app-join one on the idle display, with the admin PIN removed
from that display entirely (it now only appears in the control-center's own QR modal).

Two technical dead ends worth recording before implementation, both raised as clarifying
questions rather than assumed:
- **No single QR code can both join WiFi and open a URL.** A `WIFI:` QR payload only ever
  joins the network — no scanner behavior chains that into also opening a URL afterward.
  This is why the idle display shows two separate QR codes side by side instead of one.
- **Windows Mobile Hotspot's SSID/password have no clean scriptable read.** The IP is
  already detectable (`platform/windows.js`'s existing hotspot-IP detection), but the
  actual credentials would require an undocumented, version-fragile registry read. Chose a
  one-time manual `WIFI_SSID`/`WIFI_PASSWORD` prompt in `launch.bat` (same shape as the
  existing `MEDIA_DIR` prompt) over that risk.

A third finding, from verifying the new `launch.bat` WiFi prompt against real `cmd.exe`
(same discipline as the `MEDIA_DIR` fix above — reproduce against the real interpreter, not
just read the script): `if defined VAR` treats an **empty-but-set** variable as NOT
defined — confirmed with `set WIFI_SSID` showing `WIFI_SSID=` present in the environment
block while `if defined WIFI_SSID` still said "NOT DEFINED" in the same process. The
original design (persist a skipped answer as `WIFI_SSID=""` so `if not defined` skips
re-prompting next time) would have silently re-prompted on *every single future launch*
instead of just once — caught before shipping by testing the actual persisted-and-reloaded
behavior, not just the happy path. Fixed with a separate `WIFI_SETUP_DONE` marker variable
(always set to a non-empty `"1"` regardless of whether the user configured or skipped
WiFi), so the "have I already asked" check no longer depends on the empty-string edge case
at all.

A related, narrower finding from the same verification pass: `set /p` reading from
**redirected/piped** stdin only successfully captures input for the *first* `set /p` call
in a script — every subsequent `set /p` in the same script gets an empty result when input
is piped in for testing, confirmed by isolating it in a minimal two-`set /p` script. This
is a well-known cmd.exe limitation specific to piped/redirected input (not how a real user
typing at a real console behaves — each `set /p` there blocks on the console directly), but
it means the new SSID-then-password two-prompt flow could only be automated-verified for
its branching/skip logic and its first prompt, not fully end-to-end the way the
single-prompt `MEDIA_DIR` fix was. Worth knowing before adding more sequential prompts to
`launch.bat` in the future: if a later prompt inside the same script silently receives no
input during automated testing, this cmd.exe quirk is a likely first suspect, not a bug in
the script.

### Interim — real-usage bug fixes: key/pitch, tap-to-add, WiFi config, highlighted queue row (2026-09-06)

A round of fixes from the user actually testing the previous feature round live, not from
code review — several of these were real bugs code review alone would not have caught.

**Key/pitch change was completely broken; speed worked.** Reported directly ("Key doesn't
work, speed does"). Root-caused by actually measuring mpv's rendered audio output (a real
spawned mpv, a synthetic sine tone, frequency measured via ffmpeg + zero-crossing counting)
rather than trusting that the IPC command returned no error — "no error" turned out not to
mean "did something." Two dead ends before getting a trustworthy measurement, both worth
remembering for any future audio verification in this repo:
- An initial test used `--ao=pcm` to render to a file, assuming roughly real-time output.
  It isn't — mpv dumps a file-backed `pcm` ao as fast as it can decode, with **no real-time
  pacing at all** (a 12-second test tone rendered in ~75ms). A property set 300ms-1s after
  `loadfile` in that setup lands long after the entire file has already been decoded and
  written, making any "did the runtime change take effect" test meaningless. Fixed by
  adding libavfilter's `arealtime` audio filter via `--af=rubberband,lavfi=[arealtime]`,
  which forces the decode to pace itself to real wall-clock time even with a `pcm` ao — a
  12-second file then correctly took ~12 real seconds, and mid-playback property changes
  could be tested meaningfully.
- A byte-alignment bug in the test harness itself (an odd starting byte offset when reading
  16-bit samples from the raw PCM buffer) produced pure noise misread as "the audio is
  corrupted", before being traced back to the harness, not mpv.

With real-time-paced measurement: `af-command all pitch-scale <value>` (the original
mechanism, "confirmed empirically" in the Phase 3 session) never changes the output
frequency, at any point in the file, in the installed mpv build (v0.41.0) — a dead command
that returns success and does nothing. `af-command <explicit-label> pitch-scale <value>`
(tried with `--af=@a:rubberband` and `af-command a ...`) instead returns an outright error,
which at least would have been noticed sooner. mpv's own `--pitch`/`pitch` property (a
plain multiplicative ratio, `0.01`-`100`, same shape `semitonesToPitchScale()` already
produces) **does** work — both as a startup option and set live via `set_property` mid
-playback, taking effect within about a second, and still correct with `--af=rubberband`
present in the chain. `src/playback.js`'s `setKey()` now calls
`mpv.setProperty('pitch', pitchScale)` instead of the old `af-command`. Lesson for next
time, generalized: for anything audio/video, "the command didn't error" is not evidence it
worked — verify by measuring the actual output.

**Smaller fixes from the same feedback round, no architecture questions involved:**
- **Tap-to-add.** Search results only added a song when the small "+" button itself was
  tapped — too fiddly on a phone per direct feedback. The whole `.song-item` row is now the
  tap target (button stays as a visual affordance); Queue tab's rows deliberately did *not*
  get the same treatment (a tap-to-remove queue row is a much worse accidental-tap outcome
  than a tap-to-add search row).
- **WiFi credentials moved from `launch.bat`'s `setx`-based prompt to a plain JSON file**
  (`config.local.json`, seeded from a checked-in `config.example.json`, read via the new
  `src/config.js`). Requested directly ("it's a hotspot so it's not that bad" re: plaintext)
  — also sidesteps both real cmd.exe quirks documented in the previous Interim section
  entirely, since there's no longer a multi-prompt `.bat` flow for this at all.
- **Now-playing bar hidden ⇒ highlighted queue row instead of just disappearing.** When
  `showNowPlayingBar` is off, the Queue tab now shows the current song as a distinct
  highlighted row at the top with its own play/pause/skip controls
  (`renderNowPlayingQueueRow()` in `app.js`) rather than the "now playing" concept vanishing
  from the UI entirely.
- **Emoji buttons replaced with inline SVG** for play/pause/skip specifically — reported as
  looking bad on iPhone (inconsistent emoji glyph rendering/sizing across platforms/fonts).
  `currentColor`-filled SVG paths, sized to match the old glyphs, no icon font/asset needed.
- **README.md was still just a title.** Replaced with an actual quick-start (prerequisites,
  `launch.bat` walkthrough, dev commands), pointing to `plan.md`/`CLAUDE.md` for depth.

Explicitly **not** done in this round, held for a later dedicated discussion per the user's
own request: reducing the mpv/browser window count below two. There's no way to render
mpv's video inside a browser page's DOM (no foreign-native-window embedding in a browser
sandbox, and piping mpv's output through a `<video>` tag would mean a real-time transcode
adding latency this app can't afford); realistic options are a borderless/precisely-docked
second window (a "looks integrated" hack, still two OS windows underneath) or a real
architecture change to Electron/Tauri (embedding mpv via `--wid`) — either is a bigger
decision than fits in this bug-fix round.

### Interim — collapsing the TV-side window pair: mpv shows its own idle/QR screen (2026-09-06)

Direct follow-up to the "reducing the mpv/browser window count below two" item explicitly
deferred at the end of the previous Interim section. Presented the two realistic options
(borderless-docked window vs. Electron/Tauri + `--wid`) plus a third actually-workable one —
make mpv itself the only TV-side window, since it's already spawned `--fullscreen`/
`--force-window=yes` at boot and already sits idle with nothing loaded. The user picked this
third option specifically to avoid this project's first bundler/packaging dependency, plus a
looping (not static) idle video, plus — raised mid-planning — soft ambient background audio
at roughly half volume so the idle screen isn't dead silent.

**Net result:** `public/host.html`/`host.css`/`host.js` are gone entirely. `src/idleScreen.js`
(new) generates a looping mp4 via one `ffmpeg` invocation — a dark background with 3 soft
blurred colored blobs drifting via time-varying `overlay` expressions (deliberately matching
`host.css`'s old `idle-drift` look, not a generic gradient — the user explicitly asked for
visual parity with what the browser version already looked like once a plainer first draft
was shown), the join QR code(s) (`QRCode.toFile`, not `toDataURL` — this needs real PNG files
on disk to composite, not data URLs), optional `drawtext` labels, and a quiet 3-tone ambient
pad (`amix` + `lowpass` + `tremolo` + `volume=0.5`). `PlaybackOrchestrator` loads this file
via `loadfile ... replace` whenever nothing's playing and swaps to the real song the instant
the queue has something, via the exact same mechanism it already used for real songs.
`launch.bat` now opens one browser window instead of two.

**Real bugs found only by actually running this against real mpv and real ffmpeg** — none of
these were caught by the fake-mpv unit tests, all three needed the "verify by measuring
actual output" habit this project already had from the key/pitch fix:

- **Windows fontfile + ffmpeg's filtergraph parser.** `drawtext=fontfile='C:/Windows/Fonts/segoeui.ttf'`
  fails outright ("No option name near...") even with the whole value single-quoted — a
  Windows drive-letter colon breaks the parser *inside* the quotes too, quoting alone isn't
  enough. Fixed by additionally backslash-escaping the colon itself
  (`fontfile='C\:/Windows/Fonts/segoeui.ttf'`) on top of quoting. Confirmed by generating an
  actual frame and looking at it — an earlier "it didn't error" run had silently fallen through
  to the no-drawtext fallback attempt instead, producing a real file with no visible text, which
  looked fine at a glance until the frame was actually inspected.
- **`loadfile`'s inline per-file-options argument doesn't work on this mpv build.**
  `loadfile <path> replace loop-file=inf` (a single options string as the 4th array element,
  per mpv's documented `loadfile` command shape) is rejected outright with "invalid parameter" —
  confirmed via a raw IPC round-trip against a real spawned mpv, not assumed from docs. Fixed by
  sending `set_property loop-file inf` as its own separate call right after a successful
  `loadfile`, which does work.
- **`loop-file` is player-wide and doesn't reset on `loadfile`, same as `pause`** (already
  documented for `pause` in the Playback orchestrator section above) — the idle screen's own
  `loop-file=inf` was still in effect once a real song loaded next, so real songs looped
  forever instead of ever reaching a natural `end-file`. Fixed the same way as the existing
  `pause` reset: an explicit `set_property loop-file no` right after a real song's `loadfile`
  succeeds.
- **A stale `end-file` for the *replaced* file gets misread as "the new one already ended."**
  mpv's own `loadfile ... replace` semantics stop whatever was previously loaded before
  switching, which fires a real `end-file` event (`reason: "stop"`) for the *old* entry — and
  since `#nowPlaying` had already been set to the *new* song before that stale event arrived
  (needed for an unrelated reentrancy fix, see below), the orchestrator briefly treated the
  brand-new song as having instantly ended, clearing `nowPlaying` and reloading the idle screen
  a moment after the real song had actually started. Only visible end-to-end against a real
  mpv (`fakeMpv()`'s synthetic `end-file` events in the test suite never modeled this). Fixed by
  tracking each `loadfile` response's `playlist_entry_id` and ignoring any `end-file` whose id
  doesn't match the one currently tracked — confirmed mpv includes `playlist_entry_id` on both
  the `loadfile` response and the `end-file` event on this build. Falls through unfiltered when
  that field is absent, so none of the existing fake-mpv tests (which never set it) needed
  rewriting for this.
- **A synchronous reentrancy bug, caught by the unit tests before it ever reached real mpv:**
  `Queue.remove()` emits its own synchronous `'change'`, which re-enters `#tryAdvance()` via the
  orchestrator's own queue listener. `#tryAdvance()` used to dequeue *before* setting
  `#nowPlaying`, so that reentrant call briefly saw an empty queue and a still-null
  `#nowPlaying` and spuriously (re)loaded the idle screen mid-transition, one call before the
  real song's own `loadfile`. Fixed by setting `#nowPlaying` (and clearing the
  idle-screen-showing flag) *before* dequeuing, not after.

Windows ffmpeg builds generally need an explicit `fontfile=` for `drawtext` (no fontconfig) —
this one small piece of platform-specific knowledge went into a new
`platform.getSystemFontPath()` adapter method (checked-list of real font paths, `null` if none
exist) rather than a `process.platform` branch inside `src/idleScreen.js`, per this repo's hard
rule about where OS-specific branches are allowed to live.

### Interim — live production testing: mpv respawn, single-display focus loss, real shutdown (2026-09-06)

Found by the user booting the actual production server with a real display attached (not the
headless test setup used earlier in Phase 5) and reporting three real bugs in sequence.

- **No content played at all on first real boot.** Root-caused to `orchestrator.initialize()`
  being wired only via `mpv.on('connect', ...)`, registered *after* `buildHostInfo()`/
  `buildIdleScreen()`'s own async work in `main()` — slow enough that mpv's IPC `'connect'`
  event had already fired and passed before the listener existed to hear it (EventEmitter
  never replays a past event to a late listener). Fixed by also calling
  `orchestrator.initialize()` unconditionally right after registering the listener — a safe
  no-op if mpv isn't connected yet, and the listener still covers every later reconnect.
- **With no second display attached, mpv's fullscreen window would minimize and then the
  process itself would exit a few seconds later** — reported once as "minimize behavior is a
  bug," then corrected by the user after watching a reproduction attempt: the actual trigger
  was losing window focus (clicking away), not the minimize action itself. Root-caused to
  Windows' "Fullscreen Optimizations" subsystem, a known trigger for GPU-accelerated app
  crashes on focus loss. Fixed via the `__COMPAT_LAYER=DISABLEDXMAXIMIZEDWINDOWEDMODE`
  environment variable on the spawned mpv process (the scriptable equivalent of the "Disable
  fullscreen optimizations" compatibility checkbox) — added through a new
  `platform.getMpvEnvOverrides()` adapter method (Windows-real, Linux/mac genuine no-ops),
  per this repo's hard rule that `process.platform`-adjacent knowledge only lives in
  `platform/*.js`. `src/mpvProcess.js`'s `spawnMpv()` now accepts `envOverrides` and merges
  them into the spawned child's environment.
- **Fixing the above (auto-respawning a crashed mpv process) introduced a new, worse bug: mpv
  could no longer be closed at all** — closing every browser/console window still left mpv
  respawning forever, since nothing distinguished "died unexpectedly, respawn it" from "the
  server is shutting down on purpose, don't." Fixed by having `startMpv()` return
  `{ mpv, stopMpv }` instead of a bare client — `stopMpv()` sets a `shuttingDown` flag first
  (so the exit handler skips respawning), sends a clean IPC `quit`, and force-kills after a 2s
  timeout if that doesn't land. `main()` wires `stopMpv()` into `process.on('SIGINT'/'SIGTERM'/
  'SIGHUP', ...)` — `SIGHUP` specifically because that's what Node delivers on Windows when the
  console window itself is closed (not just Ctrl+C), which is what "closing the window should
  actually shut everything down" needs to mean.
- **The idle screen stopped reloading after a respawn.** Root-caused to `PlaybackOrchestrator`
  state (`#idleScreenShowing`, `#nowPlaying`, `#currentEntryId`, etc.) staying stale from the
  dead mpv process across a respawn — nothing ever reset it. Fixed by resetting all of that
  state on the `MpvClient`'s own `'disconnect'` event, not just on the happy-path `'connect'`.
- Verifying `stopMpv()` actually worked hit a real tooling limitation, not a code bug: neither
  Git Bash/MinTTY nor this session's own shell tool provide a real attached Win32 console, so
  cross-process (and even self-directed) `process.kill(pid, 'SIGINT')` never reached Node's
  `process.on('SIGINT', ...)` handler when tested that way. Verified by calling `stopMpv()`
  directly in-process instead (bypassing OS signal delivery entirely), which did work —
  confirmed the mpv PID vanished immediately and stayed gone, respawn correctly suppressed.
- All 141 tests green after each fix; the full combination (env-override + auto-respawn +
  disconnect-state-reset + shutdown handling) was confirmed working live twice by the user
  directly, across two separate rounds of real-display testing.

### Interim — YouTube download fallback for songs missing from the library (2026-09-06)

Real gap found during the live testing above: searching for a song not in the local library
left nothing to do about it in-app. Implemented per an explicitly-approved plan (two access
control decisions made up front: downloads open-to-everyone by default but independently a
full kill switch *and* admin-restrictable; a confirm/edit step for Artist/Songname before an
automatic MusicBrainz lookup enriches embedded tags only, never overriding the confirmed
values or the actual filename). Full technical detail — exact functions, route shapes, CSS
gotchas — is in `CLAUDE.md`'s Architecture section (`src/youtube.js`, `src/musicbrainz.js`,
the Settings entry, and the Frontend entry's "YouTube search/download UI" paragraph); this
entry is the narrative/decisions record `CLAUDE.md` doesn't carry.

**What shipped:** `src/youtube.js` (yt-dlp search/download/tagging shelling, all
`execFile`-based and non-throwing per this repo's established convention),
`src/musicbrainz.js` (metadata enrichment lookup), two new `src/settings.js` flags, two new
`src/server.js` routes, and the full frontend flow (search button → results → confirm modal
→ download → toast → auto-queue), plus new/updated tests across `musicbrainz.test.js` (new),
`youtube.test.js` (new), `songIndex.test.js` (a `setSongs()` live-update test), `settings.test.js`,
and `server.test.js`.

**Real findings, not assumed from docs:**
- The user supplied their own long-standing yt-dlp format-selector recipe
  (`-ciw -f 137+bestaudio/248+bestaudio/247+bestaudio/136+bestaudio/best`) for this exact kind
  of karaoke library, used as-is instead of a generic `bestvideo+bestaudio/best` selector —
  deliberately trading "always literally the best" for "good enough, smaller files," matching
  what the rest of their existing library already looks like (explicit instruction: "please
  use the same flags if nothing speaks against this").
- Verified end-to-end against the *real* installed yt-dlp (2026.08.19, not on PATH on the dev
  machine — installed via `pip install -U yt-dlp` purely for this verification pass; needs to
  be reachable as bare `yt-dlp` on PATH for real use, now documented in the README
  prerequisites), the real MusicBrainz API (correct query/User-Agent, real response shape),
  and real ffmpeg (the remux-to-temp-then-rename tagging approach). yt-dlp's flat-playlist
  JSON search output was confirmed field-by-field empirically (`channel` vs `uploader`,
  `thumbnails[]` array with no singular `thumbnail` field) rather than trusted from docs.
- **A scary-looking `npm test` hang turned out to be a stale test assertion, not a deadlock.**
  Adding the two new settings keys without updating three pre-existing
  `assert.deepEqual(...)` calls against a full settings-state object in `test/server.test.js`
  made those assertions throw mid-test; two of the three were inside WebSocket-based tests
  whose own `ws.close()` cleanup sat *after* the now-throwing assertion, so it never ran. The
  leaked client/server socket pairs kept `node --test`'s process alive well past the test
  suite's actual completion (confirmed via `process._getActiveHandles()` — the suite itself
  finished in under a second; only process exit was hanging), which read exactly like a real
  deadlock or infinite loop until traced. Fixed by updating all three assertions; the "hang"
  disappeared entirely, no other change needed. Worth remembering next time a `node --test`
  run seems to hang right after adding a settings key: check for exactly this before assuming
  a real concurrency bug.
- Verified the whole frontend flow live with Playwright (driven ad hoc from its global npx
  cache, same as Phase 3's frontend verification) against a real Express server (fake
  yt-dlp/MusicBrainz/ffmpeg calls only, to keep the check fast and offline) — search → results
  → confirm-modal prefill from a real `"Artist - Title"` split → download → toast →
  auto-queued row visible in the Queue tab, plus both new settings actually gating the
  Download button and the search entry point live over a WS broadcast, no page reload needed.

### Interim — YouTube search UX fixes from real testing, plus two deferred asks (2026-09-08)

Real feedback from the user actually trying the feature above:

- **"The search youtube button is always shown"** and **"clicking on the current
  implementation didn't do anything."** Root-caused the second one first, since it explained
  why the first complaint mattered: `GET /api/youtube/search` returns `[]` both when yt-dlp
  genuinely finds nothing *and* when `yt-dlp` isn't installed at all (confirmed by actually
  hitting the real route with no `yt-dlp` on PATH in this dev shell — `{"results":[],
  "ytDlpAvailable":false}` after the fix, bare `[]` with zero signal before it) — a real user
  clicking the always-visible button with `yt-dlp` not yet installed (a brand-new prerequisite
  this same feature round added to the README) saw literally nothing happen, no error, no
  feedback. Fixed by changing the route's response to `{results, ytDlpAvailable}`
  (`checkYtDlpAvailable()` now also runs per-search, injectable via `youtubeDeps` like every
  other external call in this file) and having the frontend show a distinct "yt-dlp isn't
  installed on the host" message instead of the generic "No results" one when that flag is
  false — see `CLAUDE.md`'s YouTube-fallback entries for the exact shape.
- Combined both complaints into one redesign rather than two patches: replaced the
  permanently-visible "Search YouTube" button below the results list with a highlighted
  `.youtube-search-prompt` button nested *inside* the existing "No songs found" empty state
  (`#search-empty`) — it now only appears once local search has actually come up empty for a
  real query (>= 2 non-space characters, an explicit request), reads as "here's what to do
  next" instead of a permanent fixture, and solid-accent-filled ("highlighted... to emphasize
  actionability," verbatim) instead of the previous dashed-outline style. Hit the
  `[hidden]`-vs-own-`display` gotcha a second time in the same pass, giving `.empty-state`
  (shared by both the local and YouTube empty states) its own `display: flex` to stack the
  text above the new button — same fix pattern as every prior occurrence, `.empty-state[hidden]
  { display: none }`.
- Verified with Playwright against the real (not faked) `src/youtube.js`/`src/server.js`, with
  `yt-dlp` genuinely absent from this dev shell: prompt hidden at 0 and 1 non-space characters
  (including a spaces-only query), visible at 2+ with no local match, and clicking it shows the
  new "yt-dlp isn't installed" message rather than a silent no-op — exactly reproducing and
  then confirming the fix for the reported bug.

Two more items came up in the same feedback round, **deliberately not implemented yet** —
flagged here as explicit future work rather than acted on, per the user's own framing:

- **"I still don't like that a shell for the server has to be running."** `launch.bat` starts
  the server in a minimized (not hidden) console window by design (see the `launch.bat` entry
  above) — the user finds even that minimized window undesirable and asked to revisit it
  later, not now. Options to actually solve this properly (a real background/service process,
  a tray icon, `node-windows`-style service registration, or bundling as a hidden-window
  executable) haven't been evaluated yet.
- **Manual `MEDIA_DIR` entry.** Currently a typed path, persisted via `setx` on first
  `launch.bat` run (see above). The user wants a native folder-picker (Explorer dialog)
  instead, ideally surfaced right at `launch.bat` time, and asked for options/tradeoffs rather
  than a specific implementation — not done in this pass, pending that discussion.

### Interim — real user's "download failed" report exposes a logging gap; one more deferred ask (2026-09-08)

The user's wife tried the YouTube download feature and got a generic "download failed" toast
with no way for the user to tell why. Investigating turned up a real gap, not (as far as
could be shown) a fundamental break in the feature:

- **`downloadYoutubeVideo()` (`src/youtube.js`) discarded the actual yt-dlp error entirely** —
  `execFile(..., (err) => resolve(!err))` only ever kept a boolean, and the `POST
  /api/youtube/download` route (`src/server.js`) just turned a `false` into a bare `502
  {error: 'download failed'}` with nothing logged server-side either. So there was and is no
  log file, and even the console window `launch.bat` opens wouldn't have shown a reason —
  there was nothing to check. Fixed by having `downloadYoutubeVideo()` `console.error` the
  real `err.message` plus yt-dlp's `stderr` (where yt-dlp actually puts the human-readable
  failure reason — bot-check, region/age block, no matching format, disk error, etc.) on
  failure, still resolving a plain boolean so nothing else about the function's contract
  changes. This app still has no persisted log file anywhere — "logs" means whatever's
  printed to that console window, live, for the process's own lifetime; nothing is captured
  once the window's scrollback or the process itself is gone.
- **This fix doesn't apply to a server process already running** — Node caches required
  modules at startup, and the production server on this machine was already running (started
  via `launch.bat` earlier the same day) when this fix was made, so it's running the old
  discard-the-error code until it's restarted. Deliberately **not restarted** as part of this
  investigation/fix — same reasoning as never fullscreen-launching mpv unprompted (see the
  Playback orchestrator section of `CLAUDE.md`): this is the real, possibly-in-use production
  server, restarting it drops the live in-memory queue and rotates the admin PIN (see `src/
  auth.js` — PINs don't survive a restart), and that's a real-world disruption to just hand
  the user without asking first.
- **Verified the download recipe itself still works right now, on this machine, using the
  exact format-selector/merge command `src/youtube.js` builds** — ran it directly against
  yt-dlp (2026.08.19) with `--simulate` against a real, always-available public video; it
  resolved the intended `137+251` format pair with no bot-check or other error. This doesn't
  rule out what actually happened in the wife's specific attempt (a different, possibly
  restricted video; a transient bot-check that resolved by the time this was retested; some
  other video-specific issue) — without the restart above there's no way to get the real
  reason for *that* attempt — but it does rule out yt-dlp/ffmpeg/network being broken
  wholesale on this host at this point in time.

### Interim — real bug: stale queue row survives its song starting to play (2026-09-08)

Real report right after the download-logging fix above: "the queue was empty but the song was
still visible in the queue, clicking on x (delete) gave the toast 'not found'." Two things
found, one fixed as a direct symptom fix and one as the likely root cause:

- **`initQueue()`'s remove handler (`public/app.js`) never resynced on a failed delete.** A 404
  here always means the row is already stale (`Queue.remove()` returns `false` once the item's
  gone, e.g. because it already started playing and `PlaybackOrchestrator` dequeued it — see
  the Playback orchestrator section of `CLAUDE.md`) — but the handler just toasted the raw
  server error and left the dead row in place, so it would 404 again on every retry. Fixed to
  `refreshQueue()` after the toast, the same refetch-and-retry shape `onQueueReordered()` already
  uses for a 409 conflict.
- **Likely root cause: this app has no REST-based initial/resync load at all — `state.queue`,
  `state.settings`, `state.playback`, and `state.nowPlaying` are populated *only* from the WS
  connection's four-message burst** (`connectWebSocket()`'s `message` handler is the only place
  any of them are assigned, aside from `refreshQueue()`'s new call above). That's fine as long as
  the socket stays open and every broadcast arrives — but mobile browsers can suspend a
  backgrounded tab's JS/timers (screen locked, app switched away, which is exactly how this app
  gets used — a phone in someone's hand at a party) without ever delivering the socket's `close`
  event, so a broadcast that fires while backgrounded (like the `queue` update when a song
  starts playing) can be silently missed while the socket still *looks* connected once the tab
  comes back. Mitigated by forcing a fresh WebSocket connection (which re-triggers the full
  four-message burst) on `visibilitychange` → `visible`, via a new `initVisibilityResync()`;
  `activeWs` tracking added to `connectWebSocket()` so the old, superseded socket's own `close`
  handler can tell it's been replaced and skip scheduling a redundant second reconnect. Not
  independently reproduced against a real backgrounded mobile session in this pass — this is the
  best-fit explanation given the symptom and the code, not a confirmed root cause; the 404
  self-heal above fixes the actual symptom either way, for whoever hits it before the resync
  kicks in.

### Interim — idle-screen background rewritten as a prebaked headless-browser video (2026-09-08)

Resolves an item deferred in the previous session: the user's read was that `src/idleScreen.js`'s ffmpeg-lavfi blob background (`geq`/`gblur`/
per-frame `overlay` sine expressions) "doesn't look as good and [is] kinda bloated" next to
the earlier real `host.css` `.idle-blob`/`idle-drift` CSS animation (from the now-deleted
`public/host.html`, see the "collapsing the TV-side window pair" Interim section above) they
remembered being nicer. Asked which of three approaches to actually build it with — headless-
browser capture of the real CSS, a hand-ported Node-canvas re-implementation of the same
motion, or just tuning the existing ffmpeg filtergraph closer — the user picked headless-
browser capture, on the reasoning (confirmed correct, not just assumed) that only that option
guarantees the *actual* CSS blur/opacity/easing renders, not a hand-derived approximation of
them — the same "match the real prior look, don't settle for a simpler stand-in" principle
this repo already leaned on once building the *previous* version of this same feature (see
`CLAUDE.md`'s idle-screen entry).

**What changed:** `scripts/idle-background-source.html` is a faithful port of `host.css`'s
`.idle-blob`/`@keyframes idle-drift` rule (same sizes/positions/colors/delays/easing, ported
from viewport-relative `rem`/`%` units to fixed px at a 1920x1080 canvas since this renders
offscreen, not in an actual browser window). `scripts/bake-idle-background.js` — a one-off dev
tool, not run at `npm install` or app boot, same category as `scripts/generate-icons.ps1` —
drives that page through a real headless Chromium via Playwright (resolved from npx's global
cache, not added as a project dependency — see `CLAUDE.md`'s idle-screen entry for the
resolution logic and why), capturing all 660 frames (22s × 30fps) by setting every
`Animation.currentTime` explicitly via `document.getAnimations()` rather than recording
wall-clock video, then encodes them to `assets/idle-background.mp4` with one `ffmpeg`
call. That file is committed to the repo (like `public/icons/*.png`) and is now
`src/idleScreen.js`'s background input in `buildComposeArgs()` — QR/text overlay and the
ambient audio bed are unchanged, they just composite onto a decoded video input instead of a
synthesized `lavfi` color source now. `BLOB_COLORS`/`BLOB_SIZE`/`BLOB_BLUR_SIGMA`/
`BLOB_PERIODS_SECONDS`/`generateBlobs()`/`buildBlobArgs()` are gone entirely, along with the
`test/idleScreen.test.js` cases that exercised them (replaced with equivalent cases against
the new `backgroundVideoPath` param). `IDLE_DURATION_SECONDS` moved from 20 to 22 to match
the baked asset's own animation period exactly.

**Verified**, not just "ffmpeg didn't error" (the exact lesson `CLAUDE.md`'s idle-screen entry
already warns about from building the *previous* version of this same feature): captured and
visually inspected a raw frame from the baked `assets/idle-background.mp4` directly (real
anti-aliased soft blur, matching `host.css`'s look far more closely than the old `geq`/`gblur`
approximation could), then ran `buildIdleScreen()` against real `ffmpeg` end-to-end (not the
injected fake runner the unit tests use) and inspected a frame of the actual composited
output — background, both QR codes, and both text labels all rendered correctly together, on
the first (drawtext-enabled) attempt, no fallback needed. Full `npm test` suite (185 tests)
passes. **Not verified**: the loop actually running seamlessly in real mpv on a real display,
or the ambient audio bed — same "booting the real production server was left for the user to
do themselves" reasoning as Phase 5's own not-verified items, since this repo has no way to
watch/listen to a live TV output from here.

### Interim — installable PWA / "Add to Home Screen" (2026-09-08)

Requested after a brainstorm about making the phone webapp feel less like a browser tab —
added a `manifest.json` plus the iOS-specific meta tags Safari actually needs (iOS has never
adopted the standard `display: standalone` from the manifest alone; confirmed against current
Safari behavior, not assumed from possibly-stale docs), so "Add to Home Screen" now launches
full-screen with no browser chrome/URL bar, its own icon, and its own name, on both iOS and
Android. No service worker/offline caching added — this app is inherently live/online-only
(WebSocket-driven state, real-time playback control), so there's nothing meaningful to serve
offline, and a caching layer would risk showing stale UI against a live server.

- **Icon**: a simple white mic glyph (capsule head, "U" cradle, stem, base — the classic flat
  mic icon shape) on the app's `--accent` purple (`#7c5cff`, matching `public/styles.css`).
  `public/icons/icon.svg` is the hand-authored reference; the actual served PNGs
  (`icon-512.png`, `icon-192.png`, `apple-touch-icon.png` at 180×180, `favicon-32.png`) are
  rendered by `scripts/generate-icons.ps1` via .NET's `System.Drawing` (GDI+) directly, not
  by rasterizing the SVG — the ffmpeg build on this machine has no working SVG decoder
  (`Decoding requested, but no decoder found for: svg`, confirmed by actually trying it, not
  assumed), and this avoids adding any new npm dependency for a one-off static asset. Every
  shape in the glyph is a thick round-capped `Pen` line/arc (GDI+ round caps produce an exact
  capsule shape for free), so the whole icon is four `DrawLine`/`DrawArc` calls, real
  anti-aliasing included. Re-run the script if the design or accent color ever changes; the
  PNGs are committed as static assets, generated once, not regenerated at boot like
  `src/idleScreen.js`'s per-host video.
- **`public/manifest.json`**: `display: "standalone"`, `background_color`/`theme_color`
  matching the dark theme's `--bg`/`--accent`, and both `"any"` and `"maskable"` purpose
  entries reusing the same PNGs — the glyph's bounding box already sits well inside the
  maskable safe zone (roughly 19-21% margin on every side, checked against the actual
  coordinates), so no separate maskable-safe variant was needed.
- **`public/index.html`**: `<link rel="manifest">`, `apple-touch-icon`, a plain favicon, and
  the `apple-mobile-web-app-capable`/`-status-bar-style` (`black-translucent`)/`-title` trio
  Safari specifically needs. `black-translucent` draws the iOS status bar over the page
  instead of reserving space for it, so `viewport-fit=cover` was added to the viewport meta
  (required for `env(safe-area-inset-*)` to report anything other than 0) and
  `public/styles.css` grew `padding-top: max(1rem, env(safe-area-inset-top))` on
  `.app-header` and a matching `env(safe-area-inset-bottom)` addition to `.now-playing-bar`'s
  padding plus the two places that already reserved fixed space for it
  (`body.now-playing-bar-visible`'s padding and the toast's `bottom` offset) — otherwise the
  notch/status bar and home-indicator strip would sit on top of real content specifically in
  standalone mode, while being a harmless no-op (`env()` evaluates to 0) in a normal browser
  tab or on a non-notch device.
- **Verified against a real, briefly-started production server** (boot-scanned the real
  8078-file library first, per this app's normal startup — see the Song index section above)
  rather than assumed: `GET /manifest.json` → `200 application/json`, `GET
  /icons/apple-touch-icon.png` and `/icons/icon-512.png` → `200 image/png`, `GET /` still
  `200 text/html`. Not verified end-to-end on a real iPhone in this pass (no physical device
  available here) — the actual "Add to Home Screen" → standalone-launch → safe-area-padding
  behavior should be confirmed on a real iPhone before considering this fully done.
- **Known tooling gap hit while verifying**: this sandboxed environment can cleanly start a
  server for verification but has no reliable way to *stop* one afterward — `kill $PID` from
  the Bash tool doesn't deliver a real signal to a Windows node process (same limitation
  already documented in the mpv-process section above, confirmed again here), and the
  permission classifier separately blocks a `Stop-Process` call outright (both with and
  without `-Force`) as a risky action needing explicit user approval. The verification
  server and the mpv window it spawned were left running and handed to the user to close
  manually rather than worked around.

**Follow-up in the same session**: asked whether the QR code could auto-prompt an iPhone to
add-to-home-screen/install. It can't — no browser on any platform (iOS or Android) exposes an
API for a page to trigger its own install flow without a real user gesture on an in-page
control, and a QR scan is just "open this URL in Safari," no different from typing it; this
is a deliberate cross-platform security boundary, not an iOS-specific gap to work around.
Built the closest real substitute instead:

- **`#install-banner`** (`public/index.html`/`app.js`/`styles.css`): shown under the header
  once, unless already dismissed (`localStorage`, same per-viewer-convenience pattern as the
  theme/language preferences) or already running standalone
  (`navigator.standalone` / `matchMedia('(display-mode: standalone)')`). Two different bodies
  behind one markup block, chosen by `initInstallBanner()`'s user-agent sniff: **iOS** gets
  plain instructions only (Safari has no install API at all to hook into — text-only is the
  ceiling here); **Android/Chrome** gets a real **Install** button wired to the browser's own
  `beforeinstallprompt` event (captured via `preventDefault()` + stashing the event, fired only
  from the button's click handler — `deferredPrompt.prompt()` still needs that user gesture,
  same boundary as above, this is just the one path where the *browser* then shows its own
  genuine native install dialog rather than this app improvising instructions). `appinstalled`
  also dismisses the banner, so it doesn't linger for someone who already installed via the
  browser's own separate UI.
  - New i18n keys (`install.iosBannerText`, `install.androidBannerText`,
    `install.installButton`, `install.dismiss`) added to all three locales in the same pass —
    `test/i18n.test.js`'s key-parity check (see its `CLAUDE.md` entry) would otherwise catch a
    mismatch, so this was done immediately rather than left for a follow-up like some earlier
    features' post-hoc fixes.
- **Icon-matching follow-up, same conversation**: asked to match the browser tab's favicon to
  the new PWA icon. Already done as part of the manifest work above (`<link rel="icon"
  href="/icons/favicon-32.png">`, generated by the same script/design) — confirmed by actually
  viewing the rendered PNG rather than assuming. Started additionally hand-rolling a
  root-level `/favicon.ico` (some browsers/OS chrome request that path by convention
  regardless of the `<link>` tag) via a manually-built ICO container in
  `scripts/generate-icons.ps1`, but the user said to drop it mid-implementation ("forgt
  \[forget] the icon") once it was clear the existing favicon link already matched — reverted
  that script addition before running it, so no `favicon.ico` exists and none was committed.

### Interim — app-shell redesign requested: settings menu, account placeholder, Claude Design handoff (2026-09-11)

Requested by the project owner: make the guest webapp feel more "app-like," starting with
moving the inline admin-settings block (`.admin-settings` in the Queue tab) into a real
settings menu opened from a top-right header button, and adding a placeholder "Account"
affordance at the header's far-right edge (an avatar picker for a display name/avatar, no
real account system behind it yet — see `docs/feedback.md` section 1.6 for the full write-up
and how this connects to the existing "give guests a session identity" idea in 1.1). Recorded
as `docs/feedback.md` 1.6 rather than acted on immediately, since it's paired with a broader
"more organic" visual redesign the project owner is exploring separately via Claude Design —
implementing the new chrome ahead of that design would mean redoing it once real mockups come
back.

To unblock that exploration, produced a design-handoff prompt describing every UI element
`public/index.html`/`styles.css`/`app.js` currently render (header chrome, tab bar, search/
queue lists and their per-item controls, the persistent now-playing bar, every modal, the
install banner, empty/toast states) plus the current design tokens (light/dark CSS custom
properties, spacing/radius/type scale, `system-ui` font stack, inline-SVG icon set) and known
constraints (mobile-first single page with no bundler, i18n via `data-i18n` attributes across
three locales, several elements with conditional visibility driven by admin/settings state
that a new design must preserve, not just restyle). Delivered directly in that session's
response, not saved as a repo file — it's a one-time handoff for the project owner to paste
into a separate Claude Design conversation, not documentation this repo needs to keep in
sync. The resulting design is expected to come back for a follow-up implementation pass.

### Interim — "Warm Room" redesign implemented from the Claude Design canvas (2026-09-12)

The design exploration from the Interim entry above came back as a Claude Design canvas
project (imported via the `DesignSync` tool, which needed a one-time `/design-login`
authorization separate from this session's normal auth) offering two organic directions —
"Warm Room" (sand ground, separated cards, layered warm shadow, outlined icons) and "Velvet
Stage" (dark-first, one grouped list surface, glow-based depth, filled icons). Told to go
with Warm Room (1a). See `CLAUDE.md`'s Frontend section (the new "'Warm Room' visual redesign
+ app-shell restructure" entry) for the full implementation write-up — tokens/fonts, the
header/settings-sheet restructure, the tri-state Appearance control, the PIN-box UI, the
placeholder account/avatar picker, real per-row thumbnails, custom-filled range sliders, and
the new icon set — rather than duplicating it here.

Two things worth recording at the project-history level specifically:
- The design canvas itself only ever showed a handful of representative screens (Search,
  the admin PIN modal, Queue + now-playing, and a settings sheet with 3 of the app's actual 9
  settings controls shown as a representative sample, plus a caption noting "seven toggles...
  all live here now"). Everything not explicitly drawn — the remaining six settings controls'
  exact layout, the account/avatar picker screen (only the header's avatar *button* was
  drawn, not what tapping it opens), how "Scan to join" and the admin pill actually trigger
  their modals — was a judgment call made during implementation, following the same visual
  language (rows, pills, switches) the drawn screens established, not something to treat as
  a gap that needs going back to Claude Design to resolve.
- Verifying this safely on this dev machine took real care: see the new warning added to
  `CLAUDE.md`'s mpv process entry about a near-miss where a plain `node src/server.js`,
  run just to screenshot the *frontend*, spawned a real fullscreen `mpv.exe` on this
  machine's actual display (caught and killed immediately). The actual verification was
  redone safely against `createApp()`/`attachWebSocketServer()` directly (mirroring
  `test/server.test.js`'s own `startServer()` helper), which never touches `main()`/
  `startMpv()` at all — full automated suite (224 tests) plus a manual Playwright pass across
  light/dark × desktop/mobile with zero console errors.

### Phase 6 — Linux Adapter
- Port `platform/linux.js` using `nmcli` (known-working from prior Fedora work).
- Re-run the mpv/rubberband and CPU-load spikes on Linux — do not assume Windows
  results transfer.
- Integration test on Linux.

### Phase 7 — macOS Adapter
- Implement `platform/mac.js`. Given no programmatic hotspot API, expected to ship
  as either "existing WiFi network" mode or a documented manual Internet Sharing
  setup step, per the Phase 0 decision.
- Confirm mpv + rubberband availability on macOS (Homebrew build).
- Integration test on macOS.

## Known Risks

- macOS has no supported hotspot API — this is a hard platform limitation, not a
  bug to work around technically. Must be designed for, not deferred.
- WiFi chipset/driver support for AP+multi-client mode varies even within one OS —
  each platform's hotspot spike must be validated on real target hardware, not assumed
  from documentation. Windows single-client case confirmed 2026-09-04; multi-client
  still unverified.
- librubberband availability varies by OS packaging (Fedora had it; Windows confirmed
  2026-09-04 via the shinchiro build; macOS builds unconfirmed as of this writing).
- Queue race conditions when multiple phones act concurrently — needs explicit
  server-side ordering logic.

## Open Questions (resolve before/during Phase 0)

1. **Hotspot strategy:** build native per-OS hotspot control, or require phones to
   join a WiFi network the host is already connected to? The latter is far less
   fragile and sidesteps all three OS-specific APIs, at the cost of requiring an
   existing network at the venue.
   - **Resolved for Windows (2026-09-04):** native hotspot control, via the Windows
     Mobile Hotspot feature (not the legacy `netsh wlan hostednetwork`, which this
     hardware doesn't support). Confirmed working end-to-end with a real phone — see
     Phase 0 results above. Windows adapter's `startHotspotOrGetNetworkInfo()` should
     drive Mobile Hotspot rather than implement an "existing network" fallback.
     Linux/macOS remain open — macOS in particular still has no programmatic path and
     is expected to need the existing-network or manual-setup approach regardless.
2. **mpv distribution:** bundle a known-good mpv binary per OS with the app, or
   require the user to have mpv installed and discoverable on PATH?
3. **Media folder location:** fixed path convention per OS, or a first-run config
   step where the user points the app at their media folder (USB drive, etc.)?
   - **Stopgap (2026-09-04):** neither, yet — a `MEDIA_DIR` env var, purely because
     there's no frontend to drive a first-run config step until Phase 3. Still an open
     decision for the real UX; revisit once the frontend exists.

## Explicitly Out of Scope (for now)
- Persistent accounts/authentication beyond the PIN scheme.
- Song library editing UI (index is read-only, built from the configured media folder).
- Anything beyond LAN/hotspot use — no internet-facing exposure.
- Packaging/installer polish — focus on functional cross-platform core first.

## Estimated Effort (with heavy Claude Code usage, Windows-first)
- Phase 0 (Windows spikes): 2–4 hrs
- Phase 1 (shared backend + adapter interface): 3–5 hrs
- Phase 2 (song index/search): 1–2 hrs
- Phase 3 (frontend webapp): 3–5 hrs
- Phase 4 (admin/PIN/QR): ~1 hr
- Phase 5 (Windows integration testing): 2–4 hrs
- Phase 6 (Linux adapter + testing): 2–3 hrs (less than Phase 0/5 since backend/frontend already proven)
- Phase 7 (macOS adapter + testing): 2–4 hrs (more uncertain due to hotspot limitation)

**Total: ~16–28 hrs**, with macOS being the main source of schedule risk given the
hotspot constraint.
