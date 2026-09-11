const { PNG } = require('pngjs');

// Signed distance function for an axis-aligned rounded box, centered at the
// origin (Inigo Quilez's well-known "rounded box" SDF): negative inside the
// shape, positive outside, magnitude is the actual pixel distance to the
// nearest edge. Used below to anti-alias the card's rounded corners with a
// smooth ~1px falloff instead of a jagged hard-edged step.
function roundedBoxSdf(x, y, halfWidth, halfHeight, radius) {
  const dx = Math.abs(x) - (halfWidth - radius);
  const dy = Math.abs(y) - (halfHeight - radius);
  const outsideX = Math.max(dx, 0);
  const outsideY = Math.max(dy, 0);
  return Math.sqrt(outsideX * outsideX + outsideY * outsideY) + Math.min(Math.max(dx, dy), 0) - radius;
}

// Renders a solid, flat rounded rectangle (`size`x`size`, fully transparent
// outside it) — a plain "card" to sit behind a QR code (see
// src/idleScreen.js), so the QR reads as a deliberately framed, minimalist
// element instead of a bare white square blitted straight onto the
// background video. No drop shadow by design: flat, borderless framing
// reads as more minimalist than a skeuomorphic shadow would, and this still
// has to bake reliably via plain pixel math with no headless-browser
// dependency — the QR path can never depend on Chromium being available
// (see CLAUDE.md's idle-screen entry on why the QR/background layer is kept
// entirely separate from the Playwright-rendered "up next" overlay).
function renderQrCardBuffer({ size, radius, color = [244, 242, 250] }) {
  const png = new PNG({ width: size, height: size });
  const half = size / 2;
  const [r, g, b] = color;
  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      const dist = roundedBoxSdf(px + 0.5 - half, py + 0.5 - half, half, half, radius);
      const alpha = Math.max(0, Math.min(1, 0.5 - dist)); // ~1px soft edge band
      const idx = (py * size + px) * 4;
      png.data[idx] = r;
      png.data[idx + 1] = g;
      png.data[idx + 2] = b;
      png.data[idx + 3] = Math.round(alpha * 255);
    }
  }
  return PNG.sync.write(png);
}

module.exports = { renderQrCardBuffer, roundedBoxSdf };
