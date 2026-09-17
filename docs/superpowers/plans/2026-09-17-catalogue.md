# Catalogue Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A full-page, admin-gated artist catalogue (A-Z / А-Я index with a pinned artist search bar → per-artist song page) opened from a book-icon header button.

**Architecture:** A new pure module `src/artistCatalog.js` builds the artist index once per `SongIndex.setSongs()` (boot + every rescan). Two public read-only routes expose it. The frontend adds a fixed overlay with two views (index / artist page), reusing the existing `songItemHtml` row renderer and `attachAddToQueueHandler` click handling for songs.

**Tech Stack:** Node/Express 4, `node --test`, vanilla JS frontend (no bundler), existing `src/transliterate.js`.

**Spec:** `docs/superpowers/specs/2026-09-17-catalogue-design.md`

## Global Constraints

- Setting name `catalogueEnabled`, boolean, **default `false`**; must be in `DEFAULTS` + `VALIDATORS` (it auto-joins `MODE_SETTINGS_KEYS`, since `src/modes.js` derives that list from `DEFAULTS`).
- Artist keys are namespaced: real artists `artist:<merge key>`, no artist `special:unknown`, compilations `special:compilations:<channel>`.
- Routes are public and not gated server-side: `GET /api/artists`, `GET /api/artists/:key/songs` (404 `{ error: 'not found' }` for an unknown key).
- Never run `npm start` / `node src/server.js` / `launch.bat` (spawns a real fullscreen mpv). Manual frontend checks use a throwaway script that calls `createApp` directly (Task 7).
- Don't give a CSS class an explicit `display` if it's also toggled via DOM `hidden`, unless a matching `[hidden] { display: none; }` rule is added, as this codebase already does (`.song-list[hidden]`, `.np-fs[hidden]`).
- Song-row thumbnails stay eager: no `loading="lazy"`, no IntersectionObserver.
- Every new i18n key must exist in all of `en`, `de`, `ru` (`test/i18n.test.js` enforces key-set parity).
- Running the full suite: `npm test -- --test-timeout=30000`. If backgrounded, redirect to a file (`> out.log 2>&1`) and never pipe through `tail`.
- Commits end with:
  ```
  Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_01EqTayESPpr2thmef1m6bhL
  ```

## File Map

| File | Change |
|---|---|
| `src/songIndex.js` | `buildSongRecord` adds `isCompilation`; `SongIndex` builds and stores the catalogue, adds `getArtists()` / `getArtistSongs(key)` |
| `src/artistCatalog.js` | **new**: pure grouping logic |
| `src/server.js` | two routes |
| `src/settings.js` | `catalogueEnabled` |
| `config.example.json` | `catalogueEnabled: false` in `defaultSettings` |
| `public/app.js` | pure helpers `artistLabel` / `filterArtists` (exported); `api()` error carries `status`; catalogue UI controller; settings checkbox map |
| `public/index.html` | header button, overlay markup, admin toggle row |
| `public/styles.css` | catalogue styles, `.toast` z-index, `#catalogue-search` joins the `#search-input` rules |
| `public/i18n.js` | new keys ×3 locales |
| `test/artistCatalog.test.js` | **new** |
| `test/songIndex.test.js`, `test/server.test.js`, `test/settings.test.js`, `test/app.test.js` | extended |
| `CLAUDE.md` | architecture entry, Next-up update |

---

### Task 1: `isCompilation` flag on song records

**Files:**
- Modify: `src/songIndex.js` (`buildSongRecord`, ~lines 206-257)
- Test: `test/songIndex.test.js`

**Interfaces:**
- Produces: every song record from `buildSongRecord` has `isCompilation: boolean` (true only for the over-threshold compilation branch). Task 2 relies on it, together with the existing `song.channel`.

- [ ] **Step 1: Write the failing test**

In `test/songIndex.test.js`, directly after the existing test `'channel parser rules turn over-threshold files into compilations, or drop them when excluded'`, add:

```js
test('buildSongRecord flags compilations with isCompilation, everything else false', async () => {
  const hour = async () => ({ artist: 'Musisi Karaoke', duration: 70.5 * 60 });
  const song = async () => ({ artist: 'Musisi Karaoke', duration: 240 });
  const compilation = await buildSongRecord('/media', '/media/MusisiKaraoke/TOP 5 Adele Songs (Karaoke Songs With Lyrics).mkv', hour, MUSISI_RULES);
  assert.equal(compilation.isCompilation, true);
  const regular = await buildSongRecord('/media', '/media/MusisiKaraoke/Hello - Adele (Karaoke Songs With Lyrics - Higher Key).mkv', song, MUSISI_RULES);
  assert.equal(regular.isCompilation, false);
  const noRules = await buildSongRecord('/media', '/media/Queen - Bohemian Rhapsody.mp4', async () => ({ duration: 240 }));
  assert.equal(noRules.isCompilation, false);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `node --test --test-name-pattern="isCompilation" test/songIndex.test.js`
Expected: FAIL (`undefined !== true`).

- [ ] **Step 3: Implement**

In `buildSongRecord`, change `let filenameGuess;` to:

```js
  let filenameGuess;
  let isCompilation = false;
```

In the compilation branch, directly after `if (rules.compilationsIncluded === false) return null;`, add:

```js
    isCompilation = true;
```

In the returned record, directly after `channel,`, add:

```js
    // Explicit flag rather than matching the `Channel: X` artist string — the
    // artist catalogue (src/artistCatalog.js) and the planned search filters
    // key off this.
    isCompilation,
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test test/songIndex.test.js`
Expected: all PASS.

- [ ] **Step 5: Commit**

```bash
git add src/songIndex.js test/songIndex.test.js
git commit -m "feat: isCompilation flag on song records"
```

---

### Task 2: `src/artistCatalog.js`: pure artist grouping

**Files:**
- Create: `src/artistCatalog.js`
- Test: `test/artistCatalog.test.js`

**Interfaces:**
- Consumes: song objects `{ id, title, artist, channel?, isCompilation? }` (Task 1); `cyrillicToLatin(text)` from `src/transliterate.js`.
- Produces:
  - `buildArtistCatalog(songs) → { artists: ArtistEntry[], songsByKey: Map<string, Song[]> }`
  - `ArtistEntry = { key: string, name: string|null, count: number, section: string, special: null|'unknown'|'compilations', nameTranslit?: string }`. `name` is `null` only for `special: 'unknown'`; for compilations it is the channel name. `nameTranslit` is present only when non-null and different from `name`.
  - `artists` is already in display order. Each `songsByKey` array holds the original song objects (not copies), sorted by title.
  - Also exported for tests: `splitFeatured(artist) → string[]`, `mergeKey(name) → string`, `sectionFor(name) → string`.

- [ ] **Step 1: Write the failing tests**

Create `test/artistCatalog.test.js`:

```js
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildArtistCatalog, splitFeatured, mergeKey, sectionFor } = require('../src/artistCatalog');
const { cyrillicToLatin } = require('../src/transliterate');

let nextId = 0;
function song(artist, title, extra = {}) {
  nextId += 1;
  return { id: `s${nextId}`, artist, title: title ?? `Song ${nextId}`, ...extra };
}

function titlesFor(catalog, key) {
  return (catalog.songsByKey.get(key) || []).map((s) => s.title);
}

