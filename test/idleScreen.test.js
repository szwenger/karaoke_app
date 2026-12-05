const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { buildIdleScreen, buildComposeArgs, computeQrLayout, BACKGROUND_VIDEO_PATH, QR_COLUMN_X, QR_COLUMN_WIDTH, WIDTH, HEIGHT } = require('../src/idleScreen');

// `runner` is injected everywhere below (same pattern as thumbnails.js's injectable
// `extract`/songIndex.js's injectable `probe`) so none of this depends on a real ffmpeg
// binary being installed — it just needs to produce a plausible file at the requested
// output path so buildIdleScreen's own fs checks (implicit via its return value) pass.
function fakeRunnerAlwaysOk() {
  const calls = [];
  const runner = async (args) => {
    calls.push(args);
    return true;
  };
  runner.calls = calls;
  return runner;
}

test('computeQrLayout centers a single QR (plus its card padding) within the reserved right-hand column', () => {
  const layout = computeQrLayout({ hasAppQr: true, hasWifiQr: false });
  assert.ok(layout.app);
  assert.equal(layout.wifi, undefined);
  const cardLeft = layout.app.x - layout.padding;
  const cardRight = layout.app.x + layout.size + layout.padding;
  assert.ok(cardLeft >= QR_COLUMN_X && cardRight <= QR_COLUMN_X + QR_COLUMN_WIDTH);
});

test('computeQrLayout places both QR cards at opposite bottom corners, non-overlapping, when both are present', () => {
  const layout = computeQrLayout({ hasAppQr: true, hasWifiQr: true });
  assert.ok(layout.app);
  assert.ok(layout.wifi);
  const appCardLeft = layout.app.x - layout.padding;
  const appCardRight = layout.app.x + layout.size + layout.padding;
  const wifiCardLeft = layout.wifi.x - layout.padding;
  const wifiCardRight = layout.wifi.x + layout.size + layout.padding;
  assert.ok(appCardRight <= wifiCardLeft, 'the app (left) QR card must not overlap the WiFi (right) QR card');
  assert.ok(appCardLeft >= 0 && wifiCardRight <= WIDTH, 'both cards must stay within the screen');
  const appCardBottom = layout.app.y + layout.size + layout.padding;
  const wifiCardBottom = layout.wifi.y + layout.size + layout.padding;
  assert.ok(appCardBottom <= HEIGHT && wifiCardBottom <= HEIGHT, 'both cards must stay above the screen bottom edge');
  assert.equal(layout.app.y, layout.wifi.y, 'both cards are bottom-aligned to each other');
});

test('buildComposeArgs overlays a card then the QR on top of it, at the computed layout position', () => {
  const args = buildComposeArgs({
    backgroundVideoPath: 'bg.mp4',
    appQrPath: 'qr-app.png',
    appCardPath: 'qr-app-card.png',
    wifiQrPath: null,
    wifiCardPath: null,
    outPath: 'out.mp4',
  });
  const filterComplex = args[args.indexOf('-filter_complex') + 1];
  const layout = computeQrLayout({ hasAppQr: true, hasWifiQr: false });
  assert.match(filterComplex, new RegExp(`overlay=x=${layout.app.x - layout.padding}:y=${layout.app.y - layout.padding}`));
  assert.match(filterComplex, new RegExp(`overlay=x=${layout.app.x}:y=${layout.app.y}`));
  assert.ok(args.includes('bg.mp4'));
  assert.ok(args.includes('qr-app.png'));
  assert.ok(args.includes('qr-app-card.png'));
  assert.doesNotMatch(filterComplex, /drawtext/);
});

