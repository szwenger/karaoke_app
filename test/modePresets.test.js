const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { CustomModePresets, loadCustomPresets, saveCustomPresets, makePresetId } = require('../src/modePresets');

test('loadCustomPresets returns [] when the file does not exist yet', async () => {
  const presets = await loadCustomPresets(path.join(os.tmpdir(), 'karaoke-presets-does-not-exist', 'mode-presets.json'));
  assert.deepEqual(presets, []);
});

test('loadCustomPresets returns [] for a corrupt or non-array file rather than throwing', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-presets-corrupt-'));
  try {
    const badJson = path.join(dir, 'a.json');
    await fs.writeFile(badJson, 'not valid json{{{');
    assert.deepEqual(await loadCustomPresets(badJson), []);

    const notArray = path.join(dir, 'b.json');
    await fs.writeFile(notArray, JSON.stringify({ oops: true }));
    assert.deepEqual(await loadCustomPresets(notArray), []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('saveCustomPresets then loadCustomPresets round-trips, creating the directory if needed', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-presets-roundtrip-'));
  try {
    const presetsPath = path.join(dir, 'nested', 'mode-presets.json');
    const data = [{ id: 'custom-party', name: 'Party', custom: true, settings: { autoAdvance: true } }];
    await saveCustomPresets(data, presetsPath);
    assert.deepEqual(await loadCustomPresets(presetsPath), data);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('makePresetId slugifies the name and de-dupes against existing ids', () => {
  assert.equal(makePresetId('Late Night', []), 'custom-late-night');
  assert.equal(makePresetId('Late Night', ['custom-late-night']), 'custom-late-night-2');
  assert.equal(makePresetId('Late Night', ['custom-late-night', 'custom-late-night-2']), 'custom-late-night-3');
  assert.equal(makePresetId('!!!', []), 'custom-preset');
});

test('CustomModePresets.add appends a preset, marks it custom, and persists it to disk', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-presets-add-'));
  try {
    const presetsPath = path.join(dir, 'mode-presets.json');
    const store = new CustomModePresets([], presetsPath);
    const preset = await store.add('Late Night', { autoAdvance: false });

    assert.equal(preset.id, 'custom-late-night');
    assert.equal(preset.name, 'Late Night');
    assert.equal(preset.custom, true);
    assert.deepEqual(preset.settings, { autoAdvance: false });
    assert.deepEqual(store.list(), [preset]);
    assert.deepEqual(await loadCustomPresets(presetsPath), [preset]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('CustomModePresets.remove deletes an existing preset and persists the removal; returns false for an unknown id', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-presets-remove-'));
  try {
    const presetsPath = path.join(dir, 'mode-presets.json');
    const store = new CustomModePresets([], presetsPath);
    const preset = await store.add('Party', { autoAdvance: true });

    assert.equal(await store.remove('not-a-real-id'), false);
    assert.deepEqual(store.list(), [preset]);

    assert.equal(await store.remove(preset.id), true);
    assert.deepEqual(store.list(), []);
    assert.deepEqual(await loadCustomPresets(presetsPath), []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('CustomModePresets.load seeds from an existing file', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-presets-load-'));
  try {
    const presetsPath = path.join(dir, 'mode-presets.json');
    const data = [{ id: 'custom-x', name: 'X', custom: true, settings: {} }];
    await saveCustomPresets(data, presetsPath);

    const store = await CustomModePresets.load(presetsPath);
    assert.deepEqual(store.list(), data);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
