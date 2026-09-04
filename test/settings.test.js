const test = require('node:test');
const assert = require('node:assert/strict');
const { Settings } = require('../src/settings');

test('defaults to unrestricted (open to everyone)', () => {
  const settings = new Settings();
  assert.deepEqual(settings.getState(), { restrictQueueControlsToAdmin: false });
});

test('setRestrictQueueControlsToAdmin updates state and emits change', () => {
  const settings = new Settings();
  const events = [];
  settings.on('change', (state) => events.push(state));

  const result = settings.setRestrictQueueControlsToAdmin(true);

  assert.deepEqual(result, { restrictQueueControlsToAdmin: true });
  assert.deepEqual(settings.getState(), { restrictQueueControlsToAdmin: true });
  assert.deepEqual(events, [{ restrictQueueControlsToAdmin: true }]);
});

test('setRestrictQueueControlsToAdmin rejects non-boolean values', () => {
  const settings = new Settings();
  assert.throws(() => settings.setRestrictQueueControlsToAdmin('yes'), RangeError);
  assert.throws(() => settings.setRestrictQueueControlsToAdmin(1), RangeError);
  assert.throws(() => settings.setRestrictQueueControlsToAdmin(null), RangeError);
});
