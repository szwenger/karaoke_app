# Karaoke App — Product Spec

*A self-hosted karaoke system for house parties. This document is a product-level
overview meant for sharing with people outside the codebase — for engineering detail,
see `plan.md` (design/decision log) and `CLAUDE.md` (implementation reference).*

## 1. One-liner

Turn any Windows laptop + TV into a full karaoke setup: guests join from their own
phones over WiFi, search a local song library, queue up songs, and — if given
permission — control playback. No app install, no accounts, no per-song setup.

## 2. The problem

Karaoke nights with a shared song library usually mean one of:
- a single person hunched over a laptop as DJ, fielding requests all night, or
- a commercial karaoke box/subscription service with a limited or paid song catalog, or
- physical discs/hardware that's a hassle to source and manage.

None of these let guests self-serve — browse, queue, and get realistic control (key,
speed) — from a device they already have in their pocket.

## 3. The solution

One machine (the "host") does three jobs at once: web server, media player, and
display driver to the TV. It indexes a folder of karaoke video files the host owns.
Guests connect their phones to the host's WiFi/hotspot, open a webapp (a browser tab
that installs like an app), search the library, and add songs to a shared, ordered
queue. The TV automatically plays through the queue; whoever's turn it is can be
skipped, and an admin (PIN-gated, not a real account system) can nudge the key/speed
of the currently playing song, reorder the queue, or change what's open to everyone
vs. admin-only.

If a requested song isn't in the library, guests can search YouTube and pull it in on
the spot (downloaded, tagged, and queued automatically).

## 4. Who it's for

- **The host**: owns the laptop, the TV, the song library, and the WiFi/hotspot.
  Wants a "start it once, mostly ignore it" experience.
- **Guests**: anyone at the party with a phone and no interest in installing
  anything. They scan a QR code once and they're in.
- **Casual admins**: the host, or someone the host hands the PIN to, who occasionally
  needs to skip a bad pick, reorder the queue, or nudge the pitch down for a rough
  singer.

## 5. How it works (user-facing flow)

1. **Host setup**: double-click a launcher. First run asks which folder the karaoke
   files live in. The server starts, and a browser window opens showing the "control
   center" — search, queue, and admin tools, meant for the host's own laptop.
2. **TV display**: a second window (mpv, the video player) opens fullscreen — this is
   the one to drag onto the TV/second monitor. When nothing's queued, it shows a
   generated idle screen with a QR code to join and (optionally) a second QR code to
   join the WiFi. The moment something's queued, it switches to playing it.
3. **Guests join**: connect to the host's WiFi/hotspot, scan the QR code (or type the
   printed URL), and land on a mobile-first webapp — no install, works like a native
   app if they choose to "Add to Home Screen."
4. **Search & queue**: guests search the library (fuzzy search — typos and partial
   matches work) and tap a result to add it to the shared queue. If nothing local
   matches, a "Search YouTube" option appears.
5. **Playback**: songs play in queue order automatically. A persistent "now playing"
   bar shows title/artist/art and (if allowed) play/pause/skip. Anyone can see who's
   up next.
6. **Admin**: entering the correct 4-digit PIN (regenerated every server start,
   visible only to the host) unlocks queue reordering (drag-and-drop), removing
   songs, key/speed adjustment on the current song, and a settings panel to decide
   which of those controls are open to everyone vs. admin-only.

## 6. Current feature set

**Search & queue**
- Fuzzy search across the local library (artist/title), instant results.
- Tap-to-add; server-authoritative FIFO queue shared live across every connected phone.
- Drag-and-drop reordering, remove-from-queue (open to everyone by default; an admin
  can restrict either to admin-only).
- Race-safe reordering — a concurrent add/remove from another phone can't silently
  scramble someone's drag-and-drop.

**Playback**
- Real video/audio playback on the host's TV via mpv, not a placeholder.
- Auto-advance through the queue (toggle-able), manual skip, play/pause.
- Live key (pitch) and speed (tempo) adjustment — independent controls, so a song can
  be slowed down without sounding chipmunked, or pitched down without changing pace.
