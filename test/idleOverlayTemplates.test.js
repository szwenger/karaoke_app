const test = require('node:test');
const assert = require('node:assert/strict');
const { renderRichOverlayHtml, renderMinimalOverlayHtml, escapeHtml } = require('../src/idleOverlayTemplates');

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
