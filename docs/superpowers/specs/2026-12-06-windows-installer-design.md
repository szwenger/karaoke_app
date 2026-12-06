# Windows installer

Stage 2 of [`2026-12-06-release-packaging-design.md`](2026-12-06-release-packaging-design.md).
Starting point: [`2026-12-06-windows-and-mac-installers-handover.md`](2026-12-06-windows-and-mac-installers-handover.md).
macOS (stage 3) is a separate project and not covered here.

## Intent

A host double-clicks one setup `.exe` from a GitHub release and gets a working Karaoke Queue:
Start Menu entry, tray icon, mpv, ffmpeg and yt-dlp all present. No `winget`, no terminal, no
PATH editing. The person installing may not be technical.

## Goals

- One `karaoke-queue-<version>-setup.exe`, attached to the same draft release as the Linux packages.
- Installs for the current user only, with no administrator prompt.
- Works offline once downloaded (apart from the Chromium download on first start, below).
- Everything the app writes lives outside the install folder. Upgrading or uninstalling never
  deletes the user's config, play stats, settings, or the saved `MEDIA_DIR`.
- A source checkout behaves exactly as today.

## Non-goals

Code signing, auto-update (of the app or of yt-dlp), arm64, 32-bit, an MSI/MSIX, changing the
repository's visibility, macOS. Unsigned installers will probably show SmartScreen's
"unknown publisher" warning. The owner has not decided how to handle that, so the README gets
one sentence telling the host to choose "More info > Run anyway".

## Anti-goals

- A package that contains the developer's `config.local.json` (it holds a Wi-Fi password),
  `data/`, `.cache/` or logs. Staging is an allowlist, as on Linux.
- Writing into the install folder at run time (breaks if it ever moves to `Program Files`, and
  breaks the smoke check below).
- Deleting or changing the user's `MEDIA_DIR` environment variable.

## Approaches considered

1. **Inno Setup, all dependencies bundled at build time (chosen).** CI downloads pinned,
   checksum-verified Node, mpv, ffmpeg, ffprobe and yt-dlp and packs them in. Works offline, no
   PATH problems. Cost: a 150-250 MB installer and GPL notice duties.
2. Inno Setup, dependencies downloaded during setup. Small and no GPL shipping, but fails on a
   bad network or a moved upstream URL. Rejected: the owner wants dependencies installed alongside.
3. WiX/MSI or MSIX. Far more tooling; MSIX effectively needs a certificate. Rejected.

## Design

### Installed layout

Per-user install (`PrivilegesRequired=lowest`), default folder
`%LOCALAPPDATA%\Programs\Karaoke Queue`:

```
packaged              empty marker file, same convention as Linux
launch.bat  config.example.json  package.json  LICENSE  README.md
src\ platform\ public\ assets\ node_modules\
scripts\              tray.ps1 splash.ps1 launch-tray-hidden.vbs copy-vendor.js
runtime\node.exe
runtime\bin\          mpv.exe ffmpeg.exe ffprobe.exe yt-dlp.exe (plus mpv's own DLLs if the build has any)
licenses\             THIRD-PARTY.txt, GPL texts, source offer
```

### Writable locations

Set by `launch.bat` when `packaged` exists, and inherited by `tray.ps1` and the server:

| Variable | Value |
|---|---|
| `KARAOKE_CONFIG_PATH` | `%APPDATA%\karaoke-app\config.local.json` |
| `KARAOKE_DATA_DIR` | `%LOCALAPPDATA%\karaoke-app\data` |
| `KARAOKE_CACHE_DIR` | `%LOCALAPPDATA%\karaoke-app\cache` |
| `KARAOKE_LOG_DIR` | `%LOCALAPPDATA%\karaoke-app\logs` |

`launch.bat` also prepends `runtime\bin` to `PATH` for its own process tree. `platform/windows.js`
already finds mpv with `where mpv`, and the app finds ffmpeg, ffprobe and yt-dlp by name, so no
JavaScript changes and no global PATH edit are needed. A user's own mpv on PATH loses to the
bundled one, which is what we tested.

### Launcher changes (source checkouts must keep working)

- `launch.bat`: in packaged mode, set the variables above, seed config from
  `config.example.json` to `KARAOKE_CONFIG_PATH`, and put `runtime\bin` first on `PATH`. The
  folder picker and `setx MEDIA_DIR` flow stay as is.
- `scripts/tray.ps1`: use `runtime\node.exe` when it exists, otherwise `node` from PATH
  (line ~165). `Open-ConfigFile` (line ~326) uses `KARAOKE_CONFIG_PATH` when set.
- Start Menu shortcut runs `launch.bat` in a normal window (not minimised, so the first-start
  download message is visible; a brief console flash on later starts is accepted), with `assets/icon.ico`. An optional
  "Desktop icon" task is off by default. No autostart.

