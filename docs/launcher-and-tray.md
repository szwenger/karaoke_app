# Launcher / tray details

Background for `launch.bat`, `scripts/launch-tray-hidden.vbs`, `scripts/tray.ps1`. Moved
out of CLAUDE.md to save tokens — read this before touching any of those three files.

## launch.bat

Windows double-click launcher: first run opens a native folder picker (WinForms
`FolderBrowserDialog` via `powershell.exe -STA`) to set `MEDIA_DIR`, persisted via `setx`;
falls back to a typed `set /p` prompt if the dialog is cancelled or PowerShell isn't
reachable. **Not verified end-to-end** — sandboxed tool environments have no interactive
window station for the modal dialog to render into (`ShowDialog()` blocks forever there,
confirmed by hanging it deliberately). The batch-side capture/normalization logic *was*
verified directly. If you touch this again, get the user to confirm the dialog itself still
opens on a real double-click.

Also seeds `config.local.json` from `config.example.json` on first run (holds
`wifiSsid`/`wifiPassword` for the idle screen's WiFi-join QR — manual because there's no
clean scriptable way to read Windows Mobile Hotspot's SSID/password back out).

**cmd.exe quirks found here, relevant to any future multi-prompt `.bat` work:**
- `if defined VAR` treats an empty-but-set variable as NOT defined.
- `set /p` reading from redirected/piped stdin only captures input for the *first* prompt
  in a script — every subsequent one gets empty. Not reproducible with a real interactive
  console, just piped/test input.
- A `MEDIA_DIR` ending in `\` breaks `setx MEDIA_DIR "!MEDIA_DIR!"` — Windows argument
  parsing treats the backslash-before-quote as an escape, corrupting the persisted value
  and breaking `if "%MEDIA_DIR%"=="" (` as a *parse-time* error on every later launch
  (window closes instantly, no `pause`). Fixed by using `if not defined MEDIA_DIR` (no
  string comparison at all) and stripping a trailing backslash / normalizing a bare drive
  letter to a trailing forward slash before it reaches `setx`. Don't reintroduce either
  pattern.

Hands off to `scripts/launch-tray-hidden.vbs` and exits immediately — not run from
`npm`/`node` directly.

## scripts/launch-tray-hidden.vbs

Exists solely to launch `tray.ps1` with genuinely zero visible window (`WScript.Shell.Run(cmd,
0, False)`). `powershell.exe -WindowStyle Hidden` alone still produced a brief real visible
flash on this dev machine before the style took effect — confirmed by real user report, not
docs.

**Side effect worth knowing**: this launch method gives the hidden PowerShell process *no
console at all* (unlike `Start-Process -WindowStyle Hidden`, which still allocates a hidden
one) — see the `$ProgressPreference` bug below.

## scripts/tray.ps1

Hidden PowerShell process hosting a system-tray `NotifyIcon` for the session. Starts
`node src/server.js` directly, waits for `http://localhost:<port>/`, opens the
control-center tab. Menu: **Open control center**, **Show admin PIN** (reads
`GET /api/admin/pin` over loopback — deliberately not the guest-facing `display-info` route,
which `showAdminPinInQrModal` can blank out), **Open config file**, **Quit**.

Quit posts a real `WM_CLOSE` to the server's console `hwnd` (falling back to
`Stop-Process -Force` after 8s) — this is what `src/server.js`'s `SIGHUP` handler turns into
a clean `stopMpv()` + `server.close()` shutdown. Force-killing outright would orphan mpv.

### Bugs found via real launches (all fixed)

1. **`MainWindowHandle` stayed zero for the plain console app** — a console window belongs to
   the console subsystem, not the process's own thread. Fixed with genuinely-hidden creation
   (`Start-Process -WindowStyle Hidden`) + `AttachConsole(pid)` + `GetConsoleWindow()` +
   `FreeConsole()` (inline P/Invoke) to find the handle after the fact, regardless of whether
   it was ever visible. Confirmed live: `AttachConsole` found a real handle, `ShowWindow`/
   `PostMessage WM_CLOSE` both worked and triggered the process's real `SIGHUP` handler.

2. **Tray icon didn't exist until the readiness poll finished** (up to 5 min) — the whole
   start/poll sequence ran synchronously before `Application.Run()`. Fixed by restructuring
   around one `Timer` (2s) that only ticks once the message loop is running; the icon is
   created and made visible immediately after starting node. Same timer's tick handler
   detects a post-boot crash.

3. **Server crashing partway through boot was invisible** — no output redirection meant a
   crash left zero diagnostics. Fixed with `-RedirectStandardOutput`/`-RedirectStandardError`
   to `%TEMP%\karaoke-server-stdout.log`/`-stderr.log` (overwritten each launch). Confirmed
   against a real decoy process that throws after 3s: detected within one tick, balloon shown,
   stderr log had the real stack trace. Side effect: `$serverProc.ExitCode` reads back blank
   whenever redirection is on (confirmed side-by-side) — the tray message omits the "(exit
   code N)" parenthetical rather than show a misleading blank one.

