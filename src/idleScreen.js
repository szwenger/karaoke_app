const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const QRCode = require('qrcode');
const { buildWifiQrPayload } = require('./hostInfo');

// Generated once per boot (see src/server.js) and loaded into mpv itself
// whenever nothing's playing (see src/playbackOrchestrator.js's
// #refreshIdleScreen) — this is what replaced the old separate
// public/host.html browser window: one fewer OS window on the TV side,
// mpv shows the join screen itself and swaps to the real song the moment
// something's queued, using the exact same loadfile mechanism.
const IDLE_SCREEN_DIR = path.join(__dirname, '..', '.cache', 'idle');
const IDLE_SCREEN_PATH = path.join(IDLE_SCREEN_DIR, 'idle.mp4');
const IDLE_DURATION_SECONDS = 20;
const WIDTH = 1920;
const HEIGHT = 1080;

// Roughly public/host.css's --accent/--ok/--danger, as plain RGB triples
// (geq's r=/g=/b= expressions want constants, not CSS var lookups).
const BLOB_COLORS = [
  { r: 124, g: 92, b: 255 }, // accent (purple/blue)
  { r: 61, g: 220, b: 151 }, // ok (green)
  { r: 255, g: 92, b: 124 }, // danger (red/pink)
];
const BLOB_SIZE = 700;
const BLOB_BLUR_SIGMA = 40; // approximates host.css's blur(60px) at this resolution
// Deliberately different periods per blob (echoing host.css's staggered
// animation-delay) so the drift doesn't look mechanically synced.
const BLOB_PERIODS_SECONDS = [20, 24, 28];
const BG_COLOR = '0x14161c'; // dark theme background, see public/styles.css --bg

// "Half volume of the default, background filler not an attention-catcher"
// (explicit user request) — one named constant, not a magic number buried in
// a filter string. A simple, gentle C-major-ish triad, low-passed and given
// a slow amplitude wobble so it doesn't sit there as a flat, static drone.
const AMBIENT_VOLUME = 0.5;
const AMBIENT_TONES_HZ = [130.81, 164.81, 196.0]; // C3, E3, G3

// execFile (unlike exec) never spawns a shell, so this only has to satisfy
// ffmpeg's own filtergraph quoting rules, not a shell's — each drawtext value
// below is wrapped in text='...', so a literal backslash needs doubling and a
// literal single quote needs the standard "close it, insert an escaped quote,
// reopen it" trick ('\'') rather than a plain backslash-escape (which ffmpeg's
// parser doesn't treat specially inside single quotes).
function escapeDrawtext(text) {
  return String(text).replace(/\\/g, '\\\\').replace(/'/g, "'\\''");
}

function runFfmpeg(args, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve) => {
    execFile('ffmpeg', args, { timeout: timeoutMs }, (err) => resolve(!err));
  });
}

// One soft, blurred, transparent circle PNG per accent color — generated as
// a static image (not part of the big compose command) so the compositing
// pass only has to worry about *positioning* it, not generating it.
function buildBlobArgs({ r, g, b }, outPath) {
  const alphaExpr = `255*max(0,1-hypot(X-${BLOB_SIZE / 2},Y-${BLOB_SIZE / 2})/${BLOB_SIZE / 2})`;
  const vf = `format=rgba,geq=r=${r}:g=${g}:b=${b}:a='${alphaExpr}',gblur=sigma=${BLOB_BLUR_SIGMA}`;
  return ['-y', '-f', 'lavfi', '-i', `color=c=black:s=${BLOB_SIZE}x${BLOB_SIZE}`, '-frames:v', '1', '-vf', vf, outPath];
}

async function generateBlobs(tmpDir, { runner = runFfmpeg } = {}) {
  const paths = [];
  for (const color of BLOB_COLORS) {
    const outPath = path.join(tmpDir, `blob-${paths.length}.png`);
    const ok = await runner(buildBlobArgs(color, outPath));
    if (!ok) return null;
    paths.push(outPath);
  }
  return paths;
}

