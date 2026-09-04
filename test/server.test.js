const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const WebSocket = require('ws');
const { createApp, attachWebSocketServer } = require('../src/server');
const { Queue } = require('../src/queue');
const { SongIndex } = require('../src/songIndex');

async function startServer({ songIndex } = {}) {
  const queue = new Queue();
  const app = createApp(queue, songIndex);
  const server = http.createServer(app);
  attachWebSocketServer(server, queue);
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

test('WebSocket clients get the initial snapshot and live broadcasts', async () => {
  const { server, baseUrl, wsUrl } = await startServer();
  try {
    const ws = new WebSocket(wsUrl);
    // Register both listeners synchronously, before awaiting either: the
    // server can send its initial message in the same tick as the handshake
    // completes, and a listener attached only after 'open' resolves can miss
    // a 'message' that already fired (events aren't replayed to late
    // listeners).
    const openPromise = once(ws, 'open');
    const initialMessagePromise = once(ws, 'message');
    await openPromise;

    const [initialRaw] = await initialMessagePromise;
    const initial = JSON.parse(initialRaw.toString());
    assert.deepEqual(initial, { type: 'queue', queue: [] });

    const nextMessage = once(ws, 'message');
    await request(baseUrl, 'POST', '/api/queue', { songId: 'song-a' });
    const [updateRaw] = await nextMessage;
    const update = JSON.parse(updateRaw.toString());
    assert.equal(update.type, 'queue');
    assert.equal(update.queue.length, 1);
    assert.equal(update.queue[0].songId, 'song-a');

    ws.close();
    await once(ws, 'close');
  } finally {
    closeServer(server);
  }
});
