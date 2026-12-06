const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolvePaths } = require('../src/paths');

const REPO = path.join(__dirname, '..');

test('resolvePaths: defaults are the repo-relative locations', () => {
  assert.deepEqual(resolvePaths({}, '/app'), {
    configPath: path.join('/app', 'config.local.json'),
    dataDir: path.join('/app', 'data'),
    cacheDir: path.join('/app', '.cache'),
    logDir: path.join('/app', 'logs'),
    downloadsRoot: '/app',
  });
});

test('resolvePaths: each variable overrides its path; downloads follow the data dir', () => {
  const env = { KARAOKE_CONFIG_PATH: '/c/config.local.json', KARAOKE_DATA_DIR: '/d', KARAOKE_CACHE_DIR: '/k', KARAOKE_LOG_DIR: '/l' };
  assert.deepEqual(resolvePaths(env, '/app'), {
    configPath: '/c/config.local.json', dataDir: '/d', cacheDir: '/k', logDir: '/l', downloadsRoot: '/d',
  });
});

test('every module that writes takes its default path from the variables', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karaoke paths '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, 'c', 'config.local.json');
  const data = path.join(root, 'd');
  const cache = path.join(root, 'k');
  const logs = path.join(root, 'l');
  const expected = [
    ['config', 'CONFIG_PATH', config],
    ['log', 'DEFAULT_LOG_PATH', logs],
    ['downloadedVideoIds', 'DEFAULT_IDS_PATH', data],
    ['favorites', 'DEFAULT_FAVORITES_PATH', data],
    ['lyricsStore', 'DEFAULT_LYRICS_PATH', data],
    ['modePresets', 'DEFAULT_PRESETS_PATH', data],
    ['settingsPersistence', 'DEFAULT_STATE_PATH', data],
    ['statsLog', 'DEFAULT_LOG_PATH', data],
    ['idleOverlay', 'CACHE_DIR', cache],
    ['idleScreen', 'IDLE_SCREEN_PATH', cache],
    ['scanCache', 'DEFAULT_CACHE_PATH', cache],
    ['thumbnails', 'THUMBNAIL_DIR', cache],
    ['youtube', 'APP_LOCAL_MEDIA_ROOT', data],
  ];
  const script = `JSON.stringify(${JSON.stringify(expected)}.map(([m, name]) => require('./src/' + m)[name]))`;
  const actual = JSON.parse(execFileSync(process.execPath, ['-p', script], {
    cwd: REPO,
    encoding: 'utf8',
    env: { ...process.env, KARAOKE_CONFIG_PATH: config, KARAOKE_DATA_DIR: data, KARAOKE_CACHE_DIR: cache, KARAOKE_LOG_DIR: logs },
  }));
  expected.forEach(([m, name, prefix], i) => {
    assert.ok(actual[i]?.startsWith(prefix), `${m}.${name} = ${actual[i]}, expected under ${prefix}`);
  });
});

test('no module besides paths.js builds a writable path next to the code', () => {
  const src = path.join(REPO, 'src');
  const offenders = fs.readdirSync(src)
    .filter((f) => f.endsWith('.js') && f !== 'paths.js')
    .filter((f) => /'\.\.',\s*'(data|\.cache|logs|config\.local\.json)'/.test(fs.readFileSync(path.join(src, f), 'utf8')));
  assert.deepEqual(offenders, []);
});
