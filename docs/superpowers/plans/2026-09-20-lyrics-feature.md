# Lyrics Feature Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fetch, store, and surface lyrics for YouTube-downloaded songs (lrclib.net primary, optional Genius fallback), plus a real multi-step progress indicator for the download and edit-metadata flows.

**Architecture:** Two new backend modules (`src/lyrics.js` fetch, `src/lyricsStore.js` persisted store) plug into the existing MusicBrainz→Yandex→cover-art enrichment chain in `src/server.js`'s two downloaded-song routes. `hasLyrics` rides alongside the existing `isFavorite`/`isDownloaded` song-record fields. A new fullscreen lyrics panel in `public/app.js`/`index.html` mirrors the existing cover-fullscreen open/close mechanics. A new shared `jobProgress` `EventEmitter` (constructed once in `main()`/test helpers, passed to both `createApp()` and `attachWebSocketServer()`, exactly like `queue`/`settings`/`orchestrator` already are) lets route handlers trigger a `jobProgress` WS broadcast without a direct reference to `broadcast()`, which is private to `attachWebSocketServer`'s closure.

**Tech Stack:** Node.js/Express, `ws`, `node:test`, vanilla frontend JS — no new npm dependencies.

**Spec:** `docs/superpowers/specs/2026-09-20-lyrics-design.md`

## Global Constraints

- No new npm dependencies (ponytail: plain `fetch`, a small hand-rolled depth-counting HTML scan for Genius — no HTML-parser package).
- Every new async external call (lrclib, Genius, page scrape) is best-effort and must never throw out of `fetchLyrics()` — same graceful-degradation contract as `src/yandexMusic.js`/`src/musicbrainz.js`.
- TDD mandatory for every step (`superpowers:test-driven-development`): write the failing test, verify it fails for the right reason, write minimal code, verify green, run the full suite, commit.
- Every settings flag addition needs matching entries in both `DEFAULTS` and `VALIDATORS` in `src/settings.js` — no dedicated setters (`CLAUDE.md`).
- A CSS class that also sets its own `display` must get an explicit `#id[hidden] { display: none; }` override — the UA `[hidden]` rule alone won't fire (`CLAUDE.md`'s documented gotcha, already applied to `#now-playing-favorite-button`/`#search-filter-toggle`).
- Never run `node src/server.js`/`npm start`/`launch.bat` from an agent session (`CLAUDE.md`) — spawns a real fullscreen mpv.
- Run `npm test` redirected to a file, never piped through `tail`, with `-- --test-timeout=30000` (`CLAUDE.md`).
- **Deviation from the spec's literal progress-bar step lists, found while grounding this plan against the real route code:** the spec's prose lists "Downloading video → Merging → ..." and "Renaming → Metadata → ...", but the actual routes have no separate merge phase (`downloadYoutubeVideoImpl` is one opaque yt-dlp call that already merges) and the edit-metadata route renames the file *after* tagging, not before. This plan uses the code-accurate step order: download route is Downloading → Metadata → Cover art → Lyrics → Tagging (5 steps, no "Merging"); edit-metadata route is Metadata → Cover art → Lyrics → Tagging → Renaming (Renaming last). See Tasks 10–11.

---

## File Structure

- Create `src/lyrics.js` — `fetchLyrics(artist, title, { fetchImpl, geniusApiToken })`, lrclib primary + Genius fallback (page-scrape via a small depth-counting div scanner, no HTML-parser dependency).
- Create `test/lyrics.test.js`.
- Create `src/lyricsStore.js` — `LyricsStore` class, `data/lyrics.json`, same shape as `src/favorites.js`.
- Create `test/lyricsStore.test.js`.
- Modify `src/settings.js` — new `lyricsEnabled` flag (default `true`).
- Modify `test/settings.test.js` — add `lyricsEnabled: true` to `DEFAULT_STATE`.
- Modify `config.example.json` — add `"geniusApiToken": ""` alongside the existing `wifiSsid`/`wifiPassword` example keys.
- Modify `src/server.js` — `LyricsStore`/`fetchLyrics` requires; `createApp()`/`attachWebSocketServer()` gain a shared `jobProgress` `EventEmitter` param and `createApp()` gains a trailing `lyrics` param; `withHasLyrics()` helper; `hasLyrics` applied everywhere `isFavorite` already is; new `GET /api/songs/:id/lyrics`; lyrics fetch + `jobProgress` broadcasts appended to both downloaded-song enrichment routes; `main()` wiring.
- Modify `test/server.test.js` — `startServer()` helper gains `lyrics`/`jobProgress` options; new tests for `hasLyrics`, `GET /api/songs/:id/lyrics`, and `jobProgress` broadcast sequences on both routes; 3 existing exact-snapshot settings tests gain `lyricsEnabled: true`.
- Modify `public/app.js` — `ICONS` unchanged; new fullscreen lyrics button + panel open/close/render functions; `loadNowPlayingFavoriteState` renamed to `loadNowPlayingSongMeta` (now also sets `state.nowPlayingHasLyrics` from the same `GET /api/songs/:id` call); `updateLyricsVisibility()`; `SETTINGS_CHECKBOXES` gains `lyrics-enabled-checkbox`; WS handler gains a `jobProgress` branch; new pure `buildProgressSteps()` helper + browser-only `renderProgressStepsHtml()`; `download()`/`save()` in the two modals wire up `progressId` generation and step-list rendering.
- Modify `test/app.test.js` — require `buildProgressSteps`; new test for it.
- Modify `public/index.html` — admin settings checkbox row for `lyricsEnabled`; `#np-fs-lyrics-button` in the fullscreen now-playing view; new `#lyrics-panel` modal; `#youtube-confirm-progress` becomes a `<ul>` step list; new `#edit-song-progress` step list added to the edit-metadata modal (which currently has no in-flight indicator at all).
- Modify `public/styles.css` — `.np-fs-lyrics-button` (mirrors `.np-fs-skip-button`); `#np-fs-lyrics-button[hidden]` override; `.lyrics-panel-text`; `.progress-steps`/`.progress-step` rows reusing the existing `.spinner`.
- Modify `public/i18n.js` — new keys across all 3 locales (en/de/ru): `action.viewLyrics`, `lyrics.panelTitle`, `lyrics.close`, `settings.lyricsEnabled`, `settings.lyricsEnabledHint`, `youtube.progressDownloading`, `youtube.progressMetadata`, `youtube.progressCover`, `youtube.progressLyrics`, `youtube.progressTagging`, `youtube.progressRenaming`.

---

## Phase A — Lyrics fetch, storage, and UI

### Task 1: `src/lyrics.js` — lrclib fetch

**Files:**
- Create: `src/lyrics.js`
- Test: `test/lyrics.test.js`

**Interfaces:**
- Produces: `fetchLyrics(artist, title, { fetchImpl = fetch, geniusApiToken } = {})` → `Promise<{ lyrics: string, source: 'lrclib' | 'genius' } | null>`. Never throws. Consumed by `src/server.js` (Task 5) via the same `youtubeDeps`-injection convention as `lookupYandexTrack`.

- [ ] **Step 1: Write the failing tests for the lrclib path**

```js
const test = require('node:test');
const assert = require('node:assert/strict');
const { fetchLyrics, buildLrclibUrl } = require('../src/lyrics');

test('buildLrclibUrl combines artist+title as track_name/artist_name query params', () => {
  const url = buildLrclibUrl('a-ha', 'Take on Me');
  assert.ok(url.startsWith('https://lrclib.net/api/search?'));
  assert.ok(url.includes('track_name=Take+on+Me') || url.includes('track_name=Take%20on%20Me'));
  assert.ok(url.includes('artist_name=a-ha'));
});

test('fetchLyrics returns null without calling fetch when artist or title is missing', async () => {
  let called = false;
  const fetchImpl = async () => { called = true; return { ok: true, json: async () => [] }; };
  assert.equal(await fetchLyrics('', 'Take on Me', { fetchImpl }), null);
  assert.equal(await fetchLyrics('a-ha', '', { fetchImpl }), null);
  assert.equal(called, false);
});

test('fetchLyrics returns the first lrclib result with plainLyrics, tagged with source "lrclib"', async () => {
  const fetchImpl = async (url) => {
    assert.ok(url.startsWith('https://lrclib.net/api/search?'));
    return { ok: true, json: async () => [{ plainLyrics: 'la la la', instrumental: false }] };
  };
  const result = await fetchLyrics('a-ha', 'Take on Me', { fetchImpl });
  assert.deepEqual(result, { lyrics: 'la la la', source: 'lrclib' });
});

test('fetchLyrics skips an instrumental result and a result with no plainLyrics, resolves null with no Genius token', async () => {
  const fetchImpl = async () => ({
    ok: true,
    json: async () => [
      { plainLyrics: null, instrumental: false },
      { plainLyrics: 'real lyrics', instrumental: true },
    ],
  });
  assert.equal(await fetchLyrics('a', 'b', { fetchImpl }), null);
});

test('fetchLyrics resolves null on a non-200 lrclib response or a network error, with no Genius token', async () => {
  assert.equal(await fetchLyrics('a', 'b', { fetchImpl: async () => ({ ok: false, status: 404 }) }), null);
  assert.equal(await fetchLyrics('a', 'b', { fetchImpl: async () => { throw new Error('network down'); } }), null);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/lyrics.test.js > "%TEMP%\lyrics-test.log" 2>&1` (or `node --test test/lyrics.test.js > /tmp/lyrics-test.log 2>&1` on a POSIX shell)
Expected: FAIL — `Cannot find module '../src/lyrics'`.

- [ ] **Step 3: Write the minimal lrclib implementation**

```js
// src/lyrics.js
const { log } = require('./log');

const LRCLIB_SEARCH_URL = 'https://lrclib.net/api/search';

function buildLrclibUrl(artist, title) {
  const params = new URLSearchParams({ track_name: title, artist_name: artist });
  return `${LRCLIB_SEARCH_URL}?${params.toString()}`;
}

async function fetchFromLrclib(artist, title, fetchImpl) {
  const res = await fetchImpl(buildLrclibUrl(artist, title));
  if (!res.ok) return null;
  const results = await res.json();
  const match = Array.isArray(results) ? results.find((r) => r?.plainLyrics && !r.instrumental) : null;
  return match ? { lyrics: match.plainLyrics, source: 'lrclib' } : null;
}

// Never throws — resolves null on any network error, non-200, no qualifying
// result, or parse failure, same graceful-degradation convention as
// src/yandexMusic.js/src/musicbrainz.js.
async function fetchLyrics(artist, title, { fetchImpl = fetch, geniusApiToken } = {}) {
  if (!artist || !title) return null;
  try {
    const lrclibResult = await fetchFromLrclib(artist, title, fetchImpl);
    if (lrclibResult) return lrclibResult;
  } catch (err) {
    log.warn(`lrclib lookup threw for "${artist} - ${title}":`, err.message);
  }
  return null;
}

module.exports = { fetchLyrics, buildLrclibUrl };
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/lyrics.test.js > "%TEMP%\lyrics-test.log" 2>&1`
Expected: PASS, 5/5.

- [ ] **Step 5: Commit**

```bash
git add src/lyrics.js test/lyrics.test.js
git commit -m "feat: lrclib.net lyrics lookup"
```

---

### Task 2: `src/lyrics.js` — Genius fallback

**Files:**
- Modify: `src/lyrics.js`
- Test: `test/lyrics.test.js`

**Interfaces:**
- Consumes: nothing new from other tasks.
- Produces: `fetchLyrics(...)`'s Genius branch (only reached when lrclib found nothing AND `geniusApiToken` is set); `extractLyricsContainers(html)` (exported for direct testing of the depth-counting scan).

