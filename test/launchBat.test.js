const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const REPO = path.join(__dirname, '..');
const options = { skip: process.platform !== 'win32' };

// Runs a copy of launch.bat in dry-run mode so nothing starts and nothing asks.
async function runLaunch(t, { packaged, localAppData = 'local', env = {} }) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke launch '));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const app = path.join(root, 'app');
  await fs.mkdir(app);
  for (const file of ['launch.bat', 'config.example.json']) await fs.copyFile(path.join(REPO, file), path.join(app, file));
  if (packaged) await fs.writeFile(path.join(app, 'packaged'), '');
  const appData = path.join(root, 'roaming');
  const local = path.join(root, localAppData);
  await fs.mkdir(appData);
  await fs.mkdir(local, { recursive: true });
  const clean = { ...process.env };
  for (const key of Object.keys(clean)) if (key.startsWith('KARAOKE_')) delete clean[key];
  const result = spawnSync('cmd', ['/c', '.\\launch.bat'], {
    cwd: app, encoding: 'utf8', timeout: 30_000,
    env: { ...clean, MEDIA_DIR: root, KARAOKE_DRY_RUN: '1', APPDATA: appData, LOCALAPPDATA: local, ...env },
  });
  const exists = (p) => fs.access(p).then(() => true, () => false);
  return { result, app, appData, local, exists };
}

test('source checkout: seeds config next to the script, touches no per-user folder', options, async (t) => {
  const { result, app, appData, exists } = await runLaunch(t, { packaged: false });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /MEDIA_DIR=/);
  assert.ok(await exists(path.join(app, 'config.local.json')));
  assert.deepEqual(await fs.readdir(appData), []);
});

test('packaged: config goes to APPDATA, not next to the script', options, async (t) => {
  const { result, app, appData, exists } = await runLaunch(t, { packaged: true });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(await exists(path.join(appData, 'karaoke-app', 'config.local.json')));
  assert.ok(!(await exists(path.join(app, 'config.local.json'))));
});

test('packaged: a profile path with spaces, parentheses and Cyrillic works', options, async (t) => {
  const { result, appData, exists } = await runLaunch(t, { packaged: true, localAppData: 'Иван (работа)' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(await exists(path.join(appData, 'karaoke-app', 'config.local.json')));
});

test('packaged: default data dir, and a preset one is kept', options, async (t) => {
  const first = await runLaunch(t, { packaged: true });
  assert.match(first.result.stdout, /KARAOKE_DATA_DIR=.*karaoke-app\\data\r?\n/);
  const preset = path.join(os.tmpdir(), 'karaoke preset data');
  const second = await runLaunch(t, { packaged: true, env: { KARAOKE_DATA_DIR: preset } });
  assert.ok(second.result.stdout.includes('KARAOKE_DATA_DIR=' + preset + String.fromCharCode(13, 10)), second.result.stdout);
});

test('launch.bat starts the bundled node from one intact line', () => {
  const text = require('node:fs').readFileSync(path.join(REPO, 'launch.bat'), 'utf8');
  const line = text.split(/\r?\n/).find((l) => l.includes('ensure-chromium.js'));
  assert.ok(line, 'no ensure-chromium line');
  assert.ok(line.includes('runtime\\node.exe'), 'bundled node path is broken: ' + line);
});

test('packaged: the bundled programs come first on PATH', options, async (t) => {
  const { result } = await runLaunch(t, { packaged: true });
  assert.match(result.stdout, /^PATH=[^;]*\\runtime\\bin;/m);
});

test('launch.bat contains no stray control characters', () => {
  const text = require('node:fs').readFileSync(path.join(REPO, 'launch.bat'), 'utf8');
  assert.doesNotMatch(text, /[\x00-\x08\x0b\x0c\x0e-\x1f]/);
});
