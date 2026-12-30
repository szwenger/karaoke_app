const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { LyricsStore, loadLyrics, saveLyrics } = require('../src/lyricsStore');

test('loadLyrics returns {} when the file does not exist yet', async () => {
  const lyrics = await loadLyrics(path.join(os.tmpdir(), 'karaoke-lyrics-does-not-exist', 'lyrics.json'));
  assert.deepEqual(lyrics, {});
});

test('loadLyrics returns {} for a corrupt or non-object file rather than throwing', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-lyrics-corrupt-'));
  try {
    const badJson = path.join(dir, 'a.json');
    await fs.writeFile(badJson, 'not valid json{{{');
    assert.deepEqual(await loadLyrics(badJson), {});

    const notObject = path.join(dir, 'b.json');
    await fs.writeFile(notObject, JSON.stringify([1, 2, 3]));
    assert.deepEqual(await loadLyrics(notObject), {});
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('saveLyrics then loadLyrics round-trips, creating the directory if needed', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-lyrics-roundtrip-'));
  try {
    const lyricsPath = path.join(dir, 'nested', 'lyrics.json');
    await saveLyrics({ abc: { lyrics: 'la la', source: 'lrclib', fetchedAt: 111 } }, lyricsPath);
    assert.deepEqual(await loadLyrics(lyricsPath), { abc: { lyrics: 'la la', source: 'lrclib', fetchedAt: 111 } });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('LyricsStore.has()/get() reflect seeded entries; set() stores lyrics+source+fetchedAt and persists', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-lyrics-set-'));
  try {
    const lyricsPath = path.join(dir, 'lyrics.json');
    const store = new LyricsStore({}, lyricsPath);
    assert.equal(store.has('abc'), false);

    await store.set('abc', { lyrics: 'la la la', source: 'lrclib' });
    assert.equal(store.has('abc'), true);
    assert.equal(store.get('abc').lyrics, 'la la la');
    assert.equal(store.get('abc').source, 'lrclib');
    assert.equal(typeof store.get('abc').fetchedAt, 'number');

    const persisted = await loadLyrics(lyricsPath);
    assert.equal(persisted.abc.lyrics, 'la la la');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('LyricsStore.set() overwrites an existing entry for the same songId', async () => {
  const store = new LyricsStore({ abc: { lyrics: 'old', source: 'lrclib', fetchedAt: 1 } }, path.join(os.tmpdir(), 'karaoke-lyrics-overwrite.json'));
  await store.set('abc', { lyrics: 'new', source: 'akkordov' });
  assert.equal(store.get('abc').lyrics, 'new');
  assert.equal(store.get('abc').source, 'akkordov');
});

test('LyricsStore.set() serializes concurrent writes so a slow write cannot clobber a fast one', async () => {
  // Reproduces the real bug: two overlapping set()s (e.g. two songs
  // downloaded around the same time) each snapshot #lyrics and write it
  // whole. Without chaining, a slower write started from an earlier
  // snapshot can finish last and silently drop the other entry from disk.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-lyrics-race-'));
  try {
    const lyricsPath = path.join(dir, 'lyrics.json');
    const store = new LyricsStore({}, lyricsPath);
    const realWriteFile = fs.writeFile;
    let delayedFirstWrite = false;
    fs.writeFile = async (...args) => {
      if (!delayedFirstWrite) {
        delayedFirstWrite = true;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return realWriteFile(...args);
    };
    try {
      await Promise.all([
        store.set('a', { lyrics: 'lyrics a', source: 'lrclib' }),
        store.set('b', { lyrics: 'lyrics b', source: 'lrclib' }),
      ]);
    } finally {
      fs.writeFile = realWriteFile;
    }
    const persisted = await loadLyrics(lyricsPath);
    assert.equal(persisted.a?.lyrics, 'lyrics a');
    assert.equal(persisted.b?.lyrics, 'lyrics b');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('LyricsStore.load() seeds from an existing file', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-lyrics-load-'));
  try {
    const lyricsPath = path.join(dir, 'lyrics.json');
    await saveLyrics({ 'already-there': { lyrics: 'x', source: 'lrclib', fetchedAt: 1 } }, lyricsPath);
    const store = await LyricsStore.load(lyricsPath);
    assert.equal(store.has('already-there'), true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
