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
// Must match scripts/bake-idle-background.js's DURATION_SECONDS — the
// background asset's own animation loop is exactly this long, so the final
// composited file has to be the same length to stay seamless when mpv loops
// it (see src/playbackOrchestrator.js's loop-file=inf).
const IDLE_DURATION_SECONDS = 22;
const WIDTH = 1920;
const HEIGHT = 1080;

// Real, pre-rendered video of public/host.css's old .idle-blob/idle-drift
// animation — baked once via a headless browser (scripts/bake-idle-background.js,
// scripts/idle-background-source.html), committed like public/icons/*.png, not
// regenerated at boot. Replaced an earlier version of this file that
// approximated the same look with hand-written ffmpeg geq/gblur filters; see
// CLAUDE.md's idle-screen entry for why (real anti-aliased CSS blur/opacity/
// easing vs. a hand-rolled approximation of it).
const BACKGROUND_VIDEO_PATH = path.join(__dirname, '..', 'assets', 'idle-background.mp4');
const BG_COLOR = '0x111318'; // dark theme background, see public/styles.css --bg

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

async function generateQrPngs({ url, ssid, password }, tmpDir) {
  const appQrPath = url ? path.join(tmpDir, 'qr-app.png') : null;
  if (appQrPath) await QRCode.toFile(appQrPath, url, { width: 480, margin: 1 });

  const wifiQrPath = ssid && password ? path.join(tmpDir, 'qr-wifi.png') : null;
  if (wifiQrPath) await QRCode.toFile(wifiQrPath, buildWifiQrPayload(ssid, password), { width: 480, margin: 1 });

  return { appQrPath, wifiQrPath };
}

// Builds the full ffmpeg argv for the compose pass: the pre-baked
// BACKGROUND_VIDEO_PATH (see its own comment above) + QR code(s) + optional
// text labels + a soft ambient audio bed, all muxed into one looping mp4.
// `fontPath` null skips drawtext entirely (see platform.getSystemFontPath()).
function buildComposeArgs({
  backgroundVideoPath = BACKGROUND_VIDEO_PATH,
  appQrPath,
  wifiQrPath,
  fontPath,
  ssid,
  outPath,
  drawText = true,
}) {
  // The background asset's own duration already equals IDLE_DURATION_SECONDS
  // exactly (see scripts/bake-idle-background.js), so no -stream_loop is
  // needed here — the compose output's own `-t` below matches it 1:1.
  const inputs = ['-i', backgroundVideoPath];
  const qrPaths = [appQrPath, wifiQrPath].filter(Boolean);
  qrPaths.forEach((p) => inputs.push('-loop', '1', '-t', String(IDLE_DURATION_SECONDS), '-i', p));
  AMBIENT_TONES_HZ.forEach((hz) => inputs.push('-f', 'lavfi', '-i', `sine=frequency=${hz}:duration=${IDLE_DURATION_SECONDS}`));

  let lastLabel = '0:v';
  const qrInputBase = 1; // first QR input index in ffmpeg's -i order (background video is input 0)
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

  const filterComplex = [...qrFilters, ...textFilters, audioFilter].join(';');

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

  const { appQrPath, wifiQrPath } = await generateQrPngs({ url, ssid, password }, outDir);
  if (!appQrPath && !wifiQrPath) return null; // nothing to show at all

  let fontPath = null;
  try {
    fontPath = platform.getSystemFontPath();
  } catch {
    fontPath = null;
  }

  const attempt1 = buildComposeArgs({ appQrPath, wifiQrPath, fontPath, ssid, outPath, drawText: true });
  if (await runner(attempt1)) return outPath;

  const attempt2 = buildComposeArgs({ appQrPath, wifiQrPath, fontPath: null, ssid, outPath, drawText: false });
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
  BACKGROUND_VIDEO_PATH,
  buildComposeArgs,
  buildIdleScreen,
  escapeDrawtext,
};
