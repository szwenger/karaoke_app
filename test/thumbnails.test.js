const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { getThumbnailCachePath, ensureThumbnailExtracted } = require('../src/thumbnails');

// `extract` and `cacheDir` are injected in every test here — `extract` so nothing
// depends on a real ffmpeg binary being installed (same pattern as scanMediaFolder's
// injectable `probe` in src/songIndex.js), `cacheDir` so tests never touch the real
// project .cache/ dir (same pattern as scanCache.js's explicit `cachePath` parameter).

test('ensureThumbnailExtracted calls extract and returns the cache path on success', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-thumbnails-'));
  try {
    const calls = [];
    const song = { id: 'abc123', filePath: '/media/Song.mp4', thumbnailStreamIndex: 2 };
    const extract = async (filePath, streamIndex, outPath) => {
      calls.push([filePath, streamIndex, outPath]);
      await fs.writeFile(outPath, 'fake-jpg-bytes');
      return true;
    };

    const result = await ensureThumbnailExtracted(song, { extract, cacheDir: dir });
    assert.equal(result, getThumbnailCachePath('abc123', dir));
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], ['/media/Song.mp4', 2, getThumbnailCachePath('abc123', dir)]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ensureThumbnailExtracted returns null and does not throw when extraction fails', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-thumbnails-'));
  try {
    const song = { id: 'no-thumb', filePath: '/media/Song.mp4', thumbnailStreamIndex: 2 };
    const extract = async () => false;
    const result = await ensureThumbnailExtracted(song, { extract, cacheDir: dir });
    assert.equal(result, null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ensureThumbnailExtracted falls back to the video-frame stream with a seek when there is no cover art', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-thumbnails-'));
  try {
    const calls = [];
    const song = { id: 'no-cover', filePath: '/media/Song.mp4', thumbnailStreamIndex: null, videoStreamIndex: 0 };
    const extract = async (filePath, streamIndex, outPath, opts) => {
      calls.push([filePath, streamIndex, outPath, opts]);
      await fs.writeFile(outPath, 'fake-jpg-bytes');
      return true;
    };

    const result = await ensureThumbnailExtracted(song, { extract, cacheDir: dir });
    assert.equal(result, getThumbnailCachePath('no-cover', dir));
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], ['/media/Song.mp4', 0, getThumbnailCachePath('no-cover', dir), { seekSeconds: 5 }]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ensureThumbnailExtracted prefers cover art over the video-frame fallback when both are present', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-thumbnails-'));
  try {
    const calls = [];
    const song = { id: 'has-both', filePath: '/media/Song.mp4', thumbnailStreamIndex: 3, videoStreamIndex: 0 };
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

test('ensureThumbnailExtracted skips re-extraction if the cache file already exists', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-thumbnails-'));
  try {
    const song = { id: 'already-cached', filePath: '/media/Song.mp4', thumbnailStreamIndex: 2 };
    const outPath = getThumbnailCachePath(song.id, dir);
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
