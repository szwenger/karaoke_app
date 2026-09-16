# mpv control / process / orchestrator — detailed history

Moved out of CLAUDE.md. Read before touching `src/mpv.js`, `src/mpvProcess.js`,
`src/playback.js`, or `src/playbackOrchestrator.js`.

## src/mpv.js (IPC client)

JSON IPC over `getMpvIpcPath()`, get/set property, auto-reconnect with exponential backoff
(`reconnectDelayMs` doubling to `maxReconnectDelayMs`, default 30s, reset on success),
request/response correlated by `request_id`. Never spawns anything — see mpvProcess.js.

**Never open a second IPC connection to a pipe a real, already-running production
`MpvClient` is using** — confirmed live: a second concurrent client on the same named pipe
knocked the first connection off and brought the whole mpv process down (`connect ENOENT`
forever after — the pipe itself was gone). This mpv build's named-pipe IPC apparently
doesn't tolerate a second concurrent client the way a Unix socket typically would. For any
live/manual verification of a *running* server, check state via HTTP only; if mpv-internal
state genuinely needs inspecting, use a wholly separate disposable mpv instance.

**Never run `node src/server.js`/`npm start`/`launch.bat` from an assistant session, for any
reason** — confirmed real: a plain `node src/server.js` run to check a frontend-only change
spawned a real fullscreen mpv.exe on the dev machine's actual display (`main()` always calls
`startMpv()` unconditionally, no skip flag exists). Caught and killed quickly, but avoid it
entirely. For any verification needing a real server, call `createApp(...)` and
`attachWebSocketServer(...)` directly (both exported from `src/server.js`) against
manually-constructed `Queue`/`SongIndex`/`Settings`/`PlaybackController`/
`PlaybackOrchestrator` instances — same as `test/server.test.js`'s `startServer()` helper —
sharing one instance of each stateful object between both calls. This never touches
`main()`, `startMpv()`, or the hotspot adapter; the orchestrator's mpv client stays `null`.

## src/mpvProcess.js (spawning mpv)

`startMpv()` resolves the binary via `platform.getMpvBinaryPath()`, spawns with
`--idle=yes --force-window=yes --fullscreen --af=rubberband` (`buildMpvArgs()`,
`extraArgs` overrides for headless test/verification runs, e.g.
`--vo=null --ao=null --no-fullscreen`), connects `MpvClient`. Spawn failure is non-fatal —
`MpvClient` just keeps retrying the pipe. Also runs `platform.checkRubberbandSupport()` at
boot and warns if missing.

### Three real bugs found only with a real display attached

1. **mpv's fullscreen window loses focus and the process exits a few seconds later**
   (single-display setup) — root cause: Windows "Fullscreen Optimizations," a known
   GPU-app-crash trigger on focus loss, not this app's IPC code. Fixed two ways: (a)
   `platform.getMpvEnvOverrides()` (Windows-real:
   `__COMPAT_LAYER=DISABLEDXMAXIMIZEDWINDOWEDMODE`; Linux/mac no-ops) merged into
   `spawnMpv()`'s child env; (b) `launchMpvProcess()` auto-respawns the child on unexpected
   `'exit'` (`RESPAWN_COOLDOWN_MS`/`MAX_CONSECUTIVE_RESPAWNS`-capped, gives up with a clear
   log line rather than spinning forever).

2. **Auto-respawn then made mpv impossible to close** — nothing distinguished "died
   unexpectedly, respawn" from "shutting down on purpose." Fixed: `startMpv()` returns
   `{ mpv, stopMpv }`; `stopMpv()` sets a `shuttingDown` flag first (so `'exit'` skips
   respawn), sends IPC `quit`, force-`SIGKILL`s after a 2s timeout if that never resolves.
   `main()` wires this to `SIGINT`/`SIGTERM`/`SIGHUP` (`SIGHUP` is what Node gets on Windows
   when the console window itself is closed). Verified by calling `stopMpv()` directly
   in-process (no real attached Win32 console available in this tool environment to send
   real OS signals through).

3. **Idle screen stopped reloading after a respawn** — `PlaybackOrchestrator`'s state
   (`#idleScreenShowing` etc.) stayed stale from the dead process. Fixed via the
   `'disconnect'` reset — see playbackOrchestrator.js section below.

Also found: `orchestrator.initialize()` used to be wired only via `mpv.on('connect', ...)`
registered *after* slow async setup in `main()` — mpv's real `'connect'` could fire and pass
before the listener existed (EventEmitter never replays past events), so nothing played on
a real first boot. Fixed by also calling `initialize()` unconditionally right after
registering the listener (safe no-op if not yet connected).

## src/playback.js (speed/key)

- **Speed**: mpv's `speed` property; pitch stays constant automatically via
  `audio-pitch-correction` using the loaded rubberband filter.
- **Key**: originally `af-command all pitch-scale <value>` — returned success but did
  **nothing audible** on the real installed mpv build (v0.41.0), confirmed by actually
  measuring rendered audio (synthetic sine tone, frequency-analyzed via
  zero-crossing counting + `--af=lavfi=[arealtime]` to force real-time pacing — an early
  measurement attempt using `--ao=pcm` to a file was itself invalid, since mpv renders that
  as fast as possible with no pacing). Fixed by using mpv's own `pitch` property instead
  (`set_property pitch <ratio>`), confirmed working both as a startup option and live via
  IPC. **Lesson: "the command didn't error" is not "the command worked" for anything
  audio/video — verify by measuring output.**

