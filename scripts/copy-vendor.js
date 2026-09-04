// Copies browser-ready third-party scripts from node_modules into
// public/vendor/ so the frontend can <script src> them directly with no
// bundler. Regenerated on every `npm install` (see package.json
// postinstall) rather than committed, same treatment as node_modules itself.
const fs = require('node:fs');
const path = require('node:path');

const VENDOR_DIR = path.join(__dirname, '..', 'public', 'vendor');
const FILES = [{ from: 'sortablejs/Sortable.min.js', to: 'sortable.min.js' }];

fs.mkdirSync(VENDOR_DIR, { recursive: true });
for (const { from, to } of FILES) {
  const src = path.join(__dirname, '..', 'node_modules', from);
  const dest = path.join(VENDOR_DIR, to);
  fs.copyFileSync(src, dest);
  console.log(`vendored ${from} -> public/vendor/${to}`);
}
