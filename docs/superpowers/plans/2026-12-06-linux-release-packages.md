# Linux Release Packages Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Pushing a version tag produces a draft GitHub release with installable `.rpm` and `.deb` packages.

**Architecture:** All writable paths move behind `src/paths.js`, overridable by environment variables and defaulting to today's repo-relative locations. A build script stages an allowlisted copy of the app plus a Node runtime, `nfpm` turns it into packages, and `launch.sh` detects the installed layout and points the paths at XDG folders.

**Tech Stack:** Node 22, bash, Python 3 / GTK, nfpm 2.49.0, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-06-release-packaging-design.md` (stage 1)

## Global Constraints

- Never run `node src/server.js`, `npm start`, `launch.sh` (outside the temp-copy tests) or `launch.bat` from an assistant session. Server boot checks run only in CI containers.
- With no `KARAOKE_*` variables set, every path is exactly what it is today.
- Package name `karaoke-queue`; install root `/usr/lib/karaoke-queue`; command `/usr/bin/karaoke-queue`; x86_64 only.
- Bundled runtime: Node 22 (`NODE_VERSION=22.23.5`), verified against that release's `SHASUMS256.txt`.
- Packages never contain `config.local.json`, `data/`, `.cache/`, `logs/`, `karaoke_app-downloads/`, `test/` or dev dependencies.
- Business logic never branches on `process.platform`.
- Run tests as `npm test -- --test-timeout=30000 > out.log 2>&1`, with `out.log` in the scratchpad.
- Releases are drafts. Pushing a tag is the owner's action.

## Review Focus

- Install folder is read-only for the user: starting and changing settings write nothing under `/usr/lib/karaoke-queue` (Task 4 smoke test, run as an unprivileged user).
- No network on first start: the Chromium download fails, the app still starts, and the next start retries (Task 2).
- Home folder with spaces or Cyrillic: all per-user paths work (Task 2).
- The developer's `config.local.json` (holds the Wi-Fi password) sits in the checkout during a local build: it is not packaged (Task 3).
- Ubuntu, which ships only the Ayatana indicator library: the tray icon still appears (Task 2).

---

### Task 1: One place for writable paths

**Files:**
- Create: `src/paths.js`, `test/paths.test.js`
- Modify: `src/config.js`, `src/log.js`, `src/downloadedVideoIds.js`, `src/favorites.js`, `src/lyricsStore.js`, `src/modePresets.js`, `src/settingsPersistence.js`, `src/statsLog.js`, `src/idleOverlay.js`, `src/idleScreen.js`, `src/scanCache.js`, `src/thumbnails.js`, `src/youtube.js`

**Interfaces:**
- Produces: `resolvePaths(env = process.env, appRoot = <repo root>) -> { configPath, dataDir, cacheDir, logDir, downloadsRoot }`, and `paths = resolvePaths()`.
- Environment variables: `KARAOKE_CONFIG_PATH`, `KARAOKE_DATA_DIR`, `KARAOKE_CACHE_DIR`, `KARAOKE_LOG_DIR`.

- [ ] **Step 1: Write the failing tests** in `test/paths.test.js`

```js
test('resolvePaths: defaults are the repo-relative locations', () => {
  assert.deepEqual(resolvePaths({}, '/app'), {
    configPath: path.join('/app', 'config.local.json'),
    dataDir: path.join('/app', 'data'),
    cacheDir: path.join('/app', '.cache'),
    logDir: path.join('/app', 'logs'),
    downloadsRoot: '/app',
  });
});

