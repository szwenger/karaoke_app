# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project status

Phases 1 (shared backend core), 2 (song index + search), 3 (frontend webapp), and 4
(admin/PIN flow + QR generation) are done, plus a round of post-Phase-4 feature requests
(theme toggle, in-app QR modal, settings-gated queue controls, scan caching), and Phase 5
is in progress — its first and most load-bearing piece, actual mpv playback orchestration
(nothing played anything before this), is done, plus a YouTube-download fallback for songs
missing from the local library (`src/youtube.js`, `src/musicbrainz.js` — see the Architecture
section below) — see `plan.md` → Build Phases for what's done and what's next. `plan.md` is
the authoritative design doc — read it in full before starting any implementation work; the
summary below exists so you don't have to re-read it on every task, but defer to `plan.md`
itself if anything here goes stale.

## When a feature request doesn't say whether it's config-toggleable

Most guest/party-facing behavior in this app is gated by a `Settings` flag (see the
Settings entry under Architecture below) rather than shipped as unconditional — it's the
established convention, not the exception. If a feature request doesn't say whether the
new behavior should be toggleable (via `Settings`/the admin panel, via
`config.local.json`'s `defaultSettings`, or both), ask before building it as always-on —
don't silently default to either always-on or "add a toggle" on your own judgment.
(Explicit request, 2026-09-13.)

## Commands

- `npm install` — install dependencies (`express`, `ws`, `fuse.js`, `sortablejs`, `qrcode`,
  `playwright`, `pngjs`; no dev dependencies — tests use Node's built-in `node:test`
  runner). **`playwright` downloads a real Chromium binary on first install** (its own
  postinstall step, not something this repo's own `postinstall` script drives) — a real,
  meaningfully large (~150-300MB) footprint change from every other dependency here, added
  for the live idle-screen "up next" overlay (`src/idleOverlay.js`, see CLAUDE.md's
  idle-screen entry) rather than the old ad-hoc npx-cache-only usage described further down
  this section, which was for one-off dev-time asset baking only. `IdleOverlay.create()`
  never throws if the download didn't happen or failed — same graceful-degradation
  convention as every other optional external tool in this app (yt-dlp, ffmpeg,
  rubberband) — the idle screen just shows without the live panel on top of its still-baked
  background/QR. Also runs `postinstall`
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
- `launch.bat` (repo root, Windows) — double-click launcher for non-CLI use: on first run,
  opens a native Explorer-style folder dialog (WinForms `FolderBrowserDialog`, run via the
  Windows-builtin `powershell.exe -STA`, no new dependency) to pick `MEDIA_DIR`, persisted
  via `setx`; falls back to the old typed `set /p` prompt if the dialog is cancelled or
  PowerShell isn't reachable, so a cancel can't leave `MEDIA_DIR` stuck unset. Replaced a
  plain typed-path prompt by explicit request ("selectable via the usual explorer"). **Not
  verified end-to-end in the session that added it** — the sandboxed tool environment used
  to build it has no interactive window station for a modal WinForms dialog to render
  into/receive input from (`ShowDialog()` just blocks forever there, confirmed by
  deliberately testing it and having to force-kill the hung process); the batch-side
  capture/normalization logic around it *was* verified directly (stand-in output piped
  through the same `for /f` + trailing-backslash/bare-drive-letter normalization as
  before). If you touch this block again, get the user to confirm the dialog itself still
  opens/behaves on a real double-click — this class of GUI code can't be verified from
  here. Once setup is done, hands off to `scripts/launch-tray-hidden.vbs` (`start ""
  wscript.exe scripts\launch-tray-hidden.vbs`, detached so this batch window doesn't wait on
  it) and exits immediately — not run from `npm`/`node` directly itself; it's a convenience
  wrapper that ends by delegating to that script.

  **`scripts/launch-tray-hidden.vbs`** exists solely to launch `scripts/tray.ps1` with
  genuinely zero visible window — including no flash. The first version of this handoff
  called `powershell.exe -WindowStyle Hidden -File tray.ps1` directly from `launch.bat`;
  `-WindowStyle Hidden` does eventually hide the resulting window, but on this real dev
  machine it still produced a brief visible flash before the style took effect (a
  known quirk of `powershell.exe`'s own startup sequence, confirmed by a real user report,
  not by reading docs). `WScript.Shell.Run(cmd, 0, False)` — windowStyle `0` — is the
  standard, more reliable way to launch a process with truly no window at all, which is why
  this one extra `.vbs` hop exists rather than calling `powershell.exe` straight from the
  batch file.

  **`scripts/tray.ps1`** (added 2026-09-12, replacing an earlier version of this launcher
  that started the server in its own minimized-but-visible console window — by explicit
  request: "hide both cmd shells in the task bar icon" rather than leaving even a minimized
  window around) is a hidden PowerShell process (no window of its own, launched via the
  `.vbs` shim above) that hosts a single system-tray `NotifyIcon` for the rest of the
  session:
  - Starts `node src/server.js` directly (not through `npm start` — same effective command
    per `package.json`, one fewer process layer to reason about for the window-handle
    mechanism below), waits for it to answer `http://localhost:<port>/` (same polling loop
    `launch.bat` used to do itself), then opens the control-center browser tab. Both
    `PORT`/`MEDIA_DIR` reach it and the child `node` process via ordinary environment-block
    inheritance from `launch.bat`'s own `cmd.exe` — no explicit passing needed, since `start`
    forks are still inside that same environment at spawn time even under `setlocal`.
  - **A real, live-tested bug in the first version of this file, found by the user's very
    first real double-click, not caught by review**: that version started the server's
    console **visible**, intending to grab its window handle via .NET's
    `Process.MainWindowHandle` and then hide it immediately after — but `MainWindowHandle`
    silently stayed `IntPtr.Zero` forever for a plain console app (it looks for a top-level
    window owned by the *process's own thread*; a console window actually belongs to the
    console subsystem, not to the app merely attached to it), so the hide call never ran and
    the server's console just sat there fully visible, echoing every log line, indistinguishable
    from this feature not existing at all. **Fixed** by starting the server genuinely hidden
    from creation (`Start-Process -WindowStyle Hidden` — reliable with no flash for a plain
    console app, unlike `powershell.exe`'s own self-hosted case above) and finding its window
    handle a completely different way: `AttachConsole(pid)` + `GetConsoleWindow()` +
    `FreeConsole()` (a small inline P/Invoke helper class, same "no new dependency, native
    Windows API" convention as the folder-picker dialog above) — the standard, documented
    technique for reading an *arbitrary* process's console window handle, which doesn't
    depend on that window ever having been visible. **This exact sequence — hidden creation,
    handle discovery via `AttachConsole`, `ShowWindow` to reveal it, `PostMessage` `WM_CLOSE`
    to close it — was confirmed live in this session** against a real hidden `node.exe`
    process outside this file: it started with `IsWindowVisible` false, `AttachConsole`
    found a real non-null handle, `ShowWindow(SW_SHOW)` flipped `IsWindowVisible` to true,
    and posting `WM_CLOSE` both terminated the process *and* was confirmed to trigger a real
    `SIGHUP` handler registered in that test process first — the same signal
    `src/server.js`'s own shutdown handler listens for (see the mpv process entry below).
    The `ShowWindow`/`SetForegroundWindow` half of this (revealing the console) was later
    removed from `tray.ps1` entirely once "Show console" itself was replaced by a log-viewer
    window instead (see below) — `AttachConsole`/`GetConsoleWindow`/`FreeConsole`/
    `PostMessage WM_CLOSE` are still exactly as confirmed here and still used by `Invoke-Quit`,
    just no longer paired with a `ShowWindow` reveal anywhere in this file.
  - Right-click menu: **Open control center** (added by explicit request, "add a way to
    reopen the browser page if accidentally closed" — just re-runs the same
    `Start-Process "http://localhost:$Port/"` call the auto-open path already uses; also
    wired to the tray icon's double-click, which had no assigned action after the item
    below was removed), **Show admin PIN** (calls the existing public
    `GET /api/admin/display-info` over loopback and shows the `pin` field in a message box —
    no login needed, that route is intentionally ungated, see the Admin auth entry below),
    **Open config file** (opens `config.local.json`, seeding it from `config.example.json`
    first if a previous session hasn't already, in Notepad), and **Quit**. One `Timer` (see
    below) also auto-quits the tray itself if the server process ever dies on its own (crash,
    or someone closed its console directly) rather than leaving an icon controlling nothing.
  - **A console/log-viewing menu item was tried three times this same evening and removed
    again each time, and is now shelved rather than re-attempted blind** — real user testing
    kept surfacing a new failure mode after each fix:
    1. **"Show console"** (`ShowWindow`+`SetForegroundWindow` on the server's real console
       `hwnd`) — real complaint: revealing it showed an empty black box with no history
       (the stdout/stderr redirection fix above means that console's own screen buffer never
       receives anything anymore), and closing that window IS the server's real,
       shutdown-wired console (the same one `Invoke-Quit` deliberately posts `WM_CLOSE` to,
       see below), so a quick glance-and-close silently killed the whole app.
    2. **Replaced with "Show console output"**, a plain disposable WinForms window
       live-tailing the redirected log files instead (verified against a real decoy process:
       `FileShare.ReadWrite` correctly reads a file `Start-Process`'s redirection still has
       open for writing) — but a real test found it simply never appeared, "does nothing."
       Root-caused (from the live `%TEMP%\karaoke-tray.log`, not guesswork) to a real
       quit-time null-ref race — `Application.Exit()` closes the still-open viewer, nulling
       its textbox reference in `FormClosed` before an already-queued `Timer` tick fires
       against it — reproduced and fixed in isolation (closures over the local control plus
       an `IsDisposed` guard). Also added `$form.TopMost = $true`, theorizing the window was
       rendering behind mpv's own `--fullscreen` display.
    3. **Neither fix actually resolved it on a real launch** — the user reported the window
       still never appeared, with no error logged this time either. Given two real,
       independently-verified bugs (the race; the missing TopMost) still didn't add up to a
       working feature, and this specific class of bug (real Windows GUI z-order/focus
       behavior against a real fullscreen mpv window) can't be reproduced or debugged from
       this sandboxed environment, the whole menu item was removed rather than continuing to
       guess blind. **Follow-up left as a medium-priority backlog item** (see
       `docs/feedback.md`) — worth trying again behind an explicit opt-in debug mode rather
       than a plain menu item every user sees, and ideally verified live by the user at each
       step rather than shipped speculatively. `$ServerStdoutLog`/`$ServerStderrLog` (the
       actual redirected files, still written every launch — see the second-real-bug fix
       above) are unaffected by this removal; a user who needs to see them today just opens
       them by hand (e.g. in Notepad) rather than through an in-app viewer.
  - **Quit posts a real `WM_CLOSE` message to the server's own cached console `hwnd`**
    (falling back to `Stop-Process -Force` only if that doesn't finish within 8s) rather than
    just killing the process — this is deliberately the same mechanism a user manually
    closing that console window already triggered before this tray existed, which is what
    `src/server.js`'s `SIGHUP` handler turns into a clean `stopMpv()` + `server.close()`
    shutdown (see the mpv process entry below; live-confirmed to actually fire, see above).
    Force-killing outright would skip that path entirely and orphan mpv.
  - Still exactly the same **two** real *windows* by design as before this change — the
    control-center browser tab, and mpv's own fullscreen window (see below) — the server
    itself now has no window at all by default (tray-icon-only), rather than the earlier
    minimized-but-still-a-window compromise.
  - **Second and third real bugs, found across two more real launches after the
    `AttachConsole` fix above shipped — both now root-caused, fixed, and confirmed against
    real decoy processes in this same sandboxed session (not just theorized).** The first
    version of this section said the second bug's cause was unconfirmed; it no longer is —
    reading the actual evidence (`%TEMP%\karaoke-tray.log` from the user's own real failed
    launch, plus reproducing the mechanism directly) found both:
    1. **The tray icon didn't exist until *after* the readiness poll finished** (which could
       take up to 5 minutes) — the whole "start node → find its console handle → poll for
       HTTP readiness" sequence used to run synchronously, top to bottom, *before*
       `Application.Run()` was ever called, so neither the icon nor a responsive message loop
       existed yet during that whole window. Fixed by restructuring the entire post-start
       sequence around a single `System.Windows.Forms.Timer` (2s interval) that only starts
       ticking once `Application.Run()` begins — the icon itself is now created and made
       `Visible` immediately after starting node, so there's always something to right-click
       within well under a second of launch, not minutes later (or never, if the server never
       became reachable). This same timer's tick handler is now also what detects a post-boot
       crash (folding in what used to be a separate watchdog `Timer`) — one state machine for
       "still booting" / "just became ready" / "died at any point" instead of two separate
       mechanisms that only covered part of the timeline each.
    2. **The server process was actually *crashing* partway through boot, and there was no
       way to know it** — confirmed directly from a real user's `%TEMP%\karaoke-tray.log`:
       node started, then `HasExited` flipped true about 108 seconds later, with **zero**
       diagnostic information available, because the server was started fully hidden with no
       output redirection — its console (and everything ever printed to it, including
       whatever error killed it) simply ceased to exist the instant the process exited. Fixed
       by adding `-RedirectStandardOutput`/`-RedirectStandardError` to the `Start-Process`
       call, writing to `%TEMP%\karaoke-server-stdout.log`/`-stderr.log` (overwritten each
       launch) — these persist past the process exiting (open them by hand for now, e.g. in
       Notepad; see above — the in-app viewer that used to read them live was tried and
       removed). Confirmed working end to end against a real
       decoy Node process that deliberately throws after 3 seconds: the crash was detected via
       the shared timer within one tick, the tray auto-quit cleanly with a balloon naming the
       elapsed time and pointing at the stderr log, and the log file contained the real
       stack trace. One related quirk found and worked around while verifying this:
       `$serverProc.ExitCode` reads back **blank**, reliably and reproducibly, specifically
       *because* `-RedirectStandardOutput`/`-Error` were added (confirmed side by side: same
       process, same crash, exit code present and correct with no redirection, blank with it,
       regardless of `-WindowStyle`) — not worth chasing further, the tray message just omits
       the "(exit code N)" parenthetical when it isn't trustworthy rather than showing a
       misleading blank one.
    3. **The actual, root-cause explanation for the very first "server and mpv running fine,
       but no tray icon and no browser auto-open" report** (bug 2 above) — found by writing a
       real decoy HTTP server, confirming it answered `curl`/an ordinary interactive
       PowerShell session with a real 200 instantly, and then discovering the *exact same*
       `Invoke-WebRequest` call made from inside this hidden tray process threw, every single
       time: `"The handle is invalid" ... while getting console output buffer information"`.
       Root cause: `launch-tray-hidden.vbs`'s `WScript.Shell.Run(cmd, 0, False)` doesn't just
       hide this process's window, it gives it **no console at all** (unlike
       `Start-Process -WindowStyle Hidden` elsewhere in this file, which still allocates a
       hidden one) — and `Invoke-WebRequest`/`Invoke-RestMethod` render a progress bar via
       `Write-Progress` by default, which queries the console's output-buffer info to do so.
       With no console to query, that call throws, on every attempt, forever — and the
       readiness-poll loop's `catch {}` was empty, so this failure was completely silent: the
       real server could have been up and answering for the entire 5-minute poll window and
       the tray would never have noticed. Fixed with the standard, documented fix for exactly
       this class of error: `$ProgressPreference = 'SilentlyContinue'`, set once near the top
       of the file, before anything else runs — confirmed live: the identical decoy setup that
       reliably reproduced the failure started reporting `ready`/opening the browser within
       one 2-second tick once this one line was added, no other change needed. This is very
       likely what the *original* pre-`AttachConsole`-fix reports were hitting too, alongside
       whatever the visible-console bug was separately causing — a console-less
       `Invoke-WebRequest` call has never worked in this file, from the very first version.
  - **Also found the same evening, and unrelated to this file specifically**: with no tray
    icon to Quit from, the user had no way to stop `mpv`'s auto-respawn (see the mpv process
    entry below) short of Task Manager — a real gap in this feature's failure mode that's
    worth keeping in mind for any future change here: **a tray-only UI must have some
    fallback the user can reach even when the tray icon itself fails to appear.** Now
    meaningfully mitigated (not eliminated) by fix #1 above — the icon appears within under a
    second of launch rather than potentially minutes later or never — but still worth keeping
    in mind for any future change here.
  - **Verified this round, against real decoy processes launched through the exact same
    `wscript` → hidden `powershell.exe` → `Start-Process node -WindowStyle Hidden` chain
    `launch.bat` actually uses** (never the real `src/server.js` — see the mpv process entry's
    standing rule below): the icon appearing within under a second of launch and staying
    responsive; a simulated mid-boot crash being detected, logged with a real stack trace in
    the redirected stderr log, and balloon-reported within one tick; a real listening decoy
    HTTP server being detected as ready, its browser tab opened, and the "Running" balloon
    shown, all within one tick once the `$ProgressPreference` fix was in place. **Not
    re-verified this round** (unchanged from before, already confirmed live in an earlier
    session — see above): `AttachConsole`/`ShowWindow`/`PostMessage WM_CLOSE`→`SIGHUP`. What
    remains genuinely unverified is only a live end-to-end run of `launch.bat` itself against
    the real `src/server.js`/real mpv/a real media library — confirm the icon, its menu, the
    balloons, and the browser tab all behave as expected there before fully trusting this
    feature; if anything is still wrong, `%TEMP%\karaoke-tray.log` plus the two
    `%TEMP%\karaoke-server-std{out,err}.log` files should now make it diagnosable without
    another guessing round.

  Also seeds `config.local.json` from the checked-in `config.example.json` on first run if
  it doesn't exist yet (a plain `copy`, then a printed reminder) — that file optionally
  holds `wifiSsid`/`wifiPassword` for the idle/TV display's second, WiFi-join QR code (see
  `src/config.js`, and the QR/host-display entry below for why this is manual rather than
  autodetected). This replaced an earlier `WIFI_SSID`/`WIFI_PASSWORD` `setx`-based prompt
  block by explicit request ("it's a hotspot, editing a JSON file is fine") — that old block
  is also where two real, `cmd.exe`-verified quirks were found and are worth remembering for
  any *other* multi-prompt `.bat` work in this repo: `if defined VAR` treats an
  empty-but-set variable as NOT defined (confirmed: `set VAR` shows `VAR=` in the
  environment block, but `if defined VAR` still says not defined — this is why the old code
  needed a separate `WIFI_SETUP_DONE` marker rather than checking `WIFI_SSID` itself), and
  `set /p` reading from **redirected/piped** stdin (not a real interactive console) only
  successfully captures input for the *first* `set /p` in a script, every subsequent one
  getting an empty result (confirmed by isolating it in a minimal two-prompt script) — a
  well-known cmd.exe limitation specific to piped input, not a defect in script logic, and
  not reproducible by a real user typing at a real console.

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
- `playwright` **is** now a real project dependency (see the `npm install` entry above),
  added for the idle-screen "up next" overlay's headless rendering (`src/idleOverlay.js`)
  — but only as a *runtime* library the server itself drives, not as browser-automation
  test tooling. For visually verifying a *frontend* change, the old convention still
  applies: no browser-automation testing tool is set up for that — Playwright was used ad
  hoc from its npx cache to verify Phase 3's frontend and later feature rounds, not wired
  into any test file. Check whether it (or something similar) is available the same way
  before assuming you need to add new tooling for that specific purpose.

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

A sixth gotcha, found live on this dev machine while verifying the idle-overlay feature
(see CLAUDE.md's idle-screen entry), not specific to that feature at all: this app is on
Express 4, which does **not** auto-forward a rejected promise from an `async` route handler
to an error handler (fixed in Express 5) — an awaited call that rejects inside one of these
handlers with no surrounding `try`/`catch` means the request never gets **any** response,
not even an error one. `POST /api/youtube/download` had exactly this gap: `fs.mkdir()`
throwing (found via a real `MEDIA_DIR` pointing at a drive letter that wasn't currently
mounted — an ordinary, not even unusual, state for this dev machine) meant that request hung
forever. In a test, an `await request(...)` for that hung request never resolves, so the
test's own `finally { closeServer(server) }` never runs either — that leaked server socket
is exactly the kind of thing that keeps `node --test`'s whole process alive well past every
other test finishing, indistinguishable at first glance from a real deadlock (same failure
shape as the WS-leak gotchas above, different root cause). Node's test runner does still
report it, as a `not ok` with `failureType: 'unhandledRejection'` — worth specifically
grepping test output for that when a run "hangs" with no obvious cause, rather than assuming
new code is looping. Fixed by wrapping that route's whole body in `try`/`catch` (now returns
502 with the real error message on any unexpected failure, not just the `download failed`
case it already had). If you add another `async` Express route handler anywhere in
`src/server.js`, give it the same top-to-bottom `try`/`catch` shape the other routes in that
file already use (e.g. `/api/playback/pause`) — don't assume an awaited call inside it can't
realistically fail just because it hasn't yet on a clean dev machine.

### Frontend gotcha specific to this codebase

Don't give a CSS class an explicit `display` value if that class is also used on elements
toggled with the DOM `hidden` property/attribute. The browser's default `[hidden] {
display: none}` rule is user-agent-origin CSS, and author-origin CSS always wins over UA
CSS regardless of specificity or source order — so `.badge { display: inline-block }`
silently defeated `el.hidden = true` on badge elements (they stayed visible). Found by
actually screenshotting the page (see `plan.md` → Phase 3), not by code review. Fix
pattern: add an explicit `.your-class[hidden] { display: none }` override, as done for
`.badge` in `public/styles.css`. Check for this whenever a class with its own `display`
gets toggled via `.hidden` — it recurred with `.modal-overlay` in Phase 4, and again with
`.now-playing-bar` (`public/styles.css`) and `.host-qr-row`/`.host-qr-block`
(`public/host.css`) in this feature round (caught each time by applying the fix
proactively while writing the CSS, since the pattern was already known) — and will recur
again for any future `display`-setting class toggled the same way.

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
  getSystemFontPath() { /* OS font file path for ffmpeg drawtext, or null; see src/idleScreen.js */ },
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
- **Reliability hardening** (2026-09-13, `src/log.js`/`src/server.js`/`src/mpv.js`/
  `public/app.js`): a focused pass after a code-reading audit (not a live incident) found
  several ways a single bad request/connection/mpv hiccup could take down the whole party,
  inconsistent with this app's own extensive graceful-degradation convention everywhere
  else. All fixed together:
  - **`src/log.js`**: a small leveled (`warn`/`error` only — not `info`, that's still plain
    `console.log`) logger, timestamped, writing to `logs/server.log` (gitignored) in
    addition to the matching `console.*` call — covers a plain `npm start`/dev run the same
    way `launch.bat`'s tray-redirected `%TEMP%` logs already cover a real launch. Flat
    5MB-then-rotate-once, not real multi-generation rotation (this is warnings/errors only,
    read by a human, not machine-parsed at scale). `createLogger(path)` is exported
    separately from the default `log` singleton so tests can point it at a throwaway file
    (see `test/log.test.js`) — same injectable-path convention as `scanCache.js`/
    `thumbnails.js`. Existing `console.warn`/`console.error` call sites across `server.js`,
    `settings.js`, `youtube.js`, and `idleOverlay.js` now go through it.
  - **Unhandled `'error'` on WebSocket client sockets could crash the whole process** — a
    plain Node `EventEmitter` throws if `'error'` has no listener, and `attachWebSocketServer`
    registered `'close'` per connection but never `'error'`. One phone's socket resetting
    (WiFi drop mid-write, etc.) would have taken down every connection and mpv control with
    it. Fixed with `ws.on('error', (err) => log.warn(...))` right next to the existing
    `'close'` handler — found by reading the code, not by reproducing a crash.
  - **No global crash safety net**: `installCrashSafetyNet()` (called once, from `main()`
    only — same main()-only/opt-in shape as `AdminAuth`'s `trustLoopback`, so no test
    silently inherits it) registers `process.on('uncaughtException'/'unhandledRejection', ...)`
    to log via `src/log.js` and keep the process running, rather than the Node default of
    crashing outright. This is the same "degrade, don't crash" philosophy every other
    subsystem here already follows (mpv spawn failure, missing yt-dlp, a failed scan, etc.),
    extended to cover the case where *something else* wasn't as defensive as it should be.
  - **Two async Express routes were missing try/catch**: `GET /api/songs/:id/thumbnail`
    (`ensureThumbnailExtracted`'s unguarded `fs.mkdir` can genuinely throw — disk
    full/permissions) and `POST /api/playback/next`. Express 4 doesn't forward a rejected
    promise from an async handler to error middleware (fixed in Express 5, not what this app
    is on) — this exact bug already bit `POST /api/youtube/download` once (see the
    Test-writing gotcha section above) and was patched only at that one route. Root-cause
    fix this time instead of a third one-off patch: a 3-line `asyncRoute(fn)` wrapper
    (`(req, res, next) => Promise.resolve(fn(req, res, next)).catch(next)`) applied to every
    async route in `createApp` — including ones that already had their own try/catch, as a
    forward-looking safety net — plus one catch-all Express error-handling middleware at the
    end of `createApp` that responds with a JSON 500 instead of Express's default HTML error
    page. `test/server.test.js` has regression tests for both previously-unwrapped routes
    (inject a rejecting `ensureThumbnail`/`orchestrator.next()` and assert a 500 comes back
    instead of the request hanging).
  - **`MpvClient.sendCommand()` had no timeout**: if mpv or the IPC pipe wedges without the
    socket actually closing (no `'close'` event, so `#rejectAllPending` never runs), every
    pending command — including ones backing `POST /api/playback/speed`/`key`/`pause` —
    hung forever with no recovery short of restarting mpv. Each command now rejects on its
    own via a `commandTimeoutMs` option (default 5000, constructor-injectable like
    `reconnectDelayMs`), clearing the pending-request map entry either way.
  - **No dead-connection reaper on the WebSocket server**: a phone that vanishes without a
    clean close (WiFi drop rather than a graceful tab close) never fires `'close'`, so it
    lingered in `wss.clients` forever — inflating the idle overlay's "N connected" line (see
    the idle-screen entry below) and leaking memory over a long party. Fixed with the
    standard `ws` idle-connection pattern: each client gets `isAlive = true` plus a `'pong'`
    listener that flips it back, and a shared interval pings everyone and `.terminate()`s
    anyone who didn't respond since the last round.
  - **Heartbeat broadcast, the other half of the same interval**: a plain
    `{type: 'heartbeat', t}` broadcast every `HEARTBEAT_INTERVAL_MS` (15s, injectable via
    `attachWebSocketServer`'s trailing options object for fast tests — see
    `test/server.test.js`) is what actually lets the browser side detect a dead connection
    at all — raw WebSocket ping/pong control frames are invisible to browser JS, so without
    *some* application-level traffic arriving on a predictable cadence, a socket that goes
    silent (readyState still `OPEN`, no `'close'`/`'error'` ever fires — a WiFi drop that
    doesn't reset the TCP session, plausible on a crowded party hotspot) looks identical to
    "nothing has changed in a while." `public/app.js` tracks `lastMessageAt` across *every*
    message type (not just heartbeats — real broadcasts count too) and a watchdog interval
    force-reconnects past `HEARTBEAT_STALE_MS` (35s, ~2 missed heartbeats) of silence, reusing
    the same "open a fresh socket, then close whatever the old one was" `forceReconnect()`
    helper the existing visibility-resume reconnect now also shares. This is a genuinely
    different gap from that visibility-resume mechanism (see the Frontend section's "All
    client state comes only from the WebSocket connection" entry below): that one covers a
    *backgrounded* tab whose timers were suspended; this covers an *awake, foregrounded* tab
    whose socket silently died.
  - **Reconnect backoff, client-side**: the flat 2000ms retry on `'close'` is now exponential
    (capped at 15000ms, reset to the base on a real `'open'`) with ~0-40% jitter on top — same
    shape as `MpvClient`'s own backoff, reused here for the same reason (don't hammer a
    server that's actually down, and don't have every phone in the room retry on the exact
    same tick after a server restart).
  - **Connection dot "connecting" state**: a third CSS class, `.connection-dot.connecting`
    (and its desktop `.connection-pill` counterpart), distinct from the existing
    `.connected`/`.disconnected` — a subtle opacity-only breathing `@keyframes` animation
    (guarded by `prefers-reduced-motion: reduce`), active from socket creation until `'open'`
    fires, covering both the very first connection and every reconnect attempt. Deliberately
    minimal per explicit request — no color/scale change, no new text state (the
    `connection.connected`/`connection.disconnected` i18n strings are unchanged).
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

  **Live-verification gotcha, found booting the real production server, not in any
  automated test:** opening a *second*, separate `MpvClient`/raw IPC connection to the same
  named pipe while the real production client is already connected on it knocked that first
  connection off (`mpv IPC disconnected, retrying...`) and brought the whole mpv process down
  with it (`connect ENOENT` on every retry afterward — the pipe itself was gone, not just
  rejecting connections). A clean single-client run loading the exact same file played it
  perfectly (real video/audio, correct sync, clean exit on `quit`), so this isn't a bug in
  the shipped code — it's this mpv build's named-pipe IPC server apparently not tolerating a
  second concurrent client the way a Unix socket server typically would. **Never open a
  second IPC connection to a pipe a real, already-running production `MpvClient` is using**
  — for any live/manual verification of a *running* server, check state via its HTTP API
  only; if mpv-internal state genuinely needs inspecting, do it against a wholly separate,
  disposable mpv instance (its own `--input-ipc-server` pipe name), the same way the
  headless orchestrator verification in Phase 5/this session's Interim section already does.

  **A second, distinct near-miss found the same way, in a much later session (frontend
  redesign, 2026-09-12):** running `node src/server.js` (equivalently, `npm start`) directly
  from an assistant/automated session to visually check a *frontend-only* change spawned a
  real `mpv.exe`, fullscreen, on the dev machine's actual display — because `main()` always
  calls `startMpv()` unconditionally, there is no flag or env var that skips it, and this
  machine's real `config.local.json`/`MEDIA_DIR` are what a plain `node src/server.js` picks
  up, same as a real launch. Caught immediately and killed (both the `node` and `mpv`
  processes) before it did anything worse than take over the screen for a few seconds — but
  this is exactly the surprise-fullscreen-takeover scenario the Playback orchestrator entry
  below already calls out as deliberately left for the user to trigger themselves. **Never run
  `node src/server.js`/`npm start`/`launch.bat` from an assistant session, for any reason,
  including "just to look at the frontend."** For any verification that needs a real running
  server/app — visual, HTTP, or WebSocket — build it the way `test/server.test.js`'s own
  `startServer()` helper does: call `createApp(...)` and `attachWebSocketServer(...)` directly
  (both exported from `src/server.js`) against manually-constructed `Queue`/`SongIndex`/
  `Settings`/`PlaybackController`/`PlaybackOrchestrator` instances, sharing one instance of
  each between the two calls (see the fourth Test-writing gotcha above) — this never touches
  `main()`, `startMpv()`, or the platform hotspot adapter at all, since the orchestrator's mpv
  client stays `null` throughout, the same safe shape every automated test in this repo
  already relies on.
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

  **Three real bugs found only by real production testing with a display actually
  attached** (not the headless test setup used earlier in Phase 5), fixed together since
  each fix's absence made the next one worse:
  1. **mpv's fullscreen window loses focus (e.g. clicking to another window) and the
     process itself exits a few seconds later**, on a single-display setup — root-caused
     to Windows' "Fullscreen Optimizations" subsystem (a known trigger for GPU-accelerated
     app crashes on focus loss), not this app's IPC code; `MpvClient`'s reconnect loop only
     retries the *socket*, so once the process itself is gone the pipe never comes back on
     its own. Fixed two ways together: `platform.getMpvEnvOverrides()` (a new adapter
     method — Windows-real via `__COMPAT_LAYER=DISABLEDXMAXIMIZEDWINDOWEDMODE`, the
     scriptable equivalent of the "Disable fullscreen optimizations" compatibility
     checkbox; Linux/mac genuine no-ops, per this repo's hard rule that
     `process.platform`-adjacent knowledge only lives in `platform/*.js`) merged into
     `spawnMpv()`'s child environment, *and* `startMpv()`'s `launchMpvProcess()`
     auto-respawning the child on its own unexpected `'exit'` (a `RESPAWN_COOLDOWN_MS`/
     `MAX_CONSECUTIVE_RESPAWNS`-capped retry, so a persistently broken environment gives up
     with a clear log line instead of spinning forever) — belt-and-suspenders, since the
     env override alone wasn't trusted to eliminate every possible cause.
  2. **Auto-respawn on its own then made mpv impossible to actually close** — closing every
     browser/console window still left it coming back, since nothing distinguished "died
     unexpectedly, respawn it" from "shutting down on purpose, don't." Fixed by having
     `startMpv()` return `{ mpv, stopMpv }` instead of a bare client: `stopMpv()` sets an
     internal `shuttingDown` flag *first* (so the `'exit'` handler sees it and skips
     respawning), sends a clean IPC `quit`, and force-`SIGKILL`s the tracked child after a
     2s timeout if that round-trip never resolves. `main()` wires this into
     `process.on('SIGINT'/'SIGTERM'/'SIGHUP', ...)` — `SIGHUP` specifically because that's
     what Node delivers on Windows when the console window itself is closed (not just
     Ctrl+C), which is what "closing the window shuts everything down" actually needs.
     Verifying this hit a real tooling limitation, not a code bug: neither Git Bash/MinTTY
     nor this session's own shell tool provide a real attached Win32 console, so
     `process.kill(pid, 'SIGINT')` never reached the handler when tested that way —
     confirmed instead by calling `stopMpv()` directly in-process (bypassing OS signal
     delivery), which did correctly kill the mpv PID and keep it gone.
  3. **The idle screen stopped reloading after a respawn.** `PlaybackOrchestrator`'s
     internal state (`#idleScreenShowing`, `#nowPlaying`, `#currentEntryId`, etc.) stayed
     stale from the dead process across a respawn, so `#refreshIdleScreen()` silently
     no-op'd forever, believing the idle screen was "already showing" in a process that no
     longer existed — see the Playback orchestrator entry below for the fix
     (`MpvClient`'s `'disconnect'` event resets all of it).
  Also found the same session: `orchestrator.initialize()` was wired only via
  `mpv.on('connect', ...)`, registered *after* `buildHostInfo()`/`buildIdleScreen()`'s own
  async work in `main()` — slow enough that mpv's real IPC `'connect'` had already fired
  and passed before the listener existed (`EventEmitter` never replays a past event to a
  late listener), so nothing ever played on a real first boot. Fixed by also calling
  `orchestrator.initialize()` unconditionally right after registering the listener — a
  safe no-op if mpv isn't connected yet, the listener still covers every later reconnect.
- **Playback orchestrator** (`src/playbackOrchestrator.js`, implemented, Phase 5): the
  piece that actually decides what plays. Pulls the first `Queue` item, resolves it via
  `SongIndex`, dequeues it (a playing song is *removed* from the queue, not marked — the
  queue means "waiting", not "waiting or playing"), and sends `loadfile` over mpv IPC;
  watches for mpv's `end-file` event to know a song finished and advance again. State is
  `{ nowPlaying, paused }` — `nowPlaying` is `{id, songId, title, artist, hasThumbnail,
  startedAt} | null` (`hasThumbnail` copied from the resolved `SongIndex` record so the
  frontend's now-playing bar knows whether to bother requesting one, without a separate
  song lookup); broadcast over WebSocket as `{type:'nowPlaying', nowPlaying, paused}`, and
  merged into `GET /api/playback` alongside speed/key for convenience on initial fetch.
  - **Auto-advance** (`settings.autoAdvance`, default `true` — see Settings below) governs
    two triggers: the queue going from empty to non-empty, and a song ending naturally. An
    explicit `next()` (`POST /api/playback/next`) works regardless of the setting — it
    stops whatever's playing (if anything) and always advances once mpv confirms the stop,
    tracked via an internal `#skipRequested` flag checked in the same `end-file` handler
    that natural completion goes through, rather than two separate advance code paths.
    Toggling `autoAdvance` from off to on with a non-empty, idle queue starts playback
    immediately, not just on the next queue change.
  - **Intermission** (`settings.intermissionSeconds`, `0`-`30`, default `0` — see Settings
    below): a deliberate pause showing the idle screen (with its live "up next" overlay
    already reflecting the very song about to play, since it hasn't been dequeued yet)
    between one song ending naturally and the next auto-starting. Added by explicit
    request, distinguishing "the app has nothing to play" (the idle screen's existing
    behavior — empty queue, or auto-advance off) from "there IS a next song, but pause for
    N seconds first anyway" — a genuinely different trigger, layered on top of the existing
    idle-screen mechanism rather than a new one. Only applies on the natural
    auto-advance-with-a-real-next-song path — an explicit skip (`next()`, or admin-pressed
    Next *during* an active intermission) always bypasses it and advances immediately, same
    "the admin just asked for exactly that" reasoning `next()` already used for bypassing
    `autoAdvance` itself.
    - **Cancellation-safe by construction**: `#startIntermission()` captures an
      `#intermissionGeneration` counter at start; `#cancelIntermission()` (called from
      `next()` when an intermission is active, and from the mpv `'disconnect'` handler)
      just bumps it. Every deferred step — the scheduled advance, and each step of the fade
      below — checks its captured generation against the current one before touching
      anything, so a skipped/cancelled intermission can never have a stray late timer fire
      an advance or a volume change after the fact. `#tryAdvance()`'s own success path
      *also* unconditionally resets `volume` back to `100` regardless of fade state —
      belt-and-suspenders, the same pattern already used there for `pause`/`loop-file`
      (both are player-wide mpv properties that don't reset on `loadfile` either): even if
      timing were ever slightly off, a real song can never actually start at a faded-down
      volume.
    - **Audio fade, only for `intermissionSeconds >= 5`** (added by explicit request — a
      fade needs enough time to actually be heard moving, hence the floor on the setting
      itself rather than on whether to fade): mpv's `volume` property (confirmed real and
      exactly this simple against the installed build — default `100`, a plain
      `set_property`/`get_property` round-trip, no filter-chain wrinkles like the
      `pitch`/`af-command` history in Playback controls below) is forced to `0` the moment
      the intermission starts, then ramped back to `100` over `INTERMISSION_FADE_MS` (1.5s,
      10 linear steps — mpv has no single IPC command for "fade over N ms", so this is
      plain repeated `set_property` calls a `stepMs` apart) via `#fadeVolume()`. A second,
      symmetric fade-out is scheduled to begin `INTERMISSION_FADE_MS` before the
      intermission's own end, capped at half its total duration so a short-but-still-≥5s
      intermission (e.g. exactly 5s) can't have its fade-in and fade-out overlap or cut
      each other off. Below the 5s floor, the idle screen still shows for the configured
      duration — just at flat, unfaded volume, identical to how it already looked before
      this feature existed.
    - **Tested with Node's built-in mock timers** (`t.mock.timers`, `node:test` —
      first use of that API in this codebase; flagged experimental as of this Node
      version, expect a console warning when running these tests), not real multi-second
      waits — `intermissionSeconds` goes up to 30, and this file's suite otherwise runs in
      a few seconds total. See `tickAndFlush()` in `test/playbackOrchestrator.test.js`: a
      single big `tick()` isn't guaranteed to cascade through `#fadeVolume()`'s own chain of
      sequential `await new Promise(setTimeout)` calls (each step's *next* timer is only
      registered after the previous one's promise — and the `mpv.setProperty` call after
      it — actually resolve), so it advances in small steps with several microtask flushes
      between each instead of trusting one large jump.
  - **Play/pause** (`setPaused(paused)` / `POST /api/playback/pause {paused}`): no-ops
    (doesn't throw, doesn't call mpv) when nothing's playing, rather than treating it as an
    error — the client-side button is already disabled in that case, so this mirrors that
    rather than inventing HTTP semantics for "there's nothing to pause." mpv's `pause`
    property is player-wide and does *not* reset itself when a new file loads via
    `loadfile`, so `#tryAdvance()` explicitly resets it (both the local `#paused` flag and,
    best-effort, an actual `set_property pause false` mpv call) every time a new song
    starts — otherwise a song that ends while paused (e.g. an explicit skip mid-pause)
    would leave the *next* song frozen too.
  - Unlike speed/key (still unconditionally admin-only, see Playback controls below),
    play/pause/next are gated by `settings.restrictPlaybackControlsToAdmin` (default
    `false` — open to everyone, an admin can restrict it, same shape as
    `restrictQueueControlsToAdmin`) — added by explicit request, a separate setting from
    the queue-controls one.
  - A queued `songId` that no longer resolves in `SongIndex` (e.g. the library was
    rescanned and the file's gone) is dropped and skipped over, not stuck on forever.
  - **Idle screen** (`src/idleScreen.js`, added when `public/host.html` was removed — see
    the QR/host-display entry below): whenever nothing's playing, mpv itself has a generated
    looping video loaded (`loadfile <idle asset> replace` + a separate `set_property
    loop-file inf` call — see next bullet for why it's two calls, not one), tracked via a
    private `#idleScreenShowing` flag so a no-op queue/settings `change` while already idle
    doesn't reload it and cause a visible flicker. `#refreshIdleScreen()` is what does this;
    it's called from `#tryAdvance()`'s empty-queue branch, from `initialize()` (called once
    per mpv connect/reconnect from `server.js`, not just once at boot), and unconditionally
    from the `end-file` handler when auto-advance is off and nothing else would otherwise
    notice mpv is idle again. Showing the idle screen is treated as a separate concern from
    auto-advancing to a queued song — it needs to happen either way, whenever nothing's
    currently playing, regardless of that setting.
  - **State reset on mpv disconnect**: a `'disconnect'` on the injected `mpv` client (in
    practice, the process died and `startMpv()` is auto-respawning it — see the mpv process
    entry above, not a transient socket blip) resets `#nowPlaying`, `#paused`,
    `#idleScreenShowing`, `#currentEntryId`, and `#skipRequested` all at once, then emits a
    change. Found live: without this, `#idleScreenShowing` stayed stuck `true` from the now-dead
    process, so `#refreshIdleScreen()` silently no-op'd forever after every respawn, believing
    the idle screen was already showing in a process that no longer existed. The reset just
    clears state and waits — it's the `'connect'` handler's `initialize()` call (`server.js`)
    that re-establishes real state once the new mpv process is actually up.
  - **Three real bugs found only by testing against real mpv, not the fake IPC server used
    everywhere else in this file's test suite** — all documented in full in `plan.md`'s
    dated Interim section, summarized here since they affect how this class reasons about
    mpv events generally, not just the idle screen specifically:
    1. `loadfile <path> replace loop-file=inf` (the options-string form of the command) is
       rejected outright ("invalid parameter") on the installed mpv build — fixed by sending
       `set_property loop-file inf` as its own call right after a successful `loadfile`.
    2. `loop-file`, like `pause` above, is player-wide and doesn't reset on `loadfile` — the
       idle screen's `loop-file=inf` was still active once a real song loaded next, so songs
       looped forever instead of ever reaching a natural `end-file`. Fixed the same way as
       `pause`: an explicit `set_property loop-file no` right after a real song's `loadfile`.
    3. mpv's own `loadfile ... replace` semantics stop whatever was previously loaded before
       switching, which fires a real `end-file` event (`reason: "stop"`) for the *old* entry
       — arriving *after* `#nowPlaying` had already been set to the *new* song, this was
       briefly misread as "the song that was just loaded already ended". Fixed by tracking
       each `loadfile` response's `playlist_entry_id` (a private `#currentEntryId`) and
       ignoring any `end-file` whose id doesn't match it — confirmed present on both the
       `loadfile` response and the `end-file` event on this mpv build. Falls through
       unfiltered when the field is absent (older mpv, or this file's own `fakeMpv()` test
       double, which never sets it — none of the existing tests needed rewriting for this).
    A fourth, purely synchronous bug (`Queue.remove()`'s own synchronous `'change'` re-entering
    `#tryAdvance()` before `#nowPlaying` had been set) was caught by the unit tests before it
    ever reached real mpv — see the comment directly above `#tryAdvance()`'s dequeue call.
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

  **Key/pitch mechanism corrected post-launch:** the original implementation sent
  `af-command all pitch-scale <value>` — this returned success (no IPC error) but, per a
  real user report ("key doesn't work, speed does"), did **nothing** audible. Root-caused by
  actually measuring mpv's rendered audio output (a synthetic sine tone through a real
  spawned mpv, frequency-analyzed via ffmpeg/zero-crossing counting), not just checking for
  an error — the first couple of measurement attempts were themselves invalid (an early one
  used `--ao=pcm` to a file, which mpv renders as fast as it can with **no real-time
  pacing at all**, so a property set 300ms-1s after `loadfile` landed long after the whole
  file had already been decoded; fixed by adding libavfilter's `arealtime` af, via
  `--af=lavfi=[arealtime]`, to force real-time pacing during the test). Once measurement was
  actually trustworthy: `af-command all/rubberband pitch-scale <value>` never changes the
  output frequency, at any point, even given the full file to play with — a dead command in
  the installed mpv build (v0.41.0). mpv's own `pitch` property (`set_property pitch
  <ratio>`, same 0.01-100 double range as `--pitch`) **does** work, both as a startup option
  and set live via IPC mid-playback (confirmed taking effect within about a second, even
  with `--af=rubberband` still in the filter chain) — `src/playback.js`'s `setKey()` now
  calls `setProperty('pitch', ...)` instead. Lesson for next time: "the command didn't
  error" is not "the command worked" — for anything audio/video, verify by actually
  measuring the output, not just the IPC response.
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

  **Thumbnails** (`hasThumbnail`/`thumbnailStreamIndex` on a song record, extraction in
  `src/thumbnails.js`): detected via the same `ffprobe` call as title/artist/duration
  (`-show_streams`, looking for a stream with the `attached_pic` disposition flag — one
  subprocess, not two), but only actually *extracted* (via `ffmpeg`) lazily on first
  request through `GET /api/songs/:id/thumbnail`, cached to `.cache/thumbnails/<id>.jpg`
  (gitignored, same treatment as the scan cache) — most files in this library have no
  embedded cover art at all (see above), so extracting eagerly for every song at scan time
  would mostly be wasted work. Known limitation: an existing `.cache/song-scan-cache.json`
  entry from before this feature has no `thumbnailStreamIndex` field and won't get one
  until that file's mtime changes and forces a re-probe — delete that cache file once
  after upgrading to pick up thumbnails for an existing library immediately instead of
  waiting for it to happen file-by-file.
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

  **Automatic admin for the host machine itself** (added 2026-09-12, `docs/feedback.md`
  1.10/6.1 — "the host laptop's own control-center tab should already be admin, no PIN
  step"): `AdminAuth` takes an optional `trustLoopback` constructor flag (default `false`).
  When on, `middleware()` admits a request whose `req.socket.remoteAddress` is a loopback
  address (`127.0.0.1`, `::1`, or the IPv4-mapped `::ffff:127.0.0.1` form a dual-stack
  socket reports) with no token check at all — a loopback connection can only originate
  from a process already running on the host machine, the same trust boundary the PIN
  scheme itself is built on (see the paragraph above). Only `main()` passes
  `{ trustLoopback: true }`; every test constructs its own `AdminAuth` directly (the same
  "bypasses `main()`" convention that keeps tests from ever calling `startMpv()`, see the
  mpv-process entry above) and gets the strict default — necessary, not just cautious,
  since every test request in this suite is itself made over loopback
  (`baseUrl` is `http://localhost:<port>`) and would otherwise silently become "admin."
  **If you ever add a new admin-gated route or a new test harness that boots a real server,
  remember this default-off/opt-in-only-in-`main()` split** — flipping the default, or
  constructing a `trustLoopback`-enabled `AdminAuth` in a shared test helper, would make
  every test request pass admin checks unconditionally and silently stop testing the PIN
  gate at all. On the frontend, `checkAdminSession()` (`public/app.js`) now always calls
  `GET /api/admin/session` at load, even with no stored token — it used to skip the call
  entirely in that case (reasoning: it would just 401), which would have hidden this
  feature from the one device meant to use it, since the host tab never has a stored token
  either.
- **Settings** (`src/settings.js`, implemented): small `Settings` class, same
  EventEmitter-with-`change`-broadcast shape as `Queue`/`PlaybackController`. Ten flags,
  all **default to the permissive/automatic/classic option except `installBannerEnabled`**
  (see below — that one's default is deliberately the opposite, by explicit request):
  `restrictQueueControlsToAdmin`
  (`false` — open to everyone; added by explicit request after Phase 4 shipped
  reorder/remove as unconditionally admin-only, the ask was "open by default, admin
  opt-in to restrict," not the reverse), `autoAdvance` (`true` — see the Playback
  orchestrator entry above), `restrictPlaybackControlsToAdmin` (`false` — same
  open-by-default shape as the queue one, but for play/pause/next; a separate flag since
  it wasn't part of the original queue-controls request), `showNowPlayingBar` (`true` —
  admin can hide the whole bottom now-playing bar), `showThumbnailInNowPlayingBar`
  (`true` — admin can hide just the thumbnail within it, independent of the bar itself),
  `youtubeDownloadsEnabled` (`true` — a full kill switch for the YouTube-download fallback
  below, off means off for everyone including admins, not just "restricted"), and
  `restrictDownloadsToAdmin` (`false` — same open-by-default/admin-can-restrict shape as the
  other `restrict*` flags, but only gates the *download* action; search/preview is gated only
  by `youtubeDownloadsEnabled`), and `installBannerEnabled` (`false` — gates the
  "Add to Home Screen" nudge banner, see the frontend section's install-banner entry below;
  default OFF, unlike every other flag here, per explicit request — an admin opts *in*
  rather than an admin opting to restrict something open by default), `idleOverlayTemplate`
  (`'rich'`/`'minimal'` — which HTML/CSS template the idle screen's live "up next" panel
  uses, see the idle-screen entry above; not a boolean, so it's a `<select>` in the admin
  panel rather than a checkbox), and `intermissionSeconds` (`0`-`30`, integer, default `0` —
  see the Playback orchestrator entry above for what it actually does; `0` is "Non-stop
  Karaoke," this app's original/classic behavior with no pause between songs at all, kept
  reachable as a single named value rather than something you'd have to reconstruct by
  disabling several other things as more features get layered on. See this entry's own
  "mode preset" note further down and `docs/feedback.md` section 6 for the broader
  direction this is a first concrete instance of). Several settings added since this
  bullet was first written follow the same shapes already established above rather than
  inventing new ones — see the Stats & recommendations entry above for `logServerStats`
  (`true`, a pure background switch), `showPartyStats`/`showPersonalStats`/
  `showRecommendations` (all `false`, admin opt-in new UI surfaces, same shape as
  `showQueueEta`/`showModeSelector` below). A single
  `update(partial)` method (PATCH semantics — merges only the given keys, validates all of
  them before applying any, rejects unknown keys) replaced the original one-setter-per-field
  design once a second field showed up; add any future setting to `DEFAULTS`/`VALIDATORS` in
  `src/settings.js` rather than growing more dedicated setter methods. `GET /api/settings` is
  public (every client needs the current values to decide what UI to show); `POST
  /api/settings` is admin-gated and passes `req.body` straight to `update()`.
  `conditionalAdmin(adminAuth, settings, settingKey)` in `server.js` (a small generic
  factory, not one bespoke middleware per setting) wraps `DELETE /api/queue/:id` + `POST
  /api/queue/reorder` with `restrictQueueControlsToAdmin`, `POST /api/playback/next` + `POST
  /api/playback/pause` with `restrictPlaybackControlsToAdmin`, and `POST
  /api/youtube/download` with `restrictDownloadsToAdmin` — checking the relevant flag per
  request rather than gating unconditionally; `autoAdvance`/`showNowPlayingBar`/
  `showThumbnailInNowPlayingBar`/`installBannerEnabled`/`idleOverlayTemplate`/
  `intermissionSeconds` have no route gating at all — the orchestrator/frontend just read
  them directly. Changes broadcast over WebSocket as `{type:'settings', ...state}` (the
  full current state spread in, not a hand-maintained field list — see `attachWebSocketServer`
  in `src/server.js` — so a new setting key needs no changes there, just an update to any
  test asserting an *exact* settings-state object, per the Test-writing gotcha section
  above), sent as part of the initial four-message burst (`queue`, `playback`, `settings`,
  `nowPlaying`, in that order) on a new WS connection.

  **A step toward a "mode preset" system, not the whole thing.** `docs/feedback.md` section
  6 proposes named permission presets ("Party mode"/"Controlled mode"/"DJ mode") bundling
  several settings at once, confirmed by the project owner as a real direction: as this app
  grows more settings, its *original, simplest* behavior must stay reachable as one clearly
  named choice, not something a host has to reconstruct by remembering which several toggles
  to flip. `intermissionSeconds: 0` (a.k.a. "Non-stop Karaoke") is the first concrete
  instance of that principle, not a generalized preset system — there's no bundling
  mechanism yet, just one setting whose default value IS the classic behavior. The existing
  `config.local.json` `defaultSettings` override (see below) already gives boot-time
  "choose your starting mode, editable, no code change" for individual settings; a real
  named-preset feature (whenever section 6 above gets picked up) would most naturally sit on
  top of that same mechanism — e.g. a preset name that expands to a `defaultSettings`-shaped
  object — rather than replacing it. Whoever builds that: keep `intermissionSeconds: 0`
  (and any other "off/classic" default already in `DEFAULTS`) as what "Non-stop Karaoke"
  resolves to, don't reinvent a second definition of it.

  **Config-driven defaults** (added by explicit request — "expand the config to be able to
  enable/disable features already changeable in the admin settings"): `Settings`'s
  constructor now takes an optional `overrides` object, applied on top of `DEFAULTS` at
  construction time only — `main()` in `src/server.js` passes it
  `loadConfig().defaultSettings` (`src/config.js` — same gitignored `config.local.json` file
  that already held `wifiSsid`/`wifiPassword`, seeded from `config.example.json`, which now
  documents all eight keys as an example block), so a host operator can hand-edit that file
  once to change what a fresh server boots up with, without needing to re-click through the
  admin panel every launch. This is boot-time-only and independent of the live admin panel —
  answering the "if that even is possible with the server running" question that prompted
  this: yes, exactly like every other setting, `POST /api/settings` (admin panel checkbox)
  changes the *running* in-memory value immediately via the same `update()`/WS-broadcast path
  as always; it just doesn't persist back into `config.local.json` (nothing in this app
  persists across a restart except that one config file, which is edited by hand, not by the
  server). An unknown or invalid (non-boolean) key in `defaultSettings` is dropped with a
  `console.warn` rather than crashing boot — same graceful-degradation convention as a
  missing/invalid `config.local.json` file itself already gets in `loadConfig()`. `config.js`
  itself needed no changes — it already just returns whatever JSON it parses, so the new
  `defaultSettings` sub-object flows through for free.
- **YouTube download fallback** (`src/youtube.js`, `src/musicbrainz.js`, implemented): if a
  search turns up nothing locally, a "Search YouTube" button lets anyone (unless restricted,
  see Settings above) find and download a video into the library — confirming/editing
  Artist/Songname first, then auto-queuing the result. Two access-control settings, not one
  (`youtubeDownloadsEnabled`/`restrictDownloadsToAdmin` above) — a full kill switch plus an
  independent admin-only-download restriction, since search/preview and the actual download
  are different levels of exposure.
  - **`src/youtube.js`**: `checkYtDlpAvailable()` (boot-time-only, same warn-don't-fail shape
    as `platform.checkRubberbandSupport()` — a missing `yt-dlp` just means search resolves
    `[]` and download resolves `false`, not a crash). `searchYoutube(query)` shells
    `yt-dlp "ytsearchN:<query>" --dump-json --flat-playlist --no-warnings --skip-download`
    (one JSON object per line); confirmed empirically against a real installed yt-dlp
    (2026.08.19) which fields are actually present in flat-playlist mode: `id`, `title`,
    `channel` (fallback `uploader`), `duration`, and a `thumbnails[]` array with no singular
    `thumbnail` field — always take the array's *last* (largest) entry.
    `downloadYoutubeVideo(videoId, outPath)` shells yt-dlp with the project's own
    known-working format-selector recipe for this kind of karaoke library —
    `-ciw -f 137+bestaudio/248+bestaudio/247+bestaudio/136+bestaudio/best --merge-output-format mp4`
    (specific itags for progressively-lower-than-1080p video-only streams, each paired with
    `bestaudio`, rather than a generic `bestvideo`/`best` selector — deliberately trades
    "always the literal highest quality" for "good enough, smaller files," `-c`/continue lets
    an interrupted download resume). `applyMetadataTags(filePath, tags)` is a best-effort
    ffmpeg remux (`-c copy -metadata k=v`, stream-copy only — can't edit container tags
    in-place, so this writes to a temp file then renames over the original); a failure here
    must never undo an otherwise-successful download, same "belt-and-suspenders, don't undo
    the main success" philosophy as the `pause`/`loop-file` resets in
    `playbackOrchestrator.js`. `sanitizeFilenameComponent()` strips filesystem-hostile
    characters from the admin-confirmed Artist/Songname before they become the actual saved
    filename (free text, so this has to be defensive). Downloads land in
    `MEDIA_DIR/karaoke_app-downloads/` (`getDownloadsDir()`/`DOWNLOADS_DIRNAME`), created on
    first use — a fixed, predictable subfolder rather than dumping into the library root.
  - **`src/musicbrainz.js`**: `lookupRecording(artist, title)` enriches the downloaded file's
    *embedded tags only* — it never overrides the confirmed Artist/Songname or the actual
    filename, since this app's own song index already treats the filename as authoritative
    over embedded tags for real, tested reasons (see the Song index entry above), and that
    convention doesn't change just because this file came from a download instead of a scan.
    Requires a real, identifying `User-Agent` (MusicBrainz API policy rejects generic/missing
    ones; confirmed against the real API) and Lucene-escapes the artist/title query values
    (`escapeLucene()`) since either can contain Lucene special characters. Never throws —
    resolves `null` on any network error, non-200, empty result, or parse failure, letting
    the download still succeed with no MusicBrainz enrichment.
  - **`src/yandexMusic.js`** (added by explicit request, "is there a Russian alternative
    equal to MusicBrainz?"): `lookupTrack(artist, title)`, a second-choice enrichment source
    consulted only when `lookupRecording()` above resolves `null` (see the fallback chain in
    the `POST /api/youtube/download` route below) — MusicBrainz's own catalog skews
    Western/English, and this library's real Russian/CIS files (see the Song index entry's
    "Kalinka Karaoke"/karaoke.online provider notes) hit that gap in practice, prompted by a
    real download (an all-caps channel-style artist name + Cyrillic title) coming back with
    zero embedded tags. Same enrichment-only scope, contract, and never-throws convention as
    `musicbrainz.js` — only ever adds tags on top of the confirmed-artist/title floor (see
    below), never touches the filename or song-index record. Yandex Music has no official
    public API; this calls the same undocumented `api.music.yandex.net/search` endpoint that
    community-maintained unofficial clients use for anonymous search (confirmed by reading
    the source of the most widely used one, MarshalX/yandex-music-api: its `Client` accepts
    no token and only attaches an `Authorization` header when one is actually set) — no
    login/token needed, just the same `X-Yandex-Music-Client: YandexMusicAndroid/24023621`
    header that project's Android-identity uses (a generic/missing one risks rejection, the
    same lesson as MusicBrainz's own `User-Agent` requirement above). **Not verified against
    a real successful response** — every live request from this session's sandboxed network
    came back `451 Unavailable For Legal Reasons` specifically on `api.music.yandex.net` (the
    plain `music.yandex.ru` web frontend returned 200 from the same network, so it's a block
    on that API host, not the whole site — plausibly a sanctions-related geo/region block,
    not something this app can work around); the response-shape parsing is instead based on
    reading the unofficial library's own model definitions (`search.py`/`track.py`/
    `artist.py`/`album.py` — `result.tracks.results[0]`, `.artists[0].name`, `.albums[0]`
    with `.title`/`.releaseDate`/`.year`). Whoever next touches this from a non-blocked
    network should confirm a real response actually parses the way this expects — same "the
    command didn't error is not the command worked" lesson as the key/pitch fix in
    `src/playback.js`. Resolves `null` on literally any problem (bad response shape included,
    since it's read with optional chaining, not asserted), so a parsing mismatch here would
    fail silently into "no enrichment," not a crash — worth knowing if Russian/CIS downloads
    keep coming back untagged even after this fallback exists.
  - **`src/server.js` routes**: `GET /api/youtube/search?q=` is public as long as
    `youtubeDownloadsEnabled` (404s otherwise, the full kill switch — checked via a small
    `requireYoutubeEnabled` middleware shared by both routes). Its response is
    `{results, ytDlpAvailable}`, not a bare array — **found via real user testing**: a
    missing `yt-dlp` binary and a genuine "found nothing" both make `searchYoutube()`
    resolve `[]` (see below), and shipping just the array gave the frontend no way to tell
    them apart, so a user with `yt-dlp` not yet installed saw the Search YouTube button
    apparently "do nothing" — no error, no feedback, just a silent empty state. `ytDlpAvailable`
    comes from `checkYtDlpAvailableImpl()` (now also injectable via `youtubeDeps`, called
    once per search request — cheap, a user-triggered one-off action, same "no rate-limiting
    needed" reasoning as the MusicBrainz lookup below) and lets the frontend show a distinct
    "yt-dlp isn't installed on the host" message (`youtube.notAvailable` in `public/i18n.js`)
    instead of the generic "No YouTube results." one. `POST /api/youtube/download`
    `{videoId, artist, title}` is gated by `requireYoutubeEnabled` then
    `requireAdminForDownloads` (`conditionalAdmin(..., 'restrictDownloadsToAdmin')`, the same
    factory the queue/playback-controls gates use) — 400 if any field is missing, 503 if no
    `mediaDir` is configured, 502 if the download itself fails (nothing added anywhere in
    that case). On success: MusicBrainz lookup + tagging (both best-effort, swallowed on
    failure). **Real bug found by a real user's download, not by inspection**: the tags
    actually written used to be `mbTags` (MusicBrainz's own result) directly, so when
    `lookupRecording()` legitimately resolved `null` — genuinely not found, not an error;
    MusicBrainz's coverage skews Western/English, and an obscure or non-English artist (a
    real report: an all-caps channel-style artist name paired with a Cyrillic title) often
    just isn't in it — `applyMetadataTagsImpl` was never even called, so the downloaded file
    came back with **zero embedded tags**, not even the Artist/Songname the admin had just
    confirmed in the modal. Fixed by always building the tags object with the confirmed
    `artist`/`title` as a floor (`{ artist, title, album: null, date: null, ...mbTags }` —
    spreading `null` into an object literal is a no-op in JS, so this degrades cleanly when
    `mbTags` is `null`) and always calling `applyMetadataTagsImpl`, which already drops
    null-valued fields itself before touching ffmpeg (see `applyMetadataTags`'s own
    `entries.length` early-return above) — so a MusicBrainz hit still overrides/enriches the
    floor with real album/date (and MusicBrainz's own artist/title spelling) exactly as
    before, but a miss now leaves at least the confirmed values as tags instead of nothing.
    Still never touches the actual filename or song-index record — this is only about what
    ends up in the file's own embedded tags, same "enrichment only" scope as before.

    **Yandex Music fallback layered on top of that same fix, same session**: a `null`
    MusicBrainz result now also tries `lookupYandexTrackImpl` (`src/yandexMusic.js`, see
    above) before falling through to the floor — `let enrichmentTags =
    await lookupRecordingImpl(...).catch(() => null); if (!enrichmentTags) enrichmentTags =
    await lookupYandexTrackImpl(...).catch(() => null);` — so the two sources are tried in
    order, not merged; whichever one actually finds something wins outright, on the theory
    that a mismatched partial merge (MusicBrainz's title with Yandex's album, say) is worse
    than picking one consistent source. MusicBrainz stays first/primary (more stable, no
    known geo-blocking) since it already existed and this was purely additive. Then
    `buildSongRecord(mediaDir, outPath, probe)` (the exact same function a
    normal scan uses, so a downloaded song is indistinguishable from a scanned one) fed into
    `songIndex.setSongs([...songIndex.getAll(), record])` — immediately searchable everywhere
    with zero new plumbing, since `songIndex` is the same object reference threaded through
    `createApp`/`attachWebSocketServer`/`PlaybackOrchestrator` — followed by `queue.add(record.id)`
    to auto-queue it (closes the loop: the point was wanting to sing it, so it doesn't leave
    the user to re-search and re-add manually). `createApp(...)`'s trailing `youtubeDeps = {}`
    param (same injectable-trailing-param convention as `ensureThumbnail`) makes every
    external call — `searchYoutube`/`downloadYoutubeVideo`/`applyMetadataTags`/
    `lookupRecording`/`lookupYandexTrack`/`probe`, plus `mediaDir` itself (defaults to
    `process.env.MEDIA_DIR`,
    same env var `buildSongIndex()` already reads, so no change was needed at the
    `createApp(...)` call site in `main()`) — overridable for tests without touching a real
    yt-dlp/ffmpeg/network. `checkYtDlpAvailable()` runs once at boot in `main()`, same
    non-fatal warn-don't-fail shape as the rubberband check.
  - **Deliberately simple progress UX**: the download `POST` just runs the whole flow and
    resolves when done (frontend shows a disabled/"downloading" button state, then a toast) —
    no live WS download-progress messages. A real design choice, not an oversight: live
    progress would need a new WS message type and yt-dlp stdout-progress parsing, and wasn't
    judged worth it for a first version.
  - **Test-suite gotcha found shipping this feature, not specific to YouTube**: three
    `test/server.test.js` tests assert a full settings-state object with `assert.deepEqual`;
    adding the two new settings keys without updating those exact-match assertions made them
    throw *mid-test*, which skipped those tests' own `ws.close()`/cleanup in two WS-based
    cases — the leaked sockets kept `node --test`'s process alive indefinitely (confirmed via
    `process._getActiveHandles()`), which read exactly like a hang/deadlock but was actually
    just an un-updated assertion. Lesson: an exact `assert.deepEqual(...)` against a whole
    settings-state object anywhere in the suite must be updated in the same change that adds
    a new setting key, or a failure there can masquerade as something far scarier than it is.
  - **Duplicate detection** (2026-09-13, `docs/feedback.md` 5.3): two independent checks,
    frontend-only (`public/app.js`), no new routes. Already-in-queue (search tap-to-add, and
    the "use existing" button below) is gated by `confirmDuplicateQueueAdd`
    (`src/settings.js`, default `false`) and goes through one shared `queueSong()` — off
    keeps tap-to-add instant, on pops a native `window.confirm()`. Already-in-library
    (YouTube download confirm modal only, always on — this one guards a real cost, a wasted
    download) queries the existing `GET /api/songs?q=` and does an exact match after
    normalizing case/punctuation/diacritics (`findMatchingSong()`/`normalizeForMatch()`,
    deliberately not fuzzy — the candidate list is already Fuse-narrowed) against the
    guessed artist/title; a match shows an inline, non-blocking notice with a "Queue
    existing instead" button. See `docs/feedback.md` 5.3 for the full writeup.
- **Stats & recommendations** (`src/statsLog.js`, implemented, 2026-09-13): a `StatsLog`
  class mirroring an in-memory array of play records to an append-only JSONL file
  (`data/stats-log.jsonl` — deliberately **not** under `.cache/`, unlike the scan cache
  below: a party's play history isn't disposable/regenerated). `PlaybackOrchestrator`
  calls `recordPlay()` the moment a song actually starts (no completion threshold, same
  "starting counts as a play" convention most streaming services use), gated by
  `settings.logServerStats` (default `true` — a pure background switch with no UI surface
  of its own, so unlike the two flags below there's nothing to "reveal" by turning it on).
  Aggregation (top-N by week/month/year/all-time, party-wide totals, one device's personal
  breakdown) is a plain filter+count+sort over the array computed fresh per request — no
  incremental counters, no cache invalidation, fine at this app's real scale (a home party,
  hundreds to low thousands of plays over months), same complexity tier as `scanCache.js`.
  A "session" is a run of plays with no gap longer than `SESSION_GAP_MS` (2 hours) between
  consecutive songs — a rough proxy for "one night out," used for
  avgSongsPerSession/longestSession (party) and biggestNight (personal).
  - **Two settings, two audiences, both admin opt-in and both default `false`** — new UI
    surfaces, not classic behavior to preserve, same shape as `showQueueEta`/
    `showModeSelector`: `showPartyStats` (party-wide aggregates: total plays, unique
    singers, most active day/hour, top songs this week/month/year) and `showPersonalStats`
    (one device's own breakdown: total songs, total time, most-sung song, top artists,
    biggest night) — added as two independent flags, not one, by explicit request:
    personal stats used to be always-on/unconditional, and the ask was for an admin to be
    able to hide that surface too, not just the party one, to cut settings-sheet clutter
    for a guest who doesn't care about it.
  - **Pulled into their own submenu, not left inline in the settings sheet** (also explicit
    request, same clutter-reduction motivation as the flags themselves): a single "Stats"
    row (`#stats-row` in `public/index.html`) opens `#stats-modal`, and that row itself
    only appears when at least one of `showPartyStats`/`showPersonalStats` is on
    (`updateStatsRowVisibility()` in `app.js`) — a party using neither sees no stats
    affordance in the settings sheet at all, not even a disabled one. Inside the modal, the
    personal and party sections are independently hidden by their own flag; both are
    (re)loaded fresh every time the modal opens (`openStatsModal()`), not kept live via
    WebSocket — a stats view doesn't need to update while looking at something else.
  - **Recommendations** (`GET /api/songs/recommendations`, gated by `settings.
    showRecommendations`, default `false`): three lists — `hot` (top plays, last 7 days),
    `bestOfAllTime` (top plays, all-time), and `random` (a few uniformly random picks from
    the whole library, via `pickRandomSongs()`). `hot`/`bestOfAllTime` resolve `StatsLog`'s
    songId/title/artist snapshots back against the live `SongIndex` (`resolveTopSongs()`),
    dropping anything that no longer resolves (library rescanned, file removed) — same
    "drop what's gone" convention as `PlaybackOrchestrator#tryAdvance`. Shown in
    `public/index.html`'s `#search-recommendations` in place of the plain "nothing to show
    yet" empty state, but only when the search box is untouched and local search is
    genuinely empty — `random` is always populated once the library has any songs at all,
    so a fresh party with no stats yet still shows something; `hot`/`bestOfAllTime` only
    appear once real plays exist.
  - **Empty-library fallback, distinct from both the plain empty state and recommendations**
    (found via real dogfooding: booting with zero songs and `showRecommendations` on just
    showed nothing, since there was nothing to recommend either — confusing, not obviously
    a "the library is empty" signal). `public/app.js` learns the total library size once at
    boot via `refreshLibrarySize()` (a plain `GET /api/songs` with no query — the route
    already returns everything in that case, per `src/songIndex.js`; the frontend just
    never called it that way before, since `initSearch()` skips the fetch entirely for an
    empty search box) and keeps it in sync by incrementing on every successful YouTube
    download, without a second round-trip. When `state.librarySize === 0` and the search
    box is empty, `renderSearchResults()` shows a dedicated fallback
    (`#search-empty-no-library`) instead of recommendations or the generic empty text — a
    second line (`#search-empty-no-library-youtube-hint`) additionally points at the
    YouTube-download fallback, but only when `settings.youtubeDownloadsEnabled` is actually
    on, so a party with that kill switch off never gets pointed at a feature they can't use.
    There's deliberately no in-app media-folder picker yet to link to from this
    message — `MEDIA_DIR` is still launcher/env-var-only (see the `launch.bat` entry
    above); a right-click "Set media folder" option on the tray icon is a planned follow-up
    for that gap, not part of this fallback.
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
- **QR code / host display** (`src/hostInfo.js`, `src/idleScreen.js`, implemented):
  `buildHostInfo()` resolves a LAN URL once at boot — tries the platform adapter's hotspot
  IP detection first, then falls back to scanning `os.networkInterfaces()` — and renders
  it as a QR code (`qrcode` package, data URL, no network call), for `GET
  /api/admin/display-info` (intentionally public, not gated), which the control-center
  page's in-app QR modal fetches. There used to be a *second* consumer of this — a
  separate `public/host.html` browser page, opened on the host machine and dragged to a
  second monitor/TV — but per explicit request (real feedback: "it's still a 3-window
  layout which sucks") that page is gone entirely; mpv itself (already spawned
  `--fullscreen`, already sitting idle with nothing loaded whenever the queue's empty) now
  shows the join screen, via a generated video rather than a browser page. See the
  Playback orchestrator entry above for the mechanism that loads/swaps it, and `plan.md`'s
  dated Interim section for the full trace of what that took to get working against real
  mpv/ffmpeg. The PIN is not shown on this generated idle screen (nor was it on the old
  `host.html`, by the same earlier explicit request) — it only ever appears in the
  control-center's own in-app QR modal, which is what still reads it from this API
  response.

  **`src/idleScreen.js`'s `buildIdleScreen()`** generates the actual asset once per boot
  (`.cache/idle/idle.mp4`, covered by the existing `.cache/` gitignore entry — no new
  entry needed), via a single `ffmpeg` invocation, following the same `execFile`-based,
  never-throw convention as `src/thumbnails.js`/`src/songIndex.js`'s probe helpers:
  - **Background**: `assets/idle-background.mp4`, a real, pre-rendered 1920x1080/22s/30fps
    video of `host.css`'s old `.idle-blob`/`idle-drift` animation (3 soft blurred circles in
    `--accent`/`--ok`/`--danger`, `ease-in-out` drift+scale, staggered delays) — committed to
    the repo like `public/icons/*.png`, not regenerated at boot. This replaced an earlier
    version of this same feature that tried to approximate the same look purely inside this
    file's own ffmpeg filtergraph (`geq` per-pixel alpha shaped into a circle, `gblur`,
    `overlay` with per-frame sine-wave `x`/`y` expressions) — real user feedback after that
    version shipped was that it "doesn't look as good and \[is\] kinda bloated" next to the
    original CSS version; see `plan.md`'s dated Interim entry for the deferred discussion
    that preceded this rewrite. `scripts/bake-idle-background.js` (a one-off dev tool, not
    run at `npm install`/boot, same category as `scripts/generate-icons.ps1`) is what
    produces that asset: it drives a real headless Chromium via Playwright — at the time this
    script was written, resolved from npx's global cache rather than a project dependency
    (see Commands above); `playwright` has since become a real dependency anyway for the
    idle-overlay feature below, so this script could `require('playwright')` directly
    too now, it just hasn't been changed to — over `scripts/idle-background-source.html`
    (a faithful, hand-ported copy of the old
    `host.css` rule, at a fixed 1920x1080 canvas instead of viewport-relative units), pauses
    every `Animation` returned by `document.getAnimations()` immediately after load, then for
    each of the 660 output frames sets every animation's `currentTime` explicitly and takes a
    screenshot — driving the *real* CSS timing function (still `ease-in-out`, not flattened
    to `linear`) through Web Animations API's own interpolation frame-by-frame, rather than
    recording wall-clock video and hoping frame timing lines up, which is also what makes the
    result loop perfectly seamlessly (frame 660 would equal frame 0 exactly, by construction,
    so it's never actually rendered) with no visible seam once mpv loops the composited
    output. The frame PNGs are then encoded to the committed mp4 via one `ffmpeg -framerate
    30 -i frame-%05d.png ...` call. Rerun this script (needs `npx -y playwright install
    chromium` once first, if Chromium isn't already in npx's cache) only if the animation's
    own look/timing changes — everything downstream (QR/text overlay, audio) doesn't need to
    know or care that the background is now a decoded video input instead of a synthesized
    `lavfi` color source; `buildComposeArgs()` just takes it as its first `-i`.
    `IDLE_DURATION_SECONDS` (22) must stay equal to the baked asset's own duration — the
    compose pass's output `-t` matches it 1:1 rather than looping/trimming, so the two are a
    single source of truth split across two files by construction, not enforced by code.
  - **QR code(s)**: generated as real PNG files via `QRCode.toFile` (not `toDataURL` —
    this needs files on disk to `overlay`, not data URLs), sized to their exact final
    on-screen pixel size up front (see `computeQrLayout()` below — no scaling filter in the
    ffmpeg graph, since scaling a QR bitmap after the fact is exactly the kind of thing that
    quietly softens the fine per-module detail a scanner relies on), then composited via a
    plain `overlay=x=<n>:y=<n>` at literal pixel coordinates (this compose pass's own output
    canvas is a fixed 1920x1080, so there was never a need for `main_w`/`main_h`-relative
    expressions here — mpv scales the whole finished video to the real display later).
  - **No text/drawtext at all anymore** — removed entirely, along with the platform
    adapter's `getSystemFontPath()` call this used to make (that adapter method itself is
    unchanged/still implemented per-OS, just unused by this file now; see below for where
    the text went instead). This used to draw the title and "Scan to join"/"Join WiFi"
    captions via ffmpeg `drawtext`, needing an explicit Windows-drive-letter-colon escape
    (`fontfile='C\:/Windows/Fonts/segoeui.ttf'`, confirmed by actually running it and reading
    the parser error) and a resulting fallback ladder (retry without `drawtext`, then a
    static frame) for when that font path came back `null`. All of that is gone: see the
    "Unified text rendering" entry under the live overlay below for why and where the text
    actually lives now. The one remaining fallback is a single static-frame image (still QR
    only, no text, no audio) if the real video compose itself fails for any reason.
  - **Ambient audio** (added mid-planning, by explicit request — "soothing sounds... half
    volume... background filler, not attention catcher"): 3 detuned `sine` lavfi tones
    mixed (`amix`), `lowpass` + a slow `tremolo` for gentle movement, then `volume=0.5`
    (one named constant, `AMBIENT_VOLUME`, not a scattered magic number) — muxed into the
    same output file so it loops in lockstep with the video once mpv loops the whole thing,
    no separate audio-loop bookkeeping needed.

  **Live "up next" overlay** (`src/idleOverlay.js`, `src/idleOverlayTemplates.js`,
  implemented): a second layer composited on top of the baked idle background/QR/title
  above, showing the current queue live while idle — added because the baked-video
  pipeline can't reasonably show anything that changes mid-party (who's up next, how many
  phones are connected) without a full multi-minute re-bake per change. Grew out of an
  exploratory spike (real numbers/gotchas from that spike kept below, since they're the
  reasoning for why this ended up built the way it did) and is now wired in for real:
  - **Mechanism**: `IdleOverlay` keeps one headless Chromium browser + page alive for the
    server's whole lifetime (`IdleOverlay.create()`, called once in `main()`). On each
    render, it writes a self-contained HTML string (from one of the two templates below) to
    `.cache/idle/overlay-render.html`, navigates the persistent page to it via `file://`
    (not `page.setContent()` — needs its own origin so the page can load the sibling
    font files below with no CORS wrinkles, same reasoning as
    `scripts/bake-idle-background.js`'s existing `page.goto('file://...')` pattern),
    screenshots it with `omitBackground:true` (a transparent PNG — only the actual UI pixels
    are opaque), decodes that to raw BGRA via `pngjs` (a plain per-pixel byte swap, pure JS —
    chosen over shelling out to `ffmpeg` after the exploratory spike measured a surprisingly
    slow ~1.8s for a single still-image `ffmpeg` conversion), and pushes it as one
    `overlay-add` bitmap onto mpv, scaled to the real OSD/window size via a fresh
    `get_property osd-dimensions` call each time (not hardcoded 1920x1080 — see the
    `overlay-add` coordinate-space gotcha below). Deliberately **not** `osd-overlay`/ASS in
    the real implementation — the HTML/bitmap mechanism already covers everything ASS would
    have, with real CSS (pills, layout, web fonts) ASS can't do, so there was no reason to
    carry both mechanisms.
  - **Graceful degradation, matching this app's convention everywhere else**:
    `IdleOverlay.create()` never throws — it resolves `null` if Playwright isn't installed or
    Chromium isn't downloaded, and every caller already treats a `null` idleOverlay as
    "skip it" (same shape as a `null` mpv client elsewhere in this file). The baked
    background/QR from the section above is deliberately **left completely unchanged** and
    still the only thing guaranteed to show — this overlay is additive, not a replacement,
    specifically so the one truly critical feature (people being able to scan a QR and join)
    never depends on Chromium being available. In this degraded mode the QR code(s) show
    with no caption text at all (see "Unified text rendering" below) — a real, accepted
    trade-off: an unlabeled QR code is still scannable, and every other Chromium-dependent
    piece of this feature already disappears the same way.
  - **Unified text rendering, and a real visual bug it fixed** (found by explicit request to
    review the idle screen's look, not by an automated check): a real composited screenshot
    — captured by spawning actual mpv, loading the real baked idle video, pushing a real
    overlay render, and using mpv's own `screenshot-to-file ... window` (the same technique
    as the exploratory spike, not a mockup) — showed the overlay's "up next" song title
    **literally overlapping** the baked video's "Join WiFi" caption text, and in a visibly
    different, mismatched font (the baked text used `platform.getSystemFontPath()`, a plain
    system UI font; the overlay used the committed `Unbounded`/`Manrope` webfonts). Root
    cause: two independently-authored renderers (this file's ffmpeg filtergraph, and
    `idleOverlayTemplates.js`'s CSS) were each guessing at pixel positions with no way to
    know what the other was doing, and a real multi-line "Simon / Take On Me" headline grew
    tall enough to reach into the space the baked captions assumed was theirs. Fixed by
    moving ALL text — the title and the "Scan to join"/"Join WiFi" captions — into the
    overlay exclusively; `idleScreen.js` now composites background + QR code(s) only (see
    above). This gives one renderer, in one font family, responsibility for every visible
    piece of text, and lets the two coordinate systems agree on space through a single
    shared function instead of two hand-tuned pixel guesses: `computeQrLayout({hasAppQr,
    hasWifiQr})` in `idleScreen.js` (exported, along with `WIDTH`/`HEIGHT`/`QR_COLUMN_X`/
    `QR_COLUMN_WIDTH`) returns where each QR actually goes, and both this file's ffmpeg
    `overlay=x=:y=` filter *and* `idleOverlayTemplates.js`'s `renderQrCaptions()` call the
    same function rather than duplicating the numbers. The layout itself reserves an entire
    right-hand column (`x>=1280`) for the QR block, clear of the panel's left/upper region
    (`x<=780`) by 500px — deliberately generous headroom rather than a tight budget, so a
    future longer title/artist/queue-list combination can't reopen the same collision. The
    separate giant centered "Karaoke Queue" title is gone entirely, not just re-styled — it
    was redundant with the panel's own "🎤 Karaoke Night" kicker line, and removing it
    reduced visual clutter as well as fixing the font mismatch. `PlaybackOrchestrator` now
    takes a `qrInfo` constructor param (`{hasAppQr, hasWifiQr, ssid}`, defaulting to "one app
    QR, no WiFi QR" for every existing caller that predates this) so `#renderOverlay()` can
    pass it through to whichever template is active; `src/server.js` computes it from the
    same `hostInfo.url`/`config.wifiSsid`/`config.wifiPassword` that `buildIdleScreen()`
    already uses, so the two describe the same real configuration by construction, not by
    convention.
  - **Supersampled rendering, fixing a real "washed out" text complaint** (same review pass
    as above): comparing a zoomed crop of the overlay's own text against the baked title's
    ffmpeg-drawn text (before the drawtext removal above) showed the overlay's edges were
    measurably softer/blurrier. Root cause: Chromium can't use subpixel/ClearType-style text
    anti-aliasing against a transparent background (`omitBackground:true` — needed so the
    screenshot composites correctly over mpv's video) since that technique needs to know the
    final opaque pixel color; it falls back to plain grayscale-coverage AA, which is
    inherently softer. Fixed by rendering at `SUPERSAMPLE = 2`x the CSS pixel density
    (Playwright's `deviceScaleFactor`) and box-filtering the resulting screenshot back down
    to the real `WIDTH`x`HEIGHT` in `pngBufferToBgra(buffer, factor)` before pushing it to
    mpv — more samples per glyph edge closes most of the gap, the same principle as
    supersampled anti-aliasing anywhere else. The downsample averages in **premultiplied**
    alpha space (each channel scaled by its own pixel's alpha before summing, divided back
    out by the summed alpha) rather than a naive straight-RGB average — a fully-transparent
    neighbor pixel's meaningless RGB bytes would otherwise visibly bleed color into a real
    glyph edge's partially-covered pixels; `test/idleOverlay.test.js` has a dedicated test
    constructing exactly that scenario (opaque white pixel + three transparent "garbage
    color" neighbors) and asserting the result stays pure white. At `factor=1` (the default,
    what every pre-existing 1:1 caller/test still gets) this reduces to the original plain
    byte-swap with no behavior change.
  - **Resize-safe overlay, fixing a real live-resize misalignment bug** (found by explicit
    request to look at the idle screen's quality — "resizing the player misaligns the texts
    and QR codes"; reproduced deliberately, not just taken on faith: spawned real mpv at a
    small window size, pushed a real overlay, then live-resized the window via
    `set_property window-scale <n>` and compared before/after screenshots). Root cause:
    `overlay-add`'s `dw`/`dh` (see the Mechanism bullet above) is a one-shot value baked in at
    push time — mpv does **not** continuously rescale a pushed overlay bitmap the way it
    rescales its own video layer on a window resize, so a resized window left the overlay's
    text/QR captions at their old scale/position while the correctly-rescaling background
    moved underneath them. Fixed generically, not just for the boot-time size: `initialize()`
    now sends `observe_property <id> osd-dimensions` once mpv is connected (only when an
    `idleOverlay` actually exists — no point watching anything otherwise), and
    `#onMpvEvent()` treats a `property-change` event named `osd-dimensions` as another
    idle-only overlay-refresh trigger (`#scheduleOverlayRefresh()`, the same debounce every
    other trigger already goes through) — `idleOverlay.render()` already re-queries
    `osd-dimensions` fresh on every call (see the Mechanism bullet), so no change was needed
    there at all, just a reason to call it again. Verified fixed the same way the bug was
    found: real mpv, real resize, before/after screenshots — the second one now stays
    correctly aligned with the rescaled background.
  - **Modern, minimalist QR presentation, replacing a bare QR PNG blitted onto the video**
    (found by explicit feedback — "the qr codes still look really generic, make them more
    modern but still minimalistic"): each QR now sits on a soft, flat, rounded-corner card
    (`src/qrCard.js`'s `renderQrCardBuffer()` — off-white, matching the overlay panel's own
    `--text` tone, so the two independently-rendered layers still read as one design
    language) instead of a stark white square with hard corners. Deliberately **no drop
    shadow** — flat/borderless framing reads as more minimalist than a skeuomorphic shadow
    would, which also matters here for a second reason: shadows would need real alpha-blend
    math baked into a *static* video frame with no actual light source behind it, versus a
    plain rounded rect's much simpler one-shape anti-aliased edge. `renderQrCardBuffer()` is
    pure JS pixel math via `pngjs` (a rounded-box signed-distance function — the well-known
    Inigo Quilez formula — evaluated per pixel, `test/qrCard.test.js` covers both the SDF
    itself and the rendered corner/edge/center alpha values) — **deliberately not a headless-
    browser render**, even though one is already available for the "up next" overlay: the
    actual QR/background compositing must keep working with zero Chromium dependency (see the
    Graceful degradation bullet above), and this is simple enough geometry that it doesn't
    need one. The QR's own modules were also recolored from pure `#000` to a near-black
    `#20222b` (`QR_DARK_COLOR`) via `qrcode`'s own `color.dark` option — still extremely high
    contrast against the pure-white (`color.light`, kept as `#ffffff` — the tint lives in the
    card, not the QR itself, so scan reliability is never a question) card background, just
    tonally consistent with the rest of this app's palette instead of a generic default. The
    QR's own square corners are deliberately left untouched (only the card behind it is
    rounded) — rounding a QR's own outer frame risks clipping real modules near the corners
    on a real scanner, not just decorative quiet-zone whitespace, which isn't a risk worth
    taking for a cosmetic change on this app's single most functionally critical element.
    `computeQrLayout()` (see the Unified text rendering bullet's `computeQrLayout` — now
    returns a `padding` field too) reserves comfortable, uncramped card sizes (420px single-QR,
    360px dual-QR, both well clear of the 560px-wide reserved column) rather than nearly
    filling the available space the way the original bare-QR sizes did.
    `renderQrCaptions()`'s own caption text is positioned above each *card* now, not just the
    raw QR — and needed its own real fix along the way: `.qr-caption`'s `<p>` tag had no
    `margin:0` override (unlike `.eyebrow`/`.subline` elsewhere in the same file, which already
    do), so the browser's default paragraph margin pushed the rendered caption down into the
    card below it — caught by an actual composited screenshot showing "Scan to join" visibly
    overlapping QR modules, not by code review; every other real-content `<p>` in this file
    already resets its own margin explicitly for exactly this reason, this one had just been
    missed.
  - **Real, no-network fonts**: `assets/fonts/*.ttf` (Unbounded, Manrope, Space Mono —
    genuine static files, same `raw.githubusercontent.com/google/fonts` source as the spike
    found, committed like `assets/idle-background.mp4`) referenced via `@font-face src:
    url('file:///...')` in `idleOverlayTemplates.js`. Deliberately **not** a live
    `fonts.googleapis.com` `@import` (which the spike used) — this app is designed to run
    fully offline on a LAN hotspot (see the Core architectural rule section), and a
    render-time Google Fonts fetch would silently degrade to a system-font fallback at a
    real party with no internet, which is exactly the kind of failure that wouldn't be
    caught by a dev machine that happens to have a connection.
  - **Two templates** (`renderRichOverlayHtml`/`renderMinimalOverlayHtml`), selected live via
    the new `idleOverlayTemplate` setting (`'rich'` default, `'minimal'` the alternative —
    same `Settings`/`update()`/WS-broadcast shape as every other flag, a `<select>` in the
    admin panel rather than a checkbox since it's not boolean). Both only ever show data
    genuinely available right now:
    - `connectedCount`: a real open-WebSocket count (`[...wss.clients].filter(c =>
      c.readyState === c.OPEN).length`, recomputed in `attachWebSocketServer` on every
      connection and close, fed to the orchestrator via `setConnectedCount()`) — labeled
      "connected", not "singers", since a connection is a device, not necessarily a
      distinct person.
    - Song title/artist: the same `songIndex.getById()` lookup `#tryAdvance()` already does.
    - `addedBy`: a real, already-existing `Queue` field (`add(songId, addedBy)`, see
      `src/queue.js`) that nothing in the frontend populates yet — there's no guest-identity
      feature (see `docs/feedback.md` 1.1). The rich template shows it when present and
      just omits the name line otherwise, rather than inventing a placeholder for every row;
      the minimal template never shows it at all, by design, for a consistent look
      regardless of whether that field happens to be set on a given item. Deliberately
      **no ETA/countdown** on either template, unlike an earlier design mockup that showed
      one — on the actual idle screen nothing is playing yet, so "starts in Xs" isn't a real
      number here (it would be, on a per-viewer phone screen showing queue position, which
      is a separate, not-yet-built idea).
  - **Debounced, not rendered per event** (`OVERLAY_REFRESH_DEBOUNCE_MS = 400` in
    `playbackOrchestrator.js`): several rapid triggers (a burst of queue adds, a run of WS
    reconnects from `initVisibilityResync()`) coalesce into one render via a trailing
    `setTimeout`, since a render is a real headless-browser screenshot, not free.
    `PlaybackOrchestrator` refreshes the overlay whenever the queue changes, settings change
    (covers `idleOverlayTemplate` flipping live with no dedicated listener needed), the
    connected count changes, or the idle screen is first entered — all gated on
    `!this.#nowPlaying`, and `idleOverlay.clear()` (`overlay-remove`) is called the moment a
    real song actually starts, best-effort like every other mpv call in that file.
  - **Verified against the real thing, not just fakes**: `test/idleOverlay.test.js` and
    `test/idleOverlayTemplates.test.js` cover the pure pieces (the BGRA byte-swap, both
    templates' HTML output — empty-queue states, `addedBy` present/absent, escaping,
    referencing the local font files and never `fonts.googleapis.com`);
    `test/playbackOrchestrator.test.js` covers the debounce/clear/connected-count wiring
    against a fake `IdleOverlay`. On top of that, a real end-to-end run (real mpv, a real
    `IdleOverlay` with a real headless Chromium, the real committed fonts, the real baked
    background) confirmed both templates actually render correctly composited over the real
    background loop, and that switching `idleOverlayTemplate` live via `settings.update()`
    updates the on-screen result — `IdleOverlay.create()` itself (browser launch, no page
    render yet) took ~1.3s warm in that run, and each full render (page navigate + font
    load + screenshot + BGRA decode + IPC push) settled well under the 900ms this session
    waited for it, a large improvement over the original spike's ~9.3s figure — which makes
    sense, since that figure was a *cold* run (fresh Chromium launch every time); keeping
    one browser/page alive for the server's lifetime, as the real implementation does, was
    exactly the mitigation the spike's own writeup called for.
  - **A real, unrelated bug found while wiring this in**: verifying via `npm test` uncovered
    a pre-existing hang in `POST /api/youtube/download` — see the Test-writing gotcha entry
    near the top of this file (the sixth one) and the YouTube download fallback section
    below for the fix; it's unrelated to the overlay feature itself, just surfaced by
    actually running the full suite on this real dev machine.

  Exploratory-spike history (the reasoning behind the design above), against the real
  installed mpv build (v0.41.0-244):
  - `osd-overlay` (ASS text) and `overlay-add` (raw bitmap) both work over the same
    `MpvClient` IPC connection this file already uses elsewhere, confirmed via
    `screenshot-to-file ... window` (not just "no IPC error"). `osd-overlay` itself resolves
    in ~12-30ms. Two gotchas, confirmed against mpv's own `ipc.rst`/`--input-cmdlist`
    output: it requires the *entire* JSON-IPC `"command"` field to be a single
    named-argument object (`{"command": {"name": "osd-overlay", "id": 1, ...}}`), not the
    `["osd-overlay", {...}]` shape every other command here uses (two other plausible
    shapes both failed with confusingly different "invalid parameter" messages first); and
    `overlay-add`'s `x`/`y` are actual **window pixels at current window size**, unlike
    `osd-overlay`'s resolution-independent `res_x`/`res_y` — a naive 1920x1080-relative
    position rendered silently off-screen against a smaller test window, no IPC error
    either way (this is why the real implementation above always re-queries
    `osd-dimensions` rather than hardcoding a resolution).
  - ASS's own styling is real but limited (no flexbox/pills/rounded badges) — confirmed by
    comparing a plain `osd-overlay` render against an HTML/CSS mockup of the same content.
    The HTML → transparent-PNG → `overlay-add` path (what actually shipped, see above) was
    spiked as the fix, and a cold, unoptimized run (fresh Chromium launch + font fetch each
    time) measured ~9.3s — which is what motivated keeping one browser/page alive for the
    server's lifetime rather than launching fresh per render, now confirmed to actually
    bring the per-render cost down (see the real end-to-end numbers above).

  **WiFi QR** (`wifiQrDataUrl`/`ssid`, only present when both are configured): a WiFi-join
  QR only ever joins the network — there is no way to chain it into also opening a URL
  afterward, so it's shown as a *second*, separate QR code alongside the existing app-join
  one on the idle screen, not merged into one. `buildWifiQrPayload(ssid, password)` builds the
  standard `WIFI:T:WPA;S:...;P:...;;` payload (`escapeWifiField()` escapes the field
  delimiters `\ ; , " :`). `ssid`/`password` come from `config.local.json` (`wifiSsid`/
  `wifiPassword`, read via `src/config.js`'s `loadConfig()`) — **not** autodetected, because
  there's no clean scriptable way to read Windows Mobile Hotspot's actual SSID/password back
  out (unlike the *IP*, which `platform/windows.js` already detects); a registry-based read
  exists but is undocumented and version-fragile, so manual entry was chosen over that risk.
  This used to be a one-time `launch.bat` prompt persisting `WIFI_SSID`/`WIFI_PASSWORD` via
  `setx`; switched to a plain gitignored JSON file (`config.local.json`, seeded from the
  checked-in `config.example.json` on first `launch.bat` run) by explicit request — editing
  a text file is simpler than the old two-sequential-`set /p` flow (which had its own
  real, documented cmd.exe quirks, see the `launch.bat` entry below), and this is a hotspot
  password, not a secret worth more ceremony than that. `src/config.js`'s `loadConfig()`
  takes an optional path param (defaults to `CONFIG_PATH`) purely so tests can point it at a
  temp file instead of the real repo-root one; missing/invalid JSON both resolve to `{}`,
  same graceful-degradation convention as everything else here.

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
  `express.static`. Search tab (debounced `GET /api/songs?q=`, tap **anywhere on the row**
  to add, not just the small "+" button — the button stays as a visual affordance but the
  whole `.song-item` is the tap target, per real-user feedback that just the button was too
  fiddly on a phone; a successful add also flashes the button to a green checkmark for ~1.5s
  via `flashAdded()`, on top of the toast, which is easy to miss) and Queue tab (live via
  WebSocket, remove buttons — tapping the row itself does *not* remove, unlike Search's
  tap-to-add, since an accidental removal is a worse mistake than an accidental add;
  Sortable.js-driven drag-and-drop reorder posting the new id order to `POST
  /api/queue/reorder` and refetching on a 409 conflict, speed/key sliders).

  A persistent bottom "now playing" bar (`#now-playing-bar`, Spotify-style — thumbnail,
  title/artist, play/pause + skip) replaced the old Queue-tab-only Now Playing card; it's a
  sibling of `<main>`, so it's visible on every tab, not just Queue. Driven by the
  `nowPlaying`/`paused` WS messages from `PlaybackOrchestrator`. Hidden whenever
  `!state.nowPlaying || !state.settings.showNowPlayingBar`; its thumbnail (`<img
  src="/api/songs/:id/thumbnail">`) additionally hidden unless
  `state.settings.showThumbnailInNowPlayingBar && song.hasThumbnail` — two independent
  settings, not one, since an admin might want the bar without the art specifically. The
  play/pause button reflects `state.paused` (icon swap) and posts `{paused: !state.paused}`
  to `POST /api/playback/pause`; both it and the skip button are `disabled` whenever
  nothing's playing, regardless of admin/permission status.

  **When `showNowPlayingBar` is off, the current song doesn't just disappear** —
  `renderNowPlayingQueueRow()` in `app.js` renders it as a highlighted row
  (`.now-playing-item`, tinted via an accent border) at the top of the Queue tab's list
  instead, with the same play/pause/skip controls, gated by the same
  `.playback-controls-only` class. This row isn't a real `state.queue` entry (the playing
  song is already dequeued, see the Playback orchestrator entry above) — it's synthesized
  fresh in `renderQueue()` and excluded from both Sortable (`filter: '.now-playing-item'`,
  it also has no `.drag-handle` so it can't be dragged) and `onQueueReordered()`'s
  `orderedIds` collection (`:not(.now-playing-item)`) — it must never be sent as part of a
  reorder payload, since the server has no matching queue-item id for it. Its play/pause/
  skip buttons (`data-queue-playpause`/`data-queue-skip`) are handled by the same delegated
  `#queue-list` click listener as the remove button, calling the same `togglePause()`/
  `skipSong()` helpers the bottom bar's own buttons call — one action, two possible trigger
  points, not two implementations.

  **All client state (`state.queue`/`settings`/`playback`/`nowPlaying`) comes only from the
  WebSocket connection's four-message burst** — there's no separate REST-based initial/resync
  load. A real bug traced to this: a queue row stayed visible (and 404'd on delete) after its
  song had already started playing, most likely because a backgrounded phone tab (screen
  locked, app switched away — the normal way this gets used) silently missed the `queue`
  broadcast while suspended, without the socket ever firing `close`. Two fixes, not verified
  against a real backgrounded session but the best-fit explanation for the symptom (see
  `plan.md`'s dated Interim section): the remove handler now `refreshQueue()`s on a 404 instead
  of leaving the dead row in place (same refetch-and-retry shape the 409-reorder-conflict path
  already used), and `initVisibilityResync()` forces a fresh WebSocket connection — re-triggering
  the full four-message burst — on every `visibilitychange` to `visible`, with `activeWs`
  tracking in `connectWebSocket()` so the superseded old socket's own `close` handler knows not
  to also schedule a redundant reconnect.

  **Icons are inline SVG (`ICONS` in `app.js`, `currentColor`-filled), not emoji** — play,
  pause, and skip specifically; a real user report was that the emoji glyphs (⏸ ⏭) looked
  bad on iPhone (inconsistent rendering/sizing across platforms). `.icon-button`'s existing
  `color`/flex-centering CSS was already exactly what an SVG icon needs, no new styling
  required. The theme toggle's sun/moon emoji were left alone — not part of this complaint,
  and a deliberate light/dark visual cue elsewhere in this file already.

  The admin settings panel gained three more checkboxes (`restrictPlaybackControlsToAdmin`,
  `showNowPlayingBar`, `showThumbnailInNowPlayingBar`), wired through the same generic
  `SETTINGS_CHECKBOXES` map in `app.js` as `restrictQueueControlsToAdmin`/`autoAdvance` —
  add a future settings checkbox there rather than writing another one-off wiring block.

  Three distinct visibility conditions now, driven by different state, easy to conflate:
  - `.admin-only` (CSS class + `body.is-admin`, driven purely by `state.isAdmin`) — the
    speed/key sliders and the admin settings panel (`.admin-settings`). Always admin-only,
    unaffected by either setting below.
  - `.queue-controls-only` (CSS class + `body.queue-controls-visible`, driven by
    `queueControlsVisible()` = `state.isAdmin || !state.settings.restrictQueueControlsToAdmin`)
    — the drag handle and remove button on each queue item.
  - `.playback-controls-only` (CSS class + `body.playback-controls-visible`, driven by
    `playbackControlsVisible()` = `state.isAdmin || !state.settings.restrictPlaybackControlsToAdmin`)
    — the play/pause and skip buttons in the now-playing bar. Added alongside the queue one
    above, same shape, deliberately a separate setting/class rather than reusing
    `.queue-controls-only` — restricting queue reordering and restricting playback
    transport are independent asks.

  Both of the settings-driven conditions default to visible/open; an admin can restrict
  either via its own settings-panel checkbox, which `POST`s to `/api/settings` and relies
  on the WS `'settings'` broadcast (not an optimistic local update) to actually change
  `state.settings` and re-render — keeps one source of truth. All three conditions use the
  same "stays in the DOM, CSS-hidden" approach (simpler than conditional templates) plus
  Sortable's own `disabled` option as a second layer for the drag case.

  The header's Admin button opens a PIN-entry modal (`#admin-modal`) wired to
  `src/auth.js`'s login flow; a successful login's token is cached in `localStorage` and
  re-checked against `GET /api/admin/session` on every page load (a stale token from a
  previous server run gets silently cleared, not surfaced as an error). A QR button
  (`#qr-toggle`) opens a modal (`#qr-modal`) fetching the same public
  `GET /api/admin/display-info` that mpv's own generated idle screen is built from (see
  the QR/host-display entry above) — added by explicit request so a phone in-hand doesn't
  need to walk over to the TV to find the join code.

  A theme toggle (`#theme-toggle`) switches `<html data-theme>` between `light`/`dark`,
  persisted to `localStorage`; with nothing stored yet it follows
  `prefers-color-scheme` once, then always explicit after the first toggle — a plain
  two-state toggle, not a three-way light/dark/system picker, per what was asked for.
  `styles.css`'s custom properties are light-first at `:root`, with a
  `prefers-color-scheme: dark` media query (guarded `:not([data-theme="light"])`) and an
  explicit `[data-theme="dark"]` block providing the same dark values — the redundancy
  is deliberate (the explicit block must win over the media query once the user has
  toggled). Any new themed color needs both blocks kept in sync, not just one.

  **Installable PWA** (`public/manifest.json`, plus `<head>` additions in `index.html`):
  "Add to Home Screen" on iOS/Android now launches full-screen with no browser chrome, its
  own name, and its own icon, instead of just bookmarking a browser tab — added by explicit
  request after a brainstorm. No service worker/offline caching (deliberate: this app is
  inherently live/online-only, WebSocket-driven, so there's nothing useful to serve offline
  and a cache layer risks stale UI against a live server). iOS Safari needs its own
  `apple-mobile-web-app-*` meta trio, not just the manifest's `display: "standalone"` — see
  `plan.md`'s dated Interim section for the full trace, including the `env(safe-area-inset-*)`
  CSS additions to `.app-header`/`.now-playing-bar` that `apple-mobile-web-app-status-bar-style:
  black-translucent` requires. The icon (a simple mic glyph on `--accent` purple,
  `public/icons/*.png`) is generated by `scripts/generate-icons.ps1` via .NET's
  `System.Drawing`, not by rasterizing `public/icons/icon.svg` (the hand-authored reference)
  — the ffmpeg build on this machine has no working SVG decoder, confirmed by trying it, and
  this avoids a new npm dependency for a one-off static asset; re-run that script if the
  design/accent color ever changes. **Not verified on a real iPhone** — confirmed the new
  static files (`/manifest.json`, `/icons/*.png`) actually serve correctly against a real,
  briefly-started production server, but the actual "Add to Home Screen" → standalone-launch
  behavior needs confirming on a real device.

  **Chrome-for-iOS shows a generic letter-avatar icon instead of the real one, unlike Safari**
  (found by explicit real-device report, not assumed): Safari's own "Add to Home Screen"
  already picks up `apple-touch-icon.png` correctly, but Chrome for iOS has its own, separate
  "Add to Home Screen" implementation (a different feature from Safari's, despite both running
  on the same underlying WebKit engine Apple requires every iOS browser to use) that doesn't
  reliably read either `apple-touch-icon` or `manifest.json`'s `icons` the same way. The most
  likely root cause (researched, not confirmed on a real device — this app has no way to test
  against real Chrome-for-iOS in this environment): Chrome's standard installable-web-app
  criteria, which its manifest-icon path relies on across every platform, requires a secure
  context (https, or literally `localhost`) — this app is deliberately plain HTTP on a LAN
  hotspot with no TLS (see "Explicitly out of scope" below), so it can never satisfy that,
  while Safari's older, simpler bookmark-icon behavior has no such requirement. There is no
  icon file this app can ship that fixes that gap from Chrome's side — serving over HTTPS
  would mean either a self-signed cert every guest's phone would have to manually trust (bad
  UX for a drop-in party guest) or genuine internet-facing exposure, both explicitly out of
  scope for this app. Two real changes made anyway, since a partial improvement is still worth
  having: (1) `index.html` now declares explicit-sized regular favicons (`sizes="192x192"`/
  `"512x512"`, reusing the same PNGs `manifest.json` already references, plus a legacy
  `rel="shortcut icon"`) alongside the original bare 32px one — on the chance a non-installable
  bookmark/shortcut icon path (Chrome's or any other browser's) picks its icon from regular
  favicons rather than `apple-touch-icon`/manifest and was simply never offered anything larger
  than 32px to work with; genuinely zero risk to Safari's already-correct result, since it
  doesn't touch `apple-touch-icon` at all. (2) `initInstallBanner()`
  (`public/app.js`) now detects an iOS browser that is NOT Safari (checking for each other iOS
  browser's own added user-agent token — `CriOS`/`FxiOS`/`EdgiOS`/`OPiOS` — since every iOS
  browser's UA also contains "Safari" itself, Apple requiring the shared WebKit engine) and
  shows a different banner message (`install.iosNonSafariBannerText`, all three locales)
  telling that visitor to open the page in Safari first for the correct icon, rather than the
  generic install instructions. This is a real, targeted mitigation for the one thing actually
  within this app's control — which browser a guest uses — not a fix for Chrome's own
  behavior. Whoever next has access to a real Chrome-for-iOS device: confirm whether the
  favicon-size change alone made any difference before assuming HTTPS is strictly required.

  **`#install-banner`** (`app.js`'s `initInstallBanner()`): nudges toward installing, since no
  browser on any platform lets a page auto-trigger its own install flow (from a QR scan or
  otherwise) without a real in-page user gesture — this is the closest achievable substitute,
  not a workaround for that limit. iOS gets text instructions only (Safari has no install API
  to call); Android/Chrome gets a real **Install** button wired to the browser's own
  `beforeinstallprompt` event, so tapping it shows the actual native install dialog rather than
  more instructions. Dismissed state and "already running standalone" both suppress it,
  persisted the same per-viewer `localStorage` way as the theme/language pickers.

  Now also gated by `settings.installBannerEnabled` (default OFF, admin opt-in — see the
  Settings entry above), added by explicit request. This is a separate axis from the
  per-viewer dismissed/standalone checks, not a replacement for them, and it's the one
  reactive to a live WS change (a viewer's own dismissal is permanent for that viewer
  regardless). `initInstallBanner()` still runs once at `DOMContentLoaded`, before the
  WebSocket's first `settings` broadcast has necessarily arrived, so it no longer decides
  visibility directly — it now only tracks per-viewer *eligibility*
  (`installBannerEligible`: iOS detected, or Android's `beforeinstallprompt` actually
  captured) and calls a new `updateInstallBannerVisibility()`, which ANDs eligibility against
  `!dismissed && state.settings.installBannerEnabled` and is the only place that actually
  sets `banner.hidden`. That function is called from every place eligibility or the setting
  can change: inside `initInstallBanner()` itself (iOS/Android eligibility), `dismiss()`, and
  the WS `'settings'` message handler in `connectWebSocket()` (alongside the existing
  `updatePlaybackControlsVisibility()`/`updateDownloadsVisibility()` calls there) — so
  toggling the setting live in the admin panel shows/hides the banner for every already-open,
  eligible, non-dismissed tab immediately, no reload needed, same as every other setting in
  this app.

  **YouTube search/download UI** (see the YouTube download fallback entry above for the
  backend side): originally a permanently-visible "Search YouTube" button under the local
  results list — **replaced after real user testing** (a standalone button that's always
  there, regardless of whether local search even ran, read as pointless clutter; and
  clicking it with `yt-dlp` not yet installed silently did nothing, no error, no feedback —
  see the `ytDlpAvailable` entry in the backend section above for the root cause) with a
  highlighted `<button id="youtube-search-prompt">` nested *inside* `#search-empty`
  (`.youtube-search-prompt`, solid accent fill unlike the outline style used elsewhere, "to
  emphasize actionability" per explicit request) — it only appears once local search has
  actually come up empty for a real query, computed fresh in `renderSearchResults()`
  alongside the existing empty-state text: `songs.length === 0 && nonSpaceLength(query) >= 2
  && state.settings.youtubeDownloadsEnabled` (the 2-non-space-character minimum is also an
  explicit request — a 1-character query is too noisy to bother `yt-dlp` with).
  `updateYoutubeVisibility()` (the kill switch's live-WS-broadcast handler) is now just a
  thin wrapper that re-runs `renderSearchResults(state.lastSongs)`, since the prompt's
  visibility already depends on that setting as one of its three conditions — no separate
  toggle-and-clear logic needed. Clicking the prompt calls `GET /api/youtube/search?q=` with
  the current search box's query and renders results into `#youtube-results` (an explicit
  action, not fired on every keystroke like local search — yt-dlp search is much slower),
  reusing the existing `.song-list`/`.song-item` markup; the response's `ytDlpAvailable` flag
  (see backend section) drives which message `#youtube-empty` shows on a zero-result response
  — `youtube.resultsEmpty` ("No YouTube results.") when `yt-dlp` genuinely found nothing,
  `youtube.notAvailable` ("yt-dlp isn't installed on the host") when it isn't — previously
  this distinction didn't exist and both cases looked identical (silently nothing). Tapping a
  result opens `#youtube-confirm-modal` (same `.modal-overlay`/`.modal`/`.modal-actions`
  structure as `#admin-modal`/`#qr-modal`), prefilled via `splitYoutubeTitle()` (a simple
  client-side `" - "` split of the video title, good enough for an editable starting point —
  same convention this library's own filenames already use). The modal's actual Download
  button carries a `downloads-only` CSS class (mirroring
  `.queue-controls-only`/`.playback-controls-only` exactly — a `display: none` default,
  `display: revert` under a `body.downloads-visible` class driven by a new
  `downloadsVisible()` helper); everyone can search/preview regardless. On confirm, the
  button shows a disabled "downloading" text state (no live progress, see the backend entry
  above) then closes + toasts on success or shows the error inline on failure. Two new
  checkboxes (`youtube-downloads-enabled-checkbox`/`restrict-downloads-checkbox`) slot into
  the existing `SETTINGS_CHECKBOXES` map exactly like the five that already existed.
  `#youtube-results` reuses `.song-list`, which sets its own `display: flex` — toggling it
  via `hidden` hit the same `[hidden]`-vs-own-`display` gotcha documented elsewhere in this
  file (`.song-list[hidden] { display: none }` was added to `styles.css` to fix it); giving
  `.empty-state` (shared by `#search-empty` and `#youtube-empty`) its own `display: flex` —
  needed to stack the empty-state text above the new prompt button — hit the exact same
  gotcha a second time in the same pass (`.empty-state[hidden] { display: none }` fixes it).
  `#youtube-confirm-thumb`/labels deliberately avoid setting their own `display` where
  they're toggled via `hidden`, sidestepping the gotcha instead of needing another override.

  `public/app.js` structures its pure helpers (`escapeHtml`, `formatSpeed`, `formatKey`,
  `songLabel`) to also load under `node:test` (checks `typeof document === 'undefined'`
  and exports via `module.exports` in that branch) — see `test/app.test.js`; that's the
  only part of the frontend with automated test coverage, since there's no DOM-testing
  library (jsdom etc.) in the project. Verified manually with Playwright (driven ad hoc
  from its global npx cache — see Commands above) at both desktop and iPhone-13 viewport
  sizes, in both themes, and across two isolated browser contexts to confirm a
  guest-session's WS-driven UI actually reacts to another (admin) session's settings
  change; screenshots aren't kept in the repo. The YouTube search/download flow above was
  verified the same way, end to end against a real browser (not just the route-level tests):
  search → results → confirm-modal prefill → download → toast → auto-queued-in-Queue-tab,
  plus both new settings actually gating the Download button/search entry point live via a
  WS broadcast with no page reload required.

  **"Warm Room" visual redesign + app-shell restructure** (2026-09-12, from a Claude Design
  canvas handoff — see `docs/feedback.md` 1.6 and `plan.md`'s dated Interim section for the
  original request and the design-handoff prompt that produced it): a full re-skin plus a
  structural change to where controls live, not just new colors.
  - **Design tokens/fonts**: `styles.css`'s `:root` custom properties changed values (kept
    the same names — `--bg`/`--surface`/`--surface-2`/`--text`/`--text-dim`/`--accent`/
    `--danger`/`--ok`, plus one new one, `--accent-2`, a warm amber used for the Key and
    Intermission sliders specifically, to visually distinguish "special" parameters from the
    primary purple `--accent`) to a warm sand/off-white palette (light) and a near-black warm
    palette (dark), replacing the old cool gray/purple pairing 1:1 — no other CSS needed to
    know a redesign happened. Now sets real `@font-face` rules (Unbounded/Manrope/Space Mono)
    pointing at `/assets/fonts/*.ttf` — the same files already committed for the idle-screen
    overlay (see `src/idleOverlayTemplates.js`) — via a new `app.use('/assets',
    express.static(...))` mount in `src/server.js` (serves all of `assets/`, fonts and
    avatars both, over real HTTP for the guest webapp; the idle overlay's own use of these
    same files via `file://` URLs for headless-Chromium rendering is unrelated and unchanged).
    Light mode still uses layered shadows for depth (no borders); dark mode drops the shadows
    for a flat `rgba(255,255,255,.05)` hairline border instead, per the design spec sheet —
    both are expressed as parallel selector lists in `styles.css` (one under `:root[data-theme="dark"]`,
    one under the `prefers-color-scheme` media query), same duplication pattern the theme
    tokens themselves already used before this change.
  - **Header restructured**: the old five-item right-hand cluster (language `<select>`, theme
    toggle, QR button, text "Admin" button, connection dot) is now just three items —
    connection dot, a settings button (`#settings-toggle`, opens `#settings-modal`), and a
    placeholder account avatar (`#account-toggle`, opens `#account-modal`) pinned as the
    rightmost element per the original request. The app-mark badge next to the title now
    reuses `public/icons/icon.svg`'s exact mic geometry as an inline SVG instead of the old
    🎤 emoji — no emoji anywhere in this redesign, matching the design spec's icon guidance.
  - **Settings bottom sheet** (`#settings-modal`, new): replaces the old `.admin-settings`
    block that used to sit inline in the Queue tab, and absorbs what used to be three
    separate header buttons. Two groups: "This device" (language, a 3-way Appearance
    control, "Scan to join" — open to every viewer, since guests need these too) and "Party
    rules" (admin-gated via the existing `.admin-only` class, unchanged mechanism — just a
    new location) holding the same nine settings controls as before, same element ids, so
    `SETTINGS_CHECKBOXES`/`updateAdminSettingsPanel`/`initAdminSettings` in `app.js` needed
    no changes at all beyond a new toggle-switch look for the checkboxes themselves (pure
    CSS, via `appearance:none` on the existing `<input type="checkbox">` — no markup or JS
    changes). The old "Admin" header button's exact role (tap to open the PIN modal when
    logged out, tap to log out when already admin) now lives on a small pill inside this
    sheet's own header (`#settings-admin-pill`) instead of a top-level button — same
    `updateAdminUI()`/`initAdmin()` logic, just re-targeted to the new element id.
  - **Appearance is now a real 3-way Auto/Light/Dark control**, not the old binary sun/moon
    toggle. "Auto" is implemented as *no* `data-theme` attribute at all — deliberately the
    same untouched state this app already had before any theme control existed — so it needs
    no new CSS and reacts live to the OS theme changing with zero JS, purely through the
    `@media (prefers-color-scheme)` block that was already there. `initTheme()`/`applyTheme()`
    were rewritten around this tri-state, storing `'auto'`/`'light'`/`'dark'` in the same
    `karaoke.theme` localStorage key as before (a stored value that isn't `'light'`/`'dark'`
    — including nothing stored at all, for anyone who used this app before this change —
    reads back as `'auto'`).
  - **Admin PIN modal now shows four visual digit boxes** (`.pin-box`, decorative) instead of
    one plain wide text input. Mechanism: the real `<input id="admin-pin-input">` is still
    exactly the same functional 4-digit numeric input as before (still gets focus, still gets
    the phone's numeric keyboard, still handles paste/backspace/Enter normally) — it's just
    made invisible (`opacity:0`) and stretched to cover the whole box row, so every existing
    keyboard/paste interaction keeps working unchanged; a new `updatePinBoxesDisplay()` just
    mirrors its `.value` into the four boxes on every `input` event, plus a CSS `::after`
    blink animation on whichever box is next to be filled. `submitPin()`/session-check logic
    is completely untouched.
  - **Placeholder account/avatar picker** (`#account-modal`, new — see `docs/feedback.md`
    1.6): a name field plus a grid of avatar choices sourced from `assets/avatars/*.jfif`
    (candidate avatars already committed in an earlier session for exactly this, see that
    folder's `avatar_style_guide.md`), persisted to `localStorage`
    (`karaoke.profileName`/`karaoke.profileAvatar`) — same per-viewer-convenience shape as
    the theme/language pickers, explicitly **not** wired to any backend or to `Queue.add`'s
    existing `addedBy` field yet (see `docs/feedback.md` 1.1's "give guests a session
    identity" — this is the UI surface for that, built ahead of the actual hookup, not the
    hookup itself). The header avatar button shows an illustrated default silhouette (plain
    inline SVG, no asset file) until a real avatar is chosen.
  - **Real per-row thumbnails in Search and Queue**, not just the now-playing bar. Local
    search results and queue rows now render `<img src="/api/songs/:id/thumbnail">` when
    `hasThumbnail` is true (same endpoint the now-playing bar already used) and a plain
    diagonal-stripe CSS placeholder otherwise (`.song-thumb-placeholder` — most files in this
    library have no embedded art at all, see the Song index entry above, so this avoids a
    guaranteed-404 image request for the common case). This needed one small, additive
    backend change: `enrichQueueSnapshot()` in `src/server.js` now also spreads in
    `hasThumbnail: Boolean(song?.hasThumbnail)` for every queue item (previously only
    `title`/`artist`) — `item.songId` was already present on every queue item via the
    existing `{...item, ...}` spread, just unused by the frontend until now.
  - **Custom-filled range sliders**: the native `<input type="range">` for Speed, Key, and
    Intermission now shows a colored fill up to the thumb (impossible with a bare native
    range input) via a `--fill-start`/`--fill-end`/`--fill-color` CSS custom-property trick —
    a plain `linear-gradient` background whose stops are set from JS
    (`setRangeFill(input, {centered, color})`) on both `input` (live drag) and every
    server-driven re-render. Key uses `centered: true` (fills from the 50% midpoint outward
    in either direction, since its value can be negative or positive) and the new
    `--accent-2` color; Speed and Intermission fill from 0% in `--accent`/`--accent-2`
    respectively.
  - **Icon set replaced**: `ICONS` in `app.js` (play/pause/skip/playing) plus new `add`/
    `added`/`remove` entries now match the design's outlined-stroke style (play/pause stay
    solid, since they sit on a solid accent-colored circle; skip/add/remove are 1.7-2.2px
    round-cap outlined strokes) — replacing the old plain `+`/`×`/`✓` text glyphs on the add/
    remove/flash-confirmation buttons, which needed `flashAdded()` changed from swapping
    `textContent` to swapping `innerHTML` (a glyph is now markup, not a character).
  - **Verified two ways**: the full automated suite (`npm test`, 224 tests, including
    `test/i18n.test.js`'s key-parity check against the ~20 new translation keys this added
    across all three locales) plus a manual Playwright pass across light/dark theme ×
    desktop/mobile viewport for Search (empty + YouTube-prompt state), Queue, the settings
    sheet (both logged-out and logged-in-as-admin), the PIN modal, and the account modal —
    zero console errors in any combination. Screenshots aren't kept in the repo, same
    convention as every other manual Playwright pass in this file. Critically, this
    verification pass was built directly against `createApp()`/`attachWebSocketServer()`
    (the same pattern `test/server.test.js` uses), never against a real `node src/server.js`/
    `npm start` — see the new warning in the mpv process entry above for exactly why that
    distinction matters on this specific app.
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
