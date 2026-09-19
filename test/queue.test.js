const test = require('node:test');
const assert = require('node:assert/strict');
const { Queue, ConflictError } = require('../src/queue');

test('add appends in FIFO order and emits change', () => {
  const queue = new Queue();
  const events = [];
  queue.on('change', (snapshot) => events.push(snapshot.length));

  const a = queue.add('song-a', 'alice');
  const b = queue.add('song-b', 'bob');

  assert.deepEqual(queue.snapshot().map((i) => i.id), [a.id, b.id]);
  assert.deepEqual(events, [1, 2]);
});

test('add stores an optional avatar alongside addedBy, both defaulting to null', () => {
  const queue = new Queue();
  const withIdentity = queue.add('song-a', 'alice', 'avatar-01.jfif');
  const withoutIdentity = queue.add('song-b');

  assert.equal(withIdentity.addedBy, 'alice');
  assert.equal(withIdentity.avatar, 'avatar-01.jfif');
  assert.equal(withoutIdentity.addedBy, null);
  assert.equal(withoutIdentity.avatar, null);
});

test('add stores an optional hidden deviceId, defaulting to null', () => {
  const queue = new Queue();
  const withDevice = queue.add('song-a', 'alice', null, 'device-123');
  const withoutDevice = queue.add('song-b');

  assert.equal(withDevice.deviceId, 'device-123');
  assert.equal(withoutDevice.deviceId, null);
});

test('get looks up an item by id, returning null for unknown id', () => {
  const queue = new Queue();
  const a = queue.add('song-a', 'alice', null, 'device-123');

  assert.equal(queue.get(a.id).deviceId, 'device-123');
  assert.equal(queue.get('missing'), null);
});

test('remove drops the item and returns false for unknown id', () => {
  const queue = new Queue();
  const a = queue.add('song-a');
  const removed = queue.remove(a.id);
  assert.equal(removed, true);
  assert.equal(queue.snapshot().length, 0);
  assert.equal(queue.remove('nonexistent'), false);
});

test('reorder accepts a permutation of current ids', () => {
  const queue = new Queue();
  const a = queue.add('song-a');
  const b = queue.add('song-b');
  const c = queue.add('song-c');

  const snapshot = queue.reorder([c.id, a.id, b.id]);
  assert.deepEqual(snapshot.map((i) => i.id), [c.id, a.id, b.id]);
});

test('reorder rejects a stale set (race-safety)', () => {
  const queue = new Queue();
  const a = queue.add('song-a');
  const b = queue.add('song-b');
  queue.add('song-c'); // concurrent add the reordering client didn't know about

  assert.throws(() => queue.reorder([b.id, a.id]), ConflictError);
});

test('reorder rejects duplicate or unknown ids', () => {
  const queue = new Queue();
  const a = queue.add('song-a');
  assert.throws(() => queue.reorder([a.id, a.id]), ConflictError);
  assert.throws(() => queue.reorder(['not-a-real-id']), ConflictError);
});

test('round-robin order mode interleaves by singer instead of appending to the end', () => {
  const queue = new Queue();
  const a1 = queue.add('song-a1', 'alice', null, 'device-a', 'round-robin');
  const a2 = queue.add('song-a2', 'alice', null, 'device-a', 'round-robin');
  const a3 = queue.add('song-a3', 'alice', null, 'device-a', 'round-robin');
  // Bob's first song should slot in right after Alice's first, not behind all 3.
  const b1 = queue.add('song-b1', 'bob', null, 'device-b', 'round-robin');
  // Carol's first song should slot in right after Bob's first, ahead of Alice's 2nd/3rd.
  const c1 = queue.add('song-c1', 'carol', null, 'device-c', 'round-robin');

  assert.deepEqual(queue.snapshot().map((i) => i.id), [a1.id, b1.id, c1.id, a2.id, a3.id]);
});

test('fifo order mode (the default) ignores deviceId and always appends', () => {
  const queue = new Queue();
  const a1 = queue.add('song-a1', 'alice', null, 'device-a');
  const a2 = queue.add('song-a2', 'alice', null, 'device-a');
  const b1 = queue.add('song-b1', 'bob', null, 'device-b');

  assert.deepEqual(queue.snapshot().map((i) => i.id), [a1.id, a2.id, b1.id]);
});

test('round-robin mode treats items with no deviceId as fifo among themselves', () => {
  const queue = new Queue();
  const a1 = queue.add('song-a1', 'alice', null, 'device-a', 'round-robin');
  const a2 = queue.add('song-a2', 'alice', null, 'device-a', 'round-robin');
  const anon1 = queue.add('song-anon1', null, null, null, 'round-robin');
  const anon2 = queue.add('song-anon2', null, null, null, 'round-robin');

  // Each anonymous add counts as round 1 (no identity to detect repeats), so
  // both land ahead of Alice's 2nd song but stay in FIFO order relative to
  // each other.
  assert.deepEqual(queue.snapshot().map((i) => i.id), [a1.id, anon1.id, anon2.id, a2.id]);
});
