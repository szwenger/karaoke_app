const path = require('node:path');
const QRCode = require('qrcode');
const { WIDTH, HEIGHT, computeQrLayout, QR_COLUMN_X } = require('./idleScreen');
const { buildWifiQrPayload } = require('./hostInfo');

// Real committed font files (see assets/fonts/), not a live Google Fonts
// fetch — this app is designed to run on an offline LAN hotspot with no
// internet, so pulling from fonts.googleapis.com at render time would
// silently degrade to a system-font fallback at a real (offline) party.
// Referenced as file:// URLs since the rendered page itself is loaded via
// file:// too (see src/idleOverlay.js) — same-origin, no CORS wrinkles.
const FONTS_DIR = path.join(__dirname, '..', 'assets', 'fonts');
function fontUrl(filename) {
  return 'file:///' + path.join(FONTS_DIR, filename).replace(/\\/g, '/');
}

const FONT_FACES = `
  @font-face { font-family: 'Unbounded'; src: url('${fontUrl('Unbounded.ttf')}'); font-weight: 200 900; }
  @font-face { font-family: 'Manrope'; src: url('${fontUrl('Manrope.ttf')}'); font-weight: 200 800; }
  @font-face { font-family: 'Space Mono'; src: url('${fontUrl('SpaceMono-Regular.ttf')}'); font-weight: 400; }
  @font-face { font-family: 'Space Mono'; src: url('${fontUrl('SpaceMono-Bold.ttf')}'); font-weight: 700; }
`;

// Same accent/ok/danger/bg tokens as public/styles.css's dark theme (see
// scripts/idle-background-source.html, which the baked background is
// rendered from) — kept in sync by eye, not shared code, since this is a
// separate render pipeline from the webapp's own CSS.
const COLORS = {
  accent: '#7c5cff',
  name: '#cfc4ff', // the accent, lightened: plain #7c5cff is too dark to read on the TV
  ok: '#3ddc84',
  text: '#f4f2fa',
  textDim: '#d0cddd', // at least 4.5 to 1 on the brightest part of the background video
};

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// The QR code image(s) themselves stay baked into the background video (see
// src/idleScreen.js) — that's the one guaranteed-critical path, unaffected
// by whether Chromium/Playwright is even available. This just draws the
// matching caption label(s) directly above them, using computeQrLayout()
// (the same function idleScreen.js's ffmpeg filtergraph uses to actually
// place the QR images) so the two can never drift apart the way a
// hand-copied pixel offset in each file eventually would. `qr` defaults to
// "one app QR, centered" — the common case, and what every existing caller
// that doesn't know about WiFi/dual-QR configuration already gets for free.
const CAPTION_GAP_ABOVE_CARD = 46; // vertical space a caption label needs above its card

function qrCaptionTop(pos, layout) {
  return pos.y - layout.padding - CAPTION_GAP_ABOVE_CARD;
}

function renderQrCaptions(qr = {}) {
  const { hasAppQr = true, hasWifiQr = false, ssid = null } = qr;
  const layout = computeQrLayout({ hasAppQr, hasWifiQr });
  const caption = (pos, text) => {
    const centerX = pos.x + layout.size / 2;
    return `<p class="qr-caption" style="left:${centerX}px; top:${qrCaptionTop(pos, layout)}px;">${text}</p>`;
  };
  const parts = [];
  if (layout.app) parts.push(caption(layout.app, 'Scan to join'));
  if (layout.wifi) parts.push(caption(layout.wifi, ssid ? `Join WiFi &ldquo;${escapeHtml(ssid)}&rdquo;` : 'Join WiFi'));
  return parts.join('');
}

