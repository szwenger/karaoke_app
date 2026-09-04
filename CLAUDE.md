# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project status

Phases 1 (shared backend core) and 2 (song index + search) are done — see `plan.md` →
Build Phases for what's done and what's next. `plan.md` is the authoritative design doc —
read it in full before starting any implementation work; the summary below exists so you
don't have to re-read it on every task, but defer to `plan.md` itself if anything here
goes stale.

## Commands

- `npm install` — install dependencies (`express`, `ws`; no dev dependencies — tests use
  Node's built-in `node:test` runner).
- `npm start` — run the server (`src/server.js`), listens on `$PORT` or 3000. Set
  `$MEDIA_DIR` to a folder of mkv/mp4/m4a files to get a non-empty song index; without it
  the server still starts, just with an empty index (same graceful-degradation pattern as
  a missing mpv connection).
- `npm test` — run the whole test suite (`node --test`, auto-discovers `test/*.test.js`).
- `node --test test/queue.test.js` — run a single test file the same way.
- No linter/formatter configured yet.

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
  queue: [...] }`). REST surface: `GET/POST /api/queue`, `DELETE /api/queue/:id`, `POST
  /api/queue/reorder`. No auth on these routes yet — that's Phase 4.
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
- **Admin auth**: random PIN generated at boot and shown on the TV/host screen, no real
  accounts. Phones exchange the PIN once for an admin token kept in `localStorage`, sent
  as a header on privileged requests.
- **QR code**: generated at boot (`qrcode` package) alongside the PIN, encoding the
  host's LAN/hotspot IP and port.
- **Frontend**: mobile-first single page — search/browse, add-to-queue, live queue view
  over WebSocket, admin view (drag-and-drop reorder pushes new order to server, key/speed
  sliders).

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
