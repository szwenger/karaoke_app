# Boot/scan splash window — design

Status: approved by user, ready for implementation plan.

## Intent

Three long-running host-only operations currently give the operator no live feedback:
booting `launch.bat` (song-index scan can take minutes on a fresh/uncached library, see
`docs/feedback.md` §9.3), and the two `tray.ps1` menu actions "Rescan library" and "Optimize
library (extract thumbnails)" (§9.4) — both of which block the tray's message loop on a
synchronous `Invoke-RestMethod` with zero progress shown (the exact situation that prompted
this feature: "I started an optimization scan, but I don't really know when it's finished").
Goal: a small, borderless, non-interactive (except Cancel) splash window — compact, centered
on the main screen, GIMP-splash-style, not a full-screen takeover — showing the current
phase and a progress bar, for all three operations, closing itself when the operation
finishes. Cancel stops the operation cleanly: for boot, that means aborting the whole launch;
for rescan/optimize, stopping without losing already-completed work.

## Why WinForms, not a Playwright/Chromium window

Two real options existed. **Playwright/Chromium** (already a dependency, see
`idleOverlay.js`) would give pixel-perfect reuse of `styles.css` at the cost of a cold
Chromium launch measured at ~5.5s elsewhere in this codebase (`idleOverlay.js`'s own
comment) — directly at odds with "should appear immediately after `launch.bat`". **WinForms**
(the same tech `tray.ps1` already uses) appears in about a second, and gets real style
fidelity a different way: the provided PNG is used directly as the window background (no
re-drawing), the label font is the actual `Unbounded.ttf` already in
`public/assets/fonts/` (loaded via `PrivateFontCollection`, not approximated), and the
progress-bar fill color is the app's actual accent hex pulled from `styles.css`. Chosen:
WinForms, one implementation reused for all three triggers.

## Component: `scripts/splash.ps1`

Standalone, reusable, invoked with:

- `-Title <string>` — phase-independent window title (not shown, borderless — used for
  logging only).
- `-StatusFile <path>` — JSON file to poll (see below).
- `-CancelFile <path>` — path to touch when Cancel is clicked.
- `-Mode Boot|Rescan|Optimize` — controls Cancel's behavior (see Cancellation below).
- `-NodePid <int>` — only required/used in `Boot` mode.

Window: borderless (`FormBorderStyle = None`), `TopMost = true`, no taskbar entry
(`ShowInTaskbar = false`), centered on the primary screen (`Screen.PrimaryScreen.Bounds`),
sized to a modest fixed box around the PNG's aspect ratio (not full-screen). Not draggable,
not resizable, not closable via any OS chrome (there is none) — the only interactive element
is the Cancel button. Background = the provided PNG. Progress bar: owner-drawn (native
`ProgressBar` can't be recolored without it), dark track, accent-purple fill. Phase label:
`Unbounded` font via `PrivateFontCollection.AddFontFile`, same hex/weight the app's own
headings use.

Polls `StatusFile` every 300ms:
```json
{ "phase": "Scanning library...", "done": 1234, "total": 5000, "finished": false, "error": null }
```
`finished: true` (regardless of `error`) makes the script close itself. No `total` (or
`total: 0`) renders an indeterminate/marquee bar instead of a determinate one, for phases
with no natural count (mpv start, web-server start).

## Progress delivery

One shared file, `%TEMP%\karaoke-scan-status.json` — same idiom this repo already uses for
cross-process visibility (`karaoke-tray.log`, `karaoke-server-std{out,err}.log`). Only one of
{boot, rescan, optimize} is ever active at a time in this single-server app, so one shared
path is enough; whichever operation is running owns writing it for its duration and sets
`finished: true` when done (success, error, or cancelled).

Cancel file: `%TEMP%\karaoke-scan-cancel.flag` — Cancel just touches (creates) it; the
running operation deletes it once it has honored the cancellation.

## Wiring per trigger

**Boot** (`launch.bat` → `tray.ps1`): `tray.ps1` spawns `splash.ps1 -Mode Boot` *before*
`Start-Process node`, passing the status/cancel file paths and (once known) the started
node PID. `src/server.js`'s `buildSongIndex()`/`main()` write phase updates to the status
file at each existing step it already has visibility into: song-index scan (reusing the
existing `onFilesFound`/`onProgress` callbacks, same 10s throttle), "Starting mpv...",
"Starting web server...". `tray.ps1`'s existing ready-poll loop (the one that already opens
the browser once `/` answers 200) deletes the splash / writes `finished: true` at that same
moment instead of a separate signal.

