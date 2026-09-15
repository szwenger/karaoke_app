const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { loadScanCache, saveScanCache, cacheKeyFor, wrapProbeWithCache } = require('../src/scanCache');

test('loadScanCache returns {} when the file does not exist yet', async () => {
  const cache = await loadScanCache(path.join(os.tmpdir(), 'karaoke-cache-does-not-exist', 'cache.json'));
  assert.deepEqual(cache, {});
});

test('loadScanCache returns {} for a corrupt file rather than throwing', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-cache-corrupt-'));
  try {
    const cachePath = path.join(dir, 'cache.json');
    await fs.writeFile(cachePath, 'not valid json{{{');
    const cache = await loadScanCache(cachePath);
    assert.deepEqual(cache, {});
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('saveScanCache then loadScanCache round-trips, creating the directory if needed', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-cache-roundtrip-'));
  try {
    const cachePath = path.join(dir, 'nested', 'cache.json');
    const data = { 'a::1::2': { title: 'X', artist: 'Y', duration: 1 } };
    await saveScanCache(data, cachePath);
    const loaded = await loadScanCache(cachePath);
    assert.deepEqual(loaded, data);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('cacheKeyFor is based on relative path + size + mtime, not any absolute path', () => {
  const stat = { size: 1234, mtimeMs: 1700000000123.7 };
  assert.match(cacheKeyFor('Artist - Song.mp4', stat), /^Artist - Song\.mp4::1234::1700000000124::v\d+$/);
});

test('cacheKeyFor changes when the schema version bumps, so a probe-shape change invalidates old entries', () => {
  // Regression guard for the real bug this schema version exists to prevent:
  // songIndex.js added thumbnailStreamIndex/videoStreamIndex to ffprobe()'s
  // return value, but files already in the cache (same size/mtime) kept
  // cache-hitting the old shape forever, so hasThumbnail silently stayed
  // false for every song scanned before that change. The version suffix
  // must actually vary the key, not just be present.
  const stat = { size: 1234, mtimeMs: 1700000000123.7 };
  const key = cacheKeyFor('Artist - Song.mp4', stat);
  assert.notEqual(key, 'Artist - Song.mp4::1234::1700000000124::v1', 'schema version must not silently equal an old/default version');
});

test('wrapProbeWithCache skips the real probe on a cache hit, including for null results', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-cache-wrap-'));
  try {
    const filePath = path.join(dir, 'Song.mp4');
    await fs.writeFile(filePath, 'x');

    let probeCalls = 0;
    const probe = async () => {
      probeCalls++;
      return null; // simulates a file with no embedded tags — the common case
    };

    const cache = {};
    const cachedProbe = wrapProbeWithCache(probe, cache, dir);

    const first = await cachedProbe(filePath);
    assert.equal(first, null);
    assert.equal(probeCalls, 1);

    const second = await cachedProbe(filePath);
    assert.equal(second, null);
    assert.equal(probeCalls, 1, 'second call should hit the cache, not call probe again');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('wrapProbeWithCache re-probes when the file changes (different mtime/size)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-cache-invalidate-'));
  try {
    const filePath = path.join(dir, 'Song.mp4');
    await fs.writeFile(filePath, 'x');

    let probeCalls = 0;
    const probe = async () => {
      probeCalls++;
      return { title: `probe-${probeCalls}`, artist: null, duration: null };
    };

    const cache = {};
    const cachedProbe = wrapProbeWithCache(probe, cache, dir);
    await cachedProbe(filePath);
    assert.equal(probeCalls, 1);

    // Modify the file so its size/mtime change.
    await new Promise((resolve) => setTimeout(resolve, 10));
    await fs.writeFile(filePath, 'xx different content');

    const result = await cachedProbe(filePath);
    assert.equal(probeCalls, 2, 'a changed file should not hit the stale cache entry');
    assert.equal(result.title, 'probe-2');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('wrapProbeWithCache keys are stable across different mediaDir prefixes for the same relative file', async () => {
  // This is the whole point: the same USB drive under a different drive
  // letter/mount path should still hit the cache.
  const dirA = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-cache-mediaA-'));
  const dirB = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-cache-mediaB-'));
  try {
    await fs.mkdir(path.join(dirA, 'sub'), { recursive: true });
    await fs.mkdir(path.join(dirB, 'sub'), { recursive: true });
    const content = 'identical bytes';
    await fs.writeFile(path.join(dirA, 'sub', 'Song.mp4'), content);
    await fs.writeFile(path.join(dirB, 'sub', 'Song.mp4'), content);
    // Force identical mtimes so this isn't flaky depending on write timing.
    const stat = await fs.stat(path.join(dirA, 'sub', 'Song.mp4'));
    await fs.utimes(path.join(dirB, 'sub', 'Song.mp4'), stat.atime, stat.mtime);

    let probeCalls = 0;
    const probe = async () => {
      probeCalls++;
      return { title: 'cached-title', artist: null, duration: null };
    };
    const cache = {};

    await wrapProbeWithCache(probe, cache, dirA)(path.join(dirA, 'sub', 'Song.mp4'));
    assert.equal(probeCalls, 1);

    const resultFromB = await wrapProbeWithCache(probe, cache, dirB)(path.join(dirB, 'sub', 'Song.mp4'));
    assert.equal(probeCalls, 1, 'scanning the same relative file under a different mediaDir should hit the cache');
    assert.equal(resultFromB.title, 'cached-title');
  } finally {
    await fs.rm(dirA, { recursive: true, force: true });
    await fs.rm(dirB, { recursive: true, force: true });
  }
});
