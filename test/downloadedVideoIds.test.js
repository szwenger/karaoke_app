const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { DownloadedVideoIds, loadDownloadedVideoIds, saveDownloadedVideoIds } = require('../src/downloadedVideoIds');

test('loadDownloadedVideoIds returns [] when the file does not exist yet', async () => {
  const ids = await loadDownloadedVideoIds(path.join(os.tmpdir(), 'karaoke-ids-does-not-exist', 'ids.json'));
  assert.deepEqual(ids, []);
});

test('loadDownloadedVideoIds returns [] for a corrupt or non-array file rather than throwing', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-ids-corrupt-'));
  try {
    const badJson = path.join(dir, 'a.json');
    await fs.writeFile(badJson, 'not valid json{{{');
    assert.deepEqual(await loadDownloadedVideoIds(badJson), []);

    const notArray = path.join(dir, 'b.json');
    await fs.writeFile(notArray, JSON.stringify({ oops: true }));
    assert.deepEqual(await loadDownloadedVideoIds(notArray), []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('saveDownloadedVideoIds then loadDownloadedVideoIds round-trips, creating the directory if needed', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-ids-roundtrip-'));
  try {
    const idsPath = path.join(dir, 'nested', 'ids.json');
    await saveDownloadedVideoIds(['abc', 'def'], idsPath);
    assert.deepEqual(await loadDownloadedVideoIds(idsPath), ['abc', 'def']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('DownloadedVideoIds.has() reflects the seeded ids, and add() extends it and persists', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-ids-add-'));
  try {
    const idsPath = path.join(dir, 'ids.json');
    const store = new DownloadedVideoIds(['abc'], idsPath);
    assert.equal(store.has('abc'), true);
    assert.equal(store.has('xyz'), false);

    await store.add('xyz');
    assert.equal(store.has('xyz'), true);
    assert.deepEqual((await loadDownloadedVideoIds(idsPath)).sort(), ['abc', 'xyz']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('DownloadedVideoIds.add() does not duplicate an id that is already recorded', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-ids-dedupe-'));
  try {
    const idsPath = path.join(dir, 'ids.json');
    await saveDownloadedVideoIds(['abc'], idsPath);
    const store = await DownloadedVideoIds.load(idsPath);
    await store.add('abc');
    assert.deepEqual(await loadDownloadedVideoIds(idsPath), ['abc']);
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
