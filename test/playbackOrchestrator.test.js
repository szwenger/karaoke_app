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
  // #renderOverlay's nowPlaying branch calls mpv.getProperty('osd-dimensions')
  // directly (see src/playbackOrchestrator.js's qrAspectCorrectionStyle
  // wiring) — a fake missing this would throw "not a function" the moment
  // the corner join-QR tries to render. Defaults to a plain 16:9 size (no
  // aspect correction needed); tests that care about a specific window size
  // override mpv.getProperty directly.
  mpv.getProperty = async (name) => (name === 'osd-dimensions' ? { w: 1920, h: 1080 } : null);
  return mpv;
}

function endFile(mpv, reason = 'eof') {
  mpv.emit('event', { event: 'end-file', reason });
}

const SONGS = [
  { id: 'song-a', filePath: 'C:\\media\\A.mp4', title: 'Song A', artist: 'Artist A' },
  { id: 'song-b', filePath: 'C:\\media\\B.mp4', title: 'Song B', artist: 'Artist B' },
];

// Mirrors IdleOverlay's public surface (render()/clear(), see
// src/idleOverlay.js) without touching a real browser or mpv IPC call —
// these tests only care whether/when the orchestrator asks for a render,
// not what IdleOverlay itself does with it (that's covered separately by
// test/idleOverlay.test.js's pure pngBufferToBgra coverage plus real-mpv
// verification).
function fakeIdleOverlay() {
  const overlay = { renderCalls: [], clearCalls: 0 };
  overlay.render = async (mpv, html) => {
    overlay.renderCalls.push(html);
    return true;
  };
  overlay.clear = async () => {
    overlay.clearCalls += 1;
  };
  return overlay;
}

function setup({ autoAdvance = true, idleScreenPath = null, idleOverlay = null, qrInfo, statsLog = null } = {}) {
  const mpv = fakeMpv();
  const queue = new Queue();
  const songIndex = new SongIndex(SONGS);
  const settings = new Settings();
  if (!autoAdvance) settings.update({ autoAdvance: false });
  const orchestrator = new PlaybackOrchestrator(
    mpv,
    queue,
    songIndex,
    settings,
    idleScreenPath,
    idleOverlay,
    qrInfo,
    statsLog,
  );
  return { mpv, queue, songIndex, settings, orchestrator };
}

// Mirrors StatsLog's public surface used by the orchestrator (see
// src/statsLog.js) — these tests only care whether/when a play gets
// recorded, not the real aggregation logic (covered by test/statsLog.test.js).
function fakeStatsLog() {
  return {
    recorded: [],
    recordPlay(entry) {
      this.recorded.push(entry);
      return Promise.resolve(entry);
    },
  };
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
    ['set_property', 'volume', 100],
  ]);
  assert.equal(orchestrator.getState().nowPlaying.songId, 'song-a');
  assert.equal(queue.snapshot().length, 0, 'the now-playing song should be dequeued, not just marked');
  assert.equal(events.at(-1).nowPlaying.songId, 'song-a');
});

// Root-cause reproduction for a reported bug (fixed in
// src/server.js's queue.on('change')
// broadcast listener): a queue row for the now-playing song stayed visibly
// rendered even with the now-playing bar shown, because a WS broadcast
// listener trusting the *argument* an EventEmitter 'change' listener
// receives can observe a stale value. Sequence: queue.add() emits 'change'
// with a snapshot that still includes the item; the orchestrator's own
// internal listener (registered first, at construction — same order as
// main()'s real boot) synchronously reenters via #tryAdvance() ->
// queue.remove() -> a nested 'change' emit with the *correct*, now-empty
// snapshot, delivered to every listener (including a same-tick queue.on
// registered here) before the outer emit() call even reaches its second
// listener. That second listener then finally runs for the ORIGINAL
// queue.add() emit — with the snapshot argument captured back when the item
// was still queued, now stale.
//
// This asserts the fix pattern: a listener that reads queue.snapshot() fresh
// at call time (instead of trusting the emitted argument) never observes
// that stale value, even though it's still invoked twice for one add() — see
// src/server.js for the real listener using this exact pattern, and
// test/server.test.js for the same regression guarded end-to-end over a real
// WebSocket connection.
test('a queue listener reading queue.snapshot() fresh never sees a stale pre-removal snapshot despite reentrant emits', async () => {
  const { queue, orchestrator } = setup();
  const events = [];
  queue.on('change', () => events.push({ type: 'queue', snapshot: queue.snapshot() }));
  orchestrator.on('change', (state) => events.push({ type: 'nowPlaying', state }));

  queue.add('song-a');
  await new Promise((r) => setImmediate(r)); // let the async #tryAdvance settle

  // Sanity: this listener really is invoked more than once for the single
  // add() call (the reentrancy this test is about) — if this ever drops to
  // 1, the scenario below no longer exercises the hazard at all.
  assert.ok(events.filter((e) => e.type === 'queue').length >= 2, 'expected at least the nested remove() emit plus the original add() emit to both reach this listener');

  let lastQueueSnapshot = [];
  let lastNowPlaying = null;
  for (const event of events) {
    if (event.type === 'queue') lastQueueSnapshot = event.snapshot;
    else lastNowPlaying = event.state.nowPlaying;
    if (lastNowPlaying) {
      assert.equal(
        lastQueueSnapshot.some((item) => item.songId === lastNowPlaying.songId),
        false,
        'the now-playing song must not still appear in the most recently broadcast queue snapshot',
      );
    }
  }
  assert.equal(lastNowPlaying?.songId, 'song-a');
});

