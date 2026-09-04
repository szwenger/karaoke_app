const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { scanMediaFolder, buildSongRecord, parseFilename, SongIndex } = require('../src/songIndex');

test('parseFilename splits "Artist - Title" and falls back to the bare name otherwise', () => {
  assert.deepEqual(parseFilename('/media/Queen - Bohemian Rhapsody.mp4'), {
    artist: 'Queen',
    title: 'Bohemian Rhapsody',
  });
  assert.deepEqual(parseFilename('/media/some_random_rip.mkv'), {
    artist: null,
    title: 'some_random_rip',
  });
});

test('parseFilename does not mistake a hyphen inside a name for the separator', () => {
  // Regression: "a-ha" has no spaces around its internal hyphen, so it must
  // not be split there — only the real " - " separator before the title.
  assert.deepEqual(parseFilename('/media/a-ha - Take On Me.m4a'), {
    artist: 'a-ha',
    title: 'Take On Me',
  });
  assert.deepEqual(parseFilename('/media/Blink-182 - Rock Show.mp4'), {
    artist: 'Blink-182',
    title: 'Rock Show',
  });
});

test('buildSongRecord prefers probed tags over filename parsing', async () => {
  const probe = async () => ({ title: 'Real Title', artist: 'Real Artist', duration: 123.4 });
  const song = await buildSongRecord('/media', '/media/Wrong - Name.mp4', probe);
  assert.equal(song.title, 'Real Title');
  assert.equal(song.artist, 'Real Artist');
  assert.equal(song.duration, 123.4);
  assert.equal(typeof song.id, 'string');
});

test('buildSongRecord falls back to filename parsing when probing yields nothing', async () => {
  const probe = async () => null;
  const song = await buildSongRecord('/media', '/media/Queen - Bohemian Rhapsody.mp4', probe);
  assert.equal(song.title, 'Bohemian Rhapsody');
  assert.equal(song.artist, 'Queen');
  assert.equal(song.duration, null);
});

test('buildSongRecord ids are stable for the same relative path and stable across mediaDir moves', async () => {
  const probe = async () => null;
  const a = await buildSongRecord('/media', '/media/sub/Song.mp4', probe);
  const b = await buildSongRecord('/other/root', '/other/root/sub/Song.mp4', probe);
  assert.equal(a.id, b.id);
});

test('scanMediaFolder walks nested directories and only picks up supported extensions', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-songindex-'));
  try {
    await fs.mkdir(path.join(dir, 'Artist A'), { recursive: true });
    await fs.writeFile(path.join(dir, 'Artist A', 'Song One.mp4'), '');
    await fs.writeFile(path.join(dir, 'Song Two.mkv'), '');
    await fs.writeFile(path.join(dir, 'Song Three.m4a'), '');
    await fs.writeFile(path.join(dir, 'not-a-song.txt'), '');
    await fs.writeFile(path.join(dir, 'cover.jpg'), '');

    const probe = async () => null;
    const songs = await scanMediaFolder(dir, { probe });

    assert.equal(songs.length, 3);
    const titles = songs.map((s) => s.title).sort();
    assert.deepEqual(titles, ['Song One', 'Song Three', 'Song Two']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('SongIndex.search returns everything for an empty query and fuzzy-matches otherwise', () => {
  const index = new SongIndex([
    { id: '1', title: 'Bohemian Rhapsody', artist: 'Queen' },
    { id: '2', title: 'Take On Me', artist: 'a-ha' },
    { id: '3', title: 'Africa', artist: 'Toto' },
  ]);

  assert.equal(index.search('').length, 3);
  assert.equal(index.search('   ').length, 3);

  const results = index.search('bohemian');
  assert.equal(results.length, 1);
  assert.equal(results[0].id, '1');

  // fuzzy: tolerates a typo
  const typoResults = index.search('rapsody');
  assert.ok(typoResults.some((s) => s.id === '1'));
});

test('SongIndex.getById and getAll', () => {
  const index = new SongIndex([{ id: 'abc', title: 'X' }]);
  assert.equal(index.getById('abc').title, 'X');
  assert.equal(index.getById('missing'), null);
  assert.equal(index.getAll().length, 1);
});
