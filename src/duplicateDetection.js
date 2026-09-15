//
// Cross-file "is this the same song, ripped by a different karaoke channel"
// detection — see docs/superpowers/specs/2026-09-15-duplicate-version-detection-design.md.
// Duration is deliberately NOT a correctness gate: channel intro/outro
// bumpers vary rip-to-rip, so a tight duration-equality check would miss real
// duplicates. The sole correctness signal is order-independent token overlap
// on `artist + title` — order-independence is what defeats the artist/title-swap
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

// ponytail: was a plain O(n^2) pairwise loop over every song pair; measured
// ~5s of event-loop block on a synthetic ~8000-song library (this project's
// own documented real-library scale, see docs/youtube-fallback.md) — long
// enough to stall the WS heartbeat and mpv IPC command timeouts, and it runs
// on every YouTube download (SongIndex.setSongs()), not just the boot scan.
// Three prunes, layered:
//   1. Songs with byte-identical normalized token sets are jaccard=1.0 by
//      construction (order-independence already collapses the artist/title
//      swap case into one set) — grouped for free via a hash map, zero
//      pairwise comparisons. Covers the common case: same wording once
//      normalized, no per-channel noise words.
//   2. Everything left over (one representative per distinct token set) is
//      compared pairwise only within a wide DURATION_BUCKET_SECONDS window —
//      this is the exact perf-only, never-a-correctness-gate use the design
//      spec explicitly sanctions. A song with unknown/null duration (ffprobe
//      failure) can't be safely bucketed away from anything, so it's always
//      compared against every other leftover song regardless of window —
//      only known-duration songs get this pruning applied.
//   3. Within whatever gets compared, jaccard(A,B) <= min(|A|,|B|)/max(|A|,|B|)
//      is a hard mathematical bound — a cheap integer comparison, checked
//      before the token-by-token jaccard() call, skips it whenever the bound
//      alone already proves the pair can't reach the threshold.
// Known, accepted trade-off from (2): a genuine duplicate pair whose
// durations differ by more than DURATION_BUCKET_SECONDS (e.g. a very long
// channel-intro/outro on one rip) and whose token sets aren't byte-identical
// could be missed. This is the spec's own pre-approved escape hatch, not a
// new risk — the wide window (90s, well above the spec's suggested ~30s) is
// deliberately generous against exactly that intro-length variance.
const DURATION_BUCKET_SECONDS = 90;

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

  // Prune 1: exact-token-set hash grouping.
  const indicesByCanonicalKey = new Map();
  for (let i = 0; i < songs.length; i++) {
    const key = [...tokenSets[i]].sort().join(' ');
    if (!indicesByCanonicalKey.has(key)) indicesByCanonicalKey.set(key, []);
    indicesByCanonicalKey.get(key).push(i);
  }
  for (const indices of indicesByCanonicalKey.values()) {
    for (let k = 1; k < indices.length; k++) union(indices[0], indices[k]);
  }

  // One representative per distinct canonical key — every other member of
  // that key's group has an identical token set and is already unioned to
  // it, so re-comparing them can't change the outcome.
  const representatives = [...indicesByCanonicalKey.values()].map((indices) => indices[0]);

  function maybeUnion(i, j) {
    const sizeI = tokenSets[i].size;
    const sizeJ = tokenSets[j].size;
    if (!sizeI || !sizeJ) return; // jaccard() already returns 0 for an empty set
    if (Math.min(sizeI, sizeJ) / Math.max(sizeI, sizeJ) < SIMILARITY_THRESHOLD) return; // prune 3
    if (jaccard(tokenSets[i], tokenSets[j]) >= SIMILARITY_THRESHOLD) union(i, j);
  }

  // Prune 2: duration bucketing among representatives, unknown-duration ones
  // always fully compared (never bucketed away).
  const withDuration = representatives.filter((i) => typeof songs[i].duration === 'number');
  const withoutDuration = representatives.filter((i) => typeof songs[i].duration !== 'number');
  withDuration.sort((a, b) => songs[a].duration - songs[b].duration);

  for (let a = 0; a < withoutDuration.length; a++) {
    for (let b = a + 1; b < withoutDuration.length; b++) maybeUnion(withoutDuration[a], withoutDuration[b]);
    for (const j of withDuration) maybeUnion(withoutDuration[a], j);
  }

  // Sliding window (two-pointer) over the duration-sorted representatives:
  // for each `a`, `windowStart` is the smallest index whose duration is
  // within DURATION_BUCKET_SECONDS of songs[a]'s duration; comparing `a`
  // against every index in [windowStart, a) covers every pair whose duration
  // gap is within the window exactly once (standard sliding-window pairing).
  let windowStart = 0;
  for (let a = 0; a < withDuration.length; a++) {
    while (songs[withDuration[a]].duration - songs[withDuration[windowStart]].duration > DURATION_BUCKET_SECONDS) windowStart++;
    for (let b = windowStart; b < a; b++) maybeUnion(withDuration[a], withDuration[b]);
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

module.exports = { groupDuplicates, normalizeTokens, jaccard };