test('a second song added while one is playing waits in the queue, not double-loaded', async () => {
  const { mpv, queue, orchestrator } = setup();
  queue.add('song-a');
  await new Promise((r) => setImmediate(r));
  queue.add('song-b');
  await new Promise((r) => setImmediate(r));

  assert.equal(mpv.calls.length, 4, 'only the first song should have been loaded so far (loadfile + its pause/loop-file/volume reset)');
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
    ['set_property', 'volume', 100],
    ['loadfile', 'C:\\media\\B.mp4', 'replace'],
    ['set_property', 'pause', false],
    ['set_property', 'loop-file', 'no'],
    ['set_property', 'volume', 100],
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
    ['set_property', 'volume', 100],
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
  assert.equal(mpv.calls.length, 4, 'only the manual start (loadfile + its pause/loop-file/volume reset), no auto-load after it ended');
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
    ['set_property', 'volume', 100],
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
    ['set_property', 'volume', 100],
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
    ['set_property', 'volume', 100],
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

// Debounced (see OVERLAY_REFRESH_DEBOUNCE_MS in src/playbackOrchestrator.js),
// so these wait out the real delay rather than flushing microtasks — same
// tradeoff this file already makes elsewhere for real-timing behavior.
const OVERLAY_SETTLE_MS = 450;

test('entering the idle screen renders the overlay with the current queue', async () => {
  const idleOverlay = fakeIdleOverlay();
  // autoAdvance: false so queueing songs doesn't immediately start playing
  // them (see setup()'s default) — this test wants songs sitting in the
  // queue while idle, not actually playing.
  const { orchestrator, queue } = setup({ autoAdvance: false, idleScreenPath: IDLE_PATH, idleOverlay });
  queue.add('song-a');
  queue.add('song-b');

  await orchestrator.initialize();
  await new Promise((r) => setTimeout(r, OVERLAY_SETTLE_MS));

  assert.equal(idleOverlay.renderCalls.length, 1);
  assert.match(idleOverlay.renderCalls[0], /Song A/);
  assert.match(idleOverlay.renderCalls[0], /Song B/);
});

test('a burst of queue changes coalesces into one overlay render, not one per change', async () => {
  const idleOverlay = fakeIdleOverlay();
  // autoAdvance: false, same reason as the test above — these queue
  // mutations should only affect the overlay, not actually start playback.
  const { orchestrator, queue } = setup({ autoAdvance: false, idleScreenPath: IDLE_PATH, idleOverlay });
  await orchestrator.initialize();
  await new Promise((r) => setTimeout(r, OVERLAY_SETTLE_MS));
  idleOverlay.renderCalls = [];

  queue.add('song-a');
  queue.add('song-b');
  const removed = queue.snapshot()[0].id;
  queue.remove(removed);
  await new Promise((r) => setTimeout(r, OVERLAY_SETTLE_MS));

  assert.equal(idleOverlay.renderCalls.length, 1, 'three rapid changes should coalesce into a single debounced render');
});

test('a real song starting clears the overlay and does not render it again until idle', async () => {
  const idleOverlay = fakeIdleOverlay();
  const { orchestrator, queue } = setup({ idleScreenPath: IDLE_PATH, idleOverlay });
  await orchestrator.initialize();
  await new Promise((r) => setTimeout(r, OVERLAY_SETTLE_MS));
  idleOverlay.renderCalls = [];

  queue.add('song-a');
  await new Promise((r) => setImmediate(r));
  assert.equal(idleOverlay.clearCalls, 1);

  await new Promise((r) => setTimeout(r, OVERLAY_SETTLE_MS));
  assert.equal(idleOverlay.renderCalls.length, 0, 'no overlay render while a real song is playing');
});

// Regression coverage for a real bug found live at a party: the overlay
// stayed stuck on top of a playing song for the whole song, only going away
// at the next intermission/idle render. Root cause: a debounced overlay
// render that had already fired and was mid-flight (past clearTimeout's
// reach) when a real song started could land its overlay-add on mpv *after*
// #tryAdvance's own clear() — this simulates exactly that ordering by
// holding render() open until after the song has already started.
test('a render already in flight when a song starts does not leave the overlay stuck for the song', async () => {
  const idleOverlay = fakeIdleOverlay();
  let resolveRender;
  idleOverlay.render = (mpv, html) =>
    new Promise((resolve) => {
      resolveRender = () => {
        idleOverlay.renderCalls.push(html);
        resolve(true);
      };
    });
  const { orchestrator, queue } = setup({ idleScreenPath: IDLE_PATH, idleOverlay });

  await orchestrator.initialize(); // empty queue, autoAdvance on (default) -> shows idle screen, schedules a render
  await new Promise((r) => setTimeout(r, OVERLAY_SETTLE_MS)); // debounce fires, render() is now pending
  assert.equal(idleOverlay.renderCalls.length, 0, 'render should be in flight, not yet resolved');

  queue.add('song-a'); // starts a real song while the render above is still stuck mid-flight
  await new Promise((r) => setImmediate(r));
  assert.equal(idleOverlay.clearCalls, 1, 'tryAdvance clears immediately when the song starts');

  resolveRender(); // the stale render's overlay-add finally lands on mpv, after the song already started
  await new Promise((r) => setImmediate(r));

  assert.equal(
    idleOverlay.clearCalls,
    2,
    'the stale render must clean up after itself once it lands, not leave the overlay stuck for the rest of the song',
  );
});

// Live-test feedback: a small "scan to join"
// corner QR while a real song is playing, gated by
// settings.showJoinQrDuringPlayback (default off).
test('a song starting renders a small corner join QR when showJoinQrDuringPlayback is on', async () => {
  const idleOverlay = fakeIdleOverlay();
  const { orchestrator, queue, settings } = setup({
    idleScreenPath: IDLE_PATH,
    idleOverlay,
    qrInfo: { url: 'http://192.168.1.50:3000' },
  });
  settings.update({ showJoinQrDuringPlayback: true });
  await orchestrator.initialize();
  await new Promise((r) => setTimeout(r, OVERLAY_SETTLE_MS));
  idleOverlay.renderCalls = [];

  queue.add('song-a');
  await new Promise((r) => setTimeout(r, OVERLAY_SETTLE_MS));

  assert.equal(idleOverlay.renderCalls.length, 1);
  assert.match(idleOverlay.renderCalls[0], /join-qr-card/);
});

test('no corner join QR renders while a song plays when showJoinQrDuringPlayback is off (default)', async () => {
  const idleOverlay = fakeIdleOverlay();
  const { orchestrator, queue } = setup({
    idleScreenPath: IDLE_PATH,
    idleOverlay,
    qrInfo: { url: 'http://192.168.1.50:3000' },
  });
  await orchestrator.initialize();
  await new Promise((r) => setTimeout(r, OVERLAY_SETTLE_MS));
  idleOverlay.renderCalls = [];

  queue.add('song-a');
  await new Promise((r) => setTimeout(r, OVERLAY_SETTLE_MS));

  assert.equal(idleOverlay.renderCalls.length, 0);
});

test('no corner join QR renders when the setting is on but no join URL is known', async () => {
  const idleOverlay = fakeIdleOverlay();
  const { orchestrator, queue, settings } = setup({ idleScreenPath: IDLE_PATH, idleOverlay });
  settings.update({ showJoinQrDuringPlayback: true }); // qrInfo has no url (default setup())
  await orchestrator.initialize();
  await new Promise((r) => setTimeout(r, OVERLAY_SETTLE_MS));
  idleOverlay.renderCalls = [];

  queue.add('song-a');
  await new Promise((r) => setTimeout(r, OVERLAY_SETTLE_MS));

  assert.equal(idleOverlay.renderCalls.length, 0);
});

test('setConnectedCount() refreshes the overlay while idle, and is reflected in its content', async () => {
  const idleOverlay = fakeIdleOverlay();
  const { orchestrator } = setup({ idleScreenPath: IDLE_PATH, idleOverlay });
  await orchestrator.initialize();
  await new Promise((r) => setTimeout(r, OVERLAY_SETTLE_MS));

  orchestrator.setConnectedCount(4);
  await new Promise((r) => setTimeout(r, OVERLAY_SETTLE_MS));

  assert.match(idleOverlay.renderCalls.at(-1), /4 connected/);
});

test('setConnectedCount() does not render the overlay while a song is playing', async () => {
  const idleOverlay = fakeIdleOverlay();
  const { orchestrator, queue } = setup({ idleOverlay });
  queue.add('song-a');
  await new Promise((r) => setImmediate(r));
  assert.equal(orchestrator.getState().nowPlaying.songId, 'song-a');

  orchestrator.setConnectedCount(2);
  await new Promise((r) => setTimeout(r, OVERLAY_SETTLE_MS));

  assert.equal(idleOverlay.renderCalls.length, 0);
});

test('with no idleOverlay configured, none of the above throws (today\'s no-op default)', async () => {
  const { orchestrator, queue } = setup({ idleScreenPath: IDLE_PATH });
  await orchestrator.initialize();
  orchestrator.setConnectedCount(5);
  queue.add('song-a');
  await new Promise((r) => setImmediate(r));
});

// Regression coverage for a real bug found live: overlay-add's dw/dh (see
// idleOverlay.js) is a one-shot value baked in at push time — resizing a
// real mpv window left the overlay's text/QR captions at their old
// scale/position while the correctly-rescaling background moved underneath
// them. Observing osd-dimensions and re-rendering on change fixes this.
test('initialize() observes osd-dimensions only when an idle overlay is configured', async () => {
  const withOverlay = setup({ idleScreenPath: IDLE_PATH, idleOverlay: fakeIdleOverlay() });
  await withOverlay.orchestrator.initialize();
  assert.ok(
    withOverlay.mpv.calls.some((c) => c[0] === 'observe_property' && c[2] === 'osd-dimensions'),
    'should observe osd-dimensions when an overlay exists to keep in sync',
  );

  const withoutOverlay = setup({ idleScreenPath: IDLE_PATH });
  await withoutOverlay.orchestrator.initialize();
  assert.ok(
    !withoutOverlay.mpv.calls.some((c) => c[0] === 'observe_property'),
    'no point observing anything when there is no overlay to re-render',
  );
});

test('an osd-dimensions property-change re-renders the overlay while idle', async () => {
  const idleOverlay = fakeIdleOverlay();
  const { mpv, orchestrator } = setup({ idleScreenPath: IDLE_PATH, idleOverlay });
  await orchestrator.initialize();
  await new Promise((r) => setTimeout(r, OVERLAY_SETTLE_MS));
  idleOverlay.renderCalls = [];

  mpv.emit('event', { event: 'property-change', name: 'osd-dimensions', data: { w: 2560, h: 1440 } });
  await new Promise((r) => setTimeout(r, OVERLAY_SETTLE_MS));

  assert.equal(idleOverlay.renderCalls.length, 1);
});

test('an osd-dimensions property-change renders nothing while playing when the corner QR is off (default)', async () => {
  const idleOverlay = fakeIdleOverlay();
  const { mpv, queue, orchestrator } = setup({ idleScreenPath: IDLE_PATH, idleOverlay });
  queue.add('song-a');
  await new Promise((r) => setImmediate(r));
  assert.equal(orchestrator.getState().nowPlaying.songId, 'song-a');

  mpv.emit('event', { event: 'property-change', name: 'osd-dimensions', data: { w: 2560, h: 1440 } });
  await new Promise((r) => setTimeout(r, OVERLAY_SETTLE_MS));

  // #renderOverlay() itself still short-circuits here (showJoinQrDuringPlayback
  // is off) — this is NOT the same thing as the resize being ignored while
  // playing (see the next test for that, a real bug fixed 2026-09-20).
  assert.equal(idleOverlay.renderCalls.length, 0);
});

// Real bug (2026-09-20 live feedback): moving/resizing the mpv window mid-
// song left the corner join-QR badge stuck at its old overlay-add dw/dh,
// landing it in the wrong place — because this handler used to unconditionally
// skip rescheduling a render while `nowPlaying`, a leftover from before the
// corner-QR feature existed. It must now re-render (and pick up fresh
// dimensions on the next overlay-add push, see idleOverlay.js) same as idle.
test('an osd-dimensions property-change re-renders the corner join QR while playing (showJoinQrDuringPlayback on)', async () => {
  const idleOverlay = fakeIdleOverlay();
  const { mpv, queue, orchestrator, settings } = setup({
    idleScreenPath: IDLE_PATH,
    idleOverlay,
    qrInfo: { url: 'http://192.168.1.50:3000' },
  });
  settings.update({ showJoinQrDuringPlayback: true });
  queue.add('song-a');
  await new Promise((r) => setTimeout(r, OVERLAY_SETTLE_MS));
  idleOverlay.renderCalls = [];

  mpv.emit('event', { event: 'property-change', name: 'osd-dimensions', data: { w: 2560, h: 1440 } });
  await new Promise((r) => setTimeout(r, OVERLAY_SETTLE_MS));

  assert.equal(idleOverlay.renderCalls.length, 1);
  assert.match(idleOverlay.renderCalls[0], /join-qr-card/);
});

test('changing the Wi-Fi details during a song redraws the corner codes', async () => {
  const idleOverlay = fakeIdleOverlay();
  const url = 'http://192.168.1.50:3000';
  const { queue, orchestrator, settings } = setup({
    idleScreenPath: IDLE_PATH,
    idleOverlay,
    qrInfo: { url, hasWifiQr: true, ssid: 'Party', password: 'singalong' },
  });
  settings.update({ showJoinQrDuringPlayback: true });
  queue.add('song-a');
  await new Promise((r) => setTimeout(r, OVERLAY_SETTLE_MS));
  const before = idleOverlay.renderCalls.at(-1);
  idleOverlay.renderCalls = [];

  await orchestrator.setIdleScreen('new.mp4', { url, hasWifiQr: false, ssid: null, password: null });
  await new Promise((r) => setTimeout(r, OVERLAY_SETTLE_MS));

  assert.equal(idleOverlay.renderCalls.length, 1);
  const cards = (html) => html.match(/<[^>]*join-qr-card/g).length;
  assert.equal(cards(before), 2);
  assert.equal(cards(idleOverlay.renderCalls[0]), 1);
});

// ---- Intermission (settings.intermissionSeconds) ----
//
// Real seconds would make these tests impractically slow (up to 30s is a
// valid setting) — Node's built-in mock timers stand in for wall-clock time
// instead. `tickAndFlush` advances in small steps with a microtask flush
// between each, rather than one big tick(), since #fadeVolume schedules its
// next setTimeout only after the previous one's promise resolves — a single
// huge tick() isn't guaranteed to cascade through all of them.
async function tickAndFlush(t, totalMs, stepMs = 50) {
  let remaining = totalMs;
  while (remaining > 0) {
    const step = Math.min(stepMs, remaining);
    t.mock.timers.tick(step);
    // Several flushes, not just one or two: each fade step in
    // #fadeVolume is itself a chain of a couple of awaits (the mocked
    // setTimeout's own promise, then an awaited mpv.setProperty call)
    // before the loop registers its *next* setTimeout — a single tick()
    // only fires callbacks already due, so the following step's timer
    // needs a few real microtask turns to even get scheduled.
    for (let flush = 0; flush < 5; flush += 1) await Promise.resolve();
    remaining -= step;
  }
}

function volumeCalls(mpv) {
  return mpv.calls.filter((c) => c[0] === 'set_property' && c[1] === 'volume').map((c) => c[2]);
}

test('intermissionSeconds: 0 (default) preserves today\'s instant advance, no idle screen in between', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { mpv, queue, orchestrator } = setup({ idleScreenPath: IDLE_PATH });
  queue.add('song-a');
  queue.add('song-b');
  await new Promise((r) => setImmediate(r));
  mpv.calls = [];

  endFile(mpv, 'eof');
  await new Promise((r) => setImmediate(r));

  assert.equal(orchestrator.getState().nowPlaying.songId, 'song-b', 'advanced immediately, no intermission');
  assert.deepEqual(
    mpv.calls.filter((c) => c[0] === 'loadfile'),
    [['loadfile', 'C:\\media\\B.mp4', 'replace']],
    'only the next song was loaded — no idle screen in between',
  );
});

test('a short intermission (< 5s) shows the idle screen for the configured time, with no volume fade', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { mpv, queue, settings, orchestrator } = setup({ idleScreenPath: IDLE_PATH });
  // Queue first, settings change second — settings.update() fires its own
  // change listener, which would otherwise call #tryAdvance() against a
  // still-empty queue and race the idle screen's own loadfile against
  // song-a's (see the comment on the same reentrancy class of issue in
  // #tryAdvance() itself; this is the test-side equivalent of triggering it).
  queue.add('song-a');
  queue.add('song-b');
  await new Promise((r) => setImmediate(r));
  settings.update({ intermissionSeconds: 3 });
  mpv.calls = [];

  endFile(mpv, 'eof');
  await new Promise((r) => setImmediate(r));

  assert.equal(orchestrator.getState().nowPlaying, null, 'not playing yet — sitting in the intermission');
  assert.deepEqual(mpv.calls, [
    ['loadfile', IDLE_PATH, 'replace'],
    ['set_property', 'loop-file', 'inf'],
  ]);

  await tickAndFlush(t, 2999);
  assert.equal(orchestrator.getState().nowPlaying, null, 'still waiting just before the 3s mark');
  assert.deepEqual(volumeCalls(mpv), [], 'below the 5s fade threshold — no volume manipulation while waiting');

  await tickAndFlush(t, 50);
  assert.equal(orchestrator.getState().nowPlaying.songId, 'song-b');
});

