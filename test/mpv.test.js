const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { once } = require('node:events');
const { MpvClient } = require('../src/mpv');

// node:events' once(emitter, name) has a documented special case: it also
// implicitly races against the emitter's 'error' event and REJECTS if that
// fires first, even when 'error' already has its own separate .on()
// listener elsewhere. MpvClient legitimately emits 'error' on every failed
// connection attempt, so `once(client, 'disconnect')` is unsafe here — it
// crashed the whole test process with an unhandled rejection the first time
// this was written, reliably, once a scenario with no server listening at
// all (guaranteed 'error' on every attempt) was tested. Poll a plain array
// that a persistent .on('disconnect', ...) listener pushes into instead.
function waitForLength(arr, length) {
  if (arr.length >= length) return Promise.resolve();
  return new Promise((resolve) => {
    const check = () => (arr.length >= length ? resolve() : setImmediate(check));
    check();
  });
}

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

test('reconnect delay backs off exponentially, caps, and resets after a successful connect', async () => {
  // Regression: a real run against this codebase produced dozens of
  // "mpv IPC disconnected, retrying..." lines within a couple of minutes at
  // a fixed 2s retry (see plan.md Phase 5 notes) — mpv isn't auto-launched
  // yet, so this floods the console for anyone running the server without
  // it. No fake server listening here, so every attempt fails immediately.
  const path = pipePath();
  const client = new MpvClient(path, { reconnectDelayMs: 100, maxReconnectDelayMs: 400 }); // delays far above timer jitter (~15 ms on Windows CI)
  const timestamps = [];
  client.on('disconnect', () => timestamps.push(Date.now()));
  client.on('error', () => {}); // expected on every attempt here; see waitForLength's comment

  client.connect();
  await waitForLength(timestamps, 4);
  client.close();

  const gaps = [];
  for (let i = 1; i < timestamps.length; i++) gaps.push(timestamps[i] - timestamps[i - 1]);
  assert.ok(gaps[1] > gaps[0] * 1.5, `expected the 2nd gap to be meaningfully larger than the 1st: ${gaps}`);
  assert.ok(gaps[2] > gaps[1] * 1.5, `expected the 3rd gap to be meaningfully larger than the 2nd: ${gaps}`);
  assert.ok(gaps[gaps.length - 1] <= 400 + 100, `expected the delay to be capped near 400ms, got: ${gaps}`);
});

test('a successful connect resets the backoff delay back to the base, not wherever it left off', async () => {
  const path = pipePath();
  const client = new MpvClient(path, { reconnectDelayMs: 20, maxReconnectDelayMs: 1000 });
  const disconnects = [];
  client.on('disconnect', () => disconnects.push(Date.now()));
  client.on('error', () => {}); // expected here; see waitForLength's comment

  // Let the delay climb well above the base first (nothing is listening yet).
  client.connect();
  await waitForLength(disconnects, 3);

  // Bring a fake mpv up so the next (elevated-delay) scheduled attempt succeeds.
  const server = await startFakeMpv(path);
  await once(client, 'connect');

  // Drop it again, this time with the server fully gone so the retry fails,
  // and measure the gap to that retry's own disconnect — it should be close
  // to the base delay again if the reset worked, not the elevated one.
  for (const socket of server.testSockets) socket.destroy();
  server.close();
  const dropStart = Date.now();
  await waitForLength(disconnects, 4); // the forced drop itself
  await waitForLength(disconnects, 5); // the next failed retry
  const nextFailureAt = disconnects[4];
  client.close();

  const gapAfterReset = nextFailureAt - dropStart;
  assert.ok(gapAfterReset < 100, `expected a reset (~20ms) delay after reconnecting, got ${gapAfterReset}ms`);
});

test('sendCommand rejects when not connected', async () => {
  const client = new MpvClient(pipePath());
  await assert.rejects(client.getProperty('pause'), /not connected/);
});
