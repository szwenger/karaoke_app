const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { createApp, attachWebSocketServer } = require('../src/server');
const { Queue } = require('../src/queue');
const { SongIndex } = require('../src/songIndex');
const { PlaybackController } = require('../src/playback');
const { PlaybackOrchestrator } = require('../src/playbackOrchestrator');
const { AdminAuth } = require('../src/auth');
const { Settings } = require('../src/settings');
const { StatsLog } = require('../src/statsLog');

// Guards against re-introducing *any* deferred-loading strategy for
// #search-results thumbnails — not just the original loading="lazy" bug, but
// also a hand-rolled IntersectionObserver replacement tried during the same
// investigation, which looked correct (unit-testable logic, worked in this
// very suite's own headless-Chromium E2E test below) and still failed to
// ever load thumbnails in a real browser. Playwright's headless Chromium
// turns out not to reproduce either failure (see the E2E test below, which
// passes against both the broken and the fixed markup) — this static check
// is the one part of the regression that's actually deterministic: it reads
// the real served file and fails the instant songThumbHtml goes back to
// loading="lazy" or a data-src/observer pattern, regardless of what any
// particular browser's lazy-load heuristics happen to do that day.
test('songThumbHtml renders thumbnails eagerly — no loading="lazy", no data-src deferral', async () => {
  const source = await fs.readFile(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const match = source.match(/function songThumbHtml\(song\) \{[\s\S]*?\n  \}/);
  assert.ok(match, 'could not find songThumbHtml in public/app.js — did it move or get renamed?');
  // Only the actual returned template literal, not the surrounding comments
  // (which reference loading="lazy" in prose, describing why it was removed).
  const returnLine = match[0].match(/return song\.hasThumbnail[\s\S]*?: '<div class="song-thumb-placeholder"[^;]*;/);
  assert.ok(returnLine, 'could not find the return statement inside songThumbHtml');
  const markup = returnLine[0];
  assert.doesNotMatch(markup, /loading=["']lazy["']/, 'must not defer via native loading="lazy" — see the Ed Sheeran repro in git history');
  assert.doesNotMatch(markup, /data-src=/, 'must not defer via a data-src/IntersectionObserver pattern — also failed in real-world testing');
  assert.match(markup, /<img class="song-thumb" src="/, 'must set src= directly so the browser fetches immediately');
});

// This is the one test in the suite that drives a real browser (playwright,
// already a runtime dependency — see src/idleOverlay.js) against a real
// server instead of just exercising functions. Nothing short of that would
// have caught this bug: two separate implementations (native loading="lazy",
// then a hand-rolled IntersectionObserver) both looked correct on inspection
// and both failed silently in a real browser — see the history in
// public/app.js's songThumbHtml comment. Same graceful-skip convention as
// idleOverlay.js: a missing/unlaunchable Chromium skips this test instead of
// failing the whole suite (e.g. a CI image with playwright installed but no
// browser downloaded yet).

// A real (if minimal) JPEG — res.sendFile just streams bytes, but the browser
// still has to decode it for the <img>'s onload to actually fire, so a plain
// text placeholder wouldn't exercise the real load path this test checks.
const TINY_JPEG_BASE64 =
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCdABmX/9k=';

async function startServer(songs) {
  const queue = new Queue();
  const songIndex = new SongIndex(songs);
  const playback = new PlaybackController(null);
  const settings = new Settings();
  const orchestrator = new PlaybackOrchestrator(null, queue, songIndex, settings);
  const statsLog = new StatsLog();

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-thumb-e2e-'));
  const jpgPath = path.join(tmpDir, 'fake-thumb.jpg');
  await fs.writeFile(jpgPath, Buffer.from(TINY_JPEG_BASE64, 'base64'));
  const ensureThumbnail = async () => jpgPath; // every song "extracts" instantly to the same fixture

  const app = createApp(queue, songIndex, playback, new AdminAuth(), undefined, settings, orchestrator, ensureThumbnail, undefined, statsLog);
  const server = http.createServer(app);
  attachWebSocketServer(server, queue, songIndex, playback, settings, orchestrator);
  server.listen(0);
  await once(server, 'listening');
  const { port } = server.address();
  return { server, tmpDir, baseUrl: `http://localhost:${port}` };
}

test('search result thumbnails all load on their own, with no scrolling and no manual wait beyond the search debounce', async (t) => {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch {
    t.skip('playwright not installed');
    return;
  }

  const songs = Array.from({ length: 20 }, (_, i) => ({
    id: `song-${i}`,
    title: `Ed Sheeran Song ${i}`,
    artist: 'Ed Sheeran',
    filePath: `/media/song-${i}.mp4`,
    hasThumbnail: true,
    mtimeMs: 1,
  }));
  const { server, tmpDir, baseUrl } = await startServer(songs);

  let browser;
  try {
    browser = await chromium.launch();
  } catch (err) {
    t.skip(`could not launch headless Chromium (${err.message}) — is it downloaded?`);
    server.closeAllConnections();
    server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
    return;
  }

  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    // Same search-as-you-type flow as the real repro (two keystrokes,
    // debounced re-render — see initSearch in app.js), deliberately never
    // scrolling #search-results afterwards.
    await page.type('#search-input', 'Ed', { delay: 20 });
    await page.type('#search-input', ' Sheeran', { delay: 20 });
    await page.waitForSelector('.song-thumb', { timeout: 2000 });
    await page.waitForFunction(
      () => document.querySelectorAll('.song-thumb').length === document.querySelectorAll('.song-thumb.loaded').length,
      { timeout: 5000 },
    );

    const total = await page.locator('.song-thumb').count();
    const loaded = await page.locator('.song-thumb.loaded').count();
    const withSrc = await page.$$eval('.song-thumb', (imgs) => imgs.filter((img) => img.getAttribute('src')).length);

    assert.equal(total, 20);
    assert.equal(loaded, 20, 'every rendered thumbnail must reach .loaded without scrolling or extra waiting');
    assert.equal(withSrc, 20, 'every rendered thumbnail must actually have its src set, not be stuck on a deferred placeholder');
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