test('an intermission of 5s or more fades the idle audio in, then out again before the next song', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { mpv, queue, settings, orchestrator } = setup({ idleScreenPath: IDLE_PATH });
  queue.add('song-a');
  queue.add('song-b');
  await new Promise((r) => setImmediate(r));
  settings.update({ intermissionSeconds: 10 });
  mpv.calls = [];

  endFile(mpv, 'eof');
  await new Promise((r) => setImmediate(r));

  // Fade-in: volume forced to 0 immediately, then ramps back up to 100 over
  // the first ~1.5s.
  assert.equal(volumeCalls(mpv)[0], 0);
  await tickAndFlush(t, 1600);
  assert.equal(volumeCalls(mpv).at(-1), 100, 'fully faded in well before the midpoint');

  // Fade-out kicks in ~1.5s before the 10s mark (i.e. around t=8.5s) — check
  // just short of the full 10s (total elapsed so far: 1600ms).
  await tickAndFlush(t, 8250); // total ~9850ms
  assert.equal(orchestrator.getState().nowPlaying, null, 'still in the intermission just before it ends');
  const midCalls = volumeCalls(mpv);
  assert.ok(midCalls.length > 2, 'a fade-out ramp is underway by t=9.85s');

  await tickAndFlush(t, 300); // cross the 10s mark
  assert.equal(orchestrator.getState().nowPlaying.songId, 'song-b');
  assert.equal(volumeCalls(mpv).at(-1), 100, '#tryAdvance() resets volume back to full regardless of fade state');
});

