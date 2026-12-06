const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const QRCode = require('qrcode');
const { buildWifiQrPayload } = require('./hostInfo');
const { renderQrCardBuffer } = require('./qrCard');
const { paths } = require('./paths');

// Generated once per boot (see src/server.js) and loaded into mpv itself
// whenever nothing's playing (see src/playbackOrchestrator.js's
// #refreshIdleScreen) — this is what replaced the old separate
// public/host.html browser window: one fewer OS window on the TV side,
// mpv shows the join screen itself and swaps to the real song the moment
// something's queued, using the exact same loadfile mechanism.
const IDLE_SCREEN_DIR = path.join(paths.cacheDir, 'idle');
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

// A reserved right-hand column for the QR code(s), kept clear of the live
// "up next" overlay panel (see idleOverlayTemplates.js, which anchors its
// panel to the left at x<=780) by a wide margin — found necessary after a
// real composited screenshot showed the panel's headline text literally
// overlapping the old bottom-center QR row's caption text (see CLAUDE.md's
// idle-screen entry for the before/after). Two independently-authored
// coordinate systems (this file's ffmpeg filtergraph, the overlay's CSS)
// can't negotiate space with each other at runtime, so both now derive their
// numbers from the one function below instead of two sets of hand-tuned
// pixel offsets "kept in sync by eye."
const QR_COLUMN_X = 1280;
const QR_COLUMN_WIDTH = 560;
const QR_SIZE_SINGLE = 420; // only one of app/WiFi QR present — the common case

// Dual-QR case (both app + WiFi configured): opposite bottom corners, not
// stacked in the right column — a real phone camera framing one code often
// caught the other in the same shot when they sat 40px apart (see
// docs/feedback.md 2.4.2). Bottom-left DOES sit in the same x-range as the
// "up next" text panel (idleOverlayTemplates.js, x:96-796) — the exact
// collision this file's right-hand column was originally built to avoid
// (see the QR_COLUMN_X comment below) — so idleOverlayTemplates.js caps the
// panel's own height (`.panel{max-height}`) to whatever's clear above the
// app QR's caption, computed from this same layout, rather than trusting
// the panel to just stay short.
const QR_SIZE_DUAL = 400;
const QR_BOTTOM_MARGIN = 64; // gap from the card's outer edge to the screen edge
const QR_SIDE_MARGIN = 96; // matches the panel's own left margin / the pill's right margin
// A soft, flat rounded card behind each QR (see src/qrCard.js) — replaced a
// bare QR PNG blitted straight onto the video, which read as "generic," per
// explicit feedback. Off-white to match the overlay panel's own `--text`
// tone (idleOverlayTemplates.js's COLORS.text) so the two independently
// rendered layers still read as one consistent design language.
const QR_CARD_PADDING = 28;
const QR_CARD_RADIUS = 32;
const QR_CARD_COLOR = [244, 242, 250];
// The QR's own modules: a dark near-black rather than pure #000 (a small,
// zero-risk tonal tweak — still very high contrast against the white card,
// so scan reliability is unaffected) so it doesn't look like a plain
// off-the-shelf generator output next to the rest of this app's palette.
const QR_DARK_COLOR = '#20222b';
const QR_LIGHT_COLOR = '#ffffff'; // kept pure white — the card behind it, not the QR itself, carries the tint

