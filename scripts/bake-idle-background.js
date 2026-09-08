// One-off dev tool (like generate-icons.ps1), not run at app boot or by
// npm install/postinstall: renders scripts/idle-background-source.html (a
// faithful port of public/host.css's old .idle-blob/idle-drift animation —
// see CLAUDE.md's idle-screen entry for why a real browser bakes this
// instead of src/idleScreen.js's ffmpeg geq/gblur approximation) frame by
// frame with a real Chromium via Playwright, then encodes the frames to
// assets/idle-background.mp4 with ffmpeg. src/idleScreen.js loads that
// committed asset as its background layer at every boot; this script only
// needs rerunning if the animation's own look changes.
//
// Playwright isn't a project dependency (see CLAUDE.md's Commands section —
// "No browser-automation tooling is a project dependency... check whether
// Playwright or similar is available the same way before assuming you need
// to add a new dependency"); this resolves it from npx's global cache the
// same ad hoc way the frontend's been visually verified elsewhere in this
// repo. Run with: node scripts/bake-idle-background.js
// (first run `npx -y playwright install chromium` if Chromium isn't already
// downloaded — this script does not do that for you).

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const WIDTH = 1920;
const HEIGHT = 1080;
const DURATION_SECONDS = 22; // must match the source HTML's `idle-drift` animation duration
const FPS = 30;
const SOURCE_HTML = path.join(__dirname, 'idle-background-source.html');
const OUT_PATH = path.join(__dirname, '..', 'assets', 'idle-background.mp4');

function requirePlaywright() {
  try {
    return require('playwright');
  } catch {
    // Fall through to npx's global cache below.
  }
  const npxCacheRoots = [
    path.join(process.env.LOCALAPPDATA || '', 'npm-cache', '_npx'),
    path.join(os.homedir(), '.npm', '_npx'),
  ];
  for (const root of npxCacheRoots) {
    let entries;
    try {
      entries = require('node:fs').readdirSync(root);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const candidate = path.join(root, entry, 'node_modules', 'playwright');
      if (require('node:fs').existsSync(candidate)) {
        return require(candidate);
      }
    }
  }
  throw new Error(
    "Couldn't find Playwright locally or in npx's cache. Run `npx -y playwright install chromium` once, then rerun this script.",
  );
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 1024 * 1024 * 64 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} failed: ${stderr || err.message}`));
      else resolve(stdout);
    });
  });
}

async function captureFrames(playwright, framesDir) {
  const { chromium } = playwright;
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT } });
    await page.goto(`file://${SOURCE_HTML.replace(/\\/g, '/')}`);
    await page.evaluate(() => document.getAnimations().forEach((a) => a.pause()));

    const frameCount = DURATION_SECONDS * FPS;
    for (let i = 0; i < frameCount; i += 1) {
      const timeMs = (i / FPS) * 1000;
      // eslint-disable-next-line no-await-in-loop
      await page.evaluate((t) => document.getAnimations().forEach((a) => {
        a.currentTime = t;
      }), timeMs);
      const framePath = path.join(framesDir, `frame-${String(i).padStart(5, '0')}.png`);
      // eslint-disable-next-line no-await-in-loop
      await page.screenshot({ path: framePath });
      if (i % 60 === 0) console.log(`captured frame ${i + 1}/${frameCount}`);
    }
  } finally {
    await browser.close();
  }
}

async function main() {
  const playwright = requirePlaywright();
  const framesDir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-idle-bg-'));
  try {
    console.log(`Capturing ${DURATION_SECONDS * FPS} frames at ${WIDTH}x${HEIGHT}...`);
    await captureFrames(playwright, framesDir);

    await fs.mkdir(path.dirname(OUT_PATH), { recursive: true });
    console.log('Encoding with ffmpeg...');
    await run('ffmpeg', [
      '-y',
      '-framerate',
      String(FPS),
      '-i',
      path.join(framesDir, 'frame-%05d.png'),
      '-frames:v',
      String(DURATION_SECONDS * FPS),
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      OUT_PATH,
    ]);
    console.log(`Wrote ${OUT_PATH}`);
  } finally {
    await fs.rm(framesDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
