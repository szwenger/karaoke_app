const test = require('node:test');
const assert = require('node:assert/strict');
const { AdminAuth, readFixedPin, generatePin } = require('../src/auth');

test('generatePin always produces a zero-padded 4-digit string', () => {
  for (let i = 0; i < 200; i++) {
    const pin = generatePin();
    assert.match(pin, /^\d{4}$/);
  }
});

test('login with the correct PIN issues a token; wrong PIN issues nothing', () => {
  const auth = new AdminAuth('1234');
  assert.equal(auth.login('0000'), null);
  const token = auth.login('1234');
  assert.equal(typeof token, 'string');
  assert.ok(token.length > 0);
});

test('isValidToken only accepts tokens issued by a successful login', () => {
  const auth = new AdminAuth('1234');
  assert.equal(auth.isValidToken('made-up-token'), false);
  assert.equal(auth.isValidToken(undefined), false);
  assert.equal(auth.isValidToken(null), false);
  const token = auth.login('1234');
  assert.equal(auth.isValidToken(token), true);
});

test('each successful login issues a distinct token', () => {
  const auth = new AdminAuth('1234');
  const a = auth.login('1234');
  const b = auth.login('1234');
  assert.notEqual(a, b);
  assert.equal(auth.isValidToken(a), true);
  assert.equal(auth.isValidToken(b), true);
});

test('middleware() rejects missing/invalid tokens with 401 and allows valid ones through', () => {
  const auth = new AdminAuth('1234');
  const token = auth.login('1234');
  const middleware = auth.middleware();

  function run(headers) {
    const req = { headers };
    let statusCode;
    let body;
    const res = {
      status(code) {
        statusCode = code;
        return this;
      },
      json(payload) {
        body = payload;
      },
    };
    let nextCalled = false;
    middleware(req, res, () => {
      nextCalled = true;
    });
    return { nextCalled, statusCode, body };
  }

  assert.deepEqual(run({}), { nextCalled: false, statusCode: 401, body: { error: 'admin PIN required' } });
  assert.deepEqual(run({ authorization: 'Bearer not-a-real-token' }).nextCalled, false);
  assert.deepEqual(run({ authorization: `Bearer ${token}` }), { nextCalled: true, statusCode: undefined, body: undefined });
});

// The host machine's own control-center tab
// should be pre-authenticated as admin, since a request over loopback can
// only come from a process already running on that same trusted machine.
test('middleware() bypasses the token check for loopback requests only when trustLoopback is enabled', () => {
  function run(middleware, remoteAddress, headers = {}) {
    const req = { headers: { host: 'localhost:3000', ...headers }, socket: { remoteAddress } };
    let nextCalled = false;
    const res = { status: () => res, json: () => {} };
    middleware(req, res, () => {
      nextCalled = true;
    });
    return nextCalled;
  }

  const strict = new AdminAuth('1234');
  assert.equal(run(strict.middleware(), '127.0.0.1'), false);
  assert.equal(run(strict.middleware(), '::1'), false);

  const trusting = new AdminAuth('1234', { trustLoopback: true });
  const trustingMiddleware = trusting.middleware();
  assert.equal(run(trustingMiddleware, '127.0.0.1'), true);
  assert.equal(run(trustingMiddleware, '::1'), true);
  assert.equal(run(trustingMiddleware, '::ffff:127.0.0.1'), true);
  // A real LAN/hotspot phone still needs a real token, even with
  // trustLoopback on — this only ever recognizes the host machine itself.
  assert.equal(run(trustingMiddleware, '192.168.137.42'), false);
  // Another website in the host's browser also arrives over loopback.
  assert.equal(run(trustingMiddleware, '127.0.0.1', { origin: 'http://localhost:3000' }), true);
  assert.equal(run(trustingMiddleware, '127.0.0.1', { origin: 'http://evil.example' }), false);
  assert.equal(run(trustingMiddleware, '127.0.0.1', { host: 'evil.example', origin: 'http://evil.example' }), false);
});

test('readFixedPin takes exactly 4 digits and refuses anything else', () => {
  assert.equal(readFixedPin({}), undefined);
  assert.equal(readFixedPin({ KARAOKE_ADMIN_PIN: '0042' }), '0042');
  for (const pin of ['', '42', '12345', 'abcd', '12 4']) {
    assert.throws(() => readFixedPin({ KARAOKE_ADMIN_PIN: pin }), /exactly 4 digits/);
  }
});