### Chromium

Same as Linux, done in the launcher: a stamp file in `KARAOKE_DATA_DIR` named after Playwright's
version, plus a check that the browser really exists, since Playwright's cache can be cleared.
If either is missing, run `runtime\node.exe node_modules\playwright\cli.js install chromium`.
The first start downloads about 300 MB and takes minutes, so the splash/tray must say so
("Downloading the TV text overlay, one time"). A failed download is a warning, not fatal.
(My call: first start rather than an installer step, to match Linux and keep the setup offline.)

### Bundled third-party software

| Component | Source | License |
|---|---|---|
| Node.js | nodejs.org official zip, checked against `SHASUMS256.txt` | MIT |
| mpv (shinchiro build) | winget id `shinchiro.mpv` | GPL-2.0-or-later |
| FFmpeg (Gyan build), `ffmpeg.exe` and `ffprobe.exe` | winget id `Gyan.FFmpeg` | GPL-3.0 |
| yt-dlp | yt-dlp GitHub release, `yt-dlp.exe` | Unlicense |

Versions and SHA-256 sums are pinned in the build script; a mismatch fails the build. They run
as separate programs, so the app stays MIT. For the GPL ones we ship their license texts and a
`THIRD-PARTY.txt` naming the exact version and upstream source location for each, with a written
offer for the source. The winget package IDs were checked with `winget show` on 2026-12-06; the
build must confirm the pinned download URLs still resolve (rolling build sites sometimes remove
old files).

### Build and CI

- `scripts/packaging/build-windows.ps1`: stage by allowlist into `build/windows/app`, run
  `npm ci --omit=dev` (on the Windows runner, so any native modules match), add the runtime and
  bundled binaries, write `packaged`, then run Inno Setup's `ISCC.exe` on
  `packaging/windows/karaoke-queue.iss`. Output: `dist/karaoke-queue-<version>-setup.exe`. The
  version comes from `package.json`; `AppId` is a fixed GUID so upgrades replace in place.
- `release.yml`: add `build-windows` (windows-latest; install Inno Setup if the runner lacks it)
  and `smoke-windows`, and make `release` depend on all smokes and upload every artifact. The
  tag check and draft behaviour stay.
- `test/windowsPackage.test.js`, like `test/linuxPackage.test.js`: stage with dependencies
  skipped and assert the staged file list is exactly the allowlist.

### Smoke test (`scripts/packaging/smoke-test.ps1`)

On the runner: silent install (`/VERYSILENT /CURRENTUSER /DIR=...`) into a path with spaces and
Cyrillic characters (Russian-speaking users have Cyrillic profile folders, which is a classic
failure for bundled tools). Then:

1. Run `runtime\bin\mpv.exe`, `ffmpeg.exe`, `ffprobe.exe` and `yt-dlp.exe` with `--version`.
2. Boot the installed server headlessly with the `KARAOKE_*` variables set (never `launch.bat`,
   which opens a fullscreen mpv), change a setting over the API, and check it persisted under
   `KARAOKE_DATA_DIR`.
3. Compare the install folder's file listing before and after the boot: nothing may change. The
   check must be able to fail (test it, as `test/smokeTest.test.js` does for the Linux one).
4. Silent uninstall, then confirm the install folder is gone and the data and config folders
   remain.
5. Install the same version twice (upgrade in place) and confirm it succeeds.

### Uninstall and upgrade

Uninstall removes the install folder and shortcuts only. Setup closes a running instance that
uses files in the install folder (Inno's restart-manager based close), so an upgrade does not
hit a locked `node.exe`.

### Documentation

README: replace the `winget install ...` Windows steps with "download the setup, run it", with
the SmartScreen sentence. `docs/launcher-and-tray.md`: packaged-mode notes. `CLAUDE.md`'s
Packaging section: mention the Windows allowlist (`build-windows.ps1`).

## Not verified, needs a real Windows desktop

Silent-install smoke runs on CI, but nobody sees the tray icon, the TV window, a real double-click
through `launch.bat`, or the first-start Chromium download there. Those are checked by hand
before publishing the draft release.

## Left to the builder

Inno script details (wizard text, icons, task names), exact `iss` options for closing running
apps, how the Chromium progress hint is shown (splash status vs. balloon), the staging script
internals, and whether `mpv` ships extra DLLs next to `mpv.exe`.

## Calls made without the owner

Per-user install under `%LOCALAPPDATA%`, data in `%LOCALAPPDATA%` and config in `%APPDATA%`,
Chromium on first start, Start Menu entry running `launch.bat`, no desktop icon or autostart by
default, uninstall keeps user data, SmartScreen handled by one README sentence.
