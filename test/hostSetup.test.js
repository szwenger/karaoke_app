const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/server');
const { Queue } = require('../src/queue');
const { SongIndex } = require('../src/songIndex');
const { AdminAuth } = require('../src/auth');
const { saveWifi, wifiProblem } = require('../src/hostSetup');
const { PlaybackOrchestrator } = require('../src/playbackOrchestrator');
const { Settings } = require('../src/settings');
const { EventEmitter } = require('node:events');

async function tmpDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke setup Тест '));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function start(t, deps, { trustLoopback = true, songIndex = new SongIndex() } = {}) {
  const auth = new AdminAuth('4242', { trustLoopback });
  const configPath = path.join(await tmpDir(t), 'config.local.json');
  const app = createApp(new Queue(), songIndex, undefined, auth, undefined, undefined, undefined, undefined, { configPath, mediaDir: '', ...deps });
  const server = http.createServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address();
  const call = (method, url, body, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ port, host: '127.0.0.1', method, path: url, headers: { host: `localhost:${port}`, 'content-type': 'application/json', connection: 'close', ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
  return { call, port, configPath };
}

test('setup is refused for guests, other websites and rebound host names', async (t) => {
  const guest = await start(t, {}, { trustLoopback: false });
  assert.equal((await guest.call('GET', '/api/host/setup')).status, 403);
  assert.equal((await guest.call('POST', '/api/host/use-folder')).status, 403);

  const { call, port } = await start(t, { pickFolder: async () => assert.fail('the picker opened') });
  assert.equal((await call('POST', '/api/host/choose-folder', null, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await call('GET', '/api/host/setup', null, { host: `evil.example:${port}` })).status, 403);
  assert.equal((await call('GET', '/api/host/setup', null, { origin: `http://localhost:${port}` })).status, 200);
});

test('choosing a folder saves it and the rescan reads the new one', async (t) => {
  const folder = await tmpDir(t);
  await fs.writeFile(path.join(folder, 'Someone - Something.mp4'), '');
  const saved = [];
  const { call } = await start(t, { pickFolder: async () => folder, saveMediaDir: async (dir) => { saved.push(dir); }, probe: async () => null });
  assert.equal((await call('GET', '/api/host/setup')).body.folderStatus, 'unset');
  assert.equal((await call('POST', '/api/host/use-folder')).status, 409); // nothing picked yet
  assert.deepEqual((await call('POST', '/api/host/choose-folder')).body, { mediaDir: folder });
  assert.deepEqual(saved, []); // the page may still ask about the queue
  assert.equal((await call('GET', '/api/host/setup')).body.mediaDir, null);
  assert.deepEqual((await call('POST', '/api/host/use-folder')).body, { mediaDir: folder });
  assert.deepEqual(saved, [folder]);
  assert.equal((await call('GET', '/api/host/setup')).body.folderStatus, 'unscanned');
  assert.equal((await call('POST', '/api/library/rescan')).body.songCount, 1);
  const setup = (await call('GET', '/api/host/setup')).body;
  assert.equal(setup.folderStatus, 'ok');
  assert.equal(setup.mediaDir, folder);
});

test('songs downloaded without a song folder stay after one is chosen', async (t) => {
  const folder = await tmpDir(t);
  const { APP_LOCAL_MEDIA_ROOT: downloadsRoot } = require('../src/youtube');
  await fs.mkdir(downloadsRoot, { recursive: true });
  const filePath = path.join(downloadsRoot, `hostSetup-test-${process.pid}.mp4`);
  await fs.writeFile(filePath, '');
  t.after(() => fs.rm(filePath, { force: true }));
  const gone = path.join(downloadsRoot, 'hostSetup-test-gone.mp4');
  const songIndex = new SongIndex([{ id: 'dl', title: 'A', artist: 'B', filePath }, { id: 'gone', title: 'C', artist: 'D', filePath: gone }]);
  const { call } = await start(t, { pickFolder: async () => folder, saveMediaDir: async () => {} }, { songIndex });
  await call('POST', '/api/host/choose-folder');
  await call('POST', '/api/host/use-folder');
  assert.equal((await call('POST', '/api/library/rescan')).body.songCount, 1);
  assert.deepEqual(songIndex.getAll().map((s) => s.id), ['dl']);
});

test('a folder that could not be scanned at boot is not called empty', async (t) => {
  const songIndex = Object.assign(new SongIndex(), { scanFailed: true });
  const { call } = await start(t, { mediaDir: await tmpDir(t) }, { songIndex });
  assert.equal((await call('GET', '/api/host/setup')).body.folderStatus, 'unscanned');
  await call('POST', '/api/library/rescan');
  assert.equal((await call('GET', '/api/host/setup')).body.folderStatus, 'empty');
});

test('a cancelled or unreadable choice changes nothing', async (t) => {
  const picks = [null, path.join(os.tmpdir(), 'karaoke-does-not-exist')];
  const { call } = await start(t, { pickFolder: async () => picks.shift(), saveMediaDir: async () => assert.fail('saved') });
  assert.deepEqual((await call('POST', '/api/host/choose-folder')).body, { cancelled: true });
  assert.equal((await call('POST', '/api/host/choose-folder')).status, 500);
  assert.equal((await call('GET', '/api/host/setup')).body.mediaDir, null);
});

test('a folder unplugged between choosing and confirming keeps the old one', async (t) => {
  const folder = await tmpDir(t);
  const { call } = await start(t, { pickFolder: async () => folder, saveMediaDir: async () => assert.fail('saved') });
  await call('POST', '/api/host/choose-folder');
  await fs.rm(folder, { recursive: true });
  assert.equal((await call('POST', '/api/host/use-folder')).status, 500);
  assert.equal((await call('GET', '/api/host/setup')).body.mediaDir, null);
});

test('an unplugged folder is reported as unreachable', async (t) => {
  const { call } = await start(t, { mediaDir: path.join(os.tmpdir(), 'karaoke-does-not-exist') });
  assert.equal((await call('GET', '/api/host/setup')).body.folderStatus, 'unreachable');
});

test('Wi-Fi details are saved, applied and keep the rest of the config', async (t) => {
  const applied = [];
  const { call, configPath } = await start(t, { onWifiChange: async (wifi) => { applied.push(wifi); } });
  await fs.writeFile(configPath, '{"channelParserRules":{"A":{"order":"title-artist"}},"wifiSsid":"old"}');
  assert.equal((await call('POST', '/api/host/wifi', { ssid: 'Party', password: 'short' })).status, 400);
  assert.equal((await call('POST', '/api/host/wifi', { ssid: 'Party', password: 'long enough' })).status, 200);
  assert.deepEqual(applied, [{ ssid: 'Party', password: 'long enough' }]);
  assert.deepEqual(JSON.parse(await fs.readFile(configPath, 'utf8')),
    { channelParserRules: { A: { order: 'title-artist' } }, wifiSsid: 'Party', wifiPassword: 'long enough' });
  assert.equal((await call('GET', '/api/host/setup')).body.wifiSsid, 'Party');
});

test('saveWifi leaves a damaged config file untouched', async (t) => {
  const file = path.join(await tmpDir(t), 'config.local.json');
  await fs.writeFile(file, '{ broken');
  await assert.rejects(saveWifi(file, { ssid: 'a', password: '12345678' }), /could not be read/);
  assert.equal(await fs.readFile(file, 'utf8'), '{ broken');
});

test('wifiProblem allows both empty, which turns the QR code off', () => {
  assert.equal(wifiProblem('', ''), null);
  assert.ok(wifiProblem('', '12345678'));
  assert.ok(wifiProblem('Name', ''));
  assert.ok(wifiProblem(undefined, undefined));
});

test('setIdleScreen reloads the TV screen when it is showing', async () => {
  const loaded = [];
  const mpv = Object.assign(new EventEmitter(), {
    sendCommand: async (cmd) => { if (cmd[0] === 'loadfile') loaded.push(cmd[1]); if (cmd[0] === 'stop') loaded.push('stop'); return {}; },
    setProperty: async () => {}, getProperty: async () => null, observeProperty: async () => {},
  });
  const orchestrator = new PlaybackOrchestrator(mpv, new Queue(), new SongIndex(), new Settings(), 'one.mp4');
  await orchestrator.setIdleScreen('two.mp4', {});
  await orchestrator.setIdleScreen('three.mp4', {});
  assert.deepEqual(loaded, ['two.mp4', 'three.mp4']);
  await orchestrator.setIdleScreen(null, {});
  assert.deepEqual(loaded, ['two.mp4', 'three.mp4', 'stop']); // the old Wi-Fi code must not stay
});

test('platform pickers: result, cancel and failure', async () => {
  const windows = require('../platform/windows');
  const linux = require('../platform/linux');
  const answer = (err, stdout) => (cmd, args, options, done) => done(err, stdout);
  assert.equal(await windows.pickFolder('', answer(null, Buffer.from('D:\\Музыка').toString('base64'))), 'D:\\Музыка');
  assert.equal(await windows.pickFolder('', answer(null, '')), null);
  assert.equal(await linux.pickFolder('/old', answer(null, '/home/me/Songs\n')), '/home/me/Songs');
  assert.equal(await linux.pickFolder('', answer(Object.assign(new Error('x'), { code: 1 }), '')), null);
  await assert.rejects(linux.pickFolder('', answer(Object.assign(new Error('x'), { code: 'ENOENT' }), '')), /zenity/);
});

test('linux saveMediaDir writes the file launch.sh reads', async (t) => {
  const home = await tmpDir(t);
  await require('../platform/linux').saveMediaDir('/media/Songs', { XDG_CONFIG_HOME: home });
  assert.equal(await fs.readFile(path.join(home, 'karaoke-app', 'media-dir'), 'utf8'), '/media/Songs\n');
});