4. **Root cause of the original "no tray icon, no browser" report**: `Invoke-WebRequest`'s
   default `Write-Progress` queries console output-buffer info — with no console at all (see
   the `.vbs` note above), this throws on every attempt, silently (empty `catch {}`). Fixed
   with `$ProgressPreference = 'SilentlyContinue'` near the top of the file. Confirmed live:
   identical decoy setup started working within one tick once this line was added. This was
   very likely what earlier pre-`AttachConsole` reports were also hitting.

**Console/log-viewer menu item tried and abandoned three times** — shelved as a backlog item
(see `docs/feedback.md`) rather than re-attempted blind, since this class of real Windows
GUI z-order/focus bug against a real fullscreen mpv window can't be reproduced from a
sandboxed environment:
1. "Show console" (reveal the real hwnd) — closing it silently killed the whole app (that
   hwnd IS the shutdown-wired console), and it showed empty anyway since redirection means
   nothing is ever written to that console's own screen buffer.
2. "Show console output" (WinForms live-tailer of the redirected log files) — never
   appeared; root-caused to a quit-time null-ref race (`Application.Exit()` nulls the
   textbox reference in `FormClosed` before a queued `Timer` tick fires) — fixed in
   isolation, plus added `$form.TopMost` on a theory it rendered behind mpv's fullscreen.
3. Still never appeared on a real launch even with both fixes — removed entirely rather than
   guess further. `$ServerStdoutLog`/`$ServerStderrLog` are still written every launch; open
   them by hand (e.g. Notepad) for now.

**Standing rule for any tray-only UI**: it must have some fallback the user can reach even if
the tray icon itself fails to appear — found the hard way when a missing icon left no way to
stop mpv's auto-respawn short of Task Manager. Meaningfully mitigated (not eliminated) by
fix #2 above.

**Verified this round** (real decoy processes through the exact real `wscript` → hidden
`powershell.exe` → `Start-Process node -WindowStyle Hidden` chain, never real `src/server.js`
— see the mpv process entry in CLAUDE.md for why): icon appears in <1s and stays responsive;
simulated mid-boot crash detected/logged/balloon-reported within one tick; real listening
decoy HTTP server detected as ready, browser opened, "Running" balloon shown. **Not
re-verified this round** (already confirmed live earlier): `AttachConsole`/`ShowWindow`/
`PostMessage WM_CLOSE`→`SIGHUP`. **Still genuinely unverified**: a live end-to-end run of
`launch.bat` against the real server/mpv/library — confirm before fully trusting this
feature; `%TEMP%\karaoke-tray.log` plus the two `karaoke-server-std{out,err}.log` files make
it diagnosable without another guessing round if something's still wrong.

## Linux: launch.sh and scripts/linux/

`launch.sh` mirrors `launch.bat`: song folder from `MEDIA_DIR`, else
`~/.config/karaoke-app/media-dir`, else a zenity picker (or a terminal prompt). A saved folder
that is missing (unplugged drive) is kept and only warned about. `KARAOKE_DRY_RUN=1` prints the
resolved folder and exits; `test/launchSh.test.js` runs it from a temp copy with stubbed tools.

`scripts/linux/tray.py` is GTK/AppIndicator only; everything testable is in `tray_core.py`.

- **One instance:** `tray.py` and the launcher's no-tray fallback take the same `flock` on
  `$XDG_RUNTIME_DIR/karaoke-app.lock`. A port probe alone is not enough, because the server
  only listens after the library scan, and a second server would take over mpv's socket.
- **Process group:** the server runs in its own session. Quit sends SIGTERM (server.js closes
  mpv itself), then kills whatever is left in the group, e.g. mpv orphaned by a quit during
  the boot scan, before the signal handlers exist.
- **No tray support:** stock GNOME needs `gnome-shell-extension-appindicator`. If nothing owns
  `org.kde.StatusNotifierWatcher` on D-Bus, a small window with the same actions is shown.
- **App grid:** the desktop entry passes `--desktop`, so launcher failures show as a dialog;
  with no GTK it refuses to start rather than run an invisible server. First run also does
  `npx playwright install chromium`. Without `libappindicator-gtk3` the window is used.