async function generateQrPngs({ url, ssid, password }, tmpDir) {
  const appQrPath = url ? path.join(tmpDir, 'qr-app.png') : null;
  if (appQrPath) await QRCode.toFile(appQrPath, url, { width: 480, margin: 1 });

  const wifiQrPath = ssid && password ? path.join(tmpDir, 'qr-wifi.png') : null;
  if (wifiQrPath) await QRCode.toFile(wifiQrPath, buildWifiQrPayload(ssid, password), { width: 480, margin: 1 });

  return { appQrPath, wifiQrPath };
}

// Builds the full ffmpeg argv for the compose pass: dark background + 3
// drifting blurred blobs (mirrors public/host.css's idle-drift animation,
// not a generic gradient — see plan.md) + QR code(s) + optional text labels
// + a soft ambient audio bed, all muxed into one looping mp4. `fontPath`
// null skips drawtext entirely (see platform.getSystemFontPath()).
function buildComposeArgs({ blobPaths, appQrPath, wifiQrPath, fontPath, ssid, outPath, drawText = true }) {
  const inputs = ['-f', 'lavfi', '-i', `color=c=${BG_COLOR}:s=${WIDTH}x${HEIGHT}:d=${IDLE_DURATION_SECONDS}:r=30`];
  blobPaths.forEach((p) => inputs.push('-loop', '1', '-t', String(IDLE_DURATION_SECONDS), '-i', p));
  const qrPaths = [appQrPath, wifiQrPath].filter(Boolean);
  qrPaths.forEach((p) => inputs.push('-loop', '1', '-t', String(IDLE_DURATION_SECONDS), '-i', p));
  AMBIENT_TONES_HZ.forEach((hz) => inputs.push('-f', 'lavfi', '-i', `sine=frequency=${hz}:duration=${IDLE_DURATION_SECONDS}`));

  const blobFilters = [];
  let lastLabel = '0:v';
  blobPaths.forEach((_, i) => {
    const period = BLOB_PERIODS_SECONDS[i % BLOB_PERIODS_SECONDS.length];
    const phase = (i * 2 * Math.PI) / 3;
    const x = `(main_w-overlay_w)/2 + 260*sin(2*PI*t/${period}+${phase})`;
    const y = `(main_h-overlay_h)/2 + 200*cos(2*PI*t/${period + 3}+${phase})`;
    const nextLabel = `bg${i}`;
    blobFilters.push(`[${lastLabel}][${i + 1}:v]overlay=x='${x}':y='${y}':eval=frame[${nextLabel}]`);
    lastLabel = nextLabel;
  });

  const qrInputBase = 1 + blobPaths.length; // first QR input index in ffmpeg's -i order
  const qrFilters = [];
  if (appQrPath) {
    const x = wifiQrPath ? 'main_w/2+40' : '(main_w-overlay_w)/2';
    qrFilters.push(`[${lastLabel}][${qrInputBase}:v]overlay=x='${x}':y='main_h-560'[qr0]`);
    lastLabel = 'qr0';
  }
  if (wifiQrPath) {
    const x = 'main_w/2-overlay_w-40';
    qrFilters.push(`[${lastLabel}][${qrInputBase + 1}:v]overlay=x='${x}':y='main_h-560'[qr1]`);
    lastLabel = 'qr1';
  }

  const textFilters = [];
  if (drawText && fontPath) {
    // Plain text, no emoji: ffmpeg's drawtext renders through a single
    // monochrome system font (no color-emoji fallback), so the mic emoji
    // that looks fine in host.css's title would likely render as a tofu box
    // here instead.
    const labels = [`text='${escapeDrawtext('Karaoke Queue')}':fontsize=72:fontcolor=white:x=(w-text_w)/2:y=120`];
    // Labels sit just above the QR row (which starts at main_h-560, see the
    // overlay y below), not below/across it — verified against an actual
    // rendered frame, an earlier version placed these mid-QR and unreadable.
    // Each QR box is 480 wide with a 40px gap either side of center; centering
    // math below is in terms of that box's actual midpoint, not a guessed one.
    if (wifiQrPath) {
      labels.push(
        `text='${escapeDrawtext('Scan to join')}':fontsize=32:fontcolor=white:x=main_w/2+280-text_w/2:y=main_h-620`,
      );
      labels.push(
        `text='${escapeDrawtext(`Join WiFi "${ssid}"`)}':fontsize=32:fontcolor=white:x=main_w/2-280-text_w/2:y=main_h-620`,
      );
    } else if (appQrPath) {
      labels.push(`text='${escapeDrawtext('Scan to join')}':fontsize=32:fontcolor=white:x=(w-text_w)/2:y=main_h-620`);
    }
    labels.forEach((label, i) => {
      const nextLabel = i === labels.length - 1 ? 'vout' : `txt${i}`;
      // Confirmed by actually running ffmpeg (not assumed from docs): a
      // Windows path's drive-letter colon breaks the filtergraph parser
      // even when the whole fontfile value is single-quoted — quoting alone
      // isn't enough, the colon inside the quotes still needs its own
      // backslash escape on top of that.
      const escapedFontPath = fontPath.replace(/\\/g, '/').replace(/:/g, '\\:');
      textFilters.push(`[${lastLabel}]drawtext=fontfile='${escapedFontPath}':${label}[${nextLabel}]`);
      lastLabel = nextLabel;
    });
  } else {
    textFilters.push(`[${lastLabel}]null[vout]`);
  }

  const audioBase = qrInputBase + qrPaths.length;
  const audioInputs = AMBIENT_TONES_HZ.map((_, i) => `[${audioBase + i}:a]`).join('');
  const audioFilter = `${audioInputs}amix=inputs=${AMBIENT_TONES_HZ.length}:duration=first,lowpass=f=900,tremolo=f=0.15:d=0.4,volume=${AMBIENT_VOLUME}[aout]`;

  const filterComplex = [...blobFilters, ...qrFilters, ...textFilters, audioFilter].join(';');

  return [
    '-y',
    ...inputs,
    '-filter_complex',
    filterComplex,
    '-map',
    '[vout]',
    '-map',
    '[aout]',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    '-c:a',
    'aac',
    '-t',
    String(IDLE_DURATION_SECONDS),
    outPath,
  ];
}

