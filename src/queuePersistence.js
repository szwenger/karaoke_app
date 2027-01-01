const fs = require('node:fs/promises');
const path = require('node:path');
const { log } = require('./log');
const { paths } = require('./paths');
const { writeJsonAtomic } = require('./atomicWrite');

const DEFAULT_QUEUE_PATH = path.join(paths.dataDir, 'queue.json');

// Keeps the queue over a server restart. Only used when the songs play on a TV: that
// server runs all the time and restarts by itself, for example after an update.
// The song that was playing is saved as the first one, so it starts again.
async function keepQueue(queue, orchestrator, songIndex, queuePath = DEFAULT_QUEUE_PATH) {
  try {
    const saved = JSON.parse(await fs.readFile(queuePath, 'utf8'));
    queue.restore(saved.filter((item) => songIndex.getById(item.songId)));
  } catch (err) {
    if (err.code !== 'ENOENT') log.warn(`Could not read ${queuePath}, starting with an empty queue:`, err.message);
  }
  let last = Promise.resolve();
  const save = () => {
    last = last.then(() => {
      const { nowPlaying } = orchestrator.getState();
      const current = nowPlaying && (({ id, songId, addedBy, avatar, deviceId, startedAt }) => ({ id, songId, addedBy, avatar, deviceId, addedAt: startedAt }))(nowPlaying);
      return writeJsonAtomic(queuePath, [current, ...queue.snapshot()].filter(Boolean));
    }).catch((err) => log.warn('Could not save the queue:', err.message));
  };
  queue.on('change', save);
  orchestrator.on('change', save);
  return { saved: () => last };
}

module.exports = { keepQueue };