// Dual-QR layout puts the app QR at bottom-LEFT (see computeQrLayout in
// idleScreen.js) — the same x-range as this panel (x:96-796). A long queue
// list previously had no bound and could grow tall enough to run into
// whatever sat below it (that's the exact bug that pushed QR codes into the
// right-hand column in the first place). Rather than guess a "safe" item
// count, cap the panel's own CSS height to whatever's actually clear above
// the app QR's caption, computed from the one shared layout function — a
// hard `overflow:hidden` backstop, not just a smaller list, so this can
// never visually collide even if a future font/copy change makes the panel
// taller than expected.
// ponytail: overflow:hidden silently clips extra queue rows instead of
// scrolling/paginating them — fine here, the panel already shows the most
// important row (next up) first; revisit if a real request wants every
// truncated row visible on the dual-QR corners layout specifically.
function panelHeightCapStyle(qr = {}) {
  const { hasAppQr = true, hasWifiQr = false } = qr;
  if (!(hasAppQr && hasWifiQr)) return '';
  const layout = computeQrLayout({ hasAppQr, hasWifiQr });
  const panelTop = 140; // must match .panel{top} below
  const gap = 24;
  const maxHeight = qrCaptionTop(layout.app, layout) - panelTop - gap;
  // The limits on name, title and artist keep "up next" inside that height.
  return `.panel{ max-height:${maxHeight}px; overflow:hidden; }
    .headline .who, .subline{ overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .headline .song{ display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden; }`;
}

// Caps the right-side "coming up" list (see renderRichOverlayHtml's
// `.side-panel`, added so the panel's own next-up headline no longer has to
// share space with the rest of the queue).
// It shares the QR column's own x-range in the single-QR layout (the QR sits
// low in it — see QR_COLUMN_X below), so unlike
// panelHeightCapStyle above (which only ever worries about a dual-QR's
// bottom-left corner), this list needs a height cap in EVERY qr
// configuration: whichever single QR is present sits right in this same
// column, and even in dual-QR mode the bottom-right WiFi QR is still in it.
function sideListHeightCapStyle(qr = {}) {
  const { hasAppQr = true, hasWifiQr = false } = qr;
  const layout = computeQrLayout({ hasAppQr, hasWifiQr });
  const obstruction = hasAppQr && hasWifiQr ? layout.wifi : layout.app || layout.wifi;
  const panelTop = 140; // must match .side-panel{top} below
  const gap = 24;
  const maxHeight = qrCaptionTop(obstruction, layout) - panelTop - gap;
  return `.side-panel{ max-height:${maxHeight}px; overflow:hidden; }`;
}