test('splitFeatured splits on ft./feat./featuring (incl. inside parentheses) only', () => {
  assert.deepEqual(splitFeatured('Taylor Swift feat. Brendon Urie'), ['Taylor Swift', 'Brendon Urie']);
  assert.deepEqual(splitFeatured('Ed Sheeran ft. 50 Cent & Eminem'), ['Ed Sheeran', '50 Cent & Eminem']);
  assert.deepEqual(splitFeatured('Ленинград ft. Глюк’oZa (ft. ST)'), ['Ленинград', 'Глюк’oZa', 'ST']);
  assert.deepEqual(splitFeatured('Artist (Featuring Other)'), ['Artist', 'Other']);
  assert.deepEqual(splitFeatured('Daft Punk'), ['Daft Punk']);
  assert.deepEqual(splitFeatured('Simon & Garfunkel'), ['Simon & Garfunkel']);
});

test('mergeKey folds case, whitespace, NFKC and ё', () => {
  assert.equal(mergeKey('  Billie   EIlish '), 'billie eilish');
  assert.equal(mergeKey('ЕГОР КРИД'), 'егор крид');
  assert.equal(mergeKey('Ёлка'), 'елка');
  assert.equal(mergeKey('ＡＢＢＡ'), 'abba');
});

test('featured artists are credited under every artist', () => {
  const catalog = buildArtistCatalog([
    song('Taylor Swift', 'Love Story'),
    song('Taylor Swift feat. Brendon Urie', 'ME!'),
  ]);
  assert.deepEqual(titlesFor(catalog, 'artist:taylor swift'), ['Love Story', 'ME!']);
  assert.deepEqual(titlesFor(catalog, 'artist:brendon urie'), ['ME!']);
});

test('joiners split only when every piece is a known standalone artist', () => {
  const catalog = buildArtistCatalog([
    song('Ed Sheeran', 'Perfect'),
    song('Justin Bieber', 'Sorry'),
    song('Taylor Swift', 'Love Story'),
    song('50 Cent', 'In Da Club'),
    song('Eminem', 'Lose Yourself'),
    song('Ed Sheeran & Justin Bieber', "I Don't Care"),
    song('Taylor Swift and Ed Sheeran', 'Run'),
    song('Ed Sheeran ft. 50 Cent & Eminem', 'Remember The Name'),
    song('Simon & Garfunkel', 'The Boxer'),
    song('Время и Стекло', 'Имя 505'),
    song('Элджей', 'Минимал'),
    song('Элджей & FEDUK', 'Розовое вино'),
  ]);
  assert.ok(titlesFor(catalog, 'artist:ed sheeran').includes("I Don't Care"));
  assert.ok(titlesFor(catalog, 'artist:justin bieber').includes("I Don't Care"));
  assert.ok(titlesFor(catalog, 'artist:taylor swift').includes('Run'));
  assert.ok(titlesFor(catalog, 'artist:ed sheeran').includes('Run'));
  assert.ok(titlesFor(catalog, 'artist:50 cent').includes('Remember The Name'));
  assert.ok(titlesFor(catalog, 'artist:eminem').includes('Remember The Name'));
  assert.ok(!catalog.songsByKey.has('artist:ed sheeran & justin bieber'));
  assert.deepEqual(titlesFor(catalog, 'artist:simon & garfunkel'), ['The Boxer']);
  assert.deepEqual(titlesFor(catalog, 'artist:время и стекло'), ['Имя 505']);
  assert.deepEqual(titlesFor(catalog, 'artist:элджей & feduk'), ['Розовое вино']);
  assert.deepEqual(titlesFor(catalog, 'artist:элджей'), ['Минимал']);
});

test('spelling variants merge; display name is the most frequent, non-all-caps on a tie', () => {
  const catalog = buildArtistCatalog([
    song('ЕГОР КРИД', 'A'),
    song('Егор Крид', 'B'),
    song('Billie Eilish', 'C'),
    song('Billie EIlish', 'D'),
    song('Billie Eilish', 'E'),
  ]);
  const byKey = Object.fromEntries(catalog.artists.map((a) => [a.key, a]));
  assert.equal(byKey['artist:егор крид'].name, 'Егор Крид');
  assert.equal(byKey['artist:егор крид'].count, 2);
  assert.equal(byKey['artist:billie eilish'].name, 'Billie Eilish');
  assert.equal(byKey['artist:billie eilish'].count, 3);
});

test('a song crediting the same artist twice is counted once', () => {
  const catalog = buildArtistCatalog([song('Taylor Swift feat. Taylor Swift', 'X')]);
  assert.equal(catalog.artists.length, 1);
  assert.equal(catalog.artists[0].count, 1);
});

test('unknown-artist and compilation entries are namespaced and sorted last', () => {
  const catalog = buildArtistCatalog([
    song('Queen', 'We Will Rock You'),
    song('50 Cent', 'In Da Club'),
    song(null, 'mystery_rip'),
    song('', 'another_rip'),
    song('Channel: Sing King', 'Compilation: Best Of', { isCompilation: true, channel: 'Sing King' }),
    song('Channel: MusisiKaraoke', 'Compilation: TOP 5', { isCompilation: true, channel: 'MusisiKaraoke' }),
  ]);
  assert.deepEqual(catalog.artists.map((a) => a.key), [
    'artist:queen',
    'artist:50 cent',
    'special:unknown',
    'special:compilations:MusisiKaraoke',
    'special:compilations:Sing King',
  ]);
  assert.deepEqual(catalog.artists[2], { key: 'special:unknown', name: null, count: 2, section: '#', special: 'unknown' });
  assert.deepEqual(catalog.artists[3], { key: 'special:compilations:MusisiKaraoke', name: 'MusisiKaraoke', count: 1, section: '#', special: 'compilations' });
  assert.ok(!catalog.songsByKey.has('artist:channel: musisikaraoke'));
});

test('sectionFor: Latin letters (accents folded), Cyrillic letters (Ё→Е, Й kept), else #', () => {
  assert.equal(sectionFor('queen'), 'Q');
  assert.equal(sectionFor('Évora'), 'E');
  assert.equal(sectionFor('Ёлка'), 'Е');
  assert.equal(sectionFor('Йорш'), 'Й');
  assert.equal(sectionFor('би-2'), 'Б');
  assert.equal(sectionFor('50 Cent'), '#');
  assert.equal(sectionFor('$uicideboy$'), '#');
});

