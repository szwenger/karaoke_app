const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');
const { createApp, attachWebSocketServer } = require('../src/server');
const { Queue } = require('../src/queue');
const { SongIndex } = require('../src/songIndex');
const { Settings } = require('../src/settings');
const { AdminAuth } = require('../src/auth');
const { PlaybackController } = require('../src/playback');
const { PlaybackOrchestrator } = require('../src/playbackOrchestrator');
const { TvPlayer, tvOverlay } = require('../src/tvPlayer');

const IDLE = path.join('idle-folder', 'idle.mp4');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(check, what) {
  for (let i = 0; i < 400; i += 1) {
    const value = check();
    if (value) return value;
    await wait(5);
  }
  throw new Error(`timed out waiting for ${what}`);
}

// Knows what it was asked for. A song named in `broken` can't be converted.
function fakeMedia() {
  const prepared = [];
  return {
    prepared,
    wanted: [],
    broken: new Set(),
    async formats(file) { return { video: { mime: 'video/avc' }, audio: { mime: file.includes('flac') ? 'audio/flac' : 'audio/opus' } }; },
    async prepare(file, tracks) {
      prepared.push({ file, ...tracks });
      if ((tracks.convertVideo || tracks.convertAudio) && this.broken.has(file)) throw new Error('conversion failed');
      return file;
    },
    setWanted(files) { this.wanted = files; },
  };
}

