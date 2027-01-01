const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const QRCode = require('qrcode');
const {
  renderRichOverlayHtml,
  renderMinimalOverlayHtml,
  renderPlaybackJoinQrHtml,
  renderQrCaptions,
  escapeHtml,
} = require('../src/idleOverlayTemplates');

test('escapeHtml escapes the standard set of characters', () => {
  assert.equal(escapeHtml(`<b>"Rock & Roll" 'n' stuff</b>`), '&lt;b&gt;&quot;Rock &amp; Roll&quot; &#39;n&#39; stuff&lt;/b&gt;');
});

test('rich template: empty queue shows an empty state, not a fabricated "up next"', () => {
  const html = renderRichOverlayHtml({ connectedCount: 0, upcoming: [] });
  assert.match(html, /Queue is empty/);
  assert.doesNotMatch(html, /Up next/);
});

test('rich template: shows the first item as "up next" and the rest as a short list', () => {
  const html = renderRichOverlayHtml({
    connectedCount: 3,
    upcoming: [
      { title: 'Mr. Brightside', artist: 'The Killers', addedBy: null },
      { title: 'Wonderwall', artist: 'Oasis', addedBy: null },
      { title: 'Du hast', artist: 'Rammstein', addedBy: null },
    ],
  });
  assert.match(html, /Up next/);
  assert.match(html, /Mr\. Brightside/);
  assert.match(html, /The Killers/);
  assert.match(html, /Wonderwall/);
  assert.match(html, /Du hast/);
  assert.match(html, /3 connected/);
});

test('rich template: the rest of the queue renders in a separate side panel, not under the headline', () => {
  const html = renderRichOverlayHtml({
    connectedCount: 1,
    upcoming: [
      { title: 'Mr. Brightside', artist: 'The Killers', addedBy: null },
      { title: 'Wonderwall', artist: 'Oasis', addedBy: null },
    ],
  });
  assert.match(html, /<div class="side-panel">[\s\S]*Coming up[\s\S]*Wonderwall[\s\S]*<\/div>/);
  // The headline's own <div class="panel"> block must end before the side
  // panel starts — i.e. the rest-of-queue list is no longer nested inside it.
  const panelBlock = html.slice(html.indexOf('<div class="panel">'), html.indexOf('<div class="side-panel">'));
  assert.doesNotMatch(panelBlock, /Wonderwall/);
});

test('rich template: no side panel when there is nothing queued after "up next"', () => {
  const html = renderRichOverlayHtml({ connectedCount: 1, upcoming: [{ title: 'Solo Song', artist: null, addedBy: null }] });
  assert.doesNotMatch(html, /class="side-panel"/);
});

test('rich template: shows addedBy when the queue item actually has one, and omits it otherwise', () => {
  const withName = renderRichOverlayHtml({
    connectedCount: 1,
    upcoming: [{ title: 'Barbie Girl', artist: 'Aqua', addedBy: 'Katja' }],
  });
  assert.match(withName, /Katja/);

  const withoutName = renderRichOverlayHtml({
    connectedCount: 1,
    upcoming: [{ title: 'Barbie Girl', artist: 'Aqua', addedBy: null }],
  });
  assert.doesNotMatch(withoutName, /class="who"/);
});

test('rich template escapes song/artist/addedBy values', () => {
  const html = renderRichOverlayHtml({
    connectedCount: 1,
    upcoming: [{ title: '<script>evil</script>', artist: 'A & B', addedBy: '<img>' }],
  });
  assert.doesNotMatch(html, /<script>evil<\/script>/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /A &amp; B/);
});

test('minimal template: empty queue shows a plain empty state', () => {
  const html = renderMinimalOverlayHtml({ connectedCount: 0, upcoming: [] });
  assert.match(html, /Empty/);
});

test('minimal template: lists song/artist but never a singer name, even when addedBy is set', () => {
  const html = renderMinimalOverlayHtml({
    connectedCount: 2,
    upcoming: [{ title: 'Mr. Brightside', artist: 'The Killers', addedBy: 'Zaphod' }],
  });
  assert.match(html, /Mr\. Brightside/);
  assert.match(html, /The Killers/);
  assert.doesNotMatch(html, /Zaphod/); // a name that can't be part of the font path in the html
  assert.match(html, /2 connected/);
});

test('both templates reference the local committed font files, not a network font fetch', () => {
  for (const render of [renderRichOverlayHtml, renderMinimalOverlayHtml]) {
    const html = render({ connectedCount: 0, upcoming: [] });
    assert.match(html, /file:\/\/\/.*Unbounded\.ttf/);
    assert.match(html, /file:\/\/\/.*Manrope\.ttf/);
    assert.doesNotMatch(html, /fonts\.googleapis\.com/);
  }
});

