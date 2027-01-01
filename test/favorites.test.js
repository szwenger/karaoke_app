const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Favorites, loadFavorites, saveFavorites } = require('../src/favorites');

test('loadFavorites returns {} when the file does not exist yet', async () => {
  const favorites = await loadFavorites(path.join(os.tmpdir(), 'karaoke-favorites-does-not-exist', 'favorites.json'));
  assert.deepEqual(favorites, {});
});

test('loadFavorites returns {} for a corrupt or non-object file rather than throwing', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-favorites-corrupt-'));
  try {
    const badJson = path.join(dir, 'a.json');
    await fs.writeFile(badJson, 'not valid json{{{');
    assert.deepEqual(await loadFavorites(badJson), {});

    const notObject = path.join(dir, 'b.json');
    await fs.writeFile(notObject, JSON.stringify([1, 2, 3]));
    assert.deepEqual(await loadFavorites(notObject), {});
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('saveFavorites then loadFavorites round-trips, creating the directory if needed', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-favorites-roundtrip-'));
  try {
    const favoritesPath = path.join(dir, 'nested', 'favorites.json');
    await saveFavorites({ abc: 111 }, favoritesPath);
    assert.deepEqual(await loadFavorites(favoritesPath), { abc: 111 });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Favorites.has() reflects seeded entries, add() records a timestamp and persists', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-favorites-add-'));
  try {
    const favoritesPath = path.join(dir, 'favorites.json');
    const store = new Favorites({ abc: 111 }, favoritesPath);
    assert.equal(store.has('abc'), true);
    assert.equal(store.has('xyz'), false);

    await store.add('xyz');
    assert.equal(store.has('xyz'), true);
    const persisted = await loadFavorites(favoritesPath);
    assert.equal(typeof persisted.xyz, 'number');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Favorites.add() on an already-favorited id is a no-op (keeps the original timestamp)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-favorites-dedupe-'));
  try {
    const favoritesPath = path.join(dir, 'favorites.json');
    await saveFavorites({ abc: 111 }, favoritesPath);
    const store = await Favorites.load(favoritesPath);
    await store.add('abc');
    assert.deepEqual(await loadFavorites(favoritesPath), { abc: 111 });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Favorites.remove() removes a known id and reports true, reports false for an unknown one, and persists', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-favorites-remove-'));
  try {
    const favoritesPath = path.join(dir, 'favorites.json');
    const store = new Favorites({ abc: 111 }, favoritesPath);
    assert.equal(await store.remove('nope'), false);
    assert.equal(await store.remove('abc'), true);
    assert.equal(store.has('abc'), false);
    assert.deepEqual(await loadFavorites(favoritesPath), {});
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Favorites.ids() returns favorited ids, most-recently-added first', async () => {
  const store = new Favorites({ old: 100, newer: 300, mid: 200 }, path.join(os.tmpdir(), 'karaoke-favorites-order.json'));
  assert.deepEqual(store.ids(), ['newer', 'mid', 'old']);
});

test('Favorites.load() seeds from an existing file', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-favorites-load-'));
  try {
    const favoritesPath = path.join(dir, 'favorites.json');
    await saveFavorites({ 'already-there': 42 }, favoritesPath);

    const store = await Favorites.load(favoritesPath);
    assert.equal(store.has('already-there'), true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a renamed song stays a favorite with its original date', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-favorites-rename-'));
  try {
    const favoritesPath = path.join(dir, 'favorites.json');
    const store = new Favorites({ old: 100 }, favoritesPath);
    await store.replaceSong('old', 'new');
    assert.deepEqual(await loadFavorites(favoritesPath), { new: 100 });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
