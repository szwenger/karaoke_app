const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const WebSocket = require('ws');
const { createApp, attachWebSocketServer } = require('../src/server');
const { Queue } = require('../src/queue');
const { SongIndex } = require('../src/songIndex');
const { PlaybackController } = require('../src/playback');
const { AdminAuth } = require('../src/auth');
const { Settings } = require('../src/settings');

async function startServer({ songIndex, playback, adminAuth, hostInfo, settings } = {}) {
  const queue = new Queue();
  // createApp() and attachWebSocketServer() each default an unpassed
  // playback/settings to their own new instance — fine in production
  // (main() always constructs and shares one), but here it would silently
  // give the two calls different instances, so a change made through one
  // (e.g. POST /api/settings, routed through createApp's instance) would
  // never reach the other's WS broadcast listener. Share explicitly instead
  // of relying on each function's own default.
  const sharedPlayback = playback ?? new PlaybackController(null);
  const sharedSettings = settings ?? new Settings();
  const app = createApp(queue, songIndex, sharedPlayback, adminAuth, hostInfo, sharedSettings);
  const server = http.createServer(app);
  attachWebSocketServer(server, queue, songIndex, sharedPlayback, sharedSettings);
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
function request(baseUrl, method, path, body, { token } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request(
      `${baseUrl}${path}`,
      {
        method,
        headers: {
          ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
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
  const adminAuth = new AdminAuth('1234');
  const token = adminAuth.login('1234');
  const { server, baseUrl } = await startServer({ adminAuth });
  try {
    await request(baseUrl, 'POST', '/api/queue', { songId: 'song-a' });
    const res = await request(baseUrl, 'POST', '/api/queue/reorder', { orderedIds: ['not-a-real-id'] }, { token });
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
    await inbox.waitFor(3);

    assert.deepEqual(inbox.messages[0], { type: 'queue', queue: [] });
    assert.deepEqual(inbox.messages[1], { type: 'playback', speed: 1, keySemitones: 0 });
    assert.deepEqual(inbox.messages[2], { type: 'settings', restrictQueueControlsToAdmin: false });

    await request(baseUrl, 'POST', '/api/queue', { songId: 'song-a' });
    await inbox.waitFor(4);
    const update = inbox.messages[3];
    assert.equal(update.type, 'queue');
    assert.equal(update.queue.length, 1);
    assert.equal(update.queue[0].songId, 'song-a');

    ws.close();
    await once(ws, 'close');
  } finally {
    closeServer(server);
  }
});

test('WebSocket clients receive live settings broadcasts', async () => {
  const adminAuth = new AdminAuth('1234');
  const token = adminAuth.login('1234');
  const { server, baseUrl, wsUrl } = await startServer({ adminAuth });
  try {
    const ws = new WebSocket(wsUrl);
    const inbox = collectMessages(ws);
    await once(ws, 'open');
    await inbox.waitFor(3);

    await request(baseUrl, 'POST', '/api/settings', { restrictQueueControlsToAdmin: true }, { token });
    await inbox.waitFor(4);
    assert.deepEqual(inbox.messages[3], { type: 'settings', restrictQueueControlsToAdmin: true });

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
  const adminAuth = new AdminAuth('1234');
  const token = adminAuth.login('1234');
  const { server, baseUrl, wsUrl } = await startServer({ playback, adminAuth });
  try {
    const ws = new WebSocket(wsUrl);
    const inbox = collectMessages(ws);
    await once(ws, 'open');
    await inbox.waitFor(3);

    const speedRes = await request(baseUrl, 'POST', '/api/playback/speed', { speed: 1.5 }, { token });
    assert.equal(speedRes.status, 200);
    assert.deepEqual(speedRes.json(), { speed: 1.5, keySemitones: 0 });

    const keyRes = await request(baseUrl, 'POST', '/api/playback/key', { semitones: -3 }, { token });
    assert.equal(keyRes.status, 200);
    assert.deepEqual(keyRes.json(), { speed: 1.5, keySemitones: -3 });

    const getRes = await request(baseUrl, 'GET', '/api/playback');
    assert.deepEqual(getRes.json(), { speed: 1.5, keySemitones: -3 });

    const badRes = await request(baseUrl, 'POST', '/api/playback/speed', { speed: 99 }, { token });
    assert.equal(badRes.status, 400);

    // Both changes should have broadcast over the already-open WS connection.
    await inbox.waitFor(5);
    assert.deepEqual(inbox.messages[3], { type: 'playback', speed: 1.5, keySemitones: 0 });
    assert.deepEqual(inbox.messages[4], { type: 'playback', speed: 1.5, keySemitones: -3 });

    ws.close();
    await once(ws, 'close');
  } finally {
    closeServer(server);
  }
});

test('playback endpoints return 503 when mpv is not connected (with a valid admin token)', async () => {
  const playback = new PlaybackController(null);
  const adminAuth = new AdminAuth('1234');
  const token = adminAuth.login('1234');
  const { server, baseUrl } = await startServer({ playback, adminAuth });
  try {
    const res = await request(baseUrl, 'POST', '/api/playback/speed', { speed: 1.2 }, { token });
    assert.equal(res.status, 503);
  } finally {
    closeServer(server);
  }
});

test('speed/key stay unconditionally admin-gated regardless of the queue-controls setting', async () => {
  const adminAuth = new AdminAuth('1234');
  const { server, baseUrl } = await startServer({ adminAuth });
  try {
    const noToken = await request(baseUrl, 'POST', '/api/playback/speed', { speed: 1.2 });
    assert.equal(noToken.status, 401);
    const badToken = await request(baseUrl, 'POST', '/api/playback/key', { semitones: 2 }, { token: 'not-a-real-token' });
    assert.equal(badToken.status, 401);

    // Unauthenticated actions that were never gated stay open.
    const searchRes = await request(baseUrl, 'GET', '/api/songs');
    assert.equal(searchRes.status, 200);
    const addRes = await request(baseUrl, 'POST', '/api/queue', { songId: 'song-a' });
    assert.equal(addRes.status, 201);
  } finally {
    closeServer(server);
  }
});

test('queue reorder/remove are open to everyone by default (restrictQueueControlsToAdmin defaults to false)', async () => {
  const { server, baseUrl } = await startServer();
  try {
    const created = (await request(baseUrl, 'POST', '/api/queue', { songId: 'song-a' })).json();
    const removeRes = await request(baseUrl, 'DELETE', `/api/queue/${created.id}`);
    assert.equal(removeRes.status, 204);

    const reorderRes = await request(baseUrl, 'POST', '/api/queue/reorder', { orderedIds: [] });
    assert.equal(reorderRes.status, 200);
  } finally {
    closeServer(server);
  }
});

test('an admin can restrict queue reorder/remove to admins only via POST /api/settings', async () => {
  const adminAuth = new AdminAuth('1234');
  const token = adminAuth.login('1234');
  const settings = new Settings();
  const { server, baseUrl } = await startServer({ adminAuth, settings });
  try {
    // GET /api/settings is public.
    assert.deepEqual((await request(baseUrl, 'GET', '/api/settings')).json(), { restrictQueueControlsToAdmin: false });

    // Changing it requires admin auth.
    const unauthedChange = await request(baseUrl, 'POST', '/api/settings', { restrictQueueControlsToAdmin: true });
    assert.equal(unauthedChange.status, 401);

    const changeRes = await request(baseUrl, 'POST', '/api/settings', { restrictQueueControlsToAdmin: true }, { token });
    assert.equal(changeRes.status, 200);
    assert.deepEqual(changeRes.json(), { restrictQueueControlsToAdmin: true });
    assert.deepEqual((await request(baseUrl, 'GET', '/api/settings')).json(), { restrictQueueControlsToAdmin: true });

    // Now reorder/remove require admin auth too.
    const created = (await request(baseUrl, 'POST', '/api/queue', { songId: 'song-a' })).json();
    const removeNoToken = await request(baseUrl, 'DELETE', `/api/queue/${created.id}`);
    assert.equal(removeNoToken.status, 401);
    const removeWithToken = await request(baseUrl, 'DELETE', `/api/queue/${created.id}`, undefined, { token });
    assert.equal(removeWithToken.status, 204);

    // Invalid setting value is rejected.
    const badValue = await request(baseUrl, 'POST', '/api/settings', { restrictQueueControlsToAdmin: 'yes' }, { token });
    assert.equal(badValue.status, 400);
  } finally {
    closeServer(server);
  }
});

test('admin login flow: correct PIN issues a working token, wrong PIN is rejected, session check reflects both', async () => {
  const adminAuth = new AdminAuth('4242');
  const { server, baseUrl } = await startServer({ adminAuth });
  try {
    const wrongLogin = await request(baseUrl, 'POST', '/api/admin/login', { pin: '0000' });
    assert.equal(wrongLogin.status, 401);

    const rightLogin = await request(baseUrl, 'POST', '/api/admin/login', { pin: '4242' });
    assert.equal(rightLogin.status, 200);
    const { token } = rightLogin.json();
    assert.equal(typeof token, 'string');

    const sessionWithToken = await request(baseUrl, 'GET', '/api/admin/session', undefined, { token });
    assert.equal(sessionWithToken.status, 200);

    const sessionWithoutToken = await request(baseUrl, 'GET', '/api/admin/session');
    assert.equal(sessionWithoutToken.status, 401);

    // Now actually use the token on a gated route, end to end.
    const reorderRes = await request(baseUrl, 'POST', '/api/queue/reorder', { orderedIds: [] }, { token });
    assert.equal(reorderRes.status, 200);
  } finally {
    closeServer(server);
  }
});

test('GET /api/admin/display-info is public and returns the PIN', async () => {
  const adminAuth = new AdminAuth('4242');
  const hostInfo = { pin: adminAuth.getPin(), url: 'http://192.168.137.1:3000', qrDataUrl: 'data:image/png;base64,xyz' };
  const { server, baseUrl } = await startServer({ adminAuth, hostInfo });
  try {
    const res = await request(baseUrl, 'GET', '/api/admin/display-info');
    assert.equal(res.status, 200);
    assert.deepEqual(res.json(), hostInfo);
  } finally {
    closeServer(server);
  }
});
