const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Queue } = require('../src/queue');
const { keepQueue } = require('../src/queuePersistence');

class FakeOrchestrator extends EventEmitter {
  nowPlaying = null;
  getState() { return { nowPlaying: this.nowPlaying }; }
}
const index = { getById: (id) => (id === 'gone' ? undefined : { id }) };

test('the queue comes back after a restart, with the song that was playing first', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-queue-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'queue.json');

  const queue = new Queue();
  const orchestrator = new FakeOrchestrator();
  const { saved } = await keepQueue(queue, orchestrator, index, file);
  const first = queue.add('a', 'Anna', '🎤', 'phone-1');
  queue.add('gone', 'Max');
  queue.add('b', 'Max');
  orchestrator.nowPlaying = { ...first, title: 'A', startedAt: 5 };
  queue.remove(first.id);
  await saved();

  const restarted = new Queue();
  await keepQueue(restarted, new FakeOrchestrator(), index, file);
  const items = restarted.snapshot();
  assert.deepEqual(items.map((i) => i.songId), ['a', 'b']); // a song that is no longer there is left out
  assert.equal(items[0].addedBy, 'Anna');
  assert.equal(items[0].deviceId, 'phone-1');

  // Once everything was sung, nothing may come back.
  orchestrator.nowPlaying = null;
  for (const item of queue.snapshot()) queue.remove(item.id);
  await saved();
  const empty = new Queue();
  await keepQueue(empty, new FakeOrchestrator(), index, file);
  assert.deepEqual(empty.snapshot(), []);
});

test('a damaged file means an empty queue', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-queue-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'queue.json');
  await fs.writeFile(file, '[{"songId":');
  const queue = new Queue();
  await keepQueue(queue, new FakeOrchestrator(), index, file);
  assert.deepEqual(queue.snapshot(), []);
});
