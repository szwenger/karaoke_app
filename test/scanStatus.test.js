// test/scanStatus.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeStatus, isCancelled, clearCancelFlag } = require('../src/scanStatus');

function tmpPath(name) {
  return path.join(os.tmpdir(), `karaoke-scanstatus-test-${name}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
}

test('writeStatus writes the given fields as JSON to the given path', () => {
  const statusPath = tmpPath('write');
  try {
    writeStatus({ phase: 'Scanning...', done: 3, total: 10, finished: false, error: null, progress: 0.5 }, statusPath);
    const parsed = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    assert.deepEqual(parsed, { phase: 'Scanning...', done: 3, total: 10, finished: false, error: null, progress: 0.5 });
  } finally {
    fs.rmSync(statusPath, { force: true });
  }
});

test('writeStatus defaults done/total/finished/error when omitted', () => {
  const statusPath = tmpPath('defaults');
  try {
    writeStatus({ phase: 'Starting...' }, statusPath);
    const parsed = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    assert.deepEqual(parsed, { phase: 'Starting...', done: 0, total: 0, finished: false, error: null, progress: null });
  } finally {
    fs.rmSync(statusPath, { force: true });
  }
});

test('writeStatus never throws even when the target directory does not exist', () => {
  const statusPath = path.join(tmpPath('missing-dir'), 'status.json');
  assert.doesNotThrow(() => writeStatus({ phase: 'x' }, statusPath));
});

test('isCancelled is false when the flag file does not exist, true once it does', () => {
  const cancelPath = tmpPath('cancel');
  try {
    assert.equal(isCancelled(cancelPath), false);
    fs.writeFileSync(cancelPath, '');
    assert.equal(isCancelled(cancelPath), true);
  } finally {
    fs.rmSync(cancelPath, { force: true });
  }
});

test('clearCancelFlag removes an existing flag and does not throw if it is already gone', () => {
  const cancelPath = tmpPath('clear');
  fs.writeFileSync(cancelPath, '');
  clearCancelFlag(cancelPath);
  assert.equal(fs.existsSync(cancelPath), false);
  assert.doesNotThrow(() => clearCancelFlag(cancelPath));
});
