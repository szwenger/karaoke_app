const { execFileSync, execFile } = require('node:child_process');
const fs = require('node:fs');

// Fallback install location confirmed during the Phase 0 spike
// (winget install shinchiro.mpv) in case mpv isn't on PATH.
const KNOWN_MPV_PATHS = ['C:\\Program Files\\MPV Player\\mpv.exe'];

const MOBILE_HOTSPOT_IP_PATTERN = /IPv4 Address[.\s]*:\s*(192\.168\.137\.\d+)/;

// Windows ffmpeg builds generally aren't compiled with fontconfig, so
// drawtext needs an explicit fontfile= path or it fails outright — this is
// the one sanctioned place to know that (see src/idleScreen.js, and
// CLAUDE.md's Core architectural rule about process.platform branches living
// only in this adapter layer, not scattered through the app). Candidates are
// checked in order; the first one that actually exists on this machine wins.
const SYSTEM_FONT_CANDIDATES = [
  'C:\\Windows\\Fonts\\segoeui.ttf',
  'C:\\Windows\\Fonts\\arial.ttf',
  'C:\\Windows\\Fonts\\arialbd.ttf',
];

// `existsSync` is injectable purely so tests can fake candidate availability
// without depending on this exact machine's real font files (same DI
// convention used elsewhere in this codebase, e.g. scanCache.js's `cachePath`).
function getSystemFontPath(existsSync = fs.existsSync) {
  return SYSTEM_FONT_CANDIDATES.find((candidate) => existsSync(candidate)) || null;
}

function findMpvOnPath() {
  try {
    const output = execFileSync('where', ['mpv'], { encoding: 'utf8' });
    return output.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || null;
  } catch {
    return null;
  }
}

function getMpvBinaryPath() {
  const onPath = findMpvOnPath();
  if (onPath) return onPath;
  const known = KNOWN_MPV_PATHS.find((candidate) => fs.existsSync(candidate));
  if (known) return known;
  throw new Error(
    `mpv not found on PATH or in known install locations (${KNOWN_MPV_PATHS.join(', ')}). ` +
      'Install it, e.g. `winget install shinchiro.mpv`.',
  );
}

function getMpvIpcPath() {
  return '\\\\.\\pipe\\karaoke-mpv';
}

function checkRubberbandSupport() {
  return new Promise((resolve) => {
    let mpvPath;
    try {
      mpvPath = getMpvBinaryPath();
    } catch {
      resolve(false);
      return;
    }
    execFile(mpvPath, ['--af=help'], (err, stdout) => {
      resolve(!err && /rubberband/i.test(stdout));
    });
  });
}

// Windows Mobile Hotspot (the API confirmed working in the Phase 0 spike, see
// plan.md) has no scriptable start/stop from netsh or a stable PowerShell
// cmdlet — only the WinRT NetworkOperatorTetheringManager API or the Settings
// GUI. Automating that is a known follow-up, not yet implemented here: this
// detects whether it's already running and reports its IP, and otherwise
// hands back manual instructions rather than failing silently.
function findMobileHotspotIp() {
  return new Promise((resolve) => {
    execFile('ipconfig', (err, stdout) => {
      if (err) return resolve(null);
      const match = stdout.match(MOBILE_HOTSPOT_IP_PATTERN);
      resolve(match ? match[1] : null);
    });
  });
}

async function startHotspotOrGetNetworkInfo() {
  const ip = await findMobileHotspotIp();
  if (ip) return { ip, ssid: null, instructions: null };
  return {
    ip: null,
    ssid: null,
    instructions:
      'Mobile Hotspot is not active. Enable it manually: Settings > Network & Internet > Mobile hotspot.',
  };
}

async function stopHotspot() {
  // No-op: programmatic stop isn't implemented yet (see comment above).
}

module.exports = {
  startHotspotOrGetNetworkInfo,
  stopHotspot,
  getMpvBinaryPath,
  getMpvIpcPath,
  checkRubberbandSupport,
  getSystemFontPath,
  SYSTEM_FONT_CANDIDATES,
};
