# Reliability hardening (2026-09-13) — detail

Moved out of CLAUDE.md. A focused pass (code-reading audit, not a live incident) after
several ways a single bad request/connection/mpv hiccup could take down the whole party —
inconsistent with this app's graceful-degradation convention everywhere else.

- **`src/log.js`**: leveled (`warn`/`error` only, not `info`) logger, timestamped, writes to
  `logs/server.log` (gitignored) in addition to matching `console.*`. Flat 5MB-then-rotate-
  once (not real multi-gen rotation — warnings/errors read by a human, not machine-parsed at
  scale). `createLogger(path)` exported separately from the default singleton for tests.
- **Unhandled `'error'` on WS client sockets could crash the whole process** — a plain
  EventEmitter throws if `'error'` has no listener; `attachWebSocketServer` had `'close'`
  but never `'error'`. Fixed with `ws.on('error', (err) => log.warn(...))`.
- **`installCrashSafetyNet()`** (called once, `main()`-only, same opt-in shape as
  `trustLoopback`): registers `process.on('uncaughtException'/'unhandledRejection', ...)` to
  log and keep running rather than crash outright.
- **Two async routes missing try/catch**: `GET /api/songs/:id/thumbnail` and
  `POST /api/playback/next` — see the Express-4 gotcha in `docs/testing-gotchas.md`. Fixed
  with the `asyncRoute(fn)` wrapper applied to every async route plus one catch-all JSON-500
  error middleware.
- **`MpvClient.sendCommand()` had no timeout** — a wedged socket with no `'close'` event
  meant a command (including speed/key/pause) hung forever. Each command now rejects via
  `commandTimeoutMs` (default 5000, constructor-injectable).
- **Dead-connection reaper**: a phone that vanishes without a clean close never fires
  `'close'`, leaking memory and inflating the idle overlay's "connected" count over a long
  party. Standard `ws` idle pattern: `isAlive` flag + `'pong'` listener, shared interval
  pings everyone and `.terminate()`s non-responders.
- **Heartbeat broadcast** (`{type:'heartbeat', t}` every `HEARTBEAT_INTERVAL_MS`, 15s,
  injectable for fast tests): the other half of the reaper — raw WS ping/pong control frames
  are invisible to browser JS, so without *some* application-level traffic a silently-dead
  socket (WiFi drop that doesn't reset TCP, plausible on a crowded hotspot) looks identical
  to "nothing changed." `public/app.js` tracks `lastMessageAt` across every message type and
  force-reconnects past `HEARTBEAT_STALE_MS` (35s, ~2 missed) via the shared
  `forceReconnect()` helper — a genuinely different gap from the visibility-resume mechanism
  (that covers a *backgrounded* tab; this covers an *awake* tab whose socket silently died).
- **Exponential client reconnect backoff** (capped 15000ms, reset on real `'open'`, ~0-40%
  jitter) — same shape as `MpvClient`'s own backoff, so a server restart doesn't get hammered
  by every phone retrying on the same tick.
- **Connection-dot "connecting" state**: a third CSS class distinct from
  `connected`/`disconnected`, subtle opacity-breathing animation (guarded by
  `prefers-reduced-motion`), active from socket creation until `'open'`.
