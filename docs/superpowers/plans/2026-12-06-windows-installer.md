# Windows installer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship `karaoke-queue-<version>-setup.exe`, a per-user Inno Setup installer that bundles Node, mpv, ffmpeg, ffprobe and yt-dlp, attached to the same draft release as the Linux packages.

**Architecture:** `launch.bat` gets a "packaged" mode (marker file `packaged`, as on Linux) that points the app's writable paths at per-user folders and puts `runtime\bin` first on `PATH`; `tray.ps1` uses the bundled `node.exe`. A PowerShell build script stages an allowlist plus pinned, checksum-verified dependencies and runs Inno Setup. CI builds it on `windows-latest` and smoke-tests a silent install.

**Tech Stack:** Node `node:test`, PowerShell 7 (`pwsh`), cmd batch, Inno Setup 6, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-06-windows-installer-design.md` (read it first). Model on the Linux work: `scripts/packaging/build-linux.sh`, `scripts/packaging/smoke-test.sh`, `test/linuxPackage.test.js`, `test/smokeTest.test.js`.

## Global Constraints

- Source checkouts behave exactly as today. Packaged mode is on only when a file named `packaged` sits next to `launch.bat`.
- Per-user install, no admin prompt: `PrivilegesRequired=lowest`, default folder `{localappdata}\Programs\Karaoke Queue`.
- Writable paths, set only in packaged mode and only if not already set: `KARAOKE_CONFIG_PATH=%APPDATA%\karaoke-app\config.local.json`, `KARAOKE_DATA_DIR=%LOCALAPPDATA%\karaoke-app\data`, `KARAOKE_CACHE_DIR=%LOCALAPPDATA%\karaoke-app\cache`, `KARAOKE_LOG_DIR=%LOCALAPPDATA%\karaoke-app\logs`.
- Bundled: Node `22.23.5` (same as `build-linux.sh`, checked against `SHASUMS256.txt`), mpv `0.42.0`, FFmpeg `9.1` essentials build, yt-dlp `2026.12.06`. All pinned with SHA-256; a mismatch fails the build. No JavaScript change to `platform/windows.js` or the callers of `ffmpeg`/`ffprobe`/`yt-dlp`, which already run them by name.
- Staging is an allowlist. Never package `config.local.json`, `data/`, `.cache/`, `logs/`, `test/`, `docs/`.
- Uninstall removes only the install folder and shortcuts. It never touches `%APPDATA%\karaoke-app`, `%LOCALAPPDATA%\karaoke-app` or the `MEDIA_DIR` user variable.
- Never run `node src/server.js`, `npm start` or `launch.bat` (without `KARAOKE_DRY_RUN=1`) from an assistant session: it opens a fullscreen mpv. Tests use stubs.
- New tests that need Windows skip elsewhere: `{ skip: process.platform !== 'win32' }`. CI runs `npm test` on Windows and Linux.
- Do not commit or push unless the user asks. Commit steps below are for when they have.

## Review Focus

- A profile path with spaces, parentheses and Cyrillic (`C:\Users\Иван (работа)\...`): cmd blocks break on `)`; bundled tools break on non-ASCII. Pinned in Task 2 and Task 7.
- Chromium download fails or is interrupted (offline, disk full): the launcher must go on without it, not write the stamp, and try again next start. Task 1.
- The stamp exists but Playwright's browser cache was cleared: must download again. Task 1.
- A developer's `config.local.json` (Wi-Fi password) or `data/` sitting in the checkout: must not reach the installer. Task 5.
- The installed app writing into its own folder: the smoke check must be able to fail. Task 7.
- Upgrading while the app runs, and uninstall keeping user data: Task 6 sets it up, Task 7 checks reinstall and data survival; "while running" is a manual check (Task 9).

---

### Task 1: First-start Chromium step

**Files:**
- Create: `scripts/ensure-chromium.js`
- Test: `test/ensureChromium.test.js`

**Interfaces:**
- Produces: `ensureChromium({ dataDir, playwrightVersion, browserPresent, install, log }) -> Promise<boolean>` (exported; `true` when Chromium is usable afterwards). `browserPresent: () => boolean`, `install: () => Promise<boolean>`, `log: (msg) => void`. Run as a script (`node scripts/ensure-chromium.js`) it wires real implementations and always exits 0. Task 2 calls the script.

- [ ] **Step 1: Write the failing tests** in `test/ensureChromium.test.js`, using a temp `dataDir` and fakes. Cases, each asserting the return value, whether `install` ran, and whether `<dataDir>/chromium-<version>` exists:
  - no stamp, browser missing → install runs and succeeds → `true`, stamp written
  - stamp present, browser present → `install` not called → `true`
  - stamp present, browser missing (cache cleared) → install runs → `true`
  - no stamp, browser present → install runs (the stamp proves a download finished, as on Linux)
  - install resolves `false` → returns `false`, no stamp, does not throw
  - install rejects → returns `false`, no stamp, does not throw
- [ ] **Step 2: Run** `node --test test/ensureChromium.test.js`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** `ensureChromium` in `scripts/ensure-chromium.js`. The script entry (guarded by `require.main === module`) reads `paths.dataDir` from `src/paths.js`, the version from `node_modules/playwright/package.json`, `browserPresent` as `fs.existsSync(require('playwright').chromium.executablePath())` inside a try/catch returning `false`, and `install` as spawning `process.execPath node_modules/playwright/cli.js install chromium` with inherited stdio. It logs one friendly line before installing: `First start: downloading the TV text overlay (about 300 MB, one time). This can take a few minutes.`
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat: first-start Chromium download step for installed copies`.

