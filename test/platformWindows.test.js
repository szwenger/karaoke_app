const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const windows = require('../platform/windows');
const { getSystemFontPath, SYSTEM_FONT_CANDIDATES } = windows;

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

test('findMpvOnPath finds mpv in a folder with spaces, parentheses and Cyrillic', async (t) => {
  const fsp = require('node:fs/promises');
  const os = require('node:os');
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'Иван (работа) '));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  await fsp.writeFile(path.join(dir, 'mpv.exe'), '');
  assert.equal(windows.findMpvOnPath({ PATH: `C:\nowhere;${dir}` }), path.join(dir, 'mpv.exe'));
  assert.equal(windows.findMpvOnPath({ PATH: 'C:\nowhere' }), null);
});
