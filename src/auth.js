const crypto = require('node:crypto');

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

// A browser sends Origin with every cross-site write and WebSocket. Programs
// (the tray, curl) send none.
function isSameOrigin(req) {
  const { origin, host } = req.headers;
  return !origin || origin === `http://${host}`;
}

// 4 digits (10,000 combinations) — deliberately not more. This is a
// courtesy gate against random party guests messing with the queue, not a
// defense against a determined attacker; only people already on the host's
// LAN/hotspot (i.e. people already invited) can even reach it. No rate
// limiting on login attempts either, for the same reason — the PIN
// is a courtesy gate, not real security.
function generatePin() {
  return String(crypto.randomInt(0, 10_000)).padStart(4, '0');
}

// Tokens are in-memory only, same as the PIN itself — a server restart
// regenerates both and invalidates every previously-issued token, which is
// fine (there are no persistent accounts).
// Undefined without the setting. An empty PIN or one that can't be typed in the app stops the server, instead
// of leaving it with one nobody knows.
function readFixedPin(env = process.env) {
  const pin = env.KARAOKE_ADMIN_PIN;
  if (pin === undefined) return undefined;
  if (!/^\d{4}$/.test(pin)) throw new Error('KARAOKE_ADMIN_PIN must be exactly 4 digits.');
  return pin;
}

class AdminAuth {
  #pin;
  #tokens = new Set();
  #trustLoopback;

  // trustLoopback (default off) is what implements
  // "the host laptop's own browser tab should open
  // pre-authenticated as admin" — that machine running the server is
  // inherently trusted, and a request arriving over the loopback interface
  // can only originate from a process already running on this same
  // machine (nothing on the LAN/hotspot can reach 127.0.0.1/::1 on
  // another host). Only main() in server.js turns this on for a real boot;
  // it defaults to off so every existing/future test that constructs an
  // AdminAuth directly (bypassing main(), same convention as never calling
  // startMpv() from a test) keeps
  // getting a plain token check, since test requests are themselves made
  // from loopback and would otherwise all silently become "admin".
  constructor(pin = generatePin(), { trustLoopback = false } = {}) {
    this.#pin = pin;
    this.#trustLoopback = trustLoopback;
  }

  getPin() {
    return this.#pin;
  }

  login(pin) {
    if (pin !== this.#pin) return null;
    const token = crypto.randomBytes(24).toString('hex');
    this.#tokens.add(token);
    return token;
  }

  isValidToken(token) {
    return Boolean(token) && this.#tokens.has(token);
  }

  // IPv4-mapped IPv6 (`::ffff:127.0.0.1`, what Node reports for an IPv4
  // loopback connection on a dual-stack socket) needs normalizing before
  // comparing against the bare `127.0.0.1`/`::1` forms.
  isLoopbackRequest(req) {
    if (!this.#trustLoopback) return false;
    const address = req.socket?.remoteAddress;
    if (!address) return false;
    const normalized = address.startsWith('::ffff:') ? address.slice(7) : address;
    if (normalized !== '127.0.0.1' && normalized !== '::1') return false;
    // Any website open in the host's browser can send requests to localhost.
    // Checking Host stops DNS rebinding, Origin stops forged requests.
    return LOCAL_HOSTS.includes((req.headers.host || '').replace(/:\d+$/, '')) && isSameOrigin(req);
  }

  middleware() {
    return (req, res, next) => {
      if (this.isLoopbackRequest(req)) return next();
      const header = req.headers.authorization || '';
      const token = header.startsWith('Bearer ') ? header.slice(7) : null;
      if (!this.isValidToken(token)) return res.status(401).json({ error: 'admin PIN required' });
      next();
    };
  }
}

module.exports = { AdminAuth, readFixedPin, generatePin, isSameOrigin };
