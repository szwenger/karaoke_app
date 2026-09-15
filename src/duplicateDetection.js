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
