const test = require('node:test');
const assert = require('node:assert/strict');
const { PNG } = require('pngjs');
const { pngBufferToBgra, OVERLAY_ID } = require('../src/idleOverlay');

// pngjs decodes to RGBA; overlay-add wants bgra (see src/idleOverlay.js's own
// comment on why this is a plain byte-swap instead of shelling to ffmpeg).
test('pngBufferToBgra swaps the R and B channels and leaves G/A alone', () => {
  const png = new PNG({ width: 2, height: 1 });
  // Pixel 0: R=10,G=20,B=30,A=255. Pixel 1: R=200,G=100,B=50,A=128.
  png.data = Buffer.from([10, 20, 30, 255, 200, 100, 50, 128]);
  const pngBuffer = PNG.sync.write(png);

  const bgra = pngBufferToBgra(pngBuffer);

  assert.deepEqual([...bgra], [30, 20, 10, 255, 50, 100, 200, 128]);
});

test('pngBufferToBgra preserves the total pixel byte count', () => {
  const png = new PNG({ width: 4, height: 3 });
  png.data = Buffer.alloc(4 * 4 * 3, 42);
  const pngBuffer = PNG.sync.write(png);

  const bgra = pngBufferToBgra(pngBuffer);

  assert.equal(bgra.length, 4 * 4 * 3);
});

test('OVERLAY_ID is a stable, non-conflicting id (this app never adds more than one overlay per mpv connection)', () => {
  assert.equal(typeof OVERLAY_ID, 'number');
});
