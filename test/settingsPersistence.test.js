const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { loadPersistedSettings, savePersistedSettings } = require('../src/settingsPersistence');
const { Settings } = require('../src/settings');

test('loadPersistedSettings returns {} when the file does not exist yet', async () => {
  const state = await loadPersistedSettings(path.join(os.tmpdir(), 'karaoke-settings-does-not-exist', 'settings.json'));
  assert.deepEqual(state, {});
});

test('loadPersistedSettings returns {} for a corrupt file rather than throwing', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-settings-corrupt-'));
  try {
    const statePath = path.join(dir, 'settings.json');
    await fs.writeFile(statePath, 'not valid json{{{');
    assert.deepEqual(await loadPersistedSettings(statePath), {});
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('savePersistedSettings then loadPersistedSettings round-trips, creating the directory if needed', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-settings-roundtrip-'));
  try {
    const statePath = path.join(dir, 'nested', 'settings.json');
    const state = { autoAdvance: false, intermissionSeconds: 15 };
    await savePersistedSettings(state, statePath);
    assert.deepEqual(await loadPersistedSettings(statePath), state);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('wiring a Settings instance to auto-save on change (main()\'s actual pattern) persists every update, and the saved state re-seeds a fresh Settings instance across a simulated restart', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-settings-wired-'));
  try {
    const statePath = path.join(dir, 'settings.json');
    const settings = new Settings();
    // Same chained-save pattern as main() in src/server.js: emit() is
    // synchronous and doesn't wait on listener promises, so two 'change'
    // events in quick succession must chain off each other rather than fire
    // independent concurrent writes to the same file (which race, with no
    // guarantee the temporally later state wins on disk).
    let saveChain = Promise.resolve();
    settings.on('change', (state) => {
      saveChain = saveChain.then(() => savePersistedSettings(state, statePath));
    });

    settings.update({ autoAdvance: false });
    settings.update({ intermissionSeconds: 10, showQueueEta: true });
    await saveChain;

    const persisted = await loadPersistedSettings(statePath);
    assert.equal(persisted.autoAdvance, false);
    assert.equal(persisted.intermissionSeconds, 10);
    assert.equal(persisted.showQueueEta, true);

    // Simulated restart: a fresh Settings instance seeded from the persisted
    // file must reproduce the exact live state from before "restart" —
    // this is the actual bug being fixed (nothing previously wrote this file
    // at all, so every restart silently reset to hardcoded DEFAULTS).
    const restarted = new Settings(persisted);
    assert.equal(restarted.getState().autoAdvance, false);
    assert.equal(restarted.getState().intermissionSeconds, 10);
    assert.equal(restarted.getState().showQueueEta, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
