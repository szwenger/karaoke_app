const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { getThumbnailCachePath, extractThumbnail, ensureThumbnailExtracted } = require('../src/thumbnails');

// `extract` and `cacheDir` are injected in every test here — `extract` so nothing
// depends on a real ffmpeg binary being installed (same pattern as scanMediaFolder's
// injectable `probe` in src/songIndex.js), `cacheDir` so tests never touch the real
// project .cache/ dir (same pattern as scanCache.js's explicit `cachePath` parameter).

test('ensureThumbnailExtracted calls extract and returns the cache path on success', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-thumbnails-'));
  try {
    const calls = [];
    const song = { id: 'abc123', mtimeMs: 111, filePath: '/media/Song.mp4', thumbnailStreamIndex: 2 };
    const extract = async (filePath, streamIndex, outPath) => {
      calls.push([filePath, streamIndex, outPath]);
      await fs.writeFile(outPath, 'fake-jpg-bytes');
      return true;
    };

    const result = await ensureThumbnailExtracted(song, { extract, cacheDir: dir });
    const finalPath = getThumbnailCachePath(song, dir);
    assert.equal(result, finalPath);
    assert.equal(calls.length, 1);
    // extract writes to a private temp path, not outPath directly (see the
    // race/corruption comment in thumbnails.js) — ensureThumbnailExtracted renames it
    // into place afterwards.
    assert.equal(calls[0][0], '/media/Song.mp4');
    assert.equal(calls[0][1], 2);
    assert.notEqual(calls[0][2], finalPath);
    assert.equal(await fs.readFile(finalPath, 'utf8'), 'fake-jpg-bytes');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ensureThumbnailExtracted returns null, does not throw, and leaves no temp file when extraction fails', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-thumbnails-'));
  try {
    const song = { id: 'no-thumb', mtimeMs: 111, filePath: '/media/Song.mp4', thumbnailStreamIndex: 2 };
    const extract = async () => false;
    const result = await ensureThumbnailExtracted(song, { extract, cacheDir: dir });
    assert.equal(result, null);
    assert.deepEqual(await fs.readdir(dir), []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ensureThumbnailExtracted falls back to the video-frame stream with a seek when there is no cover art', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-thumbnails-'));
  try {
    const calls = [];
    const song = { id: 'no-cover', mtimeMs: 111, filePath: '/media/Song.mp4', thumbnailStreamIndex: null, videoStreamIndex: 0 };
    const extract = async (filePath, streamIndex, outPath, opts) => {
      calls.push([filePath, streamIndex, opts]);
      await fs.writeFile(outPath, 'fake-jpg-bytes');
      return true;
    };

    const result = await ensureThumbnailExtracted(song, { extract, cacheDir: dir });
    assert.equal(result, getThumbnailCachePath(song, dir));
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], ['/media/Song.mp4', 0, { seekSeconds: 30 }]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ensureThumbnailExtracted prefers cover art over the video-frame fallback when both are present', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-thumbnails-'));
  try {
    const calls = [];
    const song = { id: 'has-both', mtimeMs: 111, filePath: '/media/Song.mp4', thumbnailStreamIndex: 3, videoStreamIndex: 0 };
    const extract = async (filePath, streamIndex, outPath, opts) => {
      calls.push([streamIndex, opts]);
      await fs.writeFile(outPath, 'fake-jpg-bytes');
      return true;
    };

    await ensureThumbnailExtracted(song, { extract, cacheDir: dir });
    assert.deepEqual(calls[0], [3, { seekSeconds: null }]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ensureThumbnailExtracted misses the cache and re-extracts when the file was re-tagged (mtime changed)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-thumbnails-'));
  try {
    const staleSong = { id: 'retagged', mtimeMs: 111, filePath: '/media/Song.mp4', thumbnailStreamIndex: null, videoStreamIndex: 0 };
    let calls = 0;
    const staleExtract = async (filePath, streamIndex, outPath) => {
      calls++;
      await fs.writeFile(outPath, 'stale-frame-grab');
      return true;
    };
    await ensureThumbnailExtracted(staleSong, { extract: staleExtract, cacheDir: dir });
    assert.equal(calls, 1);

    // External tool re-tags the file with a real embedded cover — mtime changes,
    // and a real embedded cover now exists where there was none before.
    const retaggedSong = { id: 'retagged', mtimeMs: 222, filePath: '/media/Song.mp4', thumbnailStreamIndex: 4, videoStreamIndex: 0 };
    const freshExtract = async (filePath, streamIndex, outPath) => {
      calls++;
      await fs.writeFile(outPath, 'real-embedded-cover');
      return true;
    };
    const result = await ensureThumbnailExtracted(retaggedSong, { extract: freshExtract, cacheDir: dir });
    assert.equal(calls, 2, 'the mtime change must cause a fresh extraction, not a cache hit');
    // Filename is stable across re-extractions — only the sidecar meta tracks mtime — so a
    // rescan doesn't strand old-named cache entries the way an earlier version of this did.
    assert.equal(result, getThumbnailCachePath(retaggedSong, dir));
    assert.equal(await fs.readFile(result, 'utf8'), 'real-embedded-cover');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ensureThumbnailExtracted re-extracts a fallback-frame entry cached at an old seek point', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-thumbnails-'));
  try {
    const song = { id: 'sing-king-logo', mtimeMs: 111, filePath: '/media/Song.mp4', thumbnailStreamIndex: null, videoStreamIndex: 0 };
    let calls = 0;
    const oldExtract = async (filePath, streamIndex, outPath) => { calls++; await fs.writeFile(outPath, 'old-logo-frame'); return true; };
    await ensureThumbnailExtracted(song, { extract: oldExtract, cacheDir: dir });
    assert.equal(calls, 1);

    // Simulate this entry predating the seekSeconds field in the sidecar (mtime-only,
    // same as every real thumbnail extracted before this change shipped).
    const metaPath = path.join(dir, `${song.id}.meta.json`);
    await fs.writeFile(metaPath, JSON.stringify({ mtimeMs: 111 }));

    const freshExtract = async (filePath, streamIndex, outPath, opts) => {
      calls++;
      assert.equal(opts.seekSeconds, 30, 'must re-extract at the current seek point, not the stale one');
      await fs.writeFile(outPath, 'real-frame-past-the-logo');
      return true;
    };
    const result = await ensureThumbnailExtracted(song, { extract: freshExtract, cacheDir: dir });
    assert.equal(calls, 2, 'a fallback-frame entry with no recorded seekSeconds must be treated as stale, not trusted as-is');
    assert.equal(await fs.readFile(result, 'utf8'), 'real-frame-past-the-logo');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ensureThumbnailExtracted trusts a pre-existing cache entry with no sidecar meta (legacy/upgrade case) instead of regenerating it', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-thumbnails-'));
  try {
    const song = { id: 'pre-existing', mtimeMs: 999, filePath: '/media/Song.mp4', thumbnailStreamIndex: 2 };
    const outPath = getThumbnailCachePath(song, dir);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(outPath, 'thumbnail-cached-before-mtime-tracking-existed');
    // Deliberately no .meta.json sidecar written — simulates a cache entry created before
    // this tracking was added.

    let calls = 0;
    const extract = async () => { calls++; return true; };

    const result = await ensureThumbnailExtracted(song, { extract, cacheDir: dir });
    assert.equal(result, outPath);
    assert.equal(calls, 0, 'a legacy entry with no sidecar must not trigger a re-extraction');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ensureThumbnailExtracted does not retry a failed extraction immediately, but does after the cooldown elapses', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-thumbnails-'));
  try {
    const song = { id: 'flaky', mtimeMs: 111, filePath: '/media/Song.mp4', thumbnailStreamIndex: 2 };
    let calls = 0;
    let shouldSucceed = false;
    const extract = async (filePath, streamIndex, outPath) => {
      calls++;
      if (!shouldSucceed) return false;
      await fs.writeFile(outPath, 'ok');
      return true;
    };
    let clock = 1_000_000;
    const now = () => clock;

    const first = await ensureThumbnailExtracted(song, { extract, cacheDir: dir, now });
    assert.equal(first, null);
    assert.equal(calls, 1);

    // A second request arrives right away (e.g. a search re-rendering the same result) —
    // must not spawn another ffmpeg attempt while still within the cooldown.
    shouldSucceed = true;
    const second = await ensureThumbnailExtracted(song, { extract, cacheDir: dir, now });
    assert.equal(second, null);
    assert.equal(calls, 1, 'a retry within the cooldown window must not call extract again');

    clock += 60_001; // cooldown elapsed
    const third = await ensureThumbnailExtracted(song, { extract, cacheDir: dir, now });
    assert.equal(calls, 2, 'a retry after the cooldown must call extract again');
    assert.equal(third, getThumbnailCachePath(song, dir));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ensureThumbnailExtracted returns null without calling extract when neither cover art nor a video stream exists', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-thumbnails-'));
  try {
    const song = { id: 'audio-only', filePath: '/media/Song.m4a', thumbnailStreamIndex: null, videoStreamIndex: null };
    let calls = 0;
    const extract = async () => {
      calls++;
      return true;
    };

    const result = await ensureThumbnailExtracted(song, { extract, cacheDir: dir });
    assert.equal(result, null);
    assert.equal(calls, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ensureThumbnailExtracted with allowExtraction:false serves an already-cached thumbnail without re-checking staleness', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-thumbnails-'));
  try {
    const song = { id: 'cached', mtimeMs: 222, filePath: '/media/Song.mp4', thumbnailStreamIndex: null, videoStreamIndex: 0 };
    const outPath = getThumbnailCachePath(song, dir);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(outPath, 'stale-but-cached');
    // Sidecar records a different (stale) mtime — would normally trigger a
    // re-extraction, but allowExtraction:false must serve the stale file as-is
    // instead of spawning ffmpeg to refresh it.
    await fs.writeFile(path.join(dir, `${song.id}.meta.json`), JSON.stringify({ mtimeMs: 111, seekSeconds: 30 }));

    let calls = 0;
    const extract = async () => { calls++; return true; };

    const result = await ensureThumbnailExtracted(song, { extract, cacheDir: dir, allowExtraction: false });
    assert.equal(result, outPath);
    assert.equal(calls, 0, 'allowExtraction:false must never spawn a new extraction, even for a stale cache entry');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ensureThumbnailExtracted with allowExtraction:false returns null on a cache miss instead of extracting', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-thumbnails-'));
  try {
    const song = { id: 'never-extracted', mtimeMs: 111, filePath: '/media/Song.mp4', thumbnailStreamIndex: 2 };
    let calls = 0;
    const extract = async () => { calls++; return true; };

    const result = await ensureThumbnailExtracted(song, { extract, cacheDir: dir, allowExtraction: false });
    assert.equal(result, null);
    assert.equal(calls, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ensureThumbnailExtracted skips re-extraction if the cache file already exists', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-thumbnails-'));
  try {
    const song = { id: 'already-cached', mtimeMs: 111, filePath: '/media/Song.mp4', thumbnailStreamIndex: 2 };
    const outPath = getThumbnailCachePath(song, dir);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(outPath, 'already-here');

    let calls = 0;
    const extract = async () => {
      calls++;
      return true;
    };

    const result = await ensureThumbnailExtracted(song, { extract, cacheDir: dir });
    assert.equal(result, outPath);
    assert.equal(calls, 0, 'extract should not be called when the cache file already exists');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// Stands in for ffmpeg 9: the picture comes at once, but the program doesn't exit.
test('extractThumbnail takes the finished picture without waiting for ffmpeg to exit', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'thumb-pipe-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const code = `process.stdout.write(Buffer.from([0xff,0xd8,1,2,0xff]));
    setTimeout(() => process.stdout.write(Buffer.from([0xd9])), 50);
    setInterval(() => {}, 1000);`;
  const run = (cmd, args, options, done) => execFile(process.execPath, ['-e', code], options, done);
  const out = path.join(dir, 'out.jpg');
  const startedAt = Date.now();
  assert.equal(await extractThumbnail('song.mkv', 2, out, { run }), true);
  assert.ok(Date.now() - startedAt < 8000, 'waited for the timeout');
  assert.deepEqual([...await fs.readFile(out)], [0xff, 0xd8, 1, 2, 0xff, 0xd9]);
});

test('extractThumbnail fails when ffmpeg ends without a complete picture', async () => {
  const run = (cmd, args, options, done) => execFile(process.execPath, ['-e', 'process.stdout.write("x")'], options, done);
  assert.equal(await extractThumbnail('song.mkv', 2, path.join(os.tmpdir(), 'never.jpg'), { run }), false);
});
