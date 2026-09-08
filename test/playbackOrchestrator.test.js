const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PlaybackOrchestrator } = require('../src/playbackOrchestrator');
const { Queue } = require('../src/queue');
const { SongIndex } = require('../src/songIndex');
const { Settings } = require('../src/settings');

// Mirrors MpvClient's public surface used by the orchestrator: sendCommand()
// and 'event' emissions (see src/mpv.js). Real end-file delivery is
// end-to-end tested separately against a real spawned mpv — this fake lets
// these tests drive that event directly and deterministically.
function fakeMpv() {
  const mpv = new EventEmitter();
  mpv.calls = [];
  mpv.sendCommand = async (command) => {
    mpv.calls.push(command);
    return null;
  };
  // MpvClient.setProperty is a thin wrapper over sendCommand(['set_property', ...]) in
  // the real client (see src/mpv.js), but PlaybackOrchestrator calls .setProperty()
  // directly (matching src/playback.js's own pattern) — a fake missing this method
  // would throw "not a function" the moment setPaused/loadfile-cleanup runs.
  mpv.setProperty = async (name, value) => {
    mpv.calls.push(['set_property', name, value]);
    return null;
  };
  return mpv;
}

function endFile(mpv, reason = 'eof') {
  mpv.emit('event', { event: 'end-file', reason });
}

const SONGS = [
  { id: 'song-a', filePath: 'C:\\media\\A.mp4', title: 'Song A', artist: 'Artist A' },
  { id: 'song-b', filePath: 'C:\\media\\B.mp4', title: 'Song B', artist: 'Artist B' },
];

function setup({ autoAdvance = true, idleScreenPath = null } = {}) {
  const mpv = fakeMpv();
  const queue = new Queue();
  const songIndex = new SongIndex(SONGS);
  const settings = new Settings();
  if (!autoAdvance) settings.update({ autoAdvance: false });
  const orchestrator = new PlaybackOrchestrator(mpv, queue, songIndex, settings, idleScreenPath);
  return { mpv, queue, songIndex, settings, orchestrator };
}

test('adding to an empty queue auto-loads it when auto-advance is on (default)', async () => {
  const { mpv, queue, orchestrator } = setup();
  const events = [];
  orchestrator.on('change', (state) => events.push(state));

  queue.add('song-a');
  await new Promise((r) => setImmediate(r)); // let the async #tryAdvance settle

  assert.deepEqual(mpv.calls, [
    ['loadfile', 'C:\\media\\A.mp4', 'replace'],
    ['set_property', 'pause', false],
    ['set_property', 'loop-file', 'no'],
  ]);
  assert.equal(orchestrator.getState().nowPlaying.songId, 'song-a');
  assert.equal(queue.snapshot().length, 0, 'the now-playing song should be dequeued, not just marked');
  assert.equal(events.at(-1).nowPlaying.songId, 'song-a');
});

test('a second song added while one is playing waits in the queue, not double-loaded', async () => {
  const { mpv, queue, orchestrator } = setup();
  queue.add('song-a');
  await new Promise((r) => setImmediate(r));
  queue.add('song-b');
  await new Promise((r) => setImmediate(r));

  assert.equal(mpv.calls.length, 3, 'only the first song should have been loaded so far (loadfile + its pause/loop-file reset)');
  assert.equal(orchestrator.getState().nowPlaying.songId, 'song-a');
  assert.equal(queue.snapshot().length, 1);
});

test('natural end-of-file advances to the next queued song when auto-advance is on', async () => {
  const { mpv, queue, orchestrator } = setup();
  queue.add('song-a');
  queue.add('song-b');
  await new Promise((r) => setImmediate(r));

  endFile(mpv, 'eof');
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(mpv.calls, [
    ['loadfile', 'C:\\media\\A.mp4', 'replace'],
    ['set_property', 'pause', false],
    ['set_property', 'loop-file', 'no'],
    ['loadfile', 'C:\\media\\B.mp4', 'replace'],
    ['set_property', 'pause', false],
    ['set_property', 'loop-file', 'no'],
  ]);
  assert.equal(orchestrator.getState().nowPlaying.songId, 'song-b');
});

