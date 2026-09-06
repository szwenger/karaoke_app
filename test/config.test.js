const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../src/config');

test('loadConfig returns the parsed JSON file contents', () => {
  const tmpPath = path.join(os.tmpdir(), `karaoke-config-test-${Date.now()}.json`);
  fs.writeFileSync(tmpPath, JSON.stringify({ wifiSsid: 'MyHotspot', wifiPassword: 'hunter2' }));
  try {
    assert.deepEqual(loadConfig(tmpPath), { wifiSsid: 'MyHotspot', wifiPassword: 'hunter2' });
  } finally {
    fs.unlinkSync(tmpPath);
  }
});

test('loadConfig returns {} when the file does not exist', () => {
  const missingPath = path.join(os.tmpdir(), `karaoke-config-missing-${Date.now()}.json`);
  assert.deepEqual(loadConfig(missingPath), {});
});

test('loadConfig returns {} for invalid JSON rather than throwing', () => {
  const tmpPath = path.join(os.tmpdir(), `karaoke-config-invalid-${Date.now()}.json`);
  fs.writeFileSync(tmpPath, '{ not valid json');
  try {
    assert.deepEqual(loadConfig(tmpPath), {});
  } finally {
    fs.unlinkSync(tmpPath);
  }
});