// Never throws — resolves the built asset's path on success, or null on any
// failure (ffmpeg missing, a bad filter graph, etc.), same convention as
// src/thumbnails.js/src/songIndex.js. Falls back progressively: no text
// labels, then a single static frame with no audio, before giving up
// entirely (mpv is left on its existing blank --idle=yes screen, today's
// status quo — never crashes the server over a cosmetic feature).
async function buildIdleScreen({ url, ssid, password }, platform, outPath = IDLE_SCREEN_PATH, { runner = runFfmpeg } = {}) {
  const outDir = path.dirname(outPath);
  await fs.mkdir(outDir, { recursive: true });

  const blobPaths = await generateBlobs(outDir, { runner });
  if (!blobPaths) return null;

  const { appQrPath, wifiQrPath } = await generateQrPngs({ url, ssid, password }, outDir);
  if (!appQrPath && !wifiQrPath) return null; // nothing to show at all

  let fontPath = null;
  try {
    fontPath = platform.getSystemFontPath();
  } catch {
    fontPath = null;
  }

  const attempt1 = buildComposeArgs({ blobPaths, appQrPath, wifiQrPath, fontPath, ssid, outPath, drawText: true });
  if (await runner(attempt1)) return outPath;

  const attempt2 = buildComposeArgs({ blobPaths, appQrPath, wifiQrPath, fontPath: null, ssid, outPath, drawText: false });
  if (await runner(attempt2)) return outPath;

  // Last resort: a single static frame, no audio, no blobs/text — just the
  // QR code(s) on the dark background, so scanning still works even if
  // every fancier attempt failed.
  const staticArgs = [
    '-y',
    '-f',
    'lavfi',
    '-i',
    `color=c=${BG_COLOR}:s=${WIDTH}x${HEIGHT}`,
    '-i',
    appQrPath || wifiQrPath,
    '-filter_complex',
    `[0:v][1:v]overlay=x='(main_w-overlay_w)/2':y='(main_h-overlay_h)/2'[vout]`,
    '-map',
    '[vout]',
    '-frames:v',
    '1',
    outPath.replace(/\.mp4$/, '.png'),
  ];
  if (await runner(staticArgs)) return outPath.replace(/\.mp4$/, '.png');

  return null;
}

module.exports = {
  IDLE_SCREEN_PATH,
  IDLE_DURATION_SECONDS,
  AMBIENT_VOLUME,
  buildBlobArgs,
  buildComposeArgs,
  buildIdleScreen,
  escapeDrawtext,
};
