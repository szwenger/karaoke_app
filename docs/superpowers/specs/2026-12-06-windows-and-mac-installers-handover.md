# Handover: Windows and macOS installers

Written at the end of stage 1 (Linux packages, released as `v0.1.0`). Stages 2 and 3 of
[`2026-12-06-release-packaging-design.md`](2026-12-06-release-packaging-design.md) need a
Windows machine (and a Mac for anything beyond a build), so they continue there. Start with
the brainstorming and planning flow, not by coding: the choices under "Open decisions" are
the owner's.

## Where things stand

- `main` has the Linux work: `src/paths.js`, installed mode in `launch.sh`, `.rpm`/`.deb`
  packages, `release.yml` and the smoke test. The Linux plan is
  [`../plans/2026-12-06-linux-release-packages.md`](../plans/2026-12-06-linux-release-packages.md).
- `v0.1.0` is published on GitHub with the two Linux packages. The repo is private, so only
  collaborators see it.
- Not yet verified on a real desktop: a `sudo dnf install`, a phone joining, the TV screen,
  the tray's Quit menu item.
- Once, quitting the Linux tray with a signal hung inside GTK's final display flush and left
  the server and mpv running. Five later attempts all quit in 2 to 5 seconds. Not fixed.
  If you want to harden it: stop the server before telling GTK to exit (`tray.py` `quit()`).

## What to reuse

| Piece | Where | Reuse |
|---|---|---|
| Writable paths | `src/paths.js` | Set `KARAOKE_CONFIG_PATH`, `KARAOKE_DATA_DIR`, `KARAOKE_CACHE_DIR`, `KARAOKE_LOG_DIR` before starting the server. Unset means the repo-relative folders, so source checkouts are unchanged. |
| New writable files | `test/paths.test.js` | A test fails if any `src/*.js` builds a path next to the code. Keep paths going through `paths.js`. |
| Staged allowlist | `scripts/packaging/build-linux.sh` | Copy this approach: stage only listed files, so a developer's `config.local.json` (Wi-Fi password) can never be packaged. |
| Bundled Node | same script | Downloads the official Node build and checks it against `SHASUMS256.txt`. Pinned as `NODE_VERSION`. Playwright needs Node 20 or later. |
| Release workflow | `.github/workflows/release.yml` | `test`, `build`, `smoke`, `release` jobs. A `v*` tag must equal `package.json`'s version. The release is a draft. Add Windows and macOS build jobs, and make `release` upload every artifact. |
| Smoke test | `scripts/packaging/smoke-test.sh` | Boots the installed server, changes a setting, and compares the install folder's listing before and after, once as an ordinary user and once as root. A Windows equivalent should do the same, silently installing first. |
| Trial runs | | `workflow_dispatch` only works once a workflow is on `main`. Before that, add a temporary `push` trigger for your branch and remove it again. |
| Rules | `CLAUDE.md` | Never run `node src/server.js`, `npm start` or `launch.bat` from an assistant session: it opens a real fullscreen mpv. Never open a second connection to mpv's control pipe while the app runs. |

## Windows

Direction chosen in the design: a setup `.exe` that bundles Node and reuses the existing
tray launcher. The installer tool is not chosen. Inno Setup was the assumption.

What has to change in the Windows launcher (none of it has been tried):

- `scripts/tray.ps1` starts `node` from `PATH` (`Start-Process -FilePath "node"`, line ~165).
  An installed copy needs the bundled `node.exe`.