// The whole server with a queue, and TVs that connect over a real WebSocket.
async function setup(t, { settings: initial, media = fakeMedia(), ...options } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karaoke-tvp-'));
  const songs = ['one', 'two', 'three', 'flac'].map((id) => {
    const filePath = path.join(dir, `${id}.mkv`);
    fs.writeFileSync(filePath, `content of ${id}`);
    return { id, title: `Title ${id}`, artist: 'Artist', filePath };
  });
  const queue = new Queue();
  const songIndex = new SongIndex(songs);
  const settings = new Settings({ autoAdvance: true, logServerStats: false, intermissionSeconds: 0, ...initial });
  const player = new TvPlayer({ media, isIdleFile: (f) => f === IDLE, failedScreenMs: 40, ...options });
  queue.on('change', () => player.setUpcoming(queue.snapshot().slice(0, 2).map((i) => songIndex.getById(i.songId).filePath)));
  const playback = new PlaybackController(player);
  const orchestrator = new PlaybackOrchestrator(player, queue, songIndex, settings, IDLE, tvOverlay, { hasAppQr: true, hasWifiQr: false, url: 'http://192.168.1.50:3000' });
  player.on('connect', () => orchestrator.initialize());
  orchestrator.initialize();
  const app = createApp(queue, songIndex, playback, new AdminAuth(), undefined, settings, orchestrator, undefined, { tvPlayer: player });
  const server = http.createServer(app);
  const wss = attachWebSocketServer(server, queue, songIndex, playback, settings, orchestrator, undefined, { tvPlayer: player });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `127.0.0.1:${server.address().port}`;
  t.after(() => {
    for (const client of wss.clients) client.terminate();
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // can: which formats this TV has a decoder for.
  const openTv = async (id = 'tv-a', { resume = false, can = (track) => track?.mime !== 'audio/flac' } = {}) => {
    const ws = new WebSocket(`ws://${base}/tv`);
    const tv = { ws, got: [], send: (m) => ws.send(JSON.stringify(m)) };
    tv.last = (type) => tv.got.filter((m) => m.type === type).at(-1);
    tv.report = (type, extra) => tv.send({ type, play: tv.last('load').play, ...extra });
    // The song load number `count` of this TV, idle videos left out.
    tv.song = (count = 1) => until(() => tv.got.filter((m) => m.type === 'load' && !m.loop)[count - 1], `song ${count}`);
    ws.on('message', (data) => {
      const m = JSON.parse(data);
      tv.got.push(m);
      if (m.type === 'can-play') tv.send({ type: 'can-play', ask: m.ask, video: can(m.video), audio: can(m.audio) });
    });
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    tv.send({ type: 'hello', id, resume });
    return tv;
  };
  return { queue, orchestrator, playback, player, media, songs, settings, base, openTv };
}

test('without a TV the songs stay in the queue; opening the app starts the first one', async (t) => {
  const { queue, orchestrator, openTv, base } = await setup(t);
  queue.add('one');
  await wait(20);
  assert.equal(queue.snapshot().length, 1);
  assert.equal(orchestrator.getState().nowPlaying, null);

  const tv = await openTv();
  const load = await tv.song();
  assert.equal(load.start, 0);
  assert.equal(load.pause, false);
  assert.equal(orchestrator.getState().nowPlaying.songId, 'one');
  const whole = await fetch(`http://${base}${load.url}`);
  assert.equal(await whole.text(), 'content of one');
  const part = await fetch(`http://${base}${load.url}`, { headers: { range: 'bytes=8-9' } });
  assert.equal(part.status, 206);
  assert.equal(await part.text(), 'of');
  assert.equal((await fetch(`http://${base}/tv/media/unknown`)).status, 404);
});

test('with an empty queue the TV loops the idle video with the screen over it', async (t) => {
  const { openTv, base } = await setup(t);
  const tv = await openTv();
  const load = await until(() => tv.last('load'), 'the idle video');
  assert.equal(load.loop, true);
  const { url } = await until(() => tv.last('screen')?.url && tv.last('screen'), 'the idle screen');
  const html = await (await fetch(`http://${base}${url}`)).text();
  assert.match(html, /Queue is empty/);
  assert.match(html, /url\('\/assets\/fonts\/Unbounded\.ttf'\)/);
  assert.doesNotMatch(html, /file:/);
  assert.match(html, /<meta name="viewport" content="width=1920">/);
  assert.deepEqual(await (await fetch(`http://${base}/tv/info`)).json(), { karaokeTv: true });
});

test('the end of a song and a skip both go on to the next song', async (t) => {
  const { queue, orchestrator, openTv } = await setup(t);
  const tv = await openTv();
  for (const id of ['one', 'two', 'three']) queue.add(id);
  await tv.song(1);
  tv.report('playing');
  tv.report('ended');
  await tv.song(2);
  assert.equal(orchestrator.getState().nowPlaying.songId, 'two');
  tv.send({ type: 'ended', play: tv.got.find((m) => m.type === 'load' && !m.loop).play }); // late report about the first song
  await wait(20);
  assert.equal(orchestrator.getState().nowPlaying.songId, 'two');
  await orchestrator.next();
  await tv.song(3);
  assert.equal(orchestrator.getState().nowPlaying.songId, 'three');
});

test('pause, key, speed and volume reach the TV, and its remote pauses for everyone', async (t) => {
  const { queue, orchestrator, playback, openTv } = await setup(t);
  const tv = await openTv();
  queue.add('one');
  await tv.song();
  await orchestrator.setPaused(true);
  await playback.setKey(12);
  await playback.setSpeed(0.5);
  await orchestrator.setVolume(30);
  await until(() => tv.last('set')?.volume === 30, 'the settings');
  assert.deepEqual(tv.last('set'), { type: 'set', pause: true, volume: 30, pitch: 2, speed: 0.5 });
  tv.send({ type: 'pause', paused: false });
  await until(() => !orchestrator.getState().paused, 'the remote');
  await until(() => tv.last('set').pause === false, 'the answer to the remote');
});

test('the position comes from the TV and stands still while paused', async (t) => {
  const { queue, orchestrator, openTv } = await setup(t);
  const tv = await openTv();
  queue.add('one');
  await tv.song();
  assert.equal(await orchestrator.getPosition(), null);
  tv.report('playing');
  tv.report('position', { position: 42 });
  await until(() => orchestrator.getState().nowPlaying, 'the song');
  await wait(30);
  const position = await orchestrator.getPosition();
  assert.ok(position >= 42 && position < 43, String(position));
  await orchestrator.setPaused(true);
  const paused = await orchestrator.getPosition();
  await wait(30);
  assert.equal(await orchestrator.getPosition(), paused);
});

test('only a track the TV has no decoder for is converted, and the next two songs are prepared ahead', async (t) => {
  const { queue, media, songs, openTv } = await setup(t);
  const tv = await openTv();
  queue.add('one');
  await tv.song();
  for (const id of ['flac', 'two', 'three']) queue.add(id);
  await until(() => media.prepared.some((p) => p.file === songs[1].filePath), 'the second song ahead');
  assert.deepEqual(media.prepared.find((p) => p.file === songs[3].filePath), { file: songs[3].filePath, convertVideo: false, convertAudio: true });
  assert.ok(!media.prepared.some((p) => p.file === songs[2].filePath), 'the third in the queue waits');
  assert.deepEqual(media.wanted, [songs[0].filePath, songs[3].filePath, songs[1].filePath]);
});

test('a song that fails is sent once more, converted, from the same place', async (t) => {
  const { queue, media, orchestrator, openTv } = await setup(t);
  const tv = await openTv();
  queue.add('one');
  await tv.song(1);
  tv.report('playing');
  tv.report('failed', { position: 61.5, reason: 'decoder error' });
  const second = await tv.song(2);
  assert.equal(second.start, 61.5);
  assert.deepEqual(media.prepared.at(-1), { file: media.prepared[0].file, convertVideo: true, convertAudio: true });
  assert.equal(orchestrator.getState().nowPlaying.songId, 'one');
});

test('a song that fails twice is announced and skipped', async (t) => {
  const { queue, orchestrator, openTv, base } = await setup(t, { failedScreenMs: 700 });
  const tv = await openTv();
  queue.add('one');
  queue.add('two');
  await tv.song(1);
  tv.report('failed', { reason: 'x' });
  await tv.song(2);
  tv.report('failed', { reason: 'x' });
  await until(() => tv.last('stop'), 'the stop');
  await wait(500);
  const html = await (await fetch(`http://${base}/tv/screen`)).text();
  assert.match(html, /Skipping this song/);
  assert.match(html, /The next one starts in a few seconds/);
  await tv.song(3);
  assert.equal(orchestrator.getState().nowPlaying.songId, 'two');
});

test('a song that can not even be converted is skipped too', async (t) => {
  const { queue, media, songs, orchestrator, openTv } = await setup(t);
  media.broken.add(songs[3].filePath);
  const tv = await openTv();
  queue.add('flac');
  queue.add('two');
  await tv.song();
  assert.equal(orchestrator.getState().nowPlaying.songId, 'two');
});

test('the loading screen shows while a song is prepared and goes when it plays', async (t) => {
  const media = fakeMedia();
  let release;
  const { prepare } = media;
  media.prepare = async function slow(file, tracks) {
    if (file.includes('flac')) await new Promise((r) => { release = r; });
    return prepare.call(this, file, tracks);
  };
  const { queue, openTv, player } = await setup(t, { media });
  const tv = await openTv();
  queue.add('flac');
  await until(() => player.screenHtml()?.includes('Getting ready'), 'the loading screen');
  release();
  await tv.song();
  tv.report('playing');
  await until(() => tv.last('screen').url === null, 'the screen to go');
});

test('a TV that disappears mid-song continues at the same place when it returns', async (t) => {
  const { queue, orchestrator, openTv } = await setup(t);
  const tv = await openTv();
  queue.add('one');
  queue.add('two');
  await tv.song();
  tv.report('playing');
  tv.report('position', { position: 90 });
  await until(() => orchestrator.getState().nowPlaying, 'the song');
  await wait(20);
  tv.ws.terminate();
  await wait(50);
  const frozen = await orchestrator.getPosition();
  await wait(50);
  assert.equal(await orchestrator.getPosition(), frozen, 'the song does not run on without a TV');
  assert.equal(orchestrator.getState().nowPlaying.songId, 'one');

  const back = await openTv('tv-a', { resume: true });
  const load = await back.song();
  assert.ok(load.start >= 90 && load.start < 91, String(load.start));
  assert.equal(queue.snapshot().length, 1);
});

test('a song is not continued after the TV was gone for long; the next one starts instead', async (t) => {
  const { queue, orchestrator, openTv } = await setup(t, { awayMs: 30 });
  const tv = await openTv();
  queue.add('one');
  queue.add('two');
  await tv.song();
  tv.ws.terminate();
  await until(() => !orchestrator.getState().nowPlaying, 'the song to be given up');
  assert.equal(queue.snapshot().length, 1);
  await openTv();
  await until(() => orchestrator.getState().nowPlaying?.songId === 'two', 'the next song');
});

test('the TV opened last plays; one that only reconnects does not take over', async (t) => {
  const { queue, openTv } = await setup(t);
  const a = await openTv('tv-a');
  queue.add('one');
  await a.song();
  const b = await openTv('tv-b');
  await b.song();
  await until(() => a.last('replaced'), 'the first TV to be told');

  const again = await openTv('tv-a', { resume: true });
  await until(() => again.last('replaced'), 'the refusal');
  assert.equal(again.last('load'), undefined);
  again.send({ type: 'hello', id: 'tv-a', resume: false }); // opened by a person
  await again.song();
  await until(() => b.last('replaced'), 'the second TV to be told');
});

test('the TV is no guest: it gets no queue messages and is not counted', async (t) => {
  const { queue, openTv, player } = await setup(t);
  const tv = await openTv();
  await until(() => player.screenHtml()?.includes('0 connected'), 'the count');
  tv.ws.send('not json');
  queue.add('one');
  await tv.song();
  assert.ok(tv.got.every((m) => ['screen', 'load', 'set', 'can-play', 'stop'].includes(m.type)), JSON.stringify(tv.got.map((m) => m.type)));
});
