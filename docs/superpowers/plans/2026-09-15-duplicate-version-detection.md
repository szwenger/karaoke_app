# Duplicate-version detection + picker Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When a search result has confident duplicates elsewhere in the library (same song
ripped by a different karaoke channel), collapse them into one search-result card; tapping it
pops up a picker (channel, title, thumbnail per candidate) instead of instantly queueing, so
the guest picks a specific rip or cancels.

**Architecture:** A new pure module (`src/duplicateDetection.js`) computes duplicate groups
via order-independent token-overlap similarity on `artist + title` (defeats the known
artist/title-swap issue). `SongIndex.setSongs()` attaches the result as `duplicateGroupId` on
every song record, so it rides along through the existing `GET /api/songs?q=` response with
no new request-side wiring. A new `channel` field (the song's nearest containing folder) is
computed in `buildSongRecord()`, and the YouTube-download route is changed to write into a
per-channel subfolder so the same "channel = folder" rule covers downloads too. A new
`GET /api/songs/:id/duplicates` endpoint feeds the frontend's picker modal. Everything is
gated by a new `duplicateVersionPicker` settings flag (default on).

**Tech Stack:** Node/Express backend, vanilla JS frontend (no bundler), `node --test`. No new
dependency — matching is hand-rolled Jaccard similarity (a few lines).

**Spec:** `docs/superpowers/specs/2026-09-15-duplicate-version-detection-design.md`

## Global Constraints

- Matching signal is order-independent token-overlap (Jaccard) on `artist + title` only —
  duration is NOT a correctness gate (channel intro/outro bumpers vary rip-to-rip).
- Similarity threshold: `0.9` (`SIMILARITY_THRESHOLD` in `src/duplicateDetection.js`), tuned
  toward zero false positives — not user-configurable.
- No duration-bucket performance pre-filtering in this version — plain O(n²) comparison,
  marked with a `ponytail:` comment for the upgrade path if it's ever measured too slow.
- `channel` = `path.basename(path.dirname(relativePath))` — the song's nearest containing
  folder under `MEDIA_DIR` (or the per-channel download subfolder) — one rule, no exceptions,
  no new tag or persisted store.
- New settings flag `duplicateVersionPicker`, boolean, **default `true`**.
- No new npm dependency.

---

### Task 1: Duplicate matching core

**Files:**
- Create: `src/duplicateDetection.js`
- Test: `test/duplicateDetection.test.js`

**Interfaces:**
- Produces: `groupDuplicates(songs: Array<{id: string, artist: string|null, title: string}>) -> Map<string, string>` — maps a song's `id` to a `duplicateGroupId` string; a song with no duplicates is simply absent from the map. Also exports `normalizeTokens(text)` and `jaccard(setA, setB)` for direct unit testing. Consumed by Task 2 (`src/songIndex.js`).

- [ ] **Step 1: Write the failing tests**

```js
// test/duplicateDetection.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { groupDuplicates, jaccard, normalizeTokens } = require('../src/duplicateDetection');

test('normalizeTokens lowercases, strips punctuation, and splits on whitespace', () => {
  assert.deepEqual(normalizeTokens('Queen - Bohemian Rhapsody!'), ['queen', 'bohemian', 'rhapsody']);
  assert.deepEqual(normalizeTokens(''), []);
  assert.deepEqual(normalizeTokens(null), []);
});

test('jaccard is 1 for identical sets, 0 for disjoint sets, and order-independent', () => {
  const a = new Set(['queen', 'bohemian', 'rhapsody']);
  const b = new Set(['bohemian', 'rhapsody', 'queen']);
  assert.equal(jaccard(a, b), 1);
  assert.equal(jaccard(new Set(['a']), new Set(['b'])), 0);
  assert.equal(jaccard(new Set(), new Set(['a'])), 0);
});

test('groupDuplicates groups a genuine artist/title swap between two rips of the same song', () => {
  const songs = [
    { id: 'a', artist: 'Journey', title: "Don't Stop Believin'" },
    { id: 'b', artist: "Don't Stop Believin", title: 'Journey' }, // swapped order, different channel
  ];
  const groups = groupDuplicates(songs);
  assert.ok(groups.get('a'));
  assert.equal(groups.get('a'), groups.get('b'));
});

test('groupDuplicates groups near-identical text differing only in punctuation/casing', () => {
  const songs = [
    { id: 'a', artist: 'a-ha', title: 'Take On Me' },
    { id: 'b', artist: 'A-HA', title: 'Take on me!' },
  ];
  const groups = groupDuplicates(songs);
  assert.equal(groups.get('a'), groups.get('b'));
});

test('groupDuplicates leaves clearly different songs ungrouped', () => {
  const songs = [
    { id: 'a', artist: 'Queen', title: 'Bohemian Rhapsody' },
    { id: 'b', artist: 'ABBA', title: 'Dancing Queen' },
  ];
  const groups = groupDuplicates(songs);
  assert.equal(groups.size, 0);
});

test('groupDuplicates clusters three rips of the same song into one group', () => {
  const songs = [
    { id: 'a', artist: 'Journey', title: "Don't Stop Believin'" },
    { id: 'b', artist: "Don't Stop Believin", title: 'Journey' },
    { id: 'c', artist: 'Journey', title: "Don't Stop Believin" },
  ];
  const groups = groupDuplicates(songs);
  const ids = new Set([groups.get('a'), groups.get('b'), groups.get('c')]);
  assert.equal(ids.size, 1);
  assert.ok([...ids][0]);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test test/duplicateDetection.test.js`
Expected: FAIL with `Cannot find module '../src/duplicateDetection'`

- [ ] **Step 3: Write the implementation**

```js
// src/duplicateDetection.js
//
// Cross-file "is this the same song, ripped by a different karaoke channel"
// detection — see docs/superpowers/specs/2026-09-15-duplicate-version-detection-design.md.
// Duration is deliberately NOT a correctness gate: channel intro/outro
// bumpers vary rip-to-rip, so a tight duration-equality check would miss real
// duplicates. The sole signal is order-independent token overlap on
// `artist + title` — order-independence is what defeats the artist/title-swap
// problem documented in docs/youtube-fallback.md.

function normalizeTokens(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

function songTokenSet(song) {
  return new Set(normalizeTokens(`${song.artist || ''} ${song.title || ''}`));
}

function jaccard(setA, setB) {
  if (!setA.size || !setB.size) return 0;
  let overlap = 0;
  for (const token of setA) if (setB.has(token)) overlap++;
  return overlap / (setA.size + setB.size - overlap);
}

// Strict — tuned toward zero false positives (a missed duplicate is cheap, a
// wrongly-merged pair of different songs is not). "95% confidence" from the
// original feature request is this threshold, not a literal statistic.
const SIMILARITY_THRESHOLD = 0.9;

// ponytail: plain O(n^2) pairwise comparison, no duration-bucket
// pre-filtering — simplest thing that's correct, per the design doc's own
// permission to skip the perf optimization until it's actually needed. If a
// real library's boot-time scan measurably slows down because of this,
// bucket by a wide (~30s) duration window first and only compare
// within/adjacent buckets — duration must stay a *perf* filter only, never a
// correctness gate (see the design doc for why).
function groupDuplicates(songs) {
  const parent = songs.map((_, i) => i);
  function find(i) {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  }
  function union(i, j) {
    const rootI = find(i);
    const rootJ = find(j);
    if (rootI !== rootJ) parent[rootI] = rootJ;
  }

  const tokenSets = songs.map(songTokenSet);
  for (let i = 0; i < songs.length; i++) {
    for (let j = i + 1; j < songs.length; j++) {
      if (jaccard(tokenSets[i], tokenSets[j]) >= SIMILARITY_THRESHOLD) union(i, j);
    }
  }

  const membersByRoot = new Map();
  for (let i = 0; i < songs.length; i++) {
    const root = find(i);
    if (!membersByRoot.has(root)) membersByRoot.set(root, []);
    membersByRoot.get(root).push(i);
  }

  const groupIdBySongId = new Map();
  let nextGroupNumber = 0;
  for (const indices of membersByRoot.values()) {
    if (indices.length < 2) continue; // no duplicate, not a group
    const groupId = `dup-${nextGroupNumber++}`;
    for (const index of indices) groupIdBySongId.set(songs[index].id, groupId);
  }
  return groupIdBySongId;
}

module.exports = { groupDuplicates, normalizeTokens, jaccard, SIMILARITY_THRESHOLD };
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test test/duplicateDetection.test.js`
Expected: PASS, 6/6

- [ ] **Step 5: Commit**

```bash
git add src/duplicateDetection.js test/duplicateDetection.test.js
git commit -m "feat: cross-file duplicate-version matching (order-independent token overlap)"
```

---

### Task 2: Song index integration (channel field + duplicateGroupId)

**Files:**
- Modify: `src/songIndex.js:90-108` (`buildSongRecord`), `src/songIndex.js:180-183` (`SongIndex.setSongs`)
- Test: `test/songIndex.test.js`

**Interfaces:**
- Consumes: `groupDuplicates(songs)` from Task 1 (`src/duplicateDetection.js`).
- Produces: every song record gains `channel: string|null` and (from `SongIndex.setSongs`/`getAll`/`getById`/`search`) `duplicateGroupId: string|null`. Consumed by Task 4 (server routes) and Task 6 (frontend rendering).

- [ ] **Step 1: Write the failing tests**

Add to `test/songIndex.test.js` (same file already imports `buildSongRecord`, `SongIndex`):

```js
test('buildSongRecord sets channel to the nearest containing folder, null when directly in mediaDir root', async () => {
  const probe = async () => null;
  const nested = await buildSongRecord('/media', '/media/Sing King/Queen - Bohemian Rhapsody.mp4', probe);
  assert.equal(nested.channel, 'Sing King');
  const root = await buildSongRecord('/media', '/media/Queen - Bohemian Rhapsody.mp4', probe);
  assert.equal(root.channel, null);
});

test('SongIndex.setSongs attaches duplicateGroupId to near-duplicate songs, null otherwise', () => {
  const index = new SongIndex();
  index.setSongs([
    { id: 'a', title: "Don't Stop Believin'", artist: 'Journey' },
    { id: 'b', title: 'Journey', artist: "Don't Stop Believin" },
    { id: 'c', title: 'Dancing Queen', artist: 'ABBA' },
  ]);
  const [a, b, c] = index.getAll();
  assert.ok(a.duplicateGroupId);
  assert.equal(a.duplicateGroupId, b.duplicateGroupId);
  assert.equal(c.duplicateGroupId, null);
  // getById/search return the same enriched records, not the raw input.
  assert.equal(index.getById('a').duplicateGroupId, a.duplicateGroupId);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test test/songIndex.test.js`
Expected: FAIL — `nested.channel`/`root.channel` are `undefined`, not `'Sing King'`/`null`; `a.duplicateGroupId` is `undefined`, not truthy.

- [ ] **Step 3: Write the implementation**

In `src/songIndex.js`, add the require near the top (after the `titleSplit` require):

```js
const { groupDuplicates } = require('./duplicateDetection');
```

Add a helper right above `buildSongRecord` (after `makeId`):

```js
// The song's nearest containing folder under mediaDir — used as the
// "channel" label for duplicate-version detection (see
// docs/superpowers/specs/2026-09-15-duplicate-version-detection-design.md).
// A file directly in mediaDir's root (no subfolder) has no channel. Known
// limitation: a provider folder nested more than one level deep (e.g.
// "Sing King/2020/Song.mp4") resolves to "2020", not "Sing King" — not
// observed in this app's real library layout (flat, one folder per
// provider), not worth guarding against speculatively.
function resolveChannel(relativePath) {
  const dir = path.dirname(relativePath);
  return dir === '.' || dir === '' ? null : path.basename(dir);
}
```

In `buildSongRecord`'s returned object, add `channel: resolveChannel(relativePath),` right after the `artist` field:

```js
  return {
    id: makeId(relativePath),
    filePath,
    title: filenameGuess.title || probed.title,
    artist: filenameGuess.artist || probed.artist,
    channel: resolveChannel(relativePath),
    duration: probed.duration ?? null,
    hasThumbnail: probed.thumbnailStreamIndex != null || probed.videoStreamIndex != null,
    thumbnailStreamIndex: probed.thumbnailStreamIndex ?? null,
    videoStreamIndex: probed.videoStreamIndex ?? null,
    metadata: probed.metadata ?? {},
  };
```

Replace `SongIndex.setSongs()`:

```js
  setSongs(songs) {
    const groupIdBySongId = groupDuplicates(songs);
    this.#songs = songs.map((song) => ({ ...song, duplicateGroupId: groupIdBySongId.get(song.id) || null }));
    this.#fuse = new Fuse(this.#songs, { keys: ['title', 'artist'], threshold: 0.35 });
  }
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test test/songIndex.test.js`
Expected: PASS, all tests including the two new ones

- [ ] **Step 5: Run the full suite to check for regressions**

Run: `node --test`
Expected: PASS — no other test asserts an exact shape of a `buildSongRecord`/`setSongs` result that would break from the two new fields (existing songIndex tests use `assert.equal`/targeted field checks, not `assert.deepEqual` against the whole record — confirmed by reading the file before this task).

- [ ] **Step 6: Commit**

```bash
git add src/songIndex.js test/songIndex.test.js
git commit -m "feat: attach channel + duplicateGroupId to every song record"
```

---

### Task 3: Settings flag

**Files:**
- Modify: `src/settings.js:6-146` (`DEFAULTS`, `VALIDATORS`)
- Modify: `test/settings.test.js:5-27` (`DEFAULT_STATE`)
- Modify: `test/server.test.js:581-603` (`DEFAULT_SETTINGS`) — the documented exact-settings-state-assertion gotcha (see `docs/youtube-fallback.md`'s "Test-suite gotcha" note): an unupdated `assert.deepEqual` against the whole settings object throws mid-test, which can skip that test's `ws.close()` cleanup and hang `node --test`.

**Interfaces:**
- Produces: `settings.getState().duplicateVersionPicker` (boolean, default `true`). Consumed by Task 6 (frontend gating).

- [ ] **Step 1: Update the two test fixtures first (so Step 3 has a failing test to fix)**

In `test/settings.test.js`, add to `DEFAULT_STATE` (after `allowRemoveOwnSong: false,`):

```js
  allowRemoveOwnSong: false,
  duplicateVersionPicker: true,
```

In `test/server.test.js`, add to `DEFAULT_SETTINGS` (after `allowRemoveOwnSong: false,`):

```js
      allowRemoveOwnSong: false,
      duplicateVersionPicker: true,
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test test/settings.test.js`
Expected: FAIL — actual state is missing `duplicateVersionPicker`

- [ ] **Step 3: Write the implementation**

In `src/settings.js`, add to `DEFAULTS` (right after `confirmDuplicateQueueAdd: false,`):

```js
  // Cross-file "same song, different karaoke channel" duplicate grouping +
  // picker (see docs/superpowers/specs/2026-09-15-duplicate-version-detection-design.md)
  // — default ON since it's meant to help every guest by default; the escape
  // hatch is turning it off if the fuzzy-matching heuristic misfires on a
  // real library, unlike the opt-in-reveal flags elsewhere in this file.
  duplicateVersionPicker: true,
```

Add to `VALIDATORS` (right after `confirmDuplicateQueueAdd: (v) => typeof v === 'boolean',`):

```js
  duplicateVersionPicker: (v) => typeof v === 'boolean',
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test test/settings.test.js test/server.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/settings.js test/settings.test.js test/server.test.js
git commit -m "feat: add duplicateVersionPicker settings flag (default on)"
```

---

### Task 4: Backend — per-channel download subfolder + duplicates endpoint

**Files:**
- Modify: `src/server.js:328-344` (add new route after `/api/songs/:id/thumbnail`), `src/server.js:457-473` (download route body)
- Test: `test/server.test.js`

**Interfaces:**
- Consumes: `song.duplicateGroupId`/`song.channel` from Task 2, `sanitizeFilenameComponent` (already imported from `./youtube`).
- Produces: `GET /api/songs/:id/duplicates -> Array<SongRecord>` (every member of the song's duplicate group, including itself; `[]` if none or unknown id). `POST /api/youtube/download` now accepts an optional `channel` field in the body and writes into `karaoke_app-downloads/<sanitized channel or "YouTube">/`. Consumed by Task 6 (frontend).

- [ ] **Step 1: Write the failing tests**

Add to `test/server.test.js` (same imports/helpers as the existing YouTube-download tests already in that file):

```js
test('POST /api/youtube/download places the file under a sanitized per-channel subfolder', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-yt-channel-'));
  try {
    const { server, baseUrl } = await startServer({
      youtubeDeps: {
        mediaDir: dir,
        downloadYoutubeVideo: async (videoId, outPath) => {
          await fs.writeFile(outPath, 'fake video data');
          return true;
        },
        applyMetadataTags: async () => true,
        lookupRecording: async () => null,
        probe: async () => ({}),
      },
    });
    try {
      const res = await request(baseUrl, 'POST', '/api/youtube/download', {
        videoId: 'v', artist: 'a-ha', title: 'Take on Me', channel: 'Sing King',
      });
      assert.equal(res.status, 201);
      const files = await fs.readdir(path.join(dir, 'karaoke_app-downloads', 'Sing King'));
      assert.equal(files.length, 1);
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/youtube/download falls back to a "YouTube" subfolder when no channel is given', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-yt-nochannel-'));
  try {
    const { server, baseUrl } = await startServer({
      youtubeDeps: {
        mediaDir: dir,
        downloadYoutubeVideo: async (videoId, outPath) => {
          await fs.writeFile(outPath, 'fake video data');
          return true;
        },
        applyMetadataTags: async () => true,
        lookupRecording: async () => null,
        probe: async () => ({}),
      },
    });
    try {
      const res = await request(baseUrl, 'POST', '/api/youtube/download', { videoId: 'v', artist: 'a-ha', title: 'Take on Me' });
      assert.equal(res.status, 201);
      const files = await fs.readdir(path.join(dir, 'karaoke_app-downloads', 'YouTube'));
      assert.equal(files.length, 1);
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("GET /api/songs/:id/duplicates returns every member of the song's duplicate group, empty when it has none or the id is unknown", async () => {
  const queue = new Queue();
  const songIndex = new SongIndex();
  songIndex.setSongs([
    { id: 'a', title: "Don't Stop Believin'", artist: 'Journey', hasThumbnail: false },
    { id: 'b', title: 'Journey', artist: "Don't Stop Believin", hasThumbnail: false },
    { id: 'c', title: 'Dancing Queen', artist: 'ABBA', hasThumbnail: false },
  ]);
  const { server, baseUrl } = await startServer({ queue, songIndex });
  try {
    const dupRes = await request(baseUrl, 'GET', '/api/songs/a/duplicates');
    assert.equal(dupRes.status, 200);
    assert.deepEqual(dupRes.json().map((s) => s.id).sort(), ['a', 'b']);

    assert.deepEqual((await request(baseUrl, 'GET', '/api/songs/c/duplicates')).json(), []);
    assert.deepEqual((await request(baseUrl, 'GET', '/api/songs/does-not-exist/duplicates')).json(), []);
  } finally {
    closeServer(server);
  }
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test test/server.test.js`
Expected: FAIL — the channel-subfolder tests find no `Sing King`/`YouTube` directory (file lands directly in `karaoke_app-downloads/`); the duplicates-endpoint test 404s (route doesn't exist yet).

- [ ] **Step 3: Write the implementation**

In `src/server.js`, add the new route right after the existing `/api/songs/:id/thumbnail` route (after its closing `}));`, before the `POST /api/library/rescan` route):

```js
  // Sibling members of a song's duplicate group (see src/duplicateDetection.js
  // + src/songIndex.js's SongIndex.setSongs) for the frontend's version
  // picker — includes the song itself so the frontend can render the whole
  // group directly from one response. Empty array when the song has no
  // group (nothing to pick between) or doesn't exist.
  app.get('/api/songs/:id/duplicates', (req, res) => {
    const song = songIndex.getById(req.params.id);
    if (!song?.duplicateGroupId) return res.json([]);
    res.json(songIndex.getAll().filter((s) => s.duplicateGroupId === song.duplicateGroupId));
  });
```

In the `POST /api/youtube/download` handler, change the body destructure:

```js
    const { videoId, artist, title, channel, addedBy, avatar, deviceId } = req.body || {};
```

And change the download-path construction:

```js
      const effectiveMediaDir = await resolveDownloadsRootImpl(mediaDir);
      const downloadsDir = getDownloadsDir(effectiveMediaDir);
      // Nested one level by channel (sanitized the same way artist/title
      // are) so "channel = nearest containing folder" (src/songIndex.js's
      // resolveChannel) is one rule for every file, scanned or downloaded —
      // see docs/superpowers/specs/2026-09-15-duplicate-version-detection-design.md.
      // Falls back to a generic "YouTube" bucket when no channel was sent
      // (e.g. an older/API-only caller).
      const channelFolder = sanitizeFilenameComponent(channel || '') || 'YouTube';
      const downloadDir = path.join(downloadsDir, channelFolder);
      await fs.mkdir(downloadDir, { recursive: true });
      const filename = `${sanitizeFilenameComponent(artist)} - ${sanitizeFilenameComponent(title)}.mp4`;
      const outPath = path.join(downloadDir, filename);
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test test/server.test.js`
Expected: PASS

- [ ] **Step 5: Run the full suite to check for regressions**

Run: `node --test`
Expected: PASS — in particular the existing `POST /api/youtube/download falls back to a local downloads dir when mediaDir is unset` test (`test/server.test.js:976`) still passes: it only asserts `fs.readdir(path.join(dir, 'karaoke_app-downloads'))` has 1 entry, which is still true (that one entry is now the `YouTube` subfolder instead of the file itself — the assertion doesn't check the entry's name or type, only the count).

- [ ] **Step 6: Commit**

```bash
git add src/server.js test/server.test.js
git commit -m "feat: per-channel download subfolder + GET /api/songs/:id/duplicates"
```

---

### Task 5: Frontend pure helper (collapseDuplicatesForDisplay)

**Files:**
- Modify: `public/app.js` (add helper in the "Pure helpers" section before line 141's `if (typeof document === 'undefined')`, add to its `module.exports`)
- Test: `test/app.test.js`

**Interfaces:**
- Produces: `collapseDuplicatesForDisplay(songs: Array<SongRecord>, enabled: boolean) -> Array<SongRecord>`. Consumed by Task 6 (`renderSearchResults`/`renderRecoSection`).

- [ ] **Step 1: Write the failing test**

Add to `test/app.test.js`, and add `collapseDuplicatesForDisplay` to the existing `require('../public/app.js')` destructure at the top of the file:

```js
test('collapseDuplicatesForDisplay keeps one representative per duplicate group, in order, and is a no-op when disabled', () => {
  const songs = [
    { id: 'a', duplicateGroupId: 'dup-0' },
    { id: 'b', duplicateGroupId: null },
    { id: 'c', duplicateGroupId: 'dup-0' },
    { id: 'd', duplicateGroupId: 'dup-1' },
  ];
  assert.deepEqual(collapseDuplicatesForDisplay(songs, true).map((s) => s.id), ['a', 'b', 'd']);
  assert.deepEqual(collapseDuplicatesForDisplay(songs, false).map((s) => s.id), ['a', 'b', 'c', 'd']);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `node --test test/app.test.js`
Expected: FAIL — `collapseDuplicatesForDisplay is not a function`

- [ ] **Step 3: Write the implementation**

In `public/app.js`, add right after `findMatchingSong` (still inside the "Pure helpers" section, before `formatDuration`):

```js
  // ---- Duplicate-version collapsing (search results only show one card per
  // group of confident duplicates — see src/duplicateDetection.js and
  // docs/superpowers/specs/2026-09-15-duplicate-version-detection-design.md)

  // Collapses songs sharing a non-null duplicateGroupId down to one
  // representative per group (whichever one appears first — the list is
  // already relevance-ordered by Fuse.js server-side), preserving the
  // relative order of every other song. A no-op when `enabled` is false, so
  // the setting being off means search behaves exactly as it did before this
  // feature existed.
  function collapseDuplicatesForDisplay(songs, enabled) {
    if (!enabled) return songs;
    const seenGroupIds = new Set();
    const result = [];
    for (const song of songs) {
      if (!song.duplicateGroupId) {
        result.push(song);
        continue;
      }
      if (seenGroupIds.has(song.duplicateGroupId)) continue;
      seenGroupIds.add(song.duplicateGroupId);
      result.push(song);
    }
    return result;
  }
```

Add `collapseDuplicatesForDisplay,` to the `module.exports` object in the `if (typeof document === 'undefined')` block (after `findMatchingSong,`).

- [ ] **Step 4: Run the test to verify it passes**

Run: `node --test test/app.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add public/app.js test/app.test.js
git commit -m "feat: collapseDuplicatesForDisplay helper for search/recommendation lists"
```

---

### Task 6: Frontend UI — badge, picker modal, settings row, i18n, CSS

**Files:**
- Modify: `public/app.js` (DOM logic — no automated test; this repo's frontend testing only covers the pure helpers under `node --test`, see Task 5 and `test/app.test.js`'s own header comment)
- Modify: `public/index.html` (new modal markup, new settings checkbox row)
- Modify: `public/i18n.js` (new keys, all 3 locales: en/de/ru)
- Modify: `public/styles.css` (badge + picker-list styling)

**Interfaces:**
- Consumes: `collapseDuplicatesForDisplay` (Task 5), `GET /api/songs/:id/duplicates` (Task 4), `state.settings.duplicateVersionPicker` (Task 3), `song.duplicateGroupId`/`song.channel` (Task 2), `result.channel` (already present on every YouTube search result — `src/youtube.js`'s `parseSearchLine`, already threaded to the frontend).

- [ ] **Step 1: `public/index.html` — new settings checkbox row**

Insert right after the existing `confirm-duplicate-queue-add-checkbox` row (find the block below and add the new `<label>` immediately after its closing `</label>`, still inside the same `.settings-group`):

```html
        <label class="switch-row">
          <span data-i18n="settings.confirmDuplicateQueueAdd">Ask before re-adding an already-queued song</span>
          <input type="checkbox" id="confirm-duplicate-queue-add-checkbox" />
        </label>
        <label class="switch-row">
          <span data-i18n="settings.duplicateVersionPicker">Group duplicate rips, let guests pick a version</span>
          <input type="checkbox" id="duplicate-version-picker-checkbox" />
        </label>
```

- [ ] **Step 2: `public/index.html` — new picker modal**

Insert right after the `youtube-confirm-modal`'s closing `</div>` (the one that closes the whole `<div id="youtube-confirm-modal" ...>` block), before the `confirm-modal` block:

```html
  <!-- Duplicate-version picker (docs/superpowers/specs/2026-09-15-duplicate-version-detection-design.md)
       — shown instead of instantly queueing when a search result has other
       confident duplicates elsewhere in the library (same song, different
       karaoke channel rip). See openDuplicatePickerModal() in app.js. -->
  <div id="duplicate-picker-modal" class="modal-overlay" hidden>
    <div class="modal">
      <h2 data-i18n="duplicatePicker.title">Pick a version</h2>
      <ul id="duplicate-picker-list" class="song-list"></ul>
      <div class="modal-actions">
        <button type="button" id="duplicate-picker-cancel" class="modal-button secondary" data-i18n="admin.cancel">Cancel</button>
      </div>
    </div>
  </div>
```

- [ ] **Step 3: `public/i18n.js` — new keys, all 3 locales**

English block: right after `'search.empty.noResults': 'No songs found.',` add:

```js
      'search.multipleVersions': 'Multiple versions',
      'duplicatePicker.title': 'Pick a version',
```

right after `'settings.confirmDuplicateQueueAdd': 'Ask before re-adding an already-queued song',` add:

```js
      'settings.duplicateVersionPicker': 'Group duplicate rips, let guests pick a version',
```

German block: right after `'search.empty.noResults': 'Keine Songs gefunden.',` add:

```js
      'search.multipleVersions': 'Mehrere Versionen',
      'duplicatePicker.title': 'Version wählen',
```

right after `'settings.confirmDuplicateQueueAdd': 'Vor erneutem Hinzufügen eines bereits gewarteten Songs nachfragen',` add:

```js
      'settings.duplicateVersionPicker': 'Doppelte Rips gruppieren, Gäste wählen lassen',
```

Russian block: right after `'search.empty.noResults': 'Песни не найдены.',` add:

```js
      'search.multipleVersions': 'Несколько версий',
      'duplicatePicker.title': 'Выберите версию',
```

right after `'settings.confirmDuplicateQueueAdd': 'Спрашивать перед повторным добавлением уже добавленной песни',` add:

```js
      'settings.duplicateVersionPicker': 'Группировать дубликаты, дать гостям выбрать версию',
```

- [ ] **Step 4: `public/styles.css` — badge + picker-list styling**

Insert right before the existing `.modal-error {` rule:

```css
/* "Multiple versions" badge (search results) + the duplicate-picker modal's
   own candidate list — see docs/superpowers/specs/2026-09-15-duplicate-version-detection-design.md. */
.version-badge {
  display: inline-block;
  margin-top: 0.15rem;
  font-size: 0.7rem;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  padding: 0.1rem 0.5rem;
  border-radius: 999px;
}

#duplicate-picker-list {
  max-height: 50vh;
  overflow-y: auto;
}
```

- [ ] **Step 5: `public/app.js` — state defaults + settings-checkbox map**

Add to the `state.settings` initial object (right after `confirmDuplicateQueueAdd: false,`):

```js
      duplicateVersionPicker: true,
```

Add to `SETTINGS_CHECKBOXES` (right after `'confirm-duplicate-queue-add-checkbox': 'confirmDuplicateQueueAdd',`):

```js
    'duplicate-version-picker-checkbox': 'duplicateVersionPicker',
```

- [ ] **Step 6: `public/app.js` — badge + data attribute in `songItemHtml`**

Replace the whole function:

```js
  function songItemHtml(song) {
    // Only surfaced when the setting is on — duplicateGroupId is always
    // present on the song record itself (src/songIndex.js), the setting
    // just gates whether the frontend acts on it (see
    // docs/superpowers/specs/2026-09-15-duplicate-version-detection-design.md).
    const duplicateGroupId = state.settings.duplicateVersionPicker ? song.duplicateGroupId : null;
    const duplicateAttr = duplicateGroupId ? ` data-duplicate-group-id="${escapeHtml(duplicateGroupId)}"` : '';
    const duplicateBadge = duplicateGroupId ? `<span class="version-badge">${escapeHtml(t('search.multipleVersions'))}</span>` : '';
    return `
      <li class="song-item" data-id="${escapeHtml(song.id)}"${duplicateAttr}>
        ${songThumbHtml(song)}
        <div class="song-info">
          <div class="song-title">${escapeHtml(song.title)}</div>
          <div class="song-artist">${escapeHtml(song.artist || '')}</div>
          ${duplicateBadge}
        </div>
        <button type="button" class="song-action add" data-add="${escapeHtml(song.id)}" aria-label="${escapeHtml(t('action.addToQueue'))}">${ICONS.add}</button>
      </li>`;
  }
```

- [ ] **Step 7: `public/app.js` — intercept add-to-queue for a duplicate-group row**

Replace `attachAddToQueueHandler`:

```js
  function attachAddToQueueHandler(containerId) {
    document.getElementById(containerId).addEventListener('click', async (e) => {
      const li = e.target?.closest?.('.song-item');
      const songId = li?.dataset?.id;
      if (!songId) return;
      // A collapsed duplicate-group representative opens the version picker
      // instead of queueing directly (see openDuplicatePickerModal below) —
      // the actual add-to-queue happens once a specific version is chosen.
      const duplicateGroupId = li.dataset.duplicateGroupId;
      if (duplicateGroupId) {
        openDuplicatePickerModal(songId);
        return;
      }
      const btn = li.querySelector('[data-add]');
      if (btn?.dataset?.flashing) return; // already mid-confirmation, ignore extra taps
      try {
        const added = await queueSong(songId);
        if (!added) return; // user declined the "already queued" confirm
        showToast(t('toast.addedToQueue'));
        flashAdded(btn);
      } catch (err) {
        showToast(err.message);
      }
    });
  }
```

- [ ] **Step 8: `public/app.js` — collapse in `renderSearchResults` and `renderRecoSection`**

In `renderSearchResults`, replace the line `list.innerHTML = songs.map(songItemHtml).join('');` with:

```js
    list.innerHTML = collapseDuplicatesForDisplay(songs, state.settings.duplicateVersionPicker).map(songItemHtml).join('');
```

Replace `renderRecoSection`:

```js
  function renderRecoSection(key, songs) {
    const section = document.getElementById(`reco-${key}`);
    const list = document.getElementById(`reco-${key}-list`);
    section.hidden = songs.length === 0;
    list.innerHTML = collapseDuplicatesForDisplay(songs, state.settings.duplicateVersionPicker).map(songItemHtml).join('');
  }
```

- [ ] **Step 9: `public/app.js` — the picker modal itself**

Insert right after `flashAdded`'s closing `}` (before the `// ---- YouTube download fallback ----` comment):

```js
  // ---- Duplicate-version picker (docs/superpowers/specs/2026-09-15-duplicate-version-detection-design.md) ----

  // Fetches the full duplicate group for `songId` and renders it as a
  // pickable list; tapping a candidate queues that specific version. Falls
  // back to just the tapped song if the group lookup fails or comes back
  // empty (shouldn't normally happen — a row only gets here because it
  // already carried a duplicateGroupId — but the modal must still resolve to
  // something choosable either way).
  async function openDuplicatePickerModal(songId) {
    const modal = document.getElementById('duplicate-picker-modal');
    const list = document.getElementById('duplicate-picker-list');
    list.innerHTML = '';
    modal.hidden = false;
    let candidates;
    try {
      candidates = await api('GET', `/api/songs/${encodeURIComponent(songId)}/duplicates`);
    } catch (err) {
      showToast(err.message);
      candidates = [];
    }
    if (!candidates.length) candidates = state.lastSongs.filter((s) => s.id === songId);
    list.innerHTML = candidates
      .map(
        (candidate) => `
      <li class="song-item duplicate-picker-item" data-id="${escapeHtml(candidate.id)}">
        ${songThumbHtml(candidate)}
        <div class="song-info">
          <div class="song-title">${escapeHtml(candidate.title)}</div>
          <div class="song-artist">${escapeHtml(candidate.channel || candidate.artist || '')}</div>
        </div>
      </li>`,
      )
      .join('');
  }

  function initDuplicatePicker() {
    const modal = document.getElementById('duplicate-picker-modal');
    document.getElementById('duplicate-picker-cancel').addEventListener('click', () => {
      modal.hidden = true;
    });
    document.getElementById('duplicate-picker-list').addEventListener('click', async (e) => {
      const li = e.target?.closest?.('.duplicate-picker-item');
      const songId = li?.dataset?.id;
      if (!songId) return;
      try {
        const added = await queueSong(songId);
        if (!added) return;
        modal.hidden = true;
        showToast(t('toast.addedToQueue'));
      } catch (err) {
        showToast(err.message);
      }
    });
  }
```

- [ ] **Step 10: `public/app.js` — wire init + thread `channel` through the download request**

In the `DOMContentLoaded` handler, add `initDuplicatePicker();` right after `initSearch();`.

In `openYoutubeConfirmModal`'s inner `download()` function, add `channel: result.channel || null,` to the `POST /api/youtube/download` body (right after `title,`):

```js
        const profile = loadAccountProfile();
        await api('POST', '/api/youtube/download', {
          videoId: result.videoId,
          artist,
          title,
          channel: result.channel || null,
          addedBy: profile.name || null,
          avatar: profile.avatar,
          deviceId: getDeviceId(),
        });
```

- [ ] **Step 11: Run the full automated suite (regression check for everything touched so far)**

Run: `node --test`
Expected: PASS

- [ ] **Step 12: Manual verification (no DOM test harness in this repo — see `test/app.test.js`'s own header comment)**

Use the **run** skill to launch the app against a small local test media folder containing at least two files that are the same song with swapped artist/title in their filenames (e.g. `TestChannelA/Journey - Dont Stop Believin.mp4` and `TestChannelB/Dont Stop Believin - Journey.mp4`, both fake/empty files are fine for this UI check). Confirm in a real browser:
- The search result for that song shows one card with a "Multiple versions" badge, not two separate cards.
- Tapping it opens the picker modal listing both candidates with their channel names (`TestChannelA`/`TestChannelB`).
- Picking one adds that specific song id to the queue and closes the modal.
- Cancel closes the modal with no queue change.
- Turning the new "Group duplicate rips, let guests pick a version" admin setting off makes the two files show as two separate, un-badged search results again (exactly today's behavior).

- [ ] **Step 13: Commit**

```bash
git add public/app.js public/index.html public/i18n.js public/styles.css
git commit -m "feat: duplicate-version picker UI (badge, modal, settings toggle)"
```

---

### Task 7: Docs

**Files:**
- Modify: `docs/youtube-fallback.md` (new section)
- Modify: `CLAUDE.md` (one new bullet, per this repo's own documentation convention)

**Interfaces:** None — documentation only.

- [ ] **Step 1: Append a new section to `docs/youtube-fallback.md`**

Add at the end of the file:

```markdown
## Duplicate-version detection + picker (2026-09-15)

Full design: `docs/superpowers/specs/2026-09-15-duplicate-version-detection-design.md`.
Distinct from the "Duplicate detection" section above (that one is exact-match, this one is
fuzzy cross-file grouping of different rips of the same song). `src/duplicateDetection.js`
groups songs via order-independent Jaccard token overlap on `artist + title` (handles the
artist/title-swap issue above by construction — order doesn't matter). Duration is
deliberately not a correctness gate (channel intro/outro bumpers vary rip-to-rip).
`SongIndex.setSongs()` attaches the result as `duplicateGroupId` on every song record.
`channel` (`src/songIndex.js`'s `resolveChannel`) is always the song's nearest containing
folder — including for YouTube downloads, which now land in
`karaoke_app-downloads/<channel>/` instead of flat, so the same rule covers every file with
no new tag or persisted store. Gated end-to-end by `settings.duplicateVersionPicker`
(default on).
```

- [ ] **Step 2: Add one bullet to `CLAUDE.md`'s Architecture section**

In the "YouTube download fallback" bullet's paragraph, add a trailing sentence (or a new
short bullet immediately after it, matching the existing bullet style):

```markdown
- **Duplicate-version detection** (`src/duplicateDetection.js`): fuzzy cross-file grouping of
  different rips of the same song (distinct from the exact-match dedup above), surfaced as a
  version-picker popup in search. Gated by `duplicateVersionPicker` (default on). Full
  detail: `docs/youtube-fallback.md`.
```

- [ ] **Step 3: Commit**

```bash
git add docs/youtube-fallback.md CLAUDE.md
git commit -m "docs: document duplicate-version detection + picker"
```
