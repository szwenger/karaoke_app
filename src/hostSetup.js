// Song folder and Wi-Fi setup from the control center, so nobody has to edit
// environment variables or JSON. Only for the host computer: the folder picker
// opens on its screen, and the reply carries the Wi-Fi password.
const fs = require('node:fs/promises');
const path = require('node:path');

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

// Loopback alone isn't enough: any website open in the host's browser can send
// requests to localhost. Checking Host stops DNS rebinding, Origin stops forged posts.
function requireHost(adminAuth) {
  return (req, res, next) => {
    const host = req.headers.host || '';
    const { origin } = req.headers;
    const isLocal = LOCAL_HOSTS.includes(host.replace(/:\d+$/, '')) && (!origin || origin === `http://${host}`);
    if (isLocal && adminAuth.isLoopbackRequest(req)) return next();
    res.status(403).json({ error: 'only available on the host computer' });
  };
}

async function folderStatus(mediaDir, songCount, needsScan = false) {
  if (!mediaDir) return 'unset';
  try {
    await fs.readdir(mediaDir);
  } catch {
    return 'unreachable';
  }
  if (needsScan) return 'unscanned';
  return songCount > 0 ? 'ok' : 'empty';
}

// Returns what is wrong, or null. Both empty switches the Wi-Fi QR code off.
function wifiProblem(ssid, password) {
  if (typeof ssid !== 'string' || typeof password !== 'string') return 'ssid and password are required';
  if (!ssid && !password) return null;
  if (!ssid || Buffer.byteLength(ssid) > 32) return 'the Wi-Fi name must be 1 to 32 characters long';
  if (password.length < 8 || password.length > 64) return 'the Wi-Fi password must be 8 to 64 characters long';
  return null;
}

// Changes only the two Wi-Fi keys. A file that can't be parsed is left alone
// (this throws) rather than overwritten: it may hold hand-written parser rules.
async function saveWifi(configPath, { ssid, password }) {
  let config = {};
  try {
    config = JSON.parse(await fs.readFile(configPath, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Error(`${configPath} could not be read: ${err.message}`);
  }
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  const tmpPath = `${configPath}.tmp`;
  await fs.writeFile(tmpPath, `${JSON.stringify({ ...config, wifiSsid: ssid, wifiPassword: password }, null, 2)}\n`);
  await fs.rename(tmpPath, configPath);
}

module.exports = { requireHost, folderStatus, wifiProblem, saveWifi };
