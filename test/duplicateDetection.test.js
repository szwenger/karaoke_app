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
