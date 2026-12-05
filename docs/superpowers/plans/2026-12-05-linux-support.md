# Linux Support Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run the karaoke app on Fedora/GNOME with a launcher and tray icon, leaving Windows behaviour unchanged.

**Architecture:** Fill in `platform/linux.js` behind the existing adapter interface. A bash launcher and a Python tray host in `scripts/linux/` mirror `launch.bat` and `tray.ps1`. CI covers both OSes.

**Tech Stack:** Node 22, `node --test`, bash, Python 3 (stdlib `unittest`, PyGObject, GTK 3, AppIndicator3), zenity, nmcli.

**Spec:** `docs/superpowers/specs/2026-12-05-linux-support-design.md`

## Global Constraints

- No `process.platform` branches outside `platform/index.js`.
- Do not touch `platform/windows.js`, `launch.bat`, `scripts/*.ps1`, `scripts/*.vbs`.
- Shared-code fixes only where Linux needs them, and no-ops on Windows.
- No new npm dependencies. Nothing is pushed until the owner says so.
- Never run `node src/server.js`, `npm start`, `launch.sh` or the tray for real from an assistant session (repo `CLAUDE.md`). Never connect to a production mpv socket.
- Test command: `npm test -- --test-timeout=30000 > <scratchpad>/test.log 2>&1`.

## Review Focus

1. Launcher started twice: the second start must not spawn a second server or mpv (it would take over the mpv socket); it opens the control center instead. (Task 4)
2. GNOME without the AppIndicator extension: there must still be a visible way to quit. (Task 4)
3. Song folder path with spaces or Cyrillic: saved and passed through unchanged. (Task 3)
4. Saved song folder missing (USB drive unplugged): keep the saved path, warn, still start. (Task 3)
5. libvirt/container/VPN interfaces present: the join QR must use the Wi-Fi or Ethernet address. (Task 2)

---

### Task 1: Make the existing tests honest on Linux

**Files:** Modify `test/server.test.js` (channels test ~275, `isDownloaded` test ~1995), `test/mpvProcess.test.js`

Cause of the 2 failures: fixtures hardcode `D:\...\karaoke_app-downloads\...`, while `isDownloadedSongPath` splits on `path.sep`. Real paths are fine, so only the fixtures change.

- [ ] Build those downloaded-song fixture paths with `path.join(...)`.
- [ ] In `mpvProcess.test.js`, make the real-mpv test use `require('../platform')` for the binary, and an IPC path of `platform.getMpvIpcPath() + '-test-' + process.pid`, so it really runs on Linux (it currently returns early). It depends on Task 2; commit them in order 2 then this edit.
- [ ] Run the full suite. Expected after Task 2: `# fail 0`. Record what the 2 skipped tests are.
- [ ] Commit `test: make path fixtures and mpv spawn test cross-platform`.

### Task 2: Linux platform adapter

**Files:** Rewrite `platform/linux.js`; create `test/platformLinux.test.js`

**Interfaces (produces):** same exports as `platform/windows.js`, plus pure helpers:
- `getSystemFontPath(existsSync = fs.existsSync, fcMatch = defaultFcMatch) -> string|null`: first existing result of `fc-match -f %{file} sans:lang=ru`, else first existing `SYSTEM_FONT_CANDIDATES` entry.
- `getMpvIpcPath(env = process.env) -> string`: `$XDG_RUNTIME_DIR/karaoke-mpv.sock`, else `os.tmpdir()/karaoke-mpv-<uid>.sock`.
- `getMpvBinaryPath()`: `which mpv`; throws mentioning `dnf install mpv`.
- `startHotspotOrGetNetworkInfo(run = defaultRun) -> {ip, ssid, instructions}`, `run(cmd, args) -> Promise<string>`. Uses `nmcli -t -f DEVICE,TYPE,STATE,CONNECTION device` and `nmcli -g IP4.ADDRESS device show <dev>`. Considers only connected `wifi`/`ethernet` devices; a Wi-Fi connection whose `nmcli -g 802-11-wireless.mode connection show <name>` is `ap` wins. No result: `ip: null` with instructions to enable the GNOME hotspot.
- `stopHotspot()`: no-op. `checkRubberbandSupport()`: `--af=help` contains `rubberband`. `getMpvEnvOverrides()`: `{}`.

- [ ] Write failing tests: IPC path with and without `XDG_RUNTIME_DIR`; font returns fc-match result, falls back, returns `null` when nothing exists; network with fake `run`: AP device preferred over ethernet; `virbr0` (type `bridge`) and `tun0` ignored; disconnected Wi-Fi ignored; `nmcli` throwing yields `ip: null` without rejecting; `10.42.0.1/24` is returned as `10.42.0.1`.
- [ ] Run `node --test test/platformLinux.test.js`; expect FAIL.
- [ ] Implement; rerun; expect PASS.
- [ ] Verify headless: `mpv --no-config --vo=null --ao=null --af=rubberband av://lavfi:sine=duration=1` exits 0.
- [ ] Verify the idle overlay on Linux without the server: `npx playwright install chromium`, then a scratchpad script that calls `IdleOverlay.create()` and `render()` with a fake mpv and HTML from `idleOverlayTemplates.js`. Expected: `true`, and the PNG shows the bundled fonts. Change `file:///` handling only if this fails.
- [ ] Commit `feat: Linux platform adapter`.

