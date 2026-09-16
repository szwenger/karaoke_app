# Boot/Scan Splash Window Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A small borderless splash window shows live progress (with a working Cancel button) during boot, library rescan, and library optimize — the three long-running host-only operations that currently give the operator no feedback.

**Architecture:** A single reusable WinForms script (`scripts/splash.ps1`) polls a shared JSON status file every 300ms and renders phase text + a progress bar over the provided mic artwork. Node (`src/server.js`, `src/songIndex.js`) writes to that status file at existing progress checkpoints and honors a shared cancel-flag file. `scripts/tray.ps1` spawns the splash for all three triggers and is the only thing that knows about PowerShell/Node process boundaries.

**Tech Stack:** Node.js (existing Express/ws backend), PowerShell + WinForms (existing pattern, see `scripts/tray.ps1`), `node --test` for all Node-side tests.

**Spec:** `docs/superpowers/specs/2026-09-15-boot-scan-splash-design.md`

## Global Constraints

- One shared status file, fixed path: `os.tmpdir()/karaoke-scan-status.json` (Node) = `$env:TEMP\karaoke-scan-status.json` (PowerShell) — same path from both sides, no query params, no per-request override in production code.
- One shared cancel file, fixed path: `os.tmpdir()/karaoke-scan-cancel.flag`.
- Status JSON shape: `{ "phase": string, "done": number, "total": number, "finished": boolean, "error": string|null }`. `total: 0` (or absent) means indeterminate — splash shows a sweeping bar, not a filled one.
- Only one of {boot, rescan, optimize} is ever active at a time — no need to disambiguate which operation owns the file.
- No `Settings` gate — this is host/operator-only tooling (see spec's "Settings gate" section).
- Every write to the status/cancel files must be best-effort (never throw) — matches this codebase's existing graceful-degradation convention (`src/scanCache.js`, `src/log.js`).
- Reference artwork: `c:\Users\simon\Downloads\ChatGPT Image Sep 15, 2026, 11_21_35 PM.png` (1448×1086, ~4:3), copied into the repo at `assets/images/splash-background.png`.
- Splash font: the real `assets/fonts/Unbounded.ttf` (not `public/assets/fonts/` — verified the actual location; the spec's path was slightly off). Splash accent/text colors reuse the idle-overlay's fixed dark palette (`src/idleOverlayTemplates.js`'s `COLORS`: accent `#7c5cff`, text `#f4f2fa`), not the web app's light/dark-toggling CSS variables — this window, like the overlay, is a fixed dark surface regardless of OS theme.
- PowerShell files (`scripts/tray.ps1`, `scripts/splash.ps1`) have no automated test harness anywhere in this repo (confirmed: no Pester, no `*.tests.ps1`) — every PowerShell task in this plan is verified by a manual smoke-test checklist, consistent with how `tray.ps1` itself is already hand-verified today (its own header comments: "found via real use", "confirmed live"). Node-side tasks get full TDD via `node --test`, per this repo's actual test suite.
- **The assistant must never run `launch.bat`, `npm start`, or `node src/server.js`** (CLAUDE.md hard rule) — every manual verification step in this plan is written for the user to run themselves.

---

## File Structure

- **Create** `assets/images/splash-background.png` — copy of the reference artwork.
- **Create** `src/scanStatus.js` — status/cancel file read/write helpers, shared by boot and both scan routes.
- **Create** `test/scanStatus.test.js` — unit tests for the above.
- **Modify** `src/songIndex.js` — `mapWithConcurrency`/`scanMediaFolder` gain an optional `isCancelled` check.
- **Modify** `test/songIndex.test.js` — cancellation test for `mapWithConcurrency`.
- **Modify** `src/server.js` — `buildSongIndex()` writes boot-scan status; `main()` writes two more boot phases; `POST /api/library/rescan` and `POST /api/library/optimize` write progress, honor cancellation, and (rescan only) save the scan cache periodically instead of once at the end.
- **Modify** `test/server.test.js` — new tests for `buildSongIndex()`'s status writes and both routes' cancellation behavior.
- **Create** `scripts/splash.ps1` — the reusable splash window.
- **Modify** `scripts/tray.ps1` — spawns the splash for all three triggers, relays the boot PID, closes out the status file on ready/crash, and handles the boot-cancelled marker.
- **Modify** `docs/feedback.md` — mark §9.3/§9.4 implemented.

---

## Task 1: Copy the reference artwork into the repo

**Files:**
- Create: `assets/images/splash-background.png`

**Interfaces:**
- Produces: a real file at `assets/images/splash-background.png` that Task 8 (`splash.ps1`) loads directly.

- [ ] **Step 1: Copy the file**

```bash
mkdir -p "C:/Users/simon/Documents/02_Dev/GitHub/karaoke_app/assets/images"
cp "c:/Users/simon/Downloads/ChatGPT Image Sep 15, 2026, 11_21_35 PM.png" "C:/Users/simon/Documents/02_Dev/GitHub/karaoke_app/assets/images/splash-background.png"
```

- [ ] **Step 2: Verify it landed correctly**

Run: `node -e "console.log(require('fs').statSync('assets/images/splash-background.png').size)"`
Expected: prints a byte size > 0 (no ENOENT).

- [ ] **Step 3: Commit**

```bash
git add assets/images/splash-background.png
git commit -m "chore: add boot/scan splash background artwork"
```

---

## Task 2: `src/scanStatus.js` — shared status/cancel file helpers

**Files:**
- Create: `src/scanStatus.js`
- Test: `test/scanStatus.test.js`

**Interfaces:**
- Produces: `writeStatus({ phase, done, total, finished, error }, statusPath?)`, `isCancelled(cancelPath?)`, `clearCancelFlag(cancelPath?)`, `DEFAULT_STATUS_PATH`, `DEFAULT_CANCEL_PATH`. All three functions accept an optional path override (unit tests only — every other caller in this plan uses the default). None of the three ever throws.
- Consumes: nothing (leaf module — only `node:fs`, `node:os`, `node:path`).

- [ ] **Step 1: Write the failing tests**

```js
// test/scanStatus.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeStatus, isCancelled, clearCancelFlag } = require('../src/scanStatus');

function tmpPath(name) {
  return path.join(os.tmpdir(), `karaoke-scanstatus-test-${name}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
}

test('writeStatus writes the given fields as JSON to the given path', () => {
  const statusPath = tmpPath('write');
  try {
    writeStatus({ phase: 'Scanning...', done: 3, total: 10, finished: false, error: null }, statusPath);
    const parsed = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    assert.deepEqual(parsed, { phase: 'Scanning...', done: 3, total: 10, finished: false, error: null });
  } finally {
    fs.rmSync(statusPath, { force: true });
  }
});

test('writeStatus defaults done/total/finished/error when omitted', () => {
  const statusPath = tmpPath('defaults');
  try {
    writeStatus({ phase: 'Starting...' }, statusPath);
    const parsed = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    assert.deepEqual(parsed, { phase: 'Starting...', done: 0, total: 0, finished: false, error: null });
  } finally {
    fs.rmSync(statusPath, { force: true });
  }
});

test('writeStatus never throws even when the target directory does not exist', () => {
  const statusPath = path.join(tmpPath('missing-dir'), 'status.json');
  assert.doesNotThrow(() => writeStatus({ phase: 'x' }, statusPath));
});

test('isCancelled is false when the flag file does not exist, true once it does', () => {
  const cancelPath = tmpPath('cancel');
  try {
    assert.equal(isCancelled(cancelPath), false);
    fs.writeFileSync(cancelPath, '');
    assert.equal(isCancelled(cancelPath), true);
  } finally {
    fs.rmSync(cancelPath, { force: true });
  }
});

test('clearCancelFlag removes an existing flag and does not throw if it is already gone', () => {
  const cancelPath = tmpPath('clear');
  fs.writeFileSync(cancelPath, '');
  clearCancelFlag(cancelPath);
  assert.equal(fs.existsSync(cancelPath), false);
  assert.doesNotThrow(() => clearCancelFlag(cancelPath));
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/scanStatus.test.js`
Expected: FAIL — `Cannot find module '../src/scanStatus'`.

- [ ] **Step 3: Write the implementation**

```js
// src/scanStatus.js
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// One shared file for all three triggers (boot, rescan, optimize) — only one
// is ever active at a time in this single-server app, so a fixed well-known
// path is enough. See docs/superpowers/specs/2026-09-15-boot-scan-splash-design.md.
const DEFAULT_STATUS_PATH = path.join(os.tmpdir(), 'karaoke-scan-status.json');
const DEFAULT_CANCEL_PATH = path.join(os.tmpdir(), 'karaoke-scan-cancel.flag');

// Best-effort, same graceful-degradation convention as scanCache.js/log.js —
// a failed write just means the splash window (if one is even open) shows
// stale progress for one tick; it must never affect the real operation.
function writeStatus({ phase, done = 0, total = 0, finished = false, error = null }, statusPath = DEFAULT_STATUS_PATH) {
  try {
    fs.writeFileSync(statusPath, JSON.stringify({ phase, done, total, finished, error }));
  } catch {
    // disk full/permissions/missing dir — nothing watching it is worse off than before this existed
  }
}

function isCancelled(cancelPath = DEFAULT_CANCEL_PATH) {
  return fs.existsSync(cancelPath);
}

function clearCancelFlag(cancelPath = DEFAULT_CANCEL_PATH) {
  try {
    fs.unlinkSync(cancelPath);
  } catch {
    // already gone, or never existed — fine either way
  }
}

module.exports = { writeStatus, isCancelled, clearCancelFlag, DEFAULT_STATUS_PATH, DEFAULT_CANCEL_PATH };
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/scanStatus.test.js`
Expected: PASS, 5/5.

- [ ] **Step 5: Commit**

```bash
git add src/scanStatus.js test/scanStatus.test.js
git commit -m "feat: add shared scan-status/cancel-flag file helpers"
```

---

## Task 3: `mapWithConcurrency`/`scanMediaFolder` gain optional cancellation

**Files:**
- Modify: `src/songIndex.js:180-224`
- Test: `test/songIndex.test.js`

**Interfaces:**
- Consumes: nothing new.
- Produces: `mapWithConcurrency(items, limit, fn, onItemDone, isCancelled?)` — if given, `isCancelled` is checked (no args, returns truthy/falsy) before each worker starts its next item; once true, no further items start. `scanMediaFolder(mediaDir, { ..., isCancelled? })` forwards the same option through to `mapWithConcurrency`. Return shape is unchanged (an array the same length as `items`, with `undefined` holes for any item never started).

- [ ] **Step 1: Write the failing test**

Add to `test/songIndex.test.js` (near the other `mapWithConcurrency`-adjacent tests, or anywhere in the file — it imports from `../src/songIndex` already):

```js
test('mapWithConcurrency stops starting new items once isCancelled() returns true, without throwing', async () => {
  const { mapWithConcurrency } = require('../src/songIndex');
  let started = 0;
  const items = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const isCancelled = () => started >= 3;
  const results = await mapWithConcurrency(
    items,
    1, // concurrency 1 keeps this deterministic
    async (item) => {
      started++;
      return item * 2;
    },
    undefined,
    isCancelled,
  );
  assert.equal(started, 3);
  assert.equal(results.filter((r) => r !== undefined).length, 3);
});
```

(Check the top of `test/songIndex.test.js` for how `mapWithConcurrency` is already imported — if it's already destructured at the top of the file, use that binding instead of re-requiring inline.)

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/songIndex.test.js`
Expected: FAIL — `started` ends up `10`, not `3` (no cancellation support yet).

- [ ] **Step 3: Implement**

In `src/songIndex.js`, replace the `mapWithConcurrency` function and the call inside `scanMediaFolder`:

```js
async function mapWithConcurrency(items, limit, fn, onItemDone, isCancelled) {
  const results = new Array(items.length);
  let nextIndex = 0;
  let completed = 0;
  async function worker() {
    for (;;) {
      if (isCancelled?.()) return;
      const index = nextIndex++;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
      completed++;
      onItemDone?.(completed, items.length);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
```

```js
async function scanMediaFolder(
  mediaDir,
  { probe = ffprobe, concurrency = DEFAULT_PROBE_CONCURRENCY, onProgress, onFilesFound, cache, channelOrderOverrides, isCancelled } = {},
) {
  const filePaths = await walk(mediaDir);
  onFilesFound?.(filePaths.length);
  const effectiveProbe = cache ? wrapProbeWithCache(probe, cache, mediaDir) : probe;
  return mapWithConcurrency(
    filePaths,
    concurrency,
    (filePath) => buildSongRecord(mediaDir, filePath, effectiveProbe, channelOrderOverrides),
    onProgress,
    isCancelled,
  );
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/songIndex.test.js`
Expected: PASS, all tests including the new one.

- [ ] **Step 5: Commit**

```bash
git add src/songIndex.js test/songIndex.test.js
git commit -m "feat: mapWithConcurrency/scanMediaFolder support cooperative cancellation"
```

---

## Task 4: `buildSongIndex()` writes boot-scan status

**Files:**
- Modify: `src/server.js:1-40` (import), `src/server.js:896-947` (`buildSongIndex`)
- Test: `test/server.test.js`

**Interfaces:**
- Consumes: `scanStatus.writeStatus` (Task 2).
- Produces: `buildSongIndex({ statusPath } = {})` — same zero-arg call from `main()` keeps working (`statusPath` defaults to `scanStatus.DEFAULT_STATUS_PATH`); tests pass an override so they never touch the real `%TEMP%` file.

- [ ] **Step 1: Write the failing tests**

Add near the top of `test/server.test.js`, alongside the existing imports:

```js
const scanStatus = require('../src/scanStatus');
```

(Also add `buildSongIndex` to the existing `const { createApp, attachWebSocketServer } = require('../src/server');` line, making it `const { createApp, attachWebSocketServer, buildSongIndex } = require('../src/server');`.)

Add these tests near the end of the file, after the existing rescan/optimize tests:

```js
test('buildSongIndex(): with MEDIA_DIR unset, writes a status entry explaining there is nothing to scan', async () => {
  const statusPath = path.join(os.tmpdir(), `karaoke-test-boot-status-${Date.now()}.json`);
  const previousMediaDir = process.env.MEDIA_DIR;
  delete process.env.MEDIA_DIR;
  try {
    await buildSongIndex({ statusPath });
    const status = JSON.parse(await fs.readFile(statusPath, 'utf8'));
    assert.match(status.phase, /no media folder/i);
    assert.equal(status.finished, false);
  } finally {
    if (previousMediaDir === undefined) delete process.env.MEDIA_DIR; else process.env.MEDIA_DIR = previousMediaDir;
    await fs.rm(statusPath, { force: true });
  }
});

test('buildSongIndex(): with a real MEDIA_DIR, writes scan progress reaching done === total', async () => {
  const statusPath = path.join(os.tmpdir(), `karaoke-test-boot-status-${Date.now()}.json`);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-boot-scan-'));
  const previousMediaDir = process.env.MEDIA_DIR;
  process.env.MEDIA_DIR = dir;
  try {
    await fs.writeFile(path.join(dir, 'Artist One - Song One.mp4'), '');
    await buildSongIndex({ statusPath });
    const status = JSON.parse(await fs.readFile(statusPath, 'utf8'));
    assert.equal(status.phase, 'Scanning library...');
    assert.equal(status.done, 1);
    assert.equal(status.total, 1);
  } finally {
    if (previousMediaDir === undefined) delete process.env.MEDIA_DIR; else process.env.MEDIA_DIR = previousMediaDir;
    await fs.rm(statusPath, { force: true });
    await fs.rm(dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/server.test.js`
Expected: FAIL on both new tests — `buildSongIndex` doesn't accept an options object yet and never writes `statusPath`, so `fs.readFile` gets ENOENT.

- [ ] **Step 3: Implement**

In `src/server.js`, add the import near the other `require`s (after the `scanCache` require):

```js
const scanStatus = require('./scanStatus');
```

Replace `buildSongIndex()`:

```js
async function buildSongIndex({ statusPath } = {}) {
  const mediaDir = process.env.MEDIA_DIR;
  if (!mediaDir) {
    log.warn('MEDIA_DIR not set — starting with an empty song index.');
    scanStatus.writeStatus({ phase: 'No media folder configured — starting with an empty library.' }, statusPath);
    return new SongIndex();
  }
  try {
    const cache = await loadScanCache();
    let lastLogAt = Date.now();
    const songs = await scanMediaFolder(mediaDir, {
      cache,
      channelOrderOverrides: loadConfig().channelFilenameOrder,
      onFilesFound: (total) => {
        console.log(
          `Song index: found ${total} file(s) to scan in ${mediaDir}. ` +
            'Large libraries can take several minutes on first scan — this is normal ' +
            '(progress logs every ~10s below); repeat scans of the same files are much faster.',
        );
        scanStatus.writeStatus({ phase: 'Scanning library...', done: 0, total }, statusPath);
      },
      onProgress: (done, total) => {
        const now = Date.now();
        if (now - lastLogAt >= 10_000 || done === total) {
          console.log(`Song index: scanning... ${done}/${total} files`);
          scanStatus.writeStatus({ phase: 'Scanning library...', done, total }, statusPath);
          lastLogAt = now;
        }
      },
    });
    await saveScanCache(cache);
    console.log(`Song index: found ${songs.length} song(s) in ${mediaDir}`);
    return new SongIndex(songs);
  } catch (err) {
    log.warn(`Song index: failed to scan ${mediaDir} (${err.message}) — starting empty.`);
    scanStatus.writeStatus({ phase: `Library scan failed: ${err.message}` }, statusPath);
    return new SongIndex();
  }
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/server.test.js`
Expected: PASS, including both new tests and every pre-existing test in the file.

- [ ] **Step 5: Commit**

```bash
git add src/server.js test/server.test.js
git commit -m "feat: buildSongIndex() writes boot-scan progress to the shared status file"
```

---

## Task 5: `main()` writes the two post-scan boot phases

**Files:**
- Modify: `src/server.js:969-1085` (`main`)

**Interfaces:**
- Consumes: `scanStatus.writeStatus` (Task 2), already imported in Task 4.
- Produces: nothing new consumed by later tasks — this is the tail end of the boot phase sequence, the next signal (`finished: true`) comes from `tray.ps1` (Task 9), not from Node.

**No automated test**: `main()` has no test coverage anywhere in this codebase today (it constructs real mpv/hotspot/Express instances end-to-end — the exact thing CLAUDE.md forbids running from an assistant session). This task is two one-line additions next to existing log lines; verified by code review here and by the full manual smoke test in Task 10.

- [ ] **Step 1: Add the two status writes**

In `src/server.js`'s `main()`, right after `const { mpv, stopMpv } = await startMpv();` line, insert:

```js
scanStatus.writeStatus({ phase: 'Starting mpv...' });
```

...actually the natural place is *before* `startMpv()` is called, so the phase reflects what's about to happen, not what already finished. Insert immediately before the `startMpv()` line:

```js
scanStatus.writeStatus({ phase: 'Starting mpv...' });
const { mpv, stopMpv } = await startMpv();
```

And immediately before `server.listen(PORT, ...)`:

```js
scanStatus.writeStatus({ phase: 'Starting web server...' });
server.listen(PORT, () => {
```

- [ ] **Step 2: Review**

Read the diff (`git diff src/server.js`) and confirm both lines sit before the operation they describe, and that `scanStatus` is the already-imported module from Task 4 (no new import needed).

- [ ] **Step 3: Commit**

```bash
git add src/server.js
git commit -m "feat: main() reports mpv/web-server startup phases to the boot splash"
```

---

## Task 6: `POST /api/library/rescan` — progress, cancellation, periodic cache save

**Files:**
- Modify: `src/server.js:392-419`
- Test: `test/server.test.js`

**Interfaces:**
- Consumes: `scanStatus.writeStatus/isCancelled/clearCancelFlag` (Task 2), `isCancelled` option on `scanMediaFolder` (Task 3).
- Produces: on cancellation, the route responds `{ cancelled: true, songCount: <count before this rescan> }` (200, not the normal `{songCount, added, removed}` shape) and leaves `songIndex`/`queue` completely untouched.

- [ ] **Step 1: Write the failing tests**

Add to `test/server.test.js`, after the existing `'POST /api/library/rescan: MEDIA_DIR unreachable...'` test:

```js
test('POST /api/library/rescan: a pre-set cancel flag stops the scan and leaves the existing index untouched', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-rescan-cancel-'));
  try {
    await fs.writeFile(path.join(dir, 'Artist One - Song One.mp4'), '');
    const songIndex = new SongIndex();
    const queue = new Queue();
    const adminAuth = new AdminAuth('1234');
    const token = adminAuth.login('1234');
    const youtubeDeps = { mediaDir: dir, probe: async () => null };
    const { server, baseUrl } = await startServer({ songIndex, queue, adminAuth, youtubeDeps });
    try {
      const first = await request(baseUrl, 'POST', '/api/library/rescan', {}, { token });
      assert.equal(first.status, 200);
      assert.equal(songIndex.getAll().length, 1);

      await fs.writeFile(scanStatus.DEFAULT_CANCEL_PATH, '');
      const second = await request(baseUrl, 'POST', '/api/library/rescan', {}, { token });
      assert.deepEqual(second.json(), { cancelled: true, songCount: 1 });
      assert.equal(songIndex.getAll().length, 1); // untouched

      const stillFlagged = await fs.access(scanStatus.DEFAULT_CANCEL_PATH).then(() => true, () => false);
      assert.equal(stillFlagged, false); // route clears the flag once honored
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(scanStatus.DEFAULT_CANCEL_PATH, { force: true });
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/server.test.js`
Expected: FAIL — today's route ignores the cancel flag entirely and returns the normal `{songCount, added, removed}` body.

- [ ] **Step 3: Implement**

Replace the `POST /api/library/rescan` handler in `src/server.js`:

```js
app.post('/api/library/rescan', adminAuth.middleware(), asyncRoute(async (req, res) => {
    if (!mediaDir) return res.status(503).json({ error: 'no media folder configured' });
    scanStatus.clearCancelFlag();
    let songs;
    try {
      const cache = await loadScanCache();
      let lastSavedAt = Date.now();
      songs = await scanMediaFolder(mediaDir, {
        cache,
        probe,
        channelOrderOverrides: loadConfig().channelFilenameOrder,
        isCancelled: scanStatus.isCancelled,
        onProgress: (done, total) => {
          scanStatus.writeStatus({ phase: 'Rescanning library...', done, total });
          // Piggybacks on the same throttle as the progress log below — a
          // cancelled rescan still keeps whatever files it already
          // re-probed cached for next time, rather than only saving once
          // at the very end. Fire-and-forget: the final `await
          // saveScanCache(cache)` after the loop is the authoritative save.
          const now = Date.now();
          if (now - lastSavedAt >= 10_000 || done === total) {
            lastSavedAt = now;
            saveScanCache(cache).catch(() => {});
          }
        },
      });
      await saveScanCache(cache);
    } catch (err) {
      log.warn(`Library rescan failed to read ${mediaDir}: ${err.message}`);
      scanStatus.writeStatus({ phase: 'Rescan failed', finished: true, error: err.message });
      return res.status(503).json({ error: `Media folder not reachable: ${mediaDir}` });
    }
    if (scanStatus.isCancelled()) {
      scanStatus.clearCancelFlag();
      scanStatus.writeStatus({ phase: 'Rescan cancelled', finished: true });
      return res.json({ cancelled: true, songCount: songIndex.getAll().length });
    }
    const previousIds = new Set(songIndex.getAll().map((s) => s.id));
    const newIds = new Set(songs.map((s) => s.id));
    const added = songs.filter((s) => !previousIds.has(s.id)).length;
    const removed = [...previousIds].filter((id) => !newIds.has(id)).length;
    songIndex.setSongs(songs);
    queue.pruneMissingSongs(newIds);
    scanStatus.writeStatus({ phase: 'Rescan complete', finished: true });
    res.json({ songCount: songs.length, added, removed });
  }));
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/server.test.js`
Expected: PASS — the new test, plus both pre-existing rescan tests (`admin-gated, adds new files...` and `MEDIA_DIR unreachable...`) unchanged.

- [ ] **Step 5: Commit**

```bash
git add src/server.js test/server.test.js
git commit -m "feat: rescan route reports progress, honors cancellation, saves cache periodically"
```

---

## Task 7: `POST /api/library/optimize` — progress and cancellation

**Files:**
- Modify: `src/server.js:429-450`
- Test: `test/server.test.js`

**Interfaces:**
- Consumes: same as Task 6.
- Produces: on cancellation, responds `{ cancelled: true, songCount, extracted, failed }` (200) instead of the normal completion body — same field names, so callers don't need to branch on shape, just on the extra `cancelled` flag.

- [ ] **Step 1: Write the failing test**

Add to `test/server.test.js`, after the existing optimize test:

```js
test('POST /api/library/optimize: a pre-set cancel flag stops it before extracting anything', async () => {
  const songIndex = new SongIndex([
    { id: 'song-a', title: 'Song A', artist: null, hasThumbnail: true, thumbnailStreamIndex: 1 },
  ]);
  const adminAuth = new AdminAuth('1234');
  const token = adminAuth.login('1234');
  const extractedFor = [];
  const ensureThumbnail = async (song) => {
    extractedFor.push(song.id);
    return `/fake/${song.id}.jpg`;
  };
  const { server, baseUrl } = await startServer({ songIndex, adminAuth, ensureThumbnail });
  try {
    await fs.writeFile(scanStatus.DEFAULT_CANCEL_PATH, '');
    const res = await request(baseUrl, 'POST', '/api/library/optimize', {}, { token });
    assert.deepEqual(res.json(), { cancelled: true, songCount: 1, extracted: 0, failed: 0 });
    assert.deepEqual(extractedFor, []);
  } finally {
    closeServer(server);
    await fs.rm(scanStatus.DEFAULT_CANCEL_PATH, { force: true });
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/server.test.js`
Expected: FAIL — today's route ignores the cancel flag and extracts the thumbnail regardless.

- [ ] **Step 3: Implement**

Replace the `POST /api/library/optimize` handler:

```js
app.post('/api/library/optimize', adminAuth.middleware(), asyncRoute(async (req, res) => {
    scanStatus.clearCancelFlag();
    const songs = songIndex.getAll().filter((s) => s.hasThumbnail);
    let lastLogAt = Date.now();
    let extracted = 0;
    let completed = 0;
    await mapWithConcurrency(
      songs,
      DEFAULT_PROBE_CONCURRENCY,
      async (song) => {
        const path = await ensureThumbnail(song);
        if (path) extracted++;
        return path;
      },
      (done, total) => {
        completed = done;
        scanStatus.writeStatus({ phase: 'Optimizing library...', done, total });
        const now = Date.now();
        if (now - lastLogAt >= 10_000 || done === total) {
          console.log(`Library optimize: extracting thumbnails... ${done}/${total}`);
          lastLogAt = now;
        }
      },
      scanStatus.isCancelled,
    );
    if (scanStatus.isCancelled()) {
      scanStatus.clearCancelFlag();
      scanStatus.writeStatus({ phase: 'Optimize cancelled', finished: true });
      return res.json({ cancelled: true, songCount: songs.length, extracted, failed: completed - extracted });
    }
    scanStatus.writeStatus({ phase: 'Optimize complete', finished: true });
    res.json({ songCount: songs.length, extracted, failed: completed - extracted });
  }));
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/server.test.js`
Expected: PASS — the new test, plus the pre-existing optimize test unchanged (`failed: completed - extracted` is equal to the old `results.length - extracted` whenever nothing was cancelled, since `completed === songs.length` in that case).

- [ ] **Step 5: Commit**

```bash
git add src/server.js test/server.test.js
git commit -m "feat: optimize route reports progress and honors cancellation"
```

---

## Task 8: `scripts/splash.ps1` — the splash window itself

**Files:**
- Create: `scripts/splash.ps1`

**Interfaces:**
- Consumes: `assets/images/splash-background.png` (Task 1), `assets/fonts/Unbounded.ttf` (already in the repo), the status/cancel file JSON shape from Task 2.
- Produces: a standalone script invoked as `splash.ps1 -Title <string> -StatusFile <path> -CancelFile <path> -Mode Boot|Rescan|Optimize [-NodePid <int>]`, consumed by Task 9.

**No automated test** (see Global Constraints — no PowerShell test harness in this repo). Verified by the manual checklist in Step 2.

- [ ] **Step 1: Write the script**

```powershell
# scripts/splash.ps1
# Reusable splash window for the three long-running host-only operations
# (boot, library rescan, library optimize) — see
# docs/superpowers/specs/2026-09-15-boot-scan-splash-design.md.
param(
    [string]$Title = "Karaoke Server",
    [Parameter(Mandatory=$true)][string]$StatusFile,
    [Parameter(Mandatory=$true)][string]$CancelFile,
    [ValidateSet('Boot','Rescan','Optimize')][string]$Mode = 'Boot',
    [int]$NodePid = 0
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# Same AttachConsole/PostMessage WM_CLOSE pattern tray.ps1's own Invoke-Quit
# already uses — duplicated here rather than shared, since there's no
# PowerShell-module infrastructure in this repo for ~15 lines.
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class KaraokeSplashWin32 {
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool AttachConsole(uint dwProcessId);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool FreeConsole();
    [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
}
"@
$WM_CLOSE = 0x0010

$RepoRoot = Split-Path -Parent $PSScriptRoot
$ImagePath = Join-Path $RepoRoot "assets\images\splash-background.png"
$FontPath = Join-Path $RepoRoot "assets\fonts\Unbounded.ttf"

# --- Font: the app's real Unbounded.ttf, not an approximated system font ---
$fonts = New-Object System.Drawing.Text.PrivateFontCollection
try { $fonts.AddFontFile($FontPath) } catch {}
$phaseFontFamily = if ($fonts.Families.Length -gt 0) { $fonts.Families[0] } else { [System.Drawing.FontFamily]::GenericSansSerif }
$phaseFont = New-Object System.Drawing.Font($phaseFontFamily, 12, [System.Drawing.FontStyle]::Bold)

# --- Colors: the same fixed dark-purple palette as the idle-screen overlay
# (src/idleOverlayTemplates.js's COLORS) — this window, like that one, is a
# fixed dark surface, not the web app's light/dark-toggling CSS variables. ---
$AccentColor = [System.Drawing.ColorTranslator]::FromHtml("#7c5cff")
$TextColor = [System.Drawing.ColorTranslator]::FromHtml("#f4f2fa")
$StripColor = [System.Drawing.ColorTranslator]::FromHtml("#14121c")
$TrackColor = [System.Drawing.ColorTranslator]::FromHtml("#2d2922")

# --- Window: borderless, topmost, no taskbar entry, centered on the primary
# screen, a fixed compact size matching the reference artwork's aspect ratio
# (1448x1086, ~4:3) scaled down — not a full-screen takeover. ---
$WindowWidth = 420
$WindowHeight = 315
$form = New-Object System.Windows.Forms.Form
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$form.TopMost = $true
$form.ShowInTaskbar = $false
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$screen = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$form.Size = New-Object System.Drawing.Size($WindowWidth, $WindowHeight)
$form.Location = New-Object System.Drawing.Point(
    ($screen.X + [int](($screen.Width - $WindowWidth) / 2)),
    ($screen.Y + [int](($screen.Height - $WindowHeight) / 2))
)
$form.Text = $Title

$background = New-Object System.Windows.Forms.PictureBox
$background.Dock = [System.Windows.Forms.DockStyle]::Fill
$background.SizeMode = [System.Windows.Forms.PictureBoxSizeMode]::StretchImage
try { $background.Image = [System.Drawing.Image]::FromFile($ImagePath) } catch {}
$form.Controls.Add($background)

# --- Bottom strip: a solid dark band (not the artwork) so the phase label,
# progress bar, and Cancel button stay legible no matter where they land
# over the image. Everything interactive lives in here, added after the
# PictureBox so it draws on top of it. ---
$StripHeight = 84
$strip = New-Object System.Windows.Forms.Panel
$strip.BackColor = $StripColor
$strip.Size = New-Object System.Drawing.Size($WindowWidth, $StripHeight)
$strip.Location = New-Object System.Drawing.Point(0, ($WindowHeight - $StripHeight))
$form.Controls.Add($strip)

$phaseLabel = New-Object System.Windows.Forms.Label
$phaseLabel.ForeColor = $TextColor
$phaseLabel.Font = $phaseFont
$phaseLabel.AutoSize = $false
$phaseLabel.Location = New-Object System.Drawing.Point(16, 8)
$phaseLabel.Size = New-Object System.Drawing.Size(($WindowWidth - 32), 24)
$phaseLabel.Text = "Starting..."
$strip.Controls.Add($phaseLabel)

# --- Owner-drawn progress bar: a native ProgressBar can't be recolored
# without owner-draw plumbing, so this is just two nested Panels — a dark
# track and an accent-purple fill resized on every poll tick. ---
$track = New-Object System.Windows.Forms.Panel
$track.BackColor = $TrackColor
$track.Location = New-Object System.Drawing.Point(16, 36)
$track.Size = New-Object System.Drawing.Size(($WindowWidth - 32), 10)
$strip.Controls.Add($track)

$fill = New-Object System.Windows.Forms.Panel
$fill.BackColor = $AccentColor
$fill.Location = New-Object System.Drawing.Point(0, 0)
$fill.Size = New-Object System.Drawing.Size(0, 10)
$track.Controls.Add($fill)

$cancelButton = New-Object System.Windows.Forms.Button
$cancelButton.Text = "Cancel"
$cancelButton.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
$cancelButton.FlatAppearance.BorderColor = $TextColor
$cancelButton.BackColor = $StripColor
$cancelButton.ForeColor = $TextColor
$cancelButton.Size = New-Object System.Drawing.Size(90, 26)
$cancelButton.Location = New-Object System.Drawing.Point(($WindowWidth - 90 - 16), 50)
$strip.Controls.Add($cancelButton)

$script:cancelled = $false
function Invoke-Cancel {
    if ($script:cancelled) { return }
    $script:cancelled = $true
    $cancelButton.Enabled = $false
    $cancelButton.Text = "Cancelling..."
    $phaseLabel.Text = "Cancelling..."
    try { New-Item -Path $CancelFile -ItemType File -Force | Out-Null } catch {}

    if ($Mode -eq 'Boot' -and $NodePid -gt 0) {
        # A cooperative flag check can't cover every boot phase (mpv
        # starting, idle-screen generation, etc. have no natural
        # cancel-check point of their own) — so Boot cancel is a direct
        # kill, mirroring tray.ps1's own Invoke-Quit.
        try {
            $proc = Get-Process -Id $NodePid -ErrorAction SilentlyContinue
            if ($proc -and -not $proc.HasExited) {
                [KaraokeSplashWin32]::FreeConsole() | Out-Null
                if ([KaraokeSplashWin32]::AttachConsole([uint32]$NodePid)) {
                    $hwnd = [KaraokeSplashWin32]::GetConsoleWindow()
                    [KaraokeSplashWin32]::FreeConsole() | Out-Null
                    if ($hwnd -ne [IntPtr]::Zero) {
                        [KaraokeSplashWin32]::PostMessage($hwnd, $WM_CLOSE, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
                    }
                }
                $exited = $proc.WaitForExit(5000)
                if (-not $exited) { Stop-Process -Id $NodePid -Force -ErrorAction SilentlyContinue }
            }
        } catch {}
        try {
            New-Item -Path (Join-Path $env:TEMP "karaoke-boot-cancelled.flag") -ItemType File -Force | Out-Null
        } catch {}
    }
}
$cancelButton.add_Click({ Invoke-Cancel })

# --- Poll the status file every 300ms; finished:true (success, error, or
# cancelled) closes this window. Read errors (file not written yet, or a
# torn write mid-update) are swallowed — the previous tick's display just
# stays put for one more tick, same graceful-degradation convention as the
# rest of this app. ---
$script:marqueePos = 0
$pollTimer = New-Object System.Windows.Forms.Timer
$pollTimer.Interval = 300
$pollTimer.add_Tick({
    try {
        if (-not (Test-Path $StatusFile)) { return }
        $status = Get-Content -Path $StatusFile -Raw | ConvertFrom-Json

        if ($status.phase -and -not $script:cancelled) { $phaseLabel.Text = $status.phase }

        $trackWidth = $track.Width
        if ($status.total -and $status.total -gt 0) {
            $fraction = [Math]::Min(1.0, $status.done / $status.total)
            $fill.Location = New-Object System.Drawing.Point(0, 0)
            $fill.Size = New-Object System.Drawing.Size([int]($trackWidth * $fraction), 10)
        } else {
            # Indeterminate: a fixed-width block sweeping left-to-right.
            $sweepWidth = [int]($trackWidth * 0.25)
            $script:marqueePos = ($script:marqueePos + 6) % ($trackWidth + $sweepWidth)
            $fill.Size = New-Object System.Drawing.Size($sweepWidth, 10)
            $fill.Location = New-Object System.Drawing.Point(([int]$script:marqueePos - $sweepWidth), 0)
        }

        if ($status.finished) {
            $pollTimer.Stop()
            $form.Close()
        }
    } catch {
        # Swallow — see comment above.
    }
})
$pollTimer.Start()

[System.Windows.Forms.Application]::Run($form)
```

- [ ] **Step 2: Manual verification checklist**

Ask the user to run these themselves (the assistant must never launch this app — CLAUDE.md):

1. From a terminal: `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/splash.ps1 -StatusFile "$env:TEMP\test-status.json" -CancelFile "$env:TEMP\test-cancel.flag" -Mode Boot -NodePid 0`
2. Confirm: a small borderless window appears roughly centered on screen, showing the mic artwork, "Starting..." text, and a Cancel button — no title bar, no taskbar entry.
3. In a second terminal, write a progress update: `'{"phase":"Scanning library...","done":40,"total":100,"finished":false,"error":null}' | Set-Content "$env:TEMP\test-status.json"` — confirm the label and bar update within ~300ms.
4. Write an indeterminate update (`"total":0`) — confirm the bar switches to a sweeping animation instead of sitting still.
5. Click Cancel — confirm the button disables and the label reads "Cancelling..." (with `-NodePid 0`, there's nothing to kill, so this exercises the flag-write path only).
6. Write `'{"phase":"Done","done":1,"total":1,"finished":true,"error":null}' | Set-Content "$env:TEMP\test-status.json"` — confirm the window closes itself within ~300ms.
7. Clean up: `Remove-Item "$env:TEMP\test-status.json","$env:TEMP\test-cancel.flag" -ErrorAction SilentlyContinue`

- [ ] **Step 3: Commit**

```bash
git add scripts/splash.ps1
git commit -m "feat: add scripts/splash.ps1, the reusable boot/scan splash window"
```

---

## Task 9: Wire `scripts/tray.ps1` to spawn the splash for all three triggers

**Files:**
- Modify: `scripts/tray.ps1`

**Interfaces:**
- Consumes: `scripts/splash.ps1` (Task 8), the status/cancel file paths (Task 2's `DEFAULT_STATUS_PATH`/`DEFAULT_CANCEL_PATH`, mirrored here as PowerShell string constants since this script can't `require()` the Node module).

**No automated test** (see Global Constraints). Verified by the manual checklist in Step 3.

- [ ] **Step 1: Add shared constants and a `Start-Splash` helper**

Insert after the existing `$Port = ...` line (around line 76):

```powershell
$StatusFile = Join-Path $env:TEMP "karaoke-scan-status.json"
$CancelFile = Join-Path $env:TEMP "karaoke-scan-cancel.flag"
$BootCancelledFlag = Join-Path $env:TEMP "karaoke-boot-cancelled.flag"
$SplashScript = Join-Path $RepoRoot "scripts\splash.ps1"

# Never fatal — a splash-launch failure must not abort boot or a scan
# (the actual node/HTTP work behind it doesn't depend on the splash at
# all). Clears any stale files from a previous crashed run before
# starting, so a leftover finished:true or cancel flag from last time
# can't make the new splash close/cancel itself instantly.
function Start-Splash([string]$Mode, [int]$NodeProcessId = 0) {
    try { Remove-Item $StatusFile, $CancelFile, $BootCancelledFlag -ErrorAction SilentlyContinue } catch {}
    $splashArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $SplashScript,
        '-Title', 'Karaoke Server', '-StatusFile', $StatusFile, '-CancelFile', $CancelFile, '-Mode', $Mode)
    if ($NodeProcessId -gt 0) { $splashArgs += @('-NodePid', $NodeProcessId) }
    try {
        return Start-Process -FilePath "powershell" -ArgumentList $splashArgs -WindowStyle Hidden -PassThru
    } catch {
        Log "Start-Splash failed (non-fatal): $($_.Exception.Message)"
        return $null
    }
}
```

- [ ] **Step 2: Wire Boot mode**

Replace the existing node-start block (currently):

```powershell
try {
    $serverProc = Start-Process -FilePath "node" -ArgumentList "src/server.js" `
        -WorkingDirectory $RepoRoot -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput $ServerStdoutLog -RedirectStandardError $ServerStderrLog
    Log "node started, PID=$($serverProc.Id)"
} catch {
    Show-FatalError("Couldn't start the karaoke server:`n$($_.Exception.Message)")
    exit 1
}
```

with:

```powershell
try {
    $serverProc = Start-Process -FilePath "node" -ArgumentList "src/server.js" `
        -WorkingDirectory $RepoRoot -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput $ServerStdoutLog -RedirectStandardError $ServerStderrLog
    Log "node started, PID=$($serverProc.Id)"
} catch {
    Show-FatalError("Couldn't start the karaoke server:`n$($_.Exception.Message)")
    exit 1
}
$script:splashProc = Start-Splash -Mode 'Boot' -NodeProcessId $serverProc.Id
```

Then, inside the `$pollTimer.add_Tick({...})` handler, find the `if (-not $script:ready) { ... if ($resp.StatusCode -eq 200) { ... } }` block and add a status write right after `$script:ready = $true`:

```powershell
$script:ready = $true
Log "server ready"
$icon.Text = "Karaoke Server"
try {
    @{ phase = "Ready"; done = 0; total = 0; finished = $true; error = $null } | ConvertTo-Json -Compress | Set-Content -Path $StatusFile
} catch {}
Start-Process "http://localhost:$Port/"
```

And in the same tick handler's `if ($serverProc.HasExited) { ... }` block, replace:

```powershell
if ($serverProc.HasExited) {
    if ($script:quitting) { return } # Invoke-Quit already handles its own shutdown/messaging
    $pollTimer.Stop()
    $elapsed = [int]((Get-Date) - $script:startedAt).TotalSeconds
    $exitCodeSuffix = if ($null -ne $serverProc.ExitCode) { " (exit code $($serverProc.ExitCode))" } else { "" }
    Log "server process exited on its own after ${elapsed}s${exitCodeSuffix}; auto-quitting tray"
    $icon.ShowBalloonTip(8000, "Karaoke Server", `
        "The server stopped unexpectedly after ${elapsed}s${exitCodeSuffix}. " + `
        "Check $ServerStderrLog for the reason.", [System.Windows.Forms.ToolTipIcon]::Error)
    $icon.Visible = $false
    Start-Sleep -Milliseconds 500
    [System.Windows.Forms.Application]::Exit()
    return
}
```

with:

```powershell
if ($serverProc.HasExited) {
    if ($script:quitting) { return } # Invoke-Quit already handles its own shutdown/messaging
    $pollTimer.Stop()
    if (Test-Path $BootCancelledFlag) {
        Log "boot was cancelled via the splash window; quitting tray with no crash balloon"
        try { Remove-Item $BootCancelledFlag -ErrorAction SilentlyContinue } catch {}
        $icon.Visible = $false
        [System.Windows.Forms.Application]::Exit()
        return
    }
    $elapsed = [int]((Get-Date) - $script:startedAt).TotalSeconds
    $exitCodeSuffix = if ($null -ne $serverProc.ExitCode) { " (exit code $($serverProc.ExitCode))" } else { "" }
    Log "server process exited on its own after ${elapsed}s${exitCodeSuffix}; auto-quitting tray"
    try {
        @{ phase = "Server stopped unexpectedly"; done = 0; total = 0; finished = $true; error = "server exited" } |
            ConvertTo-Json -Compress | Set-Content -Path $StatusFile
    } catch {}
    $icon.ShowBalloonTip(8000, "Karaoke Server", `
        "The server stopped unexpectedly after ${elapsed}s${exitCodeSuffix}. " + `
        "Check $ServerStderrLog for the reason.", [System.Windows.Forms.ToolTipIcon]::Error)
    $icon.Visible = $false
    Start-Sleep -Milliseconds 500
    [System.Windows.Forms.Application]::Exit()
    return
}
```

- [ ] **Step 3: Wire Rescan/Optimize modes**

Replace `Invoke-RescanLibrary`:

```powershell
function Invoke-RescanLibrary {
    $splash = Start-Splash -Mode 'Rescan'
    try {
        $result = Invoke-RestMethod -Uri "http://localhost:$Port/api/library/rescan" -Method Post -TimeoutSec 300
        $icon.ShowBalloonTip(6000, "Karaoke Server", `
            "Library rescanned: $($result.songCount) song(s), $($result.added) added, $($result.removed) removed.", `
            [System.Windows.Forms.ToolTipIcon]::Info)
    } catch {
        $message = $_.Exception.Message
        if ($_.ErrorDetails.Message) {
            try {
                $body = $_.ErrorDetails.Message | ConvertFrom-Json
                if ($body.error) { $message = $body.error }
            } catch {}
        }
        [System.Windows.Forms.MessageBox]::Show("Couldn't rescan the library: $message", `
            "Karaoke Server", [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning) | Out-Null
    } finally {
        # Belt-and-suspenders: the route itself writes finished:true on every
        # path (success/error/cancelled), but if Invoke-RestMethod never even
        # reached it (server unreachable), nothing else would ever close the
        # splash — so force it closed regardless of how the request ended.
        try {
            if ($splash -and -not $splash.HasExited) { Stop-Process -Id $splash.Id -Force -ErrorAction SilentlyContinue }
        } catch {}
    }
}
```

Replace `Invoke-OptimizeLibrary` the same way:

```powershell
function Invoke-OptimizeLibrary {
    $splash = Start-Splash -Mode 'Optimize'
    try {
        $result = Invoke-RestMethod -Uri "http://localhost:$Port/api/library/optimize" -Method Post -TimeoutSec 1800
        $icon.ShowBalloonTip(6000, "Karaoke Server", `
            "Library optimized: $($result.extracted)/$($result.songCount) thumbnail(s) extracted.", `
            [System.Windows.Forms.ToolTipIcon]::Info)
    } catch {
        $message = $_.Exception.Message
        if ($_.ErrorDetails.Message) {
            try {
                $body = $_.ErrorDetails.Message | ConvertFrom-Json
                if ($body.error) { $message = $body.error }
            } catch {}
        }
        [System.Windows.Forms.MessageBox]::Show("Couldn't optimize the library: $message", `
            "Karaoke Server", [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning) | Out-Null
    } finally {
        try {
            if ($splash -and -not $splash.HasExited) { Stop-Process -Id $splash.Id -Force -ErrorAction SilentlyContinue }
        } catch {}
    }
}
```

- [ ] **Step 4: Manual verification checklist**

Ask the user to run these themselves (never the assistant — CLAUDE.md):

1. Run `launch.bat`. Confirm the splash window appears within about a second (well before the browser opens), shows "Starting..." then transitions through scan/mpv/web-server phases, and closes itself the moment the browser tab opens.
2. Click Cancel partway through a fresh boot (ideally during the library scan on a real, non-trivial `MEDIA_DIR`). Confirm: the node process exits, the tray icon never appears stuck, and no crash balloon is shown (check `%TEMP%\karaoke-tray.log` for the "boot was cancelled" line).
3. Let a normal boot finish, then right-click the tray icon → "Rescan library". Confirm the splash reappears in Rescan mode, shows progress, and closes itself when the rescan's balloon notification appears.
4. Click Cancel mid-rescan. Confirm the balloon/response reflects a smaller-than-full song count was left untouched (check the admin panel's song count didn't change), and that a second rescan afterward is fast (periodic cache saves preserved progress).
5. Repeat 3-4 for "Optimize library (extract thumbnails)".

- [ ] **Step 5: Commit**

```bash
git add scripts/tray.ps1
git commit -m "feat: tray.ps1 spawns the splash window for boot, rescan, and optimize"
```

---

## Task 10: Update `docs/feedback.md` and run the full manual smoke test

**Files:**
- Modify: `docs/feedback.md:925` (§9.3), `docs/feedback.md:950` (§9.4)

- [ ] **Step 1: Add "Implemented" markers**

Under both `### 9.3 Improve scan-progress readability` and `### 9.4 Add an "Optimize library" batch thumbnail pre-extraction action`, add a blockquote (matching this file's existing convention — check a few other `> **Implemented (...)**` examples elsewhere in the file for exact phrasing/date format):

```markdown
> **Implemented (2026-09-16):** a borderless splash window (see
> `docs/superpowers/specs/2026-09-15-boot-scan-splash-design.md`) now shows live phase text
> and a progress bar for boot, rescan, and optimize, with a working Cancel button for all
> three.
```

- [ ] **Step 2: Full manual smoke test**

Ask the user to work through Task 8 Step 2 and Task 9 Step 4's checklists together in one real session (boot → rescan → optimize → cancel each at least once), since this is the first time all the pieces run together end-to-end. The assistant cannot do this step — CLAUDE.md forbids running `launch.bat`/`npm start`/`node src/server.js` from an assistant session.

- [ ] **Step 3: Run the full Node test suite one more time**

Run: `npm test`
Expected: all tests pass (this plan added `test/scanStatus.test.js` and extended `test/songIndex.test.js`/`test/server.test.js` — this is the final check that nothing regressed).

- [ ] **Step 4: Commit**

```bash
git add docs/feedback.md
git commit -m "docs: mark boot/scan splash feedback items implemented"
```
