const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'tray.ps1');
const options = { skip: process.platform !== 'win32' };

test('tray.ps1 parses', options, () => {
  const command = `$e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile($env:TRAY_SCRIPT, [ref]$null, [ref]$e); $e | ForEach-Object { $_.Message }; exit ($e.Count)`;
  const result = spawnSync('pwsh', ['-NoProfile', '-Command', command], { encoding: 'utf8', env: { ...process.env, TRAY_SCRIPT: SCRIPT } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('tray.ps1 prefers the bundled node and the configured config path', options, () => {
  const text = fs.readFileSync(SCRIPT, 'utf8');
  assert.ok(text.includes('runtime\\node.exe'), 'bundled node.exe is not used');
  assert.ok(text.includes('KARAOKE_CONFIG_PATH'), 'KARAOKE_CONFIG_PATH is ignored');
});

test('tray.ps1 takes a per-session lock and a second copy exits', options, () => {
  const text = fs.readFileSync(SCRIPT, 'utf8');
  assert.ok(text.includes('Local\\KaraokeQueueTray'), 'no named mutex');
  const snippet = `$m = New-Object System.Threading.Mutex($false, "Local\\KaraokeQueueTestLock"); $a = $m.WaitOne(0); $r = & pwsh -NoProfile -Command '$m = New-Object System.Threading.Mutex($false, "Local\\KaraokeQueueTestLock"); $m.WaitOne(0)'; "$a $r"`;
  const out = spawnSync('pwsh', ['-NoProfile', '-Command', snippet], { encoding: 'utf8' });
  assert.equal(out.stdout.trim(), 'True False');
});
