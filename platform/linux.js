const { execFileSync, execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Only used if fc-match itself is missing or points nowhere. All three cover
// Cyrillic, which the idle screen's drawtext needs.
const SYSTEM_FONT_CANDIDATES = [
  '/usr/share/fonts/google-noto-vf/NotoSans[wght].ttf',
  '/usr/share/fonts/dejavu-sans-fonts/DejaVuSans.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
];

function defaultFcMatch() {
  return execFileSync('fc-match', ['-f', '%{file}', 'sans:lang=ru'], { encoding: 'utf8' });
}

function getSystemFontPath(existsSync = fs.existsSync, fcMatch = defaultFcMatch) {
  try {
    const match = fcMatch().trim();
    if (match && existsSync(match)) return match;
  } catch {
    // no fontconfig: fall through to the fixed list
  }
  return SYSTEM_FONT_CANDIDATES.find((candidate) => existsSync(candidate)) || null;
}

function getMpvBinaryPath() {
  try {
    const found = execFileSync('which', ['mpv'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (found) return found;
  } catch {
    // reported below
  }
  throw new Error('mpv not found on PATH. Install it, e.g. `sudo dnf install mpv`.');
}

// XDG_RUNTIME_DIR is per-user and wiped at logout. The temp-dir fallback
// carries the uid so two users never fight over one socket.
function getMpvIpcPath(env = process.env) {
  if (env.XDG_RUNTIME_DIR) return path.join(env.XDG_RUNTIME_DIR, 'karaoke-mpv.sock');
  return path.join(os.tmpdir(), `karaoke-mpv-${process.getuid?.() ?? 'user'}.sock`);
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

function defaultRun(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: 'utf8', timeout: 5000 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

// `nmcli -t` separates fields with ':' and escapes literal ones as '\:'.
function splitTerse(line) {
  return line.split(/(?<!\\):/).map((field) => field.replace(/\\(.)/g, '$1'));
}

// Physical Wi-Fi/Ethernet only: bridges, tunnels and devices NetworkManager
// merely observes ("externally") are never reachable by a phone.
function parseConnectedDevices(output) {
  return output
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [device, type, state, connection] = splitTerse(line);
      return { device, type, state, connection };
    })
    .filter(
      ({ type, state }) =>
        (type === 'wifi' || type === 'ethernet') && state?.startsWith('connected') && !state.includes('externally'),
    );
}

async function isAccessPoint(run, { type, connection }) {
  if (type !== 'wifi') return false;
  const mode = await run('nmcli', ['-g', '802-11-wireless.mode', 'connection', 'show', connection]);
  return mode.trim() === 'ap';
}

async function findNetworkIp(run) {
  const devices = parseConnectedDevices(await run('nmcli', ['-t', '-f', 'DEVICE,TYPE,STATE,CONNECTION', 'device']));
  let fallback = null;
  for (const candidate of devices) {
    const output = await run('nmcli', ['-g', 'IP4.ADDRESS', 'device', 'show', candidate.device]);
    const ip = output.trim().split(/[\s|/]/)[0];
    if (!ip) continue;
    if (await isAccessPoint(run, candidate)) return ip;
    fallback ??= ip;
  }
  return fallback;
}

// Detect-only, like platform/windows.js: the hotspot is switched on by hand in
// GNOME, and an ordinary shared network works just as well.
async function startHotspotOrGetNetworkInfo(run = defaultRun) {
  const ip = await findNetworkIp(run).catch(() => null);
  if (ip) return { ip, ssid: null, instructions: null };
  return {
    ip: null,
    ssid: null,
    instructions: 'No network found. Connect to Wi-Fi, or turn on the hotspot: Settings > Wi-Fi > Turn On Wi-Fi Hotspot.',
  };
}

async function stopHotspot() {
  // No-op: the app never starts a hotspot, so there is nothing to stop.
}

// Resolves the chosen folder, or null if the dialog was cancelled (zenity exits with 1).
function pickFolder(current, run = execFile) {
  const args = ['--file-selection', '--directory', '--title=Select your karaoke song folder'];
  if (current) args.push(`--filename=${current}/`);
  return new Promise((resolve, reject) => {
    run('zenity', args, { encoding: 'utf8' }, (err, stdout) => {
      if (err && err.code !== 1) reject(new Error(`Could not open the folder window (is zenity installed?): ${err.message}`));
      else resolve(err ? null : stdout.replace(/\n$/, '') || null);
    });
  });
}

// The file launch.sh reads on every start.
async function saveMediaDir(dir, env = process.env) {
  const file = path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'karaoke-app', 'media-dir');
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.writeFile(file, `${dir}\n`);
}

module.exports = {
  // The package manager installs updates, so the app only links to the release.
  getUpdateAssetSuffix: () => null,
  runInstaller: async () => { throw new Error('updates are installed with the package manager'); },
  pickFolder,
  saveMediaDir,
  startHotspotOrGetNetworkInfo,
  stopHotspot,
  getMpvBinaryPath,
  getMpvIpcPath,
  checkRubberbandSupport,
  getSystemFontPath,
  getMpvEnvOverrides: () => ({}),
  SYSTEM_FONT_CANDIDATES,
};