// Shared page skeleton: transparent body (composited over the real mpv
// background video, not a page background of its own — see
// src/idleOverlay.js's omitBackground:true screenshot). The panel occupies a
// generous left/upper region (x:96-780, y:140 down) that's now kept entirely
// clear of the QR column on the right (x>=1280, see src/idleScreen.js) — a
// real composited screenshot once showed the panel's own headline text
// overlapping the (then bottom-center) QR captions, which is what forced
// this reorganization.
function page(bodyHtml, extraStyle = '') {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>
  ${FONT_FACES}
  *{ box-sizing:border-box; }
  html,body{ margin:0; width:${WIDTH}px; height:${HEIGHT}px; background:transparent; }
  body{ font-family:'Manrope',sans-serif; overflow:hidden; }
  .panel{ position:absolute; left:96px; top:140px; max-width:700px; }
  .qr-caption{ position:absolute; margin:0; transform:translateX(-50%); font-family:'Manrope',sans-serif; font-weight:600; font-size:26px; color:${COLORS.text}; text-align:center; white-space:nowrap; }
  ${extraStyle}
</style></head><body>${bodyHtml}</body></html>`;
}

// "Rich" template: the fuller, party-vibe design — kept as originally
// conceived (see the "Up Next Overlay" artifact this was prototyped from),
// adapted to only claim what's actually real. `addedBy` is a real,
// already-wired Queue field (see src/queue.js's `add(songId, addedBy)`) but
// nothing in the frontend populates it yet (no guest-identity feature
// exists), so it's almost always null in
// practice today; this template shows it when present and just omits the
// name line otherwise, rather than inventing a placeholder name for every
// row. `connectedCount` is genuinely live (open WebSocket count, see
// PlaybackOrchestrator#setConnectedCount) — labeled "connected", not
// "singers", since a connection is a device, not necessarily a distinct
// person. The kicker ("🎤 Karaoke Night") is this screen's only title/brand
// text now — a separate big centered "Karaoke Queue" title used to be baked
// into the video via ffmpeg drawtext, in a different (system) font than
// this panel; it was dropped entirely rather than re-styled to match, since
// it was redundant with this kicker anyway.
//
// `status` turns it into the TV app's screen for a song that isn't playing (yet):
// 'loading' or 'failed', with that song first in `upcoming`. Nothing plays behind those
// two, so they bring their own background and QR codes.
function renderRichOverlayHtml({ connectedCount, upcoming, qr, status = null, nextFollows = true }) {
  const style = `
    .kicker{ font-weight:700; font-size:22px; letter-spacing:.06em; text-transform:uppercase; color:${COLORS.textDim}; display:flex; align-items:center; gap:10px; }
    .pill{ position:absolute; top:40px; right:96px; display:flex; align-items:center; gap:10px; background:rgba(27,30,38,.72); border:1px solid rgba(255,255,255,.09); padding:10px 20px; border-radius:999px; font-size:18px; color:${COLORS.textDim}; }
    .dot{ width:10px; height:10px; border-radius:50%; background:${COLORS.ok}; }
    .eyebrow{ margin:0 0 6px; font-family:'Space Mono',monospace; font-weight:700; font-size:20px; letter-spacing:.18em; text-transform:uppercase; color:${COLORS.text}; }
    .headline{ margin:0; font-family:'Unbounded',sans-serif; font-weight:800; font-size:64px; line-height:1.05; color:${COLORS.text}; }
    .headline .who{ display:block; color:${COLORS.name}; }
    .subline{ margin:8px 0 0; font-family:'Unbounded',sans-serif; font-weight:500; font-size:28px; color:${COLORS.textDim}; }
    .side-panel{ position:absolute; top:140px; right:96px; width:520px; }
    .side-label{ margin:0 0 14px; font-family:'Space Mono',monospace; font-weight:700; font-size:20px; letter-spacing:.18em; text-transform:uppercase; color:${COLORS.text}; }
    .queue{ list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:12px; }
    .queue li{ display:flex; align-items:baseline; gap:16px; font-size:24px; color:${COLORS.textDim}; white-space:nowrap; }
    .queue .pos{ font-family:'Space Mono',monospace; font-size:16px; color:${COLORS.textDim}; width:28px; flex-shrink:0; }
    .queue .who{ font-weight:700; color:${COLORS.text}; max-width:200px; flex-shrink:0; overflow:hidden; text-overflow:ellipsis; }
    .queue .what{ min-width:0; overflow:hidden; text-overflow:ellipsis; }
    .empty{ font-family:'Unbounded',sans-serif; font-weight:600; font-size:34px; color:${COLORS.textDim}; }
    ${panelHeightCapStyle(qr)}
    ${sideListHeightCapStyle(qr)}
    ${status ? statusStyle(qr) : ''}
  `;

  const pill = `<div class="pill"><span class="dot"></span>${connectedCount} connected</div>`;
  const kicker = `<div class="kicker">🎤 Karaoke Night</div>`;
  const qrCaptions = renderQrCaptions(qr);

  if (upcoming.length === 0) {
    return page(
      `<div class="panel">${kicker}<p class="empty" style="margin-top:24px;">Queue is empty — scan to add a song</p></div>${pill}${qrCaptions}`,
      style,
    );
  }

  // `upcoming` is already capped to the next song plus 5 more (see
  // PlaybackOrchestrator#renderOverlay's `.slice(0, 6)`) — `rest` here is
  // never more than 5. Previously rendered as a list right under the
  // headline, which routinely got clipped a few rows in on a real screen
  // (no room left below the headline/subline); moved to its own right-side
  // panel, same top alignment as the "Up next" eyebrow, so it has the whole
  // right side of the screen to itself instead of fighting the headline for
  // vertical space.
  const [next, ...rest] = upcoming;
  const nextWho = next.addedBy ? `<span class="who">${escapeHtml(next.addedBy)}</span>` : '';
  const restHtml = rest
    .map(
      (item, i) => `<li><span class="pos">${String(i + 2).padStart(2, '0')}</span>${
        item.addedBy ? `<span class="who">${escapeHtml(item.addedBy)}</span>` : ''
      }<span class="what">${escapeHtml(item.title)}${item.artist ? ` — ${escapeHtml(item.artist)}` : ''}</span></li>`,
    )
    .join('');
  const sidePanel = restHtml ? `<div class="side-panel"><p class="side-label">Coming up</p><ol class="queue">${restHtml}</ol></div>` : '';

  const eyebrow = { loading: 'Getting ready', failed: 'Skipping this song' }[status] || 'Up next';
  const statusHtml = {
    loading: '<div class="bar"><i></i></div><p class="note">The song starts in a moment.</p>',
    failed: `<p class="note">This song can't be played.${nextFollows && rest.length ? '<br>The next one starts in a few seconds.' : ''}</p>`,
  }[status] || '';

  return page(
    `${status ? renderQrCards(qr) : ''}<div class="panel">
      ${kicker}
      <p class="eyebrow" style="margin-top:24px;">${eyebrow}</p>
      <h1 class="headline">${nextWho}<span class="song">${escapeHtml(next.title)}</span></h1>
      ${next.artist ? `<p class="subline">${escapeHtml(next.artist)}</p>` : ''}
      ${statusHtml}
    </div>${sidePanel}${pill}${qrCaptions}`,
    style,
  );
}

