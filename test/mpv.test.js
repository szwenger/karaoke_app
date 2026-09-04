const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { once } = require('node:events');
const { MpvClient } = require('../src/mpv');

// mpv's real IPC path is OS-specific (named pipe on Windows, unix socket
// elsewhere), but node:net's createServer/createConnection handle both the
// same way, so a named pipe here exercises the same code path MpvClient uses
// in production without needing a real mpv binary.
function pipePath() {
  return `\\\\.\\pipe\\karaoke-mpv-test-${process.pid}-${Math.random().toString(36).slice(2)}`;
}

// Minimal fake mpv IPC server: replies "success" with an echoed value for
// get_property/set_property, one JSON object per line.
function startFakeMpv(path, { propertyValue = 42 } = {}) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        const [cmd, , value] = msg.command;
        const data = cmd === 'set_property' ? value : propertyValue;
        socket.write(JSON.stringify({ request_id: msg.request_id, error: 'success', data }) + '\n');
      }
    });
  });
  server.testSockets = sockets;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => resolve(server));
  });
}

test('getProperty/setProperty round-trip over IPC', async () => {
  const path = pipePath();
  const server = await startFakeMpv(path, { propertyValue: 'no' });
  const client = new MpvClient(path);
  try {
    client.connect();
    await once(client, 'connect');

    assert.equal(await client.getProperty('pause'), 'no');
    assert.equal(await client.setProperty('pause', 'yes'), 'yes');
  } finally {
    client.close();
    server.close();
  }
});

test('reconnects after the connection drops', async () => {
  const path = pipePath();
  const server = await startFakeMpv(path);
  const client = new MpvClient(path, { reconnectDelayMs: 50 });
  try {
    client.connect();
    await once(client, 'connect');

    // Force-drop every existing socket on the server side to simulate mpv exiting.
    for (const socket of server.testSockets) socket.destroy();
    server.close();
    await once(client, 'disconnect');

    // Bring "mpv" back up on the same path; client should reconnect on its own.
    const revived = await startFakeMpv(path);
    await once(client, 'connect');
    assert.equal(await client.getProperty('pause'), 42);
    revived.close();
  } finally {
    client.close();
  }
});

test('sendCommand rejects when not connected', async () => {
  const client = new MpvClient(pipePath());
  await assert.rejects(client.getProperty('pause'), /not connected/);
});
