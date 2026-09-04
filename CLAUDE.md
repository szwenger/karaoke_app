# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project status

Phases 1 (shared backend core), 2 (song index + search), 3 (frontend webapp), and 4
(admin/PIN flow + QR generation) are done — see `plan.md` → Build Phases for what's done
and what's next. `plan.md` is the authoritative design doc — read it in full before
starting any implementation work; the summary below exists so you don't have to re-read
it on every task, but defer to `plan.md` itself if anything here goes stale.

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
  graceful-degradation pattern as a missing mpv connection).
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
  `getMpvIpcPath()` returns — get/set property, auto-reconnect with a fixed delay on
  disconnect, request/response correlated by `request_id`. Does not spawn the mpv process
  itself yet (that's a natural next step, not yet wired up); it just connects to an
  already-running mpv's `--input-ipc-server` socket and retries in the background if one
  isn't there.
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
  real first-run config step.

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
  as the PIN itself. Gated routes: `DELETE /api/queue/:id`, `POST /api/queue/reorder`,
  `POST /api/playback/speed`, `POST /api/playback/key`. `GET /api/queue`, `POST
  /api/queue` (add), and all of `/api/songs` stay open — the plan's split is "regular
  phones append; admin phones reorder queue, set key/speed" (delete was folded into
  admin too, by inference: it's the same "modify someone else's queue entry" class of
  action as reorder, not explicitly called out in `plan.md` either way). No rate limiting
  on login attempts — deliberate, not an oversight: this is a courtesy gate for a private
  LAN/hotspot with people already in the room, not a defense against a real attacker (see
  `plan.md` → Phase 4 and its Explicitly Out of Scope section).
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
  `express.static`. Search tab (debounced `GET /api/songs?q=`, tap to add) and Queue tab
  (live via WebSocket, remove buttons, Sortable.js-driven drag-and-drop reorder posting
  the new id order to `POST /api/queue/reorder` and refetching on a 409 conflict, speed/key
  sliders). Admin-only controls (drag handle, remove button, both sliders) are CSS-hidden
  for guests via a `body.is-admin` class toggle (`.admin-only` in `styles.css` — the
  elements stay in the DOM either way, simpler than conditional templates) plus
  Sortable's own `disabled` option as a second layer, both driven by `state.isAdmin` in
  `app.js`'s `updateAdminUI()`. The header's Admin button opens a PIN-entry modal
  (`#admin-modal`) wired to `src/auth.js`'s login flow; a successful login's token is
  cached in `localStorage` and re-checked against `GET /api/admin/session` on every page
  load (a stale token from a previous server run gets silently cleared, not surfaced as
  an error). `public/app.js` structures its pure helpers (`escapeHtml`,
  `formatSpeed`, `formatKey`, `songLabel`) to also load under `node:test` (checks
  `typeof document === 'undefined'` and exports via `module.exports` in that branch) —
  see `test/app.test.js`; that's the only part of the frontend with automated test
  coverage, since there's no DOM-testing library (jsdom etc.) in the project. Verified
  manually with Playwright (driven ad hoc from its global npx cache — see Commands above)
  at both desktop and iPhone-13 viewport sizes; screenshots aren't kept in the repo.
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
