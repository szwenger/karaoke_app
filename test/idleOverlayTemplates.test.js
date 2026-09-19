const test = require('node:test');
const assert = require('node:assert/strict');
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
    upcoming: [{ title: 'Mr. Brightside', artist: 'The Killers', addedBy: 'Simon' }],
  });
  assert.match(html, /Mr\. Brightside/);
  assert.match(html, /The Killers/);
  assert.doesNotMatch(html, /Simon/);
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
// family as the rest of the panel. See CLAUDE.md's idle-screen entry.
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

test('renderPlaybackJoinQrHtml returns null with no known join URL', () => {
  assert.equal(renderPlaybackJoinQrHtml({ url: null }), null);
  assert.equal(renderPlaybackJoinQrHtml({}), null);
});

test('renderPlaybackJoinQrHtml renders a scannable QR with no caption/description text', () => {
  const html = renderPlaybackJoinQrHtml({ url: 'http://192.168.1.50:3000' });
  assert.match(html, /class="join-qr-card"/);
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