// Single source of truth for where each QR code (and its card) actually
// goes, in this module's fixed 1920x1080 compose canvas — consumed here (to
// place the real QR/card images in the ffmpeg filtergraph) and by
// idleOverlayTemplates.js (to place this file's caption labels above each
// card, now rendered in the overlay instead of baked via drawtext — see
// that file's own comment on why). Returns `{ size, padding, app?: {x,y},
// wifi?: {x,y} }` — `app`/`wifi` give the QR's own (not the card's) top-left
// position; the card sits `padding` px further out on every side.
function computeQrLayout({ hasAppQr, hasWifiQr }) {
  const cardSize = (size) => size + QR_CARD_PADDING * 2;
  const centerX = (size) => QR_COLUMN_X + Math.round((QR_COLUMN_WIDTH - cardSize(size)) / 2) + QR_CARD_PADDING;
  if (hasAppQr && hasWifiQr) {
    const size = QR_SIZE_DUAL;
    const y = HEIGHT - QR_BOTTOM_MARGIN - cardSize(size) + QR_CARD_PADDING;
    const appX = QR_SIDE_MARGIN + QR_CARD_PADDING;
    const wifiX = WIDTH - QR_SIDE_MARGIN - cardSize(size) + QR_CARD_PADDING;
    return { size, padding: QR_CARD_PADDING, app: { x: appX, y }, wifi: { x: wifiX, y } };
  }
  const size = QR_SIZE_SINGLE;
  const x = centerX(size);
  const y = Math.round((HEIGHT - cardSize(size)) / 2) + QR_CARD_PADDING;
  if (hasWifiQr) return { size, padding: QR_CARD_PADDING, wifi: { x, y } };
  return { size, padding: QR_CARD_PADDING, app: { x, y } };
}

function runFfmpeg(args, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve) => {
    execFile('ffmpeg', args, { timeout: timeoutMs }, (err) => resolve(!err));
  });
}

// QR PNGs are generated at their final on-screen pixel size (via `size`,
// itself from computeQrLayout above) rather than a fixed size ffmpeg then
// has to scale — scaling a 1-bit-per-module QR bitmap with a generic image
// filter is exactly the kind of thing that quietly softens fine detail, and
// there's no reason to pay that cost when qrcode can just render the right
// size in the first place. Each QR also gets its own card PNG (see
// src/qrCard.js), sized `size + 2*padding`, generated via plain pixel math —
// no headless browser involved, so this stays exactly as dependency-free as
// the QR generation itself.
async function generateQrPngs({ url, ssid, password, size, padding }, tmpDir) {
  const cardBuffer = renderQrCardBuffer({ size: size + padding * 2, radius: QR_CARD_RADIUS, color: QR_CARD_COLOR });

  const appQrPath = url ? path.join(tmpDir, 'qr-app.png') : null;
  const appCardPath = appQrPath ? path.join(tmpDir, 'qr-app-card.png') : null;
  if (appQrPath) {
    await QRCode.toFile(appQrPath, url, { width: size, margin: 1, color: { dark: QR_DARK_COLOR, light: QR_LIGHT_COLOR } });
    await fs.writeFile(appCardPath, cardBuffer);
  }

  const wifiQrPath = ssid && password ? path.join(tmpDir, 'qr-wifi.png') : null;
  const wifiCardPath = wifiQrPath ? path.join(tmpDir, 'qr-wifi-card.png') : null;
  if (wifiQrPath) {
    await QRCode.toFile(wifiQrPath, buildWifiQrPayload(ssid, password), { width: size, margin: 1, color: { dark: QR_DARK_COLOR, light: QR_LIGHT_COLOR } });
    await fs.writeFile(wifiCardPath, cardBuffer);
  }

  return { appQrPath, appCardPath, wifiQrPath, wifiCardPath };
}

