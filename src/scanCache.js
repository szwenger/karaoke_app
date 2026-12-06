const fs = require('node:fs/promises');
const path = require('node:path');
const { log } = require('./log');
const { paths } = require('./paths');

// One shared cache file, not one per MEDIA_DIR — see the key shape below,
// which deliberately has no absolute path or mediaDir in it. That's what
// lets a rescan hit the cache even if the same physical USB drive comes
// back under a different drive letter next time (D: -> E:, etc.), which a
// mediaDir-keyed cache wouldn't survive.
const DEFAULT_CACHE_PATH = path.join(paths.cacheDir, 'song-scan-cache.json');

async function loadScanCache(cachePath = DEFAULT_CACHE_PATH) {
  try {
    return JSON.parse(await fs.readFile(cachePath, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') log.warn(`Failed to read ${cachePath} — starting with an empty scan cache (next scan will be slower):`, err.message);
    return {}; // missing file, first run, or corrupt cache — start fresh, never fatal
  }
}

async function saveScanCache(cache, cachePath = DEFAULT_CACHE_PATH) {
  await fs.mkdir(path.dirname(cachePath), { recursive: true });
  await fs.writeFile(cachePath, JSON.stringify(cache), 'utf8');
}

// Bump whenever songIndex.js's ffprobe() return shape gains/changes a field
// (e.g. thumbnailStreamIndex/videoStreamIndex, added after this cache had
// already been populated for real libraries) — otherwise old entries keep
// cache-hitting forever with the old shape, silently missing the new field
// (real bug: files scanned before that change never got a thumbnail because
// `probed.videoStreamIndex` was `undefined` on every cache hit, and nothing
// about size/mtime ever changes to invalidate it).
const SCHEMA_VERSION = 3;

// relativePath + size + mtime, not the file's content — content-hashing
// thousands of media files would defeat the entire point (avoiding
// expensive I/O). Size+mtime changing is what "the file changed" means
// here; a file with the same relative path but different size/mtime is
// treated as a different file — a fresh entry, not an update to a stale one
// — which correctly triggers a re-probe. The schema version is folded in
// here (not stored as a separate top-level field) so bumping it is a
// one-line change that transparently invalidates every old entry.
function cacheKeyFor(relativePath, stat) {
  return `${relativePath}::${stat.size}::${Math.round(stat.mtimeMs)}::v${SCHEMA_VERSION}`;
}

// Wraps a probe function (see src/songIndex.js's ffprobe) so repeated scans
// of the same files skip the actual ffprobe subprocess entirely. Caches
// `null` results too (a file with no tags), not just truthy ones — that's
// the majority case for this app's real-world libraries (see plan.md Phase
// 2), so skipping that case would defeat most of the benefit.
function wrapProbeWithCache(probe, cache, mediaDir) {
  return async function cachedProbe(filePath) {
    let stat;
    try {
      stat = await fs.stat(filePath);
    } catch {
      return probe(filePath); // can't stat it, don't cache, just probe directly
    }
    const key = cacheKeyFor(path.relative(mediaDir, filePath), stat);
    if (key in cache) return cache[key];
    const result = await probe(filePath);
    cache[key] = result;
    return result;
  };
}

module.exports = { loadScanCache, saveScanCache, cacheKeyFor, wrapProbeWithCache, DEFAULT_CACHE_PATH };