test('with auto-advance off, adding to the queue does not start playback', async () => {
  const { mpv, queue, orchestrator } = setup({ autoAdvance: false });
  queue.add('song-a');
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(mpv.calls, []);
  assert.equal(orchestrator.getState().nowPlaying, null);
});

test('with auto-advance off, next() explicitly starts the first queued song', async () => {
  const { mpv, queue, orchestrator } = setup({ autoAdvance: false });
  queue.add('song-a');
  await orchestrator.next();

  assert.deepEqual(mpv.calls, [
    ['loadfile', 'C:\\media\\A.mp4', 'replace'],
    ['set_property', 'pause', false],
    ['set_property', 'loop-file', 'no'],
  ]);
  assert.equal(orchestrator.getState().nowPlaying.songId, 'song-a');
});

test('with auto-advance off, natural end-of-file does NOT auto-load the next song', async () => {
  const { mpv, queue, orchestrator } = setup({ autoAdvance: false });
  queue.add('song-a');
  queue.add('song-b');
  await orchestrator.next(); // manually start song-a

  endFile(mpv, 'eof');
  await new Promise((r) => setImmediate(r));

  assert.equal(orchestrator.getState().nowPlaying, null);
  assert.equal(queue.snapshot().length, 1, 'song-b should still be waiting, not auto-started');
  assert.equal(mpv.calls.length, 3, 'only the manual start (loadfile + its pause/loop-file reset), no auto-load after it ended');
});

test('next() while something is playing stops it, which then advances regardless of auto-advance', async () => {
  const { mpv, queue, orchestrator } = setup({ autoAdvance: false });
  queue.add('song-a');
  queue.add('song-b');
  await orchestrator.next(); // start song-a manually

  const nextPromise = orchestrator.next(); // skip song-a
  await nextPromise;
  assert.ok(mpv.calls.some((c) => c[0] === 'stop'));

  // The real MpvClient would emit end-file itself once mpv confirms the
  // stop; simulate that here.
  endFile(mpv, 'stop');
  await new Promise((r) => setImmediate(r));

  assert.equal(orchestrator.getState().nowPlaying.songId, 'song-b');
});

test('turning auto-advance on with a non-empty, idle queue starts playback immediately', async () => {
  const { mpv, queue, settings, orchestrator } = setup({ autoAdvance: false });
  queue.add('song-a');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(mpv.calls, []); // confirm nothing started yet

  settings.update({ autoAdvance: true });
  await new Promise((r) => setImmediate(r));

  assert.equal(orchestrator.getState().nowPlaying.songId, 'song-a');
});

test('a queued songId that no longer resolves in the song index is skipped, not stuck on forever', async () => {
  const { mpv, queue, orchestrator } = setup();
  queue.add('song-does-not-exist');
  queue.add('song-a');
  await new Promise((r) => setImmediate(r));

  assert.equal(orchestrator.getState().nowPlaying.songId, 'song-a');
  assert.deepEqual(mpv.calls, [
    ['loadfile', 'C:\\media\\A.mp4', 'replace'],
    ['set_property', 'pause', false],
    ['set_property', 'loop-file', 'no'],
  ]);
});

test('an mpv load failure clears nowPlaying instead of leaving stale "now playing" state', async () => {
  const { mpv, queue, orchestrator } = setup();
  mpv.sendCommand = async () => {
    throw new Error('mpv IPC not connected');
  };
  queue.add('song-a');
  await new Promise((r) => setImmediate(r));

  assert.equal(orchestrator.getState().nowPlaying, null);
});

test('works with no mpv client at all (mpv unavailable) without throwing', async () => {
  const queue = new Queue();
  const songIndex = new SongIndex(SONGS);
  const settings = new Settings();
  const orchestrator = new PlaybackOrchestrator(null, queue, songIndex, settings);

  queue.add('song-a');
  await new Promise((r) => setImmediate(r));
  assert.equal(orchestrator.getState().nowPlaying, null);
  await orchestrator.next(); // should not throw
});