// Glows at the same places as in the background video, standing still.
function statusStyle(qr = {}) {
  const { hasAppQr = true, hasWifiQr = false } = qr;
  return `
    body{ background:radial-gradient(circle at 180px 130px, #4b3b99 110px, #4b3b9900 370px), radial-gradient(circle at 690px 780px, #943a44 70px, #943a4400 255px), radial-gradient(circle at 1880px 1060px, #28824f 90px, #28824f00 370px), #111318; }
    .qr-card{ position:absolute; background:${QR_CARD_COLOR}; border-radius:32px; }
    .qr-card svg{ display:block; width:100%; height:100%; }
    .bar{ margin-top:44px; width:520px; height:10px; border-radius:5px; background:rgba(244,242,250,.22); overflow:hidden; }
    .bar i{ display:block; width:30%; height:100%; border-radius:5px; background:${COLORS.text}; animation:go 1.8s ease-in-out infinite alternate; }
    @keyframes go{ to{ transform:translateX(233%); } }
    @media (prefers-reduced-motion:reduce){ .bar i{ animation:none; } }
    .note{ margin:28px 0 0; font-size:30px; line-height:1.45; font-weight:500; color:${COLORS.text}; }
    ${hasAppQr && hasWifiQr ? '.kicker{ display:none; } .headline .song{ -webkit-line-clamp:1; } .bar{ margin-top:20px; } .note{ margin-top:16px; }' : ''}
  `;
}

// Same pattern (margin 1, level M) as the codes in the idle video, so they don't change when it goes.
function renderQrCards(qr = {}) {
  const { hasAppQr = true, hasWifiQr = false, url, ssid, password } = qr;
  const { size, padding, app, wifi } = computeQrLayout({ hasAppQr, hasWifiQr });
  const card = (pos, content) => `<div class="qr-card" style="left:${pos.x - padding}px; top:${pos.y - padding}px; width:${size + padding * 2}px; height:${size + padding * 2}px; padding:${padding}px;">${renderQrSvg(content, 1, 'M')}</div>`;
  return (app && url ? card(app, url) : '') + (wifi && ssid && password ? card(wifi, buildWifiQrPayload(ssid, password)) : '');
}

