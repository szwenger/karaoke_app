# Test-writing gotchas specific to this codebase

Moved out of CLAUDE.md. Read before writing/debugging any test in `test/`.

1. **Raw WS message-before-open races** (`test/server.test.js`): register `open`/`message`
   listeners synchronously, before awaiting either — the server can send its first message
   in the same tick the handshake completes, and `ws` can fire `open` then `message`
   back-to-back synchronously. A `message` listener attached only after `await`ing `open`
   can miss an already-fired event (EventEmitter never replays). Wrong:
   `await once(ws,'open'); await once(ws,'message')`. Right:
   `const p = once(ws,'message'); await once(ws,'open'); await p`.

2. **fetch keep-alive leaks**: call `server.closeAllConnections()` before `server.close()`
   in teardown when a test uses global `fetch` — undici's pool can leave a socket open past
   test end.

3. **`once()` races against `'error'`** (`test/mpv.test.js`): Node's `once(emitter, name)`
   implicitly also races `'error'` and **rejects** if it fires first, even with its own
   separate `.on('error', ...)` listener elsewhere. `MpvClient` emits `'error'` on every
   failed connection attempt, so `await once(client, 'disconnect')` when every attempt fails
   crashes the whole test process (unhandled rejection, zero output) — not a timeout, a
   crash. Don't use `once()` for a non-`'error'` event on an emitter concurrently emitting
   `'error'`; use a persistent `.on()` listener pushing into an array and poll/wait on its
   length (see `waitForLength()` in `test/mpv.test.js`).

4. **Shared stateful instances in `startServer()`** (`test/server.test.js`): `createApp()`
   and `attachWebSocketServer()` each default an unpassed `playback`/`settings`/`queue`
   argument to their own fresh instance — correct in production (`main()` always shares
   one), wrong for a test helper called with a possibly-`undefined` argument, since a
   change through one instance then never reaches the other's WS listeners and a test
   awaiting that broadcast hangs forever. `startServer()` does `arg ?? new Thing()` once and
   passes the same instance to both calls. When constructing any object outside
   `startServer()` that itself takes `queue`/`playback`/`settings` as a constructor arg,
   pass that same instance back into `startServer()` rather than letting it construct
   another.

5. **Fake mpv must be a real EventEmitter** (`test/playbackOrchestrator.test.js`,
   `test/server.test.js`): `PlaybackOrchestrator`'s constructor unconditionally calls
   `mpv?.on('event', ...)` — a plain `{setProperty, sendCommand}` object has no `.on` and
   construction throws immediately. Use `new EventEmitter()` with those methods attached as
   properties (see `fakeMpv()`).

6. **Express 4 doesn't forward a rejected async-handler promise to error middleware** (fixed
   in Express 5, not what this app is on) — an awaited call that rejects with no surrounding
   try/catch means the request never gets *any* response, hanging forever. Bit
   `POST /api/youtube/download` (a real `fs.mkdir` throw from an unmounted drive letter) and
   `GET /api/songs/:id/thumbnail`/`POST /api/playback/next` before the general fix. A hung
   `await request(...)` in a test skips that test's own `finally { closeServer(server) }`,
   leaking a socket that keeps `node --test`'s process alive — reads exactly like a
   deadlock, but Node's test runner does report it as `not ok` with
   `failureType: 'unhandledRejection'`; grep for that when a run "hangs" with no obvious
   cause before assuming new code is looping. Every async Express route in `createApp` now
   goes through a 3-line `asyncRoute(fn)` wrapper plus one catch-all JSON-500 error
   middleware, as a forward-looking safety net even for routes with their own try/catch —
   give any new async route the same shape.

7. **An exact `assert.deepEqual` against a whole settings-state object must be updated in
   the same change that adds a settings key** — otherwise it throws mid-test and can skip
   that test's own WS cleanup, leaking a socket the same way as gotcha 6.
