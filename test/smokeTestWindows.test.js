const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

// Runs smoke-test.ps1 against a fake install folder: every bundled program is a
// copy of this Node, and the server is a stub, so nothing is installed.
const SCRIPT = path.join(__dirname, '..', 'scripts', 'packaging', 'smoke-test.ps1');
const options = { skip: process.platform !== 'win32' };

async function runSmoke(t, { strayWrite = false, ci = true } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke smoke '));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const app = path.join(root, 'Karaoke Queue Тест (fake)');
  await fs.mkdir(path.join(app, 'runtime', 'bin'), { recursive: true });
  await fs.mkdir(path.join(app, 'src'));
  await fs.copyFile(process.execPath, path.join(app, 'runtime', 'node.exe'));
  for (const exe of ['mpv', 'ffmpeg', 'ffprobe', 'yt-dlp']) {
    await fs.copyFile(process.execPath, path.join(app, 'runtime', 'bin', `${exe}.exe`));
  }
  const server = `
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
${strayWrite ? "fs.writeFileSync(path.join(__dirname, 'stray'), 'x');" : ''}
http.createServer((req, res) => {
  if (req.method === 'POST') {
    fs.mkdirSync(process.env.KARAOKE_DATA_DIR, { recursive: true });
    fs.writeFileSync(path.join(process.env.KARAOKE_DATA_DIR, 'settings.json'), '{}');
  }
  res.end('{}');
}).listen(Number(process.env.PORT), '127.0.0.1');
`;
  await fs.writeFile(path.join(app, 'src', 'server.js'), server);
  const env = { ...process.env };
  if (ci) env.CI = 'true'; else delete env.CI;
  const result = spawnSync('pwsh', ['-NoProfile', '-File', SCRIPT, '-Setup', 'x', '-InstallDir', app, '-SkipInstall'], { encoding: 'utf8', env, timeout: 90_000 });
  return result;
}

test('smoke-test.ps1 passes for a server that keeps out of its install folder', options, async (t) => {
  const result = await runSmoke(t);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Smoke test passed\./);
});

test('smoke-test.ps1 fails for a server that writes next to its code', options, async (t) => {
  const result = await runSmoke(t, { strayWrite: true });
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /install folder .* changed/);
});

test('smoke-test.ps1 refuses to run outside CI', options, async (t) => {
  const result = await runSmoke(t, { ci: false });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /CI=true/);
});