test('artists are ordered A-Z, then А-Я, then #; songs by title; entry shape', () => {
  const catalog = buildArtistCatalog([
    song('Zedd', 'Clarity'),
    song('Ария', 'Беспечный ангел'),
    song('5ive', 'Keep On Movin'),
    song('Ёлка', 'Прованс'),
    song('Би-2', 'Полковнику никто не пишет'),
    song('ABBA', 'Waterloo'),
    song('Queen', 'We Will Rock You'),
    song('Queen', 'Bohemian Rhapsody'),
  ]);
  assert.deepEqual(catalog.artists.map((a) => a.name), ['ABBA', 'Queen', 'Zedd', 'Ария', 'Би-2', 'Ёлка', '5ive']);
  assert.deepEqual(titlesFor(catalog, 'artist:queen'), ['Bohemian Rhapsody', 'We Will Rock You']);
  const queen = catalog.artists.find((a) => a.key === 'artist:queen');
  assert.deepEqual(queen, { key: 'artist:queen', name: 'Queen', count: 2, section: 'Q', special: null });
  const aria = catalog.artists.find((a) => a.key === 'artist:ария');
  assert.equal(aria.nameTranslit, cyrillicToLatin('Ария'));
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test test/artistCatalog.test.js`
Expected: FAIL with `Cannot find module '../src/artistCatalog'`.

- [ ] **Step 3: Implement**

Create `src/artistCatalog.js`:

```js
const { cyrillicToLatin } = require('./transliterate');

// Artist catalogue index (docs/superpowers/specs/2026-09-17-catalogue-design.md).
// Pure: built once per SongIndex.setSongs() — boot and every rescan — never
// per request.

// "ft." / "feat." / "featuring", preceded by whitespace or an opening
// parenthesis. Needs that leading separator rather than \b, which is
// ASCII-only in JS and wouldn't guard Cyrillic neighbors.
const FEATURED_SPLIT = /(?:\s+|\s*\()(?:feat\.?|ft\.?|featuring)\s+/iu;
// Joiners that may or may not separate two artists — "Ed Sheeran & Justin
// Bieber" vs "Simon & Garfunkel". Only applied when every piece is a known
// standalone artist (see creditNames).
const JOINER_SPLIT = /\s*[,&]\s*|\s+(?:and|и|x)\s+/iu;

function cleanPart(text) {
  return text.replace(/^[\s(]+|[\s)]+$/gu, '').replace(/\s+/gu, ' ');
}

function splitFeatured(artist) {
  return artist.split(FEATURED_SPLIT).map(cleanPart).filter(Boolean);
}

function mergeKey(name) {
  return name.normalize('NFKC').toLowerCase().replace(/ё/gu, 'е').replace(/\s+/gu, ' ').trim();
}

function creditNames(artist, knownKeys) {
  const names = [];
  for (const segment of splitFeatured(artist)) {
    const pieces = segment.split(JOINER_SPLIT).map(cleanPart).filter(Boolean);
    const splittable = pieces.length > 1 && pieces.every((piece) => knownKeys.has(mergeKey(piece)));
    names.push(...(splittable ? pieces : [segment]));
  }
  return names;
}

function isAllCaps(text) {
  return text === text.toUpperCase() && text !== text.toLowerCase();
}

// Most frequent spelling wins; on a tie a non-all-caps spelling beats an
// all-caps one; otherwise first seen (Map iteration = insertion order).
function pickDisplayName(spellings) {
  let best = null;
  let bestCount = -1;
  for (const [name, count] of spellings) {
    if (count > bestCount || (count === bestCount && isAllCaps(best) && !isAllCaps(name))) {
      best = name;
      bestCount = count;
    }
  }
  return best;
}

function sectionFor(name) {
  const first = name.charAt(0).toUpperCase();
  if (first === 'Ё') return 'Е';
  if (first >= 'А' && first <= 'Я') return first;
  // NFD only for Latin: it would also decompose Й into И + breve.
  const latin = first.normalize('NFD').charAt(0);
  if (latin >= 'A' && latin <= 'Z') return latin;
  return '#';
}

// A-Z (0-25), А-Я (26-57), # last.
function sectionRank(section) {
  if (section === '#') return 1000;
  const code = section.charCodeAt(0);
  return code <= 90 ? code - 65 : 26 + (code - 0x410);
}

const SPECIAL_RANK = { unknown: 1, compilations: 2 };

function buildArtistCatalog(songs) {
  // A "known standalone artist" is the whole primary (pre-"ft.") segment of
  // at least one song.
  const knownKeys = new Set();
  for (const song of songs) {
    const artist = song.artist?.trim();
    if (song.isCompilation || !artist) continue;
    const [primary] = splitFeatured(artist);
    if (primary) knownKeys.add(mergeKey(primary));
  }

  const groups = new Map();
  function groupFor(key, init) {
    let group = groups.get(key);
    if (!group) {
      group = { ...init, spellings: new Map(), songs: [] };
      groups.set(key, group);
    }
    return group;
  }

  for (const song of songs) {
    if (song.isCompilation) {
      groupFor(`special:compilations:${song.channel}`, { special: 'compilations', name: song.channel }).songs.push(song);
      continue;
    }
    const artist = song.artist?.trim();
    if (!artist) {
      groupFor('special:unknown', { special: 'unknown', name: null }).songs.push(song);
      continue;
    }
    const credited = new Set();
    for (const name of creditNames(artist, knownKeys)) {
      const key = `artist:${mergeKey(name)}`;
      if (credited.has(key)) continue;
      credited.add(key);
      const group = groupFor(key, { special: null, name: null });
      group.spellings.set(name, (group.spellings.get(name) || 0) + 1);
      group.songs.push(song);
    }
  }

  const artists = [];
  const songsByKey = new Map();
  for (const [key, group] of groups) {
    const name = group.special ? group.name : pickDisplayName(group.spellings);
    const entry = { key, name, count: group.songs.length, section: group.special ? '#' : sectionFor(name), special: group.special };
    if (name !== null) {
      const translit = cyrillicToLatin(name);
      if (translit !== name) entry.nameTranslit = translit;
    }
    artists.push(entry);
    songsByKey.set(key, group.songs.sort((a, b) => String(a.title ?? '').localeCompare(String(b.title ?? ''))));
  }
  artists.sort(
    (a, b) =>
      sectionRank(a.section) - sectionRank(b.section) ||
      (SPECIAL_RANK[a.special] || 0) - (SPECIAL_RANK[b.special] || 0) ||
      String(a.name ?? '').localeCompare(String(b.name ?? '')),
  );
  return { artists, songsByKey };
}

module.exports = { buildArtistCatalog, splitFeatured, mergeKey, sectionFor };
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test test/artistCatalog.test.js`
Expected: all PASS. If the `unknown`/compilation `deepEqual` fails because of key order or an extra `nameTranslit`: `deepStrictEqual` ignores key order, and `cyrillicToLatin('MusisiKaraoke')` returns the input unchanged, so no `nameTranslit` should be added. Recheck the translit guard before touching the test.

- [ ] **Step 5: Commit**

```bash
git add src/artistCatalog.js test/artistCatalog.test.js
git commit -m "feat: artist catalogue grouping (credits, merging, sections)"
```

---

### Task 3: Wire the catalogue into `SongIndex` and add the routes

**Files:**
- Modify: `src/songIndex.js` (`SongIndex` class, ~lines 331-373)
- Modify: `src/server.js` (after the `GET /api/songs/:id/duplicates` route, ~line 436)
- Test: `test/server.test.js`

**Interfaces:**
- Consumes: `buildArtistCatalog(songs)` (Task 2).
- Produces:
  - `SongIndex#getArtists() → ArtistEntry[]`
  - `SongIndex#getArtistSongs(key) → Song[] | null`
  - `GET /api/artists → ArtistEntry[]`
  - `GET /api/artists/:key/songs → Song[]` or `404 { error: 'not found' }`. The client passes `key` through `encodeURIComponent`; Express decodes it.

- [ ] **Step 1: Write the failing tests**

In `test/server.test.js`, directly after the test `"GET /api/songs/:id/duplicates returns every member of the song's duplicate group, ..."`, add:

```js
test('GET /api/artists lists the catalogue; GET /api/artists/:key/songs returns one artist, 404 when unknown', async () => {
  const songIndex = new SongIndex();
  songIndex.setSongs([
    { id: 'a', title: 'We Will Rock You', artist: 'Queen', hasThumbnail: false },
    { id: 'b', title: 'Bohemian Rhapsody', artist: 'Queen', hasThumbnail: false },
    { id: 'c', title: 'Thunderstruck', artist: 'AC/DC', hasThumbnail: false },
    { id: 'd', title: 'Кукла колдуна', artist: 'Король и Шут', hasThumbnail: false },
  ]);
  const { server, baseUrl } = await startServer({ songIndex });
  try {
    const artistsRes = await request(baseUrl, 'GET', '/api/artists');
    assert.equal(artistsRes.status, 200);
    assert.deepEqual(artistsRes.json().map((a) => [a.key, a.name, a.count, a.section]), [
      ['artist:ac/dc', 'AC/DC', 1, 'A'],
      ['artist:queen', 'Queen', 2, 'Q'],
      ['artist:король и шут', 'Король и Шут', 1, 'К'],
    ]);

    const songsFor = (key) => request(baseUrl, 'GET', `/api/artists/${encodeURIComponent(key)}/songs`);
    const queenRes = await songsFor('artist:queen');
    assert.equal(queenRes.status, 200);
    assert.deepEqual(queenRes.json().map((s) => s.id), ['b', 'a']);
    assert.deepEqual((await songsFor('artist:ac/dc')).json().map((s) => s.id), ['c']);
    assert.deepEqual((await songsFor('artist:король и шут')).json().map((s) => s.id), ['d']);

    const missingRes = await songsFor('artist:nobody');
    assert.equal(missingRes.status, 404);
  } finally {
    closeServer(server);
  }
});

test('the artist catalogue follows a rescan through setSongs', async () => {
  const songIndex = new SongIndex();
  songIndex.setSongs([{ id: 'a', title: 'Waterloo', artist: 'ABBA', hasThumbnail: false }]);
  const { server, baseUrl } = await startServer({ songIndex });
  try {
    assert.deepEqual((await request(baseUrl, 'GET', '/api/artists')).json().map((a) => a.key), ['artist:abba']);
    songIndex.setSongs([{ id: 'b', title: 'Clarity', artist: 'Zedd', hasThumbnail: false }]);
    assert.deepEqual((await request(baseUrl, 'GET', '/api/artists')).json().map((a) => a.key), ['artist:zedd']);
    assert.equal((await request(baseUrl, 'GET', `/api/artists/${encodeURIComponent('artist:abba')}/songs`)).status, 404);
  } finally {
    closeServer(server);
  }
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test --test-name-pattern="artist" test/server.test.js`
Expected: FAIL (404 from `/api/artists`, since the route doesn't exist yet).

- [ ] **Step 3: Implement in `SongIndex`**

In `src/songIndex.js`, add near the other requires at the top:

```js
const { buildArtistCatalog } = require('./artistCatalog');
```

In `class SongIndex`, add a field after `#fuseWithTranslit;`:

```js
  #catalog = { artists: [], songsByKey: new Map() };
```

At the end of `setSongs(songs)`, after the two `new Fuse(...)` lines, add:

```js
    // Artist catalogue (src/artistCatalog.js) — rebuilt with everything else
    // here, so a rescan refreshes it automatically. Built from the enriched
    // records, so catalogue songs carry duplicateGroupId like search results.
    this.#catalog = buildArtistCatalog(this.#songs);
```

After `getById(id) { ... }`, add:

```js
  getArtists() {
    return this.#catalog.artists;
  }

  getArtistSongs(key) {
    return this.#catalog.songsByKey.get(key) || null;
  }
```

- [ ] **Step 4: Implement the routes**

In `src/server.js`, directly after the `app.get('/api/songs/:id/duplicates', ...)` route block, add:

```js
  // Artist catalogue (docs/superpowers/specs/2026-09-17-catalogue-design.md).
  // Public, not gated on settings.catalogueEnabled — that only gates whether
  // the frontend shows the entry point, same as /api/stats/party. :key is an
  // opaque namespaced key from GET /api/artists ("artist:ac/dc"); the client
  // URL-encodes it and Express decodes it back.
  app.get('/api/artists', (req, res) => {
    res.json(songIndex.getArtists());
  });

  app.get('/api/artists/:key/songs', (req, res) => {
    const songs = songIndex.getArtistSongs(req.params.key);
    if (!songs) return res.status(404).json({ error: 'not found' });
    res.json(songs);
  });
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `node --test test/server.test.js test/songIndex.test.js test/artistCatalog.test.js`
Expected: all PASS.

- [ ] **Step 6: Commit**

```bash
git add src/songIndex.js src/server.js test/server.test.js
git commit -m "feat: GET /api/artists and /api/artists/:key/songs"
```

---

### Task 4: `catalogueEnabled` setting and its admin toggle

**Files:**
- Modify: `src/settings.js`, `config.example.json`
- Modify: `public/index.html` (settings sheet), `public/app.js` (`SETTINGS_CHECKBOXES`), `public/i18n.js`
- Test: `test/settings.test.js`, `test/server.test.js` (3 settings snapshots)

**Interfaces:**
- Produces: `state.settings.catalogueEnabled` on the frontend (arrives through the existing WS `settings` broadcast); checkbox `#catalogue-enabled-checkbox`.

- [ ] **Step 1: Write the failing test**

In `test/settings.test.js`, add `catalogueEnabled: false,` as the last property of `DEFAULT_STATE` (after `showSearchResultDuration: true,`), and append:

```js
test('catalogueEnabled defaults to false and rejects non-boolean', () => {
  const settings = new Settings();
  assert.equal(settings.getState().catalogueEnabled, false);
  assert.equal(settings.update({ catalogueEnabled: true }).catalogueEnabled, true);
  assert.throws(() => settings.update({ catalogueEnabled: 'yes' }), RangeError);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `node --test test/settings.test.js`
Expected: FAIL (the defaults `deepEqual` is missing `catalogueEnabled`, and `update` throws `unknown setting`).

- [ ] **Step 3: Implement the setting**

In `src/settings.js` `DEFAULTS`, after `showSearchResultDuration: true,`, add:

```js
  // Artist catalogue (book button in the header → full-page A-Z artist index,
  // docs/superpowers/specs/2026-09-17-catalogue-design.md). New UI surface, so
  // admin opt-in and off by default, same shape as showPartyStats.
  catalogueEnabled: false,
```

In `VALIDATORS`, after `showSearchResultDuration: ...,`, add:

```js
  catalogueEnabled: (v) => typeof v === 'boolean',
```

In `config.example.json` `defaultSettings`, change the last line `"allowRemoveOwnSong": false` to:

```json
    "allowRemoveOwnSong": false,
    "catalogueEnabled": false
```

- [ ] **Step 4: Update the server settings snapshots**

`test/server.test.js` has three full settings snapshots, each containing the line `      showSearchResultDuration: true,` (6-space indent, around lines 234, 298, 788). After each of the three, add:

```js
      catalogueEnabled: false,
```

Verify with: `grep -c "catalogueEnabled: false" test/server.test.js` → `3`.

- [ ] **Step 5: Admin toggle**

In `public/index.html`, directly **before** the `<label class="switch-row">` that contains `id="russian-transliteration-search-checkbox"`, insert:

```html
        <label class="switch-row">
          <div class="option-copy">
            <span data-i18n="settings.catalogueEnabled">Artist catalogue</span>
            <span class="option-hint" data-i18n="settings.catalogueEnabledHint">Book button in the header to browse every song by artist</span>
          </div>
          <input type="checkbox" id="catalogue-enabled-checkbox" />
        </label>
```

In `public/app.js` `SETTINGS_CHECKBOXES`, after `'allow-remove-own-song-checkbox': 'allowRemoveOwnSong',`, add:

```js
    'catalogue-enabled-checkbox': 'catalogueEnabled',
```

(The existing generic checkbox wiring handles change → POST, like every other entry in that map. Confirm by grepping `SETTINGS_CHECKBOXES` for its other use in `initAdminSettings`.)

In `public/i18n.js`, add after the `'settings.russianTransliterationSearchHint'` entry in each locale:

- `en`:
  ```js
      'settings.catalogueEnabled': 'Artist catalogue',
      'settings.catalogueEnabledHint': 'Book button in the header to browse every song by artist',
  ```
- `de`:
  ```js
      'settings.catalogueEnabled': 'Künstlerkatalog',
      'settings.catalogueEnabledHint': 'Buch-Button in der Kopfzeile, um alle Songs nach Künstler zu durchstöbern',
  ```
- `ru`:
  ```js
      'settings.catalogueEnabled': 'Каталог исполнителей',
      'settings.catalogueEnabledHint': 'Кнопка-книга в шапке, чтобы смотреть все песни по исполнителям',
  ```

- [ ] **Step 6: Run the tests**

Run: `node --test test/settings.test.js test/server.test.js test/modes.test.js test/i18n.test.js`
Expected: all PASS.

- [ ] **Step 7: Commit**

```bash
git add src/settings.js config.example.json public/index.html public/app.js public/i18n.js test/settings.test.js test/server.test.js
git commit -m "feat: catalogueEnabled setting + admin toggle"
```

---

### Task 5: Frontend pure helpers and catalogue i18n strings

**Files:**
- Modify: `public/app.js` (pure-helper section near `collapseDuplicatesForDisplay`, plus its `module.exports` block ~line 182)
- Modify: `public/i18n.js`
- Test: `test/app.test.js`

**Interfaces:**
- Produces:
  - `artistLabel(artist, unknownText, compilationsSuffix) → string`
  - `filterArtists(artists, query, useTranslit) → artists[]`: matches on `artist.label` (set by Task 6) and, when `useTranslit`, on `artist.nameTranslit`. Returns the same array when the query is blank.
  - i18n keys `catalogue.*` (listed in Step 5), used by Task 6.

- [ ] **Step 1: Write the failing tests**

In `test/app.test.js`, add `artistLabel,` and `filterArtists,` to the destructured `require('../public/app.js')` list, then append:

```js
test('artistLabel localizes special catalogue entries', () => {
  assert.equal(artistLabel({ name: 'Queen', special: null }, 'Unknown artist', '(compilations)'), 'Queen');
  assert.equal(artistLabel({ name: null, special: 'unknown' }, 'Unknown artist', '(compilations)'), 'Unknown artist');
  assert.equal(artistLabel({ name: 'Sing King', special: 'compilations' }, 'Unknown artist', '(compilations)'), 'Sing King (compilations)');
});

test('filterArtists: trimmed case- and ё-insensitive substring on label, translit only when enabled', () => {
  const artists = [
    { label: 'Queen' },
    { label: 'Ёлка', nameTranslit: 'Yolka' },
    { label: 'Лазарев', nameTranslit: 'Lazarev' },
  ];
  assert.equal(filterArtists(artists, '   ', true), artists);
  assert.deepEqual(filterArtists(artists, '  QUE ', true).map((a) => a.label), ['Queen']);
  assert.deepEqual(filterArtists(artists, 'елк', false).map((a) => a.label), ['Ёлка']);
  assert.deepEqual(filterArtists(artists, 'lazar', true).map((a) => a.label), ['Лазарев']);
  assert.deepEqual(filterArtists(artists, 'lazar', false), []);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test test/app.test.js`
Expected: FAIL (`artistLabel is not a function`).

- [ ] **Step 3: Implement the helpers**

In `public/app.js`, directly after the `collapseDuplicatesForDisplay` function, add:

```js
  // ---- Artist catalogue (docs/superpowers/specs/2026-09-17-catalogue-design.md) ----

  // Special entries arrive from GET /api/artists with name null (unknown) or
  // the bare channel name (compilations); their wording is client-side i18n.
  function artistLabel(artist, unknownText, compilationsSuffix) {
    if (artist.special === 'unknown') return unknownText;
    if (artist.special === 'compilations') return `${artist.name} ${compilationsSuffix}`;
    return artist.name;
  }

  function foldForArtistMatch(text) {
    return String(text ?? '').toLowerCase().replace(/ё/g, 'е');
  }

  // The catalogue's pinned search bar — narrows the artist list only (not the
  // main-search filters feature). Substring, not fuzzy: ~3,500 short names,
  // instant per keystroke on a phone.
  function filterArtists(artists, query, useTranslit) {
    const q = foldForArtistMatch(query).trim();
    if (!q) return artists;
    return artists.filter(
      (artist) => foldForArtistMatch(artist.label).includes(q) || (useTranslit && foldForArtistMatch(artist.nameTranslit).includes(q)),
    );
  }
```

In the `module.exports = { ... }` block, add `artistLabel,` and `filterArtists,` after `collapseDuplicatesForDisplay,`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test test/app.test.js`
Expected: all PASS.

- [ ] **Step 5: Add the catalogue i18n strings**

In `public/i18n.js`, add after the `'nowPlaying.close'` entry of each locale:

- `en`:
  ```js
      'catalogue.open': 'Open catalogue',
      'catalogue.title': 'Catalogue',
      'catalogue.close': 'Close catalogue',
      'catalogue.back': 'Back to artists',
      'catalogue.searchPlaceholder': 'Search artists...',
      'catalogue.jumpTo': 'Jump to letter',
      'catalogue.unknownArtist': 'Unknown artist',
      'catalogue.compilationsSuffix': '(compilations)',
      'catalogue.songCount': 'Songs: {count}',
      'catalogue.noMatches': 'No artists found.',
      'catalogue.loadError': 'Couldn’t load the catalogue.',
      'catalogue.retry': 'Retry',
      'catalogue.artistNotFound': 'This artist is no longer in the library.',
  ```
- `de`:
  ```js
      'catalogue.open': 'Katalog öffnen',
      'catalogue.title': 'Katalog',
      'catalogue.close': 'Katalog schließen',
      'catalogue.back': 'Zurück zu den Künstlern',
      'catalogue.searchPlaceholder': 'Künstler suchen...',
      'catalogue.jumpTo': 'Zu Buchstabe springen',
      'catalogue.unknownArtist': 'Unbekannter Künstler',
      'catalogue.compilationsSuffix': '(Compilations)',
      'catalogue.songCount': 'Songs: {count}',
      'catalogue.noMatches': 'Keine Künstler gefunden.',
      'catalogue.loadError': 'Der Katalog konnte nicht geladen werden.',
      'catalogue.retry': 'Erneut versuchen',
      'catalogue.artistNotFound': 'Dieser Künstler ist nicht mehr in der Bibliothek.',
  ```
- `ru`:
  ```js
      'catalogue.open': 'Открыть каталог',
      'catalogue.title': 'Каталог',
      'catalogue.close': 'Закрыть каталог',
      'catalogue.back': 'Назад к исполнителям',
      'catalogue.searchPlaceholder': 'Поиск исполнителей...',
      'catalogue.jumpTo': 'Перейти к букве',
      'catalogue.unknownArtist': 'Неизвестный исполнитель',
      'catalogue.compilationsSuffix': '(сборники)',
      'catalogue.songCount': 'Песен: {count}',
      'catalogue.noMatches': 'Исполнители не найдены.',
      'catalogue.loadError': 'Не удалось загрузить каталог.',
      'catalogue.retry': 'Повторить',
      'catalogue.artistNotFound': 'Этого исполнителя больше нет в библиотеке.',
  ```

Run: `node --test test/i18n.test.js`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add public/app.js public/i18n.js test/app.test.js
git commit -m "feat: catalogue frontend helpers and i18n strings"
```

---

### Task 6: Catalogue overlay UI

**Files:**
- Modify: `public/index.html`, `public/styles.css`, `public/app.js`

**Interfaces:**
- Consumes: `GET /api/artists`, `GET /api/artists/:key/songs` (Task 3); `state.settings.catalogueEnabled` (Task 4); `artistLabel`, `filterArtists`, `catalogue.*` i18n keys (Task 5). Existing: `api()`, `t()`, `escapeHtml`, `songItemHtml`, `collapseDuplicatesForDisplay`, `attachAddToQueueHandler(containerId)`, `state.librarySize`.
- Produces: none consumed later (end-user feature).

No automated test harness exists for DOM code in this repo. This task is verified manually in Task 7. The run-to-fail/pass steps here are `node --test test/app.test.js test/i18n.test.js` as a smoke check that `app.js` still parses and exports.

- [ ] **Step 1: `api()` errors carry the HTTP status**

In `public/app.js` `api()`, replace:

```js
      throw new Error(data?.error || `${method} ${path} failed (${res.status})`);
```

with:

```js
      throw Object.assign(new Error(data?.error || `${method} ${path} failed (${res.status})`), { status: res.status });
```

- [ ] **Step 2: Header button**

In `public/index.html`, directly before `<button type="button" id="settings-toggle" ...>`, insert:

```html
      <!-- Artist catalogue entry point (settings.catalogueEnabled, see
           docs/superpowers/specs/2026-09-17-catalogue-design.md). Hidden until
           the first settings broadcast says otherwise. -->
      <button type="button" id="catalogue-toggle" class="icon-button" data-i18n-aria-label="catalogue.open" aria-label="Open catalogue" hidden>
        <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M12 6.6C10.2 5.2 7.6 4.6 3.5 4.8v13.6c4.1-.2 6.7.4 8.5 1.8 1.8-1.4 4.4-2 8.5-1.8V4.8c-4.1-.2-6.7.4-8.5 1.8z" />
          <line x1="12" y1="6.6" x2="12" y2="20.2" />
          <path d="M6 8.3c1.5 0 2.7.2 3.7.6M6 11.3c1.5 0 2.7.2 3.7.6M18 8.3c-1.5 0-2.7.2-3.7.6M18 11.3c-1.5 0-2.7.2-3.7.6" />
        </svg>
      </button>
```

- [ ] **Step 3: Overlay markup**

In `public/index.html`, directly before `<div id="now-playing-fullscreen" class="np-fs" hidden>` (and its preceding comment), insert:

```html
  <!-- Artist catalogue (settings.catalogueEnabled). Full-page, app-themed (not
       the fixed dark np-fs palette). z-index sits below .modal-overlay so the
       duplicate-version picker / account modal still open on top of it. -->
  <div id="catalogue" class="catalogue" hidden>
    <div id="catalogue-index-view" class="catalogue-view">
      <div class="catalogue-topbar">
        <div class="catalogue-heading">
          <h2 class="catalogue-title" data-i18n="catalogue.title">Catalogue</h2>
        </div>
        <button type="button" id="catalogue-close" class="icon-button" data-i18n-aria-label="catalogue.close" aria-label="Close catalogue">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><line x1="5" y1="5" x2="19" y2="19" /><line x1="19" y1="5" x2="5" y2="19" /></svg>
        </button>
      </div>
      <label class="search-field catalogue-search-field" for="catalogue-search">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><line x1="16.5" y1="16.5" x2="21" y2="21" /></svg>
        <input id="catalogue-search" type="search" placeholder="Search artists..." data-i18n-placeholder="catalogue.searchPlaceholder" autocomplete="off" />
      </label>
      <div class="catalogue-body">
        <div id="catalogue-index-scroll" class="catalogue-scroll">
          <ul id="catalogue-artist-list" class="catalogue-artist-list"></ul>
          <div id="catalogue-index-status" class="empty-state" hidden>
            <p id="catalogue-index-status-text"></p>
            <button type="button" id="catalogue-retry" class="settings-row-value accent" data-i18n="catalogue.retry" hidden>Retry</button>
          </div>
        </div>
        <nav id="catalogue-jump-strip" class="catalogue-jump-strip" data-i18n-aria-label="catalogue.jumpTo" aria-label="Jump to letter"></nav>
      </div>
    </div>
    <div id="catalogue-artist-view" class="catalogue-view" hidden>
      <div class="catalogue-topbar">
        <button type="button" id="catalogue-back" class="icon-button" data-i18n-aria-label="catalogue.back" aria-label="Back to artists">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 5 8 12 15 19" /></svg>
        </button>
        <div class="catalogue-heading">
          <h2 id="catalogue-artist-name" class="catalogue-title"></h2>
          <div id="catalogue-artist-count" class="catalogue-subtitle"></div>
        </div>
      </div>
      <div id="catalogue-artist-scroll" class="catalogue-scroll">
        <ul id="catalogue-song-list" class="song-list"></ul>
        <div id="catalogue-artist-status" class="empty-state" hidden>
          <p id="catalogue-artist-status-text"></p>
        </div>
      </div>
    </div>
  </div>
```

- [ ] **Step 4: Styles**

In `public/styles.css`:

(a) Make the catalogue input share the main search input's look. Change each of these selectors:
- `#search-input {` → `#search-input,\n#catalogue-search {`
- the 4-line `#search-input::-webkit-search-...` selector group: append `,\n#catalogue-search::-webkit-search-decoration,\n#catalogue-search::-webkit-search-cancel-button` before its `{`
- `#search-input::placeholder {` → `#search-input::placeholder,\n#catalogue-search::placeholder {`
- `#search-input:focus {` → `#search-input:focus,\n#catalogue-search:focus {`

(b) In the `.toast {` rule, add `z-index: 9;`. The toast previously had no z-index, and the catalogue (z-index 8) would otherwise cover the "Added to queue" toast. 9 still keeps the toast below `.modal-overlay` (10), as before.

(c) Directly before the `/* ---- Full-screen now-playing view` comment, add:

```css
/* ---- Artist catalogue (settings.catalogueEnabled) ----
   Fixed full-page overlay, app-themed. z-index 8: above the now-playing bar
   (5), below .modal-overlay (10) so the version picker / account modal still
   open over it; the toast (9) stays visible above it too. */

.catalogue {
  position: fixed;
  inset: 0;
  z-index: 8;
  background: var(--bg);
  color: var(--text);
  padding: max(0.9rem, env(safe-area-inset-top)) 1rem 0;
}

.catalogue[hidden],
.catalogue-view[hidden],
.catalogue-jump-strip[hidden],
#catalogue-toggle[hidden],
#catalogue-retry[hidden] {
  display: none;
}

body.catalogue-open {
  overflow: hidden;
}

.catalogue-view {
  height: 100%;
  max-width: 44rem;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
}

.catalogue-topbar {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  flex-shrink: 0;
  margin-bottom: 0.8rem;
}

.catalogue-heading {
  flex: 1;
  min-width: 0;
}

.catalogue-title {
  margin: 0;
  font-size: 1.25rem;
  font-weight: 700;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.catalogue-subtitle {
  color: var(--text-dim);
  font-size: 0.85rem;
}

.catalogue-search-field {
  flex-shrink: 0;
}

.catalogue-body {
  position: relative;
  flex: 1;
  min-height: 0;
}

.catalogue-scroll {
  flex: 1;
  min-height: 0;
  height: 100%;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding-bottom: max(1.5rem, env(safe-area-inset-bottom));
}

#catalogue-index-scroll {
  padding-right: 1.9rem; /* room for the jump strip */
}

.catalogue-artist-list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.catalogue-section-header {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--bg);
  color: var(--accent);
  font-size: 0.8rem;
  font-weight: 700;
  padding: 0.55rem 0.25rem 0.25rem;
}

.catalogue-artist-row {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.7rem 0.25rem;
  background: none;
  border: none;
  border-bottom: 1px solid var(--surface-2);
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.catalogue-artist-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.catalogue-artist-count {
  flex-shrink: 0;
  color: var(--text-faint);
  font-size: 0.85rem;
  font-variant-numeric: tabular-nums;
}

/* ponytail: ~59 possible letters (A-Z + А-Я + #) squeeze into the strip's
   height via flex-shrink; on a very short viewport letters get tiny/clipped.
   Upgrade path if that bites: show every other letter with a dot between. */
.catalogue-jump-strip {
  position: absolute;
  top: 0;
  right: 0;
  bottom: max(1.5rem, env(safe-area-inset-bottom));
  width: 1.6rem;
  display: flex;
  flex-direction: column;
  justify-content: center;
  touch-action: none;
  user-select: none;
}

.catalogue-jump-strip button {
  flex: 0 1 auto;
  min-height: 0;
  overflow: hidden;
  background: none;
  border: none;
  padding: 0;
  color: var(--accent);
  font: inherit;
  font-size: 0.62rem;
  font-weight: 700;
  line-height: 1.15;
  cursor: pointer;
}
```

- [ ] **Step 5: Controller in `public/app.js`**

Directly before the line `// ---- Playback controls ----` (just after `initNowPlayingFullscreen`), add:

```js
  // ---- Artist catalogue overlay (settings.catalogueEnabled) ----
  //
  // Two views swapped in place: the artist index (pinned artist search bar,
  // letter sections, jump strip) and one artist's songs. Song rows reuse
  // songItemHtml + attachAddToQueueHandler, so queueing / version picker /
  // details line behave exactly like main search. The artist list is fetched
  // fresh on every open — a rescan is picked up on next open, no live push.

  const catalogueState = { open: false, artists: [], indexScrollTop: 0, requestId: 0, reloadOnBack: false };

  function updateCatalogueVisibility() {
    document.getElementById('catalogue-toggle').hidden = !state.settings.catalogueEnabled;
    if (!state.settings.catalogueEnabled) closeCatalogue();
  }

  function setCatalogueIndexStatus(text, { retry = false } = {}) {
    document.getElementById('catalogue-index-status').hidden = !text;
    document.getElementById('catalogue-index-status-text').textContent = text;
    document.getElementById('catalogue-retry').hidden = !retry;
  }

  function showCatalogueView(view) {
    document.getElementById('catalogue-index-view').hidden = view !== 'index';
    document.getElementById('catalogue-artist-view').hidden = view !== 'artist';
  }

  function openCatalogue() {
    if (!state.settings.catalogueEnabled) return;
    catalogueState.open = true;
    document.getElementById('catalogue-search').value = '';
    showCatalogueView('index');
    document.getElementById('catalogue').hidden = false;
    document.body.classList.add('catalogue-open');
    loadCatalogueArtists();
  }

  function closeCatalogue() {
    if (!catalogueState.open) return;
    catalogueState.open = false;
    catalogueState.requestId += 1; // drops any in-flight fetch
    document.getElementById('catalogue').hidden = true;
    document.body.classList.remove('catalogue-open');
  }

  async function loadCatalogueArtists() {
    const requestId = ++catalogueState.requestId;
    catalogueState.artists = [];
    document.getElementById('catalogue-artist-list').innerHTML = '';
    document.getElementById('catalogue-jump-strip').innerHTML = '';
    setCatalogueIndexStatus('');
    try {
      const artists = await api('GET', '/api/artists');
      if (requestId !== catalogueState.requestId) return;
      const unknownText = t('catalogue.unknownArtist');
      const compilationsSuffix = t('catalogue.compilationsSuffix');
      catalogueState.artists = artists.map((artist) => ({ ...artist, label: artistLabel(artist, unknownText, compilationsSuffix) }));
      renderCatalogueIndex();
      document.getElementById('catalogue-index-scroll').scrollTop = 0;
    } catch {
      if (requestId !== catalogueState.requestId) return;
      setCatalogueIndexStatus(t('catalogue.loadError'), { retry: true });
    }
  }

  function renderCatalogueIndex() {
    const query = document.getElementById('catalogue-search').value;
    const searching = query.trim().length > 0;
    const artists = filterArtists(catalogueState.artists, query, state.settings.russianTransliterationSearch);
    let html = '';
    let lastSection = null;
    for (const artist of artists) {
      if (!searching && artist.section !== lastSection) {
        lastSection = artist.section;
        html += `<li class="catalogue-section-header" data-section="${escapeHtml(artist.section)}">${escapeHtml(artist.section)}</li>`;
      }
      html += `<li><button type="button" class="catalogue-artist-row" data-key="${escapeHtml(artist.key)}"><span class="catalogue-artist-name">${escapeHtml(artist.label)}</span><span class="catalogue-artist-count">${artist.count}</span></button></li>`;
    }
    document.getElementById('catalogue-artist-list').innerHTML = html;

    const strip = document.getElementById('catalogue-jump-strip');
    strip.hidden = searching;
    strip.innerHTML = searching
      ? ''
      : [...new Set(artists.map((a) => a.section))].map((s) => `<button type="button" data-section="${escapeHtml(s)}">${escapeHtml(s)}</button>`).join('');

    if (catalogueState.artists.length === 0) setCatalogueIndexStatus(t('search.empty.noLibrary'));
    else setCatalogueIndexStatus(artists.length === 0 ? t('catalogue.noMatches') : '');
  }

  function jumpToCatalogueSectionAt(x, y) {
    const button = document.elementFromPoint(x, y)?.closest?.('#catalogue-jump-strip button');
    if (!button) return;
    document
      .querySelector(`#catalogue-artist-list .catalogue-section-header[data-section="${CSS.escape(button.dataset.section)}"]`)
      ?.scrollIntoView({ block: 'start' });
  }

  async function openCatalogueArtist(key) {
    const artist = catalogueState.artists.find((a) => a.key === key);
    if (!artist) return;
    catalogueState.indexScrollTop = document.getElementById('catalogue-index-scroll').scrollTop;
    const requestId = ++catalogueState.requestId;
    document.getElementById('catalogue-artist-name').textContent = artist.label;
    document.getElementById('catalogue-artist-count').textContent = t('catalogue.songCount').replace('{count}', String(artist.count));
    const list = document.getElementById('catalogue-song-list');
    list.innerHTML = '';
    document.getElementById('catalogue-artist-status').hidden = true;
    showCatalogueView('artist');
    document.getElementById('catalogue-artist-scroll').scrollTop = 0;
    try {
      const songs = await api('GET', `/api/artists/${encodeURIComponent(key)}/songs`);
      if (requestId !== catalogueState.requestId) return;
      list.innerHTML = collapseDuplicatesForDisplay(songs, state.settings.duplicateVersionPicker).map(songItemHtml).join('');
    } catch (err) {
      if (requestId !== catalogueState.requestId) return;
      // 404 = the artist vanished in a rescan since the index loaded — Back
      // then refetches the index instead of restoring the stale one.
      catalogueState.reloadOnBack = err.status === 404;
      document.getElementById('catalogue-artist-status-text').textContent = t(err.status === 404 ? 'catalogue.artistNotFound' : 'catalogue.loadError');
      document.getElementById('catalogue-artist-status').hidden = false;
    }
  }

  function backToCatalogueIndex() {
    catalogueState.requestId += 1;
    showCatalogueView('index');
    if (catalogueState.reloadOnBack) {
      catalogueState.reloadOnBack = false;
      loadCatalogueArtists();
      return;
    }
    document.getElementById('catalogue-index-scroll').scrollTop = catalogueState.indexScrollTop;
  }

  function initCatalogue() {
    document.getElementById('catalogue-toggle').addEventListener('click', openCatalogue);
    document.getElementById('catalogue-close').addEventListener('click', closeCatalogue);
    document.getElementById('catalogue-back').addEventListener('click', backToCatalogueIndex);
    document.getElementById('catalogue-retry').addEventListener('click', loadCatalogueArtists);
    document.getElementById('catalogue-search').addEventListener('input', () => {
      renderCatalogueIndex();
      document.getElementById('catalogue-index-scroll').scrollTop = 0;
    });
    document.getElementById('catalogue-artist-list').addEventListener('click', (e) => {
      const row = e.target?.closest?.('.catalogue-artist-row');
      if (row) openCatalogueArtist(row.dataset.key);
    });

    // Tap or drag along the strip, contacts-app style.
    const strip = document.getElementById('catalogue-jump-strip');
    let dragging = false;
    strip.addEventListener('pointerdown', (e) => {
      dragging = true;
      strip.setPointerCapture(e.pointerId);
      jumpToCatalogueSectionAt(e.clientX, e.clientY);
    });
    strip.addEventListener('pointermove', (e) => {
      if (dragging) jumpToCatalogueSectionAt(e.clientX, e.clientY);
    });
    const stopDragging = () => {
      dragging = false;
    };
    strip.addEventListener('pointerup', stopDragging);
    strip.addEventListener('pointercancel', stopDragging);

    attachAddToQueueHandler('catalogue-song-list');

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !catalogueState.open) return;
      if (document.querySelector('.modal-overlay:not([hidden])')) return; // let the open modal take Escape
      closeCatalogue();
    });
  }
```

- [ ] **Step 6: Hook it up**

In `public/app.js`:
- In the WS `settings` message branch, after `updateStatsRowVisibility();`, add `updateCatalogueVisibility();`.
- In the `DOMContentLoaded` handler, after `initNowPlayingFullscreen();`, add `initCatalogue();`.

- [ ] **Step 7: Smoke check**

Run: `node --test test/app.test.js test/i18n.test.js`
Expected: PASS (app.js still parses; the pure exports are intact).

- [ ] **Step 8: Commit**

```bash
git add public/index.html public/styles.css public/app.js
git commit -m "feat: full-page artist catalogue overlay"
```

---

### Task 7: Manual verification, full suite, docs

**Files:**
- Create (throwaway, in the session scratchpad, **not** the repo): `catalogue-preview.js`
- Modify: `CLAUDE.md`

- [ ] **Step 1: Full test suite**

Run: `npm test -- --test-timeout=30000 > "$SCRATCHPAD/test-out.log" 2>&1`, then read the log.
Expected: 0 failures.

- [ ] **Step 2: Throwaway preview server (no mpv)**

Create `<scratchpad>/catalogue-preview.js`. It starts only the Express app plus WS on an in-memory fixture library, with no mpv and no `main()`:

```js
const http = require('node:http');
const repo = 'C:/Users/simon/Documents/02_Dev/GitHub/karaoke_app';
const { createApp, attachWebSocketServer } = require(`${repo}/src/server`);
const { Queue } = require(`${repo}/src/queue`);
const { SongIndex } = require(`${repo}/src/songIndex`);
const { PlaybackController } = require(`${repo}/src/playback`);
const { PlaybackOrchestrator } = require(`${repo}/src/playbackOrchestrator`);
const { Settings } = require(`${repo}/src/settings`);
const { StatsLog } = require(`${repo}/src/statsLog`);
const { AdminAuth } = require(`${repo}/src/auth`);
const os = require('node:os');
const path = require('node:path');

const artists = ['ABBA', 'Queen', 'Taylor Swift', 'Taylor Swift feat. Ed Sheeran', 'Ed Sheeran', 'Zedd', 'Ария', 'Би-2', 'Ёлка', 'Лазарев', 'Король и Шут', '50 Cent', null];
const songs = [];
artists.forEach((artist, i) => {
  for (let n = 0; n < 6; n += 1) songs.push({ id: `s${i}-${n}`, title: `Song ${n} of ${artist ?? 'nobody'}`, artist, channel: 'Fixture', hasThumbnail: false, duration: 200 });
});
songs.push({ id: 'comp', title: 'Compilation: TOP 5', artist: 'Channel: Fixture', channel: 'Fixture', isCompilation: true, hasThumbnail: false, duration: 3600 });

const queue = new Queue();
const songIndex = new SongIndex(songs);
const playback = new PlaybackController(null);
const settings = new Settings({ catalogueEnabled: true });
const orchestrator = new PlaybackOrchestrator(null, queue, songIndex, settings);
// Temp log path — never the real data/stats-log.jsonl.
const statsLog = new StatsLog([], path.join(os.tmpdir(), 'catalogue-preview-stats.jsonl'));
// trustLoopback here only (a throwaway preview, never a shared test helper):
// the localhost browser is auto-admin, so the admin panel toggle is usable.
const adminAuth = new AdminAuth('1234', { trustLoopback: true });
const app = createApp(queue, songIndex, playback, adminAuth, undefined, settings, orchestrator, undefined, undefined, statsLog);
const server = http.createServer(app);
attachWebSocketServer(server, queue, songIndex, playback, settings, orchestrator);
server.listen(3917, () => console.log('preview on http://localhost:3917'));
```

Run it in the background: `node "<scratchpad>/catalogue-preview.js"`.

- [ ] **Step 3: Playwright walkthrough (Chromium from its cache, phone viewport 390×844)**

Drive `http://localhost:3917` with a small ad-hoc Playwright script in the scratchpad and take screenshots. Check:
1. The book button is visible left of settings and opens the full-page catalogue.
2. Sections A…Z, then А…Я, then `#`; "Unknown artist" and "Fixture (compilations)" are last; each row shows a count.
3. The jump strip lists only present letters; clicking `Л` scrolls the `Л` header to the top.
4. Typing `lazar` in the pinned search bar shows only Лазарев; headers and strip hide; `zzz` shows "No artists found."; clearing restores the index.
5. Tapping Taylor Swift shows its songs including the feat. Ed Sheeran one, and Ed Sheeran's page includes it too.
6. Tapping a song row shows the "Added to queue" toast *visibly above* the overlay, and the catalogue stays open.
7. Back restores the index at the prior scroll position.
8. With the catalogue open, turn off "Artist catalogue" from a second page's settings sheet (the loopback browser is auto-admin). On the first page, the overlay closes and the book button disappears; turning it back on brings the button back.
9. A dark-theme screenshot looks right (tokens, sticky header background).

Fix any issue found in the task it belongs to, then re-run the relevant tests. Stop the preview server afterwards.

- [ ] **Step 4: Docs**

In `CLAUDE.md`:
- In "Next up", replace item 2 (the catalogue design entry) with nothing and renumber, so the main-search filters become item 2.
- In "Architecture", after the "Duplicate-version detection" bullet, add:

```markdown
- **Artist catalogue** (`src/artistCatalog.js`): full-page A-Z/А-Я artist index + per-artist
  song page, opened from the header book button, gated by `catalogueEnabled` (default off).
  Built once per `SongIndex.setSongs()`; `GET /api/artists`, `GET /api/artists/:key/songs`
  (namespaced keys `artist:` / `special:unknown` / `special:compilations:<channel>`).
  Collaborations are credited to every artist, but `&`/`and`/`,`/`и`/`x` only split when
  every piece is a standalone artist elsewhere in the library. Relies on the song record's
  `isCompilation` flag. Spec: `docs/superpowers/specs/2026-09-17-catalogue-design.md`.
```

`docs/feedback.md` has no matching item (checked 2026-09-17), so no marker is needed.

- [ ] **Step 5: Commit**

```bash
git add CLAUDE.md
git commit -m "docs: artist catalogue in CLAUDE.md"
```
