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

test('two songs with identical normalized token sets group even when their durations differ wildly (duration is never a correctness gate)', () => {
  const songs = [
    { id: 'a', artist: 'Journey', title: "Don't Stop Believin'", duration: 240 },
    { id: 'b', artist: 'Journey', title: "Don't Stop Believin'", duration: 240 + 400 }, // e.g. a long channel intro
  ];
  const groups = groupDuplicates(songs);
  assert.equal(groups.get('a'), groups.get('b'));
  assert.ok(groups.get('a'));
});

// Note: the brief's original example values (ABBA/Dancing Queen + a couple of noise words)
// only reach jaccard ~0.6 with the real normalizeTokens output — well short of the 0.9
// threshold, so they'd exercise the "ungrouped" path, not the near-miss path this test is
// meant to cover. Padded to a 10-token base title so adding one extra noise token lands at
// jaccard 10/11 ≈ 0.909 — verified directly against the real jaccard()/normalizeTokens()
// before finalizing (see scratch check in the fix-round report).
test('a near-miss (extra noise token) pair still groups when durations are close', () => {
  const songs = [
    { id: 'a', artist: 'ABBA', title: 'Dancing Queen Official Music Video HD Lyrics Remastered Version', duration: 200 },
    { id: 'b', artist: 'ABBA', title: 'Dancing Queen Official Music Video HD Lyrics Remastered Version Edit', duration: 210 },
  ];
  const groups = groupDuplicates(songs);
  assert.equal(groups.get('a'), groups.get('b'));
});

test('a song with unknown (null) duration still groups with a token-identical song regardless of duration bucketing', () => {
  const songs = [
    { id: 'a', artist: 'ABBA', title: 'Dancing Queen', duration: null },
    { id: 'b', artist: 'Dancing Queen', title: 'ABBA', duration: 9999 },
  ];
  const groups = groupDuplicates(songs);
  assert.equal(groups.get('a'), groups.get('b'));
});

test('optimized groupDuplicates matches a brute-force O(n^2) reference on randomized inputs', () => {
  function bruteForceGroup(songs) {
    const parent = songs.map((_, i) => i);
    function find(i) { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; }
    function union(i, j) { const a = find(i), b = find(j); if (a !== b) parent[a] = b; }
    const sets = songs.map((s) => new Set(normalizeTokens(`${s.artist || ''} ${s.title || ''}`)));
    for (let i = 0; i < songs.length; i++) {
      for (let j = i + 1; j < songs.length; j++) {
        if (jaccard(sets[i], sets[j]) >= 0.9) union(i, j);
      }
    }
    const byRoot = new Map();
    for (let i = 0; i < songs.length; i++) {
      const r = find(i);
      if (!byRoot.has(r)) byRoot.set(r, []);
      byRoot.get(r).push(songs[i].id);
    }
    // Return a canonical shape: sorted array of sorted-id-groups (size >= 2 only).
    return [...byRoot.values()].filter((g) => g.length >= 2).map((g) => g.slice().sort()).sort((a, b) => a[0].localeCompare(b[0]));
  }
  function toCanonicalShape(groupIdBySongId, allIds) {
    const byGroupId = new Map();
    for (const id of allIds) {
      const g = groupIdBySongId.get(id);
      if (!g) continue;
      if (!byGroupId.has(g)) byGroupId.set(g, []);
      byGroupId.get(g).push(id);
    }
    return [...byGroupId.values()].map((g) => g.slice().sort()).sort((a, b) => a[0].localeCompare(b[0]));
  }

  const artists = ['ABBA', 'Journey', 'Queen', 'Adele', 'Eminem'];
  const titles = ['Dancing Queen', "Don't Stop Believin'", 'Bohemian Rhapsody', 'Rolling in the Deep', 'Lose Yourself'];
  const noiseWords = ['', 'official', 'hd', 'karaoke', 'video', 'lyrics'];

  for (let trial = 0; trial < 30; trial++) {
    const songs = [];
    const n = 5 + Math.floor(Math.random() * 20);
    for (let i = 0; i < n; i++) {
      const artist = artists[Math.floor(Math.random() * artists.length)];
      const title = titles[Math.floor(Math.random() * titles.length)];
      const noise = noiseWords[Math.floor(Math.random() * noiseWords.length)];
      const swapped = Math.random() < 0.5;
      const duration = Math.random() < 0.15 ? null : 120 + Math.floor(Math.random() * 300);
      songs.push({
        id: `s${i}`,
        artist: swapped ? `${title} ${noise}`.trim() : artist,
        title: swapped ? artist : `${title} ${noise}`.trim(),
        duration,
      });
    }
    const optimized = toCanonicalShape(groupDuplicates(songs), songs.map((s) => s.id));
    const brute = bruteForceGroup(songs);
    assert.deepEqual(optimized, brute, `mismatch on trial ${trial}: ${JSON.stringify(songs)}`);
  }
});

test('groupDuplicates stays well under a second on an 8000-song synthetic library', () => {
  const songs = [];
  for (let i = 0; i < 8000; i++) {
    songs.push({ id: `perf-${i}`, artist: `Artist ${i % 400}`, title: `Title ${i % 400} variant ${i % 7}`, duration: 120 + (i % 300) });
  }
  const start = Date.now();
  groupDuplicates(songs);
  const elapsedMs = Date.now() - start;
  assert.ok(elapsedMs < 1000, `expected under 1000ms, took ${elapsedMs}ms`);
});
