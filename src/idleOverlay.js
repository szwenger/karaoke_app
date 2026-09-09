const path = require('node:path');
const fs = require('node:fs/promises');
const { PNG } = require('pngjs');
const { WIDTH, HEIGHT } = require('./idleOverlayTemplates');

// Same directory the baked idle background/QR assets already live in (see
// src/idleScreen.js) — gitignored, regenerated, not committed.
const CACHE_DIR = path.join(__dirname, '..', '.cache', 'idle');
const RENDER_HTML_PATH = path.join(CACHE_DIR, 'overlay-render.html');
const OVERLAY_BGRA_PATH = path.join(CACHE_DIR, 'overlay.bgra');

// This mpv IPC connection never adds any other overlay-add bitmap, so a
// fixed id is fine — mpv scopes overlay ids per client connection, and
// "the libmpv client [i.e. this IPC connection] is destroyed" (a
// disconnect/respawn, see MpvClient) already tears down every overlay tied
// to it, so there's nothing to reconcile on reconnect beyond re-pushing.
const OVERLAY_ID = 1;

// Real headless-Chromium render of a full HTML/CSS page → transparent PNG →
// raw BGRA → pushed onto mpv as a single overlay-add bitmap, confirmed
// against a real mpv instance in an exploratory spike before this file
// existed (see CLAUDE.md's idle-screen entry for the numbers/gotchas found
// there). Deliberately NOT `osd-overlay`/ASS: ASS text styling can't do the
// pill/queue-list/layout this needs, and this one mechanism (HTML → bitmap)
// already covers everything ASS would have, so there's no reason to carry
// both.
//
// A single browser + page is kept alive for the server's whole lifetime
// (see IdleOverlay.create(), called once in src/server.js's main()) rather
// than launched per render — the spike's cold-launch run measured ~5.5s just
// for Chromium startup + first font load; reusing one warm page instead
// should make every render after the first one much cheaper (not yet
// benchmarked warm, at time of writing — see CLAUDE.md).
class IdleOverlay {
  #browser;
  #page;
  #closed = false;

  constructor(browser, page) {
    this.#browser = browser;
    this.#page = page;
  }

  // Never throws — resolves null if Playwright isn't installed, Chromium
  // isn't downloaded, or launch fails for any other reason, same
  // graceful-degradation convention as checkYtDlpAvailable()/
  // checkRubberbandSupport() elsewhere in this app. Callers (src/server.js)
  // treat a null IdleOverlay exactly like a null mpv client: everything
  // downstream just no-ops instead of crashing, and the idle screen still
  // shows (background + baked QR/title, see src/idleScreen.js) — it just
  // won't have the live "up next" panel on top.
  static async create() {
    let chromium;
    try {
      ({ chromium } = require('playwright'));
    } catch {
      console.warn('Idle overlay: "playwright" is not installed — the idle screen will show without the live "up next" panel.');
      return null;
    }
    let browser;
    try {
      browser = await chromium.launch({ headless: true });
    } catch (err) {
      console.warn(
        `Idle overlay: could not launch a headless browser (${err.message}) — is Chromium downloaded? ` +
          'The idle screen will show without the live "up next" panel.',
      );
      return null;
    }
    try {
      const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT } });
      return new IdleOverlay(browser, page);
    } catch (err) {
      await browser.close().catch(() => {});
      console.warn(`Idle overlay: could not open a browser page (${err.message}).`);
      return null;
    }
  }

  // Renders `html` (a full document string, transparent body — see
  // src/idleOverlayTemplates.js) and pushes it onto `mpv` as one
  // overlay-add bitmap. Never throws; resolves false on any failure and
  // leaves whatever overlay (or lack of one) mpv already had, same
  // best-effort convention as every other mpv call in this codebase.
  async render(mpv, html) {
    if (this.#closed || !mpv) return false;
    try {
      await fs.mkdir(CACHE_DIR, { recursive: true });
      await fs.writeFile(RENDER_HTML_PATH, html, 'utf8');
      // file:// (not page.setContent()) so the page's own origin can load
      // the sibling font files (see idleOverlayTemplates.js's fontUrl())
      // with no cross-origin wrinkles — same pattern
      // scripts/bake-idle-background.js already uses for the same reason.
      await this.#page.goto('file:///' + RENDER_HTML_PATH.replace(/\\/g, '/'));
      const pngBuffer = await this.#page.screenshot({ omitBackground: true });
      await fs.writeFile(OVERLAY_BGRA_PATH, pngBufferToBgra(pngBuffer));

      // overlay-add's x/y are actual WINDOW pixels at current window size —
      // unlike osd-overlay's res_x/res_y, there's no resolution-independent
      // coordinate space (confirmed the hard way in the spike this file
      // grew out of: a naive 1920x1080-relative position rendered silently
      // off-screen against a smaller test window, no IPC error either way).
      // dw/dh scale this overlay's native 1920x1080 canvas to fill whatever
      // mpv's actual OSD/window size really is, so this isn't tied to the
      // TV's specific resolution.
      const dims = await mpv.getProperty('osd-dimensions').catch(() => null);
      const dw = dims?.w || WIDTH;
      const dh = dims?.h || HEIGHT;
      await mpv.sendCommand(['overlay-add', OVERLAY_ID, 0, 0, OVERLAY_BGRA_PATH, 0, 'bgra', WIDTH, HEIGHT, WIDTH * 4, dw, dh]);
      return true;
    } catch (err) {
      console.warn(`Idle overlay: render failed (${err.message}).`);
      return false;
    }
  }

  // Best-effort, mirrors every other mpv call here — used when a real song
  // starts playing (the overlay only makes sense while idle).
  async clear(mpv) {
    if (this.#closed || !mpv) return;
    await mpv.sendCommand(['overlay-remove', OVERLAY_ID]).catch(() => {});
  }

  async close() {
    this.#closed = true;
    await this.#browser?.close().catch(() => {});
  }
}

// pngjs decodes to RGBA; overlay-add wants bgra — a plain per-pixel
// byte-swap, no subprocess. Chosen over shelling out to ffmpeg (as the
// exploratory spike first did) after that measured a surprisingly slow
// ~1.8s for a single still-image conversion; this is pure-JS and pays no
// process-spawn cost.
function pngBufferToBgra(buffer) {
  const png = PNG.sync.read(buffer);
  const { data } = png;
  const out = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i += 4) {
    out[i] = data[i + 2]; // B
    out[i + 1] = data[i + 1]; // G
    out[i + 2] = data[i]; // R
    out[i + 3] = data[i + 3]; // A
  }
  return out;
}

module.exports = { IdleOverlay, pngBufferToBgra, OVERLAY_ID };