- A generated idle screen (looping animated background, ambient audio, join QR +
  optional WiFi QR) whenever the queue's empty, instead of a blank screen.

**Access & permissions**
- No accounts. A random PIN each session gates admin actions.
- Fine-grained settings: queue controls, playback controls, and YouTube downloads can
  each independently be opened to everyone or restricted to admins.

**YouTube fallback**
- If a song isn't in the local library, search YouTube, preview results, confirm/edit
  the artist & title, and download it straight into the library — auto-tagged (via
  MusicBrainz, with a Yandex Music fallback for Russian/CIS titles) and auto-queued.
- Fully disable-able as a kill switch, independent of the admin-only restriction.

**Guest experience polish**
- Installable as a home-screen app (iOS/Android), full-screen, no browser chrome.
- Light/dark theme toggle, English/German/Russian UI.
- In-app QR modal so a phone in-hand doesn't need to walk over to the TV to find the
  join code.

## 7. What it deliberately doesn't do (non-goals)

- **No real accounts or authentication** — the PIN is a courtesy gate for people
  already in the room, not access control against a real attacker.
- **No song library management UI** — the library is read-only from the host's
  configured folder; adding/removing files (outside the YouTube fallback) is a
  filesystem operation, not an in-app feature.
- **No internet-facing exposure** — LAN/hotspot only, by design.
- **No offline mode** — the app is inherently live (WebSocket-driven shared state);
  there's nothing meaningful to cache for offline use.

## 8. Platform status

| Platform | Status |
|---|---|
| Windows | Fully working — hotspot, mpv playback, pitch-shift, full feature set. Real-hardware verification (TV, multiple phones, latency under load) still pending. |
| Linux | Implemented (Fedora/GNOME): launcher, tray icon, mpv playback and pitch-shift, hotspot detection (not creation). Real-hardware verification (TV, phones over hotspot, CPU load) still pending. |
| macOS | Not started. No OS API exists for programmatic hotspot creation — will need either "join an existing network" mode or a documented manual setup step. This is the main source of schedule/design risk for macOS. |

## 9. Where things stand

Everything through "make it actually work end-to-end on Windows" is built: song
indexing/search, the shared queue, real mpv playback with pitch/speed control, the
PIN/admin flow, QR-based joining, the YouTube fallback, and the installable webapp.

Still open, roughly in order of what's blocking a "ready to hand to a stranger"
release:
- **Real-hardware verification** — an actual party-scale test session (TV, several
  phones at once, concurrent queue changes) hasn't happened yet.
- **The host still needs a visible (if minimized) console window running** — no
  background-service or tray-icon experience exists yet.
- **Media folder selection** is a first-run folder picker today; still an open
  question whether that's the final UX.
- **The macOS adapter** hasn't been started.

## 10. Open questions worth brainstorming

These are genuinely undecided — good material for outside input:

1. **Should the server run invisibly** (background service, system tray icon) instead
   of a console window, even a minimized one? What's the simplest version of that
   worth building?
2. **Is a PIN-based "courtesy admin" model the right permission system**, or would
   people want something more structured (e.g. the host always being admin
   automatically, multiple admin levels, per-song veto power)?
3. **What should happen on macOS**, given there's no way to programmatically start a
   hotspot? Manual Internet Sharing instructions, requiring guests to join an
   existing home WiFi network, or something else?
4. **Is YouTube download the right "song missing" fallback**, or are there other
   sources worth supporting (other platforms, a way for guests to upload their own
   file)?
5. **What's missing from the guest experience** — song previews, favoriting/history,
   a "my songs" view, singer name attached to a queue entry, duet/multi-mic support?
6. **Is there appetite for this beyond a single house party** — bars, events,
   multi-room setups — and if so, what would break first at that scale (the
   single-process/no-database design, the in-memory-only state, the LAN-only
   networking)?

## 11. Further reading

- `README.md` — setup/installation instructions.
- `plan.md` — full design document: architecture decisions, phase-by-phase build log,
  and the reasoning behind each one.
- `CLAUDE.md` — terse technical reference (also used to brief AI coding assistants
  working on this codebase).
