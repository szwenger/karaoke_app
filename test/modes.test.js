const test = require('node:test');
const assert = require('node:assert/strict');
const { MODE_PRESETS, MODE_SETTINGS_KEYS } = require('../src/modes');
const { Settings, DEFAULTS } = require('../src/settings');

test('MODE_PRESETS is non-empty and every entry has the required shape', () => {
  assert.ok(MODE_PRESETS.length >= 1);
  for (const mode of MODE_PRESETS) {
    assert.equal(typeof mode.id, 'string');
    assert.equal(typeof mode.nameKey, 'string');
    assert.equal(typeof mode.descriptionKey, 'string');
    assert.equal(typeof mode.settings, 'object');
  }
});

test('every preset\'s settings validate against the real Settings schema, generically (no preset hardcoded)', () => {
  for (const mode of MODE_PRESETS) {
    const settings = new Settings();
    assert.doesNotThrow(() => settings.update(mode.settings));
  }
});

test('MODE_SETTINGS_KEYS excludes showModeSelector — a preset must never turn the selector back off', () => {
  assert.ok(!MODE_SETTINGS_KEYS.includes('showModeSelector'));
  for (const mode of MODE_PRESETS) {
    assert.ok(!('showModeSelector' in mode.settings));
  }
});

test('"Non-Stop Karaoke" reproduces the app\'s real current/default settings exactly', () => {
  const preset = MODE_PRESETS.find((m) => m.id === 'non-stop-karaoke');
  assert.ok(preset, 'expected a non-stop-karaoke preset to exist');
  const { showModeSelector, ...expected } = DEFAULTS;
  assert.deepEqual(preset.settings, expected);
});

test('selecting a preset never mutates it — applying it to a live Settings instance and then changing settings leaves the exported preset untouched', () => {
  const preset = MODE_PRESETS.find((m) => m.id === 'non-stop-karaoke');
  const before = JSON.parse(JSON.stringify(preset));

  const settings = new Settings();
  settings.update(preset.settings);
  settings.update({ autoAdvance: false, intermissionSeconds: 15 });

  assert.deepEqual(preset, before);
  // Re-fetching the module's export (same reference) still matches the
  // original snapshot — nothing anywhere wrote back into it.
  assert.deepEqual(MODE_PRESETS.find((m) => m.id === 'non-stop-karaoke'), before);
});

test('adding a new preset requires no change to any of the above generic checks (data-only registry)', () => {
  // Simulates "someone appended a preset" without touching this test file or
  // src/modes.js's core logic — proves the shape/validation checks above are
  // generic, not hand-tuned to non-stop-karaoke specifically.
  const fakePresets = [...MODE_PRESETS, { id: 'party-mode', nameKey: 'x', descriptionKey: 'y', settings: { autoAdvance: false } }];
  for (const mode of fakePresets) {
    const settings = new Settings();
    assert.doesNotThrow(() => settings.update(mode.settings));
  }
});
