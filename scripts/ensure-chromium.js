// First-start Chromium download for installed copies (Chromium is not in the
// package). The stamp file proves a download ran to the end; the browser itself
// lives in Playwright's cache, which may be cleared. Either one missing means
// downloading (again). Never throws: the app runs without the TV text overlay.
const fs = require('node:fs');
const path = require('node:path');

async function ensureChromium({ dataDir, playwrightVersion, browserPresent, install, log }) {
  const stamp = path.join(dataDir, `chromium-${playwrightVersion}`);
  if (fs.existsSync(stamp) && browserPresent()) return true;
  log('First start: downloading the TV text overlay (about 300 MB, one time). This can take a few minutes.');
  try {
    if (!(await install())) throw new Error('install failed');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(stamp, '');
    return true;
  } catch (err) {
    log(`Warning: could not download Chromium (${err.message}); the TV screen will have no text overlay.`);
    return false;
  }
}

if (require.main === module) {
  const root = path.join(__dirname, '..');
  const { spawn } = require('node:child_process');
  const { paths } = require(path.join(root, 'src', 'paths'));
  const playwrightVersion = require(path.join(root, 'node_modules', 'playwright', 'package.json')).version;
  ensureChromium({
    dataDir: paths.dataDir,
    playwrightVersion,
    browserPresent: () => {
      try { return fs.existsSync(require(path.join(root, 'node_modules', 'playwright')).chromium.executablePath()); } catch { return false; }
    },
    install: () => new Promise((resolve) => {
      spawn(process.execPath, [path.join(root, 'node_modules', 'playwright', 'cli.js'), 'install', 'chromium'], { stdio: 'inherit' })
        .on('exit', (code) => resolve(code === 0)).on('error', () => resolve(false));
    }),
    log: (msg) => console.log(msg),
  }).catch(() => {}).finally(() => process.exit(0));
}

module.exports = { ensureChromium };