### Task 3: Launcher

**Files:** Create `launch.sh` (mode 755), `scripts/linux/install-desktop-entry.sh`, `test/launchSh.test.js`; modify `.gitattributes` (create: `*.sh text eol=lf`)

**Interfaces (produces):** `launch.sh` exports `MEDIA_DIR` and `PORT` (default 3000), then `exec python3 scripts/linux/tray.py`. With `KARAOKE_DRY_RUN=1` it prints `MEDIA_DIR=<value>` and exits 0 instead.

- Folder: `$MEDIA_DIR`, else `${XDG_CONFIG_HOME:-~/.config}/karaoke-app/media-dir`, else `zenity --file-selection --directory`, else a terminal prompt. A picked folder is saved.
- Seeds `config.local.json` from `config.example.json` if absent; runs `npm install` if `node_modules` is missing.
- If `python3 -c` cannot import GTK 3 and AppIndicator3: `exec node src/server.js` in the foreground.
- The desktop entry script writes `~/.local/share/applications/karaoke-app.desktop` pointing at this checkout, icon `public/icons/` favicon.

- [ ] Write failing tests (skip when `bash` is not usable: `{ skip: path.sep === '\\' }`): environment `MEDIA_DIR` wins; saved path `.../Мои песни/Sing King` is read back byte-identical; a saved nonexistent folder is kept, with a warning on stderr; existing `config.local.json` is not overwritten. Use a temp copy of the script and temp `XDG_CONFIG_HOME`.
- [ ] Run; expect FAIL. Implement; run; expect PASS.
- [ ] Commit `feat: Linux launcher and desktop entry`.

### Task 4: Tray host

**Files:** Create `scripts/linux/tray_core.py` (no `gi` import), `scripts/linux/tray.py` (GTK only), `scripts/linux/test_tray_core.py`

**Interfaces (produces, in `tray_core`):**
- `server_is_up(port: int) -> bool`
- `get_admin_pin(port) -> str` (`GET /api/admin/pin`, field `pin`)
- `run_library_action(port, action: 'rescan'|'optimize') -> str` (POST `/api/library/<action>`, timeouts 300 s / 1800 s; returns the same sentences as `tray.ps1`, including cancelled and server `{error}` cases)
- `start_server(repo_root, log_path) -> subprocess.Popen`
- `stop_server(proc, timeout=8) -> None` (SIGTERM, then kill)

**`tray.py` behaviour:** if `server_is_up` already, open the control center and exit 0. Otherwise start the server (log: `~/.local/state/karaoke-app/server.log`), show the icon at once, poll every 2 s, open the browser and notify when ready. If the server exits unrequested, show an error dialog naming the log and quit. Menu: Open control center, Show admin PIN, Rescan library, Optimize library (extract thumbnails), Open config file (`xdg-open`), separator, Quit. HTTP work runs off the GTK thread. SIGINT/SIGTERM to the tray also stop the server. If D-Bus has no owner for `org.kde.StatusNotifierWatcher`, show a small window with the same actions as buttons plus a note naming `gnome-shell-extension-appindicator`; closing it quits.

- [ ] Write failing `unittest` tests against a local fake HTTP server and fake child processes: up/down detection; PIN parsing; rescan success, cancelled and `{error}` messages; `stop_server` terminates a polite child and kills one ignoring SIGTERM.
- [ ] Run `python3 -m unittest discover -s scripts/linux`; expect FAIL. Implement; expect PASS.
- [ ] Check `python3 -m py_compile scripts/linux/tray.py`.
- [ ] Commit `feat: Linux tray host`.

### Task 5: CI and docs

**Files:** Create `.github/workflows/test.yml`; modify `README.md`, `CLAUDE.md`, `docs/launcher-and-tray.md`, `docs/feedback.md` (item 23), `docs/product-spec.md` (platform table)

- [ ] Workflow: on push and pull_request; matrix `windows-latest`, `ubuntu-latest`; Node 22; install ffmpeg (`choco` / `apt-get`); `npm ci`; `npm test -- --test-timeout=30000`; Ubuntu also runs the Python tests.
- [ ] Docs: Linux requirements (`sudo dnf install gnome-shell-extension-appindicator`, enable it, log in again), launcher usage, detect-only hotspot, firewall note (open the port if phones cannot connect).
- [ ] Full suite and Python tests pass; `git diff main --stat -- platform/windows.js launch.bat 'scripts/*.ps1' 'scripts/*.vbs'` prints nothing.
- [ ] Commit `ci: test on Windows and Linux; docs: Linux setup`.

## Manual checks for the owner

- Linux: run `./launch.sh`; TV window, key change, phone join over hotspot, tray menu, Quit closes mpv. Open the port in firewalld if phones cannot connect.
- Windows, before merging: `launch.bat`, tray, TV playback.

Execution order: Task 2, then 1, 3, 4, 5.