**Rescan / Optimize**: `Invoke-RescanLibrary`/`Invoke-OptimizeLibrary` in `tray.ps1` spawn
`splash.ps1 -Mode Rescan` / `-Mode Optimize` right before their existing
`Invoke-RestMethod` call. No query params needed — both routes read/write the same fixed
`%TEMP%\karaoke-scan-status.json` / `karaoke-scan-cancel.flag` paths Boot already uses (only
loopback/the tray ever calls these routes, and only one op runs at a time, per the
single-shared-file reasoning above). `POST /api/library/rescan` and `POST
/api/library/optimize` (`src/server.js:392`/`429`) write to the status file via their
existing `onProgress`/`mapWithConcurrency` progress callbacks instead of (in addition to)
`console.log`.

## Cancellation

- **Optimize**: already loss-free as-is — `ensureThumbnailExtracted()` writes each
  thumbnail to disk immediately per song, so stopping early just means fewer are done.
  `mapWithConcurrency` (`src/songIndex.js:180`) gets an optional `isCancelled` check the
  worker loop consults before starting each next item, so it stops cleanly instead of
  running to completion once cancelled — this one change benefits both Optimize and Rescan,
  since Rescan's `scanMediaFolder` also calls it.
- **Rescan**: needs one real behavior change — `scanCache` is currently only saved once,
  after the full scan resolves (`src/server.js:398`). It'll instead save periodically during
  the scan (piggybacking on the existing 10s progress-log throttle), so a cancelled rescan
  still keeps whatever files it already re-probed cached for next time. On cancel, the
  *song list* itself stays untouched — `songIndex.setSongs()`/`queue.pruneMissingSongs()` are
  only called on a full, uncancelled completion, never on a partial one. The route responds
  with `{cancelled: true, songCount: <old count>}` rather than the normal success body.
- **Boot**: cancelling mid-boot needs to work at *any* phase, not just during the scan step
  (mpv starting, idle-screen generation, etc. have no natural cancel-check point of their
  own) — so Boot-mode Cancel is a direct kill of the node process by PID (the same
  `PostMessage WM_CLOSE`-then-`Stop-Process` pattern `tray.ps1`'s existing `Invoke-Quit`
  already uses), not a cooperative flag check. After killing it, `splash.ps1` writes a
  `karaoke-boot-cancelled.flag` marker before exiting. `tray.ps1`'s poll-timer (the one that
  currently treats any unexpected exit as a crash and shows a "stopped unexpectedly" balloon)
  checks for that marker first and, if present, quits the tray cleanly with no error balloon
  instead — deletes the marker afterward.

## Settings gate

None. This is host/operator-only tooling (the tray, boot sequence) — no guest or
party-facing behavior changes, so it doesn't fall under this repo's usual
"most behavior is a `Settings` flag" convention (`CLAUDE.md`), the same way the tray icon
itself or `launch.bat`'s folder picker aren't gated. Flag if this assumption is wrong.

## Out of scope

- No progress UI inside the web control-center tab itself — this is a separate OS window,
  not a page.
- No changes to how `Invoke-RescanLibrary`/`Invoke-OptimizeLibrary` are triggered (still
  tray-menu only) — no new admin-panel button is being added by this feature.
- No retry/auto-resume of a cancelled rescan — the operator just triggers it again; the
  periodic cache saves are what make that fast.
