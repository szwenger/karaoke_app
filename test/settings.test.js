const test = require('node:test');
const assert = require('node:assert/strict');
const { Settings } = require('../src/settings');

test('defaults: queue controls open to everyone, auto-advance on', () => {
  const settings = new Settings();
  assert.deepEqual(settings.getState(), { restrictQueueControlsToAdmin: false, autoAdvance: true });
});

test('update() merges only the given keys, leaving others untouched', () => {
  const settings = new Settings();
  const events = [];
  settings.on('change', (state) => events.push(state));

  const afterFirst = settings.update({ restrictQueueControlsToAdmin: true });
  assert.deepEqual(afterFirst, { restrictQueueControlsToAdmin: true, autoAdvance: true });

  const afterSecond = settings.update({ autoAdvance: false });
  assert.deepEqual(afterSecond, { restrictQueueControlsToAdmin: true, autoAdvance: false });

  assert.deepEqual(events, [
    { restrictQueueControlsToAdmin: true, autoAdvance: true },
    { restrictQueueControlsToAdmin: true, autoAdvance: false },
  ]);
});

test('update() can change multiple keys in one call', () => {
  const settings = new Settings();
  const result = settings.update({ restrictQueueControlsToAdmin: true, autoAdvance: false });
  assert.deepEqual(result, { restrictQueueControlsToAdmin: true, autoAdvance: false });
});

test('update() rejects non-boolean values without applying any change in the same call', () => {
  const settings = new Settings();
  assert.throws(() => settings.update({ restrictQueueControlsToAdmin: 'yes' }), RangeError);
  assert.throws(() => settings.update({ autoAdvance: 1 }), RangeError);
  // A bad field alongside a good one should apply neither.
  assert.throws(() => settings.update({ autoAdvance: false, restrictQueueControlsToAdmin: 'nope' }), RangeError);
  assert.deepEqual(settings.getState(), { restrictQueueControlsToAdmin: false, autoAdvance: true });
});

test('update() rejects unknown keys and non-object input', () => {
  const settings = new Settings();
  assert.throws(() => settings.update({ notARealSetting: true }), RangeError);
  assert.throws(() => settings.update(null), RangeError);
  assert.throws(() => settings.update('nope'), RangeError);
});
