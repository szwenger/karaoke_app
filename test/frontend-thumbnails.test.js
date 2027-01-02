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
// loading="lazy" or an observer pattern, regardless of what any
// particular browser's lazy-load heuristics happen to do that day.
//
// loadThumbs() does use data-src, but only as a queue: it sets src on every
// waiting image itself, a few at a time, and never asks the browser whether one
// is visible enough to load. That is what the test below runs.
test('every cover gets loaded, a few at a time, on-screen ones first, without lazy loading', async () => {
  const source = await fs.readFile(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const html = source.match(/function songThumbHtml\(song\) \{[\s\S]*?\n  \}/)[0];
  const loader = source.match(/const MAX_THUMBS_LOADING[\s\S]*?function loadThumbs\(\) \{[\s\S]*?\n  \}/)[0];
  assert.doesNotMatch(html.replace(/^\s*\/\/.*$/gm, ''), /loading=["']lazy["']/);
  assert.doesNotMatch(loader, /IntersectionObserver/);

  const started = [];
  const image = (n) => ({
    dataset: { src: `/${n}` },
    offsetParent: n === 11 ? null : {}, // one in a hidden tab
    getBoundingClientRect: () => ({ top: n * 100, bottom: n * 100 + 50, height: 50 }),
    listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn; },
    set src(url) { started.push({ url, img: this }); },
  });
  const images = Array.from({ length: 12 }, (_, n) => image(n)).reverse();
  const document = { querySelectorAll: () => images.filter((i) => i.dataset.src) };
  new Function('document', 'window', `${loader}; loadThumbs();`)(document, { innerHeight: 400 });

  assert.deepEqual(started.map((s) => s.url).sort(), ['/0', '/1', '/2', '/3']);
  for (let n = 0; n < started.length; n++) {
    assert.ok(started.length - n <= 4, 'never more than 4 at once');
    started[n].img.listeners[n % 2 ? 'load' : 'error'](); // a failed one frees its place too
  }
  assert.equal(new Set(started.map((s) => s.url)).size, 12);
  assert.equal(started.at(-1).url, '/11', 'the hidden one comes last, but it does come');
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

async function startServer(songs, initialSettings, deps) {
  const queue = new Queue();
  const songIndex = new SongIndex(songs);
  const playback = new PlaybackController(null);
  const settings = new Settings(initialSettings);
  const orchestrator = new PlaybackOrchestrator(null, queue, songIndex, settings);
  const statsLog = new StatsLog();

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-thumb-e2e-'));
  const jpgPath = path.join(tmpDir, 'fake-thumb.jpg');
  await fs.writeFile(jpgPath, Buffer.from(TINY_JPEG_BASE64, 'base64'));
  const ensureThumbnail = async () => jpgPath; // every song "extracts" instantly to the same fixture

  const app = createApp(queue, songIndex, playback, new AdminAuth(), undefined, settings, orchestrator, ensureThumbnail, deps, statsLog);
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

// The dialog was still inert when its field got the focus, so the PIN needed an
// extra tap and an iPhone never opened its keyboard.
test('the PIN field has the focus right after opening it from the settings', async (t) => {
  let browser;
  try {
    browser = await require('playwright').chromium.launch();
  } catch (err) {
    t.skip(`could not launch headless Chromium (${err.message})`);
    return;
  }
  const { server, tmpDir, baseUrl } = await startServer([]);
  try {
    const page = await browser.newPage();
    await page.addInitScript(() => localStorage.setItem('karaoke.profileName', 'Test'));
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    // Within the click itself, because that is all an iPhone accepts.
    const focused = await page.evaluate(() => {
      document.getElementById('settings-toggle').click();
      return new Promise((resolve) => setTimeout(() => {
        document.getElementById('settings-admin-pill').click();
        resolve(document.activeElement.id);
      }, 300));
    });
    assert.equal(focused, 'admin-pin-input');
    await page.keyboard.type('12');
    assert.equal(await page.inputValue('#admin-pin-input'), '12');
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('the catalogue shows covers and a photo next to the list on a wide screen, and nothing new on a phone', async (t) => {
  let browser;
  try {
    browser = await require('playwright').chromium.launch();
  } catch (err) {
    t.skip(`could not launch headless Chromium (${err.message})`);
    return;
  }
  const song = (id, album) => ({ id, title: `Title ${id}`, artist: 'ABBA', album, filePath: `/media/${id}.mp4`, hasThumbnail: true, thumbnailStreamIndex: 1, mtimeMs: 1 });
  const songs = [song('a', 'Gold'), song('b', 'Gold'), song('c', 'Arrival'), { ...song('d'), thumbnailStreamIndex: null }];
  const artistPhotos = {
    find: async () => ({ file: 'x.jpg', author: 'Someone', license: 'CC BY 4.0', page: 'https://commons.wikimedia.org/' }),
    filePath: () => path.join(__dirname, '..', 'public', 'icons', 'icon-192.png'),
  };
  const { server, tmpDir, baseUrl } = await startServer(songs, { catalogueEnabled: true }, { artistPhotos });
  try {
    for (const wide of [true, false]) {
      const page = await browser.newPage({ viewport: { width: wide ? 1400 : 390, height: 844 } });
      const requests = [];
      page.on('request', (r) => requests.push(new URL(r.url()).pathname));
      await page.addInitScript(() => localStorage.setItem('karaoke.profileName', 'Test'));
      await page.goto(baseUrl, { waitUntil: 'networkidle' });
      await page.click('#catalogue-toggle');
      if (wide) await page.waitForSelector('.stage-floater img');
      await page.click('.catalogue-artist-row');
      await page.waitForSelector('#catalogue-song-list .song-item');
      await page.waitForTimeout(600);
      const slots = await page.$$eval('.stage-slot', (all) => all.map((s) => s.dataset.id));
      if (wide) {
        assert.deepEqual(slots, ['a', 'c'], 'one cover per album, no frames of a video');
        assert.equal(await page.textContent('.stage-credit'), 'Someone, CC BY 4.0');
        await page.hover('#catalogue-song-list [data-id="c"]');
        assert.equal(await page.textContent('.stage-line'), 'Title c');
        assert.equal(await page.getAttribute('.stage-slot.on', 'data-id'), 'c');
      } else {
        assert.deepEqual(slots, []);
        assert.deepEqual(requests.filter((r) => /covers|photo/.test(r)), []);
      }
      await page.close();
    }
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