// The old separate "Karaoke Queue" title (baked via ffmpeg drawtext, a
// different font than everything else) is gone entirely — the kicker below
// is this screen's only title text now, in the same Manrope/Unbounded
// family as the rest of the panel.
test('neither template renders the old separate baked title text', () => {
  for (const render of [renderRichOverlayHtml, renderMinimalOverlayHtml]) {
    const html = render({ connectedCount: 0, upcoming: [] });
    assert.doesNotMatch(html, /Karaoke Queue/);
  }
});

test('renderQrCaptions defaults to a single "Scan to join" label when no qr info is given', () => {
  const html = renderQrCaptions();
  assert.match(html, /Scan to join/);
  assert.doesNotMatch(html, /Join WiFi/);
});

test('renderQrCaptions adds a WiFi caption naming the ssid when a WiFi QR is configured', () => {
  const html = renderQrCaptions({ hasAppQr: true, hasWifiQr: true, ssid: 'PartyHotspot' });
  assert.match(html, /Scan to join/);
  assert.match(html, /Join WiFi/);
  assert.match(html, /PartyHotspot/);
});

test('renderQrCaptions escapes the ssid', () => {
  const html = renderQrCaptions({ hasAppQr: false, hasWifiQr: true, ssid: '<script>evil</script>' });
  assert.doesNotMatch(html, /<script>evil<\/script>/);
  assert.match(html, /&lt;script&gt;/);
});

test('both templates include QR captions, and cap the panel height so it stays clear of the bottom-left QR', () => {
  for (const render of [renderRichOverlayHtml, renderMinimalOverlayHtml]) {
    const html = render({ connectedCount: 0, upcoming: [], qr: { hasAppQr: true, hasWifiQr: true, ssid: 'PartyHotspot' } });
    assert.match(html, /qr-caption/);
    assert.match(html, /Join WiFi/);
    // Dual-QR layout puts the app QR at bottom-left, the same x-range the
    // panel occupies (see src/idleScreen.js's computeQrLayout and this
    // file's panelHeightCapStyle) — so instead of a horizontal clearance
    // check, the panel must carry a max-height/overflow:hidden bound.
    assert.match(html, /\.panel\{\s*max-height:\d+px;\s*overflow:hidden;\s*\}/);
  }
});

