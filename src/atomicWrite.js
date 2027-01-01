const fs = require('node:fs/promises');
const path = require('node:path');

const pending = new Map(); // file path -> its last write

// Saves `data` as JSON without ever leaving a half-written file behind: a crash
// mid-write would otherwise reset the admin's settings, favorites and so on at
// the next start. Writes to one file run one after the other, in call order.
function writeJsonAtomic(filePath, data) {
  const content = JSON.stringify(data, null, 2);
  const write = async () => {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(`${filePath}.tmp`, content, 'utf8');
    await fs.rename(`${filePath}.tmp`, filePath);
  };
  const run = (pending.get(filePath) || Promise.resolve()).catch(() => {}).then(write);
  pending.set(filePath, run);
  return run.finally(() => {
    if (pending.get(filePath) === run) pending.delete(filePath);
  });
}

module.exports = { writeJsonAtomic };