### Task 2: `launch.bat` packaged mode

**Files:**
- Modify: `launch.bat`
- Test: `test/launchBat.test.js`

**Interfaces:**
- Consumes: `scripts/ensure-chromium.js` (Task 1).
- Produces: in packaged mode `launch.bat` sets the four `KARAOKE_*` variables (only if unset), prepends `%~dp0runtime\bin` to `PATH`, seeds config from `config.example.json` into `%KARAOKE_CONFIG_PATH%` (creating the folder), runs `"%~dp0runtime\node.exe" "%~dp0scripts\ensure-chromium.js"`, then hands off to the tray as today. `KARAOKE_DRY_RUN=1` makes it print `MEDIA_DIR=<value>` and exit right after config seeding, in both modes (like `launch.sh`). Source-checkout mode seeds `%~dp0config.local.json` as before.

- [ ] **Step 1: Write the failing tests** in `test/launchBat.test.js` (win32 only). Copy `launch.bat` and `config.example.json` into a temp folder; run `cmd /c launch.bat` with `MEDIA_DIR` set, `KARAOKE_DRY_RUN=1`, and `APPDATA`/`LOCALAPPDATA` pointed at temp subfolders. Assertions:
  - checkout mode (no `packaged`): exits 0, stdout has `MEDIA_DIR=`, `config.local.json` exists next to the script, nothing created under the fake `APPDATA`
  - packaged mode: `<APPDATA>\karaoke-app\config.local.json` exists, none next to the script
  - packaged mode with `LOCALAPPDATA` = `<tmp>\Иван (работа)`: still exits 0 and the config file is seeded (assert on files, not on stdout, which is in the OEM code page)
  - packaged mode with `KARAOKE_DATA_DIR` preset to a temp folder: the dry run prints `KARAOKE_DATA_DIR=<that folder>`, not the default. Without the preset it prints a path ending in `karaoke-app\data`.
- [ ] **Step 2: Run** `node --test test/launchBat.test.js`. Expected: FAIL.
- [ ] **Step 3: Modify `launch.bat`.** Put the packaged setup in a `call :label` subroutine that uses only quoted `set "VAR=value"`, never a parenthesised `if (...)` block containing `%LOCALAPPDATA%`/`%APPDATA%` (a `)` in the profile path ends the block early). Replace the hard-coded `%~dp0config.local.json` seeding with a variable. Print `KARAOKE_DATA_DIR=` too in packaged dry runs. Keep the folder picker and `setx MEDIA_DIR` flow. Run `ensure-chromium` only when not dry-running.
- [ ] **Step 4: Run** the tests. Expected: PASS. Also run `npm test` for regressions.
- [ ] **Step 5: Commit** `feat: launch.bat packaged mode with per-user folders and bundled tools`.