test('intermissionMuted skips the fade and holds flat silence for the whole intermission', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { mpv, queue, settings, orchestrator } = setup({ idleScreenPath: IDLE_PATH });
  queue.add('song-a');
  queue.add('song-b');
  await new Promise((r) => setImmediate(r));
  settings.update({ intermissionSeconds: 10, intermissionMuted: true });
  mpv.calls = [];

  endFile(mpv, 'eof');
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(volumeCalls(mpv), [0], 'volume forced to 0 once, no fade-in ramp');

  await tickAndFlush(t, 9999);
  assert.equal(orchestrator.getState().nowPlaying, null, 'still in the intermission just before it ends');
  assert.deepEqual(volumeCalls(mpv), [0], 'no fade-out ramp either — still just the initial mute');

  await tickAndFlush(t, 50);
  assert.equal(orchestrator.getState().nowPlaying.songId, 'song-b');
  assert.equal(volumeCalls(mpv).at(-1), 100, '#tryAdvance() resets volume back to full for the real song');
});

test('idleScreenMuted silences the idle screen outside of any intermission', async (t) => {
  const { mpv, settings, orchestrator } = setup({ autoAdvance: false, idleScreenPath: IDLE_PATH });
  settings.update({ idleScreenMuted: true });
  mpv.calls = [];

  await orchestrator.initialize(); // auto-advance off, empty queue — falls straight to the idle screen

  assert.deepEqual(mpv.calls, [
    ['loadfile', IDLE_PATH, 'replace'],
    ['set_property', 'loop-file', 'inf'],
    ['set_property', 'volume', 0],
  ]);
});