- [ ] **Step 1: Write the failing tests**

```js
test('fetchLyrics does not call Genius when lrclib already found a result', async () => {
  let geniusCalled = false;
  const fetchImpl = async (url) => {
    if (url.startsWith('https://lrclib.net')) return { ok: true, json: async () => [{ plainLyrics: 'lrclib text', instrumental: false }] };
    geniusCalled = true;
    throw new Error('should not be called');
  };
  const result = await fetchLyrics('a', 'b', { fetchImpl, geniusApiToken: 'token' });
  assert.deepEqual(result, { lyrics: 'lrclib text', source: 'lrclib' });
  assert.equal(geniusCalled, false);
});

test('fetchLyrics does not call Genius when lrclib finds nothing and no token is configured', async () => {
  let geniusCalled = false;
  const fetchImpl = async (url) => {
    if (url.startsWith('https://lrclib.net')) return { ok: true, json: async () => [] };
    geniusCalled = true;
    throw new Error('should not be called');
  };
  assert.equal(await fetchLyrics('a', 'b', { fetchImpl }), null);
  assert.equal(geniusCalled, false);
});

test('fetchLyrics falls back to Genius (search + page scrape) when lrclib finds nothing and a token is configured', async () => {
  let capturedAuth;
  const genuisHtml = `<html><body><div data-lyrics-container="true">First line<br>Second <a href="#">link</a> line</div></body></html>`;
  const fetchImpl = async (url, options) => {
    if (url.startsWith('https://lrclib.net')) return { ok: true, json: async () => [] };
    if (url.startsWith('https://api.genius.com/search')) {
      capturedAuth = options.headers.Authorization;
      return { ok: true, json: async () => ({ response: { hits: [{ result: { url: 'https://genius.com/some-song-lyrics' } }] } }) };
    }
    if (url === 'https://genius.com/some-song-lyrics') return { ok: true, text: async () => genuisHtml };
    throw new Error(`unexpected url ${url}`);
  };
  const result = await fetchLyrics('a', 'b', { fetchImpl, geniusApiToken: 'my-token' });
  assert.equal(capturedAuth, 'Bearer my-token');
  assert.deepEqual(result, { lyrics: 'First line\nSecond link line', source: 'genius' });
});

test('fetchLyrics resolves null when Genius search finds no hit, and never throws on a scrape failure', async () => {
  const noHit = async (url) => (url.startsWith('https://lrclib.net') ? { ok: true, json: async () => [] } : { ok: true, json: async () => ({ response: { hits: [] } }) });
  assert.equal(await fetchLyrics('a', 'b', { fetchImpl: noHit, geniusApiToken: 't' }), null);

  const scrapeThrows = async (url) => {
    if (url.startsWith('https://lrclib.net')) return { ok: true, json: async () => [] };
    if (url.startsWith('https://api.genius.com')) return { ok: true, json: async () => ({ response: { hits: [{ result: { url: 'https://genius.com/x' } }] } }) };
    throw new Error('page fetch failed');
  };
  assert.equal(await fetchLyrics('a', 'b', { fetchImpl: scrapeThrows, geniusApiToken: 't' }), null);
});

test('extractLyricsContainers finds the correctly-matched closing div even when the container has nested divs', () => {
  const { extractLyricsContainers } = require('../src/lyrics');
  const html = `<div data-lyrics-container="true">Line one<div class="annotation"><div>nested</div></div>Line two</div><p>not lyrics</p>`;
  const containers = extractLyricsContainers(html);
  assert.equal(containers.length, 1);
  assert.ok(containers[0].includes('Line one'));
  assert.ok(containers[0].includes('Line two'));
  assert.ok(!containers[0].includes('not lyrics'));
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/lyrics.test.js > "%TEMP%\lyrics-test.log" 2>&1`
Expected: FAIL — `extractLyricsContainers` not exported / Genius branch never reached (lrclib-miss-with-token case resolves `null` instead of hitting the new fetch calls).

- [ ] **Step 3: Implement the Genius fallback**

```js
// Add to src/lyrics.js, above fetchLyrics:

const GENIUS_SEARCH_URL = 'https://api.genius.com/search';

// Genius's lyrics containers can nest other tags (line-annotation <a>s,
// nested <div>s for the annotation UI) but never another
// data-lyrics-container div — a non-greedy regex would stop at the first
// inner </div> (an annotation wrapper) and truncate the lyrics, so this
// counts div open/close tags from each marker to find its real matching
// close. Small self-contained scan, not general HTML parsing — no new
// dependency added for it (see docs/superpowers/specs/2026-09-20-lyrics-design.md).
function extractLyricsContainers(html) {
  const containers = [];
  const markerRe = /<div[^>]*data-lyrics-container="true"[^>]*>/g;
  let markerMatch;
  while ((markerMatch = markerRe.exec(html))) {
    const contentStart = markerMatch.index + markerMatch[0].length;
    const tagRe = /<div\b[^>]*>|<\/div>/g;
    tagRe.lastIndex = contentStart;
    let depth = 1;
    let contentEnd = html.length;
    let tagMatch;
    while ((tagMatch = tagRe.exec(html))) {
      depth += tagMatch[0] === '</div>' ? -1 : 1;
      if (depth === 0) {
        contentEnd = tagMatch.index;
        break;
      }
    }
    containers.push(html.slice(contentStart, contentEnd));
    markerRe.lastIndex = contentEnd;
  }
  return containers;
}

const HTML_ENTITIES = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' };

function decodeHtmlEntities(text) {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (full, entity) => {
    if (entity[0] === '#') {
      const isHex = entity[1] === 'x' || entity[1] === 'X';
      const code = parseInt(isHex ? entity.slice(2) : entity.slice(1), isHex ? 16 : 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    return HTML_ENTITIES[entity.toLowerCase()] ?? full;
  });
}

function containerToPlainText(containerHtml) {
  const withBreaks = containerHtml.replace(/<br\s*\/?>/gi, '\n');
  return decodeHtmlEntities(withBreaks.replace(/<[^>]+>/g, '')).trim();
}

async function fetchFromGenius(artist, title, fetchImpl, geniusApiToken) {
  const searchUrl = `${GENIUS_SEARCH_URL}?${new URLSearchParams({ q: `${artist} ${title}` })}`;
  const searchRes = await fetchImpl(searchUrl, { headers: { Authorization: `Bearer ${geniusApiToken}` } });
  if (!searchRes.ok) return null;
  const searchData = await searchRes.json();
  const url = searchData?.response?.hits?.[0]?.result?.url;
  if (!url) return null;

  const pageRes = await fetchImpl(url);
  if (!pageRes.ok) return null;
  const html = await pageRes.text();
  const containers = extractLyricsContainers(html);
  if (!containers.length) return null;
  const lyrics = containers.map(containerToPlainText).join('\n\n').trim();
  return lyrics ? { lyrics, source: 'genius' } : null;
}
```

Then replace `fetchLyrics`'s body:

```js
async function fetchLyrics(artist, title, { fetchImpl = fetch, geniusApiToken } = {}) {
  if (!artist || !title) return null;
  try {
    const lrclibResult = await fetchFromLrclib(artist, title, fetchImpl);
    if (lrclibResult) return lrclibResult;
  } catch (err) {
    log.warn(`lrclib lookup threw for "${artist} - ${title}":`, err.message);
  }
  if (!geniusApiToken) return null;
  try {
    return await fetchFromGenius(artist, title, fetchImpl, geniusApiToken);
  } catch (err) {
    log.warn(`Genius lookup threw for "${artist} - ${title}":`, err.message);
    return null;
  }
}
```

And update the final export line:

```js
module.exports = { fetchLyrics, buildLrclibUrl, extractLyricsContainers };
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/lyrics.test.js > "%TEMP%\lyrics-test.log" 2>&1`
Expected: PASS, 9/9.

- [ ] **Step 5: Commit**

```bash
git add src/lyrics.js test/lyrics.test.js
git commit -m "feat: Genius lyrics fallback when lrclib finds nothing"
```

---

### Task 3: `src/lyricsStore.js` — persisted store

**Files:**
- Create: `src/lyricsStore.js`
- Test: `test/lyricsStore.test.js`

**Interfaces:**
- Produces: `class LyricsStore { has(songId), get(songId), async set(songId, { lyrics, source }), static async load(lyricsPath) }`, `loadLyrics(lyricsPath)`, `saveLyrics(lyrics, lyricsPath)`, `DEFAULT_LYRICS_PATH`. Consumed by `src/server.js` (Task 5).

- [ ] **Step 1: Write the failing tests**

```js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { LyricsStore, loadLyrics, saveLyrics } = require('../src/lyricsStore');

test('loadLyrics returns {} when the file does not exist yet', async () => {
  const lyrics = await loadLyrics(path.join(os.tmpdir(), 'karaoke-lyrics-does-not-exist', 'lyrics.json'));
  assert.deepEqual(lyrics, {});
});

test('loadLyrics returns {} for a corrupt or non-object file rather than throwing', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-lyrics-corrupt-'));
  try {
    const badJson = path.join(dir, 'a.json');
    await fs.writeFile(badJson, 'not valid json{{{');
    assert.deepEqual(await loadLyrics(badJson), {});

    const notObject = path.join(dir, 'b.json');
    await fs.writeFile(notObject, JSON.stringify([1, 2, 3]));
    assert.deepEqual(await loadLyrics(notObject), {});
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('saveLyrics then loadLyrics round-trips, creating the directory if needed', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-lyrics-roundtrip-'));
  try {
    const lyricsPath = path.join(dir, 'nested', 'lyrics.json');
    await saveLyrics({ abc: { lyrics: 'la la', source: 'lrclib', fetchedAt: 111 } }, lyricsPath);
    assert.deepEqual(await loadLyrics(lyricsPath), { abc: { lyrics: 'la la', source: 'lrclib', fetchedAt: 111 } });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('LyricsStore.has()/get() reflect seeded entries; set() stores lyrics+source+fetchedAt and persists', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-lyrics-set-'));
  try {
    const lyricsPath = path.join(dir, 'lyrics.json');
    const store = new LyricsStore({}, lyricsPath);
    assert.equal(store.has('abc'), false);

    await store.set('abc', { lyrics: 'la la la', source: 'lrclib' });
    assert.equal(store.has('abc'), true);
    assert.equal(store.get('abc').lyrics, 'la la la');
    assert.equal(store.get('abc').source, 'lrclib');
    assert.equal(typeof store.get('abc').fetchedAt, 'number');

    const persisted = await loadLyrics(lyricsPath);
    assert.equal(persisted.abc.lyrics, 'la la la');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('LyricsStore.set() overwrites an existing entry for the same songId', async () => {
  const store = new LyricsStore({ abc: { lyrics: 'old', source: 'lrclib', fetchedAt: 1 } }, path.join(os.tmpdir(), 'karaoke-lyrics-overwrite.json'));
  await store.set('abc', { lyrics: 'new', source: 'genius' });
  assert.equal(store.get('abc').lyrics, 'new');
  assert.equal(store.get('abc').source, 'genius');
});

test('LyricsStore.load() seeds from an existing file', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-lyrics-load-'));
  try {
    const lyricsPath = path.join(dir, 'lyrics.json');
    await saveLyrics({ 'already-there': { lyrics: 'x', source: 'lrclib', fetchedAt: 1 } }, lyricsPath);
    const store = await LyricsStore.load(lyricsPath);
    assert.equal(store.has('already-there'), true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/lyricsStore.test.js > "%TEMP%\lyricsstore-test.log" 2>&1`
Expected: FAIL — `Cannot find module '../src/lyricsStore'`.

- [ ] **Step 3: Implement `src/lyricsStore.js`**

