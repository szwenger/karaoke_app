const test = require('node:test');
const assert = require('node:assert/strict');
const { getSystemFontPath, SYSTEM_FONT_CANDIDATES } = require('../platform/windows');

// existsSync is injected (see platform/windows.js) so this never depends on
// which fonts are actually installed on the machine running the tests.

test('getSystemFontPath returns the first candidate that exists', () => {
  const existing = SYSTEM_FONT_CANDIDATES[1];
  const existsSync = (candidate) => candidate === existing;
  assert.equal(getSystemFontPath(existsSync), existing);
});

test('getSystemFontPath returns null when none of the candidates exist', () => {
  assert.equal(getSystemFontPath(() => false), null);
});
