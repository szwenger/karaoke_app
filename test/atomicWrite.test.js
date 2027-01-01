const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { writeJsonAtomic } = require('../src/atomicWrite');

test('writeJsonAtomic keeps the last of many quick saves and leaves no temp file', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-atomic-'));
  try {
    const file = path.join(dir, 'nested', 'settings.json');
    await Promise.all(Array.from({ length: 20 }, (_, n) => writeJsonAtomic(file, { n })));
    assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { n: 19 });
    assert.deepEqual(await fs.readdir(path.dirname(file)), ['settings.json']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
