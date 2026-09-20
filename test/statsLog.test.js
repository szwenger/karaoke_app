const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { StatsLog, loadStatsLog } = require('../src/statsLog');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

async function tempLogPath() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-statslog-'));
  return path.join(dir, 'nested', 'stats-log.jsonl');
}

function entry(overrides = {}) {
  return {
    songId: 'song-a',
    title: 'Song A',
    artist: 'Artist A',
    duration: 180,
    deviceId: 'device-1',
    addedBy: 'alice',
    startedAt: Date.now(),
    ...overrides,
  };
}

test('recordPlay appends to both the in-memory array and the JSONL file', async () => {
  const logPath = await tempLogPath();
  const statsLog = new StatsLog([], logPath);
  await statsLog.recordPlay(entry());
  await statsLog.recordPlay(entry({ songId: 'song-b', title: 'Song B', artist: 'Artist B' }));

  assert.equal(statsLog.getPartyStats().totalPlaysAllTime, 2);

  const lines = (await fs.readFile(logPath, 'utf8')).trim().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).songId, 'song-a');
  assert.equal(JSON.parse(lines[1]).songId, 'song-b');
});

test('deleteWhere rewrites the file, and a play recorded mid-delete survives exactly once', async () => {
  const logPath = await tempLogPath();
  const statsLog = new StatsLog([], logPath);
  await statsLog.recordPlay(entry({ songId: 'keep' }));
  await statsLog.recordPlay(entry({ songId: 'drop' }));

  const deleting = statsLog.deleteWhere((e) => e.songId === 'drop');
  const recording = statsLog.recordPlay(entry({ songId: 'during' }));
  assert.equal(await deleting, 1);
  await recording;

  const onDisk = await loadStatsLog(logPath);
  assert.deepEqual(onDisk.map((e) => e.songId), ['keep', 'during']);
  assert.deepEqual(statsLog.getEntries().map((e) => e.songId), ['keep', 'during']);
});

test('importJsonl merges new records, skips duplicates and counts invalid lines', async () => {
  const logPath = await tempLogPath();
  const existing = entry({ songId: 'a', startedAt: 1000 });
  const statsLog = new StatsLog([], logPath);
  await statsLog.recordPlay(existing);

  const file = [JSON.stringify(existing), JSON.stringify(entry({ songId: 'b', startedAt: 2000 })), 'not json', '{"songId":"c"}', ''].join('\r\n');
  assert.deepEqual(await statsLog.importJsonl(file), { imported: 1, duplicates: 1, invalid: 2 });
  assert.deepEqual((await loadStatsLog(logPath)).map((e) => e.songId), ['a', 'b']);
  // Re-importing the same file adds nothing.
  assert.equal((await statsLog.importJsonl(file)).imported, 0);
});

test('loadStatsLog returns [] for a missing file and skips corrupt lines', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-statslog-'));
  const missingPath = path.join(dir, 'nope.jsonl');
  assert.deepEqual(await loadStatsLog(missingPath), []);

  const corruptPath = path.join(dir, 'corrupt.jsonl');
  await fs.writeFile(corruptPath, '{"songId":"song-a"}\nnot json\n{"songId":"song-b"}\n', 'utf8');
  const loaded = await loadStatsLog(corruptPath);
  assert.deepEqual(loaded.map((e) => e.songId), ['song-a', 'song-b']);
});

test('getTopSongs ranks by play count within a rolling window, and null window means all-time', () => {
  const now = Date.now();
  const statsLog = new StatsLog([
    entry({ songId: 'a', startedAt: now - 1 * DAY }),
    entry({ songId: 'a', startedAt: now - 2 * DAY }),
    entry({ songId: 'b', startedAt: now - 1 * DAY }),
    entry({ songId: 'c', startedAt: now - 40 * DAY }), // outside a 7-day window
  ]);

  const week = statsLog.getTopSongs({ windowDays: 7, limit: 5 });
  assert.deepEqual(week.map((s) => s.songId), ['a', 'b']);
  assert.equal(week[0].count, 2);

  const allTime = statsLog.getTopSongs({ windowDays: null, limit: 5 });
  assert.deepEqual(allTime.map((s) => s.songId).sort(), ['a', 'b', 'c']);
});