```js
const fs = require('node:fs/promises');
const path = require('node:path');
const { log } = require('./log');

// { [songId]: { lyrics: string, source: 'lrclib' | 'genius', fetchedAt: number } }
// Same load-at-boot/save-on-every-change, /data (not disposable) convention
// as src/favorites.js/src/downloadedVideoIds.js/src/modePresets.js.
const DEFAULT_LYRICS_PATH = path.join(__dirname, '..', 'data', 'lyrics.json');

async function loadLyrics(lyricsPath = DEFAULT_LYRICS_PATH) {
  try {
    const parsed = JSON.parse(await fs.readFile(lyricsPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (err) {
    if (err.code !== 'ENOENT') log.warn(`Failed to read ${lyricsPath} — starting with no stored lyrics:`, err.message);
    return {};
  }
}

async function saveLyrics(lyrics, lyricsPath = DEFAULT_LYRICS_PATH) {
  await fs.mkdir(path.dirname(lyricsPath), { recursive: true });
  await fs.writeFile(lyricsPath, JSON.stringify(lyrics, null, 2), 'utf8');
}

class LyricsStore {
  #lyrics;
  #path;

  constructor(lyrics = {}, lyricsPath = DEFAULT_LYRICS_PATH) {
    this.#lyrics = lyrics;
    this.#path = lyricsPath;
  }

  static async load(lyricsPath = DEFAULT_LYRICS_PATH) {
    return new LyricsStore(await loadLyrics(lyricsPath), lyricsPath);
  }

  has(songId) {
    return Object.hasOwn(this.#lyrics, songId);
  }

  get(songId) {
    return this.#lyrics[songId];
  }

  async set(songId, { lyrics, source }) {
    this.#lyrics = { ...this.#lyrics, [songId]: { lyrics, source, fetchedAt: Date.now() } };
    await saveLyrics(this.#lyrics, this.#path);
  }
}

module.exports = { LyricsStore, loadLyrics, saveLyrics, DEFAULT_LYRICS_PATH };
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/lyricsStore.test.js > "%TEMP%\lyricsstore-test.log" 2>&1`
Expected: PASS, 6/6.

- [ ] **Step 5: Commit**

```bash
git add src/lyricsStore.js test/lyricsStore.test.js
git commit -m "feat: persisted lyrics store"
```

---

### Task 4: `src/settings.js` — `lyricsEnabled` flag + `config.example.json`

**Files:**
- Modify: `src/settings.js:254` (right after `favoritesEnabled` in `DEFAULTS`), `:298` (right after `favoritesEnabled` in `VALIDATORS`)
- Modify: `test/settings.test.js:46` (right after `favoritesEnabled` in `DEFAULT_STATE`)
- Modify: `config.example.json`

**Interfaces:**
- Produces: `settings.getState().lyricsEnabled` (boolean, default `true`). Consumed by `src/server.js` (Task 6/7, gates whether the fetch is attempted at all) and `public/app.js` (Task 9, gates the fullscreen button).

- [ ] **Step 1: Write the failing test**

