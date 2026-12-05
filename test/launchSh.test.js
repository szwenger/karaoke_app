const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');

// Runs launch.sh from a temp copy of the checkout, with temp XDG dirs and
// stubbed desktop tools first on PATH, so no test can ever start the real
// server, mpv, a dialog or a browser.
const REPO = path.join(__dirname, '..');
const options = { skip: path.sep === '\\' };

async function makeCheckout(t, { stubs = {} } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke launch '));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const app = path.join(root, 'app');
  const bin = path.join(root, 'bin');
  const config = path.join(root, 'config');
  const data = path.join(root, 'data');
  await fs.mkdir(path.join(app, 'scripts', 'linux'), { recursive: true });
  await fs.mkdir(path.join(app, 'src'));
  await fs.mkdir(path.join(app, 'node_modules'));
  await fs.mkdir(bin);
  await fs.copyFile(path.join(REPO, 'launch.sh'), path.join(app, 'launch.sh'));
  await fs.chmod(path.join(app, 'launch.sh'), 0o755);
  await fs.copyFile(path.join(REPO, 'config.example.json'), path.join(app, 'config.example.json'));
  await fs.writeFile(path.join(app, 'src', 'server.js'), "console.log('FAKE SERVER ' + process.env.PORT);\n");
  const allStubs = { zenity: 'exit 1', 'notify-send': 'exit 0', npx: 'exit 0', 'xdg-open': 'echo "OPENED $1"', npm: 'echo FAKE NPM', ...stubs };
  for (const [name, body] of Object.entries(allStubs)) {
    await fs.writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  const saved = path.join(config, 'karaoke-app', 'media-dir');

  function run(env = {}, args = []) {
    const childEnv = {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      XDG_CONFIG_HOME: config,
      XDG_DATA_HOME: data,
      XDG_RUNTIME_DIR: root,
      DISPLAY: ':999',
      KARAOKE_DRY_RUN: '1',
      ...env,
    };
    if (!('MEDIA_DIR' in env)) delete childEnv.MEDIA_DIR;
    if (!('PORT' in env)) delete childEnv.PORT;
    return new Promise((resolve) => {
      const child = execFile(path.join(app, 'launch.sh'), args, { env: childEnv, timeout: 20000 }, (err, stdout, stderr) =>
        resolve({ code: err ? err.code : 0, stdout, stderr }),
      );
      child.stdin.end();
    });
  }

  async function save(value) {
    await fs.mkdir(path.dirname(saved), { recursive: true });
    await fs.writeFile(saved, `${value}\n`);
  }

  return { root, app, data, saved, run, save };
}

test('launch.sh: MEDIA_DIR from the environment wins and is not saved', options, async (t) => {
  const checkout = await makeCheckout(t);
  await checkout.save('/saved/folder');
  const result = await checkout.run({ MEDIA_DIR: checkout.root });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim().split('\n').at(-1), `MEDIA_DIR=${checkout.root}`);
  assert.equal(await fs.readFile(checkout.saved, 'utf8'), '/saved/folder\n');
});

test('launch.sh: a saved folder with spaces and Cyrillic is passed through unchanged', options, async (t) => {
  const checkout = await makeCheckout(t);
  const folder = path.join(checkout.root, 'Мои песни', 'Sing King');
  await fs.mkdir(folder, { recursive: true });
  await checkout.save(folder);
  const result = await checkout.run();
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.stdout.includes(`MEDIA_DIR=${folder}\n`), result.stdout);
  assert.equal(result.stderr, '');
});

test('launch.sh: a picked folder is saved for next time', options, async (t) => {
  const checkout = await makeCheckout(t, { stubs: { zenity: 'echo "/picked/Мои песни"' } });
  const result = await checkout.run();
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.stdout.includes('MEDIA_DIR=/picked/Мои песни\n'), result.stdout);
  assert.equal(await fs.readFile(checkout.saved, 'utf8'), '/picked/Мои песни\n');
});

test('launch.sh: cancelling the picker with no terminal starts with no folder and saves nothing', options, async (t) => {
  const checkout = await makeCheckout(t);
  const result = await checkout.run();
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.stdout.includes('MEDIA_DIR=\n'), result.stdout);
  await assert.rejects(fs.access(checkout.saved));
});

test('launch.sh: a saved folder that is missing is kept, with a warning', options, async (t) => {
  const checkout = await makeCheckout(t);
  await checkout.save('/run/media/nobody/USB');
  const result = await checkout.run();
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.stdout.includes('MEDIA_DIR=/run/media/nobody/USB\n'), result.stdout);
  assert.match(result.stderr, /not available/);
  assert.equal(await fs.readFile(checkout.saved, 'utf8'), '/run/media/nobody/USB\n');
});

test('launch.sh: config.local.json is seeded once and never overwritten', options, async (t) => {
  const checkout = await makeCheckout(t);
  const configPath = path.join(checkout.app, 'config.local.json');
  await checkout.run({ MEDIA_DIR: checkout.root });
  assert.equal(
    await fs.readFile(configPath, 'utf8'),
    await fs.readFile(path.join(checkout.app, 'config.example.json'), 'utf8'),
  );
  await fs.writeFile(configPath, '{"wifiSsid":"mine"}');
  await checkout.run({ MEDIA_DIR: checkout.root });
  assert.equal(await fs.readFile(configPath, 'utf8'), '{"wifiSsid":"mine"}');
});

