const crypto = require('node:crypto');

// 4 digits (10,000 combinations) — deliberately not more. This is a
// courtesy gate against random party guests messing with the queue, not a
// defense against a determined attacker; only people already on the host's
// LAN/hotspot (i.e. people already invited) can even reach it. No rate
// limiting on login attempts either, for the same reason — out of scope
// per plan.md ("no real security requirement" beyond the PIN scheme).
function generatePin() {
  return String(crypto.randomInt(0, 10_000)).padStart(4, '0');
}

// Tokens are in-memory only, same as the PIN itself — a server restart
// regenerates both and invalidates every previously-issued token, which is
// fine (no persistent accounts, see plan.md Explicitly Out of Scope).
class AdminAuth {
  #pin;
  #tokens = new Set();

  constructor(pin = generatePin()) {
    this.#pin = pin;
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

  middleware() {
    return (req, res, next) => {
      const header = req.headers.authorization || '';
      const token = header.startsWith('Bearer ') ? header.slice(7) : null;
      if (!this.isValidToken(token)) return res.status(401).json({ error: 'admin PIN required' });
      next();
    };
  }
}

module.exports = { AdminAuth, generatePin };
