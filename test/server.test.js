const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const WebSocket = require('ws');
const { createApp, attachWebSocketServer } = require('../src/server');
const { Queue } = require('../src/queue');
const { SongIndex } = require('../src/songIndex');
const { PlaybackController } = require('../src/playback');

async function startServer({ songIndex, playback } = {}) {
  const queue = new Queue();
  const app = createApp(queue, songIndex, playback);
  const server = http.createServer(app);
  attachWebSocketServer(server, queue, songIndex, playback);
  server.listen(0);
  await once(server, 'listening');
  const { port } = server.address();
  return { queue, server, baseUrl: `http://localhost:${port}`, wsUrl: `ws://localhost:${port}` };
}

function closeServer(server) {
  server.closeAllConnections();
  server.close();
}

// Deliberately not the global fetch(): undici's fetch keeps connections alive
// in a pooled dispatcher by default, which leaves sockets open past the end
// of each test and hangs `node --test`'s process exit. A plain http.request
// with Connection: close avoids that entirely.
function request(baseUrl, method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request(
      `${baseUrl}${path}`,
      {
        method,
        headers: {
          ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}),
          connection: 'close',
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode, json: () => (text ? JSON.parse(text) : null) });
        });
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

test('GET /api/songs searches, GET /api/songs/:id looks up a single song', async () => {
  const songIndex = new SongIndex([
    { id: 'a', title: 'Bohemian Rhapsody', artist: 'Queen' },
    { id: 'b', title: 'Take On Me', artist: 'a-ha' },
  ]);
  const { server, baseUrl } = await startServer({ songIndex });
  try {
    const allRes = await request(baseUrl, 'GET', '/api/songs');
    assert.equal(allRes.json().length, 2);

    const searchRes = await request(baseUrl, 'GET', '/api/songs?q=bohemian');
    const results = searchRes.json();
    assert.equal(results.length, 1);
    assert.equal(results[0].id, 'a');

    const oneRes = await request(baseUrl, 'GET', '/api/songs/b');
    assert.equal(oneRes.status, 200);
    assert.equal(oneRes.json().title, 'Take On Me');

    const missingRes = await request(baseUrl, 'GET', '/api/songs/nope');
    assert.equal(missingRes.status, 404);
  } finally {
    closeServer(server);
  }
});

test('POST /api/queue adds an item, GET reflects it', async () => {
  const { server, baseUrl } = await startServer();
  try {
    const postRes = await request(baseUrl, 'POST', '/api/queue', { songId: 'song-a', addedBy: 'alice' });
    assert.equal(postRes.status, 201);
    const created = postRes.json();
    assert.equal(created.songId, 'song-a');

    const getRes = await request(baseUrl, 'GET', '/api/queue');
    const snapshot = getRes.json();
    assert.deepEqual(snapshot.map((i) => i.id), [created.id]);
  } finally {
    closeServer(server);
  }
});

test('GET /api/queue resolves each item to its song title/artist, not just the raw songId', async () => {
  const songIndex = new SongIndex([{ id: 'song-a', title: 'Bohemian Rhapsody', artist: 'Queen' }]);
  const { server, baseUrl } = await startServer({ songIndex });
  try {
    await request(baseUrl, 'POST', '/api/queue', { songId: 'song-a' });
    await request(baseUrl, 'POST', '/api/queue', { songId: 'song-not-in-index' });

    const snapshot = (await request(baseUrl, 'GET', '/api/queue')).json();
    assert.equal(snapshot[0].title, 'Bohemian Rhapsody');
    assert.equal(snapshot[0].artist, 'Queen');
    // Unknown songId (e.g. index rebuilt since the item was queued) falls
    // back to the raw id rather than showing nothing.
    assert.equal(snapshot[1].title, 'song-not-in-index');
    assert.equal(snapshot[1].artist, null);
  } finally {
    closeServer(server);
  }
});

test('POST /api/queue without songId returns 400', async () => {
  const { server, baseUrl } = await startServer();
  try {
    const res = await request(baseUrl, 'POST', '/api/queue', {});
    assert.equal(res.status, 400);
  } finally {
    closeServer(server);
  }
});

