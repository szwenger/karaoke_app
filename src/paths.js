const path = require('node:path');

// Every location the app writes to. A source checkout keeps everything next to
// the code; an installed package, whose own folder is read-only, points these
// at per-user folders (see launch.sh). Requires nothing from the app, because
// log.js depends on it.
function resolvePaths(env = process.env, appRoot = path.join(__dirname, '..')) {
  return {
    configPath: env.KARAOKE_CONFIG_PATH || path.join(appRoot, 'config.local.json'),
    dataDir: env.KARAOKE_DATA_DIR || path.join(appRoot, 'data'),
    cacheDir: env.KARAOKE_CACHE_DIR || path.join(appRoot, '.cache'),
    logDir: env.KARAOKE_LOG_DIR || path.join(appRoot, 'logs'),
    // YouTube downloads land here when the song folder is unreachable.
    downloadsRoot: env.KARAOKE_DATA_DIR || appRoot,
  };
}

module.exports = { resolvePaths, paths: resolvePaths() };