test('setPaused() rejects a non-boolean input', async () => {
  const { orchestrator } = setup();
  await assert.rejects(() => orchestrator.setPaused('yes'), RangeError);
});

test('setPaused() no-ops (no mpv call, no throw) when nothing is playing', async () => {
  const { mpv, orchestrator } = setup();
  const result = await orchestrator.setPaused(true);
  assert.deepEqual(mpv.calls, []);
  assert.equal(result.paused, false);
  assert.equal(orchestrator.getState().paused, false);
});

test('setPaused() no-ops without throwing when there is no mpv client at all', async () => {
  const queue = new Queue();
  const songIndex = new SongIndex(SONGS);
  const settings = new Settings();
  const orchestrator = new PlaybackOrchestrator(null, queue, songIndex, settings);
  await orchestrator.setPaused(true); // should not throw, nothing is playing anyway
});

test('setPaused() pauses/resumes mpv and updates getState().paused while something is playing', async () => {
  const { mpv, queue, orchestrator } = setup();
  queue.add('song-a');
  await new Promise((r) => setImmediate(r));
  mpv.calls = []; // ignore the initial loadfile/pause-reset calls

  const paused = await orchestrator.setPaused(true);
  assert.equal(paused.paused, true);
  assert.equal(orchestrator.getState().paused, true);
  assert.deepEqual(mpv.calls, [['set_property', 'pause', true]]);

  const resumed = await orchestrator.setPaused(false);
  assert.equal(resumed.paused, false);
  assert.deepEqual(mpv.calls, [
    ['set_property', 'pause', true],
    ['set_property', 'pause', false],
  ]);
});

test('loading a new song after a pause resets paused to false', async () => {
  const { mpv, queue, orchestrator } = setup();
  queue.add('song-a');
  queue.add('song-b');
  await new Promise((r) => setImmediate(r));

  await orchestrator.setPaused(true);
  assert.equal(orchestrator.getState().paused, true);

  await orchestrator.next(); // skip song-a while paused
  endFile(mpv, 'stop');
  await new Promise((r) => setImmediate(r));

  assert.equal(orchestrator.getState().nowPlaying.songId, 'song-b');
  assert.equal(orchestrator.getState().paused, false);
});

// The idle screen (src/idleScreen.js) is what replaced the separate
// public/host.html browser window — mpv itself shows it whenever nothing's
// playing, and swaps to the real song via the same loadfile mechanism.

const IDLE_PATH = 'C:\\media\\idle.mp4';

test('initialize() with an empty queue loads the idle screen', async () => {
  const { mpv, orchestrator } = setup({ idleScreenPath: IDLE_PATH });
  await orchestrator.initialize();
  assert.deepEqual(mpv.calls, [
    ['loadfile', IDLE_PATH, 'replace'],
    ['set_property', 'loop-file', 'inf'],
  ]);
});

test('initialize() with a non-empty queue and auto-advance on starts playing instead of showing idle', async () => {
  const { mpv, queue, orchestrator } = setup({ idleScreenPath: IDLE_PATH });
  queue.add('song-a'); // synchronously kicks off its own #tryAdvance() via the queue's 'change' listener
  await orchestrator.initialize(); // should see #nowPlaying already set and no-op
  // The queue.add()-triggered #tryAdvance() above is a separate, still-in-flight
  // chain of awaits (loadfile -> pause reset -> loop-file reset) that initialize()
  // merely no-ops alongside, not something it waits on — flush microtasks so all
  // three of its calls land before asserting, same as every other test here that
  // waits on a #tryAdvance() triggered by a raw queue mutation.
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(mpv.calls, [
    ['loadfile', 'C:\\media\\A.mp4', 'replace'],
    ['set_property', 'pause', false],
    ['set_property', 'loop-file', 'no'],
  ]);
});