test('reorder conflict returns 409', async () => {
  const { server, baseUrl } = await startServer();
  try {
    await request(baseUrl, 'POST', '/api/queue', { songId: 'song-a' });
    const res = await request(baseUrl, 'POST', '/api/queue/reorder', { orderedIds: ['not-a-real-id'] });
    assert.equal(res.status, 409);
  } finally {
    closeServer(server);
  }
});

// Registers 'message' with .on() (not .once()) synchronously, before 'open'
// can even fire — sidesteps the open/message ordering race documented in
// CLAUDE.md entirely, rather than relying on getting listener timing right
// per-call. Callers await inbox.waitFor(n) instead of chaining once()s.
function collectMessages(ws) {
  const messages = [];
  const waiters = [];
  ws.on('message', (raw) => {
    messages.push(JSON.parse(raw.toString()));
    while (waiters.length && messages.length >= waiters[0].count) waiters.shift().resolve();
  });
  return {
    messages,
    waitFor(count) {
      return messages.length >= count ? Promise.resolve() : new Promise((resolve) => waiters.push({ count, resolve }));
    },
  };
}

test('WebSocket clients get the initial queue and playback snapshots, then live broadcasts', async () => {
  const { server, baseUrl, wsUrl } = await startServer();
  try {
    const ws = new WebSocket(wsUrl);
    const inbox = collectMessages(ws);
    await once(ws, 'open');
    await inbox.waitFor(2);

    assert.deepEqual(inbox.messages[0], { type: 'queue', queue: [] });
    assert.deepEqual(inbox.messages[1], { type: 'playback', speed: 1, keySemitones: 0 });

    await request(baseUrl, 'POST', '/api/queue', { songId: 'song-a' });
    await inbox.waitFor(3);
    const update = inbox.messages[2];
    assert.equal(update.type, 'queue');
    assert.equal(update.queue.length, 1);
    assert.equal(update.queue[0].songId, 'song-a');

    ws.close();
    await once(ws, 'close');
  } finally {
    closeServer(server);
  }
});

test('playback endpoints: state roundtrip, validation, and mpv-unavailable handling', async () => {
  const calls = [];
  const fakeMpv = {
    setProperty: async (name, value) => calls.push(['setProperty', name, value]),
    sendCommand: async (command) => calls.push(['sendCommand', command]),
  };
  const playback = new PlaybackController(fakeMpv);
  const { server, baseUrl, wsUrl } = await startServer({ playback });
  try {
    const ws = new WebSocket(wsUrl);
    const inbox = collectMessages(ws);
    await once(ws, 'open');
    await inbox.waitFor(2);

    const speedRes = await request(baseUrl, 'POST', '/api/playback/speed', { speed: 1.5 });
    assert.equal(speedRes.status, 200);
    assert.deepEqual(speedRes.json(), { speed: 1.5, keySemitones: 0 });

    const keyRes = await request(baseUrl, 'POST', '/api/playback/key', { semitones: -3 });
    assert.equal(keyRes.status, 200);
    assert.deepEqual(keyRes.json(), { speed: 1.5, keySemitones: -3 });

    const getRes = await request(baseUrl, 'GET', '/api/playback');
    assert.deepEqual(getRes.json(), { speed: 1.5, keySemitones: -3 });

    const badRes = await request(baseUrl, 'POST', '/api/playback/speed', { speed: 99 });
    assert.equal(badRes.status, 400);

    // Both changes should have broadcast over the already-open WS connection.
    await inbox.waitFor(4);
    assert.deepEqual(inbox.messages[2], { type: 'playback', speed: 1.5, keySemitones: 0 });
    assert.deepEqual(inbox.messages[3], { type: 'playback', speed: 1.5, keySemitones: -3 });

    ws.close();
    await once(ws, 'close');
  } finally {
    closeServer(server);
  }
});

test('playback endpoints return 503 when mpv is not connected', async () => {
  const playback = new PlaybackController(null);
  const { server, baseUrl } = await startServer({ playback });
  try {
    const res = await request(baseUrl, 'POST', '/api/playback/speed', { speed: 1.2 });
    assert.equal(res.status, 503);
  } finally {
    closeServer(server);
  }
});