// "Minimal" template: only what's unambiguously real and available right
// now, with no decorative framing — plain list, no pill/kicker/emoji, no
// singer-name column at all even when `addedBy` happens to be set (kept
// intentionally simple/consistent rather than looking different row to
// row depending on whether that field happens to be populated).
function renderMinimalOverlayHtml({ connectedCount, upcoming, qr }) {
  const style = `
    .label{ font-family:'Space Mono',monospace; font-weight:700; font-size:18px; letter-spacing:.12em; text-transform:uppercase; color:${COLORS.textDim}; }
    .list{ list-style:none; margin:16px 0 0; padding:0; display:flex; flex-direction:column; gap:10px; }
    .list li{ font-family:'Manrope',sans-serif; font-size:26px; color:${COLORS.text}; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .list li .artist{ color:${COLORS.textDim}; font-size:20px; }
    .list li:first-child{ font-size:34px; font-weight:700; }
    .count{ position:absolute; top:40px; right:96px; font-family:'Space Mono',monospace; font-size:18px; color:${COLORS.textDim}; }
    .empty{ font-family:'Manrope',sans-serif; font-size:26px; color:${COLORS.textDim}; }
    ${panelHeightCapStyle(qr)}
  `;

  const count = `<div class="count">${connectedCount} connected</div>`;
  const qrCaptions = renderQrCaptions(qr);

  if (upcoming.length === 0) {
    return page(
      `<div class="panel"><p class="label">Queue</p><p class="empty" style="margin-top:12px;">Empty — scan to add a song</p></div>${count}${qrCaptions}`,
      style,
    );
  }

  const items = upcoming
    .slice(0, 5)
    .map((item) => `<li>${escapeHtml(item.title)}${item.artist ? ` <span class="artist">— ${escapeHtml(item.artist)}</span>` : ''}</li>`)
    .join('');

  return page(`<div class="panel"><p class="label">Up next</p><ol class="list">${items}</ol></div>${count}${qrCaptions}`, style);
}

// Mirrors idleScreen.js's QR_DARK_COLOR/QR_CARD_COLOR by eye, not shared
// code — same convention as COLORS above (that file's QR pipeline can never
// depend on this one, or on Chromium at all, so there's nothing to import).
const QR_MODULE_COLOR = '#20222b';
const QR_CARD_COLOR = '#f4f2fa';
const CORNER_QR_SIZE = 152;
const CORNER_QR_MARGIN = 48;
// Trimmed from an earlier 14, then 9 (2026-09-20 live feedback, twice: "white
// borders are quite large") — the SVG's own marginModules quiet zone (below)
// still provides the spec-required blank border on top of this, so this is
// purely the card's cosmetic outer padding, safe to cut further than the
// quiet zone itself. Re-verify with the real decode test
// (test/idleOverlayTemplates.test.js) before ever cutting this again.
const CORNER_QR_PADDING = 4;
// Shrunk from an earlier 0.34, then 0.26 (2026-09-20 live feedback, twice:
// the badge kept scanning unreliably even after the quiet-zone fix below).
// The 0.26 value was never actually verified against a real decoder — it
// "should" have been within errorCorrectionLevel:'H's ~30% budget by area
// math, but real QR error correction isn't distributed evenly across the
// code, so area math alone doesn't prove decodability. Verified this time
// with an actual jsQR decode (see test/idleOverlayTemplates.test.js): 0.26
// reliably FAILED to decode a real join URL through this exact badge+card
// render pipeline, 0.22 was the first passing size in a sweep, 0.20 chosen
// for headroom below that boundary. Re-verify with the same harness before
// ever raising this again.
const CORNER_QR_BADGE_SIZE = Math.round(CORNER_QR_SIZE * 0.2);

