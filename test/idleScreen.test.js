const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { buildIdleScreen, buildComposeArgs, escapeDrawtext, BACKGROUND_VIDEO_PATH } = require('../src/idleScreen');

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

const fakePlatform = { getSystemFontPath: () => 'C:\\Windows\\Fonts\\arial.ttf' };
const noFontPlatform = { getSystemFontPath: () => null };

test('escapeDrawtext escapes backslashes and single quotes for ffmpeg drawtext', () => {
  assert.equal(escapeDrawtext('back\\slash'), 'back\\\\slash');
  assert.equal(escapeDrawtext("it's"), "it'\\''s");
  assert.equal(escapeDrawtext('PlainText'), 'PlainText');
});

test('buildComposeArgs includes drawtext with fontfile when a font path is given', () => {
  const args = buildComposeArgs({
    backgroundVideoPath: 'bg.mp4',
    appQrPath: 'qr-app.png',
    wifiQrPath: null,
    fontPath: 'C:/Windows/Fonts/arial.ttf',
    ssid: null,
    outPath: 'out.mp4',
    drawText: true,
  });
  const filterComplex = args[args.indexOf('-filter_complex') + 1];
  assert.match(filterComplex, /drawtext/);
  assert.match(filterComplex, /fontfile='C\\:\/Windows\/Fonts\/arial\.ttf'/);
  assert.match(filterComplex, /Scan to join/);
  assert.ok(args.includes('bg.mp4'));
});

test('buildComposeArgs omits drawtext entirely when drawText is false or fontPath is null', () => {
  const args = buildComposeArgs({
    backgroundVideoPath: 'bg.mp4',
    appQrPath: 'qr-app.png',
    wifiQrPath: null,
    fontPath: null,
    ssid: null,
    outPath: 'out.mp4',
    drawText: true,
  });
  const filterComplex = args[args.indexOf('-filter_complex') + 1];
  assert.doesNotMatch(filterComplex, /drawtext/);
});

test('buildComposeArgs overlays both QR codes side by side when a WiFi QR is present', () => {
  const args = buildComposeArgs({
    backgroundVideoPath: 'bg.mp4',
    appQrPath: 'qr-app.png',
    wifiQrPath: 'qr-wifi.png',
    fontPath: null,
    ssid: 'MyHotspot',
    outPath: 'out.mp4',
    drawText: false,
  });
  const filterComplex = args[args.indexOf('-filter_complex') + 1];
  const overlayCount = (filterComplex.match(/overlay=/g) || []).length;
  assert.equal(overlayCount, 2);
  assert.ok(args.includes('qr-app.png'));
  assert.ok(args.includes('qr-wifi.png'));
});

test('buildComposeArgs defaults to the committed BACKGROUND_VIDEO_PATH asset', () => {
  const args = buildComposeArgs({
    appQrPath: 'qr-app.png',
    wifiQrPath: null,
    fontPath: null,
    ssid: null,
    outPath: 'out.mp4',
    drawText: false,
  });
  assert.ok(args.includes(BACKGROUND_VIDEO_PATH));
});

test('buildIdleScreen returns the output path when every ffmpeg call succeeds', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-idle-'));
  try {
    const outPath = path.join(dir, 'idle.mp4');
    const runner = fakeRunnerAlwaysOk();
    const result = await buildIdleScreen(
      { url: 'http://192.168.1.5:3000', ssid: 'MyHotspot', password: 'hunter2' },
      fakePlatform,
      outPath,
      { runner },
    );
    assert.equal(result, outPath);
    assert.ok(runner.calls.length >= 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('buildIdleScreen falls back to a no-drawtext attempt if the first compose pass fails', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-idle-'));
  try {
    const outPath = path.join(dir, 'idle.mp4');
    let composeAttempts = 0;
    const runner = async (args) => {
      // Only the two real video+audio compose attempts pass -c:a — the final
      // static-image fallback (and blob/QR generation) don't, so this is the
      // one reliable way to tell them apart.
      const isCompose = args.includes('-filter_complex') && args.includes('-c:a');
      if (isCompose) {
        composeAttempts += 1;
        return composeAttempts > 1; // fail the first compose attempt, succeed the retry
      }
      return true; // blob/qr generation always succeeds
    };
    const result = await buildIdleScreen({ url: 'http://192.168.1.5:3000' }, fakePlatform, outPath, { runner });
    assert.equal(result, outPath);
    assert.equal(composeAttempts, 2, 'should retry once without drawtext after the first attempt fails');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('buildIdleScreen falls back to a static single-frame image if every video attempt fails', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-idle-'));
  try {
    const outPath = path.join(dir, 'idle.mp4');
    const runner = async (args) => {
      // Only the two real video+audio compose attempts pass -c:a — the final
      // static-image fallback (and blob/QR generation) don't, so this is the
      // one reliable way to tell them apart.
      const isCompose = args.includes('-filter_complex') && args.includes('-c:a');
      if (isCompose) return false; // both video compose attempts fail
      return true; // blob/qr generation and the final static-image fallback succeed
    };
    const result = await buildIdleScreen({ url: 'http://192.168.1.5:3000' }, fakePlatform, outPath, { runner });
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
    const result = await buildIdleScreen({ url: 'http://192.168.1.5:3000' }, fakePlatform, outPath, { runner });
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
    const result = await buildIdleScreen({ url: null }, noFontPlatform, outPath, { runner });
    assert.equal(result, null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