test('resolvePaths: each variable overrides its path; downloads follow the data dir', () => {
  const env = { KARAOKE_CONFIG_PATH: '/c/config.local.json', KARAOKE_DATA_DIR: '/d', KARAOKE_CACHE_DIR: '/k', KARAOKE_LOG_DIR: '/l' };
  assert.deepEqual(resolvePaths(env, '/app'), { configPath: '/c/config.local.json', dataDir: '/d', cacheDir: '/k', logDir: '/l', downloadsRoot: '/d' });
});
```

Add a third test that runs `process.execPath -p` in a child process with all four variables set to temp folders, requires each modified module, and asserts every default path it exports starts with the matching folder (export the constant where a module does not yet). Add a fourth that reads every `src/*.js` except `paths.js` and asserts none matches `/'\.\.',\s*'(data|\.cache|logs|config\.local\.json)'/`.

- [ ] **Step 2: Run** `node --test test/paths.test.js`. Expected: FAIL, cannot find `../src/paths`.
- [ ] **Step 3: Implement `src/paths.js` and switch each module to it.** `youtube.js`: `APP_LOCAL_MEDIA_ROOT = paths.downloadsRoot`. `paths.js` requires nothing from the app (`log.js` imports it).
- [ ] **Step 4: Run the full suite.** Expected: PASS.
- [ ] **Step 5: Commit** `refactor: resolve writable paths in one place`

---

### Task 2: Launcher and tray work from an installed layout

**Files:**
- Modify: `launch.sh`, `scripts/linux/tray.py`, `scripts/linux/tray_core.py`
- Test: `test/launchSh.test.js`, `scripts/linux/test_tray_core.py`

**Interfaces:**
- Consumes: the four variables from Task 1.
- Produces: a file named `packaged` in the app root switches `launch.sh` to installed mode; the Node runtime is expected at `runtime/bin/node`.
- Produces: `tray_core.config_path(env, repo_root) -> str` and `tray_core.pick_indicator(require) -> str | None`.

Installed mode, each value only if not already set:

| Variable | Value |
|---|---|
| `KARAOKE_CONFIG_PATH` | `${XDG_CONFIG_HOME:-$HOME/.config}/karaoke-app/config.local.json` |
| `KARAOKE_DATA_DIR` | `${XDG_DATA_HOME:-$HOME/.local/share}/karaoke-app` |
| `KARAOKE_CACHE_DIR` | `${XDG_CACHE_HOME:-$HOME/.cache}/karaoke-app` |
| `KARAOKE_LOG_DIR` | `${XDG_STATE_HOME:-$HOME/.local/state}/karaoke-app/logs` |

It also prepends `$PWD/runtime/bin` to `PATH`, never runs `npm` or `npx`, and, when `$KARAOKE_DATA_DIR/chromium-<version from node_modules/playwright/package.json>` is absent, runs `node node_modules/playwright/cli.js install chromium` and creates that file only on success.

- [ ] **Step 1: Write failing launcher tests** (extend `makeCheckout`: write `packaged`, a stub `runtime/bin/node` that prints its arguments, and a fake `node_modules/playwright/package.json`; use a home folder containing a space and Cyrillic):
  - `installed: config is seeded in the user config folder and the app folder gains no files`
  - `installed: a successful Chromium download runs once`
  - `installed: a failed Chromium download still starts the tray and is retried next start`
  - `installed: npm and npx are never called`
- [ ] **Step 2: Write failing Python tests:** `config_path` returns `KARAOKE_CONFIG_PATH` when set, else `<repo_root>/config.local.json`; `pick_indicator` returns `'AppIndicator3'` when available, `'AyatanaAppIndicator3'` when only that is, `None` when neither (`require` is a fake that raises `ValueError`).
- [ ] **Step 3: Run** both test commands. Expected: the new tests FAIL.
- [ ] **Step 4: Implement.** `launch.sh` seeds `${KARAOKE_CONFIG_PATH:-config.local.json}`, creating its folder first. `tray.py` uses `config_path` in `open_config` and `pick_indicator` for its import.
- [ ] **Step 5: Run** `npm test` and `python3 -m unittest discover -s scripts/linux`. Expected: PASS, including every existing launcher test.
- [ ] **Step 6: Commit** `feat: run the Linux launcher from an installed layout`

---

### Task 3: Build the packages

**Files:**
- Create: `scripts/packaging/build-linux.sh`, `packaging/linux/nfpm.yaml`, `packaging/linux/karaoke-queue.desktop`, `test/linuxPackage.test.js`
- Modify: `package.json` (add `"engines": { "node": ">=20" }`; refresh the lockfile with `npm install --package-lock-only`)

**Interfaces:**
- Consumes: the installed layout from Task 2.
- Produces: `scripts/packaging/build-linux.sh [--stage-only]`; stage in `build/linux/app/`, packages in `dist/`. `NFPM` names the nfpm command (default `nfpm`). `KARAOKE_STAGE_SKIP_DEPS=1` skips the Node download and `npm ci`.

Staged allowlist: `src/`, `platform/`, `public/` (without `vendor/`), `assets/`, `scripts/copy-vendor.js`, `scripts/linux/tray.py`, `scripts/linux/tray_core.py`, `launch.sh`, `config.example.json`, `package.json`, `package-lock.json`, `LICENSE`, `README.md`, plus the generated `packaged` file. Then `npm ci --omit=dev` inside the stage (its postinstall fills `public/vendor/`), delete `node_modules/.bin`, and unpack Node into `runtime/` keeping only `bin/node` and its `LICENSE`.

Package metadata: version from `package.json` through `${VERSION}`; contents are the stage as a `tree`, the `/usr/bin/karaoke-queue` symlink to `/usr/lib/karaoke-queue/launch.sh`, the desktop file (`Exec=karaoke-queue --desktop`, `Name=Karaoke`) and `icon-192.png` / `icon-512.png` under `/usr/share/icons/hicolor/<size>/apps/karaoke-queue.png`.

| | depends | recommends |
|---|---|---|
| rpm | `mpv`, `/usr/bin/ffmpeg`, `/usr/bin/ffprobe`, `python3-gobject`, `gtk3`, `zenity`, `fontconfig` | `yt-dlp`, `libappindicator-gtk3`, `gnome-shell-extension-appindicator`, `libnotify`, `xdg-utils`, `NetworkManager` |
| deb | `mpv`, `ffmpeg`, `python3`, `python3-gi`, `gir1.2-gtk-3.0`, `zenity`, `fontconfig` | `yt-dlp`, `gir1.2-ayatanaappindicator3-0.1`, `libnotify-bin`, `xdg-utils`, `network-manager` |

- [ ] **Step 1: Write the failing test.** `test/linuxPackage.test.js` (skipped on Windows) copies the repo's allowlisted and forbidden paths into a temp checkout, including a `config.local.json`, `data/favorites.json`, `public/vendor/stale.js`, `logs/x.log` and `test/x.test.js`, runs the script with `--stage-only` and `KARAOKE_STAGE_SKIP_DEPS=1`, and asserts: `launch.sh` is executable, `packaged` and `src/server.js` exist, and none of the forbidden files exist in the stage.
- [ ] **Step 2: Run** it. Expected: FAIL, script not found.
- [ ] **Step 3: Implement** the script, `nfpm.yaml` and the desktop file.
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Build for real** with `NFPM` set to `podman run --rm -v "$PWD:/w:Z" -w /w docker.io/goreleaser/nfpm:v2.49.0` (confirm the image tag exists). Expected: one `.rpm` and one `.deb` in `dist/`. Check `rpm -qlp dist/*.rpm` against the forbidden list.
- [ ] **Step 6: Commit** `build: package the app as rpm and deb`

---

### Task 4: Test the packages and draft releases in CI

**Files:**
- Create: `scripts/packaging/smoke-test.sh`, `.github/workflows/release.yml`
- Modify: `.github/workflows/test.yml` (add `workflow_call` to `on`)

**Interfaces:**
- Consumes: `dist/*.rpm`, `dist/*.deb` from Task 3.
- Produces: `smoke-test.sh <package file>`, run as root inside a throwaway container; refuses to run unless `CI=true`.

The smoke test installs the package with `dnf install -y` or `apt-get install -y`, creates an unprivileged user, records a file listing of `/usr/lib/karaoke-queue`, starts the bundled Node on `src/server.js` as that user with the installed-mode variables and `PORT=3999`, waits up to 60 s for `GET /api/queue` to return 200, changes one setting with `POST /api/settings` (loopback is already admin), stops the server, and fails if the install folder's listing changed or if `settings.json` is not in the user's data folder. It also checks `command -v karaoke-queue` and `KARAOKE_DRY_RUN=1 karaoke-queue`.

`release.yml`: triggers on tags `v*` and `workflow_dispatch`. Jobs: `test` (reuses `test.yml`) → `build` (ubuntu-latest; `go install github.com/goreleaser/nfpm/v2/cmd/nfpm@v2.49.0`; fails if a tag differs from `v<package.json version>`; uploads `dist/`) → `smoke` (containers `fedora:latest`, `ubuntu:24.04`) → `release` (tags only; `permissions: contents: write`; `gh release create "$GITHUB_REF_NAME" --draft --generate-notes dist/*`).

- [ ] **Step 1: Write** the smoke test and workflows.
- [ ] **Step 2: Check** with `bash -n scripts/packaging/smoke-test.sh`, and that running it without `CI` exits non-zero with a message.
- [ ] **Step 3: Commit** `ci: build, test and draft Linux releases`
- [ ] **Step 4: With the owner's approval, push the branch and start `release.yml` by `workflow_dispatch`** (needs the workflow on the default branch; otherwise add a temporary `push` trigger for the branch and remove it before merging). Expected: all jobs green, `release` skipped. Fix what fails.

---

### Task 5: Document installing from a release

**Files:**
- Modify: `README.md`, `CLAUDE.md`, `docs/launcher-and-tray.md`

- [ ] **Step 1: README:** add "Install from a release (Linux)" with `sudo dnf install ./karaoke-queue-*.rpm` and `sudo apt install ./karaoke-queue_*.deb`, the installed-mode folder table, and change "18 or later" to "20 or later".
- [ ] **Step 2: CLAUDE.md:** replace the "no installer/packaging polish" out-of-scope clause with a pointer to the spec; note that new writable paths go through `src/paths.js`.
- [ ] **Step 3: `docs/launcher-and-tray.md`:** describe installed mode and how to cut a release (bump `version`, tag `v<version>`, push the tag, publish the draft).
- [ ] **Step 4: Verify** the file names in the README against `dist/`.
- [ ] **Step 5: Commit** `docs: installing and releasing`

---

## Left for the owner

- Install the Fedora package on a real desktop and check the app-grid entry, tray icon, TV window and a phone.
- Tag `v0.1.0` and publish the draft release.
