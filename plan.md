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
- **mpv + rubberband spike (Windows):** confirm a Windows mpv build with librubberband
  is obtainable (check mpv Windows builds/`af=help` output). If unavailable, decide
  fallback (bundle a build, or use a separate rubberband/SoundTouch process).
- **CPU load spike:** 1080p decode + pitch-shift simultaneously on the Windows dev
  machine, check for dropped frames/glitches.
- **Gate:** don't proceed to Phase 1 until these are confirmed or a fallback is chosen
  — a failed hotspot spike is what triggers the "join existing WiFi" decision below.

### Phase 1 — Shared Backend Core
- Express + WebSocket server.
- mpv IPC wrapper (property get/set, reconnect handling).
- Queue data structure + broadcast-on-change logic, with race-safe add/reorder.
- Platform adapter interface defined, Windows implementation written first.

### Phase 2 — Song Index + Search
- Boot-time scan of the configured media folder, `ffprobe` metadata extraction.
- Fallback rules for inconsistently tagged/named files.
- Fuse.js search endpoint.

### Phase 3 — Frontend Webapp
- Mobile-first single page: search/browse, add-to-queue, queue view.
- Admin controls: reorder, key/speed.
- WebSocket client for live updates.

### Phase 4 — Admin/PIN Flow + QR Generation
- PIN generation and display, token issuance, QR code generation on boot.

### Phase 5 — Windows Integration Testing
- Real files, real TV via HDMI, multiple real phones joining the Windows-hosted
  hotspot (or existing network, depending on Phase 0 outcome).
- Latency check on key/speed changes; queue race testing with concurrent adds.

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
  from documentation.
- librubberband availability varies by OS packaging (Fedora had it; Windows/macOS
  builds unconfirmed as of this writing).
- Queue race conditions when multiple phones act concurrently — needs explicit
  server-side ordering logic.

## Open Questions (resolve before/during Phase 0)

1. **Hotspot strategy:** build native per-OS hotspot control, or require phones to
   join a WiFi network the host is already connected to? The latter is far less
   fragile and sidesteps all three OS-specific APIs, at the cost of requiring an
   existing network at the venue.
2. **mpv distribution:** bundle a known-good mpv binary per OS with the app, or
   require the user to have mpv installed and discoverable on PATH?
3. **Media folder location:** fixed path convention per OS, or a first-run config
   step where the user points the app at their media folder (USB drive, etc.)?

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
