const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { ensureChromium } = require('../scripts/ensure-chromium');

const VERSION = '1.2.3';

async function run(t, { stamp, present, install }) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke chromium '));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  if (stamp) await fs.writeFile(path.join(dataDir, `chromium-${VERSION}`), '');
  let installs = 0;
  const result = await ensureChromium({
    dataDir,
    playwrightVersion: VERSION,
    browserPresent: () => present,
    install: async () => { installs++; return install(); },
    log: () => {},
  });
  const stamped = await fs.access(path.join(dataDir, `chromium-${VERSION}`)).then(() => true, () => false);
  return { result, installs, stamped };
}

test('downloads when there is no stamp and no browser', async (t) => {
  const r = await run(t, { stamp: false, present: false, install: () => true });
  assert.deepEqual(r, { result: true, installs: 1, stamped: true });
});

test('does nothing when stamp and browser are both there', async (t) => {
  const r = await run(t, { stamp: true, present: true, install: () => true });
  assert.deepEqual(r, { result: true, installs: 0, stamped: true });
});

test('downloads again when the browser cache was cleared', async (t) => {
  const r = await run(t, { stamp: true, present: false, install: () => true });
  assert.deepEqual(r, { result: true, installs: 1, stamped: true });
});

test('downloads when a browser exists but no download ever finished', async (t) => {
  const r = await run(t, { stamp: false, present: true, install: () => true });
  assert.deepEqual(r, { result: true, installs: 1, stamped: true });
});

test('a failed download returns false and leaves no stamp', async (t) => {
  const r = await run(t, { stamp: false, present: false, install: () => false });
  assert.deepEqual(r, { result: false, installs: 1, stamped: false });
});

test('a crashing download returns false and leaves no stamp', async (t) => {
  const r = await run(t, { stamp: false, present: false, install: () => { throw new Error('offline'); } });
  assert.deepEqual(r, { result: false, installs: 1, stamped: false });
});
