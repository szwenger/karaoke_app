const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { UpdateChecker, isNewer } = require('../src/updateCheck');

const SETUP = 'pretend setup program';
const REPO_URL = 'https://github.com/szwenger/karaoke_app/releases';

function release(overrides = {}) {
  return {
    tag_name: 'v0.2.0',
    html_url: `${REPO_URL}/tag/v0.2.0`,
    assets: [
      { name: 'karaoke-queue-0.2.0-1.x86_64.rpm', browser_download_url: `${REPO_URL}/download/v0.2.0/x.rpm`, digest: null },
      {
        name: 'karaoke-queue-0.2.0-setup.exe',
        browser_download_url: `${REPO_URL}/download/v0.2.0/karaoke-queue-0.2.0-setup.exe`,
        digest: `sha256:${crypto.createHash('sha256').update(SETUP).digest('hex')}`,
      },
    ],
    ...overrides,
  };
}

function checker(t, answer, options = {}) {
  const asked = [];
  const tmpDir = path.join(os.tmpdir(), `karaoke-update-test-${crypto.randomUUID()}`);
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));
  const fetchImpl = async (url) => {
    asked.push(url);
    return url.startsWith('https://api.github.com/') ? answer() : new Response(SETUP);
  };
  return { asked, updates: new UpdateChecker({ current: '0.1.1', assetSuffix: '-setup.exe', fetchImpl, tmpDir, ...options }) };
}

test('isNewer compares numbers, not text, and ignores odd tags', () => {
  assert.ok(isNewer('v0.10.0', '0.9.9'));
  assert.ok(isNewer('1.0.0', '0.99.99'));
  assert.ok(!isNewer('0.1.1', '0.1.1'));
  assert.ok(!isNewer('0.1.0', '0.1.1'));
  assert.ok(!isNewer('nightly', '0.1.1'));
});

test('a newer release is reported, downloaded and verified', async (t) => {
  const { updates, asked } = checker(t, () => Response.json(release()));
  const update = await updates.check();
  assert.equal(update.version, '0.2.0');
  assert.equal(update.url, `${REPO_URL}/tag/v0.2.0`);
  await updates.check();
  assert.equal(asked.length, 1); // remembered, not asked again on every page load
  const file = await updates.download();
  assert.equal(path.basename(file), 'karaoke-queue-0.2.0-setup.exe');
  assert.equal(await fs.readFile(file, 'utf8'), SETUP);
});

test('the same version, a missing repository and no internet all report nothing', async (t) => {
  assert.equal(await checker(t, () => Response.json(release({ tag_name: 'v0.1.1' }))).updates.check(), null);
  assert.equal(await checker(t, () => new Response('{}', { status: 404 })).updates.check(), null);
  assert.equal(await checker(t, () => { throw new Error('offline'); }).updates.check(), null);
});

test('a failed check is repeated later and then finds the release', async (t) => {
  let online = false;
  const { updates } = checker(t, () => (online ? Response.json(release()) : new Response('{}', { status: 404 })));
  assert.equal(await updates.check(0), null);
  online = true;
  assert.equal(await updates.check(60_000), null);
  assert.equal((await updates.check(16 * 60_000)).version, '0.2.0');
});

test('a file with the wrong checksum is deleted, not returned', async (t) => {
  const bad = release();
  bad.assets[1].digest = `sha256:${'0'.repeat(64)}`;
  const { updates } = checker(t, () => Response.json(bad));
  await updates.check();
  await assert.rejects(updates.download(), /damaged/);
});

test('without a checksum, from another address or on Linux only the release page is offered', async (t) => {
  const noDigest = release();
  noDigest.assets[1].digest = null;
  const foreign = release();
  foreign.assets[1].browser_download_url = 'https://evil.example/karaoke-queue-0.2.0-setup.exe';
  for (const [body, options] of [[noDigest, {}], [foreign, {}], [release(), { assetSuffix: null }]]) {
    const { updates } = checker(t, () => Response.json(body), options);
    const update = await updates.check();
    assert.equal(update.version, '0.2.0');
    assert.equal(update.setup, null);
    await assert.rejects(updates.download(), /automatically/);
  }
});