test('toggling idleScreenMuted while the idle screen is already showing takes effect immediately, both directions', async (t) => {
  const { mpv, settings, orchestrator } = setup({ autoAdvance: false, idleScreenPath: IDLE_PATH });
  await orchestrator.initialize(); // auto-advance off, empty queue — falls straight to the idle screen
  mpv.calls = [];

  settings.update({ idleScreenMuted: true });
  assert.deepEqual(volumeCalls(mpv), [0], 'muting must apply live, not wait for the next reload');

  settings.update({ idleScreenMuted: false });
  assert.deepEqual(volumeCalls(mpv), [0, 100], 'unmuting must also apply live');
});

test('toggling intermissionMuted mid-intermission takes effect immediately, both directions', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { mpv, queue, settings, orchestrator } = setup({ idleScreenPath: IDLE_PATH });
  queue.add('song-a');
  queue.add('song-b');
  await new Promise((r) => setImmediate(r));
  settings.update({ intermissionSeconds: 10 }); // no fade-triggering flag yet — plain fade path below

  endFile(mpv, 'eof');
  await new Promise((r) => setImmediate(r));
  mpv.calls = [];

  settings.update({ intermissionMuted: true });
  assert.deepEqual(volumeCalls(mpv), [0], 'muting mid-intermission must apply immediately');

  settings.update({ intermissionMuted: false });
  assert.deepEqual(volumeCalls(mpv), [0, 100], 'unmuting mid-intermission must also apply immediately');
});