// Builds the full ffmpeg argv for the compose pass: the pre-baked
// BACKGROUND_VIDEO_PATH (see its own comment above) + QR code(s) + a soft
// ambient audio bed, muxed into one looping mp4. No text/drawtext here at
// all anymore — see this file's top comment and CLAUDE.md's idle-screen
// entry: title/caption text moved to the live HTML overlay
// (idleOverlayTemplates.js) so there's exactly one renderer, and one font
// family, responsible for every piece of text on screen, instead of two
// independently-tuned ones that could (and did) end up mismatched and
// overlapping.
function buildComposeArgs({ backgroundVideoPath = BACKGROUND_VIDEO_PATH, appQrPath, appCardPath, wifiQrPath, wifiCardPath, outPath }) {
  // The background asset's own duration already equals IDLE_DURATION_SECONDS
  // exactly (see scripts/bake-idle-background.js), so no -stream_loop is
  // needed here — the compose output's own `-t` below matches it 1:1.
  const inputs = ['-i', backgroundVideoPath];
  // Each QR's card is composited immediately before (i.e. underneath) that
  // QR itself — order here just has to match the overlay filter chain below,
  // which always draws a card then its QR on top of it.
  const imagePaths = [appCardPath, appQrPath, wifiCardPath, wifiQrPath].filter(Boolean);
  imagePaths.forEach((p) => inputs.push('-i', p));
  AMBIENT_TONES_HZ.forEach((hz) => inputs.push('-f', 'lavfi', '-i', `sine=frequency=${hz}:duration=${IDLE_DURATION_SECONDS}`));

  const layout = computeQrLayout({ hasAppQr: !!appQrPath, hasWifiQr: !!wifiQrPath });
  let lastLabel = '0:v';
  const imageInputBase = 1; // first card/QR input index in ffmpeg's -i order (background video is input 0)
  const filters = [];
  let idx = 0;
  const addOverlay = (x, y) => {
    const outLabel = `v${idx}`;
    filters.push(`[${lastLabel}][${imageInputBase + idx}:v]overlay=x=${x}:y=${y}[${outLabel}]`);
    lastLabel = outLabel;
    idx += 1;
  };
  if (appQrPath) {
    const { x, y } = layout.app;
    addOverlay(x - layout.padding, y - layout.padding); // card, offset out from the QR by its own padding
    addOverlay(x, y); // QR itself, centered on the card
  }
  if (wifiQrPath) {
    const { x, y } = layout.wifi;
    addOverlay(x - layout.padding, y - layout.padding);
    addOverlay(x, y);
  }
  filters.push(`[${lastLabel}]null[vout]`); // always end on a stable [vout] label, 0/1/2 QRs alike

  const audioBase = imageInputBase + imagePaths.length;
  const audioInputs = AMBIENT_TONES_HZ.map((_, i) => `[${audioBase + i}:a]`).join('');
  const audioFilter = `${audioInputs}amix=inputs=${AMBIENT_TONES_HZ.length}:duration=first,lowpass=f=900,tremolo=f=0.15:d=0.4,volume=${AMBIENT_VOLUME}[aout]`;

  const filterComplex = [...filters, audioFilter].join(';');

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
// src/thumbnails.js/src/songIndex.js. Falls back to a single static frame
// with no audio if the full video compose fails, before giving up entirely
// (mpv is left on its existing blank --idle=yes screen, today's status quo —
// never crashes the server over a cosmetic feature).
async function buildIdleScreen({ url, ssid, password }, outPath = IDLE_SCREEN_PATH, { runner = runFfmpeg } = {}) {
  const outDir = path.dirname(outPath);
  await fs.mkdir(outDir, { recursive: true });

  const hasAppQr = !!url;
  const hasWifiQr = !!(ssid && password);
  if (!hasAppQr && !hasWifiQr) return null; // nothing to show at all

  const layout = computeQrLayout({ hasAppQr, hasWifiQr });
  const { appQrPath, appCardPath, wifiQrPath, wifiCardPath } = await generateQrPngs(
    { url, ssid, password, size: layout.size, padding: layout.padding },
    outDir,
  );

  const attempt = buildComposeArgs({ appQrPath, appCardPath, wifiQrPath, wifiCardPath, outPath });
  if (await runner(attempt)) return outPath;
  // Fedora's ffmpeg-free ships without libx264; libopenh264 is its H.264
  // encoder, and needs an explicit bitrate to look right at 1080p.
  const openH264Attempt = attempt.flatMap((arg) => (arg === 'libx264' ? ['libopenh264', '-b:v', '6M'] : [arg]));
  if (await runner(openH264Attempt)) return outPath;

  // Last resort: a single static frame, no audio, no blobs — just the QR
  // code(s) on the dark background, so scanning still works even if the
  // fancier video compose failed for some reason.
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
  WIDTH,
  HEIGHT,
  QR_COLUMN_X,
  QR_COLUMN_WIDTH,
  computeQrLayout,
  buildComposeArgs,
  buildIdleScreen,
};