- **Dialogs:** `dialog.run()` has its own main loop, so `quit()` ends open dialogs itself.
- No splash window or cancel button (unlike Windows); notifications are used instead.

## Linux: installed packages

The packages put the app in `/usr/lib/karaoke-queue` with its own Node in `runtime/`. A file
named `packaged` there switches `launch.sh` to installed mode:

- Config, data, cache and logs go to XDG folders through `KARAOKE_CONFIG_PATH`,
  `KARAOKE_DATA_DIR`, `KARAOKE_CACHE_DIR` and `KARAOKE_LOG_DIR` (read by `src/paths.js`).
  Values already set in the environment win.
- `npm` and `npx` are never run. Chromium is downloaded on first start, and again if either
  the `chromium-<playwright version>` file in the data folder (written on success) or the
  browser itself in Playwright's cache is missing.
- Ubuntu and Debian ship only the Ayatana indicator library; `tray.py` accepts either.

## Windows: installed copy

`karaoke-queue-<version>-setup.exe` (Inno Setup, per user) installs to
`%LOCALAPPDATA%\Programs\Karaoke Queue` with its own Node in `runtime\node.exe` and
mpv, ffmpeg, ffprobe and yt-dlp in `runtime\bin`. A file named `packaged` there switches
`launch.bat` to installed mode:

- It sets `KARAOKE_CONFIG_PATH` (`%APPDATA%\karaoke-app\config.local.json`), `KARAOKE_DATA_DIR`,
  `KARAOKE_CACHE_DIR` and `KARAOKE_LOG_DIR` (under `%LOCALAPPDATA%\karaoke-app`), unless already set,
  and puts `runtime\bin` first on `PATH` for its own process tree only.
- `tray.ps1` starts `runtime\node.exe` when it exists, and "Open config file" uses
  `KARAOKE_CONFIG_PATH`.
- `scripts\ensure-chromium.js` downloads Chromium on first start (same stamp rule as Linux; a
  failure is a warning). The Start Menu shortcut runs `launch.bat` in a normal window, so this
  download message is visible; later starts show a brief console flash.
- `KARAOKE_DRY_RUN=1 launch.bat` prints `MEDIA_DIR=` (and `KARAOKE_DATA_DIR=`) and stops.
- Uninstalling removes only the install folder and shortcuts, never config, data or `MEDIA_DIR`.
- Build: `pwsh scripts/packaging/build-windows.ps1` (needs Inno Setup 6). Smoke test:
  `scripts/packaging/smoke-test.ps1`, only on a throwaway machine (`CI=true`).

## Cutting a release

1. Set `version` in `package.json` (and run `npm install --package-lock-only`), then merge.
2. Tag the commit `v<version>` and push the tag.
3. `.github/workflows/release.yml` tests, builds, smoke-tests the Linux packages in containers and
   the Windows installer on a runner, and creates a **draft** release. Check it and publish it by hand.

To build locally: `NFPM="podman run --rm -e VERSION -v $PWD:/w:Z -w /w
docker.io/goreleaser/nfpm:v2.49.0" scripts/packaging/build-linux.sh`. To build and smoke-test
without releasing, run the workflow by hand. Never run `smoke-test.sh` outside a throwaway
container.

## Setup without a terminal (2026-12-30)

- `launch.bat` no longer asks for the song folder. The Windows setup has a page for it, and the
  control center offers "Choose folder" when there is none. The sections above about `setx` in
  `launch.bat` are history.
- `src/hostSetup.js` serves song folder and Wi-Fi to the host computer's own browser only
  (loopback plus Host and Origin checks). `platform.pickFolder` opens the system's folder window,
  `platform.saveMediaDir` saves to `MEDIA_DIR` (Windows) or the `media-dir` file (Linux).
- A folder whose scan failed at boot (drive unplugged) or was cancelled is `unscanned`: the page
  offers "Load songs". Songs downloaded without a song folder stay in the app's own folder and
  remain in the library.
- The tray's "Settings" and "Change song folder..." open the page at `#settings` and `#song-folder`.
- `src/updateCheck.js` compares `package.json`'s version with the newest GitHub release. An
  installed Windows copy downloads the `-setup.exe`, checks it against GitHub's SHA-256 digest and
  starts it; everything else gets a link. The tray stays quiet when setup closes the server.
- An update empties the program folders first (`[InstallDelete]`), but only over an existing copy.
- A silent install (`/VERYSILENT`) leaves `MEDIA_DIR` alone.