### Task 3: `tray.ps1` uses the bundled Node and the configured config path

**Files:**
- Modify: `scripts/tray.ps1` (line ~165 `Start-Process -FilePath "node"`, and `Open-ConfigFile` at ~326)
- Test: `test/trayPs1.test.js`

**Interfaces:**
- Consumes: `KARAOKE_CONFIG_PATH` from Task 2's environment.
- Produces: no new names. Behaviour: `-FilePath` is `runtime\node.exe` under `$RepoRoot` when that file exists, otherwise `node`. `Open-ConfigFile` uses `$env:KARAOKE_CONFIG_PATH` when set (creating its folder before copying `config.example.json`), otherwise the old path.

- [ ] **Step 1: Write the failing test** (win32 only): parse `scripts/tray.ps1` with `pwsh -NoProfile -Command` using `[System.Management.Automation.Language.Parser]::ParseFile` and assert zero parse errors; assert the file text contains `runtime\node.exe` and `KARAOKE_CONFIG_PATH`. This guards syntax only; the tray itself is checked by hand in Task 9.
- [ ] **Step 2: Run** `node --test test/trayPs1.test.js`. Expected: FAIL (text assertions).
- [ ] **Step 3: Make the two edits.** Do not touch the Quit logic: the bundled `node.exe` is a console app like the system one, so the `WM_CLOSE` path is unchanged.
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** `feat: tray starts the bundled Node and honours KARAOKE_CONFIG_PATH`.

### Task 4: Pinned dependencies and checksum helper

**Files:**
- Create: `packaging/windows/deps.json`, `scripts/packaging/windows-lib.ps1`
- Test: `test/windowsDeps.test.js`

**Interfaces:**
- Produces: `deps.json` shape `{ node: {version}, mpv: {version, url, sha256}, ffmpeg: {version, url, sha256}, ytdlp: {version, url, sha256} }`. `windows-lib.ps1` defines `Assert-FileSha256 -Path <string> -Expected <string>` (throws with both hashes on mismatch, case-insensitive compare) and `Save-Verified -Url <string> -Path <string> -Sha256 <string>` (downloads unless the file already exists with the right hash, then asserts). Task 5 dot-sources it.