In `test/settings.test.js`, add `lyricsEnabled: true,` to `DEFAULT_STATE` (after line 46's `favoritesEnabled: false,`):

```js
  favoritesEnabled: false,
  lyricsEnabled: true,
};
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/settings.test.js > "%TEMP%\settings-test.log" 2>&1`
Expected: FAIL — the defaults-snapshot test's `assert.deepEqual` reports a missing `lyricsEnabled` key.

- [ ] **Step 3: Add the flag**

In `src/settings.js`, after the `favoritesEnabled: false,` line in `DEFAULTS` (~line 254):

```js
  favoritesEnabled: false,
  // Lyrics for YouTube-downloaded songs (docs/superpowers/specs/2026-09-20-lyrics-design.md,
  // src/lyrics.js/src/lyricsStore.js) — unlike favoritesEnabled/catalogueEnabled,
  // defaults ON: it adds no visible UI surface until a song actually has
  // lyrics and a guest opens the fullscreen view, unlike a star on every row.
  lyricsEnabled: true,
};
```

And in `VALIDATORS` (~line 298), after `favoritesEnabled: (v) => typeof v === 'boolean',`:

```js
  favoritesEnabled: (v) => typeof v === 'boolean',
  lyricsEnabled: (v) => typeof v === 'boolean',
};
```

In `config.example.json`, after `"wifiPassword": "",`:

```json
  "wifiSsid": "",
  "wifiPassword": "",
  "geniusApiToken": "",
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/settings.test.js > "%TEMP%\settings-test.log" 2>&1`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/settings.js test/settings.test.js config.example.json
git commit -m "feat: add lyricsEnabled setting"
```

---

### Task 5: `src/server.js` — wiring, `withHasLyrics`, lazy lyrics route

> **Amended 2026-09-20 (SDD execution, Ruling in progress ledger):** the original text of
> this task assumed a `Favorites`/`withIsFavorite` feature already existed in `src/server.js`
> to wrap. That feature (a separate, unrelated task) was never committed to `main` and this
> worktree branched clean without it, so `require('./favorites')` etc. would fail outright.
> Rewritten below against this worktree's actual current `src/server.js` — `hasLyrics` is
> added as its own independent enrichment step, not layered on `withIsFavorite`. No
> `/api/favorites` route exists here either, so that call site is dropped.

**Files:**
- Modify: `src/server.js` — requires (~line 23, after the `DownloadedVideoIds` require),
  `createApp` signature (~line 244, after the `downloadedVideos` param) + `youtubeDeps`
  destructure (~line 255, after `lookupYandexTrack`), 4 route handlers (`GET /api/songs`
  ~454-461, `GET /api/songs/recommendations` ~500-505, `GET /api/songs/:id` ~507-511,
  `GET /api/artists/:key/songs` ~571-575), new route after `GET /api/songs/:id/thumbnail`
  (~549), `main()` (~line 1472, after `downloadedVideos` is loaded; ~line 1539, the
  `createApp(...)` call).
- Modify: `test/server.test.js` — requires (~line 20, after `DownloadedVideoIds`),
  `startServer()` helper (~line 22-43), new tests after the test at line 82
  (`'GET /api/songs searches, GET /api/songs/:id looks up a single song'`).

**Interfaces:**
- Consumes: `LyricsStore` (Task 3), `fetchLyrics` (Tasks 1–2).
- Produces: `createApp(...)`'s new trailing `lyrics = new LyricsStore()` param; `withHasLyrics(songs)`; `GET /api/songs/:id/lyrics`; `hasLyrics` on every song record returned by the 4 routes listed above.

- [ ] **Step 1: Write the failing tests**

In `test/server.test.js`, add the `LyricsStore` require after the existing `DownloadedVideoIds` require:

```js
const { DownloadedVideoIds } = require('../src/downloadedVideoIds');
const { LyricsStore } = require('../src/lyricsStore');
```

Update `startServer()` to accept and share a `lyrics` option, passed as `createApp`'s new trailing argument:

```js
async function startServer({ queue, songIndex, playback, adminAuth, hostInfo, settings, orchestrator, ensureThumbnail, youtubeDeps, statsLog, modePresets, downloadedVideos, lyrics, wsOptions } = {}) {
  queue = queue ?? new Queue();
  const sharedSongIndex = songIndex ?? new SongIndex();
  const sharedPlayback = playback ?? new PlaybackController(null);
  const sharedSettings = settings ?? new Settings();
  const sharedOrchestrator = orchestrator ?? new PlaybackOrchestrator(null, queue, sharedSongIndex, sharedSettings);
  const sharedStatsLog = statsLog ?? new StatsLog();
  const sharedLyrics = lyrics ?? new LyricsStore();
  const app = createApp(queue, sharedSongIndex, sharedPlayback, adminAuth, hostInfo, sharedSettings, sharedOrchestrator, ensureThumbnail, youtubeDeps, sharedStatsLog, modePresets, downloadedVideos, sharedLyrics);
  const server = http.createServer(app);
  const wss = attachWebSocketServer(server, queue, sharedSongIndex, sharedPlayback, sharedSettings, sharedOrchestrator, wsOptions);
  server.listen(0);
  await once(server, 'listening');
  const { port } = server.address();
  return { queue, songIndex: sharedSongIndex, server, wss, baseUrl: `http://localhost:${port}`, wsUrl: `ws://localhost:${port}` };
}
```

Add new tests right after the test ending at line 106 (`'GET /api/songs searches, GET /api/songs/:id looks up a single song'`):

```js
test('GET /api/songs and GET /api/songs/:id include hasLyrics', async () => {
  const songIndex = new SongIndex([
    { id: 'a', title: 'A', artist: 'X' },
    { id: 'b', title: 'B', artist: 'Y' },
  ]);
  const lyricsPath = path.join(os.tmpdir(), `karaoke-lyrics-route-${Date.now()}.json`);
  const lyrics = new LyricsStore({ a: { lyrics: 'la la', source: 'lrclib', fetchedAt: 1 } }, lyricsPath);
  const { server, baseUrl } = await startServer({ songIndex, lyrics });
  try {
    const res = await request(baseUrl, 'GET', '/api/songs');
    assert.deepEqual(res.json().map((s) => [s.id, s.hasLyrics]), [['a', true], ['b', false]]);

    const one = await request(baseUrl, 'GET', '/api/songs/a');
    assert.equal(one.json().hasLyrics, true);
  } finally {
    closeServer(server);
  }
});

test('GET /api/songs/:id/lyrics returns the stored lyrics text, 404 when none stored or the song is unknown', async () => {
  const songIndex = new SongIndex([{ id: 'a', title: 'A', artist: 'X' }]);
  const lyrics = new LyricsStore({ a: { lyrics: 'la la la', source: 'lrclib', fetchedAt: 1 } });
  const { server, baseUrl } = await startServer({ songIndex, lyrics });
  try {
    const found = await request(baseUrl, 'GET', '/api/songs/a/lyrics');
    assert.equal(found.status, 200);
    assert.deepEqual(found.json(), { lyrics: 'la la la' });

    const noLyrics = await request(baseUrl, 'GET', '/api/songs/b/lyrics');
    assert.equal(noLyrics.status, 404);
  } finally {
    closeServer(server);
  }
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/server.test.js > "%TEMP%\server-test.log" 2>&1`
Expected: FAIL — `createApp is not a function` style error (too many/unexpected args) or `hasLyrics`/`GET .../lyrics` assertions fail (undefined/404-when-should-be-200), depending on which lands first; either is the right kind of failure (feature not implemented yet).

- [ ] **Step 3: Implement**

In `src/server.js`, add the requires after the `DownloadedVideoIds` require:

```js
const { DownloadedVideoIds } = require('./downloadedVideoIds');
const { LyricsStore } = require('./lyricsStore');
const { fetchLyrics } = require('./lyrics');
```

Update `createApp`'s signature, adding a trailing `lyrics` param after `downloadedVideos`:

```js
function createApp(
  queue,
  songIndex = new SongIndex(),
  playback = new PlaybackController(null),
  adminAuth = new AdminAuth(),
  hostInfo = { pin: adminAuth.getPin(), url: null, qrDataUrl: null },
  settings = new Settings(),
  orchestrator = new PlaybackOrchestrator(null, queue, songIndex, settings),
  ensureThumbnail = ensureThumbnailExtracted,
  youtubeDeps = {},
  statsLog = new StatsLog(),
  modePresets = new CustomModePresets(),
  downloadedVideos = new DownloadedVideoIds(),
  lyrics = new LyricsStore(),
) {
```

Add `fetchLyrics` to the `youtubeDeps` destructure (after `lookupYandexTrack: lookupYandexTrackImpl = lookupYandexTrack,`):

```js
    lookupYandexTrack: lookupYandexTrackImpl = lookupYandexTrack,
    fetchLyrics: fetchLyricsImpl = fetchLyrics,
```

Add `withHasLyrics` as a standalone helper, defined anywhere near the other route helpers (e.g. right before the `GET /api/songs` route):

```js
  // hasLyrics rides alongside isDownloaded/hasThumbnail on every song record —
  // same "just send it, the flag gates the frontend" convention (settings.lyricsEnabled
  // gates whether the fullscreen button renders, not this field).
  function withHasLyrics(songs) {
    return songs.map((song) => ({ ...song, hasLyrics: lyrics.has(song.id) }));
  }
```

Apply it at these 4 existing route handlers — each keeps its current logic, just wrapped:

```js
  // GET /api/songs — current body: res.json(results.map((song) => ({ ...song, isDownloaded: isDownloadedSongPath(song.filePath) })));
  res.json(withHasLyrics(results).map((song) => ({ ...song, isDownloaded: isDownloadedSongPath(song.filePath) })));

  // GET /api/songs/recommendations — current body: res.json({ hot, bestOfAllTime, random });
  res.json({ hot: withHasLyrics(hot), bestOfAllTime: withHasLyrics(bestOfAllTime), random: withHasLyrics(random) });

  // GET /api/songs/:id — current body: res.json(song);
  res.json(withHasLyrics([song])[0]);

  // GET /api/artists/:key/songs — current body: res.json(songs);
  res.json(withHasLyrics(songs));
```

Add the new lazy route right after `GET /api/songs/:id/thumbnail`, before the `GET /api/songs/:id/duplicates` route:

```js
  // Lazy, same convention as the thumbnail route above — lyrics text is
  // only fetched when the fullscreen lyrics panel is actually opened
  // (public/app.js), not pushed to every song list response.
  app.get('/api/songs/:id/lyrics', (req, res) => {
    const song = songIndex.getById(req.params.id);
    if (!song || !lyrics.has(song.id)) return res.status(404).json({ error: 'not found' });
    res.json({ lyrics: lyrics.get(song.id).lyrics });
  });
```

In `main()`, after `const downloadedVideos = await DownloadedVideoIds.load();`:

```js
  const downloadedVideos = await DownloadedVideoIds.load();
  const lyrics = await LyricsStore.load();
```

And add `lyrics` as the trailing argument to the `createApp(...)` call in `main()`:

```js
  const app = createApp(queue, songIndex, playback, adminAuth, hostInfo, settings, orchestrator, ensureThumbnailExtracted, {}, statsLog, modePresets, downloadedVideos, lyrics);
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/server.test.js > "%TEMP%\server-test.log" 2>&1`
Expected: PASS, full file green.

- [ ] **Step 5: Commit**

```bash
git add src/server.js test/server.test.js
git commit -m "feat: surface hasLyrics and a lazy lyrics route"
```

---

### Task 6: `src/server.js` — trigger point in `POST /api/youtube/download`

**Files:**
- Modify: `src/server.js:958-960` (append lyrics fetch to the existing enrichment block), `:995-997` (store the result once `record.id` exists)
- Modify: `test/server.test.js`

**Interfaces:**
- Consumes: `fetchLyricsImpl` (Task 5's destructure), `lyrics` (`LyricsStore`, Task 5), `loadConfig` (already required at line 19).

- [ ] **Step 1: Write the failing test**

Add to `test/server.test.js`, modeled on the existing "falls back to Yandex Music" test (~line 2024):

```js
test('POST /api/youtube/download: fetches lyrics via the injected fetchLyrics and stores them under the new song id', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-yt-download-'));
  try {
    const songIndex = new SongIndex();
    const lyrics = new LyricsStore();
    let capturedArtistTitle;
    const youtubeDeps = {
      mediaDir: dir,
      downloadYoutubeVideo: async () => ({ ok: true }),
      lookupRecording: async () => null,
      lookupYandexTrack: async () => null,
      fetchLyrics: async (artist, title) => {
        capturedArtistTitle = [artist, title];
        return { lyrics: 'la la la', source: 'lrclib' };
      },
      applyMetadataTags: async () => true,
      probe: async () => ({ title: null, artist: null, duration: 200, thumbnailStreamIndex: null }),
    };
    const { server, baseUrl } = await startServer({ songIndex, youtubeDeps, lyrics });
    try {
      const res = await request(baseUrl, 'POST', '/api/youtube/download', { videoId: 'abc', artist: 'a-ha', title: 'Take on Me' });
      assert.equal(res.status, 201);
      assert.deepEqual(capturedArtistTitle, ['a-ha', 'Take on Me']);
      assert.equal(lyrics.has(res.json().song.id), true);
      assert.equal(lyrics.get(res.json().song.id).lyrics, 'la la la');
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/youtube/download: a lyrics-fetch failure is best-effort, the request still succeeds with no lyrics stored', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-yt-download-'));
  try {
    const songIndex = new SongIndex();
    const lyrics = new LyricsStore();
    const youtubeDeps = {
      mediaDir: dir,
      downloadYoutubeVideo: async () => ({ ok: true }),
      lookupRecording: async () => null,
      fetchLyrics: async () => { throw new Error('lyrics provider down'); },
      applyMetadataTags: async () => true,
      probe: async () => ({ title: null, artist: null, duration: 200, thumbnailStreamIndex: null }),
    };
    const { server, baseUrl } = await startServer({ songIndex, youtubeDeps, lyrics });
    try {
      const res = await request(baseUrl, 'POST', '/api/youtube/download', { videoId: 'abc', artist: 'a-ha', title: 'Take on Me' });
      assert.equal(res.status, 201);
      assert.equal(lyrics.has(res.json().song.id), false);
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/youtube/download: does not fetch lyrics when lyricsEnabled is false', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-yt-download-'));
  try {
    const songIndex = new SongIndex();
    const settings = new Settings({ lyricsEnabled: false });
    let called = false;
    const youtubeDeps = {
      mediaDir: dir,
      downloadYoutubeVideo: async () => ({ ok: true }),
      lookupRecording: async () => null,
      fetchLyrics: async () => { called = true; return { lyrics: 'x', source: 'lrclib' }; },
      applyMetadataTags: async () => true,
      probe: async () => ({ title: null, artist: null, duration: 200, thumbnailStreamIndex: null }),
    };
    const { server, baseUrl } = await startServer({ songIndex, youtubeDeps, settings });
    try {
      await request(baseUrl, 'POST', '/api/youtube/download', { videoId: 'abc', artist: 'a-ha', title: 'Take on Me' });
      assert.equal(called, false);
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/server.test.js > "%TEMP%\server-test.log" 2>&1`
Expected: FAIL — `capturedArtistTitle` stays `undefined` / `lyrics.has(...)` is `false` in the first test (the fetch is never called yet).

- [ ] **Step 3: Implement the trigger point**

In `src/server.js`, in `POST /api/youtube/download`, right after the existing enrichment block (after line 959's `if (!enrichment) enrichment = await lookupYandexTrackImpl(artist, title).catch(() => null);`):

```js
      let enrichment = await lookupRecordingImpl(artist, title).catch(() => null);
      if (!enrichment) enrichment = await lookupYandexTrackImpl(artist, title).catch(() => null);

      // Lyrics (docs/superpowers/specs/2026-09-20-lyrics-design.md) — same
      // best-effort, never-fail contract as the enrichment above. The song's
      // id doesn't exist yet (buildSongRecord hasn't run) so the result is
      // only stored once `record` is built, below.
      let lyricsResult = null;
      if (settings.getState().lyricsEnabled) {
        lyricsResult = await fetchLyricsImpl(artist, title, { geniusApiToken: loadConfig().geniusApiToken }).catch(() => null);
      }
```

Then right after `const record = await buildSongRecord(effectiveMediaDir, outPath, probe);` (line 995):

```js
      const record = await buildSongRecord(effectiveMediaDir, outPath, probe);
      if (lyricsResult) await lyrics.set(record.id, lyricsResult).catch((err) => log.warn(`Failed to save lyrics for ${record.id}:`, err.message));
      songIndex.setSongs([...songIndex.getAll(), record]);
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/server.test.js > "%TEMP%\server-test.log" 2>&1`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server.js test/server.test.js
git commit -m "feat: fetch and store lyrics on YouTube download"
```

---

### Task 7: `src/server.js` — trigger point in `POST /api/library/downloaded-songs/:id/metadata`

**Files:**
- Modify: `src/server.js:1059-1061` (append lyrics fetch), `:1080-1082` (store once the new `record.id` exists)
- Modify: `test/server.test.js`

**Interfaces:**
- Same as Task 6, applied to the edit-metadata route.

- [ ] **Step 1: Write the failing test**

```js
test('POST /api/library/downloaded-songs/:id/metadata: re-fetches lyrics under the renamed song\'s new id', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-edit-meta-'));
  try {
    const filePath = path.join(dir, 'karaoke_app-downloads', 'YouTube', 'Old Artist - Old Title.mp4');
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, 'fake video bytes');
    const songIndex = new SongIndex([{ id: 'old-id', title: 'Old Title', artist: 'Old Artist', filePath }]);
    const lyrics = new LyricsStore();
    let capturedArtistTitle;
    const youtubeDeps = {
      mediaDir: dir,
      lookupRecording: async () => null,
      fetchLyrics: async (artist, title) => {
        capturedArtistTitle = [artist, title];
        return { lyrics: 'new lyrics', source: 'lrclib' };
      },
      applyMetadataTags: async () => true,
      probe: async () => ({ title: null, artist: null, duration: 200, thumbnailStreamIndex: null }),
    };
    const { server, baseUrl } = await startServer({ songIndex, youtubeDeps, lyrics });
    try {
      const res = await request(baseUrl, 'POST', '/api/library/downloaded-songs/old-id/metadata', { artist: 'New Artist', title: 'New Title' });
      assert.equal(res.status, 200);
      assert.deepEqual(capturedArtistTitle, ['New Artist', 'New Title']);
      const newId = res.json().song.id;
      assert.equal(lyrics.has(newId), true);
      assert.equal(lyrics.get(newId).lyrics, 'new lyrics');
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/server.test.js > "%TEMP%\server-test.log" 2>&1`
Expected: FAIL — `capturedArtistTitle` stays `undefined`.

- [ ] **Step 3: Implement**

In `src/server.js`, in `POST /api/library/downloaded-songs/:id/metadata`, right after the enrichment block (after line 1060's `if (!enrichment) enrichment = await lookupYandexTrackImpl(artist, title).catch(() => null);`):

```js
    let enrichment = await lookupRecordingImpl(artist, title).catch(() => null);
    if (!enrichment) enrichment = await lookupYandexTrackImpl(artist, title).catch(() => null);

    let lyricsResult = null;
    if (settings.getState().lyricsEnabled) {
      lyricsResult = await fetchLyricsImpl(artist, title, { geniusApiToken: loadConfig().geniusApiToken }).catch(() => null);
    }
```

Then right after `const record = await buildSongRecord(effectiveMediaDir, newPath, probe);` (line 1081):

```js
    const record = await buildSongRecord(effectiveMediaDir, newPath, probe);
    if (lyricsResult) await lyrics.set(record.id, lyricsResult).catch((err) => log.warn(`Failed to save lyrics for ${record.id}:`, err.message));
    songIndex.setSongs([...songIndex.getAll().filter((s) => s.id !== song.id), record]);
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/server.test.js > "%TEMP%\server-test.log" 2>&1`
Expected: PASS.

- [ ] **Step 5: Run the full suite and commit**

Run: `node --test > "%TEMP%\full-test.log" 2>&1 -- --test-timeout=30000`
Expected: PASS, no regressions.

```bash
git add src/server.js test/server.test.js
git commit -m "feat: re-fetch lyrics on downloaded-song metadata edit"
```

---

### Task 8: `public/app.js`/`index.html`/`styles.css` — fullscreen lyrics button + panel

**Files:**
- Modify: `public/app.js:1836-1852` (rename/extend `loadNowPlayingFavoriteState` → `loadNowPlayingSongMeta`), `:2015-2030` (`renderNowPlayingFullscreenContent`), `:2120-2129` (`initNowPlayingFullscreen`), `:2703-2734` (WS `nowPlaying` handler), `:2699-2700`/`:2939` (WS `settings` handler + new `updateLyricsVisibility`)
- Modify: `public/index.html:1110-1113` (fullscreen controls), new `#lyrics-panel` markup
- Modify: `public/styles.css` (`.np-fs-lyrics-button`, `#np-fs-lyrics-button[hidden]`, `.lyrics-panel-text`)
- Modify: `public/i18n.js` (new keys, all 3 locales)

**Interfaces:**
- Produces: `state.nowPlayingHasLyrics`; `updateLyricsVisibility()`; `openLyricsPanel()`/`closeLyricsPanel()`.
- Consumes: `GET /api/songs/:id` (already carries `hasLyrics` as of Task 5), `GET /api/songs/:id/lyrics` (Task 5).

This task is DOM-dependent (button visibility, panel open/close, network fetch) — no `node:test` coverage exists for this layer in this codebase (see the spec's Testing Approach section); verify manually per the steps below instead of a red/green cycle.

- [ ] **Step 1: `public/i18n.js` — add the new keys to all 3 locales**

In the `en` block, after `'action.addFavorite': 'Add to favorites',` (line 41):

```js
      'action.addFavorite': 'Add to favorites',
      'action.viewLyrics': 'View lyrics',
```

After `'settings.favoritesEnabledHint': ...` (line 225):

```js
      'settings.favoritesEnabledHint': 'Star icon on every song (desktop) or long-press to favorite (mobile), plus a "Favorites only" option in Browse',
      'settings.lyricsEnabled': 'Lyrics',
      'settings.lyricsEnabledHint': 'Fetch and show lyrics for YouTube-downloaded songs (lrclib.net, optional Genius fallback)',
      'lyrics.panelTitle': 'Lyrics',
      'lyrics.close': 'Close lyrics',
      'youtube.progressDownloading': 'Downloading video…',
      'youtube.progressMetadata': 'Looking up metadata…',
      'youtube.progressCover': 'Fetching cover art…',
      'youtube.progressLyrics': 'Fetching lyrics…',
      'youtube.progressTagging': 'Tagging file…',
      'youtube.progressRenaming': 'Renaming file…',
```

In the `de` block, mirroring the same two insertion points:

```js
      'action.addFavorite': 'Zu Favoriten hinzufügen',
      'action.viewLyrics': 'Songtext anzeigen',
```

```js
      'settings.favoritesEnabledHint': 'Stern-Symbol bei jedem Song (Desktop) oder langes Antippen zum Favorisieren (Mobil), plus Option „Nur Favoriten“ beim Durchsuchen',
      'settings.lyricsEnabled': 'Songtexte',
      'settings.lyricsEnabledHint': 'Songtext für von dieser App heruntergeladene Songs abrufen und anzeigen (lrclib.net, optional Genius als Fallback)',
      'lyrics.panelTitle': 'Songtext',
      'lyrics.close': 'Songtext schließen',
      'youtube.progressDownloading': 'Video wird heruntergeladen…',
      'youtube.progressMetadata': 'Metadaten werden gesucht…',
      'youtube.progressCover': 'Cover wird gesucht…',
      'youtube.progressLyrics': 'Songtext wird gesucht…',
      'youtube.progressTagging': 'Datei wird getaggt…',
      'youtube.progressRenaming': 'Datei wird umbenannt…',
```

In the `ru` block:

```js
      'action.addFavorite': 'Добавить в избранное',
      'action.viewLyrics': 'Показать текст песни',
```

```js
      'settings.favoritesEnabledHint': 'Значок звезды у каждой песни (на компьютере) или долгое нажатие, чтобы добавить в избранное (на телефоне), плюс опция «Только избранное» в разделе «Обзор»',
      'settings.lyricsEnabled': 'Текст песен',
      'settings.lyricsEnabledHint': 'Получать и показывать текст песен для загруженных через это приложение композиций (lrclib.net, опционально Genius как резерв)',
      'lyrics.panelTitle': 'Текст песни',
      'lyrics.close': 'Закрыть текст песни',
      'youtube.progressDownloading': 'Загрузка видео…',
      'youtube.progressMetadata': 'Поиск метаданных…',
      'youtube.progressCover': 'Поиск обложки…',
      'youtube.progressLyrics': 'Поиск текста песни…',
      'youtube.progressTagging': 'Тегирование файла…',
      'youtube.progressRenaming': 'Переименование файла…',
```

Run `node --test test/i18n.test.js > "%TEMP%\i18n-test.log" 2>&1` — the existing key-parity test must still pass (identical key sets across all 3 locales).

- [ ] **Step 2: `public/index.html` — lyrics button + panel**

Add the lyrics button as a sibling of `.np-fs-controls.playback-controls-only` (not inside it — same reasoning as `#now-playing-favorite-button`: viewing lyrics isn't a playback control), right after that div (line 1113):

```html
        <div class="np-fs-controls playback-controls-only">
          <button type="button" id="np-fs-playpause-button" class="np-fs-play-button" data-i18n-aria-label="nowPlaying.pause" aria-label="Pause"></button>
          <button type="button" id="np-fs-skip-button" class="np-fs-skip-button" data-i18n-aria-label="nowPlaying.skip" aria-label="Skip"></button>
        </div>
        <!-- Not inside .np-fs-controls/playback-controls-only on purpose —
             viewing lyrics isn't a playback control, same reasoning as
             #now-playing-favorite-button. Hidden unless settings.lyricsEnabled
             AND the current song has lyrics — see updateLyricsVisibility(). -->
        <button type="button" id="np-fs-lyrics-button" class="np-fs-lyrics-button" data-i18n-aria-label="action.viewLyrics" aria-label="View lyrics" hidden>
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4h9l3 3v13H6z"/><path d="M15 4v3h3"/><line x1="8.5" y1="11" x2="15.5" y2="11"/><line x1="8.5" y1="14" x2="15.5" y2="14"/><line x1="8.5" y1="17" x2="13" y2="17"/></svg>
        </button>
```

Add the panel as a new top-level modal, right after `#now-playing-fullscreen`'s closing `</div>` (line 1116, before `<div id="toast" ...>`):

```html
  <!-- Fullscreen static (non-synced) lyrics text (docs/superpowers/specs/2026-09-20-lyrics-design.md).
       Reuses the generic .modal-overlay/.modal shell — no bespoke overlay
       mechanism needed for plain scrollable text. Opened from
       #np-fs-lyrics-button, fetched lazily via GET /api/songs/:id/lyrics. -->
  <div id="lyrics-panel" class="modal-overlay" hidden>
    <div class="modal">
      <h2 data-i18n="lyrics.panelTitle">Lyrics</h2>
      <p id="lyrics-panel-text" class="lyrics-panel-text"></p>
      <div class="modal-actions">
        <button type="button" id="lyrics-panel-close" class="modal-button secondary" data-i18n="lyrics.close">Close lyrics</button>
      </div>
    </div>
  </div>
```

- [ ] **Step 3: `public/styles.css` — button + panel text styling**

After the `.np-fs-skip-button` rule (in the block ending around line 3897):

```css
.np-fs-lyrics-button {
  width: 3.1rem;
  height: 3.1rem;
  border-radius: 50%;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.06);
  color: #f3efe6;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  margin: 0.75rem auto 0;
}

/* .np-fs-lyrics-button sets its own `display: flex` — same
   [hidden]-vs-own-display gotcha as #now-playing-favorite-button. */
#np-fs-lyrics-button[hidden] {
  display: none;
}
```

Near the other modal-text utility rules (any existing `.modal` text style block is fine to sit alongside):

```css
.lyrics-panel-text {
  white-space: pre-wrap;
  max-height: 60vh;
  overflow-y: auto;
  font-family: "Manrope", sans-serif;
  line-height: 1.6;
}
```

- [ ] **Step 4: `public/app.js` — state, rename, and new functions**

Add `nowPlayingHasLyrics: false,` to the `state` object, right after `nowPlayingFavorite: false,` (line 308):

```js
    nowPlayingFavorite: false,
    // Same fetch-on-song-change reasoning as nowPlayingFavorite above — see
    // loadNowPlayingSongMeta(). false until that fetch resolves.
    nowPlayingHasLyrics: false,
```

Rename `loadNowPlayingFavoriteState` to `loadNowPlayingSongMeta` and have it set both fields from the one `GET /api/songs/:id` call (lines 1836–1848):

```js
  // Fetches the fields the nowPlaying WS payload can't carry (built by
  // PlaybackOrchestrator, which has no favorites/lyrics store access) —
  // isFavorite and hasLyrics both live on the same GET /api/songs/:id
  // response, so one fetch covers both. requestToken guards against an
  // older song's fetch resolving after a newer song has already started
  // (same monotonic-token pattern as initSearch()'s searchRequestId).
  let nowPlayingFavoriteRequestToken = 0;
  async function loadNowPlayingSongMeta(songId) {
    const token = ++nowPlayingFavoriteRequestToken;
    try {
      const song = await api('GET', `/api/songs/${encodeURIComponent(songId)}`);
      if (token !== nowPlayingFavoriteRequestToken) return; // superseded by a newer song change
      state.nowPlayingFavorite = Boolean(song?.isFavorite);
      state.nowPlayingHasLyrics = Boolean(song?.hasLyrics);
    } catch {
      if (token !== nowPlayingFavoriteRequestToken) return;
      state.nowPlayingFavorite = false; // best-effort — a guest can still favorite it fresh
      state.nowPlayingHasLyrics = false;
    }
    renderNowPlaying();
  }
```

Update the two call sites: `attachAddToQueueHandler`'s callers are unaffected (this function is only called from the WS `nowPlaying` handler) — update that one call site (in the WS handler edit below).

Add `updateLyricsVisibility()` right after `updateFavoritesVisibility()` (line 1850-1852):

```js
  function updateFavoritesVisibility() {
    document.getElementById('now-playing-favorite-button').hidden = !state.settings.favoritesEnabled;
  }

  function updateLyricsVisibility() {
    document.getElementById('np-fs-lyrics-button').hidden = !state.settings.lyricsEnabled || !state.nowPlayingHasLyrics;
  }
```

Update `renderNowPlayingFullscreenContent()` (line 2015-2030) to call it (it must re-run every render since `nowPlayingHasLyrics` can flip independently of `settings.lyricsEnabled`):

```js
  function renderNowPlayingFullscreenContent() {
    const song = state.nowPlaying;
    if (!song) return;
    document.getElementById('np-fs-title').textContent = song.title;
    document.getElementById('np-fs-artist').textContent = song.artist || '';
    document.getElementById('np-fs-meta').innerHTML = renderNowPlayingFullscreenMeta(song);
    updateLyricsVisibility();
    // ...(rest unchanged)
```

Add lyrics panel open/close functions, right after `closeNowPlayingFullscreen()` (after line 2113):

```js
  async function openLyricsPanel() {
    if (!state.nowPlaying) return;
    const panel = document.getElementById('lyrics-panel');
    const textEl = document.getElementById('lyrics-panel-text');
    textEl.textContent = '';
    panel.hidden = false;
    try {
      const { lyrics } = await api('GET', `/api/songs/${encodeURIComponent(state.nowPlaying.songId)}/lyrics`);
      textEl.textContent = lyrics;
    } catch (err) {
      panel.hidden = true;
      showToast(err.message);
    }
  }

  function closeLyricsPanel() {
    document.getElementById('lyrics-panel').hidden = true;
  }
```

Wire the button in `initNowPlayingFullscreen()` (after line 2124's skip-button listener):

```js
    document.getElementById('np-fs-skip-button').addEventListener('click', skipSong);
    document.getElementById('np-fs-lyrics-button').addEventListener('click', openLyricsPanel);
```

And wire the close button/backdrop near wherever the other simple modals' cancel buttons are initialized (same file section as `initNowPlayingFullscreen`, add alongside it):

```js
  function initLyricsPanel() {
    document.getElementById('lyrics-panel-close').addEventListener('click', closeLyricsPanel);
  }
```

(Call `initLyricsPanel()` from the same top-level init sequence that already calls `initNowPlayingFullscreen()`.)

Update the WS `settings` handler (line 2699-2700) to call `updateLyricsVisibility()` alongside `updateFavoritesVisibility()`:

```js
        updateFavoritesVisibility();
        updateLyricsVisibility();
```

Update the WS `nowPlaying` handler (lines 2721-2728) to call the renamed function:

```js
        if (songChanged) {
          nowPlayingFavoriteRequestToken++; // invalidate any in-flight fetch for the previous song
          if (msg.nowPlaying) {
            state.nowPlayingFavorite = false; // unknown until the fetch below resolves
            state.nowPlayingHasLyrics = false;
            loadNowPlayingSongMeta(msg.nowPlaying.songId);
          } else {
            state.nowPlayingFavorite = false;
            state.nowPlayingHasLyrics = false;
          }
        }
```

Add `'lyrics-enabled-checkbox': 'lyricsEnabled',` to `SETTINGS_CHECKBOXES` (after line 2939's `favorites-enabled-checkbox` entry).

In `public/index.html`, add the matching admin checkbox row right after the favorites one (line 410's closing `</label>`):

```html
        <label class="switch-row">
          <div class="option-copy">
            <span data-i18n="settings.lyricsEnabled">Lyrics</span>
            <span class="option-hint" data-i18n="settings.lyricsEnabledHint">Fetch and show lyrics for YouTube-downloaded songs (lrclib.net, optional Genius fallback)</span>
          </div>
          <input type="checkbox" id="lyrics-enabled-checkbox" />
        </label>
```

- [ ] **Step 5: Manual verification**

Start a local dev instance is off-limits per `CLAUDE.md` (never run `node src/server.js`/`npm start` from an agent session) — hand this step to the user to verify in their own running instance: open a downloaded song with stored lyrics, confirm the fullscreen lyrics button appears only when `lyricsEnabled` is on and the song has lyrics, opens the panel with the right text, and closes via the Close button.

- [ ] **Step 6: Run the full suite and commit**

Run: `node --test > "%TEMP%\full-test.log" 2>&1 -- --test-timeout=30000`
Expected: PASS (this task adds no new `node:test` coverage but must not break `test/i18n.test.js`'s key-parity check or anything else).

```bash
git add public/app.js public/index.html public/styles.css public/i18n.js
git commit -m "feat: fullscreen lyrics button and panel"
```

---

## Phase B — Multi-step progress indicator

### Task 9: `src/server.js` — shared `jobProgress` `EventEmitter`, wired into `attachWebSocketServer`

**Files:**
- Modify: `src/server.js:1` (add `const { EventEmitter } = require('node:events');`), `:1147-1187` (`attachWebSocketServer` signature + listener), `:1465-1590` (`main()`)
- Modify: `test/server.test.js`

**Interfaces:**
- Produces: a shared `jobProgress` `EventEmitter` — routes in `createApp` (added in Tasks 10-11) call `jobProgress.emit('progress', { progressId, step, status })`; `attachWebSocketServer` listens and broadcasts `{ type: 'jobProgress', progressId, step, status }` to every connected client. Mirrors the existing `queue`/`settings`/`orchestrator` "shared model, `.on('change')` → `broadcast()`" pattern exactly — `createApp` cannot call `broadcast()` directly, since it's private to `attachWebSocketServer`'s closure.

- [ ] **Step 1: Write the failing test**

```js
test('a jobProgress event broadcasts a matching jobProgress WS message to every connected client', async () => {
  const { EventEmitter } = require('node:events');
  const jobProgress = new EventEmitter();
  const { server, wsUrl } = await startServer({ jobProgress });
  try {
    const ws = new WebSocket(wsUrl);
    await once(ws, 'open');
    const messages = [];
    ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
    await sleep(20); // let the initial queue/playback/settings/nowPlaying snapshot messages land first

    jobProgress.emit('progress', { progressId: 'job-1', step: 'downloading', status: 'active' });
    await sleep(20);

    const jobMessages = messages.filter((m) => m.type === 'jobProgress');
    assert.deepEqual(jobMessages, [{ type: 'jobProgress', progressId: 'job-1', step: 'downloading', status: 'active' }]);
    ws.close();
  } finally {
    closeServer(server);
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/server.test.js > "%TEMP%\server-test.log" 2>&1`
Expected: FAIL — `startServer({ jobProgress })` doesn't yet forward `jobProgress` anywhere, so no `jobProgress` message is ever received (`jobMessages` is `[]`).

- [ ] **Step 3: Implement**

In `src/server.js`, add near the top requires (after line 1's `const http = require('node:http');`):

```js
const http = require('node:http');
const { EventEmitter } = require('node:events');
```

Update `createApp`'s signature to accept a trailing `jobProgress` param, after `lyrics`:

```js
  favorites = new Favorites(),
  lyrics = new LyricsStore(),
  jobProgress = new EventEmitter(),
) {
```

Update `attachWebSocketServer`'s signature (line 1147-1158) to accept the same shared instance, before the trailing options object:

```js
function attachWebSocketServer(
  server,
  queue,
  songIndex = new SongIndex(),
  playback = new PlaybackController(null),
  settings = new Settings(),
  orchestrator = new PlaybackOrchestrator(null, queue, songIndex, settings),
  jobProgress = new EventEmitter(),
  { heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS } = {},
) {
```

Add the listener alongside the existing `.on('change', ...)` ones (after line 1187's `orchestrator.on('change', ...)`):

```js
  orchestrator.on('change', (state) => broadcast({ type: 'nowPlaying', ...state }));
  // Ephemeral, per-request signal (no persistent "model" to emit a change on)
  // — routes in createApp() emit on this shared EventEmitter instead of
  // calling broadcast() directly, since broadcast() is private to this
  // closure. See docs/superpowers/specs/2026-09-20-lyrics-design.md.
  jobProgress.on('progress', (payload) => broadcast({ type: 'jobProgress', ...payload }));
```

In `test/server.test.js`'s `startServer()` helper, accept and share `jobProgress`:

```js
async function startServer({ queue, songIndex, playback, adminAuth, hostInfo, settings, orchestrator, ensureThumbnail, youtubeDeps, statsLog, modePresets, downloadedVideos, favorites, lyrics, jobProgress, wsOptions } = {}) {
  queue = queue ?? new Queue();
  const sharedSongIndex = songIndex ?? new SongIndex();
  const sharedPlayback = playback ?? new PlaybackController(null);
  const sharedSettings = settings ?? new Settings();
  const sharedOrchestrator = orchestrator ?? new PlaybackOrchestrator(null, queue, sharedSongIndex, sharedSettings);
  const sharedStatsLog = statsLog ?? new StatsLog();
  const sharedFavorites = favorites ?? new Favorites();
  const sharedLyrics = lyrics ?? new LyricsStore();
  const sharedJobProgress = jobProgress ?? new EventEmitter();
  const app = createApp(queue, sharedSongIndex, sharedPlayback, adminAuth, hostInfo, sharedSettings, sharedOrchestrator, ensureThumbnail, youtubeDeps, sharedStatsLog, modePresets, downloadedVideos, sharedFavorites, sharedLyrics, sharedJobProgress);
  const server = http.createServer(app);
  const wss = attachWebSocketServer(server, queue, sharedSongIndex, sharedPlayback, sharedSettings, sharedOrchestrator, sharedJobProgress, wsOptions);
  server.listen(0);
  await once(server, 'listening');
  const { port } = server.address();
  return { queue, songIndex: sharedSongIndex, server, wss, baseUrl: `http://localhost:${port}`, wsUrl: `ws://localhost:${port}` };
}
```

Add `const { EventEmitter } = require('node:events');` near the top of `test/server.test.js`, alongside the existing `const { once, EventEmitter } = require('node:events');` on line 4 — it's already imported there, no new require needed.

In `main()`, construct one shared instance after `const favorites = ...`/`const lyrics = ...` lines and thread it through both calls:

```js
  const lyrics = await LyricsStore.load();
  const jobProgress = new EventEmitter();
```

```js
  const app = createApp(queue, songIndex, playback, adminAuth, hostInfo, settings, orchestrator, ensureThumbnailExtracted, {}, statsLog, modePresets, downloadedVideos, favorites, lyrics, jobProgress);
```

Find `attachWebSocketServer(...)`'s own call site in `main()` (search `attachWebSocketServer(` in `src/server.js`) and add `jobProgress` as its new trailing-before-options argument, matching the updated signature.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/server.test.js > "%TEMP%\server-test.log" 2>&1`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server.js test/server.test.js
git commit -m "feat: shared jobProgress broadcast channel"
```

---

### Task 10: `src/server.js` — `jobProgress` broadcasts in `POST /api/youtube/download`

**Files:**
- Modify: `src/server.js` (inside the `POST /api/youtube/download` handler)
- Modify: `test/server.test.js`

**Interfaces:**
- Consumes: `jobProgress` (Task 9), `req.body.progressId` (optional; no-op when absent, so an older/other client that doesn't send one just gets no broadcasts, never an error).
- Steps, in the code's real order (see Global Constraints' documented deviation from the spec's literal list): `downloading` → `metadata` → `cover` → `lyrics` → `tagging`.

- [ ] **Step 1: Write the failing test**

```js
test('POST /api/youtube/download broadcasts jobProgress active/done for each real step, in order, only when a progressId is sent', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-yt-download-'));
  try {
    const songIndex = new SongIndex();
    const jobProgress = new EventEmitter();
    const youtubeDeps = {
      mediaDir: dir,
      downloadYoutubeVideo: async () => ({ ok: true }),
      lookupRecording: async (artist, title) => ({ artist, title, album: 'A', date: '2020' }),
      fetchCoverArt: async () => null,
      fetchLyrics: async () => ({ lyrics: 'x', source: 'lrclib' }),
      applyMetadataTags: async () => true,
      probe: async () => ({ title: null, artist: null, duration: 200, thumbnailStreamIndex: null }),
    };
    const { server, baseUrl } = await startServer({ songIndex, youtubeDeps, jobProgress });
    try {
      const seen = [];
      jobProgress.on('progress', (payload) => seen.push(payload));

      const res = await request(baseUrl, 'POST', '/api/youtube/download', { videoId: 'abc', artist: 'a-ha', title: 'Take on Me', progressId: 'job-1' });
      assert.equal(res.status, 201);
      assert.deepEqual(seen.map((p) => `${p.step}:${p.status}`), [
        'downloading:active', 'downloading:done',
        'metadata:active', 'metadata:done',
        'cover:active', 'cover:done',
        'lyrics:active', 'lyrics:done',
        'tagging:active', 'tagging:done',
      ]);
      assert.ok(seen.every((p) => p.progressId === 'job-1'));
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/youtube/download emits no jobProgress events when no progressId is sent', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-yt-download-'));
  try {
    const songIndex = new SongIndex();
    const jobProgress = new EventEmitter();
    const youtubeDeps = { mediaDir: dir, downloadYoutubeVideo: async () => ({ ok: true }), applyMetadataTags: async () => true, probe: async () => ({ title: null, artist: null, duration: 200, thumbnailStreamIndex: null }) };
    const { server, baseUrl } = await startServer({ songIndex, youtubeDeps, jobProgress });
    try {
      const seen = [];
      jobProgress.on('progress', (payload) => seen.push(payload));
      await request(baseUrl, 'POST', '/api/youtube/download', { videoId: 'abc', artist: 'a-ha', title: 'Take on Me' });
      assert.deepEqual(seen, []);
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/server.test.js > "%TEMP%\server-test.log" 2>&1`
Expected: FAIL — `seen` is `[]` in the first test.

- [ ] **Step 3: Implement**

At the top of the `POST /api/youtube/download` handler, right after the `const { videoId, artist, title, channel, addedBy, avatar, deviceId } = req.body || {};` line:

```js
    const { videoId, artist, title, channel, addedBy, avatar, deviceId, progressId } = req.body || {};
    if (!videoId || !artist || !title) {
      return res.status(400).json({ error: 'videoId, artist, and title are required' });
    }
    const reportProgress = (step, status) => {
      if (progressId) jobProgress.emit('progress', { progressId, step, status });
    };
```

Wrap each real step:

```js
      reportProgress('downloading', 'active');
      const { ok: downloaded, reason: downloadFailureReason } = await downloadYoutubeVideoImpl(videoId, outPath, { signal: controller.signal });
      reportProgress('downloading', 'done');
      if (controller.signal.aborted) {
        await cleanupPartialDownloadImpl(downloadDir, filenameStem);
        return;
      }
      if (!downloaded) {
        return res.status(502).json({ error: downloadFailureReason || 'download failed' });
      }

      reportProgress('metadata', 'active');
      let enrichment = await lookupRecordingImpl(artist, title).catch(() => null);
      if (!enrichment) enrichment = await lookupYandexTrackImpl(artist, title).catch(() => null);
      reportProgress('metadata', 'done');

      const { recordingId, releaseGroupId, releaseId, ...enrichmentFields } = enrichment || {};
      const tags = { artist, title, album: null, date: null, comment: null, ...enrichmentFields };

      reportProgress('cover', 'active');
      let coverImagePath = null;
      if (releaseGroupId || releaseId) {
        const cover = await fetchCoverArtImpl(releaseGroupId, releaseId).catch(() => null);
        if (cover) {
          coverImagePath = `${outPath}.cover.tmp${cover.contentType?.includes('png') ? '.png' : '.jpg'}`;
          await fs.writeFile(coverImagePath, cover.buffer).catch(() => { coverImagePath = null; });
        }
      }
      reportProgress('cover', 'done');

      reportProgress('lyrics', 'active');
      let lyricsResult = null;
      if (settings.getState().lyricsEnabled) {
        lyricsResult = await fetchLyricsImpl(artist, title, { geniusApiToken: loadConfig().geniusApiToken }).catch(() => null);
      }
      reportProgress('lyrics', 'done');

      reportProgress('tagging', 'active');
      const tagged = await applyMetadataTagsImpl(outPath, tags, coverImagePath ? { coverImagePath } : {}).catch(() => false);
      if (!tagged) log.warn(`No metadata tags written for ${outPath} — see the ffmpeg failure above, if any.`);
      if (coverImagePath) await fs.rm(coverImagePath, { force: true }).catch(() => {});
      reportProgress('tagging', 'done');
```

(This is a reordering/annotation of the existing lines already in the handler — Task 6 already inserted the `lyricsResult` block in this location; this step wraps the existing lines with `reportProgress` calls rather than introducing new logic branches.)

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/server.test.js > "%TEMP%\server-test.log" 2>&1`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server.js test/server.test.js
git commit -m "feat: jobProgress step broadcasts on YouTube download"
```

---

### Task 11: `src/server.js` — `jobProgress` broadcasts in `POST /api/library/downloaded-songs/:id/metadata`

**Files:**
- Modify: `src/server.js` (inside the edit-metadata handler)
- Modify: `test/server.test.js`

**Interfaces:**
- Steps, in the code's real order: `metadata` → `cover` → `lyrics` → `tagging` → `renaming` (renaming last — the route tags the OLD path before renaming to the new one; see Global Constraints).

- [ ] **Step 1: Write the failing test**

```js
test('POST /api/library/downloaded-songs/:id/metadata broadcasts jobProgress for each real step, in order (renaming last)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-edit-meta-'));
  try {
    const filePath = path.join(dir, 'karaoke_app-downloads', 'YouTube', 'Old Artist - Old Title.mp4');
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, 'fake video bytes');
    const songIndex = new SongIndex([{ id: 'old-id', title: 'Old Title', artist: 'Old Artist', filePath }]);
    const jobProgress = new EventEmitter();
    const youtubeDeps = {
      mediaDir: dir,
      lookupRecording: async (artist, title) => ({ artist, title, album: 'A', date: '2020' }),
      fetchCoverArt: async () => null,
      fetchLyrics: async () => ({ lyrics: 'x', source: 'lrclib' }),
      applyMetadataTags: async () => true,
      probe: async () => ({ title: null, artist: null, duration: 200, thumbnailStreamIndex: null }),
    };
    const { server, baseUrl } = await startServer({ songIndex, youtubeDeps, jobProgress });
    try {
      const seen = [];
      jobProgress.on('progress', (payload) => seen.push(payload));
      const res = await request(baseUrl, 'POST', '/api/library/downloaded-songs/old-id/metadata', { artist: 'New Artist', title: 'New Title', progressId: 'job-2' });
      assert.equal(res.status, 200);
      assert.deepEqual(seen.map((p) => `${p.step}:${p.status}`), [
        'metadata:active', 'metadata:done',
        'cover:active', 'cover:done',
        'lyrics:active', 'lyrics:done',
        'tagging:active', 'tagging:done',
        'renaming:active', 'renaming:done',
      ]);
      assert.ok(seen.every((p) => p.progressId === 'job-2'));
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/server.test.js > "%TEMP%\server-test.log" 2>&1`
Expected: FAIL — `seen` is `[]`.

- [ ] **Step 3: Implement**

At the top of the handler, add `progressId` to the destructure and a `reportProgress` helper (same shape as Task 10):

```js
  app.post('/api/library/downloaded-songs/:id/metadata', adminAuth.middleware(), asyncRoute(async (req, res) => {
    const song = songIndex.getById(req.params.id);
    if (!song) return res.status(404).json({ error: 'not found' });
    if (!isDownloadedSongPath(song.filePath)) {
      return res.status(403).json({ error: 'only songs downloaded through this app can have their metadata edited' });
    }
    const artist = sanitizeFilenameComponent(req.body?.artist || '');
    const title = sanitizeFilenameComponent(req.body?.title || '');
    if (!artist || !title) return res.status(400).json({ error: 'artist and title are required' });
    const { progressId } = req.body || {};
    const reportProgress = (step, status) => {
      if (progressId) jobProgress.emit('progress', { progressId, step, status });
    };
```

Wrap the existing steps:

```js
    reportProgress('metadata', 'active');
    let enrichment = await lookupRecordingImpl(artist, title).catch(() => null);
    if (!enrichment) enrichment = await lookupYandexTrackImpl(artist, title).catch(() => null);
    reportProgress('metadata', 'done');

    const { recordingId, releaseGroupId, releaseId, ...enrichmentFields } = enrichment || {};
    const tags = { artist, title, album: null, date: null, comment: null, ...enrichmentFields };

    reportProgress('cover', 'active');
    let coverImagePath = null;
    if (releaseGroupId || releaseId) {
      const cover = await fetchCoverArtImpl(releaseGroupId, releaseId).catch(() => null);
      if (cover) {
        coverImagePath = `${song.filePath}.cover.tmp${cover.contentType?.includes('png') ? '.png' : '.jpg'}`;
        await fs.writeFile(coverImagePath, cover.buffer).catch(() => { coverImagePath = null; });
      }
    }
    reportProgress('cover', 'done');

    reportProgress('lyrics', 'active');
    let lyricsResult = null;
    if (settings.getState().lyricsEnabled) {
      lyricsResult = await fetchLyricsImpl(artist, title, { geniusApiToken: loadConfig().geniusApiToken }).catch(() => null);
    }
    reportProgress('lyrics', 'done');

    reportProgress('tagging', 'active');
    const tagged = await applyMetadataTagsImpl(song.filePath, tags, coverImagePath ? { coverImagePath } : {}).catch(() => false);
    if (!tagged) log.warn(`No metadata tags written for ${song.filePath} during edit — see the ffmpeg failure above, if any.`);
    if (coverImagePath) await fs.rm(coverImagePath, { force: true }).catch(() => {});
    reportProgress('tagging', 'done');

    reportProgress('renaming', 'active');
    if (newPath !== song.filePath) await fs.rename(song.filePath, newPath);
    reportProgress('renaming', 'done');
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/server.test.js > "%TEMP%\server-test.log" 2>&1`
Expected: PASS.

- [ ] **Step 5: Run the full suite and commit**

Run: `node --test > "%TEMP%\full-test.log" 2>&1 -- --test-timeout=30000`
Expected: PASS, no regressions.

```bash
git add src/server.js test/server.test.js
git commit -m "feat: jobProgress step broadcasts on downloaded-song metadata edit"
```

---

### Task 12: `public/app.js` — pure step-state helper

**Files:**
- Modify: `public/app.js` (pure-helper section, above the `if (typeof document === 'undefined')` cutoff at line 244; add to the export list)
- Modify: `test/app.test.js`

**Interfaces:**
- Produces: `buildProgressSteps(stepKeys, activeStep, doneSteps)` → `Array<{ key: string, state: 'pending' | 'active' | 'done' }>`. Pure, no DOM/i18n dependency (mirrors `rememberSongsById`'s placement/testing convention). Consumed by the browser-only renderer in Task 13.

- [ ] **Step 1: Write the failing test**

In `test/app.test.js`, add `buildProgressSteps` to the existing `require()` destructure, and a new test:

```js
test('buildProgressSteps marks steps before the active one done, the active one active, the rest pending', () => {
  const steps = buildProgressSteps(['downloading', 'metadata', 'cover'], 'metadata', ['downloading']);
  assert.deepEqual(steps, [
    { key: 'downloading', state: 'done' },
    { key: 'metadata', state: 'active' },
    { key: 'cover', state: 'pending' },
  ]);
});

test('buildProgressSteps marks every step done once none is active', () => {
  const steps = buildProgressSteps(['a', 'b'], null, ['a', 'b']);
  assert.deepEqual(steps, [{ key: 'a', state: 'done' }, { key: 'b', state: 'done' }]);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/app.test.js > "%TEMP%\app-test.log" 2>&1`
Expected: FAIL — `buildProgressSteps is not a function`.

- [ ] **Step 3: Implement**

In `public/app.js`, above the `// ---- Browser-only code below ----` cutoff, near `rememberSongsById`:

```js
  // Pure state-transition for the download/edit-metadata progress step list
  // (docs/superpowers/specs/2026-09-20-lyrics-design.md) — the caller derives
  // `activeStep`/`doneSteps` from incoming jobProgress WS messages, this just
  // maps that onto an ordered per-step render state.
  function buildProgressSteps(stepKeys, activeStep, doneSteps) {
    return stepKeys.map((key) => ({
      key,
      state: doneSteps.includes(key) ? 'done' : key === activeStep ? 'active' : 'pending',
    }));
  }
```

Add `buildProgressSteps,` to the `module.exports` list (next to `rememberSongsById,`).

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/app.test.js > "%TEMP%\app-test.log" 2>&1`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add public/app.js test/app.test.js
git commit -m "feat: pure progress-step state helper"
```

---

### Task 13: `public/index.html`/`styles.css` — step-list markup

**Files:**
- Modify: `public/index.html:173-176` (`#youtube-confirm-progress` becomes a step list), edit-song modal (new `#edit-song-progress`)
- Modify: `public/styles.css` (`.progress-steps`/`.progress-step` rows)

**Interfaces:**
- Produces: `<ul id="youtube-confirm-progress" class="progress-steps" hidden></ul>` and a new `<ul id="edit-song-progress" class="progress-steps" hidden></ul>` — both populated at render time by Task 14's renderer, not with static markup (their `<li>` rows are generated per-step).

- [ ] **Step 1: Update `public/index.html`**

Replace the existing static progress note (lines 169-176):

```html
      <!-- Step list replacing the old single "this can take a minute" line
           (docs/superpowers/specs/2026-09-20-lyrics-design.md) — populated by
           renderProgressStepsHtml() in public/app.js, driven by jobProgress
           WS broadcasts keyed by this request's own progressId. -->
      <ul id="youtube-confirm-progress" class="progress-steps" hidden></ul>
```

Add a matching element to `#edit-song-modal` (which currently has none), right after `<p id="edit-song-error" ...>` and before `<div class="modal-actions">` (line 192-193):

```html
      <p id="edit-song-error" class="modal-error" hidden></p>
      <ul id="edit-song-progress" class="progress-steps" hidden></ul>
      <div class="modal-actions">
```

- [ ] **Step 2: Add CSS**

Near the existing `.modal-progress-note`/`.spinner` rules (after line ~1672's `.modal-progress-note[hidden]` block):

```css
.progress-steps {
  list-style: none;
  margin: 0.5rem 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
}

.progress-steps[hidden] {
  display: none;
}

.progress-step {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  font-size: 0.85rem;
  color: var(--text-dim, #8d8373);
}

.progress-step-done {
  color: var(--text, inherit);
}

.progress-step-pending {
  opacity: 0.5;
}

.progress-step .spinner {
  width: 0.9rem;
  height: 0.9rem;
}
```

- [ ] **Step 3: Commit**

No automated test — this is markup/CSS scaffolding consumed by Task 14's renderer. Verify visually once Task 14 is wired up.

```bash
git add public/index.html public/styles.css
git commit -m "feat: step-list markup for download/edit progress"
```

---

### Task 14: `public/app.js` — wire `progressId`, WS listener, and rendering into both modals

**Files:**
- Modify: `public/app.js` (browser-only section: new renderer near `ICONS`; `download()` inside `openYoutubeConfirmModal` (~lines 1390-1440); `save()` inside `openEditSongModal` (~lines 1469-1495); WS message dispatcher (~line 2662-2734))

**Interfaces:**
- Consumes: `buildProgressSteps` (Task 12), `jobProgress` WS messages (Task 9-11).
- Produces: `renderProgressStepsHtml(steps)`; `progressId` generation (`crypto.randomUUID()`) sent in both `POST /api/youtube/download` and `POST /api/library/downloaded-songs/:id/metadata` request bodies.

This task is DOM/WS-dependent — no `node:test` coverage exists for this layer (same as Task 8); verify manually.

- [ ] **Step 1: Add the step-key lists and renderer**

Near `ICONS` (after its closing `};` at line 240):

```js
  // Code-accurate step order (see docs/superpowers/specs/2026-09-20-lyrics-design.md's
  // Global Constraints — the routes have no separate merge phase, and the
  // edit-metadata route renames the file after tagging, not before).
  const DOWNLOAD_PROGRESS_STEPS = ['downloading', 'metadata', 'cover', 'lyrics', 'tagging'];
  const EDIT_PROGRESS_STEPS = ['metadata', 'cover', 'lyrics', 'tagging', 'renaming'];

  const PROGRESS_STEP_LABEL_KEYS = {
    downloading: 'youtube.progressDownloading',
    metadata: 'youtube.progressMetadata',
    cover: 'youtube.progressCover',
    lyrics: 'youtube.progressLyrics',
    tagging: 'youtube.progressTagging',
    renaming: 'youtube.progressRenaming',
  };
```

After the `if (typeof document === 'undefined') { ... return; }` cutoff (so it can use `t()`/`escapeHtml`/`ICONS`), near `songItemHtml`:

```js
  function renderProgressStepsHtml(steps) {
    return steps.map(({ key, state }) => `
      <li class="progress-step progress-step-${state}">
        ${state === 'active' ? '<span class="spinner"></span>' : state === 'done' ? ICONS.added : ''}
        <span>${escapeHtml(t(PROGRESS_STEP_LABEL_KEYS[key]))}</span>
      </li>`).join('');
  }

  // Renders `stepKeys` into `listEl` from the jobProgress events seen so far
  // for one in-flight request. Returns a handler to pass to a jobProgress WS
  // listener; `doneSteps` accumulates as 'done' events arrive.
  function createProgressRenderer(listEl, stepKeys) {
    const doneSteps = [];
    listEl.innerHTML = renderProgressStepsHtml(buildProgressSteps(stepKeys, null, doneSteps));
    listEl.hidden = false;
    return (msg) => {
      if (msg.status === 'done') doneSteps.push(msg.step);
      const activeStep = msg.status === 'active' ? msg.step : null;
      listEl.innerHTML = renderProgressStepsHtml(buildProgressSteps(stepKeys, activeStep, doneSteps));
    };
  }
```

- [ ] **Step 2: Module-level active-job tracking + WS dispatch**

Near `suppressNextClickForSongId` (module-level state, line 637), add:

```js
  // Only one of the download/edit-metadata modals can be submitting at a
  // time (they're mutually exclusive modals) — a single active handler is
  // enough, no need for a Map keyed by progressId.
  let activeProgressId = null;
  let activeProgressHandler = null;
```

In the WS message dispatcher (after the `nowPlaying` branch, before its closing — see line 2734's end of that `else if` block), add a new branch:

```js
      } else if (msg.type === 'jobProgress') {
        if (activeProgressHandler && msg.progressId === activeProgressId) activeProgressHandler(msg);
      }
```

- [ ] **Step 3: Wire the download modal**

In `openYoutubeConfirmModal`'s `download()` function (lines 1390-1440), replace the `progressNote`-only lines with step-list setup, and generate/send a `progressId`:

```js
    async function download() {
      const artist = artistInput.value.trim();
      const title = titleInput.value.trim();
      if (!artist || !title) {
        error.textContent = t('youtube.fieldsRequired');
        error.hidden = false;
        return;
      }
      downloadButton.disabled = true;
      error.hidden = true;
      freezeWidth(downloadButton);
      downloadLabel.textContent = t('youtube.downloading');
      const progressId = crypto.randomUUID();
      activeProgressId = progressId;
      activeProgressHandler = createProgressRenderer(progressNote, DOWNLOAD_PROGRESS_STEPS);
      activeDownloadController = new AbortController();
      try {
        const profile = loadAccountProfile();
        const downloadResponse = await api(
          'POST',
          '/api/youtube/download',
          {
            videoId: result.videoId,
            artist,
            title,
            channel: result.channel || null,
            addedBy: profile.name || null,
            avatar: profile.avatar,
            deviceId: getDeviceId(),
            progressId,
          },
          { signal: activeDownloadController.signal },
        );
        modal.hidden = true;
        showToast(t(downloadResponse.metadataFound === false ? 'toast.downloadSuccessNoMetadata' : 'toast.downloadSuccess'));
        if (state.librarySize !== null) state.librarySize += 1;
        renderSearchResults(state.lastSongs);
      } catch (err) {
        if (err.name === 'AbortError') return; // user canceled — modal is already closed
        error.textContent = err.message;
        error.hidden = false;
        downloadButton.disabled = false;
        downloadLabel.textContent = t('youtube.downloadButton');
        progressNote.hidden = true;
        releaseWidth(downloadButton);
      } finally {
        activeDownloadController = null;
        if (activeProgressId === progressId) {
          activeProgressId = null;
          activeProgressHandler = null;
        }
      }
    }
```

(`progressNote` still refers to the same `document.getElementById('youtube-confirm-progress')` lookup already at the top of `openYoutubeConfirmModal` — only its content is now step-list HTML instead of the static spinner+text. Also set `progressNote.hidden = true;` where the modal is first opened, next to the existing `downloadLabel.textContent = t('youtube.downloadButton'); progressNote.hidden = true;` reset lines near the top of `openYoutubeConfirmModal`, which already exist.)

- [ ] **Step 4: Wire the edit-metadata modal**

In `openEditSongModal`'s `save()` function (lines 1469-1495):

```js
    async function save() {
      const artist = artistInput.value.trim();
      const title = titleInput.value.trim();
      if (!artist || !title) {
        error.textContent = t('youtube.fieldsRequired');
        error.hidden = false;
        return;
      }
      saveButton.disabled = true;
      error.hidden = true;
      const progressId = crypto.randomUUID();
      activeProgressId = progressId;
      const progressEl = document.getElementById('edit-song-progress');
      activeProgressHandler = createProgressRenderer(progressEl, EDIT_PROGRESS_STEPS);
      try {
        const editResponse = await api('POST', `/api/library/downloaded-songs/${encodeURIComponent(song.id)}/metadata`, { artist, title, progressId });
        modal.hidden = true;
        showToast(t(editResponse.metadataFound === false ? 'toast.metadataUpdatedNoMatch' : 'toast.metadataUpdated'));
        document.getElementById('search-input').dispatchEvent(new Event('search'));
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
      } finally {
        saveButton.disabled = false;
        progressEl.hidden = true;
        if (activeProgressId === progressId) {
          activeProgressId = null;
          activeProgressHandler = null;
        }
      }
    }
```

Also reset `document.getElementById('edit-song-progress').hidden = true;` at the top of `openEditSongModal`, alongside its existing `error.hidden = true; saveButton.disabled = false; modal.hidden = false;` reset lines.

- [ ] **Step 5: Manual verification**

Hand off to the user (per `CLAUDE.md`, no `npm start` from an agent session): trigger a real YouTube download and a real metadata edit, confirm the step list appears, steps flip pending→active→done in the real order, and the list is hidden again once the modal closes (success or error).

- [ ] **Step 6: Run the full suite and commit**

Run: `node --test > "%TEMP%\full-test.log" 2>&1 -- --test-timeout=30000`
Expected: PASS, no regressions.

```bash
git add public/app.js
git commit -m "feat: wire jobProgress step list into download/edit modals"
```

---

## Self-Review Notes

- **Spec coverage:** fetch chain (Tasks 1-2), storage (Task 3), trigger points (Tasks 6-7), `hasLyrics` surfacing + lazy route (Task 5), fullscreen UI (Task 8), `lyricsEnabled` gate (Task 4), progress bar (Tasks 9-14) — every spec section has a task.
- **Type consistency checked:** `fetchLyrics(artist, title, { fetchImpl, geniusApiToken })` signature is identical across Tasks 1, 2, 5, 6, 7, 10, 11. `LyricsStore#get(songId)` returns `{ lyrics, source, fetchedAt }` (Task 3) — Task 5's `GET /api/songs/:id/lyrics` correctly reads `.lyrics` off it, not the whole object. `buildProgressSteps(stepKeys, activeStep, doneSteps)` (Task 12) is called with matching argument order in Task 14's `createProgressRenderer`.
- **Corrected against real code, not just the spec's prose:** progress-bar step order and count (documented as a Global Constraints deviation) — found by reading the actual route handlers rather than trusting the spec's aspirational list.