test('idleScreenMuted holds an intermission silent even without intermissionMuted, skipping the fade', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { mpv, queue, settings, orchestrator } = setup({ idleScreenPath: IDLE_PATH });
  queue.add('song-a');
  queue.add('song-b');
  await new Promise((r) => setImmediate(r));
  settings.update({ intermissionSeconds: 10, idleScreenMuted: true });
  mpv.calls = [];

  endFile(mpv, 'eof');
  await new Promise((r) => setImmediate(r));

  // Two separate calls, both to 0: #refreshIdleScreen()'s own idleScreenMuted
  // baseline, then #startIntermission's — belt-and-suspenders, same as this
  // file's other doubled-up volume resets (see #tryAdvance()'s comment).
  assert.deepEqual(volumeCalls(mpv), [0, 0], 'muted via idleScreenMuted, not intermissionMuted — still no fade-in ramp');

  await tickAndFlush(t, 9999);
  assert.deepEqual(volumeCalls(mpv), [0, 0], 'no fade-out ramp either');

  await tickAndFlush(t, 50);
  assert.equal(orchestrator.getState().nowPlaying.songId, 'song-b');
  assert.equal(volumeCalls(mpv).at(-1), 100, '#tryAdvance() resets volume back to full for the real song');
});

test('next() during an active intermission cancels it and advances immediately', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { mpv, queue, settings, orchestrator } = setup({ idleScreenPath: IDLE_PATH });
  queue.add('song-a');
  queue.add('song-b');
  await new Promise((r) => setImmediate(r));
  settings.update({ intermissionSeconds: 20 });

  endFile(mpv, 'eof');
  await new Promise((r) => setImmediate(r));
  assert.equal(orchestrator.getState().nowPlaying, null);

  await tickAndFlush(t, 2000); // a couple seconds into a 20s intermission
  await orchestrator.next();
  await new Promise((r) => setImmediate(r));

  assert.equal(orchestrator.getState().nowPlaying.songId, 'song-b', 'skipped the wait entirely');
  const callsAtSkip = mpv.calls.length;

  // Advancing the clock the rest of the way past the original 20s mark must
  // not produce any further calls — the cancelled intermission's own timers
  // (end-of-intermission, and any in-flight fade) must not still be armed.
  await tickAndFlush(t, 20000);
  assert.equal(mpv.calls.length, callsAtSkip, 'no leftover intermission timers fired after being skipped');
});