test('single-QR templates do not cap the panel height (no bottom-left collision risk)', () => {
  const html = renderRichOverlayHtml({ connectedCount: 0, upcoming: [], qr: { hasAppQr: true, hasWifiQr: false } });
  assert.doesNotMatch(html, /\.panel\{\s*max-height/);
});

test('renderPlaybackJoinQrHtml returns null with no known join URL and no WiFi to share', () => {
  assert.equal(renderPlaybackJoinQrHtml({ url: null }), null);
  assert.equal(renderPlaybackJoinQrHtml({}), null);
});

test('renderPlaybackJoinQrHtml renders a scannable join QR, bottom-left, with no caption/description text', () => {
  const html = renderPlaybackJoinQrHtml({ url: 'http://192.168.1.50:3000' });
  assert.match(html, /class="join-qr-card join"/);
  assert.doesNotMatch(html, /class="join-qr-card wifi"/); // no WiFi info given — no WiFi badge
  assert.match(html, /<svg viewBox="0 0 \d+ \d+"/); // the QR itself, drawn as inline modules
  assert.match(html, /class="join-qr-badge"/); // the centered join icon
  assert.doesNotMatch(html, /Scan to join/); // no caption/description line, by design
});

test('renderPlaybackJoinQrHtml encodes the given URL, not a fixed/dropped one', () => {
  // A different URL must produce different module data — proves the input
  // actually reaches QRCode.create() rather than being ignored.
  const htmlA = renderPlaybackJoinQrHtml({ url: 'http://192.168.1.50:3000' });
  const htmlB = renderPlaybackJoinQrHtml({ url: 'http://192.168.1.51:3000' });
  assert.notEqual(htmlA, htmlB);
});

// Real bug (2026-09-20 live feedback): the badge's hand-rolled SVG had zero
// quiet zone (blank border) baked in at all, relying only on the card's own
// CSS padding to look like one — under the QR spec's 4-module minimum, and
// the actual reason this badge failed to scan in practice (not the center
// logo, which was already within its error-correction budget). The SVG's
// own viewBox must now be wider than the raw module matrix by 2 * 4 modules.
test('renderPlaybackJoinQrHtml bakes a real quiet zone into the QR svg, not just card padding', () => {
  const url = 'http://192.168.1.50:3000';
  const rawModuleSize = QRCode.create(url, { errorCorrectionLevel: 'H' }).modules.size;
  const html = renderPlaybackJoinQrHtml({ url });
  const [, viewBoxSize] = html.match(/<svg viewBox="0 0 (\d+) \d+"/);
  assert.equal(Number(viewBoxSize), rawModuleSize + 8);
});

test('renderPlaybackJoinQrHtml adds a WiFi badge, bottom-right, when ssid+password are both known', () => {
  const html = renderPlaybackJoinQrHtml({
    url: 'http://192.168.1.50:3000',
    hasWifiQr: true,
    ssid: 'PartyHotspot',
    password: 'letmein123',
  });
  assert.match(html, /class="join-qr-card join"/);
  assert.match(html, /class="join-qr-card wifi"/);
  // Two distinct QR svgs (join + WiFi encode different payloads) and two badges.
  assert.equal((html.match(/<svg viewBox="0 0 \d+ \d+"/g) || []).length, 2);
  assert.equal((html.match(/class="join-qr-badge"/g) || []).length, 2);
});

// Real bug (2026-09-20 live feedback): overlay-add (see idleOverlay.js)
// non-uniformly stretches this page's fixed 1920x1080 render to fill mpv's
// actual window pixel size — fine at 16:9, but a real report of the corner
// QR "stretching weirdly" in fullscreen on a non-16:9 laptop panel (looks
// square in a 1920x1080 window). windowSize threads the real osd-dimensions
// through so the QR cards can counter-scale and land square regardless.
test('renderPlaybackJoinQrHtml counter-scales the QR cards when the window is not 16:9, and leaves them alone when it is', () => {
  const url = 'http://192.168.1.50:3000';
  const square169 = renderPlaybackJoinQrHtml({ url, windowSize: { w: 1920, h: 1080 } });
  assert.doesNotMatch(square169, /join-qr-card\.join\{[^}]*transform:/);

  const noWindowSize = renderPlaybackJoinQrHtml({ url });
  assert.doesNotMatch(noWindowSize, /join-qr-card\.join\{[^}]*transform:/);

  // A 3:2 window (e.g. a Surface Laptop 4 in fullscreen) stretches width
  // more than height relative to the 16:9 canvas — needs a real correction.
  const nonUniform = renderPlaybackJoinQrHtml({ url, windowSize: { w: 2256, h: 1504 } });
  assert.match(nonUniform, /\.join-qr-card\.join\{\s*transform-origin:left bottom;\s*transform:scaleX\([\d.]+\);\s*\}/);
  assert.match(nonUniform, /\.join-qr-card\.wifi\{\s*transform-origin:right bottom;\s*transform:scaleX\([\d.]+\);\s*\}/);
});

test('renderPlaybackJoinQrHtml omits the WiFi badge when ssid or password is missing', () => {
  const noPassword = renderPlaybackJoinQrHtml({ url: 'http://192.168.1.50:3000', hasWifiQr: true, ssid: 'PartyHotspot', password: null });
  assert.doesNotMatch(noPassword, /class="join-qr-card wifi"/);

  const noSsid = renderPlaybackJoinQrHtml({ url: 'http://192.168.1.50:3000', hasWifiQr: true, ssid: null, password: 'letmein123' });
  assert.doesNotMatch(noSsid, /class="join-qr-card wifi"/);
});

test('renderPlaybackJoinQrHtml renders just the WiFi badge when there is WiFi info but no join URL', () => {
  const html = renderPlaybackJoinQrHtml({ url: null, hasWifiQr: true, ssid: 'PartyHotspot', password: 'letmein123' });
  assert.doesNotMatch(html, /class="join-qr-card join"/);
  assert.match(html, /class="join-qr-card wifi"/);
});

// Real bug (2026-09-20 live feedback, second report): the join badge still
// didn't scan after the quiet-zone fix above — the center logo badge really
// was the cause this time, just not provably so from viewBox/area math alone
// (a real QR's error-correction bits aren't distributed evenly around the
// code, so "should be within the ~30% H budget" doesn't guarantee any given
// mask pattern actually tolerates a given center occlusion). This renders
// the real card through a real headless-Chromium screenshot and feeds it to
// a real QR decoder (jsQR) — the only way this specific regression is
// actually caught; the structural quiet-zone test above didn't and
// wouldn't. Same graceful-skip-if-unavailable convention as
// test/frontend-thumbnails.test.js's own Playwright test.
test('renderPlaybackJoinQrHtml\'s join badge actually decodes back to the join URL through a real screenshot+QR-decoder round trip', async (t) => {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch {
    t.skip('playwright not installed');
    return;
  }
  let jsQR;
  try {
    jsQR = require('jsqr');
  } catch {
    t.skip('jsqr not installed');
    return;
  }
  const { PNG } = require('pngjs');

  let browser;
  try {
    browser = await chromium.launch();
  } catch (err) {
    t.skip(`could not launch headless Chromium (${err.message}) — is it downloaded?`);
    return;
  }

  try {
    const url = 'http://192.168.1.50:3000';
    const html = renderPlaybackJoinQrHtml({ url });
    const page = await browser.newPage({ viewport: { width: 400, height: 400 }, deviceScaleFactor: 4 });
    await page.setContent(html);
    const card = await page.$('.join-qr-card.join');
    const buf = await card.screenshot({ omitBackground: false });
    await page.close();
    const png = PNG.sync.read(buf);
    const result = jsQR(new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length), png.width, png.height);
    assert.ok(result, 'a real QR decoder could not read the rendered join badge at all — the center logo is too large again');
    assert.equal(result.data, url);
  } finally {
    await browser.close();
  }
});

