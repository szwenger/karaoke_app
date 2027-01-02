const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once, EventEmitter } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');
const { createApp, attachWebSocketServer, buildSongIndex } = require('../src/server');
const scanStatus = require('../src/scanStatus');
const { Queue } = require('../src/queue');
const { SongIndex } = require('../src/songIndex');
const { PlaybackController } = require('../src/playback');
const { PlaybackOrchestrator } = require('../src/playbackOrchestrator');
const { AdminAuth } = require('../src/auth');
const { Settings } = require('../src/settings');
const { StatsLog, loadStatsLog } = require('../src/statsLog');
const { CustomModePresets } = require('../src/modePresets');
const { DownloadedVideoIds } = require('../src/downloadedVideoIds');
const { Favorites } = require('../src/favorites');
const { LyricsStore } = require('../src/lyricsStore');

// No test here may depend on real websites: the lyrics and metadata lookups of a
// download are slow, and a slow site ran this file into the test timeout on CI.
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  if (['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) return realFetch(url, options);
  throw new Error(`network access is blocked in tests: ${url}`);
};

async function startServer({ queue, songIndex, playback, adminAuth, hostInfo, settings, orchestrator, ensureThumbnail, youtubeDeps, statsLog, modePresets, downloadedVideos, favorites, lyrics, jobProgress, wsOptions } = {}) {
  // The real lookup spaces its requests 5 seconds apart, even when they fail.
  youtubeDeps = { fetchLyrics: async () => null, ...youtubeDeps };
  queue = queue ?? new Queue();
  // createApp() and attachWebSocketServer() each default an unpassed
  // playback/settings/orchestrator to their own new instance — fine in
  // production (main() always constructs and shares one), but here it would
  // silently give the two calls different instances, so a change made
  // through one (e.g. POST /api/settings, routed through createApp's
  // instance) would never reach the other's WS broadcast listener. Share
  // explicitly instead of relying on each function's own default.
  const sharedSongIndex = songIndex ?? new SongIndex([{ id: 'song-a', title: 'Song A', artist: 'Artist A' }, { id: 'song-b', title: 'Song B', artist: 'Artist B' }]);
  const sharedPlayback = playback ?? new PlaybackController(null);
  const sharedSettings = settings ?? new Settings();
  const sharedOrchestrator = orchestrator ?? new PlaybackOrchestrator(null, queue, sharedSongIndex, sharedSettings);
  const sharedStatsLog = statsLog ?? new StatsLog();
  const sharedFavorites = favorites ?? new Favorites();
  const sharedLyrics = lyrics ?? new LyricsStore();
  const sharedJobProgress = jobProgress ?? new EventEmitter();
  const app = createApp(queue, sharedSongIndex, sharedPlayback, adminAuth, hostInfo, sharedSettings, sharedOrchestrator, ensureThumbnail, youtubeDeps, sharedStatsLog, modePresets, downloadedVideos, sharedFavorites, sharedLyrics, sharedJobProgress);
  const server = http.createServer(app);
  const wss = attachWebSocketServer(server, queue, sharedSongIndex, sharedPlayback, sharedSettings, sharedOrchestrator, sharedJobProgress, wsOptions);
  server.listen(0);
  await once(server, 'listening');
  const { port } = server.address();
  return { queue, songIndex: sharedSongIndex, server, wss, baseUrl: `http://localhost:${port}`, wsUrl: `ws://localhost:${port}` };
}

function closeServer(server) {
  server.closeAllConnections();
  server.close();
}

// Deliberately not the global fetch(): undici's fetch keeps connections alive
// in a pooled dispatcher by default, which leaves sockets open past the end
// of each test and hangs `node --test`'s process exit. A plain http.request
// with Connection: close avoids that entirely.
function request(baseUrl, method, path, body, { token } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request(
      `${baseUrl}${path}`,
      {
        method,
        headers: {
          ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          connection: 'close',
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode, json: () => (text ? JSON.parse(text) : null) });
        });
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

test('GET /api/songs searches, GET /api/songs/:id looks up a single song', async () => {
  const songIndex = new SongIndex([
    { id: 'a', title: 'Bohemian Rhapsody', artist: 'Queen' },
    { id: 'b', title: 'Take On Me', artist: 'a-ha' },
  ]);
  const { server, baseUrl } = await startServer({ songIndex });
  try {
    const allRes = await request(baseUrl, 'GET', '/api/songs');
    assert.equal(allRes.json().length, 2);

    const searchRes = await request(baseUrl, 'GET', '/api/songs?q=bohemian');
    const results = searchRes.json();
    assert.equal(results.length, 1);
    assert.equal(results[0].id, 'a');

    const oneRes = await request(baseUrl, 'GET', '/api/songs/b');
    assert.equal(oneRes.status, 200);
    assert.equal(oneRes.json().title, 'Take On Me');

    const missingRes = await request(baseUrl, 'GET', '/api/songs/nope');
    assert.equal(missingRes.status, 404);
  } finally {
    closeServer(server);
  }
});

test('GET /api/songs and GET /api/songs/:id include hasLyrics', async () => {
  const songIndex = new SongIndex([
    { id: 'a', title: 'A', artist: 'X' },
    { id: 'b', title: 'B', artist: 'Y' },
  ]);
  const lyricsPath = path.join(os.tmpdir(), `karaoke-lyrics-route-${Date.now()}.json`);
  const lyrics = new LyricsStore({ a: { lyrics: 'la la', source: 'lrclib', fetchedAt: 1 } }, lyricsPath);
  const { server, baseUrl } = await startServer({ songIndex, lyrics });
  try {
    const res = await request(baseUrl, 'GET', '/api/songs');
    assert.deepEqual(res.json().map((s) => [s.id, s.hasLyrics]), [['a', true], ['b', false]]);

    const one = await request(baseUrl, 'GET', '/api/songs/a');
    assert.equal(one.json().hasLyrics, true);
  } finally {
    closeServer(server);
  }
});

test('GET /api/songs/:id/lyrics returns the stored lyrics text, 404 when none stored or the song is unknown', async () => {
  const songIndex = new SongIndex([{ id: 'a', title: 'A', artist: 'X' }]);
  const lyrics = new LyricsStore({ a: { lyrics: 'la la la', source: 'lrclib', fetchedAt: 1 } });
  const { server, baseUrl } = await startServer({ songIndex, lyrics });
  try {
    const found = await request(baseUrl, 'GET', '/api/songs/a/lyrics');
    assert.equal(found.status, 200);
    assert.deepEqual(found.json(), { lyrics: 'la la la' });

    const noLyrics = await request(baseUrl, 'GET', '/api/songs/b/lyrics');
    assert.equal(noLyrics.status, 404);
  } finally {
    closeServer(server);
  }
});

test('GET /api/songs?sort=recent orders by mtimeMs descending (newest first)', async () => {
  const songIndex = new SongIndex([
    { id: 'oldest', title: 'A', artist: 'X', mtimeMs: 1000 },
    { id: 'newest', title: 'B', artist: 'Y', mtimeMs: 3000 },
    { id: 'middle', title: 'C', artist: 'Z', mtimeMs: 2000 },
  ]);
  const { server, baseUrl } = await startServer({ songIndex });
  try {
    const res = await request(baseUrl, 'GET', '/api/songs?sort=recent');
    assert.deepEqual(res.json().map((s) => s.id), ['newest', 'middle', 'oldest']);
  } finally {
    closeServer(server);
  }
});

test('GET /api/songs?sort=mostPlayed orders by all-time play count descending, unplayed songs last', async () => {
  const songIndex = new SongIndex([
    { id: 'never-played', title: 'A', artist: 'X' },
    { id: 'played-once', title: 'B', artist: 'Y' },
    { id: 'played-thrice', title: 'C', artist: 'Z' },
  ]);
  const statsLog = new StatsLog([
    { songId: 'played-once', startedAt: Date.now() },
    { songId: 'played-thrice', startedAt: Date.now() },
    { songId: 'played-thrice', startedAt: Date.now() },
    { songId: 'played-thrice', startedAt: Date.now() },
  ]);
  const { server, baseUrl } = await startServer({ songIndex, statsLog });
  try {
    const res = await request(baseUrl, 'GET', '/api/songs?sort=mostPlayed');
    assert.deepEqual(res.json().map((s) => s.id), ['played-thrice', 'played-once', 'never-played']);
  } finally {
    closeServer(server);
  }
});

test('GET /api/songs with an unrecognized or missing sort leaves the existing order alone', async () => {
  const songIndex = new SongIndex([
    { id: 'a', title: 'A', artist: 'X', mtimeMs: 1000 },
    { id: 'b', title: 'B', artist: 'Y', mtimeMs: 3000 },
  ]);
  const { server, baseUrl } = await startServer({ songIndex });
  try {
    const res = await request(baseUrl, 'GET', '/api/songs?sort=bogus');
    assert.deepEqual(res.json().map((s) => s.id), ['a', 'b']);
  } finally {
    closeServer(server);
  }
});

test('GET /api/songs includes isFavorite, and GET /api/songs?sort=favorites filters to favorited songs, most-recently-favorited first', async () => {
  const songIndex = new SongIndex([
    { id: 'a', title: 'A', artist: 'X' },
    { id: 'b', title: 'B', artist: 'Y' },
    { id: 'c', title: 'C', artist: 'Z' },
  ]);
  const favorites = new Favorites({ a: 100, c: 300 });
  const { server, baseUrl } = await startServer({ songIndex, favorites });
  try {
    const all = await request(baseUrl, 'GET', '/api/songs');
    assert.deepEqual(
      all.json().map((s) => [s.id, s.isFavorite]),
      [['a', true], ['b', false], ['c', true]],
    );

    const favOnly = await request(baseUrl, 'GET', '/api/songs?sort=favorites');
    assert.deepEqual(favOnly.json().map((s) => s.id), ['c', 'a']);
  } finally {
    closeServer(server);
  }
});

test('POST/DELETE /api/favorites/:songId add/remove a favorite, both 404 for an unknown song id', async () => {
  const songIndex = new SongIndex([{ id: 'a', title: 'A', artist: 'X' }]);
  const favorites = new Favorites({}, path.join(os.tmpdir(), `karaoke-favorites-route-${Date.now()}.json`));
  const { server, baseUrl } = await startServer({ songIndex, favorites });
  try {
    const missing = await request(baseUrl, 'POST', '/api/favorites/nope');
    assert.equal(missing.status, 404);

    const added = await request(baseUrl, 'POST', '/api/favorites/a');
    assert.equal(added.status, 200);
    assert.equal((await request(baseUrl, 'GET', '/api/songs')).json()[0].isFavorite, true);

    const removedMissing = await request(baseUrl, 'DELETE', '/api/favorites/nope');
    assert.equal(removedMissing.status, 404);

    const removed = await request(baseUrl, 'DELETE', '/api/favorites/a');
    assert.equal(removed.status, 200);
    assert.equal((await request(baseUrl, 'GET', '/api/songs')).json()[0].isFavorite, false);
  } finally {
    closeServer(server);
  }
});

test('GET /api/favorites returns resolved favorited song records, most-recently-favorited first', async () => {
  const songIndex = new SongIndex([
    { id: 'a', title: 'A', artist: 'X' },
    { id: 'b', title: 'B', artist: 'Y' },
  ]);
  const favorites = new Favorites({ a: 100, b: 200 });
  const { server, baseUrl } = await startServer({ songIndex, favorites });
  try {
    const res = await request(baseUrl, 'GET', '/api/favorites');
    assert.deepEqual(res.json().map((s) => s.id), ['b', 'a']);
  } finally {
    closeServer(server);
  }
});

test('GET /api/songs/channels returns distinct library channels, sorted, omitting songs with no channel', async () => {
  const songIndex = new SongIndex([
    { id: 'a', title: 'One', artist: 'X', channel: 'ChannelB', filePath: 'D:\\Karaoke\\ChannelB\\One.mp4' },
    { id: 'b', title: 'Two', artist: 'Y', channel: 'ChannelA', filePath: 'D:\\Karaoke\\ChannelA\\Two.mp4' },
    { id: 'c', title: 'Three', artist: 'Z', channel: 'ChannelA', filePath: 'D:\\Karaoke\\ChannelA\\Three.mp4' },
    { id: 'd', title: 'Four', artist: 'W', channel: null, filePath: 'D:\\Karaoke\\Four.mp4' },
  ]);
  const { server, baseUrl } = await startServer({ songIndex });
  try {
    const res = await request(baseUrl, 'GET', '/api/songs/channels');
    assert.equal(res.status, 200);
    assert.deepEqual(res.json(), { libraryChannels: ['ChannelA', 'ChannelB'], hasDownloadedSongs: false });
  } finally {
    closeServer(server);
  }
});

test('GET /api/songs/channels excludes YouTube-download channels from libraryChannels, flags hasDownloadedSongs instead', async () => {
  const songIndex = new SongIndex([
    { id: 'a', title: 'One', artist: 'X', channel: 'ChannelA', filePath: 'D:\\Karaoke\\ChannelA\\One.mp4' },
    {
      id: 'b',
      title: 'Two',
      artist: 'Y',
      channel: 'Some One-Off Channel',
      filePath: path.join('Karaoke', 'karaoke_app-downloads', 'Some One-Off Channel', 'Two.mp4'),
    },
  ]);
  const { server, baseUrl } = await startServer({ songIndex });
  try {
    const res = await request(baseUrl, 'GET', '/api/songs/channels');
    assert.deepEqual(res.json(), { libraryChannels: ['ChannelA'], hasDownloadedSongs: true });
  } finally {
    closeServer(server);
  }
});

test('POST /api/queue adds an item, GET reflects it', async () => {
  const { server, baseUrl } = await startServer();
  try {
    const postRes = await request(baseUrl, 'POST', '/api/queue', {
      songId: 'song-a',
      addedBy: 'alice',
      avatar: 'avatar-01.jfif',
    });
    assert.equal(postRes.status, 201);
    const created = postRes.json();
    assert.equal(created.songId, 'song-a');
    assert.equal(created.addedBy, 'alice');
    assert.equal(created.avatar, 'avatar-01.jfif');

    const getRes = await request(baseUrl, 'GET', '/api/queue');
    const snapshot = getRes.json();
    assert.deepEqual(snapshot.map((i) => i.id), [created.id]);
  } finally {
    closeServer(server);
  }
});

test('GET /api/queue resolves each item to its song title/artist, not just the raw songId', async () => {
  const songIndex = new SongIndex([{ id: 'song-a', title: 'Bohemian Rhapsody', artist: 'Queen' }]);
  const { server, baseUrl, queue } = await startServer({ songIndex });
  try {
    await request(baseUrl, 'POST', '/api/queue', { songId: 'song-a' });
    queue.add('song-not-in-index');

    const snapshot = (await request(baseUrl, 'GET', '/api/queue')).json();
    assert.equal(snapshot[0].title, 'Bohemian Rhapsody');
    assert.equal(snapshot[0].artist, 'Queen');
    // Unknown songId (e.g. index rebuilt since the item was queued) falls
    // back to the raw id rather than showing nothing.
    assert.equal(snapshot[1].title, 'song-not-in-index');
    assert.equal(snapshot[1].artist, null);
  } finally {
    closeServer(server);
  }
});

test('POST /api/queue without songId returns 400', async () => {
  const { server, baseUrl } = await startServer();
  try {
    const res = await request(baseUrl, 'POST', '/api/queue', {});
    assert.equal(res.status, 400);
  } finally {
    closeServer(server);
  }
});

test('reorder conflict returns 409', async () => {
  const adminAuth = new AdminAuth('1234');
  const token = adminAuth.login('1234');
  const { server, baseUrl } = await startServer({ adminAuth });
  try {
    await request(baseUrl, 'POST', '/api/queue', { songId: 'song-a' });
    const res = await request(baseUrl, 'POST', '/api/queue/reorder', { orderedIds: ['not-a-real-id'] }, { token });
    assert.equal(res.status, 409);
  } finally {
    closeServer(server);
  }
});

// Registers 'message' with .on() (not .once()) synchronously, before 'open'
// can even fire — sidesteps the open/message ordering race documented in
// docs/testing-gotchas.md entirely, rather than relying on getting listener timing right
// per-call. Callers await inbox.waitFor(n) instead of chaining once()s.
function collectMessages(ws) {
  const messages = [];
  const waiters = [];
  ws.on('message', (raw) => {
    messages.push(JSON.parse(raw.toString()));
    while (waiters.length && messages.length >= waiters[0].count) waiters.shift().resolve();
  });
  return {
    messages,
    waitFor(count) {
      return messages.length >= count ? Promise.resolve() : new Promise((resolve) => waiters.push({ count, resolve }));
    },
  };
}

test('WebSocket clients get the initial queue and playback snapshots, then live broadcasts', async () => {
  const { server, baseUrl, wsUrl } = await startServer();
  try {
    const ws = new WebSocket(wsUrl);
    const inbox = collectMessages(ws);
    await once(ws, 'open');
    await inbox.waitFor(4);

    assert.deepEqual(inbox.messages[0], { type: 'queue', queue: [] });
    assert.deepEqual(inbox.messages[1], { type: 'playback', speed: 1, keySemitones: 0 });
    assert.deepEqual(inbox.messages[2], {
      type: 'settings',
      restrictQueueControlsToAdmin: false,
      autoAdvance: true,
      restrictPlaybackControlsToAdmin: false,
      showNowPlayingBar: true,
      showThumbnailInNowPlayingBar: true,
      nowPlayingFullscreenEnabled: true,
      youtubeDownloadsEnabled: true,
      restrictDownloadsToAdmin: false,
      installBannerEnabled: false,
      idleOverlayTemplate: 'rich',
      intermissionSeconds: 0,
      intermissionOnSkip: true,
      intermissionMuted: false,
      idleScreenMuted: false,
      singerIdentityDisplay: 'off',
      showQueueEta: false,
      showModeSelector: false,
      confirmDuplicateQueueAdd: false,
      allowHideThumbnailsToggle: false,
      showAdminPinInQrModal: false,
      logServerStats: true,
      showPartyStats: false,
      showRecommendations: false,
      showLibraryBrowse: false,
      showPersonalStats: false,
      requireSingerIdentity: false,
      allowRemoveOwnSong: false,
      duplicateVersionPicker: true,
      thumbnailsEnabled: true,
      thumbnailExtractionEnabled: true,
      thumbnailExtractionEnabledMemory: true,
      russianTransliterationSearch: true,
      showSearchResultDetails: false,
      showSearchResultChannel: true,
      showSearchResultDuration: true,
      catalogueEnabled: false,
      artistPhotosEnabled: true,
      searchFiltersEnabled: false,
      queueOrderMode: 'fifo',
      restrictPlaybackSlidersToAdmin: true,
      showJoinQrDuringPlayback: false,
      favoritesEnabled: false,
      favoriteStarBadge: true,
      lyricsEnabled: true,
    });
    assert.deepEqual(inbox.messages[3], { type: 'nowPlaying', nowPlaying: null, paused: false, volume: 100, muted: false });

    await request(baseUrl, 'POST', '/api/queue', { songId: 'song-a' });
    await inbox.waitFor(5);
    const update = inbox.messages[4];
    assert.equal(update.type, 'queue');
    assert.equal(update.queue.length, 1);
    assert.equal(update.queue[0].songId, 'song-a');

    ws.close();
    await once(ws, 'close');
  } finally {
    closeServer(server);
  }
});

test('WebSocket clients receive live settings broadcasts', async () => {
  const adminAuth = new AdminAuth('1234');
  const token = adminAuth.login('1234');
  const { server, baseUrl, wsUrl } = await startServer({ adminAuth });
  try {
    const ws = new WebSocket(wsUrl);
    const inbox = collectMessages(ws);
    await once(ws, 'open');
    await inbox.waitFor(4);

    await request(baseUrl, 'POST', '/api/settings', { restrictQueueControlsToAdmin: true }, { token });
    await inbox.waitFor(5);
    assert.deepEqual(inbox.messages[4], {
      type: 'settings',
      restrictQueueControlsToAdmin: true,
      autoAdvance: true,
      restrictPlaybackControlsToAdmin: false,
      showNowPlayingBar: true,
      showThumbnailInNowPlayingBar: true,
      nowPlayingFullscreenEnabled: true,
      youtubeDownloadsEnabled: true,
      restrictDownloadsToAdmin: false,
      installBannerEnabled: false,
      idleOverlayTemplate: 'rich',
      intermissionSeconds: 0,
      intermissionOnSkip: true,
      intermissionMuted: false,
      idleScreenMuted: false,
      singerIdentityDisplay: 'off',
      showQueueEta: false,
      showModeSelector: false,
      confirmDuplicateQueueAdd: false,
      allowHideThumbnailsToggle: false,
      showAdminPinInQrModal: false,
      logServerStats: true,
      showPartyStats: false,
      showRecommendations: false,
      showLibraryBrowse: false,
      showPersonalStats: false,
      requireSingerIdentity: false,
      allowRemoveOwnSong: false,
      duplicateVersionPicker: true,
      thumbnailsEnabled: true,
      thumbnailExtractionEnabled: true,
      thumbnailExtractionEnabledMemory: true,
      russianTransliterationSearch: true,
      showSearchResultDetails: false,
      showSearchResultChannel: true,
      showSearchResultDuration: true,
      catalogueEnabled: false,
      artistPhotosEnabled: true,
      searchFiltersEnabled: false,
      queueOrderMode: 'fifo',
      restrictPlaybackSlidersToAdmin: true,
      showJoinQrDuringPlayback: false,
      favoritesEnabled: false,
      favoriteStarBadge: true,
      lyricsEnabled: true,
    });

    ws.close();
    await once(ws, 'close');
  } finally {
    closeServer(server);
  }
});

test('a jobProgress event broadcasts a matching jobProgress WS message to every connected client', async () => {
  const { EventEmitter } = require('node:events');
  const jobProgress = new EventEmitter();
  const { server, wsUrl } = await startServer({ jobProgress });
  try {
    const ws = new WebSocket(wsUrl);
    await once(ws, 'open');
    const messages = [];
    ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
    await sleep(20); // let the initial queue/playback/settings/nowPlaying snapshot messages land first

    jobProgress.emit('progress', { progressId: 'job-1', step: 'downloading', status: 'active' });
    await sleep(20);

    const jobMessages = messages.filter((m) => m.type === 'jobProgress');
    assert.deepEqual(jobMessages, [{ type: 'jobProgress', progressId: 'job-1', step: 'downloading', status: 'active' }]);
    ws.close();
  } finally {
    closeServer(server);
  }
});

test('GET /api/modes is public and returns the preset list', async () => {
  const { server, baseUrl } = await startServer();
  try {
    const res = await request(baseUrl, 'GET', '/api/modes');
    assert.equal(res.status, 200);
    const modes = res.json();
    assert.ok(Array.isArray(modes));
    assert.ok(modes.some((m) => m.id === 'non-stop-karaoke'));
    for (const mode of modes) {
      assert.equal(typeof mode.id, 'string');
      assert.equal(typeof mode.nameKey, 'string');
      assert.equal(typeof mode.settings, 'object');
    }
  } finally {
    closeServer(server);
  }
});

test('POST /api/modes saves the current live settings as a named custom preset, requires admin, and GET /api/modes then includes it', async () => {
  const adminAuth = new AdminAuth('1234');
  const token = adminAuth.login('1234');
  const settings = new Settings();
  const modePresets = new CustomModePresets([], path.join(os.tmpdir(), `karaoke-test-mode-presets-${Date.now()}.json`));
  const { server, baseUrl } = await startServer({ adminAuth, settings, modePresets });
  try {
    // Requires admin.
    const unauthed = await request(baseUrl, 'POST', '/api/modes', { name: 'Late Night' });
    assert.equal(unauthed.status, 401);

    // Missing name is rejected.
    const noName = await request(baseUrl, 'POST', '/api/modes', {}, { token });
    assert.equal(noName.status, 400);

    // Captures live settings state, not the request body.
    await request(baseUrl, 'POST', '/api/settings', { autoAdvance: false, intermissionSeconds: 12 }, { token });
    const created = await request(baseUrl, 'POST', '/api/modes', { name: 'Late Night' }, { token });
    assert.equal(created.status, 201);
    const preset = created.json();
    assert.equal(preset.id, 'custom-late-night');
    assert.equal(preset.name, 'Late Night');
    assert.equal(preset.custom, true);
    assert.equal(preset.settings.autoAdvance, false);
    assert.equal(preset.settings.intermissionSeconds, 12);
    assert.ok(!('showModeSelector' in preset.settings), 'a preset must never carry the meta showModeSelector flag');

    const modes = (await request(baseUrl, 'GET', '/api/modes')).json();
    assert.ok(modes.some((m) => m.id === 'custom-late-night'));
  } finally {
    closeServer(server);
  }
});

test('DELETE /api/modes/:id removes a custom preset, requires admin, and 404s for an unknown/built-in id', async () => {
  const adminAuth = new AdminAuth('1234');
  const token = adminAuth.login('1234');
  const modePresets = new CustomModePresets([], path.join(os.tmpdir(), `karaoke-test-mode-presets-${Date.now()}-b.json`));
  const { server, baseUrl } = await startServer({ adminAuth, modePresets });
  try {
    const created = (await request(baseUrl, 'POST', '/api/modes', { name: 'Party' }, { token })).json();

    // Requires admin.
    const unauthed = await request(baseUrl, 'DELETE', `/api/modes/${created.id}`);
    assert.equal(unauthed.status, 401);

    // A built-in preset's id can never be deleted (it isn't in the store).
    const builtIn = await request(baseUrl, 'DELETE', '/api/modes/non-stop-karaoke', undefined, { token });
    assert.equal(builtIn.status, 404);

    const deleted = await request(baseUrl, 'DELETE', `/api/modes/${created.id}`, undefined, { token });
    assert.equal(deleted.status, 204);

    const modes = (await request(baseUrl, 'GET', '/api/modes')).json();
    assert.ok(!modes.some((m) => m.id === created.id));

    // Deleting again 404s.
    const again = await request(baseUrl, 'DELETE', `/api/modes/${created.id}`, undefined, { token });
    assert.equal(again.status, 404);
  } finally {
    closeServer(server);
  }
});

test('speed/key/volume/mute are gated by restrictPlaybackSlidersToAdmin (default true, unlike restrictPlaybackControlsToAdmin)', async () => {
  const adminAuth = new AdminAuth('1234');
  const token = adminAuth.login('1234');
  const { server, baseUrl } = await startServer({ adminAuth });
  try {
    const noToken = await request(baseUrl, 'POST', '/api/playback/speed', { speed: 1.2 });
    assert.equal(noToken.status, 401, 'restricted by default, same as speed/key always were before this setting existed');

    const withToken = await request(baseUrl, 'POST', '/api/playback/speed', { speed: 1.2 }, { token });
    assert.equal(withToken.status, 503, 'past the auth gate, fails at the (absent) mpv step instead — no fake mpv wired in this test');

    const volNoToken = await request(baseUrl, 'POST', '/api/playback/volume', { volume: 50 });
    assert.equal(volNoToken.status, 401);
    const muteNoToken = await request(baseUrl, 'POST', '/api/playback/mute', { muted: true });
    assert.equal(muteNoToken.status, 401);

    await request(baseUrl, 'POST', '/api/settings', { restrictPlaybackSlidersToAdmin: false }, { token });
    const volOpen = await request(baseUrl, 'POST', '/api/playback/volume', { volume: 50 }, {});
    assert.equal(volOpen.status, 200, 'opened up once the admin turns the restriction off');
  } finally {
    closeServer(server);
  }
});

test('POST /api/playback/volume and /mute validate input and roundtrip through GET /api/playback', async () => {
  const adminAuth = new AdminAuth('1234');
  const token = adminAuth.login('1234');
  const { server, baseUrl } = await startServer({ adminAuth });
  try {
    const badVolume = await request(baseUrl, 'POST', '/api/playback/volume', { volume: 150 }, { token });
    assert.equal(badVolume.status, 400);
    const badMute = await request(baseUrl, 'POST', '/api/playback/mute', { muted: 'yes' }, { token });
    assert.equal(badMute.status, 400);

    const volRes = await request(baseUrl, 'POST', '/api/playback/volume', { volume: 40 }, { token });
    assert.equal(volRes.status, 200);
    assert.equal(volRes.json().volume, 40);

    const muteRes = await request(baseUrl, 'POST', '/api/playback/mute', { muted: true }, { token });
    assert.equal(muteRes.status, 200);
    assert.equal(muteRes.json().muted, true);

    const getRes = await request(baseUrl, 'GET', '/api/playback');
    assert.equal(getRes.json().volume, 40);
    assert.equal(getRes.json().muted, true);
  } finally {
    closeServer(server);
  }
});

test('playback endpoints: state roundtrip, validation, and mpv-unavailable handling', async () => {
  const calls = [];
  const fakeMpv = {
    setProperty: async (name, value) => calls.push(['setProperty', name, value]),
    sendCommand: async (command) => calls.push(['sendCommand', command]),
  };
  const playback = new PlaybackController(fakeMpv);
  const adminAuth = new AdminAuth('1234');
  const token = adminAuth.login('1234');
  const { server, baseUrl, wsUrl } = await startServer({ playback, adminAuth });
  try {
    const ws = new WebSocket(wsUrl);
    const inbox = collectMessages(ws);
    await once(ws, 'open');
    await inbox.waitFor(4);

    const speedRes = await request(baseUrl, 'POST', '/api/playback/speed', { speed: 1.5 }, { token });
    assert.equal(speedRes.status, 200);
    assert.deepEqual(speedRes.json(), { speed: 1.5, keySemitones: 0 });

    const keyRes = await request(baseUrl, 'POST', '/api/playback/key', { semitones: -3 }, { token });
    assert.equal(keyRes.status, 200);
    assert.deepEqual(keyRes.json(), { speed: 1.5, keySemitones: -3 });

    const getRes = await request(baseUrl, 'GET', '/api/playback');
    assert.deepEqual(getRes.json(), { speed: 1.5, keySemitones: -3, nowPlaying: null, paused: false, volume: 100, muted: false });

    const badRes = await request(baseUrl, 'POST', '/api/playback/speed', { speed: 99 }, { token });
    assert.equal(badRes.status, 400);

    // Both changes should have broadcast over the already-open WS connection.
    await inbox.waitFor(6);
    assert.deepEqual(inbox.messages[4], { type: 'playback', speed: 1.5, keySemitones: 0 });
    assert.deepEqual(inbox.messages[5], { type: 'playback', speed: 1.5, keySemitones: -3 });

    ws.close();
    await once(ws, 'close');
  } finally {
    closeServer(server);
  }
});

// Lets the browser side (public/app.js) tell "quiet, nothing happening"
// apart from "the connection silently died" — a WiFi drop that never resets
// the TCP session fires no 'close'/'error' event at all, so with zero real
// state changes the client would otherwise wait forever with nothing to
// notice by. heartbeatIntervalMs is injectable (see attachWebSocketServer)
// so this doesn't need to wait out the real ~15s cadence.
test('WebSocket clients receive a periodic heartbeat broadcast', async () => {
  const { server, wsUrl } = await startServer({ wsOptions: { heartbeatIntervalMs: 30 } });
  try {
    const ws = new WebSocket(wsUrl);
    const inbox = collectMessages(ws);
    await once(ws, 'open');
    await inbox.waitFor(5); // the usual 4-message burst, plus at least one heartbeat
    const heartbeat = inbox.messages.find((m) => m.type === 'heartbeat');
    assert.ok(heartbeat, 'expected a {type: "heartbeat"} broadcast');
    assert.equal(typeof heartbeat.t, 'number');
    ws.close();
    await once(ws, 'close');
  } finally {
    closeServer(server);
  }
});

// The server-side counterpart to the heartbeat above: a client that vanishes
// without a clean close (WiFi drop, not a graceful tab close) never fires
// 'close' on its own, so without this it would linger in wss.clients forever
// — inflating the idle screen's "N connected" count and leaking memory over
// a long party. ws.pause() (public API, not a private socket hack) stops the
// client from processing anything the server sends it, including the ping
// frame it would otherwise auto-reply to with a pong — simulating exactly
// that kind of silent death.
test('a WebSocket client that stops responding to pings gets pruned from wss.clients', async () => {
  const { server, wss, wsUrl } = await startServer({ wsOptions: { heartbeatIntervalMs: 30 } });
  try {
    const ws = new WebSocket(wsUrl);
    await once(ws, 'open');
    assert.equal(wss.clients.size, 1);
    ws.pause();
    // Tick 1 (~30ms): server pings, the paused client never pongs back.
    // Tick 2: server sees isAlive still false from tick 1 and terminates it.
    await sleep(30 * 4);
    assert.equal(wss.clients.size, 0);
    // The client socket is paused, so it never observes the server's close
    // frame/FIN and its own TCP handle would otherwise leak for the rest of
    // the process's life (found via process.getActiveResourcesInfo() still
    // showing 5 live TCPSocketWraps minutes after every other test in this
    // file had finished) — terminate() force-closes it without needing the
    // client to read anything first.
    ws.terminate();
  } finally {
    closeServer(server);
  }
});

test('playback endpoints return 503 when mpv is not connected (with a valid admin token)', async () => {
  const playback = new PlaybackController(null);
  const adminAuth = new AdminAuth('1234');
  const token = adminAuth.login('1234');
  const { server, baseUrl } = await startServer({ playback, adminAuth });
  try {
    const res = await request(baseUrl, 'POST', '/api/playback/speed', { speed: 1.2 }, { token });
    assert.equal(res.status, 503);
  } finally {
    closeServer(server);
  }
});

test('adding a song auto-loads it via the orchestrator and broadcasts nowPlaying', async () => {
  const calls = [];
  const fakeMpv = new EventEmitter();
  fakeMpv.setProperty = async () => {};
  fakeMpv.sendCommand = async (command) => {
    calls.push(command);
    return null;
  };
  const songIndex = new SongIndex([{ id: 'song-a', filePath: 'C:\\media\\A.mp4', title: 'Song A', artist: 'Artist A' }]);
  const settings = new Settings();
  const queue = new Queue();
  const playback = new PlaybackController(fakeMpv);
  const orchestrator = new PlaybackOrchestrator(fakeMpv, queue, songIndex, settings);
  const app = createApp(queue, songIndex, playback, new AdminAuth(), undefined, settings, orchestrator);
  const server = http.createServer(app);
  attachWebSocketServer(server, queue, songIndex, playback, settings, orchestrator);
  server.listen(0);
  await once(server, 'listening');
  const baseUrl = `http://localhost:${server.address().port}`;
  const wsUrl = `ws://localhost:${server.address().port}`;
  try {
    const ws = new WebSocket(wsUrl);
    const inbox = collectMessages(ws);
    await once(ws, 'open');
    await inbox.waitFor(4);

    await request(baseUrl, 'POST', '/api/queue', { songId: 'song-a' });
    await inbox.waitFor(6); // queue update (now empty again) + nowPlaying update
    const nowPlayingMsg = inbox.messages.find((m) => m.type === 'nowPlaying' && m.nowPlaying);
    assert.equal(nowPlayingMsg.nowPlaying.songId, 'song-a');
    assert.deepEqual(calls, [['loadfile', 'C:\\media\\A.mp4', 'replace']]);

    const getRes = await request(baseUrl, 'GET', '/api/playback');
    assert.equal(getRes.json().nowPlaying.songId, 'song-a');

    ws.close();
    await once(ws, 'close');
  } finally {
    closeServer(server);
  }
});

// Regression test for a reported bug: a queue row for the now-playing song stayed visible even with the
// now-playing bar shown (which suppresses any special queue row entirely —
// see public/app.js's showNowPlayingRow gate), meaning the client's queue
// state still listed the started song. Root cause: PlaybackOrchestrator's
// own internal queue listener (registered first, at construction) reenters
// queue.remove() from inside #tryAdvance() while this file's 'queue'
// broadcast listener (src/server.js) is still mid-dispatch for the ORIGINAL
// queue.add() emit — so that listener gets called a second time with the
// snapshot argument captured before the removal, now stale. Asserts every
// broadcast queue message reflects live state: once nowPlaying reports a
// song, no later queue message may still list it.
test('adding to an idle, auto-advancing queue never broadcasts a stale queue snapshot that re-lists the now-playing song', async () => {
  const calls = [];
  const fakeMpv = new EventEmitter();
  fakeMpv.setProperty = async () => {};
  fakeMpv.sendCommand = async (command) => {
    calls.push(command);
    return null;
  };
  const songIndex = new SongIndex([{ id: 'song-a', filePath: 'C:\\media\\A.mp4', title: 'Song A', artist: 'Artist A' }]);
  const settings = new Settings();
  const queue = new Queue();
  const playback = new PlaybackController(fakeMpv);
  // Constructed before createApp()/attachWebSocketServer(), same order as
  // main()'s real boot sequence (src/server.js) — the orchestrator's
  // internal queue listener must already be registered before this file's
  // own broadcast listener for the reentrancy this test guards against to
  // occur at all.
  const orchestrator = new PlaybackOrchestrator(fakeMpv, queue, songIndex, settings);
  const app = createApp(queue, songIndex, playback, new AdminAuth(), undefined, settings, orchestrator);
  const server = http.createServer(app);
  attachWebSocketServer(server, queue, songIndex, playback, settings, orchestrator);
  server.listen(0);
  await once(server, 'listening');
  const baseUrl = `http://localhost:${server.address().port}`;
  const wsUrl = `ws://localhost:${server.address().port}`;
  try {
    const ws = new WebSocket(wsUrl);
    const inbox = collectMessages(ws);
    await once(ws, 'open');
    await inbox.waitFor(4);

    await request(baseUrl, 'POST', '/api/queue', { songId: 'song-a' });
    // Deterministic wait, not a fixed sleep: the fix (src/server.js's
    // queue.on('change') listener) still re-broadcasts one redundant-but-
    // correct queue snapshot after the reentrant emit this test guards
    // against (see the comment above) — 4 initial + queue:[] (from the
    // nested remove) + nowPlaying + queue:[] (redundant re-delivery of the
    // now-stale-argument listener, now reading live state instead). Waiting
    // for the exact count instead of a blind timer avoids closing the
    // connection while the server still has that last write in flight — a
    // real flakiness source caught here (an intermittent process hang after
    // all tests passed, traced to this).
    await inbox.waitFor(7);

    let lastQueueSongIds = [];
    let nowPlayingSongId = null;
    for (const msg of inbox.messages.slice(4)) {
      if (msg.type === 'queue') lastQueueSongIds = msg.queue.map((item) => item.songId);
      if (msg.type === 'nowPlaying') nowPlayingSongId = msg.nowPlaying?.songId ?? null;
      if (nowPlayingSongId) {
        assert.ok(
          !lastQueueSongIds.includes(nowPlayingSongId),
          `queue broadcast still lists now-playing song ${nowPlayingSongId} after it started (messages so far: ${JSON.stringify(inbox.messages.slice(4))})`,
        );
      }
    }
    assert.equal(nowPlayingSongId, 'song-a', 'sanity: the song should actually have started');

    ws.close();
    await once(ws, 'close');
  } finally {
    closeServer(server);
  }
});

function makeFakeMpv() {
  // A real EventEmitter, not a plain object — the orchestrator subscribes
  // to 'event' on whatever mpv client it's given (see src/mpv.js's real
  // MpvClient, which also extends EventEmitter).
  const fakeMpv = new EventEmitter();
  fakeMpv.sendCommand = async () => null;
  fakeMpv.setProperty = async () => null;
  return fakeMpv;
}

test('POST /api/playback/next is open to everyone by default and skips the current song', async () => {
  const fakeMpv = makeFakeMpv();
  const songIndex = new SongIndex([
    { id: 'song-a', filePath: 'C:\\media\\A.mp4', title: 'Song A', artist: null },
    { id: 'song-b', filePath: 'C:\\media\\B.mp4', title: 'Song B', artist: null },
  ]);
  const settings = new Settings();
  const adminAuth = new AdminAuth('1234');
  const queue = new Queue();
  const orchestrator = new PlaybackOrchestrator(fakeMpv, queue, songIndex, settings);
  const { server, baseUrl } = await startServer({ queue, songIndex, adminAuth, settings, orchestrator });
  try {
    await request(baseUrl, 'POST', '/api/queue', { songId: 'song-a' });
    await request(baseUrl, 'POST', '/api/queue', { songId: 'song-b' });
    await new Promise((r) => setImmediate(r));
    assert.equal(orchestrator.getState().nowPlaying.songId, 'song-a');

    // No token needed — restrictPlaybackControlsToAdmin defaults to false.
    const res = await request(baseUrl, 'POST', '/api/playback/next');
    assert.equal(res.status, 200);

    // next() sends 'stop'; the real MpvClient would then emit its own
    // end-file event once mpv confirms it, which is what actually advances
    // — simulate mpv confirming it here.
    fakeMpv.emit('event', { event: 'end-file', reason: 'stop' });
    await new Promise((r) => setImmediate(r));
    assert.equal(orchestrator.getState().nowPlaying.songId, 'song-b');
  } finally {
    closeServer(server);
  }
});

test('an admin can restrict play/pause/next to admins only via restrictPlaybackControlsToAdmin', async () => {
  const fakeMpv = makeFakeMpv();
  const songIndex = new SongIndex([{ id: 'song-a', filePath: 'C:\\media\\A.mp4', title: 'Song A', artist: null }]);
  const settings = new Settings();
  const adminAuth = new AdminAuth('1234');
  const token = adminAuth.login('1234');
  const queue = new Queue();
  const orchestrator = new PlaybackOrchestrator(fakeMpv, queue, songIndex, settings);
  const { server, baseUrl } = await startServer({ queue, songIndex, adminAuth, settings, orchestrator });
  try {
    await request(baseUrl, 'POST', '/api/queue', { songId: 'song-a' });
    await new Promise((r) => setImmediate(r));

    const restrict = await request(
      baseUrl,
      'POST',
      '/api/settings',
      { restrictPlaybackControlsToAdmin: true },
      { token },
    );
    assert.equal(restrict.status, 200);

    const noToken = await request(baseUrl, 'POST', '/api/playback/next');
    assert.equal(noToken.status, 401);
    const noTokenPause = await request(baseUrl, 'POST', '/api/playback/pause', { paused: true });
    assert.equal(noTokenPause.status, 401);

    const withToken = await request(baseUrl, 'POST', '/api/playback/next', undefined, { token });
    assert.equal(withToken.status, 200);
  } finally {
    closeServer(server);
  }
});

test('POST /api/playback/pause pauses/resumes and is open to everyone by default', async () => {
  const fakeMpv = makeFakeMpv();
  const songIndex = new SongIndex([{ id: 'song-a', filePath: 'C:\\media\\A.mp4', title: 'Song A', artist: null }]);
  const settings = new Settings();
  const queue = new Queue();
  const orchestrator = new PlaybackOrchestrator(fakeMpv, queue, songIndex, settings);
  const { server, baseUrl } = await startServer({ queue, songIndex, settings, orchestrator });
  try {
    await request(baseUrl, 'POST', '/api/queue', { songId: 'song-a' });
    await new Promise((r) => setImmediate(r));

    const pauseRes = await request(baseUrl, 'POST', '/api/playback/pause', { paused: true });
    assert.equal(pauseRes.status, 200);
    assert.equal(pauseRes.json().paused, true);

    const badRes = await request(baseUrl, 'POST', '/api/playback/pause', { paused: 'yes' });
    assert.equal(badRes.status, 400);
  } finally {
    closeServer(server);
  }
});

test('speed/key stay unconditionally admin-gated regardless of the queue-controls setting', async () => {
  const adminAuth = new AdminAuth('1234');
  const { server, baseUrl } = await startServer({ adminAuth });
  try {
    const noToken = await request(baseUrl, 'POST', '/api/playback/speed', { speed: 1.2 });
    assert.equal(noToken.status, 401);
    const badToken = await request(baseUrl, 'POST', '/api/playback/key', { semitones: 2 }, { token: 'not-a-real-token' });
    assert.equal(badToken.status, 401);

    // Unauthenticated actions that were never gated stay open.
    const searchRes = await request(baseUrl, 'GET', '/api/songs');
    assert.equal(searchRes.status, 200);
    const addRes = await request(baseUrl, 'POST', '/api/queue', { songId: 'song-a' });
    assert.equal(addRes.status, 201);
  } finally {
    closeServer(server);
  }
});

test('queue reorder/remove are open to everyone by default (restrictQueueControlsToAdmin defaults to false)', async () => {
  const { server, baseUrl } = await startServer();
  try {
    const created = (await request(baseUrl, 'POST', '/api/queue', { songId: 'song-a' })).json();
    const removeRes = await request(baseUrl, 'DELETE', `/api/queue/${created.id}`);
    assert.equal(removeRes.status, 204);

    const reorderRes = await request(baseUrl, 'POST', '/api/queue/reorder', { orderedIds: [] });
    assert.equal(reorderRes.status, 200);
  } finally {
    closeServer(server);
  }
});

test('an admin can restrict queue reorder/remove to admins only via POST /api/settings', async () => {
  const adminAuth = new AdminAuth('1234');
  const token = adminAuth.login('1234');
  const settings = new Settings();
  const { server, baseUrl } = await startServer({ adminAuth, settings });
  try {
    const DEFAULT_SETTINGS = {
      restrictQueueControlsToAdmin: false,
      autoAdvance: true,
      restrictPlaybackControlsToAdmin: false,
      showNowPlayingBar: true,
      showThumbnailInNowPlayingBar: true,
      nowPlayingFullscreenEnabled: true,
      youtubeDownloadsEnabled: true,
      restrictDownloadsToAdmin: false,
      installBannerEnabled: false,
      idleOverlayTemplate: 'rich',
      intermissionSeconds: 0,
      intermissionOnSkip: true,
      intermissionMuted: false,
      idleScreenMuted: false,
      singerIdentityDisplay: 'off',
      showQueueEta: false,
      showModeSelector: false,
      confirmDuplicateQueueAdd: false,
      allowHideThumbnailsToggle: false,
      showAdminPinInQrModal: false,
      logServerStats: true,
      showPartyStats: false,
      showRecommendations: false,
      showLibraryBrowse: false,
      showPersonalStats: false,
      requireSingerIdentity: false,
      allowRemoveOwnSong: false,
      duplicateVersionPicker: true,
      thumbnailsEnabled: true,
      thumbnailExtractionEnabled: true,
      thumbnailExtractionEnabledMemory: true,
      russianTransliterationSearch: true,
      showSearchResultDetails: false,
      showSearchResultChannel: true,
      showSearchResultDuration: true,
      catalogueEnabled: false,
      artistPhotosEnabled: true,
      searchFiltersEnabled: false,
      queueOrderMode: 'fifo',
      restrictPlaybackSlidersToAdmin: true,
      showJoinQrDuringPlayback: false,
      favoritesEnabled: false,
      favoriteStarBadge: true,
      lyricsEnabled: true,
    };

    // GET /api/settings is public.
    assert.deepEqual((await request(baseUrl, 'GET', '/api/settings')).json(), DEFAULT_SETTINGS);

    // Changing it requires admin auth.
    const unauthedChange = await request(baseUrl, 'POST', '/api/settings', { restrictQueueControlsToAdmin: true });
    assert.equal(unauthedChange.status, 401);

    const changeRes = await request(baseUrl, 'POST', '/api/settings', { restrictQueueControlsToAdmin: true }, { token });
    assert.equal(changeRes.status, 200);
    assert.deepEqual(changeRes.json(), { ...DEFAULT_SETTINGS, restrictQueueControlsToAdmin: true });
    assert.deepEqual((await request(baseUrl, 'GET', '/api/settings')).json(), {
      ...DEFAULT_SETTINGS,
      restrictQueueControlsToAdmin: true,
    });

    // Now reorder/remove require admin auth too.
    const created = (await request(baseUrl, 'POST', '/api/queue', { songId: 'song-a' })).json();
    const removeNoToken = await request(baseUrl, 'DELETE', `/api/queue/${created.id}`);
    assert.equal(removeNoToken.status, 401);
    const removeWithToken = await request(baseUrl, 'DELETE', `/api/queue/${created.id}`, undefined, { token });
    assert.equal(removeWithToken.status, 204);

    // Invalid setting value is rejected.
    const badValue = await request(baseUrl, 'POST', '/api/settings', { restrictQueueControlsToAdmin: 'yes' }, { token });
    assert.equal(badValue.status, 400);
  } finally {
    closeServer(server);
  }
});

test('settings.allowRemoveOwnSong lets a guest remove a queue item whose deviceId matches their own, bypassing restrictQueueControlsToAdmin', async () => {
  const adminAuth = new AdminAuth('1234');
  const token = adminAuth.login('1234');
  const settings = new Settings({ restrictQueueControlsToAdmin: true, allowRemoveOwnSong: true });
  const { server, baseUrl } = await startServer({ adminAuth, settings });
  try {
    const mine = (await request(baseUrl, 'POST', '/api/queue', { songId: 'song-a', deviceId: 'device-mine' })).json();
    const theirs = (await request(baseUrl, 'POST', '/api/queue', { songId: 'song-b', deviceId: 'device-theirs' })).json();

    // No matching deviceId at all: falls through to the normal admin gate, still 401.
    const noDeviceId = await request(baseUrl, 'DELETE', `/api/queue/${mine.id}`);
    assert.equal(noDeviceId.status, 401);

    // Wrong deviceId: also falls through to the admin gate, still 401.
    const wrongDeviceId = await request(baseUrl, 'DELETE', `/api/queue/${mine.id}`, { deviceId: 'device-theirs' });
    assert.equal(wrongDeviceId.status, 401);

    // Matching deviceId: bypasses the admin gate entirely, no token needed.
    const ownRemoval = await request(baseUrl, 'DELETE', `/api/queue/${mine.id}`, { deviceId: 'device-mine' });
    assert.equal(ownRemoval.status, 204);

    // Someone else's item still needs admin auth even with the setting on.
    const otherRemovalNoToken = await request(baseUrl, 'DELETE', `/api/queue/${theirs.id}`, { deviceId: 'device-mine' });
    assert.equal(otherRemovalNoToken.status, 401);
    const otherRemovalWithToken = await request(baseUrl, 'DELETE', `/api/queue/${theirs.id}`, undefined, { token });
    assert.equal(otherRemovalWithToken.status, 204);
  } finally {
    closeServer(server);
  }
});

test('admin login flow: correct PIN issues a working token, wrong PIN is rejected, session check reflects both', async () => {
  const adminAuth = new AdminAuth('4242');
  const { server, baseUrl } = await startServer({ adminAuth });
  try {
    const wrongLogin = await request(baseUrl, 'POST', '/api/admin/login', { pin: '0000' });
    assert.equal(wrongLogin.status, 401);

    const rightLogin = await request(baseUrl, 'POST', '/api/admin/login', { pin: '4242' });
    assert.equal(rightLogin.status, 200);
    const { token } = rightLogin.json();
    assert.equal(typeof token, 'string');

    const sessionWithToken = await request(baseUrl, 'GET', '/api/admin/session', undefined, { token });
    assert.equal(sessionWithToken.status, 200);

    const sessionWithoutToken = await request(baseUrl, 'GET', '/api/admin/session');
    assert.equal(sessionWithoutToken.status, 401);

    // Now actually use the token on a gated route, end to end.
    const reorderRes = await request(baseUrl, 'POST', '/api/queue/reorder', { orderedIds: [] }, { token });
    assert.equal(reorderRes.status, 200);
  } finally {
    closeServer(server);
  }
});

// The host machine's own control-center tab
// should be admin with no PIN step at all. AdminAuth's trustLoopback option
// (only main() in server.js turns it on for a real boot, see src/auth.js)
// is what implements this — every request this test suite makes already
// arrives over loopback (baseUrl is http://localhost:<port>), so enabling
// it here is a real end-to-end exercise of the exact mechanism a real host
// tab relies on, not just the unit-level check in test/auth.test.js.
test('a trustLoopback AdminAuth admits admin-gated requests with no token at all, over a real loopback connection', async () => {
  const adminAuth = new AdminAuth('4242', { trustLoopback: true });
  const { server, baseUrl } = await startServer({ adminAuth });
  try {
    const sessionNoToken = await request(baseUrl, 'GET', '/api/admin/session');
    assert.equal(sessionNoToken.status, 200);

    const reorderNoToken = await request(baseUrl, 'POST', '/api/queue/reorder', { orderedIds: [] });
    assert.equal(reorderNoToken.status, 200);

    const speedNoToken = await request(baseUrl, 'POST', '/api/playback/speed', { speed: 1.1 });
    assert.equal(speedNoToken.status, 503); // mpv not connected in this test, but past the auth gate.
  } finally {
    closeServer(server);
  }
});

test('GET /api/songs/:id/thumbnail is 404 for a song without hasThumbnail', async () => {
  const songIndex = new SongIndex([{ id: 'song-a', title: 'Song A', artist: null, hasThumbnail: false }]);
  const { server, baseUrl } = await startServer({ songIndex });
  try {
    const res = await request(baseUrl, 'GET', '/api/songs/song-a/thumbnail');
    assert.equal(res.status, 404);
  } finally {
    closeServer(server);
  }
});

test('GET /api/songs/:id/thumbnail is 404 for an unknown song id', async () => {
  const { server, baseUrl } = await startServer();
  try {
    const res = await request(baseUrl, 'GET', '/api/songs/does-not-exist/thumbnail');
    assert.equal(res.status, 404);
  } finally {
    closeServer(server);
  }
});

test('GET /api/songs/:id/thumbnail serves the extracted file for a song that has one', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-thumb-route-'));
  try {
    const thumbPath = path.join(dir, 'thumb.jpg');
    await fs.writeFile(thumbPath, 'fake-jpg-bytes');
    const songIndex = new SongIndex([
      { id: 'song-a', title: 'Song A', artist: null, hasThumbnail: true, thumbnailStreamIndex: 1 },
    ]);
    const ensureThumbnail = async (song) => (song.id === 'song-a' ? thumbPath : null);
    const { server, baseUrl } = await startServer({ songIndex, ensureThumbnail });
    try {
      const res = await request(baseUrl, 'GET', '/api/songs/song-a/thumbnail');
      assert.equal(res.status, 200);
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('GET /api/songs/:id/thumbnail passes thumbnailExtractionEnabled through to ensureThumbnail as allowExtraction', async () => {
  const songIndex = new SongIndex([
    { id: 'song-a', title: 'Song A', artist: null, hasThumbnail: true, thumbnailStreamIndex: 1 },
  ]);
  const settings = new Settings();
  const calls = [];
  const ensureThumbnail = async (song, opts) => {
    calls.push(opts);
    return null;
  };
  const { server, baseUrl } = await startServer({ songIndex, ensureThumbnail, settings });
  try {
    await request(baseUrl, 'GET', '/api/songs/song-a/thumbnail');
    assert.deepEqual(calls[0], { allowExtraction: true });

    settings.update({ thumbnailExtractionEnabled: false });
    await request(baseUrl, 'GET', '/api/songs/song-a/thumbnail');
    assert.deepEqual(calls[1], { allowExtraction: false });
  } finally {
    closeServer(server);
  }
});

// Regression test for the asyncRoute() wrapper: before it existed, an async
// route handler that rejected (Express 4 doesn't forward that to error
// middleware on its own) left the request hanging forever with no response —
// exactly this failure already happened for real on POST /api/youtube/download via ensureThumbnailExtracted's
// unguarded fs.mkdir. A test awaiting a genuinely hung response would itself
// hang, so this instead asserts the positive: the request actually resolves,
// with a JSON 500, rather than timing out.
test('GET /api/songs/:id/thumbnail returns a JSON 500 instead of hanging when ensureThumbnail rejects', async () => {
  const songIndex = new SongIndex([{ id: 'song-a', title: 'Song A', artist: null, hasThumbnail: true, thumbnailStreamIndex: 1 }]);
  const ensureThumbnail = async () => {
    throw new Error('disk full');
  };
  const { server, baseUrl } = await startServer({ songIndex, ensureThumbnail });
  try {
    const res = await request(baseUrl, 'GET', '/api/songs/song-a/thumbnail');
    assert.equal(res.status, 500);
    assert.equal(res.json().error, 'internal server error');
  } finally {
    closeServer(server);
  }
});

test('POST /api/playback/next returns a JSON 500 instead of hanging when orchestrator.next() rejects', async () => {
  const orchestrator = new PlaybackOrchestrator(null, new Queue(), new SongIndex(), new Settings());
  orchestrator.next = async () => {
    throw new Error('mpv wedged');
  };
  const { server, baseUrl } = await startServer({ orchestrator });
  try {
    const res = await request(baseUrl, 'POST', '/api/playback/next');
    assert.equal(res.status, 500);
    assert.equal(res.json().error, 'internal server error');
  } finally {
    closeServer(server);
  }
});

test('POST /api/queue accepts and stores an optional deviceId', async () => {
  const { server, baseUrl, queue } = await startServer();
  try {
    const res = await request(baseUrl, 'POST', '/api/queue', { songId: 'song-a', deviceId: 'device-123' });
    assert.equal(res.status, 201);
    assert.equal(queue.snapshot()[0].deviceId, 'device-123');
  } finally {
    closeServer(server);
  }
});

test('GET /api/stats/party is public and returns real aggregates', async () => {
  const statsLog = new StatsLog([
    { songId: 'song-a', title: 'Song A', artist: 'Artist A', duration: 200, deviceId: 'd1', addedBy: null, startedAt: Date.now() },
  ]);
  const { server, baseUrl } = await startServer({ statsLog });
  try {
    const res = await request(baseUrl, 'GET', '/api/stats/party');
    assert.equal(res.status, 200);
    assert.equal(res.json().totalPlaysAllTime, 1);
  } finally {
    closeServer(server);
  }
});

test('GET /api/stats/personal requires a deviceId and scopes to it', async () => {
  const statsLog = new StatsLog([
    { songId: 'song-a', title: 'Song A', artist: 'Artist A', duration: 200, deviceId: 'mine', addedBy: null, startedAt: Date.now() },
    { songId: 'song-b', title: 'Song B', artist: 'Artist B', duration: 200, deviceId: 'someone-else', addedBy: null, startedAt: Date.now() },
  ]);
  const { server, baseUrl } = await startServer({ statsLog });
  try {
    const missing = await request(baseUrl, 'GET', '/api/stats/personal');
    assert.equal(missing.status, 400);

    const res = await request(baseUrl, 'GET', '/api/stats/personal?deviceId=mine');
    assert.equal(res.status, 200);
    assert.equal(res.json().totalSongs, 1);
  } finally {
    closeServer(server);
  }
});

test('stats management routes are admin-only and delete/import/export the log', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-stats-admin-'));
  const at = (day, hour) => new Date(2026, 8, day, hour).getTime(); // host-local, like the date picker
  const play = (songId, startedAt) => ({ songId, title: songId, artist: null, duration: 1, deviceId: 'd', addedBy: null, startedAt });
  const statsLog = new StatsLog([play('a', at(13, 23)), play('b', at(14, 0)), play('a', at(14, 23)), play('c', at(15, 0))], path.join(dir, 'log.jsonl'));
  const adminAuth = new AdminAuth('1234');
  const token = adminAuth.login('1234');
  const { server, baseUrl } = await startServer({ adminAuth, statsLog });
  const postText = (text) => new Promise((resolve, reject) => {
    const req = http.request(`${baseUrl}/api/stats/import`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain', authorization: `Bearer ${token}`, connection: 'close' },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.end(text);
  });
  try {
    assert.equal((await request(baseUrl, 'DELETE', '/api/stats')).status, 401);
    assert.equal((await request(baseUrl, 'GET', '/api/stats/export')).status, 401);

    const exported = (await request(baseUrl, 'GET', '/api/stats/export', undefined, { token })).json();
    assert.equal(exported.length, 4);

    assert.equal((await request(baseUrl, 'GET', '/api/stats/range?from=2026-09-14&to=2026-09-13', undefined, { token })).status, 400);
    assert.equal((await request(baseUrl, 'GET', '/api/stats/range?from=2026-02-31&to=2026-03-01', undefined, { token })).status, 400);
    // Inclusive local day: both 00:00 and 23:00 on the 14th, nothing from the 13th/15th.
    assert.equal((await request(baseUrl, 'GET', '/api/stats/range?from=2026-09-14&to=2026-09-14', undefined, { token })).json().count, 2);
    assert.equal((await request(baseUrl, 'DELETE', '/api/stats/range?from=2026-09-14&to=2026-09-14', undefined, { token })).json().removed, 2);

    assert.deepEqual((await request(baseUrl, 'GET', '/api/stats/songs', undefined, { token })).json().map((s) => s.songId).sort(), ['a', 'c']);
    assert.equal((await request(baseUrl, 'DELETE', '/api/stats/songs/a', undefined, { token })).json().removed, 1);

    assert.equal((await request(baseUrl, 'DELETE', '/api/stats', undefined, { token })).json().removed, 1);
    assert.equal(statsLog.getEntries().length, 0);

    const imported = await postText(exported.map((e) => JSON.stringify(e)).join('\n'));
    assert.deepEqual(imported.json, { imported: 4, duplicates: 0, invalid: 0 });
    assert.equal((await postText('garbage')).status, 400);
    assert.equal((await loadStatsLog(path.join(dir, 'log.jsonl'))).length, 4);
  } finally {
    closeServer(server);
  }
});

test('GET /api/songs/recommendations always returns random, and hot/bestOfAllTime only with real plays', async () => {
  const songIndex = new SongIndex([
    { id: 'song-a', title: 'Song A', artist: 'Artist A', hasThumbnail: false },
    { id: 'song-b', title: 'Song B', artist: 'Artist B', hasThumbnail: false },
  ]);
  const { server: emptyServer, baseUrl: emptyBaseUrl } = await startServer({ songIndex });
  try {
    const res = await request(emptyBaseUrl, 'GET', '/api/songs/recommendations');
    assert.equal(res.status, 200);
    const body = res.json();
    assert.deepEqual(body.hot, []);
    assert.deepEqual(body.bestOfAllTime, []);
    assert.ok(body.random.length > 0, 'random should always be populated');
  } finally {
    closeServer(emptyServer);
  }

  const statsLog = new StatsLog([
    { songId: 'song-a', title: 'Song A', artist: 'Artist A', duration: 200, deviceId: 'd1', addedBy: null, startedAt: Date.now() },
  ]);
  const { server, baseUrl } = await startServer({ songIndex: new SongIndex(songIndex.getAll()), statsLog });
  try {
    const res = await request(baseUrl, 'GET', '/api/songs/recommendations');
    const body = res.json();
    assert.equal(body.hot[0].id, 'song-a');
    assert.equal(body.bestOfAllTime[0].id, 'song-a');
  } finally {
    closeServer(server);
  }

  // Regression: more than RECOMMENDATION_LIMIT (5) higher-ranked plays whose
  // songIds no longer resolve must not empty the section.
  const goneEntries = [];
  for (let i = 0; i < 6; i++) {
    for (let n = 0; n < 3; n++) {
      goneEntries.push({ songId: `gone-${i}`, title: 'Gone', artist: 'Gone', duration: 200, deviceId: 'd1', addedBy: null, startedAt: Date.now() });
    }
  }
  goneEntries.push({ songId: 'song-b', title: 'Song B', artist: 'Artist B', duration: 200, deviceId: 'd1', addedBy: null, startedAt: Date.now() });
  const { server: goneServer, baseUrl: goneBaseUrl } = await startServer({
    songIndex: new SongIndex(songIndex.getAll()),
    statsLog: new StatsLog(goneEntries),
  });
  try {
    const body = (await request(goneBaseUrl, 'GET', '/api/songs/recommendations')).json();
    assert.deepEqual(body.hot.map((s) => s.id), ['song-b']);
    assert.deepEqual(body.bestOfAllTime.map((s) => s.id), ['song-b']);
  } finally {
    closeServer(goneServer);
  }
});

test('plays imported from another system count for the same song under its id here', async () => {
  const song = { id: 'linux-id', title: 'Song A', artist: 'Artist A', hasThumbnail: false };
  const other = { id: 'other-id', title: 'Song B', artist: 'Artist B', hasThumbnail: false };
  const play = (songId, startedAt) => ({ songId, title: 'Song A', artist: 'Artist A', duration: 200, deviceId: 'd1', addedBy: null, startedAt });
  const logPath = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-stats-')), 'stats-log.jsonl');
  const statsLog = new StatsLog([play('windows-id', Date.now() - 2000), play('linux-id', Date.now() - 1000)], logPath);
  const adminAuth = new AdminAuth('4242');
  const { server, baseUrl } = await startServer({ songIndex: new SongIndex([other, song]), statsLog, adminAuth });
  try {
    const get = async (url) => (await request(baseUrl, 'GET', url)).json();
    const reco = await get('/api/songs/recommendations');
    assert.deepEqual(reco.hot.map((s) => s.id), ['linux-id']);
    assert.deepEqual(reco.bestOfAllTime.map((s) => s.id), ['linux-id']);
    assert.equal((await get('/api/songs?sort=mostPlayed'))[0].id, 'linux-id');
    assert.deepEqual((await get('/api/stats/party')).topSongsMonth.map((s) => [s.songId, s.count]), [['linux-id', 2]]);
    assert.equal((await get('/api/stats/personal?deviceId=d1')).mostSungSong.count, 2);
  } finally {
    closeServer(server);
  }
});

test('GET /api/admin/display-info is public and returns the PIN only when showAdminPinInQrModal is on', async () => {
  const adminAuth = new AdminAuth('4242');
  const hostInfo = { pin: adminAuth.getPin(), url: 'http://192.168.137.1:3000', qrDataUrl: 'data:image/png;base64,xyz' };
  const settings = new Settings();
  const { server, baseUrl } = await startServer({ adminAuth, hostInfo, settings });
  try {
    assert.equal((await request(baseUrl, 'GET', '/api/admin/display-info')).json().pin, null); // off by default
    settings.update({ showAdminPinInQrModal: true });
    const res = await request(baseUrl, 'GET', '/api/admin/display-info');
    assert.equal(res.status, 200);
    assert.deepEqual(res.json(), hostInfo);
  } finally {
    closeServer(server);
  }
});

test('GET /api/admin/display-info omits the PIN once showAdminPinInQrModal is turned off', async () => {
  const adminAuth = new AdminAuth('4242');
  const hostInfo = { pin: adminAuth.getPin(), url: 'http://192.168.137.1:3000', qrDataUrl: 'data:image/png;base64,xyz' };
  const settings = new Settings();
  const { server, baseUrl } = await startServer({ adminAuth, hostInfo, settings });
  try {
    settings.update({ showAdminPinInQrModal: false });
    const res = await request(baseUrl, 'GET', '/api/admin/display-info');
    assert.equal(res.status, 200);
    assert.deepEqual(res.json(), { ...hostInfo, pin: null });
  } finally {
    closeServer(server);
  }
});

test('GET /api/version reports the version from package.json', async () => {
  const { server, baseUrl } = await startServer();
  try {
    const res = await request(baseUrl, 'GET', '/api/version');
    assert.deepEqual(res.json(), { version: require('../package.json').version, tv: false });
  } finally {
    await closeServer(server);
  }
});

test('GET /api/admin/pin requires admin and ignores showAdminPinInQrModal — the tray menu must still see the real PIN', async () => {
  const adminAuth = new AdminAuth('4242');
  const token = adminAuth.login('4242');
  const settings = new Settings();
  const { server, baseUrl } = await startServer({ adminAuth, settings });
  try {
    const unauthed = await request(baseUrl, 'GET', '/api/admin/pin');
    assert.equal(unauthed.status, 401);

    settings.update({ showAdminPinInQrModal: false });
    const res = await request(baseUrl, 'GET', '/api/admin/pin', undefined, { token });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json(), { pin: '4242' });
  } finally {
    closeServer(server);
  }
});

test('GET /api/youtube/search is open by default and calls the injected search implementation', async () => {
  let capturedQuery;
  const youtubeDeps = {
    searchYoutube: async (q) => {
      capturedQuery = q;
      return [{ videoId: 'abc', title: 'Take on Me', channel: 'a-ha', duration: 225, thumbnailUrl: 'x.jpg' }];
    },
    checkYtDlpAvailable: async () => true,
  };
  const { server, baseUrl } = await startServer({ youtubeDeps });
  try {
    const res = await request(baseUrl, 'GET', '/api/youtube/search?q=take+on+me');
    assert.equal(res.status, 200);
    assert.equal(capturedQuery, 'take on me');
    assert.deepEqual(res.json(), {
      results: [{ videoId: 'abc', title: 'Take on Me', channel: 'a-ha', duration: 225, thumbnailUrl: 'x.jpg' }],
      ytDlpAvailable: true,
    });
  } finally {
    closeServer(server);
  }
});

// The frontend needs this to tell "yt-dlp genuinely found nothing" apart
// from "yt-dlp isn't installed" — both look like an empty results array
// otherwise (see the comment on this route in src/server.js).
test('GET /api/youtube/search reports ytDlpAvailable: false when yt-dlp is missing, distinct from a genuine empty result', async () => {
  const youtubeDeps = { searchYoutube: async () => [], checkYtDlpAvailable: async () => false };
  const { server, baseUrl } = await startServer({ youtubeDeps });
  try {
    const res = await request(baseUrl, 'GET', '/api/youtube/search?q=x');
    assert.deepEqual(res.json(), { results: [], ytDlpAvailable: false });
  } finally {
    closeServer(server);
  }
});

test('GET /api/youtube/search filters out videos already downloaded through this app\'s own fallback', async () => {
  const youtubeDeps = {
    searchYoutube: async () => [
      { videoId: 'already-downloaded', title: 'Old Song', channel: 'x', duration: 200, thumbnailUrl: null },
      { videoId: 'new-one', title: 'New Song', channel: 'x', duration: 200, thumbnailUrl: null },
    ],
    checkYtDlpAvailable: async () => true,
  };
  const downloadedVideos = new DownloadedVideoIds({ 'already-downloaded': null });
  const { server, baseUrl } = await startServer({ youtubeDeps, downloadedVideos });
  try {
    const res = await request(baseUrl, 'GET', '/api/youtube/search?q=x');
    assert.deepEqual(res.json().results.map((r) => r.videoId), ['new-one']);
  } finally {
    closeServer(server);
  }
});

test('POST /api/youtube/download records the video id, so a later search filters it out', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-yt-archive-'));
  try {
    const idsPath = path.join(dir, 'ids.json');
    const downloadedVideos = new DownloadedVideoIds({}, idsPath);
    const youtubeDeps = {
      mediaDir: dir,
      searchYoutube: async () => [{ videoId: 'abc', title: 'Take on Me', channel: 'a-ha', duration: 225, thumbnailUrl: null }],
      checkYtDlpAvailable: async () => true,
      downloadYoutubeVideo: async () => ({ ok: true }),
      probe: async () => ({ title: null, artist: null, duration: 225, thumbnailStreamIndex: null }),
    };
    const { server, baseUrl } = await startServer({ youtubeDeps, downloadedVideos });
    try {
      const before = await request(baseUrl, 'GET', '/api/youtube/search?q=take+on+me');
      assert.deepEqual(before.json().results.map((r) => r.videoId), ['abc']);

      const downloadRes = await request(baseUrl, 'POST', '/api/youtube/download', { videoId: 'abc', artist: 'a-ha', title: 'Take on Me' });
      assert.equal(downloadRes.status, 201);
      assert.equal(downloadedVideos.has('abc'), true);

      const after = await request(baseUrl, 'GET', '/api/youtube/search?q=take+on+me');
      assert.deepEqual(after.json().results, []);
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('GET /api/youtube/search 404s when youtubeDownloadsEnabled is false, the full kill switch', async () => {
  const settings = new Settings();
  settings.update({ youtubeDownloadsEnabled: false });
  const { server, baseUrl } = await startServer({ settings, youtubeDeps: { searchYoutube: async () => [] } });
  try {
    const res = await request(baseUrl, 'GET', '/api/youtube/search?q=x');
    assert.equal(res.status, 404);
  } finally {
    closeServer(server);
  }
});

test('POST /api/youtube/download requires videoId, artist, and title', async () => {
  const { server, baseUrl } = await startServer();
  try {
    const res = await request(baseUrl, 'POST', '/api/youtube/download', { videoId: 'abc' });
    assert.equal(res.status, 400);
  } finally {
    closeServer(server);
  }
});

test('POST /api/youtube/download 404s when youtubeDownloadsEnabled is false', async () => {
  const settings = new Settings();
  settings.update({ youtubeDownloadsEnabled: false });
  const { server, baseUrl } = await startServer({ settings });
  try {
    const res = await request(baseUrl, 'POST', '/api/youtube/download', { videoId: 'v', artist: 'a', title: 't' });
    assert.equal(res.status, 404);
  } finally {
    closeServer(server);
  }
});

test('POST /api/youtube/download is admin-gated only when restrictDownloadsToAdmin is true', async () => {
  const adminAuth = new AdminAuth('1234');
  const token = adminAuth.login('1234');
  const settings = new Settings();
  settings.update({ restrictDownloadsToAdmin: true });
  const { server, baseUrl } = await startServer({
    adminAuth,
    settings,
    youtubeDeps: {
      downloadYoutubeVideo: async () => ({ ok: false, reason: 'mock failure' }), // fail fast, this test only cares about the auth gate
    },
  });
  try {
    const noToken = await request(baseUrl, 'POST', '/api/youtube/download', { videoId: 'v', artist: 'a', title: 't' });
    assert.equal(noToken.status, 401);
    const withToken = await request(baseUrl, 'POST', '/api/youtube/download', { videoId: 'v', artist: 'a', title: 't' }, { token });
    assert.equal(withToken.status, 502); // past the auth gate, fails at the (faked) download step instead
  } finally {
    closeServer(server);
  }
});

test('POST /api/youtube/download falls back to a local downloads dir when mediaDir is unset', async () => {
  // Explicitly null, not undefined — a destructuring default only kicks in
  // for undefined, so an unset mediaDir here would otherwise silently fall
  // through to this dev machine's own process.env.MEDIA_DIR. resolveDownloadsRoot
  // is stubbed to a temp dir so this test never touches the real repo's own
  // fallback folder (see src/youtube.js's APP_LOCAL_MEDIA_ROOT).
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-yt-fallback-'));
  try {
    const { server, baseUrl } = await startServer({
      youtubeDeps: {
        mediaDir: null,
        resolveDownloadsRoot: async () => dir,
        downloadYoutubeVideo: async (videoId, outPath) => {
          await fs.writeFile(outPath, 'fake video data');
          return { ok: true };
        },
        applyMetadataTags: async () => true,
        lookupRecording: async () => null,
        probe: async () => ({}),
      },
    });
    try {
      const res = await request(baseUrl, 'POST', '/api/youtube/download', { videoId: 'v', artist: 'a-ha', title: 'Take on Me' });
      assert.equal(res.status, 201);
      const files = await fs.readdir(path.join(dir, 'karaoke_app-downloads'));
      assert.equal(files.length, 1);
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/youtube/download places the file under a sanitized per-channel subfolder', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-yt-channel-'));
  try {
    const { server, baseUrl } = await startServer({
      youtubeDeps: {
        mediaDir: dir,
        downloadYoutubeVideo: async (videoId, outPath) => {
          await fs.writeFile(outPath, 'fake video data');
          return { ok: true };
        },
        applyMetadataTags: async () => true,
        lookupRecording: async () => null,
        probe: async () => ({}),
      },
    });
    try {
      const res = await request(baseUrl, 'POST', '/api/youtube/download', {
        videoId: 'v', artist: 'a-ha', title: 'Take on Me', channel: 'Sing King',
      });
      assert.equal(res.status, 201);
      const files = await fs.readdir(path.join(dir, 'karaoke_app-downloads', 'Sing King'));
      assert.equal(files.length, 1);
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/youtube/download falls back to a "YouTube" subfolder when no channel is given', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-yt-nochannel-'));
  try {
    const { server, baseUrl } = await startServer({
      youtubeDeps: {
        mediaDir: dir,
        downloadYoutubeVideo: async (videoId, outPath) => {
          await fs.writeFile(outPath, 'fake video data');
          return { ok: true };
        },
        applyMetadataTags: async () => true,
        lookupRecording: async () => null,
        probe: async () => ({}),
      },
    });
    try {
      const res = await request(baseUrl, 'POST', '/api/youtube/download', { videoId: 'v', artist: 'a-ha', title: 'Take on Me' });
      assert.equal(res.status, 201);
      const files = await fs.readdir(path.join(dir, 'karaoke_app-downloads', 'YouTube'));
      assert.equal(files.length, 1);
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// Narrow carve-out of "no song-library editing UI": fixing a wrong artist/title on a song
// THIS app downloaded, never a scanned library file. Reuses the exact
// download-route fixture shape above (real temp dir, a fake
// downloadYoutubeVideo that writes a real file so fs.rename has something
// real to rename) so the edited song is a genuine downloaded file on disk.
async function downloadFixture(overrides = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-yt-edit-'));
  const adminAuth = new AdminAuth('1234');
  const token = adminAuth.login('1234');
  const { server, baseUrl } = await startServer({
    adminAuth,
    youtubeDeps: {
      mediaDir: dir,
      downloadYoutubeVideo: async (videoId, outPath) => {
        await fs.writeFile(outPath, 'fake video data');
        return { ok: true };
      },
      applyMetadataTags: async () => true,
      lookupRecording: async () => null,
      probe: async () => ({}),
      ...overrides,
    },
  });
  const downloadRes = await request(baseUrl, 'POST', '/api/youtube/download', { videoId: 'v', artist: 'a-ha', title: 'Take on Me' }, { token });
  return { dir, server, baseUrl, token, song: downloadRes.json().song };
}

test('POST /api/library/downloaded-songs/:id/metadata renames the file and re-indexes it under a new id', async () => {
  const { dir, server, baseUrl, token, song } = await downloadFixture();
  try {
    const res = await request(baseUrl, 'POST', `/api/library/downloaded-songs/${song.id}/metadata`, { artist: 'a-ha', title: 'Take On Me (Corrected)' }, { token });
    assert.equal(res.status, 200);
    const updated = res.json().song;
    assert.equal(updated.artist, 'a-ha');
    assert.equal(updated.title, 'Take On Me (Corrected)');
    assert.notEqual(updated.id, song.id); // renamed file -> new relative path -> new id

    const files = await fs.readdir(path.join(dir, 'karaoke_app-downloads', 'YouTube'));
    assert.deepEqual(files, ['a-ha - Take On Me (Corrected).mp4']);

    const listing = (await request(baseUrl, 'GET', '/api/songs')).json();
    assert.equal(listing.some((s) => s.id === song.id), false); // old id gone
    assert.equal(listing.find((s) => s.id === updated.id)?.title, 'Take On Me (Corrected)');
  } finally {
    closeServer(server);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/library/downloaded-songs/:id/metadata re-runs MusicBrainz lookup with the corrected artist/title and writes the fresh tags', async () => {
  let taggedWith = null;
  const { dir, server, baseUrl, token, song } = await downloadFixture({
    // The original download's own lookupRecording (called with the WRONG
    // guess) found nothing — exactly the real scenario reported: a bad
    // artist/title guess also means no enrichment, and simply fixing the
    // filename later left it that way forever without this re-lookup.
    lookupRecording: async (artist, title) => (artist === 'a-ha' && title === 'Take On Me (Corrected)'
      ? { artist, title, album: 'Hunting High and Low', date: '1985' }
      : null),
    applyMetadataTags: async (filePath, tags) => {
      taggedWith = tags;
      return true;
    },
  });
  try {
    const res = await request(baseUrl, 'POST', `/api/library/downloaded-songs/${song.id}/metadata`, { artist: 'a-ha', title: 'Take On Me (Corrected)' }, { token });
    assert.equal(res.status, 200);
    assert.equal(res.json().metadataFound, true);
    assert.equal(taggedWith.album, 'Hunting High and Low');
    assert.equal(taggedWith.date, '1985');
  } finally {
    closeServer(server);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/library/downloaded-songs/:id/metadata reports metadataFound: false when re-lookup still finds nothing', async () => {
  const { dir, server, baseUrl, token, song } = await downloadFixture();
  try {
    const res = await request(baseUrl, 'POST', `/api/library/downloaded-songs/${song.id}/metadata`, { artist: 'a-ha', title: 'Take On Me (Fixed)' }, { token });
    assert.equal(res.json().metadataFound, false);
  } finally {
    closeServer(server);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/library/downloaded-songs/:id/metadata keeps the song queued and favorited under its new id', async () => {
  const { dir, server, baseUrl, token, song } = await downloadFixture();
  try {
    const queueRes = await request(baseUrl, 'POST', '/api/queue', { songId: song.id });
    assert.equal(queueRes.status, 201);
    const edited = (await request(baseUrl, 'POST', `/api/library/downloaded-songs/${song.id}/metadata`, { artist: 'a-ha', title: 'Take On Me (Fixed)' }, { token })).json().song;
    assert.notEqual(edited.id, song.id);

    const queueAfter = (await request(baseUrl, 'GET', '/api/queue')).json();
    assert.ok(queueAfter.length > 0 && queueAfter.every((i) => i.songId === edited.id));
  } finally {
    closeServer(server);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/library/downloaded-songs/:id/metadata 403s for a scanned (non-downloaded) song', async () => {
  const adminAuth = new AdminAuth('1234');
  const token = adminAuth.login('1234');
  const songIndex = new SongIndex([{ id: 'scanned-1', title: 'Old Title', artist: 'Old Artist', filePath: 'D:\\Karaoke\\Old Artist - Old Title.mp4' }]);
  const { server, baseUrl } = await startServer({ adminAuth, songIndex });
  try {
    const res = await request(baseUrl, 'POST', '/api/library/downloaded-songs/scanned-1/metadata', { artist: 'New', title: 'New' }, { token });
    assert.equal(res.status, 403);
  } finally {
    closeServer(server);
  }
});

test('POST /api/library/downloaded-songs/:id/metadata 404s for an unknown song id', async () => {
  const adminAuth = new AdminAuth('1234');
  const token = adminAuth.login('1234');
  const { server, baseUrl } = await startServer({ adminAuth });
  try {
    const res = await request(baseUrl, 'POST', '/api/library/downloaded-songs/nope/metadata', { artist: 'a', title: 'b' }, { token });
    assert.equal(res.status, 404);
  } finally {
    closeServer(server);
  }
});

test('POST /api/library/downloaded-songs/:id/metadata requires both artist and title', async () => {
  const { dir, server, baseUrl, token, song } = await downloadFixture();
  try {
    const res = await request(baseUrl, 'POST', `/api/library/downloaded-songs/${song.id}/metadata`, { artist: '', title: 'x' }, { token });
    assert.equal(res.status, 400);
  } finally {
    closeServer(server);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/library/downloaded-songs/:id/metadata requires admin auth', async () => {
  const { dir, server, baseUrl, song } = await downloadFixture();
  try {
    const res = await request(baseUrl, 'POST', `/api/library/downloaded-songs/${song.id}/metadata`, { artist: 'a', title: 'b' });
    assert.equal(res.status, 401);
  } finally {
    closeServer(server);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/library/downloaded-songs/:id/metadata 409s when the target filename already belongs to a different song', async () => {
  const { dir, server, baseUrl, token, song } = await downloadFixture();
  try {
    // A second real download that will collide with the rename target below.
    const secondRes = await request(baseUrl, 'POST', '/api/youtube/download', { videoId: 'v2', artist: 'Someone', title: 'Else' }, { token });
    assert.equal(secondRes.status, 201);

    const res = await request(baseUrl, 'POST', `/api/library/downloaded-songs/${song.id}/metadata`, { artist: 'Someone', title: 'Else' }, { token });
    assert.equal(res.status, 409);
  } finally {
    closeServer(server);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/library/downloaded-songs/:id/metadata: re-fetches lyrics under the renamed song\'s new id', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-edit-meta-'));
  try {
    const filePath = path.join(dir, 'karaoke_app-downloads', 'YouTube', 'Old Artist - Old Title.mp4');
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, 'fake video bytes');
    const adminAuth = new AdminAuth('1234');
    const token = adminAuth.login('1234');
    const songIndex = new SongIndex([{ id: 'old-id', title: 'Old Title', artist: 'Old Artist', filePath }]);
    const lyrics = new LyricsStore();
    let capturedArtistTitle;
    const youtubeDeps = {
      mediaDir: dir,
      lookupRecording: async () => null,
      fetchLyrics: async (artist, title) => {
        capturedArtistTitle = [artist, title];
        return { lyrics: 'new lyrics', source: 'lrclib' };
      },
      applyMetadataTags: async () => true,
      probe: async () => ({ title: null, artist: null, duration: 200, thumbnailStreamIndex: null }),
    };
    const { server, baseUrl } = await startServer({ adminAuth, songIndex, youtubeDeps, lyrics });
    try {
      const res = await request(baseUrl, 'POST', '/api/library/downloaded-songs/old-id/metadata', { artist: 'New Artist', title: 'New Title' }, { token });
      assert.equal(res.status, 200);
      assert.deepEqual(capturedArtistTitle, ['New Artist', 'New Title']);
      const newId = res.json().song.id;
      assert.equal(lyrics.has(newId), true);
      assert.equal(lyrics.get(newId).lyrics, 'new lyrics');
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/library/downloaded-songs/:id/metadata: carries forward existing lyrics to the new id when the re-fetch misses', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-edit-meta-'));
  try {
    const filePath = path.join(dir, 'karaoke_app-downloads', 'YouTube', 'Old Artist - Old Title.mp4');
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, 'fake video bytes');
    const adminAuth = new AdminAuth('1234');
    const token = adminAuth.login('1234');
    const songIndex = new SongIndex([{ id: 'old-id', title: 'Old Title', artist: 'Old Artist', filePath }]);
    const lyrics = new LyricsStore();
    await lyrics.set('old-id', { lyrics: 'existing lyrics', source: 'lrclib' });
    const youtubeDeps = {
      mediaDir: dir,
      lookupRecording: async () => null,
      fetchLyrics: async () => null, // simulates a rate-limited/missed re-fetch
      applyMetadataTags: async () => true,
      probe: async () => ({ title: null, artist: null, duration: 200, thumbnailStreamIndex: null }),
    };
    const { server, baseUrl } = await startServer({ adminAuth, songIndex, youtubeDeps, lyrics });
    try {
      const res = await request(baseUrl, 'POST', '/api/library/downloaded-songs/old-id/metadata', { artist: 'New Artist', title: 'New Title' }, { token });
      assert.equal(res.status, 200);
      const newId = res.json().song.id;
      assert.equal(lyrics.has(newId), true);
      assert.equal(lyrics.get(newId).lyrics, 'existing lyrics');
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/library/downloaded-songs/:id/metadata broadcasts jobProgress for each real step, in order (finishing last)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-edit-meta-'));
  try {
    const filePath = path.join(dir, 'karaoke_app-downloads', 'YouTube', 'Old Artist - Old Title.mp4');
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, 'fake video bytes');
    const adminAuth = new AdminAuth('1234');
    const token = adminAuth.login('1234');
    const songIndex = new SongIndex([{ id: 'old-id', title: 'Old Title', artist: 'Old Artist', filePath }]);
    const jobProgress = new EventEmitter();
    const youtubeDeps = {
      mediaDir: dir,
      lookupRecording: async (artist, title) => ({ artist, title, album: 'A', date: '2020' }),
      fetchCoverArt: async () => null,
      fetchLyrics: async () => ({ lyrics: 'x', source: 'lrclib' }),
      applyMetadataTags: async () => true,
      probe: async () => ({ title: null, artist: null, duration: 200, thumbnailStreamIndex: null }),
    };
    const { server, baseUrl } = await startServer({ adminAuth, songIndex, youtubeDeps, jobProgress });
    try {
      const seen = [];
      jobProgress.on('progress', (payload) => seen.push(payload));
      const res = await request(baseUrl, 'POST', '/api/library/downloaded-songs/old-id/metadata', { artist: 'New Artist', title: 'New Title', progressId: 'job-2' }, { token });
      assert.equal(res.status, 200);
      assert.deepEqual(seen.map((p) => `${p.step}:${p.status}`), [
        'metadata:active', 'metadata:done',
        'cover:active', 'cover:done',
        'lyrics:active', 'lyrics:done',
        'tagging:active', 'tagging:done',
        'renaming:active', 'renaming:done',
        'finishing:active', 'finishing:done',
      ]);
      assert.ok(seen.every((p) => p.progressId === 'job-2'));
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('GET /api/songs marks a downloaded song as isDownloaded and a scanned one as not', async () => {
  const songIndex = new SongIndex([
    { id: 'dl-1', title: 'Downloaded Song', artist: 'X', filePath: path.join('Karaoke', 'karaoke_app-downloads', 'YouTube', 'X - Downloaded Song.mp4') },
    { id: 'scan-1', title: 'Scanned Song', artist: 'Y', filePath: 'D:\\Karaoke\\Y - Scanned Song.mp4' },
  ]);
  const { server, baseUrl } = await startServer({ songIndex });
  try {
    const results = (await request(baseUrl, 'GET', '/api/songs')).json();
    assert.equal(results.find((s) => s.id === 'dl-1').isDownloaded, true);
    assert.equal(results.find((s) => s.id === 'scan-1').isDownloaded, false);
  } finally {
    closeServer(server);
  }
});

test("GET /api/songs/:id/duplicates returns every member of the song's duplicate group, empty when it has none or the id is unknown", async () => {
  const queue = new Queue();
  const songIndex = new SongIndex();
  songIndex.setSongs([
    { id: 'a', title: "Don't Stop Believin'", artist: 'Journey', hasThumbnail: false },
    { id: 'b', title: 'Journey', artist: "Don't Stop Believin", hasThumbnail: false },
    { id: 'c', title: 'Dancing Queen', artist: 'ABBA', hasThumbnail: false },
  ]);
  const { server, baseUrl } = await startServer({ queue, songIndex });
  try {
    const dupRes = await request(baseUrl, 'GET', '/api/songs/a/duplicates');
    assert.equal(dupRes.status, 200);
    assert.deepEqual(dupRes.json().map((s) => s.id).sort(), ['a', 'b']);

    assert.deepEqual((await request(baseUrl, 'GET', '/api/songs/c/duplicates')).json(), []);
    assert.deepEqual((await request(baseUrl, 'GET', '/api/songs/does-not-exist/duplicates')).json(), []);
  } finally {
    closeServer(server);
  }
});

test('GET /api/artists lists the catalogue; GET /api/artists/:key/songs returns one artist, 404 when unknown', async () => {
  const songIndex = new SongIndex();
  songIndex.setSongs([
    { id: 'a', title: 'We Will Rock You', artist: 'Queen', hasThumbnail: false },
    { id: 'b', title: 'Bohemian Rhapsody', artist: 'Queen', hasThumbnail: false },
    { id: 'c', title: 'Thunderstruck', artist: 'AC/DC', hasThumbnail: false },
    { id: 'd', title: 'Кукла колдуна', artist: 'Король и Шут', hasThumbnail: false },
  ]);
  const { server, baseUrl } = await startServer({ songIndex });
  try {
    const artistsRes = await request(baseUrl, 'GET', '/api/artists');
    assert.equal(artistsRes.status, 200);
    assert.deepEqual(artistsRes.json().map((a) => [a.key, a.name, a.count, a.section]), [
      ['artist:ac/dc', 'AC/DC', 1, 'A'],
      ['artist:queen', 'Queen', 2, 'Q'],
      ['artist:король и шут', 'Король и Шут', 1, 'К'],
    ]);

    const songsFor = (key) => request(baseUrl, 'GET', `/api/artists/${encodeURIComponent(key)}/songs`);
    const queenRes = await songsFor('artist:queen');
    assert.equal(queenRes.status, 200);
    assert.deepEqual(queenRes.json().map((s) => s.id), ['b', 'a']);
    assert.deepEqual((await songsFor('artist:ac/dc')).json().map((s) => s.id), ['c']);
    assert.deepEqual((await songsFor('artist:король и шут')).json().map((s) => s.id), ['d']);

    const missingRes = await songsFor('artist:nobody');
    assert.equal(missingRes.status, 404);
  } finally {
    closeServer(server);
  }
});

test('the artist catalogue follows a rescan through setSongs', async () => {
  const songIndex = new SongIndex();
  songIndex.setSongs([{ id: 'a', title: 'Waterloo', artist: 'ABBA', hasThumbnail: false }]);
  const { server, baseUrl } = await startServer({ songIndex });
  try {
    assert.deepEqual((await request(baseUrl, 'GET', '/api/artists')).json().map((a) => a.key), ['artist:abba']);
    songIndex.setSongs([{ id: 'b', title: 'Clarity', artist: 'Zedd', hasThumbnail: false }]);
    assert.deepEqual((await request(baseUrl, 'GET', '/api/artists')).json().map((a) => a.key), ['artist:zedd']);
    assert.equal((await request(baseUrl, 'GET', `/api/artists/${encodeURIComponent('artist:abba')}/songs`)).status, 404);
  } finally {
    closeServer(server);
  }
});

test('resolveDownloadsRoot falls back to the app-local root when mediaDir is unset or unmounted', async () => {
  const { resolveDownloadsRoot, APP_LOCAL_MEDIA_ROOT } = require('../src/youtube');
  assert.equal(await resolveDownloadsRoot(null), APP_LOCAL_MEDIA_ROOT);
  assert.equal(await resolveDownloadsRoot(path.join(os.tmpdir(), 'karaoke-definitely-not-mounted-xyz')), APP_LOCAL_MEDIA_ROOT);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-yt-root-'));
  try {
    assert.equal(await resolveDownloadsRoot(dir), dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/youtube/download responds 502 and adds nothing when the download itself fails', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-yt-download-'));
  try {
    const queue = new Queue();
    const songIndex = new SongIndex();
    const { server, baseUrl } = await startServer({
      queue,
      songIndex,
      youtubeDeps: { mediaDir: dir, downloadYoutubeVideo: async () => ({ ok: false, reason: 'mock failure' }) },
    });
    try {
      const res = await request(baseUrl, 'POST', '/api/youtube/download', { videoId: 'v', artist: 'a-ha', title: 'Take on Me' });
      assert.equal(res.status, 502);
      assert.equal(songIndex.getAll().length, 0);
      assert.equal(queue.snapshot().length, 0);
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/youtube/download: on success, indexes the song immediately and auto-queues it', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-yt-download-'));
  try {
    const queue = new Queue();
    const songIndex = new SongIndex();
    let taggedPath;
    let taggedWith;
    const youtubeDeps = {
      mediaDir: dir,
      downloadYoutubeVideo: async () => ({ ok: true }),
      lookupRecording: async (artist, title) => ({ artist, title, album: 'Hunting High and Low', date: '1985' }),
      applyMetadataTags: async (filePath, tags) => {
        taggedPath = filePath;
        taggedWith = tags;
        return true;
      },
      probe: async () => ({ title: null, artist: null, duration: 225, thumbnailStreamIndex: null }),
    };
    const { server, baseUrl } = await startServer({ queue, songIndex, youtubeDeps });
    try {
      const res = await request(baseUrl, 'POST', '/api/youtube/download', { videoId: 'abc', artist: 'a-ha', title: 'Take on Me' });
      assert.equal(res.status, 201);
      const body = res.json();
      assert.equal(body.song.artist, 'a-ha');
      assert.equal(body.song.title, 'Take on Me');
      assert.ok(body.queueItem.id);

      // Immediately searchable, no restart, no re-scan.
      assert.equal(songIndex.getAll().length, 1);
      assert.ok(songIndex.search('take on me').some((s) => s.id === body.song.id));

      // Auto-queued, not left for the user to re-search and re-add.
      assert.equal(queue.snapshot().length, 1);
      assert.equal(queue.snapshot()[0].songId, body.song.id);

      // MusicBrainz enrichment ran against the confirmed artist/title, tagging the downloaded file.
      const { filePath } = songIndex.getById(body.song.id);
      assert.equal(taggedPath, filePath);
      assert.deepEqual(taggedWith, { artist: 'a-ha', title: 'Take on Me', album: 'Hunting High and Low', date: '1985', comment: null });

      // Filename comes from the sanitized confirmed artist/title, inside karaoke_app-downloads.
      assert.ok(filePath.includes('karaoke_app-downloads'));
      assert.ok(filePath.includes('a-ha - Take on Me'));
      assert.equal(body.song.filePath, undefined, 'guests must not see folder names of the host');
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/youtube/download: still tags the file with the confirmed artist/title when MusicBrainz finds no match', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-yt-download-'));
  try {
    const songIndex = new SongIndex();
    let taggedWith;
    const youtubeDeps = {
      mediaDir: dir,
      downloadYoutubeVideo: async () => ({ ok: true }),
      // A real MusicBrainz response for an artist/title it simply has no
      // recording for — resolves null, same as a genuine "not found" (see
      // src/musicbrainz.js), not a thrown error. Yandex Music (the fallback
      // enrichment source, see src/yandexMusic.js) also finds nothing here —
      // the point of this test is the floor, not the fallback chain itself
      // (see the dedicated fallback tests below).
      lookupRecording: async () => null,
      lookupYandexTrack: async () => null,
      applyMetadataTags: async (filePath, tags) => {
        taggedWith = tags;
        return true;
      },
      probe: async () => ({ title: null, artist: null, duration: 200, thumbnailStreamIndex: null }),
    };
    const { server, baseUrl } = await startServer({ songIndex, youtubeDeps });
    try {
      const res = await request(baseUrl, 'POST', '/api/youtube/download', { videoId: 'abc', artist: 'MILKOVSKYI', title: 'Да или' });
      assert.equal(res.status, 201);
      // The confirmed artist/title are still written as tags — a real bug
      // found live: the old code only tagged the file when lookupRecording
      // returned non-null, so an obscure/non-English artist MusicBrainz has
      // no record of came back with zero embedded metadata at all.
      assert.deepEqual(taggedWith, { artist: 'MILKOVSKYI', title: 'Да или', album: null, date: null, comment: null });
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/youtube/download: falls back to Yandex Music for enrichment when MusicBrainz finds nothing', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-yt-download-'));
  try {
    const songIndex = new SongIndex();
    let taggedWith;
    let yandexCalledWith;
    const youtubeDeps = {
      mediaDir: dir,
      downloadYoutubeVideo: async () => ({ ok: true }),
      lookupRecording: async () => null,
      lookupYandexTrack: async (artist, title) => {
        yandexCalledWith = { artist, title };
        return { artist: 'MILKOVSKYI', title: 'Да или', album: 'Да или', date: '2022' };
      },
      applyMetadataTags: async (filePath, tags) => {
        taggedWith = tags;
        return true;
      },
      probe: async () => ({ title: null, artist: null, duration: 200, thumbnailStreamIndex: null }),
    };
    const { server, baseUrl } = await startServer({ songIndex, youtubeDeps });
    try {
      const res = await request(baseUrl, 'POST', '/api/youtube/download', { videoId: 'abc', artist: 'MILKOVSKYI', title: 'Да или' });
      assert.equal(res.status, 201);
      assert.deepEqual(yandexCalledWith, { artist: 'MILKOVSKYI', title: 'Да или' });
      assert.deepEqual(taggedWith, { artist: 'MILKOVSKYI', title: 'Да или', album: 'Да или', date: '2022', comment: null });
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/youtube/download: does not call Yandex Music when MusicBrainz already found a match', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-yt-download-'));
  try {
    const songIndex = new SongIndex();
    let yandexCalled = false;
    const youtubeDeps = {
      mediaDir: dir,
      downloadYoutubeVideo: async () => ({ ok: true }),
      lookupRecording: async (artist, title) => ({ artist, title, album: 'Hunting High and Low', date: '1985' }),
      lookupYandexTrack: async () => {
        yandexCalled = true;
        return null;
      },
      applyMetadataTags: async () => true,
      probe: async () => ({ title: null, artist: null, duration: 200, thumbnailStreamIndex: null }),
    };
    const { server, baseUrl } = await startServer({ songIndex, youtubeDeps });
    try {
      const res = await request(baseUrl, 'POST', '/api/youtube/download', { videoId: 'abc', artist: 'a-ha', title: 'Take on Me' });
      assert.equal(res.status, 201);
      assert.equal(yandexCalled, false);
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/youtube/download: a MusicBrainz/tagging failure is best-effort, the request still succeeds', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-yt-download-'));
  try {
    const songIndex = new SongIndex();
    const youtubeDeps = {
      mediaDir: dir,
      downloadYoutubeVideo: async () => ({ ok: true }),
      lookupRecording: async () => {
        throw new Error('musicbrainz down');
      },
      lookupYandexTrack: async () => {
        throw new Error('yandex down too');
      },
      applyMetadataTags: async () => {
        throw new Error('ffmpeg failed');
      },
      probe: async () => null,
    };
    const { server, baseUrl } = await startServer({ songIndex, youtubeDeps });
    try {
  const res = await request(baseUrl, 'POST', '/api/youtube/download', { videoId: 'abc', artist: 'a-ha', title: 'Take on Me' });
      assert.equal(res.status, 201);
      assert.equal(songIndex.getAll().length, 1);
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/youtube/download: fetches and attaches cover art when MusicBrainz returns release IDs, then cleans up the temp file', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-yt-download-'));
  try {
    const songIndex = new SongIndex();
    let coverArtCalledWith;
    let taggedCoverPath;
    const youtubeDeps = {
      mediaDir: dir,
      downloadYoutubeVideo: async () => ({ ok: true }),
      lookupRecording: async (artist, title) => ({
        artist, title, album: 'Hunting High and Low', date: '1985', comment: 'MusicBrainz: https://musicbrainz.org/recording/rec-mbid',
        recordingId: 'rec-mbid', releaseGroupId: 'rg-mbid', releaseId: 'release-mbid',
      }),
      fetchCoverArt: async (releaseGroupId, releaseId) => {
        coverArtCalledWith = { releaseGroupId, releaseId };
        return { buffer: Buffer.from('fake-jpeg'), contentType: 'image/jpeg' };
      },
      applyMetadataTags: async (filePath, tags, { coverImagePath } = {}) => {
        taggedCoverPath = coverImagePath;
        return true;
      },
      probe: async () => ({ title: null, artist: null, duration: 225, thumbnailStreamIndex: null }),
    };
    const { server, baseUrl } = await startServer({ songIndex, youtubeDeps });
    try {
      const res = await request(baseUrl, 'POST', '/api/youtube/download', { videoId: 'abc', artist: 'a-ha', title: 'Take on Me' });
      assert.equal(res.status, 201);
      assert.deepEqual(coverArtCalledWith, { releaseGroupId: 'rg-mbid', releaseId: 'release-mbid' });
      assert.ok(taggedCoverPath && taggedCoverPath.endsWith('.jpg'));
      // The temp cover file is cleaned up after tagging, not left behind next to the download.
      await assert.rejects(fs.access(taggedCoverPath));
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/youtube/download: skips the cover art fetch when enrichment has no MusicBrainz release IDs (e.g. Yandex-only match)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-yt-download-'));
  try {
    const songIndex = new SongIndex();
    let coverArtCalled = false;
    const youtubeDeps = {
      mediaDir: dir,
      downloadYoutubeVideo: async () => ({ ok: true }),
      lookupRecording: async () => null,
      lookupYandexTrack: async (artist, title) => ({ artist, title, album: 'Да или', date: '2022' }),
      fetchCoverArt: async () => {
        coverArtCalled = true;
        return null;
      },
      applyMetadataTags: async () => true,
      probe: async () => ({ title: null, artist: null, duration: 200, thumbnailStreamIndex: null }),
    };
    const { server, baseUrl } = await startServer({ songIndex, youtubeDeps });
    try {
      const res = await request(baseUrl, 'POST', '/api/youtube/download', { videoId: 'abc', artist: 'MILKOVSKYI', title: 'Да или' });
      assert.equal(res.status, 201);
      assert.equal(coverArtCalled, false);
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/youtube/download: fetches lyrics via the injected fetchLyrics and stores them under the new song id', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-yt-download-'));
  try {
    const songIndex = new SongIndex();
    const lyrics = new LyricsStore();
    let capturedArtistTitle;
    const youtubeDeps = {
      mediaDir: dir,
      downloadYoutubeVideo: async () => ({ ok: true }),
      lookupRecording: async () => null,
      lookupYandexTrack: async () => null,
      fetchLyrics: async (artist, title) => {
        capturedArtistTitle = [artist, title];
        return { lyrics: 'la la la', source: 'lrclib' };
      },
      applyMetadataTags: async () => true,
      probe: async () => ({ title: null, artist: null, duration: 200, thumbnailStreamIndex: null }),
    };
    const { server, baseUrl } = await startServer({ songIndex, youtubeDeps, lyrics });
    try {
      const res = await request(baseUrl, 'POST', '/api/youtube/download', { videoId: 'abc', artist: 'a-ha', title: 'Take on Me' });
      assert.equal(res.status, 201);
      assert.deepEqual(capturedArtistTitle, ['a-ha', 'Take on Me']);
      assert.equal(lyrics.has(res.json().song.id), true);
      assert.equal(lyrics.get(res.json().song.id).lyrics, 'la la la');
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/youtube/download: a lyrics-fetch failure is best-effort, the request still succeeds with no lyrics stored', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-yt-download-'));
  try {
    const songIndex = new SongIndex();
    const lyrics = new LyricsStore();
    const youtubeDeps = {
      mediaDir: dir,
      downloadYoutubeVideo: async () => ({ ok: true }),
      lookupRecording: async () => null,
      fetchLyrics: async () => { throw new Error('lyrics provider down'); },
      applyMetadataTags: async () => true,
      probe: async () => ({ title: null, artist: null, duration: 200, thumbnailStreamIndex: null }),
    };
    const { server, baseUrl } = await startServer({ songIndex, youtubeDeps, lyrics });
    try {
      const res = await request(baseUrl, 'POST', '/api/youtube/download', { videoId: 'abc', artist: 'a-ha', title: 'Take on Me' });
      assert.equal(res.status, 201);
      assert.equal(lyrics.has(res.json().song.id), false);
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/youtube/download: does not fetch lyrics when lyricsEnabled is false', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-yt-download-'));
  try {
    const songIndex = new SongIndex();
    const settings = new Settings({ lyricsEnabled: false });
    let called = false;
    const youtubeDeps = {
      mediaDir: dir,
      downloadYoutubeVideo: async () => ({ ok: true }),
      lookupRecording: async () => null,
      fetchLyrics: async () => { called = true; return { lyrics: 'x', source: 'lrclib' }; },
      applyMetadataTags: async () => true,
      probe: async () => ({ title: null, artist: null, duration: 200, thumbnailStreamIndex: null }),
    };
    const { server, baseUrl } = await startServer({ songIndex, youtubeDeps, settings });
    try {
      await request(baseUrl, 'POST', '/api/youtube/download', { videoId: 'abc', artist: 'a-ha', title: 'Take on Me' });
      assert.equal(called, false);
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/youtube/download broadcasts jobProgress active/done for each real step, in order, only when a progressId is sent', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-yt-download-'));
  try {
    const songIndex = new SongIndex();
    const jobProgress = new EventEmitter();
    const youtubeDeps = {
      mediaDir: dir,
      downloadYoutubeVideo: async () => ({ ok: true }),
      lookupRecording: async (artist, title) => ({ artist, title, album: 'A', date: '2020' }),
      fetchCoverArt: async () => null,
      fetchLyrics: async () => ({ lyrics: 'x', source: 'lrclib' }),
      applyMetadataTags: async () => true,
      probe: async () => ({ title: null, artist: null, duration: 200, thumbnailStreamIndex: null }),
    };
    const { server, baseUrl } = await startServer({ songIndex, youtubeDeps, jobProgress });
    try {
      const seen = [];
      jobProgress.on('progress', (payload) => seen.push(payload));

      const res = await request(baseUrl, 'POST', '/api/youtube/download', { videoId: 'abc', artist: 'a-ha', title: 'Take on Me', progressId: 'job-1' });
      assert.equal(res.status, 201);
      assert.deepEqual(seen.map((p) => `${p.step}:${p.status}`), [
        'downloading:active', 'downloading:done',
        'metadata:active', 'metadata:done',
        'cover:active', 'cover:done',
        'lyrics:active', 'lyrics:done',
        'tagging:active', 'tagging:done',
        'queuing:active', 'queuing:done',
      ]);
      assert.ok(seen.every((p) => p.progressId === 'job-1'));
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/youtube/download emits no jobProgress events when no progressId is sent', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-yt-download-'));
  try {
    const songIndex = new SongIndex();
    const jobProgress = new EventEmitter();
    const youtubeDeps = { mediaDir: dir, downloadYoutubeVideo: async () => ({ ok: true }), applyMetadataTags: async () => true, probe: async () => ({ title: null, artist: null, duration: 200, thumbnailStreamIndex: null }) };
    const { server, baseUrl } = await startServer({ songIndex, youtubeDeps, jobProgress });
    try {
      const seen = [];
      jobProgress.on('progress', (payload) => seen.push(payload));
      await request(baseUrl, 'POST', '/api/youtube/download', { videoId: 'abc', artist: 'a-ha', title: 'Take on Me' });
      assert.deepEqual(seen, []);
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('GET /api/youtube/resolve-title corrects a swapped "Artist - Title" guess when MusicBrainz confirms the swap', async () => {
  const calls = [];
  const youtubeDeps = {
    lookupRecording: async (artist, title) => {
      calls.push({ artist, title });
      // Only the swapped, noise-stripped order is "in MusicBrainz's catalog".
      if (artist === 'Malcolm Todd' && title === 'You Owe Me') return { artist: 'Malcolm Todd', title: 'You Owe Me' };
      return null;
    },
  };
  const { server, baseUrl } = await startServer({ youtubeDeps });
  try {
    const res = await request(baseUrl, 'GET', '/api/youtube/resolve-title?title=' + encodeURIComponent('You Owe Me - Malcolm Todd (Official Audio)'));
    assert.equal(res.status, 200);
    assert.deepEqual(res.json(), { artist: 'Malcolm Todd', title: 'You Owe Me' });
    // Both orders were tried, noise-suffix-stripped, before falling back to the swap.
    assert.deepEqual(calls, [
      { artist: 'You Owe Me', title: 'Malcolm Todd' },
      { artist: 'Malcolm Todd', title: 'You Owe Me' },
    ]);
  } finally {
    closeServer(server);
  }
});

test('GET /api/youtube/resolve-title keeps the naive order when MusicBrainz confirms it directly', async () => {
  const youtubeDeps = {
    lookupRecording: async (artist, title) => ({ artist, title }),
  };
  const { server, baseUrl } = await startServer({ youtubeDeps });
  try {
    const res = await request(baseUrl, 'GET', '/api/youtube/resolve-title?title=' + encodeURIComponent('Akon - Lonely (Official Video)'));
    assert.deepEqual(res.json(), { artist: 'Akon', title: 'Lonely' });
  } finally {
    closeServer(server);
  }
});

test('GET /api/youtube/resolve-title falls back to the channel name as artist when MusicBrainz confirms neither order', async () => {
  const youtubeDeps = { lookupRecording: async () => null };
  const { server, baseUrl } = await startServer({ youtubeDeps });
  try {
    const res = await request(
      baseUrl, 'GET',
      '/api/youtube/resolve-title?title=' + encodeURIComponent('Some Obscure Song - Weird Title') + '&channel=' + encodeURIComponent('Some Obscure Song'),
    );
    assert.deepEqual(res.json(), { artist: 'Some Obscure Song', title: 'Weird Title' });
  } finally {
    closeServer(server);
  }
});

test('GET /api/youtube/resolve-title requires a title and is gated by the youtubeDownloadsEnabled kill switch', async () => {
  const { server, baseUrl } = await startServer();
  try {
    const missingTitle = await request(baseUrl, 'GET', '/api/youtube/resolve-title');
    assert.equal(missingTitle.status, 400);
  } finally {
    closeServer(server);
  }

  const settings = new Settings();
  settings.update({ youtubeDownloadsEnabled: false });
  const { server: server2, baseUrl: baseUrl2 } = await startServer({ settings });
  try {
    const res = await request(baseUrl2, 'GET', '/api/youtube/resolve-title?title=x');
    assert.equal(res.status, 404);
  } finally {
    closeServer(server2);
  }
});

test('POST /api/library/rescan: admin-gated, adds new files, prunes gone ones and stale queue entries', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-rescan-'));
  try {
    await fs.writeFile(path.join(dir, 'Artist One - Song One.mp4'), '');
    const songIndex = new SongIndex();
    const queue = new Queue();
    const adminAuth = new AdminAuth('1234');
    const token = adminAuth.login('1234');
    const youtubeDeps = { mediaDir: dir, probe: async () => null };
    const { server, baseUrl } = await startServer({ songIndex, queue, adminAuth, youtubeDeps });
    try {
      // No token: rejected.
      const unauth = await request(baseUrl, 'POST', '/api/library/rescan', {});
      assert.equal(unauth.status, 401);

      const first = await request(baseUrl, 'POST', '/api/library/rescan', {}, { token });
      assert.equal(first.status, 200);
      assert.deepEqual(first.json(), { songCount: 1, added: 1, removed: 0 });
      assert.equal(songIndex.getAll().length, 1);
      const staleSong = songIndex.getAll()[0];

      // A queue entry for a song that's about to disappear from disk.
      queue.add(staleSong.id);
      await fs.rm(path.join(dir, 'Artist One - Song One.mp4'));
      await fs.writeFile(path.join(dir, 'Artist Two - Song Two.mp4'), '');

      const second = await request(baseUrl, 'POST', '/api/library/rescan', {}, { token });
      assert.equal(second.status, 200);
      assert.deepEqual(second.json(), { songCount: 1, added: 1, removed: 1 });
      assert.equal(songIndex.getAll().length, 1);
      assert.equal(songIndex.getAll()[0].title, 'Song Two');
      // The stale queue entry for the now-gone song was pruned, not left as a dead 404.
      assert.equal(queue.snapshot().length, 0);
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/library/optimize: admin-gated, extracts thumbnails for songs missing one, skips songs with no thumbnail source', async () => {
  const songIndex = new SongIndex([
    { id: 'song-a', title: 'Song A', artist: null, hasThumbnail: true, thumbnailStreamIndex: 1 },
    { id: 'song-b', title: 'Song B', artist: null, hasThumbnail: true, thumbnailStreamIndex: 1 },
    { id: 'song-c', title: 'Song C', artist: null, hasThumbnail: false },
  ]);
  const adminAuth = new AdminAuth('1234');
  const token = adminAuth.login('1234');
  const extractedFor = [];
  const ensureThumbnail = async (song) => {
    extractedFor.push(song.id);
    return song.id === 'song-b' ? null : `/fake/${song.id}.jpg`;
  };
  const { server, baseUrl } = await startServer({ songIndex, adminAuth, ensureThumbnail });
  try {
    const unauth = await request(baseUrl, 'POST', '/api/library/optimize', {});
    assert.equal(unauth.status, 401);

    const res = await request(baseUrl, 'POST', '/api/library/optimize', {}, { token });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json(), { songCount: 2, extracted: 1, failed: 1 });
    // Only songs with hasThumbnail=true are attempted — song-c has no
    // thumbnail source (no cover art, no video stream) so there's nothing
    // ensureThumbnail could extract; matches the lazy route's own 404.
    assert.deepEqual(extractedFor.sort(), ['song-a', 'song-b']);
  } finally {
    closeServer(server);
  }
});

test('POST /api/library/optimize: a pre-set cancel flag stops it before extracting anything', async () => {
  const songIndex = new SongIndex([
    { id: 'song-a', title: 'Song A', artist: null, hasThumbnail: true, thumbnailStreamIndex: 1 },
  ]);
  const adminAuth = new AdminAuth('1234');
  const token = adminAuth.login('1234');
  const extractedFor = [];
  const ensureThumbnail = async (song) => {
    extractedFor.push(song.id);
    return `/fake/${song.id}.jpg`;
  };
  const { server, baseUrl } = await startServer({ songIndex, adminAuth, ensureThumbnail });
  try {
    await fs.writeFile(scanStatus.DEFAULT_CANCEL_PATH, '');
    const res = await request(baseUrl, 'POST', '/api/library/optimize', {}, { token });
    assert.deepEqual(res.json(), { cancelled: true, songCount: 1, extracted: 0, failed: 0 });
    assert.deepEqual(extractedFor, []);
  } finally {
    closeServer(server);
    await fs.rm(scanStatus.DEFAULT_CANCEL_PATH, { force: true });
  }
});

test('POST /api/library/rescan: MEDIA_DIR unreachable returns a clean error and does not wipe the existing index', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-rescan-missing-'));
  try {
    await fs.writeFile(path.join(dir, 'Artist One - Song One.mp4'), '');
    const songIndex = new SongIndex();
    const queue = new Queue();
    const adminAuth = new AdminAuth('1234');
    const token = adminAuth.login('1234');
    const youtubeDeps = { mediaDir: dir, probe: async () => null };
    const { server, baseUrl } = await startServer({ songIndex, queue, adminAuth, youtubeDeps });
    try {
      const first = await request(baseUrl, 'POST', '/api/library/rescan', {}, { token });
      assert.equal(first.status, 200);
      assert.equal(songIndex.getAll().length, 1);

      // Simulates the drive going away between requests (real report: an
      // unplugged/remounted MEDIA_DIR used to 500 the whole route via an
      // unhandled ENOENT).
      await fs.rm(dir, { recursive: true, force: true });

      const second = await request(baseUrl, 'POST', '/api/library/rescan', {}, { token });
      assert.equal(second.status, 503);
      assert.match(second.json().error, /not reachable/);
      // Existing index left as-is, not wiped to empty.
      assert.equal(songIndex.getAll().length, 1);
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('POST /api/library/rescan: a pre-set cancel flag stops the scan and leaves the existing index untouched', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-rescan-cancel-'));
  try {
    await fs.writeFile(path.join(dir, 'Artist One - Song One.mp4'), '');
    const songIndex = new SongIndex();
    const queue = new Queue();
    const adminAuth = new AdminAuth('1234');
    const token = adminAuth.login('1234');
    const youtubeDeps = { mediaDir: dir, probe: async () => null };
    const { server, baseUrl } = await startServer({ songIndex, queue, adminAuth, youtubeDeps });
    try {
      const first = await request(baseUrl, 'POST', '/api/library/rescan', {}, { token });
      assert.equal(first.status, 200);
      assert.equal(songIndex.getAll().length, 1);

      await fs.writeFile(scanStatus.DEFAULT_CANCEL_PATH, '');
      const second = await request(baseUrl, 'POST', '/api/library/rescan', {}, { token });
      assert.deepEqual(second.json(), { cancelled: true, songCount: 1 });
      assert.equal(songIndex.getAll().length, 1); // untouched

      const stillFlagged = await fs.access(scanStatus.DEFAULT_CANCEL_PATH).then(() => true, () => false);
      assert.equal(stillFlagged, false); // route clears the flag once honored
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(scanStatus.DEFAULT_CANCEL_PATH, { force: true });
  }
});

test('POST /api/library/rescan with background: answers at once, reports progress, can be cancelled', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-rescan-background-'));
  try {
    for (const n of [1, 2, 3]) await fs.writeFile(path.join(dir, `Artist - Song ${n}.mp4`), '');
    const songIndex = new SongIndex();
    const adminAuth = new AdminAuth('1234');
    const token = adminAuth.login('1234');
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const youtubeDeps = { mediaDir: dir, probe: async () => { await gate; return null; } };
    const { server, baseUrl } = await startServer({ songIndex, adminAuth, youtubeDeps });
    const status = async () => (await request(baseUrl, 'GET', '/api/library/rescan', undefined, { token })).json();
    const until = async (check) => { for (;;) { const s = await status(); if (check(s)) return s; await new Promise((r) => setTimeout(r, 10)); } };
    try {
      for (const [method, url] of [['GET', '/api/library/rescan'], ['POST', '/api/library/rescan/cancel']]) {
        assert.equal((await request(baseUrl, method, url)).status, 401);
      }
      assert.equal((await request(baseUrl, 'POST', '/api/library/rescan', { background: true }, { token })).status, 202);
      await until((s) => s.running && s.total === 3);
      await request(baseUrl, 'POST', '/api/library/rescan/cancel', {}, { token });
      release();
      const cancelled = await until((s) => !s.running);
      assert.equal(cancelled.cancelled, true);
      assert.equal(cancelled.songCount, 0);

      await request(baseUrl, 'POST', '/api/library/rescan', { background: true }, { token });
      const done = await until((s) => !s.running);
      assert.deepEqual([done.cancelled, done.failed, done.done, done.songCount], [false, false, 3, 3]);

      await fs.rm(dir, { recursive: true });
      await request(baseUrl, 'POST', '/api/library/rescan', { background: true }, { token });
      const failed = await until((s) => !s.running);
      assert.deepEqual([failed.failed, failed.songCount], [true, 3]);
    } finally {
      closeServer(server);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(scanStatus.DEFAULT_CANCEL_PATH, { force: true });
  }
});

test("buildSongIndex(): finds downloads in the app's own folder, but not the idle video or converted songs next to them", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-own-folder-'));
  try {
    for (const file of ['songs/A - One.mp4', 'data/karaoke_app-downloads/B - Two.mp4', 'data/cache/idle/idle.mp4', 'data/cache/tv/abc.mp4']) {
      await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await fs.writeFile(path.join(dir, file), '');
    }
    // A separate process, because the folders are read once when the app is loaded.
    const code = `require(${JSON.stringify(require.resolve('../src/server'))}).buildSongIndex({ statusPath: ${JSON.stringify(path.join(dir, 'status.json'))} })
      .then((index) => { console.log('titles=' + index.getAll().map((s) => s.title).sort()); process.exit(); })`;
    const env = { ...process.env, MEDIA_DIR: path.join(dir, 'songs'), KARAOKE_DATA_DIR: path.join(dir, 'data'), KARAOKE_CACHE_DIR: path.join(dir, 'data', 'cache'), KARAOKE_LOG_DIR: path.join(dir, 'logs') };
    const { stdout } = await require('node:util').promisify(require('node:child_process').execFile)(process.execPath, ['-e', code], { env });
    assert.match(stdout, /^titles=One,Two$/m);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('buildSongIndex(): with MEDIA_DIR unset, writes a status entry explaining there is nothing to scan', async () => {
  const statusPath = path.join(os.tmpdir(), `karaoke-test-boot-status-${Date.now()}.json`);
  const previousMediaDir = process.env.MEDIA_DIR;
  delete process.env.MEDIA_DIR;
  try {
    await buildSongIndex({ statusPath });
    const status = JSON.parse(await fs.readFile(statusPath, 'utf8'));
    assert.match(status.phase, /no media folder/i);
    assert.equal(status.finished, false);
  } finally {
    if (previousMediaDir === undefined) delete process.env.MEDIA_DIR; else process.env.MEDIA_DIR = previousMediaDir;
    await fs.rm(statusPath, { force: true });
  }
});

test('buildSongIndex(): with a real MEDIA_DIR, writes scan progress reaching done === total', async () => {
  const statusPath = path.join(os.tmpdir(), `karaoke-test-boot-status-${Date.now()}.json`);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-boot-scan-'));
  const previousMediaDir = process.env.MEDIA_DIR;
  process.env.MEDIA_DIR = dir;
  try {
    await fs.writeFile(path.join(dir, 'Artist One - Song One.mp4'), '');
    await buildSongIndex({ statusPath });
    const status = JSON.parse(await fs.readFile(statusPath, 'utf8'));
    assert.equal(status.phase, 'Scanning library...');
    assert.equal(status.done, 1);
    assert.equal(status.total, 1);
  } finally {
    if (previousMediaDir === undefined) delete process.env.MEDIA_DIR; else process.env.MEDIA_DIR = previousMediaDir;
    await fs.rm(statusPath, { force: true });
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/queue refuses unknown songs and cuts names, avatars and ids to plain short text', async () => {
  const { server, baseUrl, queue } = await startServer();
  try {
    assert.equal((await request(baseUrl, 'POST', '/api/queue', { songId: 'nope' })).status, 404);
    await request(baseUrl, 'POST', '/api/queue', { songId: 'song-a', addedBy: 'x'.repeat(500), avatar: '../../secret', deviceId: { a: 1 } });
    const [item] = queue.snapshot();
    assert.equal(item.addedBy.length, 24);
    assert.equal(item.avatar, null);
    assert.equal(item.deviceId, null);
  } finally {
    closeServer(server);
  }
});

test('device ids never leave the server, a guest recognizes their songs by owner key', async () => {
  const { server, baseUrl } = await startServer();
  try {
    const added = (await request(baseUrl, 'POST', '/api/queue', { songId: 'song-a', deviceId: 'device-123' })).json();
    const listed = (await request(baseUrl, 'GET', '/api/queue')).json()[0];
    const { ownerKey } = (await request(baseUrl, 'GET', '/api/queue/owner-key?deviceId=device-123')).json();
    assert.ok(ownerKey);
    assert.equal(added.ownerKey, ownerKey);
    assert.equal(listed.ownerKey, ownerKey);
    assert.doesNotMatch(JSON.stringify([added, listed]), /device-123/);
  } finally {
    closeServer(server);
  }
});

test('song lists leave out file paths and raw tags; /api/songs/count counts the library', async () => {
  const songIndex = new SongIndex([{ id: 'a', title: 'A', artist: 'X', filePath: path.join('home', 'me', 'X - A.mp4'), metadata: { secret: 1 } }]);
  const { server, baseUrl } = await startServer({ songIndex });
  try {
    for (const song of [(await request(baseUrl, 'GET', '/api/songs')).json()[0], (await request(baseUrl, 'GET', '/api/songs/a')).json()]) {
      assert.equal(song.filePath, undefined);
      assert.equal(song.metadata, undefined);
      assert.equal(song.fileName, 'X - A');
    }
    assert.deepEqual((await request(baseUrl, 'GET', '/api/songs/count')).json(), { count: 1 });
  } finally {
    closeServer(server);
  }
});

test('a downloaded song that is no longer in the library is offered again', async () => {
  const youtubeDeps = {
    searchYoutube: async () => [{ videoId: 'kept', title: 'K' }, { videoId: 'deleted', title: 'D' }],
    checkYtDlpAvailable: async () => true,
  };
  const downloadedVideos = new DownloadedVideoIds({ kept: 'song-a', deleted: 'song-gone' });
  const { server, baseUrl } = await startServer({ youtubeDeps, downloadedVideos });
  try {
    const res = await request(baseUrl, 'GET', '/api/youtube/search?q=x');
    assert.deepEqual(res.json().results.map((r) => r.videoId), ['deleted']);
  } finally {
    closeServer(server);
  }
});

test('requests from another website are refused, for the API and the WebSocket', async () => {
  const { server, baseUrl, wsUrl } = await startServer();
  try {
    const res = await new Promise((resolve, reject) => {
      http.request(`${baseUrl}/api/queue`, { method: 'POST', headers: { origin: 'http://evil.example', 'content-type': 'application/json', connection: 'close' } }, resolve).on('error', reject).end('{"songId":"song-a"}');
    });
    res.resume();
    assert.equal(res.statusCode, 403);
    const ws = new WebSocket(wsUrl, { origin: 'http://evil.example' });
    const [err] = await once(ws, 'error');
    assert.match(err.message, /401|403/);
  } finally {
    closeServer(server);
  }
});
