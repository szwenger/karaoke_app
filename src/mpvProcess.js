const { spawn } = require('node:child_process');

// Spawns mpv itself — separate from src/mpv.js's MpvClient, which is only
// an IPC client and (deliberately, see CLAUDE.md) never launches a process.
// Spawned once at boot with --idle=yes so it's alive and waiting the moment
// the server starts, not popped up suddenly when the first song plays;
// src/playbackOrchestrator.js drives it via `loadfile`/`stop` over the IPC
// pipe once MpvClient connects to the pipe this creates.
//
// `extraArgs` exists so tests/verification runs can override the visible
// window (e.g. --vo=null) without touching the production defaults below.
function buildMpvArgs(ipcPath, extraArgs = []) {
  return [
    `--input-ipc-server=${ipcPath}`,
    '--idle=yes',
    '--force-window=yes',
    '--fullscreen',
    '--af=rubberband',
    ...extraArgs,
  ];
}

// Resolves once mpv has actually spawned (or rejects if the binary can't be
// found/executed at all) — does not wait for the IPC pipe to become
// connectable, since MpvClient already retries that independently with
// backoff (see src/mpv.js).
//
// `envOverrides` (from platform.getMpvEnvOverrides(), e.g. Windows'
// __COMPAT_LAYER=DISABLEDXMAXIMIZEDWINDOWEDMODE to disable "Fullscreen
// Optimizations" — see platform/windows.js for why) is merged on top of
// this process' own environment rather than replacing it, so mpv still
// inherits normal things like PATH.
function spawnMpv(mpvBinaryPath, ipcPath, { extraArgs = [], envOverrides = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(mpvBinaryPath, buildMpvArgs(ipcPath, extraArgs), {
      stdio: 'ignore',
      env: { ...process.env, ...envOverrides },
    });
    child.once('error', reject); // e.g. ENOENT — binary not found/executable
    child.once('spawn', () => resolve(child));
  });
}

module.exports = { spawnMpv, buildMpvArgs };