test('every queue row stays fully visible in every QR layout, even with long titles and names', async (t) => {
  let browser;
  try {
    browser = await require('playwright').chromium.launch();
  } catch (err) {
    t.skip(`could not launch headless Chromium (${err.message})`);
    return;
  }
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karaoke-idle-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'page.html'); // a real file, so the local fonts load
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    const long = { title: 'I Would Do Anything for Love (But I Won\'t Do That) (Extended Version)', artist: 'Meat Loaf feat. Lorraine Crosby', addedBy: 'Maximiliane Alexandra' };
    for (const upcoming of [Array(6).fill(long), Array(6).fill({ ...long, artist: 'Queen', title: 'Innuendo' })]) {
      for (const [hasAppQr, hasWifiQr] of [[true, false], [false, true], [true, true]]) {
        const loading = (o) => renderRichOverlayHtml({ ...o, status: 'loading' });
        const failed = (o) => renderRichOverlayHtml({ ...o, status: 'failed' });
        for (const render of [renderRichOverlayHtml, renderMinimalOverlayHtml, loading, failed]) {
          fs.writeFileSync(file, render({ connectedCount: 3, upcoming, qr: { hasAppQr, hasWifiQr, ssid: 'Party' } }));
          await page.goto(pathToFileURL(file).href);
          await page.evaluate(() => document.fonts.ready);
          const cut = await page.evaluate(() => {
            const captionTop = Math.min(...[...document.querySelectorAll('.qr-caption')].map((c) => c.getBoundingClientRect().top));
            return [...document.querySelectorAll('li, .headline, .subline, .bar, .note')]
              .filter((el) => {
                const bottom = el.getBoundingClientRect().bottom;
                const panel = el.closest('.panel, .side-panel');
                return bottom > panel.getBoundingClientRect().bottom + 1 || (panel.matches('.side-panel') && bottom > captionTop);
              })
              .map((el) => el.textContent);
          });
          assert.deepEqual(cut, [], `${render.name} app=${hasAppQr} wifi=${hasWifiQr}`);
        }
      }
    }
  } finally {
    await browser.close();
  }
});

test('the loading and failed screens name the song, bring their own QR codes, and only announce a next song if there is one', () => {
  const song = { title: 'Midnight Tram', artist: 'The Paper Lanterns', addedBy: 'Mia' };
  const qr = { hasAppQr: true, hasWifiQr: true, url: 'http://192.168.1.50:3000', ssid: 'Party', password: 'secret' };
  const render = (options) => renderRichOverlayHtml({ connectedCount: 1, upcoming: [song, song], qr, ...options });
  assert.match(render({ status: 'loading' }), /Getting ready[\s\S]*Midnight Tram[\s\S]*The song starts in a moment/);
  assert.equal(render({ status: 'loading' }).match(/class="qr-card"/g).length, 2);
  assert.match(render({ status: 'failed' }), /The next one starts/);
  assert.doesNotMatch(render({ status: 'failed', upcoming: [song] }), /The next one starts/);
  assert.doesNotMatch(render({ status: 'failed', nextFollows: false }), /The next one starts/);
  assert.doesNotMatch(render({}), /class="qr-card"|class="note"/);
});