test('getTopSongs with weighted:true lets one recent play outrank several plays from days ago (the "Hot looks frozen" bug)', () => {
  const now = Date.now();
  const statsLog = new StatsLog([
    // 4 repeats, but all 3 days ago — a real live-party session's worth of
    // one-off songs used to be permanently unable to beat this under a flat
    // count (docs/feedback.md live-party feedback, 2026-09-20).
    entry({ songId: 'stale-favorite', startedAt: now - 3 * DAY }),
    entry({ songId: 'stale-favorite', startedAt: now - 3 * DAY + 1000 }),
    entry({ songId: 'stale-favorite', startedAt: now - 3 * DAY + 2000 }),
    entry({ songId: 'stale-favorite', startedAt: now - 3 * DAY + 3000 }),
    entry({ songId: 'tonight', startedAt: now }),
  ]);

  const unweighted = statsLog.getTopSongs({ windowDays: 7, limit: 5 });
  assert.equal(unweighted[0].songId, 'stale-favorite'); // the old, now-fixed behavior

  const weighted = statsLog.getTopSongs({ windowDays: 7, limit: 5, weighted: true });
  assert.equal(weighted[0].songId, 'tonight');
  assert.equal(weighted[0].count, 1); // count itself is unaffected, only the ranking is
  assert.equal(weighted[1].songId, 'stale-favorite');
  assert.equal(weighted[1].count, 4);
});

test('getTopSongs with weighted:true keeps same-session repeats ranked ahead of a single older play', () => {
  const now = Date.now();
  const statsLog = new StatsLog([
    entry({ songId: 'sung-twice-tonight', startedAt: now - 90 * 60 * 1000 }),
    entry({ songId: 'sung-twice-tonight', startedAt: now }),
    entry({ songId: 'sung-once-yesterday', startedAt: now - 1 * DAY }),
  ]);
  const weighted = statsLog.getTopSongs({ windowDays: 7, limit: 5, weighted: true });
  assert.equal(weighted[0].songId, 'sung-twice-tonight');
});

test('getPartyStats computes totals, unique devices, and session-based aggregates', () => {
  const now = Date.now();
  const statsLog = new StatsLog([
    entry({ songId: 'a', deviceId: 'd1', startedAt: now - 3 * HOUR }),
    entry({ songId: 'b', deviceId: 'd1', startedAt: now - 3 * HOUR + 10 * 60 * 1000 }), // same session as above
    entry({ songId: 'c', deviceId: 'd2', startedAt: now }), // a new session (>2h gap)
  ]);

  const stats = statsLog.getPartyStats();
  assert.equal(stats.totalPlaysAllTime, 3);
  assert.equal(stats.uniqueDevices, 2);
  assert.equal(stats.longestSession, 2);
  assert.equal(stats.avgSongsPerSession, 1.5); // 3 plays / 2 sessions
  assert.ok(stats.mostActiveDay);
  assert.ok(stats.busiestHour);
  assert.equal(stats.hourlyDistribution.length, 24);
  assert.equal(stats.hourlyDistribution.reduce((sum, n) => sum + n, 0), 3);
  assert.equal(stats.hourlyDistribution[stats.busiestHour.hour], stats.busiestHour.count);
});

test('getPartyStats on an empty log returns zeroed/null aggregates, not a throw', () => {
  const stats = new StatsLog().getPartyStats();
  assert.equal(stats.totalPlaysAllTime, 0);
  assert.equal(stats.uniqueDevices, 0);
  assert.equal(stats.mostActiveDay, null);
  assert.equal(stats.busiestHour, null);
  assert.deepEqual(stats.hourlyDistribution, new Array(24).fill(0));
  assert.equal(stats.avgSongsPerSession, 0);
  assert.equal(stats.longestSession, 0);
});

test('getPersonalStats scopes to one deviceId and returns a richer breakdown', () => {
  const now = Date.now();
  const statsLog = new StatsLog([
    entry({ songId: 'a', artist: 'Artist A', deviceId: 'mine', startedAt: now - 2 * DAY, duration: 200 }),
    entry({ songId: 'a', artist: 'Artist A', deviceId: 'mine', startedAt: now - 1 * DAY, duration: 200 }),
    entry({ songId: 'b', artist: 'Artist B', deviceId: 'mine', startedAt: now, duration: 150 }),
    entry({ songId: 'c', artist: 'Artist C', deviceId: 'someone-else', startedAt: now }),
  ]);

  const mine = statsLog.getPersonalStats('mine');
  assert.equal(mine.totalSongs, 3);
  assert.equal(mine.totalSeconds, 550);
  assert.deepEqual(mine.topArtists[0], { artist: 'Artist A', count: 2 });
  assert.equal(mine.mostSungSong.songId, 'a');
  assert.equal(mine.mostSungSong.count, 2);
  assert.equal(mine.firstSungAt, now - 2 * DAY);
  assert.ok(mine.biggestNight);
});

test('getPersonalStats for a deviceId with no plays returns an empty-but-valid shape', () => {
  const stats = new StatsLog().getPersonalStats('never-played');
  assert.deepEqual(stats, {
    totalSongs: 0,
    totalSeconds: 0,
    topArtists: [],
    firstSungAt: null,
    mostSungSong: null,
    biggestNight: null,
  });
});
