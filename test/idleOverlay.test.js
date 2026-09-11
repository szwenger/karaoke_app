const test = require('node:test');
const assert = require('node:assert/strict');
const { PNG } = require('pngjs');
const { pngBufferToBgra, OVERLAY_ID, SUPERSAMPLE } = require('../src/idleOverlay');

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

test('pngBufferToBgra with factor 1 is unchanged from a plain byte-swap', () => {
  const png = new PNG({ width: 2, height: 1 });
  png.data = Buffer.from([10, 20, 30, 255, 200, 100, 50, 128]);
  const bgra = pngBufferToBgra(PNG.sync.write(png), 1);
  assert.deepEqual([...bgra], [30, 20, 10, 255, 50, 100, 200, 128]);
});

test('pngBufferToBgra downsamples an NxN block of fully-opaque pixels to their flat average', () => {
  // A 2x2 supersampled block of four different opaque colors should collapse
  // to one pixel holding their per-channel average, fully opaque.
  const png = new PNG({ width: 2, height: 2 });
  png.data = Buffer.from([
    100, 0, 0, 255, 0, 100, 0, 255, // row 0
    0, 0, 100, 255, 200, 200, 200, 255, // row 1
  ]);
  const bgra = pngBufferToBgra(PNG.sync.write(png), 2);
  assert.equal(bgra.length, 4); // 2x2 -> 1x1
  // average R=(100+0+0+200)/4=75, G=(0+100+0+200)/4=75, B=(0+0+100+200)/4=75
  assert.deepEqual([...bgra], [75, 75, 75, 255]);
});

test('pngBufferToBgra does not let a fully-transparent neighbor bleed color into a partially-covered pixel', () => {
  // Simulates one real edge pixel (opaque white, alpha 255) supersampled
  // alongside three fully-transparent "don't care" pixels with garbage RGB —
  // exactly what an anti-aliased glyph edge on a transparent background
  // looks like at the source resolution. A naive straight average of RGB
  // (ignoring alpha) would drag white toward that garbage color; the
  // premultiplied-alpha average should instead recover pure white.
  const png = new PNG({ width: 2, height: 2 });
  png.data = Buffer.from([
    255, 255, 255, 255, 0, 255, 0, 0, // opaque white, then transparent (garbage green)
    0, 0, 255, 0, 255, 0, 255, 0, // transparent (garbage blue), transparent (garbage magenta)
  ]);
  const bgra = pngBufferToBgra(PNG.sync.write(png), 2);
  assert.deepEqual([...bgra], [255, 255, 255, 64], 'color must stay pure white; alpha is the straight 255/4 average');
});

test('SUPERSAMPLE is a small positive integer (a factor, not a pixel count)', () => {
  assert.ok(Number.isInteger(SUPERSAMPLE) && SUPERSAMPLE >= 1 && SUPERSAMPLE <= 4);
});