- `tray.ps1` and `launch.bat` write `config.local.json` next to the scripts
  (`Open-ConfigFile`, `launch.bat`'s seed step). Under `Program Files` that fails. They
  should use `KARAOKE_CONFIG_PATH`, e.g. under `%APPDATA%\karaoke-app\`.
- Nothing sets the `KARAOKE_*` variables on Windows yet. Set them in `launch.bat` or
  `tray.ps1` before starting the server, e.g. data under `%LOCALAPPDATA%\karaoke-app\`.
- The tray's own logs are already in `%TEMP%` (`karaoke-tray.log`, `karaoke-server-*.log`).
  The server's logs go to `KARAOKE_LOG_DIR`.
- `MEDIA_DIR` is saved with `setx` as a user environment variable. An installer and an
  uninstaller must not delete it.
- `scripts/splash.ps1` reads fonts and images from the app folder. That is read-only and fine.
- Chromium for the TV text overlay: Linux downloads it on first start
  (`node node_modules/playwright/cli.js install chromium`, tracked by a stamp file plus a
  browser-present check). Windows needs the same, or an installer step.
- The icon `assets/icon.ico` and `scripts/launch-tray-hidden.vbs` are the entry points a
  Start Menu shortcut should use.

Dependencies on the user's machine:

- The README's `winget install OpenJS.NodeJS shinchiro.mpv Gyan.FFmpeg yt-dlp.yt-dlp` has
  **never been run**. Check each package ID. With Node bundled, `OpenJS.NodeJS` is not needed.
- `platform/windows.js` finds mpv with `where mpv`, then `C:\Program Files\MPV Player\mpv.exe`.
  `ffmpeg`, `ffprobe` and `yt-dlp` must be on `PATH`, and a fresh `PATH` only reaches
  programs started afterwards. The rubberband check in `plan.md` (Phase 0) was done against
  the shinchiro build.
- Bundling mpv and ffmpeg brings GPL redistribution duties. The design leaves them out and
  fetches them at install time. Decide how, and tell the user plainly if it needs internet.

Test on Windows before trusting the installer: a silent install, first start, the tray icon,
Quit, upgrade over an existing install, uninstall (user data stays), a path with spaces and
Cyrillic characters. `docs/launcher-and-tray.md` lists the cmd.exe quirks that already bit.

## macOS (experimental)

`platform/mac.js` is a stub: every method except `getMpvEnvOverrides` throws "not
implemented". Needed before any package makes sense:

- `getMpvBinaryPath` (Homebrew lives in `/opt/homebrew/bin` on Apple silicon and
  `/usr/local/bin` on Intel), `getMpvIpcPath` (a Unix socket, as on Linux),
  `checkRubberbandSupport` (same as Linux), `getSystemFontPath` (needs Cyrillic coverage;
  not researched) and `startHotspotOrGetNetworkInfo`. macOS has no programmatic hotspot, so
  this is "detect the current network" plus manual Internet Sharing instructions.
- A launcher (the Linux `launch.sh` is the model) and some tray or menu-bar replacement.
  Linux uses GTK; nothing equivalent exists for macOS yet.
- An `.app` bundle with Node for the right CPU (arm64 and x64). A Mac is needed to test any
  of it. CI on a GitHub macOS runner can run the tests and build, but nobody sees the TV
  window or a first launch there.
- Unnotarized apps are blocked until the user allows them in System Settings > Privacy &
  Security. Notarization needs Apple's paid developer program. Label the build experimental.
- On private repos, GitHub's macOS runner minutes count several times over. Unverified.

## Open decisions (the owner's)

1. Installer tool for Windows (Inno Setup, WiX/MSI, MSIX, or other).
2. Whether the installer fetches mpv, ffmpeg and yt-dlp, or the README stays manual.
3. Code signing. Unsigned installers will probably trigger SmartScreen (not confirmed).
   SignPath's free tier needs a public repo; the repo is private.
4. Making the repo public, which also makes releases downloadable by anyone.
5. Whether macOS ships at all without someone to test it.

## Lessons from stage 1

- Review found two real problems the tests had missed: a "downloaded once" stamp that went
  stale when the browser cache was cleared, and a smoke check that could not fail. Test
  that checks can fail (the smoke test has its own test, `test/smokeTest.test.js`).
- One timing test (`test/mpv.test.js`, reconnect backoff) failed once on a Windows runner
  and was loosened. Expect Windows CI to be noisier about timing.
- GitHub warns that `actions/checkout@v4` and `setup-node@v4` target Node 20, which is
  deprecated. Harmless for now.
- The first start of an installed copy downloads about 300 MB (Chromium) and takes minutes
  before the tray appears. A progress hint would help non-technical users.