// QRCode.create() is synchronous (unlike toDataURL/toFile — it only builds
// the module matrix, no file/canvas I/O), so this fits the same plain
// synchronous-template shape as renderRichOverlayHtml/renderMinimalOverlayHtml
// rather than needing #renderOverlay() to go async-within-async just for
// this one case. errorCorrectionLevel 'H' (~30% redundancy) leaves enough
// headroom for the centered join badge below without the code becoming
// unscannable — confirmed against the same "H tolerates a small centered
// logo" technique most QR-with-logo generators use.
//
// `marginModules` bakes a real quiet zone into the SVG's own module grid
// (per the QR spec — a minimum of 4 blank modules around the code) rather
// than relying on the card's own CSS padding to look like one from the
// outside. Missing entirely before this fix: the previous version had zero
// margin baked in at all, which — not the center logo, already within its
// error-correction budget — is what real feedback (2026-09-20) tracked down
// as the actual reason this badge failed to scan in practice; the known-
// working idle-screen QR (idleScreen.js) gets its margin from the qrcode
// library's own `margin` option, this hand-rolled SVG renderer just never
// had an equivalent.
function renderQrSvg(url, marginModules = 4, errorCorrectionLevel = 'H') {
  const qr = QRCode.create(url, { errorCorrectionLevel });
  const { size, data } = qr.modules;
  const total = size + marginModules * 2;
  let rects = '';
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      if (data[row * size + col]) rects += `<rect x="${col + marginModules}" y="${row + marginModules}" width="1" height="1"/>`;
    }
  }
  return `<svg viewBox="0 0 ${total} ${total}" xmlns="http://www.w3.org/2000/svg" shape-rendering="crispEdges"><g fill="${QR_MODULE_COLOR}">${rects}</g></svg>`;
}

// A simple "play/join" triangle — the same shape used for the rest of this
// app's play affordances, so it reads as "join in" rather than needing its
// own bespoke icon.
const JOIN_ICON = `<svg width="${Math.round(CORNER_QR_BADGE_SIZE * 0.42)}" height="${Math.round(CORNER_QR_BADGE_SIZE * 0.42)}" viewBox="0 0 24 24"><path fill="${QR_CARD_COLOR}" d="M6 4l14 8-14 8V4z"/></svg>`;
// A plain signal-strength wifi glyph, distinguishing the WiFi badge from the
// join one at a glance without needing a caption (see the "no caption"
// comment below).
const WIFI_ICON = `<svg width="${Math.round(CORNER_QR_BADGE_SIZE * 0.5)}" height="${Math.round(CORNER_QR_BADGE_SIZE * 0.5)}" viewBox="0 0 24 24" fill="none" stroke="${QR_CARD_COLOR}" stroke-width="2.4" stroke-linecap="round"><path d="M2 8.5a16 16 0 0 1 20 0"/><path d="M5.5 12.5a11 11 0 0 1 13 0"/><path d="M9 16.5a6 6 0 0 1 6 0"/><circle cx="12" cy="20" r="1.3" fill="${QR_CARD_COLOR}" stroke="none"/></svg>`;

function qrCard(url, { side, icon }) {
  return `<div class="join-qr-card ${side}">${renderQrSvg(url)}<div class="join-qr-badge">${icon}</div></div>`;
}

