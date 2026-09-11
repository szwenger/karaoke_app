const test = require('node:test');
const assert = require('node:assert/strict');
const { PNG } = require('pngjs');
const { renderQrCardBuffer, roundedBoxSdf } = require('../src/qrCard');

test('roundedBoxSdf is negative at the center, positive well outside the box', () => {
  assert.ok(roundedBoxSdf(0, 0, 100, 100, 20) < 0);
  assert.ok(roundedBoxSdf(500, 500, 100, 100, 20) > 0);
});

test('roundedBoxSdf near a straight edge (away from any corner) matches a plain rectangle', () => {
  // At y=0 (vertical center), the rounded corners don't affect the left/right
  // edge distance at all — this should behave like a plain rectangle's SDF.
  assert.equal(roundedBoxSdf(100, 0, 100, 100, 20), 0);
  assert.equal(roundedBoxSdf(90, 0, 100, 100, 20), -10);
});

test('renderQrCardBuffer produces a size x size opaque PNG at the center', () => {
  const buffer = renderQrCardBuffer({ size: 200, radius: 24, color: [244, 242, 250] });
  const png = PNG.sync.read(buffer);
  assert.equal(png.width, 200);
  assert.equal(png.height, 200);
  const idx = (100 * 200 + 100) * 4; // dead center
  assert.equal(png.data[idx], 244);
  assert.equal(png.data[idx + 1], 242);
  assert.equal(png.data[idx + 2], 250);
  assert.equal(png.data[idx + 3], 255); // fully opaque
});

test('renderQrCardBuffer is fully transparent at the extreme corner pixel, outside the rounded radius', () => {
  const buffer = renderQrCardBuffer({ size: 200, radius: 24 });
  const png = PNG.sync.read(buffer);
  const idx = (0 * 200 + 0) * 4; // the very corner pixel
  assert.equal(png.data[idx + 3], 0);
});

test('renderQrCardBuffer is opaque along a straight edge, away from the rounded corners', () => {
  const buffer = renderQrCardBuffer({ size: 200, radius: 24 });
  const png = PNG.sync.read(buffer);
  const idx = (100 * 200 + 0) * 4; // left edge, vertical center — not near a corner
  assert.equal(png.data[idx + 3], 255);
});
