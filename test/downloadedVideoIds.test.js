const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { DownloadedVideoIds, loadDownloadedVideoIds, saveDownloadedVideoIds } = require('../src/downloadedVideoIds');

test('loadDownloadedVideoIds returns {} when the file does not exist yet', async () => {
  const ids = await loadDownloadedVideoIds(path.join(os.tmpdir(), 'karaoke-ids-does-not-exist', 'ids.json'));
  assert.deepEqual(ids, {});
});

test('loadDownloadedVideoIds returns {} for a corrupt file and reads the old list format rather than throwing', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-ids-corrupt-'));
  try {
    const badJson = path.join(dir, 'a.json');
    await fs.writeFile(badJson, 'not valid json{{{');
    assert.deepEqual(await loadDownloadedVideoIds(badJson), {});

    const oldFormat = path.join(dir, 'b.json');
    await fs.writeFile(oldFormat, JSON.stringify(['abc']));
    assert.deepEqual(await loadDownloadedVideoIds(oldFormat), { abc: null });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('saveDownloadedVideoIds then loadDownloadedVideoIds round-trips, creating the directory if needed', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-ids-roundtrip-'));
  try {
    const idsPath = path.join(dir, 'nested', 'ids.json');
    await saveDownloadedVideoIds({ abc: 'song-1', def: null }, idsPath);
    assert.deepEqual(await loadDownloadedVideoIds(idsPath), { abc: 'song-1', def: null });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('DownloadedVideoIds.has() reflects the seeded ids, and add() extends it and persists', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-ids-add-'));
  try {
    const idsPath = path.join(dir, 'ids.json');
    const store = new DownloadedVideoIds({ abc: null }, idsPath);
    assert.equal(store.has('abc'), true);
    assert.equal(store.has('xyz'), false);

    await store.add('xyz', 'song-9');
    assert.equal(store.songId('xyz'), 'song-9');
    await store.replaceSong('song-9', 'song-10');
    assert.equal(store.has('xyz'), true);
    assert.deepEqual(await loadDownloadedVideoIds(idsPath), { abc: null, xyz: 'song-10' });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('DownloadedVideoIds.add() does not duplicate an id that is already recorded', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-ids-dedupe-'));
  try {
    const idsPath = path.join(dir, 'ids.json');
    await saveDownloadedVideoIds({ abc: null }, idsPath);
    const store = await DownloadedVideoIds.load(idsPath);
    await store.add('abc');
    assert.deepEqual(await loadDownloadedVideoIds(idsPath), { abc: null });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('DownloadedVideoIds.load() seeds from an existing file', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-ids-load-'));
  try {
    const idsPath = path.join(dir, 'ids.json');
    await saveDownloadedVideoIds(['already-there'], idsPath);

    const store = await DownloadedVideoIds.load(idsPath);
    assert.equal(store.has('already-there'), true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