test('buildComposeArgs overlays both QR codes and both cards when a WiFi QR is present', () => {
  const args = buildComposeArgs({
    backgroundVideoPath: 'bg.mp4',
    appQrPath: 'qr-app.png',
    appCardPath: 'qr-app-card.png',
    wifiQrPath: 'qr-wifi.png',
    wifiCardPath: 'qr-wifi-card.png',
    outPath: 'out.mp4',
  });
  const filterComplex = args[args.indexOf('-filter_complex') + 1];
  const overlayCount = (filterComplex.match(/overlay=/g) || []).length;
  assert.equal(overlayCount, 4); // 2 cards + 2 QRs
  assert.ok(args.includes('qr-app.png'));
  assert.ok(args.includes('qr-app-card.png'));
  assert.ok(args.includes('qr-wifi.png'));
  assert.ok(args.includes('qr-wifi-card.png'));
});

test('buildComposeArgs defaults to the committed BACKGROUND_VIDEO_PATH asset', () => {
  const args = buildComposeArgs({ appQrPath: 'qr-app.png', appCardPath: 'qr-app-card.png', wifiQrPath: null, wifiCardPath: null, outPath: 'out.mp4' });
  assert.ok(args.includes(BACKGROUND_VIDEO_PATH));
});

test('buildIdleScreen returns the output path when the ffmpeg call succeeds', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-idle-'));
  try {
    const outPath = path.join(dir, 'idle.mp4');
    const runner = fakeRunnerAlwaysOk();
    const result = await buildIdleScreen({ url: 'http://192.168.1.5:3000', ssid: 'MyHotspot', password: 'hunter2' }, outPath, { runner });
    assert.equal(result, outPath);
    assert.ok(runner.calls.length >= 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('buildIdleScreen falls back to a static single-frame image if the video compose fails', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-idle-'));
  try {
    const outPath = path.join(dir, 'idle.mp4');
    const runner = async (args) => {
      // The real video+audio compose pass passes -c:a; the QR/card-generation
      // step and the final static-image fallback don't — this is the one
      // reliable way to tell them apart.
      const isCompose = args.includes('-filter_complex') && args.includes('-c:a');
      return !isCompose; // fail the video compose, succeed everything else
    };
    const result = await buildIdleScreen({ url: 'http://192.168.1.5:3000' }, outPath, { runner });
    assert.equal(result, outPath.replace(/\.mp4$/, '.png'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('buildIdleScreen resolves null without throwing when nothing succeeds', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-idle-'));
  try {
    const outPath = path.join(dir, 'idle.mp4');
    const runner = async () => false;
    const result = await buildIdleScreen({ url: 'http://192.168.1.5:3000' }, outPath, { runner });
    assert.equal(result, null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('buildIdleScreen resolves null when there is nothing to show at all (no URL, no WiFi)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-idle-'));
  try {
    const outPath = path.join(dir, 'idle.mp4');
    const runner = fakeRunnerAlwaysOk();
    const result = await buildIdleScreen({ url: null }, outPath, { runner });
    assert.equal(result, null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('buildIdleScreen retries the video with libopenh264 when ffmpeg has no libx264 (Fedora ffmpeg-free)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-idle-'));
  try {
    const outPath = path.join(dir, 'idle.mp4');
    const encoders = [];
    const runner = async (args) => {
      if (!args.includes('-c:v')) return true;
      encoders.push(args[args.indexOf('-c:v') + 1]);
      return !args.includes('libx264');
    };
    const result = await buildIdleScreen({ url: 'http://192.168.1.5:3000', ssid: 'Net', password: 'pw' }, outPath, { runner });
    assert.equal(result, outPath);
    assert.deepEqual(encoders, ['libx264', 'libopenh264']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('buildIdleScreen builds the looping video with the ffmpeg installed on this machine', async (t) => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
  } catch {
    t.skip('ffmpeg not installed');
    return;
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-idle-'));
  try {
    const outPath = path.join(dir, 'idle.mp4');
    const result = await buildIdleScreen({ url: 'http://192.168.1.5:3000', ssid: 'Net', password: 'pw' }, outPath);
    assert.equal(result, outPath);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