test('launch.sh: without the tray libraries the server runs in the foreground on port 3000', options, async (t) => {
  // curl-free port probe is done with node; point it at a port nothing listens on.
  const probe = http.createServer().listen(0);
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  const checkout = await makeCheckout(t, { stubs: { python3: 'exit 1' } });
  const result = await checkout.run({ MEDIA_DIR: checkout.root, KARAOKE_DRY_RUN: '', PORT: String(port) });
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.stdout.includes(`FAKE SERVER ${port}`), result.stdout);
});

test('launch.sh: without the tray libraries a second start opens the running app instead', options, async (t) => {
  const running = http.createServer((req, res) => res.end('[]')).listen(0);
  await once(running, 'listening');
  t.after(() => running.close());
  const { port } = running.address();
  const checkout = await makeCheckout(t, { stubs: { python3: 'exit 1' } });
  const result = await checkout.run({ MEDIA_DIR: checkout.root, KARAOKE_DRY_RUN: '', PORT: String(port) });
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.stdout.includes(`OPENED http://localhost:${port}/`), result.stdout);
  assert.ok(!result.stdout.includes('FAKE SERVER'), result.stdout);
});

test('launch.sh: with the tray libraries it hands off to the tray host', options, async (t) => {
  const checkout = await makeCheckout(t, { stubs: { python3: '[ "$1" = "-c" ] && exit 0; echo "TRAY $1 $PORT $MEDIA_DIR"' } });
  const result = await checkout.run({ MEDIA_DIR: checkout.root, KARAOKE_DRY_RUN: '' });
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.stdout.includes(`TRAY scripts/linux/tray.py 3000 ${checkout.root}`), result.stdout);
});

test('launch.sh: without the tray libraries a second start during boot does not start another server', options, async (t) => {
  // The first instance holds the lock but is not listening yet (library scan).
  const checkout = await makeCheckout(t, { stubs: { python3: 'exit 1' } });
  const holder = spawn('flock', [path.join(checkout.root, 'karaoke-app.lock'), 'sh', '-c', 'echo held; exec sleep 30'], {
    detached: true,
  });
  t.after(() => process.kill(-holder.pid));
  await once(holder.stdout, 'data');
  const result = await checkout.run({ MEDIA_DIR: checkout.root, KARAOKE_DRY_RUN: '', PORT: '1' });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /already starting or running/);
  assert.ok(!result.stdout.includes('FAKE SERVER'), result.stdout);
});

test('launch.sh: the tray needs only GTK; a missing AppIndicator library still gets the tray host', options, async (t) => {
  const python3 = '[ "$1" = "-c" ] && { case "$2" in *AppIndicator*) exit 1;; *) exit 0;; esac; }; echo "TRAY $1"';
  const checkout = await makeCheckout(t, { stubs: { python3 } });
  const result = await checkout.run({ MEDIA_DIR: checkout.root, KARAOKE_DRY_RUN: '' });
  assert.ok(result.stdout.includes('TRAY scripts/linux/tray.py'), result.stdout + result.stderr);
});

test('launch.sh --desktop: with no tray possible it shows an error instead of starting an invisible server', options, async (t) => {
  const checkout = await makeCheckout(t, { stubs: { python3: 'exit 1', zenity: 'echo "ZENITY $*"' } });
  const result = await checkout.run({ MEDIA_DIR: checkout.root, KARAOKE_DRY_RUN: '' }, ['--desktop']);
  assert.notEqual(result.code, 0);
  assert.match(result.stdout, /ZENITY --error .*python3-gobject/);
  assert.ok(!result.stdout.includes('FAKE SERVER'), result.stdout);
});

test('launch.sh --desktop: a failed first-run install is shown, not swallowed', options, async (t) => {
  const checkout = await makeCheckout(t, { stubs: { npm: 'exit 1', zenity: 'echo "ZENITY $*"' } });
  await fs.rmdir(path.join(checkout.app, 'node_modules'));
  const result = await checkout.run({ MEDIA_DIR: checkout.root, KARAOKE_DRY_RUN: '' }, ['--desktop']);
  assert.notEqual(result.code, 0);
  assert.match(result.stdout, /ZENITY --error .*npm install/);
});

test('launch.sh: first-run install also downloads the Chromium the TV overlay needs, and survives that failing', options, async (t) => {
  const python3 = '[ "$1" = "-c" ] && exit 0; echo TRAY';
  const stubs = { python3, npm: 'echo "NPM $*"', npx: 'echo "NPX $*"; exit 1' };
  const checkout = await makeCheckout(t, { stubs });
  await fs.rmdir(path.join(checkout.app, 'node_modules'));
  const result = await checkout.run({ MEDIA_DIR: checkout.root, KARAOKE_DRY_RUN: '' });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /NPM install\nNPX playwright install chromium\nTRAY/);
});

test('install-desktop-entry.sh writes an entry pointing at this checkout, quoting spaces', options, async (t) => {
  const checkout = await makeCheckout(t);
  const script = path.join(checkout.app, 'scripts', 'linux', 'install-desktop-entry.sh');
  await fs.copyFile(path.join(REPO, 'scripts', 'linux', 'install-desktop-entry.sh'), script);
  await new Promise((resolve, reject) => {
    execFile('bash', [script], { env: { ...process.env, XDG_DATA_HOME: checkout.data } }, (err) => (err ? reject(err) : resolve()));
  });
  const entry = await fs.readFile(path.join(checkout.data, 'applications', 'karaoke-app.desktop'), 'utf8');
  const app = await fs.realpath(checkout.app);
  assert.ok(entry.includes(`\nExec="${app}/launch.sh" --desktop\n`), entry);
  assert.ok(entry.includes(`\nIcon=${app}/public/icons/icon-512.png\n`), entry);
  assert.ok(entry.includes('\nTerminal=false\n'), entry);
});