test('an mpv disconnect during an active intermission cancels it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { mpv, queue, settings, orchestrator } = setup({ idleScreenPath: IDLE_PATH });
  queue.add('song-a');
  queue.add('song-b');
  await new Promise((r) => setImmediate(r));
  settings.update({ intermissionSeconds: 15 });

  endFile(mpv, 'eof');
  await new Promise((r) => setImmediate(r));

  mpv.emit('disconnect');
  await tickAndFlush(t, 15000);

  assert.equal(orchestrator.getState().nowPlaying, null, 'the disconnect reset state; the cancelled intermission never fired an advance');
});

test('an explicit skip goes through the intermission when intermissionOnSkip is on (default) and one is configured', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { mpv, queue, settings, orchestrator } = setup({ autoAdvance: false, idleScreenPath: IDLE_PATH });
  queue.add('song-a');
  queue.add('song-b');
  await orchestrator.next(); // start song-a manually
  settings.update({ intermissionSeconds: 5 });
  mpv.calls = [];

  await orchestrator.next(); // skip song-a
  endFile(mpv, 'stop');
  await new Promise((r) => setImmediate(r));

  assert.equal(orchestrator.getState().nowPlaying, null, 'sitting in the intermission, not song-b yet');
  assert.ok(mpv.calls.some((c) => c[0] === 'loadfile' && c[1] === IDLE_PATH), 'idle screen shown for the intermission');

  await tickAndFlush(t, 5000);
  assert.equal(orchestrator.getState().nowPlaying.songId, 'song-b');
});

test('intermissionOnSkip: false restores the original instant-advance-on-skip behavior', async (t) => {
  const { mpv, queue, settings, orchestrator } = setup({ autoAdvance: false, idleScreenPath: IDLE_PATH });
  queue.add('song-a');
  queue.add('song-b');
  await orchestrator.next(); // start song-a manually
  settings.update({ intermissionSeconds: 5, intermissionOnSkip: false });

  await orchestrator.next(); // skip song-a
  endFile(mpv, 'stop');
  await new Promise((r) => setImmediate(r));

  assert.equal(orchestrator.getState().nowPlaying.songId, 'song-b', 'advanced immediately, no intermission');
});

test('a skip still advances immediately when no intermission is configured, regardless of intermissionOnSkip', async () => {
  const { mpv, queue, orchestrator } = setup({ autoAdvance: false });
  queue.add('song-a');
  queue.add('song-b');
  await orchestrator.next();

  await orchestrator.next();
  endFile(mpv, 'stop');
  await new Promise((r) => setImmediate(r));

  assert.equal(orchestrator.getState().nowPlaying.songId, 'song-b');
});

// ---- Global volume/mute (setVolume()/setMuted(), see src/server.js's
// /api/playback/volume and /mute) ----

test('setVolume()/setMuted() default state, validation, and live application to a currently playing song', async () => {
  const { mpv, queue, orchestrator } = setup();
  queue.add('song-a');
  await new Promise((r) => setImmediate(r));
  assert.equal(orchestrator.getState().nowPlaying.songId, 'song-a');
  assert.equal(orchestrator.getState().volume, 100);
  assert.equal(orchestrator.getState().muted, false);

  await assert.rejects(() => orchestrator.setVolume(101), RangeError);
  await assert.rejects(() => orchestrator.setVolume(-1), RangeError);
  await assert.rejects(() => orchestrator.setVolume('loud'), RangeError);
  await assert.rejects(() => orchestrator.setMuted('yes'), RangeError);

  mpv.calls = [];
  await orchestrator.setVolume(40);
  assert.deepEqual(volumeCalls(mpv), [40], 'applied immediately to the real song already playing');
  assert.equal(orchestrator.getState().volume, 40);

  await orchestrator.setMuted(true);
  assert.deepEqual(volumeCalls(mpv), [40, 0], 'muting applies immediately too');
  assert.equal(orchestrator.getState().muted, true);

  await orchestrator.setMuted(false);
  assert.deepEqual(volumeCalls(mpv), [40, 0, 40], 'unmuting restores the chosen volume, not the old default');
});

