const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const REPO = path.join(__dirname, '..');
const options = { skip: path.sep === '\\' };

// What the build needs from a checkout.
const NEEDED = ['src', 'platform', 'public', 'assets', 'scripts', 'packaging', 'launch.sh', 'config.example.json',
  'package.json', 'package-lock.json', 'LICENSE', 'README.md'];

// A developer's own files, which must never end up in a package.
const PRIVATE = ['config.local.json', 'data/favorites.json', '.cache/song-scan-cache.json', 'logs/x.log',
  'karaoke_app-downloads/y.mp4', 'test/x.test.js', 'public/vendor/stale.js', 'scripts/linux/__pycache__/tray.pyc'];

// Checkout files an installed copy has no use for.
const UNUSED = ['scripts/linux/test_tray_core.py', 'scripts/tray.ps1'];

test('build-linux.sh stages only what an installed copy needs, readable by every user', options, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke package '));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const entry of NEEDED) {
    await fs.cp(path.join(REPO, entry), path.join(root, entry), { recursive: true }).catch((err) => {
      if (err.code !== 'ENOENT') throw err;
    });
  }
  for (const file of PRIVATE) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), 'private');
  }
  // A restrictive umask on the build machine must not leak into the package.
  await fs.chmod(path.join(root, 'src', 'server.js'), 0o600);

  execFileSync('bash', ['-c', 'umask 077; exec bash scripts/packaging/build-linux.sh --stage-only'], {
    cwd: root, env: { ...process.env, KARAOKE_STAGE_SKIP_DEPS: '1' }, stdio: 'pipe',
  });

  const stage = path.join(root, 'build', 'linux', 'app');
  for (const file of ['packaged', 'src/server.js', 'platform/linux.js', 'public/index.html', 'scripts/linux/tray.py', 'scripts/copy-vendor.js', 'LICENSE']) {
    await fs.access(path.join(stage, file));
  }
  assert.equal((await fs.stat(path.join(stage, 'launch.sh'))).mode & 0o777, 0o755);
  for (const file of [...PRIVATE, ...UNUSED]) {
    await assert.rejects(fs.access(path.join(stage, file)), `${file} was staged`);
  }
  for (const entry of ['.', ...await fs.readdir(stage, { recursive: true })]) {
    const stat = await fs.stat(path.join(stage, entry));
    const wanted = stat.isDirectory() ? 0o055 : 0o044;
    assert.equal(stat.mode & wanted, wanted, `${entry} is not readable by every user`);
  }
});