REST: `GET /api/playback`, `POST /api/playback/speed {speed}`, `POST /api/playback/key
{semitones}` (400 out-of-range, 503 if mpv disconnected). Broadcast as
`{type:'playback', speed, keySemitones}`.

## src/playbackOrchestrator.js

Pulls first `Queue` item, resolves via `SongIndex`, **dequeues it** (queue = "waiting" only,
not "waiting or playing"), sends `loadfile`; watches `end-file` to advance. State
`{nowPlaying, paused}`, broadcast as `{type:'nowPlaying', nowPlaying, paused}`.

- **Auto-advance** (`settings.autoAdvance`, default `true`): triggers on queue
  empty→non-empty and on natural song end. Explicit `next()` always advances regardless,
  tracked via `#skipRequested` in the same `end-file` handler natural completion uses.
- **Intermission** (`settings.intermissionSeconds`, 0-30, default 0): pause showing idle
  screen between songs on the *natural auto-advance* path only — an explicit skip always
  bypasses it. Cancellation-safe via a generation counter (`#intermissionGeneration`) every
  deferred step checks before acting. Audio fade only for `intermissionSeconds >= 5` (10-step
  linear `volume` ramp over 1.5s, via mpv's real, simple `volume` property) — mirrored
  fade-out capped at half the intermission's duration so a short one can't overlap. Tested
  with Node's `t.mock.timers`, not real waits — see `tickAndFlush()` in
  `test/playbackOrchestrator.test.js` (fade is a chain of sequential awaited timers, so one
  big `tick()` won't cascade through it). `settings.intermissionMuted` (default `false`)
  skips the fade entirely and just forces `volume` to 0 for the whole intermission instead —
  it only silences mpv's live playback, not the ambient bed baked into the idle video itself
  (`AMBIENT_VOLUME`/`AMBIENT_TONES_HZ` in `src/idleScreen.js`), so toggling it needs no
  rebake.
- **Play/pause**: no-ops (doesn't throw) when nothing's playing. mpv's `pause` is
  player-wide and doesn't reset on `loadfile`, so `#tryAdvance()` explicitly resets both the
  local flag and (best-effort) the mpv property on every new song.
- Play/pause/next gated by `settings.restrictPlaybackControlsToAdmin` (default `false`);
  speed/key stay unconditionally admin-only.
- A queued `songId` that no longer resolves in `SongIndex` is dropped and skipped, not stuck.

### Idle screen mechanism (mpv side)

Whenever nothing's playing, mpv has a generated looping video loaded
(`loadfile <idle asset> replace` + a *separate* `set_property loop-file inf` call — see bug
#1 below for why two calls). Tracked via `#idleScreenShowing` to avoid reload/flicker on a
no-op change. `#refreshIdleScreen()` called from the empty-queue branch, from
`initialize()` (every mpv connect/reconnect), and from `end-file` when auto-advance is off.

**State reset on mpv disconnect**: resets `#nowPlaying`/`#paused`/`#idleScreenShowing`/
`#currentEntryId`/`#skipRequested` together — without this, `#idleScreenShowing` stayed
`true` from the dead process and `#refreshIdleScreen()` silently no-op'd forever after a
respawn.

### Three real bugs found only against real mpv (not the fake IPC server the test suite uses)

1. `loadfile <path> replace loop-file=inf` (options-string form) is rejected outright
   ("invalid parameter") on the installed build — fixed by sending `set_property loop-file
   inf` as its own call right after `loadfile`.
2. `loop-file`, like `pause`, is player-wide and doesn't reset on `loadfile` — songs looped
   forever once real content loaded. Fixed with an explicit `set_property loop-file no`
   right after a real song's `loadfile`.
3. `loadfile ... replace` fires a real `end-file` (`reason: "stop"`) for the *old* entry,
   arriving after `#nowPlaying` was already updated to the new song — misread as "just
   loaded, already ended." Fixed by tracking each `loadfile` response's
   `playlist_entry_id` (`#currentEntryId`) and ignoring any `end-file` whose id doesn't
   match; falls through unfiltered when the field is absent (older mpv, or the test
   double).

A fourth, purely synchronous bug (`Queue.remove()`'s synchronous `'change'` re-entering
`#tryAdvance()` before `#nowPlaying` was set) was caught by unit tests before it ever
reached real mpv.

**Verified against real mpv** (headless `--vo=null --ao=null`, two real 2s synthetic audio
files): auto-advance across both end-of-file events, manual skip, auto-advance-off
correctly not advancing. Same `MpvClient`/`spawnMpv`/`PlaybackOrchestrator` code
`server.js` uses, wired directly rather than through HTTP.

**Not verified**: the actual visible/audible fullscreen experience in production — left for
the user to boot themselves with a real display connected, deliberately, rather than
surprising them with a takeover during an assistant-run pass.
