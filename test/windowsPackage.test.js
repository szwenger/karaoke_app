const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const REPO = path.join(__dirname, '..');
const options = { skip: process.platform !== 'win32' };

// What the build needs from a checkout.
const NEEDED = ['src', 'platform', 'public', 'assets', 'scripts', 'packaging', 'launch.bat', 'config.example.json',
  'package.json', 'package-lock.json', 'LICENSE', 'README.md'];

// A developer's own files, which must never end up in a package.
const PRIVATE = ['config.local.json', 'data/favorites.json', '.cache/x', 'logs/x.log', 'test/x.test.js',
  'public/vendor/stale.js', 'docs/x.md', 'scripts/linux/tray.py'];

// Checkout files an installed copy has no use for.
const UNUSED = ['scripts/linux', 'scripts/packaging', 'launch.sh', 'packaging', 'build'];

test('build-windows.ps1 stages only what an installed copy needs', options, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke package '));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const entry of NEEDED) {
    await fs.cp(path.join(REPO, entry), path.join(root, entry), { recursive: true });
  }
  for (const file of PRIVATE) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), 'private');
  }

  execFileSync('pwsh', ['-NoProfile', '-File', 'scripts/packaging/build-windows.ps1', '-StageOnly', '-SkipDeps'], { cwd: root, stdio: 'pipe' });

  const stage = path.join(root, 'build', 'windows', 'app');
  for (const file of ['packaged', 'src/server.js', 'platform/windows.js', 'launch.bat', 'scripts/tray.ps1', 'scripts/splash.ps1',
    'scripts/launch-tray-hidden.vbs', 'scripts/ensure-chromium.js', 'scripts/copy-vendor.js', 'assets/icon.ico',
    'licenses/THIRD-PARTY.txt', 'licenses/GPL-2.0.txt', 'licenses/GPL-3.0.txt', 'LICENSE', 'config.example.json']) {
    await fs.access(path.join(stage, file));
  }
  for (const file of [...PRIVATE, ...UNUSED]) {
    await assert.rejects(fs.access(path.join(stage, file)), `${file} was staged`);
  }
});

test('THIRD-PARTY.txt names every pinned version', async () => {
  const deps = require('../packaging/windows/deps.json');
  const notice = await fs.readFile(path.join(REPO, 'packaging', 'windows', 'THIRD-PARTY.txt'), 'utf8');
  for (const [name, dep] of Object.entries(deps)) {
    assert.ok(notice.includes(dep.version), `${name} ${dep.version} is not in THIRD-PARTY.txt`);
  }
});
