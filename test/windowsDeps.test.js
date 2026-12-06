const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const REPO = path.join(__dirname, '..');
const LIB = path.join(REPO, 'scripts', 'packaging', 'windows-lib.ps1');
const options = { skip: process.platform !== 'win32' };

function pwsh(code, env = {}) {
  return spawnSync('pwsh', ['-NoProfile', '-Command', `$ErrorActionPreference = 'Stop'; . $env:LIB; ${code}`], { encoding: 'utf8', env: { ...process.env, LIB, ...env } });
}

async function tempFile(t, content = 'hello') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke deps '));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'a.bin');
  await fs.writeFile(file, content);
  return { dir, file, sha: crypto.createHash('sha256').update(content).digest('hex') };
}

test('Assert-FileSha256 accepts the right hash, in either case', options, async (t) => {
  const { file, sha } = await tempFile(t);
  assert.equal(pwsh('Assert-FileSha256 -Path $env:F -Expected $env:H', { F: file, H: sha }).status, 0);
  assert.equal(pwsh('Assert-FileSha256 -Path $env:F -Expected $env:H', { F: file, H: sha.toUpperCase() }).status, 0);
});

test('Assert-FileSha256 throws on a wrong hash and names both', options, async (t) => {
  const { file, sha } = await tempFile(t);
  const result = pwsh('Assert-FileSha256 -Path $env:F -Expected ("0" * 64)', { F: file });
  assert.notEqual(result.status, 0);
  assert.ok((result.stdout + result.stderr).includes(sha), 'actual hash not reported');
});

test('Save-Verified copies a local source, and leaves no file on a wrong hash', options, async (t) => {
  const { dir, file, sha } = await tempFile(t);
  const good = path.join(dir, 'good.bin');
  assert.equal(pwsh('Save-Verified -Url $env:F -Path $env:T -Sha256 $env:H', { F: file, T: good, H: sha }).status, 0);
  assert.equal(await fs.readFile(good, 'utf8'), 'hello');
  const bad = path.join(dir, 'bad.bin');
  assert.notEqual(pwsh('Save-Verified -Url $env:F -Path $env:T -Sha256 ("0" * 64)', { F: file, T: bad }).status, 0);
  await assert.rejects(fs.access(bad));
});

test('Save-Verified reuses a file that already has the right hash', options, async (t) => {
  const { file, sha } = await tempFile(t);
  // The source does not exist: only a reuse can succeed.
  assert.equal(pwsh('Save-Verified -Url (Join-Path $env:TEMP "missing-source.bin") -Path $env:T -Sha256 $env:H', { T: file, H: sha }).status, 0);
});

test('deps.json pins every download with https and a SHA-256', () => {
  const deps = require('../packaging/windows/deps.json');
  for (const name of ['mpv', 'ffmpeg', 'ytdlp']) {
    assert.match(deps[name].url, /^https:\/\//, name);
    assert.match(deps[name].sha256, /^[0-9a-f]{64}$/, name);
    assert.ok(deps[name].version, name);
  }
  assert.ok(deps.node.version);
});