test('a chosen volume/mute survives into the next song, replacing the old hardcoded 100 reset', async () => {
  const { mpv, queue, orchestrator } = setup({ autoAdvance: false });
  queue.add('song-a');
  queue.add('song-b');
  await orchestrator.next();
  await orchestrator.setVolume(65);

  mpv.calls = [];
  await orchestrator.next(); // skip song-a
  endFile(mpv, 'stop');
  await new Promise((r) => setImmediate(r));

  assert.equal(orchestrator.getState().nowPlaying.songId, 'song-b');
  assert.equal(volumeCalls(mpv).at(-1), 65, '#tryAdvance() restores the user\'s chosen volume, not a hardcoded default');
});

test('global mute silences a real song regardless of the unrelated intermission/idle-screen mute settings', async () => {
  const { mpv, queue, settings, orchestrator } = setup();
  settings.update({ idleScreenMuted: true, intermissionMuted: true }); // must NOT affect real playback below
  queue.add('song-a');
  await new Promise((r) => setImmediate(r));
  mpv.calls = [];

  await orchestrator.setMuted(true);
  assert.deepEqual(volumeCalls(mpv), [0]);
});

test('setVolume()/setMuted() apply live while the idle screen is showing, not just once a song loads', async () => {
  const { mpv, orchestrator } = setup({ autoAdvance: false, idleScreenPath: IDLE_PATH });
  await orchestrator.initialize(); // empty queue, auto-advance off — falls straight to the idle screen
  mpv.calls = [];

  await orchestrator.setVolume(30);
  assert.deepEqual(volumeCalls(mpv), [30]);

  await orchestrator.setMuted(true);
  assert.deepEqual(volumeCalls(mpv), [30, 0]);
});

// ---- Stats logging (src/statsLog.js) ----

test('a song starting playback is recorded via statsLog.recordPlay when logServerStats is on (default)', async () => {
  const statsLog = fakeStatsLog();
  const { queue, orchestrator } = setup({ statsLog });
  queue.add('song-a', 'alice', 'avatar-01.jfif', 'device-123');
  await new Promise((r) => setImmediate(r));

  assert.equal(statsLog.recorded.length, 1);
  assert.deepEqual(statsLog.recorded[0], {
    songId: 'song-a',
    title: 'Song A',
    artist: 'Artist A',
    duration: null,
    deviceId: 'device-123',
    addedBy: 'alice',
    startedAt: orchestrator.getState().nowPlaying.startedAt,
  });
});

test('nothing is recorded when logServerStats is off', async () => {
  const statsLog = fakeStatsLog();
  const { queue, settings, orchestrator } = setup({ statsLog });
  settings.update({ logServerStats: false });
  queue.add('song-a');
  await new Promise((r) => setImmediate(r));

  assert.equal(orchestrator.getState().nowPlaying.songId, 'song-a');
  assert.equal(statsLog.recorded.length, 0);
});

test('no statsLog wired at all is a safe no-op (default)', async () => {
  const { queue, orchestrator } = setup();
  queue.add('song-a');
  await new Promise((r) => setImmediate(r));

  assert.equal(orchestrator.getState().nowPlaying.songId, 'song-a');
});

test('a song added while the intermission screen is still loading does not cut the intermission short', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { mpv, queue, settings, orchestrator } = setup({ idleScreenPath: IDLE_PATH });
  queue.add('song-a');
  queue.add('song-b');
  await new Promise((r) => setImmediate(r));
  settings.update({ intermissionSeconds: 10 });

  endFile(mpv, 'eof');
  queue.add('song-a');
  await new Promise((r) => setImmediate(r));
  assert.equal(orchestrator.getState().nowPlaying, null, 'still in the intermission');

  await tickAndFlush(t, 10050);
  assert.equal(orchestrator.getState().nowPlaying.songId, 'song-b');
  await tickAndFlush(t, 3000);
  assert.equal(volumeCalls(mpv).at(-1), 100, 'the song is not faded to silence');
});

test('getPosition reports where mpv is in the song, null when idle or unknown', async () => {
  const { mpv, queue, orchestrator } = setup();
  assert.equal(await orchestrator.getPosition(), null);
  queue.add('song-a');
  await new Promise((r) => setImmediate(r));
  assert.equal(await orchestrator.getPosition(), null);
  mpv.getProperty = async (name) => (name === 'time-pos' ? 12.5 : null);
  assert.equal(await orchestrator.getPosition(), 12.5);
});