- [ ] **Step 1: Resolve the pins.** Values known on 2026-12-06: node `22.23.5`; mpv `0.42.0`, `https://github.com/0GMou/mpv2winget/releases/download/v0.42.0/mpv_installer_x64.exe`, sha256 `8b667a322e88d08b8621c5c920aa27fa13f65ca21196aa89a7811db1c52494aa` (an Inno installer from the winget manifest, not shinchiro's own 7z, because shinchiro prunes releases after about a month); ffmpeg `9.1`, `https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-essentials_build.zip` (119 MB), sha256 **not yet known**; yt-dlp `2026.12.06`, `https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.06/yt-dlp.exe`, sha256 `ac8abef21e2c2a6a341cff7969b05497aad40390b22beb5ab1bd1cdcf8792df5`. Download the ffmpeg zip once into the session scratchpad, compute its SHA-256, compare with the value published on gyan.dev's builds page, record it, then delete the zip.
- [ ] **Step 2: Spike the mpv extraction.** In a throwaway directory, check whether the mpv installer runs unattended and unelevated: `mpv_installer_x64.exe /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CURRENTUSER /DIR=<tmp>`. Prefer doing this on a CI runner (throwaway machine); on the developer PC, check what the installer registers first and undo it. Record in `deps.json` (`mpv.extract` field) the command that works and what to copy (everything except `unins*`). If it cannot run unelevated, fallback: mirror shinchiro's `mpv-x86_64-*.7z` for the same mpv build as an asset on a release of this repo and pin that URL instead. Report the outcome to the user before continuing.
- [ ] **Step 3: Write the failing tests** (`test/windowsDeps.test.js`, win32 only, via `pwsh`): `Assert-FileSha256` passes for a temp file with the right hash, throws for a wrong one, accepts an uppercase expected hash; `Save-Verified` given a local file path as `-Url` (treated as a copy source, test-only) succeeds, and throws (leaving no file behind) on a wrong hash. Also assert every `deps.json` entry has a 64-hex `sha256` and an `https` url.
- [ ] **Step 4: Run** `node --test test/windowsDeps.test.js`. Expected: FAIL.
- [ ] **Step 5: Implement** both files. **Run** the tests. Expected: PASS.
- [ ] **Step 6: Commit** `build: pin Windows bundled dependencies`.

### Task 5: Staging script and third-party notices

**Files:**
- Create: `scripts/packaging/build-windows.ps1`, `packaging/windows/THIRD-PARTY.txt`, `packaging/windows/licenses/GPL-2.0.txt`, `packaging/windows/licenses/GPL-3.0.txt`
- Test: `test/windowsPackage.test.js`

**Interfaces:**
- Consumes: `Save-Verified` (Task 4), `deps.json`.
- Produces: `build-windows.ps1 [-StageOnly] [-SkipDeps]`. Stages into `build/windows/app` with the layout in the spec's "Installed layout" (including the empty `packaged` marker and `licenses\`). `-SkipDeps` stages app files only (tests). Without `-StageOnly` it goes on to Task 6's compile step. Node comes from `https://nodejs.org/dist/v<ver>/node-v<ver>-win-x64.zip`, verified against that release's `SHASUMS256.txt`, copying only `node.exe` and `LICENSE` to `runtime\`.

- [ ] **Step 1: Write the failing tests** mirroring `test/linuxPackage.test.js` (win32 only): copy the needed checkout entries into a temp folder whose name contains a space, add private decoys (`config.local.json`, `data/favorites.json`, `.cache/x`, `logs/x.log`, `test/x.test.js`, `public/vendor/stale.js`, `docs/x.md`, `scripts/linux/tray.py`), run `pwsh -File scripts/packaging/build-windows.ps1 -StageOnly -SkipDeps` there, then assert: `packaged`, `src/server.js`, `platform/windows.js`, `launch.bat`, `scripts/tray.ps1`, `scripts/splash.ps1`, `scripts/launch-tray-hidden.vbs`, `scripts/ensure-chromium.js`, `scripts/copy-vendor.js`, `assets/icon.ico`, `licenses/THIRD-PARTY.txt`, `licenses/GPL-2.0.txt`, `licenses/GPL-3.0.txt`, `LICENSE` exist; none of the decoys, nor `scripts/linux`, `launch.sh`, exist. Separately assert every version in `deps.json` appears in `THIRD-PARTY.txt` (stops the notice drifting from the pins).
- [ ] **Step 2: Run** `node --test test/windowsPackage.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement the script and write `THIRD-PARTY.txt`** (component, exact version, license, upstream source URL, and a written offer: the source for the GPL components is at their upstream locations, and this project will supply it on request via its issue tracker). Fill the GPL texts from the upstream license files. Order inside the script: stage allowlist → `npm ci --omit=dev` in the stage (skipped by `-SkipDeps`) → remove `node_modules\.bin` and `public\vendor` regeneration as in `build-linux.sh` → fetch and unpack deps into `runtime\` and `runtime\bin\`.
- [ ] **Step 4: Run** the tests. Expected: PASS. Then run the script without `-SkipDeps` on the developer PC with `-StageOnly` to check the real download path works end to end (delete `build/downloads` after if over 100 MB).
- [ ] **Step 5: Commit** `build: stage the Windows installer contents`.

### Task 6: Inno Setup script

**Files:**
- Create: `packaging/windows/karaoke-queue.iss`
- Modify: `scripts/packaging/build-windows.ps1` (compile step)

**Interfaces:**
- Consumes: the staged folder from Task 5. Produces: `dist/karaoke-queue-<version>-setup.exe`; `AppVersion` passed in from `package.json` via `/DAppVersion=...`.

- [ ] **Step 1: Write the script** with: a fixed `AppId` (generate one GUID now and keep it forever), `PrivilegesRequired=lowest`, `DefaultDirName={localappdata}\Programs\Karaoke Queue`, `Source` = the staged folder, `OutputBaseFilename=karaoke-queue-{#AppVersion}-setup`, a Start Menu shortcut "Karaoke Queue" running `{app}\launch.bat` with `{app}\assets\icon.ico` and working directory `{app}`, an unchecked "Desktop icon" task, `CloseApplications=yes` with `RestartApplications=no`, and an uninstaller that removes only `{app}`. No `[UninstallDelete]` entries outside `{app}`, no registry writes to `MEDIA_DIR`.
- [ ] **Step 2: Add the compile step** to `build-windows.ps1`: locate `ISCC.exe` (`$env:ProgramFiles(x86)\Inno Setup 6`, then PATH), fail with a clear message if missing, write to `dist/`.
- [ ] **Step 3: Verify** where Inno Setup is available (CI, or the developer PC if installed): run the full script and confirm `dist/karaoke-queue-<version>-setup.exe` exists. If it is not installed locally, say so and leave the check to Task 8's CI run.
- [ ] **Step 4: Commit** `build: Inno Setup script for the Windows installer`.

### Task 7: Windows smoke test

**Files:**
- Create: `scripts/packaging/smoke-test.ps1`
- Test: `test/smokeTestWindows.test.js`

**Interfaces:**
- Produces: `smoke-test.ps1 -Setup <path> [-InstallDir <path>] [-SkipInstall]`. Refuses to run unless `$env:CI -eq 'true'`. `-SkipInstall` (tests only) skips install/uninstall and checks an existing `-InstallDir`. Default `-InstallDir` is `<temp>\Karaoke Queue Тест (smoke)` so the path has spaces, parentheses and Cyrillic.
- Steps in order: (1) silent install `/VERYSILENT /SUPPRESSMSGBOXES /CURRENTUSER /DIR="<InstallDir>"`; (2) run `mpv.exe`, `ffmpeg.exe`, `ffprobe.exe`, `yt-dlp.exe` from `runtime\bin` with `--version`, require exit 0; (3) record a file listing (path, size, mtime) of `InstallDir`; (4) start `runtime\node.exe src\server.js` with the four `KARAOKE_*` variables pointed at temp folders (never `launch.bat`), wait up to 60 s for `GET /api/queue` = 200, `POST /api/settings {"catalogueEnabled":true}` = 200, then check `<KARAOKE_DATA_DIR>\settings.json` is non-empty; stop the server; (5) the listing must be unchanged, else print `The install folder <dir> changed while the app ran.` to stderr and exit 1; (6) run the setup again over the existing install (upgrade) and require exit 0; (7) run `unins000.exe /VERYSILENT`, require `InstallDir` gone and the temp data and config folders still present. Print `Smoke test passed.` at the end.

- [ ] **Step 1: Write the failing tests** (win32 only), like `test/smokeTest.test.js`: build a fake install folder whose `runtime\node.exe` and `runtime\bin\{mpv,ffmpeg,ffprobe,yt-dlp}.exe` are copies of `process.execPath`, with a tiny `src\server.js` that answers `/api/queue`, accepts `POST /api/settings` and writes `settings.json` into `KARAOKE_DATA_DIR`, in a folder named like the default (spaces, parentheses, Cyrillic). Run `pwsh -File smoke-test.ps1 -SkipInstall -InstallDir <fake> -Setup x` with `CI=true`. Assert: well-behaved server → exit 0 and `Smoke test passed.`; a variant of `server.js` that writes a file next to itself → non-zero exit and stderr matching `install folder .* changed`; without `CI=true` → non-zero exit.
- [ ] **Step 2: Run** `node --test test/smokeTestWindows.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** `smoke-test.ps1`. **Run** the tests. Expected: PASS.
- [ ] **Step 4: Commit** `test: smoke test for the Windows installer`.

### Task 8: Release workflow

**Files:**
- Modify: `.github/workflows/release.yml`

**Interfaces:**
- Consumes: `build-windows.ps1`, `smoke-test.ps1`. Produces: jobs `build-windows` and `smoke-windows`; `release` needs `[smoke, smoke-windows]` and uploads both artifacts.

- [ ] **Step 1: Add `build-windows`** (`windows-latest`, `needs: test`, 30 min): checkout, setup-node 22, the same tag-equals-`package.json` check (bash step), install Inno Setup (`choco install innosetup` unless `ISCC.exe` is already present), run `pwsh scripts/packaging/build-windows.ps1`, upload `dist/` as artifact `windows-installer`.
- [ ] **Step 2: Add `smoke-windows`** (`windows-latest`, `needs: build-windows`, `CI: 'true'`): download the artifact, run `smoke-test.ps1 -Setup dist\karaoke-queue-*-setup.exe`.
- [ ] **Step 3: Update `release`** to download both artifacts into `dist/` and attach `dist/*`; keep `--draft --verify-tag`.
- [ ] **Step 4: Validate the YAML** (`actionlint` if available, otherwise parse with a YAML library) and read the diff once for needs/permissions mistakes.
- [ ] **Step 5: Commit** `ci: build and smoke-test the Windows installer`.

### Task 9: Docs, and the trial on CI

**Files:**
- Modify: `README.md`, `docs/launcher-and-tray.md`, `CLAUDE.md` (Packaging section), `docs/superpowers/specs/2026-12-06-windows-installer-design.md` (shortcut note)

- [ ] **Step 1: README.** Replace the Windows `winget install ...` steps with "download `karaoke-queue-<version>-setup.exe` from the release and run it", plus one sentence: SmartScreen may say "unknown publisher"; choose "More info", then "Run anyway". Mention that the first start downloads about 300 MB once.
- [ ] **Step 2: Other docs.** `docs/launcher-and-tray.md`: packaged-mode notes (marker file, the four variables, `runtime\bin` on PATH, Chromium step). `CLAUDE.md` Packaging: add `scripts/packaging/build-windows.ps1` allowlist rule. Design doc: the Start Menu shortcut runs `launch.bat` in a normal window, not minimised, so the first-start download message is visible (a brief console flash on later starts is accepted).
- [ ] **Step 3: Trial run.** Ask the user before pushing anything. With their go-ahead, add a temporary `push` trigger for the working branch, run the workflow, confirm `build-windows` and `smoke-windows` pass, download the installer, then remove the temporary trigger. Do not push a `v*` tag.
- [ ] **Step 4: Manual checklist for the user on a real desktop** (report each as verified or not): double-click the Start Menu entry; first-start Chromium message; tray icon appears; browser opens; a phone joins; TV shows the idle screen; tray Quit stops the server and mpv; install a second time while the app runs; uninstall, then confirm config and stats survive.
- [ ] **Step 5: Commit** `docs: Windows installer`.

---

## Self-review notes

- Spec coverage: layout, writable paths, launcher changes, Chromium, bundled software and licenses, build and CI, smoke test, upgrade and uninstall, docs each map to Tasks 1 to 9.
- Names used across tasks: `ensureChromium`, `Save-Verified`, `Assert-FileSha256`, `deps.json`, `build-windows.ps1`, `smoke-test.ps1`, `windows-installer` artifact. All defined where first produced.
- Known open risk: the mpv extraction (Task 4, Step 2) and the ffmpeg checksum are resolved during the task, not in this plan; the plan says what to do if the spike fails.
- Outside scope but worth the owner's attention: nothing stops a second launch from the Start Menu while the app already runs (the Linux launcher takes a lock; `tray.ps1` does not).
