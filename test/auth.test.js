const test = require('node:test');
const assert = require('node:assert/strict');
const { AdminAuth, generatePin } = require('../src/auth');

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