test('the idle screen is replaced the moment a song is queued', async () => {
  const { mpv, queue, orchestrator } = setup({ idleScreenPath: IDLE_PATH });
  await orchestrator.initialize();
  mpv.calls = [];

  queue.add('song-a');
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(mpv.calls, [
    ['loadfile', 'C:\\media\\A.mp4', 'replace'],
    ['set_property', 'pause', false],
    ['set_property', 'loop-file', 'no'],
  ]);
});

test('the idle screen reloads once a song ends and the queue is empty again (auto-advance on)', async () => {
  const { mpv, queue, orchestrator } = setup({ idleScreenPath: IDLE_PATH });
  queue.add('song-a');
  await new Promise((r) => setImmediate(r));
  mpv.calls = [];

  endFile(mpv, 'eof');
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(mpv.calls, [
    ['loadfile', IDLE_PATH, 'replace'],
    ['set_property', 'loop-file', 'inf'],
  ]);
});

test('the idle screen reloads once a song ends with auto-advance off too', async () => {
  const { mpv, queue, orchestrator } = setup({ autoAdvance: false, idleScreenPath: IDLE_PATH });
  queue.add('song-a');
  await orchestrator.next(); // manual start, since auto-advance is off
  mpv.calls = [];

  endFile(mpv, 'eof');
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(mpv.calls, [
    ['loadfile', IDLE_PATH, 'replace'],
    ['set_property', 'loop-file', 'inf'],
  ]);
});

test('the idle screen is not redundantly reloaded while already showing', async () => {
  const { mpv, queue, orchestrator } = setup({ idleScreenPath: IDLE_PATH });
  await orchestrator.initialize();
  mpv.calls = [];

  queue.add('song-x'); // resolves to nothing, so #tryAdvance falls back to the empty-queue branch again
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(mpv.calls, [], 'no second loadfile for the idle screen while it is already showing');
});

// Regression coverage for a real bug found live: mpv auto-respawning after a
// crash (see server.js's launchMpvProcess) resulted in a brand-new process
// with nothing loaded, but the orchestrator still thought the idle screen
// was showing (stale from the dead process) and silently skipped reloading
// it — the TV just stayed blank after every respawn.
test('a disconnect resets playback state so a respawned mpv gets a fresh initialize()', async () => {
  const { mpv, orchestrator } = setup({ idleScreenPath: IDLE_PATH });
  await orchestrator.initialize();
  assert.equal(orchestrator.getState().nowPlaying, null);

  mpv.emit('disconnect');
  mpv.calls = [];

  // Simulates server.js calling initialize() again from mpv's 'connect'
  // handler once the respawned process reconnects.
  await orchestrator.initialize();
  assert.deepEqual(mpv.calls, [
    ['loadfile', IDLE_PATH, 'replace'],
    ['set_property', 'loop-file', 'inf'],
  ]);
});

test('a disconnect while a song is playing clears nowPlaying instead of leaving stale state', async () => {
  const { mpv, queue, orchestrator } = setup({ idleScreenPath: IDLE_PATH });
  queue.add('song-a');
  await new Promise((r) => setImmediate(r));
  assert.equal(orchestrator.getState().nowPlaying.songId, 'song-a');

  mpv.emit('disconnect');

  assert.equal(orchestrator.getState().nowPlaying, null);
});

test('with no idleScreenPath configured, an empty queue is a no-op (today\'s status quo)', async () => {
  const { mpv, orchestrator } = setup();
  await orchestrator.initialize();
  assert.deepEqual(mpv.calls, []);
});

test('nowPlaying carries hasThumbnail through from the resolved song record', async () => {
  const mpv = fakeMpv();
  const queue = new Queue();
  const songIndex = new SongIndex([{ ...SONGS[0], hasThumbnail: true }]);
  const settings = new Settings();
  const orchestrator = new PlaybackOrchestrator(mpv, queue, songIndex, settings);

  queue.add('song-a');
  await new Promise((r) => setImmediate(r));

  assert.equal(orchestrator.getState().nowPlaying.hasThumbnail, true);
});
