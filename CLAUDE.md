# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project status

Pre-implementation. The repository currently contains only `plan.md` (the project plan)
and this file — no source code, package.json, or build tooling exists yet. There are no
build/lint/test commands to run until scaffolding is created. When you start implementing,
update this file with the real commands (install, dev server, test, lint) as they're
established, and remove this section.

`plan.md` is the authoritative design doc — read it in full before starting any
implementation work. The summary below exists so you don't have to re-read it on every
task, but defer to `plan.md` itself if anything here goes stale.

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
  async checkRubberbandSupport() { /* returns boolean, used at boot for a warning */ },
};
```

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

## Intended architecture (once implemented)

- **Backend**: Node/Express + `ws`, in-memory state (no database). Server-authoritative
  FIFO queue; broadcasts queue updates to all connected phones on change. Concurrent adds
  from multiple phones need explicit server-side ordering — this is a known risk area, not
  incidental.
- **Song index**: boot-time scan of a configured media folder (mkv/mp4/m4a), `ffprobe`
  for metadata with filename-parsing fallback when tags are inconsistent, Fuse.js for
  fuzzy search.
- **mpv control**: JSON IPC via `--input-ipc-server` (property get/set, reconnect
  handling) — not spawning a new process per command.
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
