const test = require('node:test');
const assert = require('node:assert/strict');
const { buildMpvArgs, spawnMpv } = require('../src/mpvProcess');

test('buildMpvArgs includes the IPC pipe, idle mode, a window, and rubberband', () => {
  const args = buildMpvArgs('\\\\.\\pipe\\test');
  assert.ok(args.includes('--input-ipc-server=\\\\.\\pipe\\test'));
  assert.ok(args.includes('--idle=yes'));
  assert.ok(args.includes('--force-window=yes'));
  assert.ok(args.includes('--af=rubberband'));
});

test('buildMpvArgs appends extraArgs after the defaults, so they can override them', () => {
  const args = buildMpvArgs('\\\\.\\pipe\\test', ['--vo=null', '--no-fullscreen']);
  assert.ok(args.includes('--vo=null'));
  assert.ok(args.includes('--no-fullscreen'));
  assert.ok(args.indexOf('--vo=null') > args.indexOf('--idle=yes'));
});

test('spawnMpv rejects when the binary does not exist', async () => {
  await assert.rejects(spawnMpv('C:\\definitely\\not\\a\\real\\mpv.exe', '\\\\.\\pipe\\test'), /ENOENT|spawn/i);
});

test('spawnMpv resolves with a real child process for a real mpv binary', async () => {
  // Uses the actual mpv installed on this dev machine (confirmed present in
  // Phase 0 — see plan.md). --vo=null and a 1s synthetic clip keep this
  // headless and near-instant: no visible window, no lingering process.
  let mpvPath;
  try {
    mpvPath = require('../platform/windows').getMpvBinaryPath();
  } catch {
    return; // mpv genuinely unavailable on this machine — nothing to test
  }
  const child = await spawnMpv(mpvPath, `\\\\.\\pipe\\karaoke-mpvprocess-test-${process.pid}`, {
    extraArgs: ['--vo=null', '--ao=null', '--no-fullscreen', '--idle=no', 'av://lavfi:sine=frequency=440:duration=1'],
  });
  assert.equal(typeof child.pid, 'number');
  await new Promise((resolve) => child.once('exit', resolve));
});