// overlay-add (see idleOverlay.js) stretches this page's fixed 1920x1080
// render to fill mpv's actual window pixel size (`dw`/`dh`) — a UNIFORM
// design canvas but a NON-uniform stretch whenever the window itself isn't
// 16:9 (2026-09-20 live feedback: the corner QR "stretches weirdly" in
// fullscreen on a 3:2 laptop panel, looks fine in a 1920x1080 window). The
// idle screen's own baked QR doesn't have this problem — it's part of the
// pre-rendered background *video*, which mpv scales as a normal video layer
// (aspect-preserved by default), a completely different pipeline from this
// HTML-overlay layer. Rather than fix the general non-uniform stretch (out
// of scope — nothing else on this overlay was reported as visibly
// distorted), this counter-scales just the two QR cards so they land square
// on screen regardless of the window's real aspect ratio: pre-widen (or
// narrow) them in the OPPOSITE direction mpv's own per-axis stretch will
// apply, so the two cancel out. `windowSize` is mpv's real osd-dimensions,
// fetched by the caller (playbackOrchestrator.js) right before building this
// html — see idleOverlay.js's own dw/dh comment for why there's no
// resolution-independent alternative to feed this from.
function qrAspectCorrectionStyle(windowSize) {
  if (!windowSize?.w || !windowSize?.h) return '';
  const scaleX = windowSize.w / WIDTH;
  const scaleY = windowSize.h / HEIGHT;
  if (Math.abs(scaleX - scaleY) < 0.005) return ''; // already ~16:9 — nothing to correct
  const correctionX = scaleY / scaleX;
  return `
    .join-qr-card.join{ transform-origin:left bottom; transform:scaleX(${correctionX}); }
    .join-qr-card.wifi{ transform-origin:right bottom; transform:scaleX(${correctionX}); }
  `;
}

// Small "scan to join"/"join WiFi" badges shown in opposite bottom screen
// corners while a real song is playing (settings.showJoinQrDuringPlayback)
// — the baked idle-screen QR(s) (idleScreen.js) never show here since the
// actual karaoke video is on screen, not the idle background, so this
// generates its own QR(s) straight into the overlay instead of depending on
// those baked assets. Join sits bottom-left, WiFi bottom-right — the same
// corners (and pairing) idleScreen.js's computeQrLayout uses for the idle
// screen's own dual-QR layout, so returning to idle doesn't jump either
// code to a different corner. No caption/description line by design
// (explicit request) — unlike the idle screen's QR there's no room to spare
// on top of a real performance, and each badge's own icon distinguishes it.
function renderPlaybackJoinQrHtml({ url, hasWifiQr = false, ssid = null, password = null, windowSize = null }) {
  const wifiUrl = hasWifiQr && ssid && password ? buildWifiQrPayload(ssid, password) : null;
  if (!url && !wifiUrl) return null; // no known join URL and no WiFi to share — nothing to render
  const style = `
    .join-qr-card{ position:absolute; bottom:${CORNER_QR_MARGIN}px; width:${CORNER_QR_SIZE}px; height:${CORNER_QR_SIZE}px; padding:${CORNER_QR_PADDING}px; border-radius:22px; background:${QR_CARD_COLOR}; box-shadow:0 10px 24px -8px rgba(0,0,0,.45); }
    .join-qr-card.join{ left:${CORNER_QR_MARGIN}px; }
    .join-qr-card.wifi{ right:${CORNER_QR_MARGIN}px; }
    .join-qr-card > svg{ display:block; width:100%; height:100%; }
    .join-qr-badge{ position:absolute; left:50%; top:50%; transform:translate(-50%,-50%); width:${CORNER_QR_BADGE_SIZE}px; height:${CORNER_QR_BADGE_SIZE}px; border-radius:50%; background:${COLORS.accent}; box-shadow:0 0 0 4px ${QR_CARD_COLOR}; display:flex; align-items:center; justify-content:center; }
    ${qrAspectCorrectionStyle(windowSize)}
  `;
  const cards = [url ? qrCard(url, { side: 'join', icon: JOIN_ICON }) : '', wifiUrl ? qrCard(wifiUrl, { side: 'wifi', icon: WIFI_ICON }) : ''].join('');
  return page(cards, style);
}

module.exports = {
  renderRichOverlayHtml,
  renderMinimalOverlayHtml,
  renderPlaybackJoinQrHtml,
  renderQrCaptions,
  escapeHtml,
  WIDTH,
  HEIGHT,
};
