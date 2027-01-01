const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// Fallback install location confirmed during the Phase 0 spike
// (winget install shinchiro.mpv) in case mpv isn't on PATH.
const KNOWN_MPV_PATHS = ['C:\\Program Files\\MPV Player\\mpv.exe'];

const MOBILE_HOTSPOT_IP_PATTERN = /IPv4 Address[.\s]*:\s*(192\.168\.137\.\d+)/;

// Windows ffmpeg builds generally aren't compiled with fontconfig, so
// drawtext needs an explicit fontfile= path or it fails outright — this is
// the one sanctioned place to know that (see src/idleScreen.js):
// process.platform branches live only in this adapter layer. Candidates are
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

// Walks PATH itself rather than running `where`: `where` prints in the console's
// code page, so a profile folder with Cyrillic or other non-ASCII letters came
// back garbled and mpv then failed to start. Same order as `where` (.com first).
function findMpvOnPath(env = process.env, existsSync = fs.existsSync) {
  const dirs = (env.PATH || env.Path || '').split(';').filter(Boolean);
  for (const dir of dirs) {
    for (const name of ['mpv.com', 'mpv.exe']) {
      const candidate = path.join(dir.replace(/^"|"$/g, ''), name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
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

// Real-usage finding, not a hypothetical: on a single-display setup, once the
// mpv window loses OS focus (e.g. clicking another window/the taskbar) it
// gets minimized and the whole process exits a few seconds later — confirmed
// by watching it happen live, repeatedly, to a real spawned instance.
// Windows' "Fullscreen Optimizations" subsystem (introduced for game
// compatibility) auto-minimizes any window it detects as fullscreen-sized on
// focus loss and is a known trigger for exactly this kind of crash in
// GPU-accelerated apps — it only reacts to genuine user-driven focus changes
// (confirmed the hard way: simulating focus loss via raw Win32 calls from an
// unrelated background script never reproduced it, only the user's own real
// click-away did). The normal fix is the "Disable fullscreen optimizations"
// checkbox on an .exe's Properties > Compatibility tab; its scriptable
// equivalent is the __COMPAT_LAYER environment variable set on the child
// process itself, so this can be applied automatically at spawn time instead
// of requiring a manual one-time GUI step per machine (see src/mpvProcess.js).
function getMpvEnvOverrides() {
  return { __COMPAT_LAYER: 'DISABLEDXMAXIMIZEDWINDOWEDMODE' };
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

// Windows Mobile Hotspot (the API confirmed working in the Phase 0 spike) has no scriptable start/stop from netsh or a stable PowerShell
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

// The path comes back as base64: Windows PowerShell writes its console's code
// page to a pipe, which garbles Cyrillic. Windows doesn't let a background program
// come to the front, so Activate() alone left the dialog behind the browser now and
// then. Joining the input of the window in front lifts that for the see-through
// owner, and the dialog opens in front of it.
const PICK_FOLDER_SCRIPT = `
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; Opacity = 0; ShowInTaskbar = $false }
$owner.Show()
$owner.Activate()
try {
  Add-Type -Namespace Win -Name Api -MemberDefinition '
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, IntPtr process);
[DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
[DllImport("user32.dll")] public static extern bool AttachThreadInput(uint from, uint to, bool attach);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);'
  $me = [Win.Api]::GetCurrentThreadId()
  $front = [Win.Api]::GetWindowThreadProcessId([Win.Api]::GetForegroundWindow(), [IntPtr]::Zero)
  [void][Win.Api]::AttachThreadInput($me, $front, $true)
  [void][Win.Api]::SetForegroundWindow($owner.Handle)
  [void][Win.Api]::AttachThreadInput($me, $front, $false)
} catch { } # the dialog still opens, perhaps behind
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = 'Select your karaoke song folder'
if ($env:KARAOKE_PICK_START) { $dialog.SelectedPath = $env:KARAOKE_PICK_START }
if ($dialog.ShowDialog($owner) -eq 'OK') {
  [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($dialog.SelectedPath)))
}`;

// Resolves the chosen folder, or null if the dialog was cancelled.
function pickFolder(current, run = execFile) {
  const encoded = Buffer.from(PICK_FOLDER_SCRIPT, 'utf16le').toString('base64');
  const env = { ...process.env, KARAOKE_PICK_START: current || '' };
  return new Promise((resolve, reject) => {
    run('powershell.exe', ['-NoProfile', '-STA', '-EncodedCommand', encoded], { encoding: 'utf8', env }, (err, stdout) => {
      if (err) reject(new Error(`Could not open the folder window: ${err.message}`));
      else resolve(stdout ? Buffer.from(stdout, 'base64').toString('utf8') : null);
    });
  });
}

// The user environment variable that launch.bat and the installer use too.
function saveMediaDir(dir, run = execFile) {
  return new Promise((resolve, reject) => {
    run('setx.exe', ['MEDIA_DIR', dir], { windowsHide: true }, (err) => (err ? reject(new Error(`Could not save the folder: ${err.message}`)) : resolve()));
  });
}

// Which release file can update this copy. A source checkout updates through git.
function getUpdateAssetSuffix(appRoot = path.join(__dirname, '..')) {
  return fs.existsSync(path.join(appRoot, 'packaged')) ? '-setup.exe' : null;
}

// Detached: setup has to outlive this app, which it closes.
function runInstaller(file) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, [], { detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

module.exports = {
  getUpdateAssetSuffix,
  runInstaller,
  pickFolder,
  saveMediaDir,
  startHotspotOrGetNetworkInfo,
  stopHotspot,
  getMpvBinaryPath,
  findMpvOnPath,
  getMpvIpcPath,
  checkRubberbandSupport,
  getSystemFontPath,
  getMpvEnvOverrides,
  SYSTEM_FONT_CANDIDATES,
};
