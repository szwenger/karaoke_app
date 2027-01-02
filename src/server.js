const http = require('node:http');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const fs = require('node:fs/promises');
const express = require('express');
const compression = require('compression');
const { WebSocketServer } = require('ws');
const { Queue, ConflictError } = require('./queue');
const { MpvClient } = require('./mpv');
const { spawnMpv } = require('./mpvProcess');
const { scanMediaFolder, SongIndex, buildSongRecord, ffprobe, mapWithConcurrency, DEFAULT_PROBE_CONCURRENCY } = require('./songIndex');
const { PlaybackController } = require('./playback');
const { PlaybackOrchestrator } = require('./playbackOrchestrator');
const { readFixedPin, AdminAuth, isSameOrigin } = require('./auth');
const { buildHostInfo } = require('./hostInfo');
const { Settings } = require('./settings');
const { loadScanCache, saveScanCache } = require('./scanCache');
const scanStatus = require('./scanStatus');
const { ensureThumbnailExtracted } = require('./thumbnails');
const { StatsLog, loadStatsLog } = require('./statsLog');
const { ArtistPhotos } = require('./artistPhoto');
const { loadConfig, resolveChannelParserRules, CONFIG_PATH } = require('./config');
const { UpdateChecker } = require('./updateCheck');
const { requireHost, folderStatus, wifiProblem, saveWifi } = require('./hostSetup');
const { MODE_PRESETS, MODE_SETTINGS_KEYS, pick } = require('./modes');
const { keepQueue } = require('./queuePersistence');
const { loadPersistedSettings, savePersistedSettings } = require('./settingsPersistence');
const { CustomModePresets } = require('./modePresets');
const { DownloadedVideoIds } = require('./downloadedVideoIds');
const { Favorites } = require('./favorites');
const { LyricsStore } = require('./lyricsStore');
const { fetchLyrics } = require('./lyrics');
const { buildIdleScreen, IDLE_SCREEN_PATH } = require('./idleScreen');
const { TvPlayer, tvOverlay } = require('./tvPlayer');
const { TvMedia } = require('./tvMedia');
const { IdleOverlay } = require('./idleOverlay');
const {
  checkYtDlpAvailable,
  searchYoutube,
  downloadYoutubeVideo,
  cleanupPartialDownload,
  downloadFailureKind,
  applyMetadataTags,
  getDownloadsDir,
  resolveDownloadsRoot,
  sanitizeFilenameComponent,
  stripYoutubeNoiseSuffix,
  DOWNLOADS_DIRNAME,
  APP_LOCAL_MEDIA_ROOT,
} = require('./youtube');
const { lookupRecording, fetchCoverArt } = require('./musicbrainz');
const { lookupTrack: lookupYandexTrack } = require('./yandexMusic');
const { splitArtistTitle } = require('./titleSplit');
const platform = require('../platform');
const { log } = require('./log');

const PORT = process.env.PORT || 3000;
// Broadcast to every client at this cadence even when nothing else changed —
// what lets the browser (public/app.js) tell "quiet, nothing happening" apart
// from "the connection silently died" (a WiFi drop that never resets the TCP
// session fires no 'close' event at all, so with zero traffic the client
// would otherwise wait forever). See attachWebSocketServer() below.
const HEARTBEAT_INTERVAL_MS = 15_000;

// A song counts as "downloaded" if its file sits anywhere under a
// karaoke_app-downloads folder — true regardless of which root it landed
// under (a real MEDIA_DIR, or the APP_LOCAL_MEDIA_ROOT fallback used when
// MEDIA_DIR is unset/unreachable, see src/youtube.js's resolveDownloadsRoot),
// so this needs no mediaDir/effectiveMediaDir of its own to check against.
// Used to scope the metadata-edit feature below to
// downloaded songs only,
// never the read-only scanned library.
function isDownloadedSongPath(filePath) {
  // Guards against test fixtures/edge cases with no filePath at all (real
  // scanned/downloaded songs always have one) — never a real 500 over what's
  // just a display flag.
  return typeof filePath === 'string' && filePath.split(path.sep).includes(DOWNLOADS_DIRNAME);
}

function isPathInside(root, filePath) {
  const rel = path.relative(root, filePath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// A downloaded song's file lives under either the real mediaDir or the
// APP_LOCAL_MEDIA_ROOT fallback (see src/youtube.js's resolveDownloadsRoot),
// whichever was reachable at download time — that can differ from which one
// is reachable *now* (e.g. a library drive reconnected since), so this picks
// whichever root the file is actually under today rather than re-deriving it
// from current mediaDir reachability the way a fresh download does. Getting
// this wrong would feed buildSongRecord a bogus mediaDir, producing a
// "../"-laden relative path and a broken/inconsistent song id.
function resolveMediaRootForDownloadedPath(filePath, mediaDir) {
  if (mediaDir && isPathInside(mediaDir, filePath)) return mediaDir;
  if (isPathInside(APP_LOCAL_MEDIA_ROOT, filePath)) return APP_LOCAL_MEDIA_ROOT;
  return mediaDir || APP_LOCAL_MEDIA_ROOT; // not expected for a real downloaded song; safe fallback
}

// A guest's device id is what lets them remove their own songs, so it must not
// be sent to everyone. Clients get this key instead and compare it with their
// own (GET /api/queue/owner-key).
function ownerKey(deviceId) {
  return deviceId ? createHash('sha256').update(String(deviceId)).digest('hex').slice(0, 16) : null;
}

function withOwnerKey({ deviceId, ...item }) {
  return { ...item, ownerKey: ownerKey(deviceId) };
}

function publicPlaybackState({ nowPlaying, ...state }) {
  return { ...state, nowPlaying: nowPlaying && withOwnerKey(nowPlaying) };
}

// Who added a song, as sent by the client. All optional; anything that isn't
// plain short text is dropped rather than refused.
function singerFromRequest({ addedBy, avatar, deviceId } = {}) {
  const text = (value, maxLength) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, maxLength) : null);
  return {
    addedBy: text(addedBy, 24),
    avatar: /^[\w-]+\.\w+$/.test(avatar ?? '') ? avatar : null, // a file name in assets/avatars
    deviceId: text(deviceId, 64),
  };
}

// Queue items only store an opaque songId (see src/queue.js — it doesn't
// know about songs on purpose). Clients need title/artist to display
// anything meaningful, so the server resolves it here before responding,
// rather than making every client fetch each song individually.
function enrichQueueSnapshot(snapshot, songIndex) {
  return snapshot.map(withOwnerKey).map((item) => {
    const song = songIndex.getById(item.songId);
    // hasThumbnail lets the frontend decide whether to bother requesting
    // GET /api/songs/:id/thumbnail for this row at all, same convention as
    // nowPlaying's own hasThumbnail field (see PlaybackOrchestrator).
    return {
      ...item,
      title: song ? song.title : item.songId,
      artist: song ? song.artist : null,
      hasThumbnail: Boolean(song?.hasThumbnail),
      // Only consumed by the personal queue-position/ETA panel (see
      // computeMyQueueStatus() in public/app.js) — null when ffprobe
      // couldn't determine a duration, same as nowPlaying's own field.
      duration: song?.duration ?? null,
    };
  });
}

const RECOMMENDATION_LIMIT = 5;
const CATALOGUE_COVERS = 42;

// 'YYYY-MM-DD' → timestamp of that day's local midnight, or null if it isn't
// a real calendar date (the round-trip check rejects e.g. 2026-02-31).
function parseLocalDay(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? ''));
  if (!match) return null;
  const [y, m, d] = match.slice(1).map(Number);
  const date = new Date(y, m - 1, d);
  return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d ? date.getTime() : null;
}

// Resolves stats-log top-song entries (songId/title/artist snapshotted at
// play time) against the live SongIndex, so the response carries current,
// full song records (id/hasThumbnail/etc. — same shape the frontend already
// renders for search results) rather than a stale text snapshot. A songId
// that no longer resolves (library rescanned, file removed) is just dropped,
// same "drop what's gone, don't get stuck on it" convention as
// PlaybackOrchestrator#tryAdvance. Callers pass the full ranking and the
// limit is applied AFTER dropping — limiting first let a handful of
// unresolvable top entries empty the whole section.
function resolveTopSongs(topSongs, songIndex, limit) {
  return topSongs.map((entry) => songIndex.getById(entry.songId)).filter(Boolean).slice(0, limit);
}

function pickRandomSongs(allSongs, limit) {
  const pool = [...allSongs];
  const picked = [];
  while (pool.length > 0 && picked.length < limit) {
    const index = Math.floor(Math.random() * pool.length);
    picked.push(pool.splice(index, 1)[0]);
  }
  return picked;
}

// Generic "admin-gated only if a settings flag says so" middleware factory —
// used for queue controls (restrictQueueControlsToAdmin), playback controls
// (restrictPlaybackControlsToAdmin, play/pause/next), and the Speed/Key/
// Volume slider group (restrictPlaybackSlidersToAdmin). The first two default
// to open (see src/settings.js) per explicit request: everyone can use them
// by default, and an admin can lock either down independently, not the other
// way around. The slider group defaults the other way (restricted) since
// that matches its pre-existing hardcoded-admin-only behavior.
function conditionalAdmin(adminAuth, settings, settingKey) {
  const requireAdmin = adminAuth.middleware();
  return (req, res, next) => {
    if (!settings.getState()[settingKey]) return next();
    return requireAdmin(req, res, next);
  };
}

// Root-cause fix for a bug that already bit this app once (see the history on
// POST /api/youtube/download below): Express 4 does not forward a rejected
// promise from an async handler to error-handling middleware (fixed in
// Express 5, not what this app is on) — an unhandled rejection inside one
// means the request just hangs forever with no response at all, and in a
// test that hang leaks the server's socket and keeps the whole `node --test`
// process alive. That was patched at the one route it was found on; every
// async handler below is now wrapped here instead, so a future one can't
// reintroduce the same bug by simply forgetting a try/catch.
function asyncRoute(handler) {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

const normalizeForCompare = (s) => String(s || '').toLowerCase().trim();

// Backend counterpart to the frontend's synchronous naive guess
// (public/app.js's splitYoutubeTitle) — corrects it against MusicBrainz when
// possible. YouTube video titles don't reliably follow "Artist - Title":
// official-artist self-uploads and "(Official Audio)"-style channels often
// use "Title - Artist" instead, and a naive split can't tell the two
// conventions apart from the string alone. This was confirmed as the actual
// cause of real swapped-artist/title duplicates in the library (a real
// download landed as "You Owe Me - Malcolm Todd" instead of "Malcolm Todd -
// You Owe Me"): stripping YouTube noise suffixes ("(Official Audio)" etc,
// see stripYoutubeNoiseSuffix — required for either order to match at all)
// and querying MusicBrainz for the swapped order resolves it correctly,
// confirmed against the real API.
//
// Tries the naive split first; if MusicBrainz doesn't confirm it but does
// confirm the swapped order, uses that instead. The YouTube channel name
// (often the artist's own channel) is a tie-breaker only when MusicBrainz
// confirms neither order. Never throws; always resolves *some* guess — same
// enrichment-only, best-effort contract as lookupRecording itself.
//
// Both halves get their trailing "(Official Audio)"-style noise stripped
// before being returned, not just for the MusicBrainz query — swapping the
// *raw* halves would otherwise relocate that noise onto whichever field it
// didn't start on (a real case: "You Owe Me - Malcolm Todd (Official Audio)"
// naively swaps to artist "Malcolm Todd (Official Audio)", worse than where
// it started), so the clean version is what both the query and the result
// use throughout.
async function resolveYoutubeArtistTitle(rawTitle, channel, lookupRecordingImpl) {
  const split = splitArtistTitle(rawTitle);
  if (!split) return { artist: channel || '', title: stripYoutubeNoiseSuffix(rawTitle) };

  const guess = { artist: stripYoutubeNoiseSuffix(split.artist), title: stripYoutubeNoiseSuffix(split.title) };
  const swapped = { artist: guess.title, title: guess.artist };

  const confirms = (candidateArtist, mbResult) =>
    mbResult && normalizeForCompare(mbResult.artist) === normalizeForCompare(candidateArtist);

  const mbForGuess = await lookupRecordingImpl(guess.artist, guess.title).catch(() => null);
  if (confirms(guess.artist, mbForGuess)) return guess;

  const mbForSwapped = await lookupRecordingImpl(swapped.artist, swapped.title).catch(() => null);
  if (confirms(swapped.artist, mbForSwapped)) return swapped;

  if (channel) {
    const normalizedChannel = normalizeForCompare(channel);
    const channelMatches = (artist) => {
      const normalizedArtist = normalizeForCompare(artist);
      return normalizedArtist.length > 0 && (normalizedChannel.includes(normalizedArtist) || normalizedArtist.includes(normalizedChannel));
    };
    if (channelMatches(swapped.artist) && !channelMatches(guess.artist)) return swapped;
  }
  return guess;
}

function createApp(
  queue,
  songIndex = new SongIndex(),
  playback = new PlaybackController(null),
  adminAuth = new AdminAuth(),
  hostInfo = { pin: adminAuth.getPin(), url: null, qrDataUrl: null },
  settings = new Settings(),
  orchestrator = new PlaybackOrchestrator(null, queue, songIndex, settings),
  ensureThumbnail = ensureThumbnailExtracted,
  youtubeDeps = {},
  statsLog = new StatsLog(),
  modePresets = new CustomModePresets(),
  downloadedVideos = new DownloadedVideoIds(),
  favorites = new Favorites(),
  lyrics = new LyricsStore(),
  jobProgress = new EventEmitter(),
) {
  // All overridable for tests (same injectable-trailing-param convention as
  // `ensureThumbnail` above) — `mediaDir` defaults to the same env var
  // buildSongIndex() itself reads, so a real boot needs no extra wiring.
  const {
    searchYoutube: searchYoutubeImpl = searchYoutube,
    downloadYoutubeVideo: downloadYoutubeVideoImpl = downloadYoutubeVideo,
    cleanupPartialDownload: cleanupPartialDownloadImpl = cleanupPartialDownload,
    applyMetadataTags: applyMetadataTagsImpl = applyMetadataTags,
    lookupRecording: lookupRecordingImpl = lookupRecording,
    lookupYandexTrack: lookupYandexTrackImpl = lookupYandexTrack,
    fetchLyrics: fetchLyricsImpl = fetchLyrics,
    fetchCoverArt: fetchCoverArtImpl = fetchCoverArt,
    checkYtDlpAvailable: checkYtDlpAvailableImpl = checkYtDlpAvailable,
    resolveDownloadsRoot: resolveDownloadsRootImpl = resolveDownloadsRoot,
    probe = ffprobe,
    pickFolder = platform.pickFolder,
    saveMediaDir = platform.saveMediaDir,
    configPath = CONFIG_PATH,
    tvPlayer = null,
    onWifiChange = async () => {},
    updates = { check: async () => null },
    runInstaller = platform.runInstaller,
    artistPhotos = new ArtistPhotos(),
  } = youtubeDeps;
  // Not const: the host can pick another folder while the app runs (below).
  let { mediaDir = process.env.MEDIA_DIR } = youtubeDeps;
  // The songs of mediaDir are not loaded: the drive was missing at boot, or the scan was cancelled.
  let needsScan = Boolean(songIndex.scanFailed);

  const app = express();
  const requireAdminForQueueControls = conditionalAdmin(adminAuth, settings, 'restrictQueueControlsToAdmin');
  const requireAdminForPlaybackControls = conditionalAdmin(adminAuth, settings, 'restrictPlaybackControlsToAdmin');
  const requireAdminForDownloads = conditionalAdmin(adminAuth, settings, 'restrictDownloadsToAdmin');
  // Speed/Key/Volume (see src/playback.js and PlaybackOrchestrator's
  // setVolume/setMuted) — used to be hardcoded unconditionally admin-only
  // with no settings flag at all; moved onto the same conditionalAdmin shape
  // as everything else here so a guest who can't use them also doesn't see
  // them (see index.html/app.js), not just a disabled slider. Default true
  // (see src/settings.js) preserves that old always-admin behavior until an
  // admin opts to open it up.
  const requireAdminForPlaybackSliders = conditionalAdmin(adminAuth, settings, 'restrictPlaybackSlidersToAdmin');
  // Gates both YouTube routes below regardless of admin status — this is a
  // full kill switch (see src/settings.js), not a restriction, per explicit
  // request: "off" means off for everyone, admins included.
  function requireYoutubeEnabled(req, res, next) {
    if (!settings.getState().youtubeDownloadsEnabled) return res.status(404).json({ error: 'not found' });
    next();
  }
  // No other website may change anything here, not even what a guest may change.
  app.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || isSameOrigin(req)) return next();
    res.status(403).json({ error: 'cross-site request refused' });
  });
  app.use(compression());
  app.use(express.json());
  app.use(express.static(path.join(__dirname, '..', 'public')));
  // Serves assets/fonts/*.ttf (self-hosted Manrope/Unbounded/Space Mono,
  // already committed for the TV-side idle overlay — see src/idleOverlayTemplates.js)
  // and assets/avatars/*.jfif (candidate avatar picker images) to the guest webapp itself, which needs them over
  // real HTTP rather than the file:// URLs the headless-Chromium overlay
  // renderer uses. Same LAN-only exposure as every other static file here.
  app.use('/assets', express.static(path.join(__dirname, '..', 'assets')));

  if (tvPlayer) { // the TV app, see src/tvPlayer.js
    app.get('/tv/info', (req, res) => res.json({ karaokeTv: true })); // how the app recognises the server
    app.get('/tv/screen', (req, res) => {
      const html = tvPlayer.screenHtml();
      if (html === null) return res.status(404).end();
      res.set('Cache-Control', 'no-store').type('html').send(html);
    });
    app.get('/tv/media/:play', (req, res, next) => {
      const file = tvPlayer.fileFor(req.params.play);
      if (!file) return res.status(404).end();
      // Answers Range requests, which skipping and resuming need. The cache may be in a dot folder.
      res.sendFile(path.resolve(file), { dotfiles: 'allow' }, (err) => {
        if (err && !res.headersSent) next(err);
      });
    });
  }

  // Public: the control-center page's own in-app QR modal fetches this (the
  // TV/host side no longer does — mpv shows its own generated idle screen
  // now, see src/idleScreen.js, not a separate public/host.html page). The
  // PIN it carries is only ever rendered in that in-app modal, not anywhere
  // room-visible — but that modal is reachable by every guest (see
  // index.html's "This device" group), not just an admin, so an admin can
  // opt out of handing out the PIN this way via showAdminPinInQrModal. Only
  // gates this endpoint's own field, not mpv's TV-facing idle-screen QR
  // (src/idleScreen.js), which the request didn't ask to change.
  app.get('/api/admin/display-info', (req, res) => {
    const showPin = settings.getState().showAdminPinInQrModal;
    res.json(showPin ? hostInfo : { ...hostInfo, pin: null });
  });

  app.get('/api/version', (req, res) => {
    // tv: this server has no window or tray of its own (see admin.pinHelperTextTv).
    res.json({ version: require('../package.json').version, tv: !!tvPlayer });
  });

  // Admin-only PIN lookup for the tray's "Show admin PIN" menu item — kept
  // separate from the public display-info above, which display-info's
  // showAdminPinInQrModal gate is about hiding the PIN from *guests* in the
  // in-app QR modal (see src/settings.js), not from the host sitting at the
  // tray icon. Reusing display-info there meant turning that setting off
  // silently broke the tray menu item too. requireAdmin auto-admits over
  // loopback (trustLoopback, real boot only), same as every other tray call.
  app.get('/api/admin/pin', adminAuth.middleware(), (req, res) => {
    res.json({ pin: adminAuth.getPin() });
  });

  // Public read (every client needs to know the current restriction to
  // decide whether to show its own queue controls); only admins can change it.
  app.get('/api/settings', (req, res) => {
    res.json(settings.getState());
  });

  // Public, same reasoning as GET /api/settings above: a guest viewing the
  // startup Mode Selector (see public/app.js, gated by settings.showModeSelector)
  // needs to see the mode list even without being an admin — only actually
  // *applying* one requires admin, via the existing POST /api/settings below.
  app.get('/api/modes', (req, res) => {
    res.json([...MODE_PRESETS, ...modePresets.list()]);
  });

  // Saves the party's *current* live settings (not the request body — a
  // custom preset is always "what's active right now", named) as a new
  // selectable preset. Same MODE_SETTINGS_KEYS filter as the built-in
  // presets in src/modes.js, so a custom preset can never carry
  // showModeSelector either.
  app.post('/api/modes', adminAuth.middleware(), asyncRoute(async (req, res) => {
    const name = String(req.body?.name ?? '').trim();
    if (!name) return res.status(400).json({ error: 'name is required' });
    const preset = await modePresets.add(name, pick(settings.getState(), MODE_SETTINGS_KEYS));
    res.status(201).json(preset);
  }));

  // Only ever matches a custom preset's id — built-in presets (src/modes.js)
  // never live in `modePresets`, so trying to delete one 404s here with no
  // special-case check needed.
  app.delete('/api/modes/:id', adminAuth.middleware(), asyncRoute(async (req, res) => {
    const removed = await modePresets.remove(req.params.id);
    if (!removed) return res.status(404).json({ error: 'preset not found' });
    res.status(204).end();
  }));

  app.post('/api/settings', adminAuth.middleware(), (req, res) => {
    try {
      res.json(settings.update(req.body));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ---- Setup on the host computer (src/hostSetup.js) ----
  const hostOnly = requireHost(adminAuth);
  app.get('/api/host/setup', hostOnly, asyncRoute(async (req, res) => {
    const songCount = songIndex.getAll().length;
    const { wifiSsid = '', wifiPassword = '' } = loadConfig(configPath);
    res.json({ mediaDir: mediaDir || null, folderStatus: await folderStatus(mediaDir, songCount, needsScan), songCount, wifiSsid, wifiPassword });
  }));

  // Opens the system's folder picker on the host's screen and answers once it
  // is closed. Nothing changes yet, so the client can ask first when songs are
  // waiting in the queue. Then it calls use-folder and POST /api/library/rescan.
  let pickerOpen = false;
  let pickedFolder = null;
  app.post('/api/host/choose-folder', hostOnly, asyncRoute(async (req, res) => {
    if (pickerOpen) return res.status(409).json({ error: 'the folder window is already open' });
    pickerOpen = true;
    try {
      const picked = await pickFolder(mediaDir);
      if (!picked) return res.json({ cancelled: true });
      await fs.readdir(picked);
      pickedFolder = picked;
      res.json({ mediaDir: picked });
    } catch (err) {
      log.warn('Choosing the song folder failed:', err.message);
      res.status(500).json({ error: err.message });
    } finally {
      pickerOpen = false;
    }
  }));

  // Takes no path from the client: only the folder that was just picked.
  app.post('/api/host/use-folder', hostOnly, asyncRoute(async (req, res) => {
    const folder = pickedFolder;
    if (!folder) return res.status(409).json({ error: 'choose a folder first' });
    try {
      await fs.readdir(folder); // the drive may have been unplugged since
      await saveMediaDir(folder);
    } catch (err) {
      log.warn('Changing the song folder failed:', err.message);
      return res.status(500).json({ error: err.message });
    }
    pickedFolder = null;
    mediaDir = folder;
    needsScan = true;
    res.json({ mediaDir });
  }));

  app.post('/api/host/wifi', hostOnly, asyncRoute(async (req, res) => {
    const { ssid, password } = req.body || {};
    const problem = wifiProblem(ssid, password);
    if (problem) return res.status(400).json({ error: problem });
    try {
      await saveWifi(configPath, { ssid, password });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
    // Redrawing the TV screen takes a few seconds; the reply doesn't wait for it.
    onWifiChange({ ssid, password }).catch((err) => log.warn('Updating the Wi-Fi QR code failed:', err.message));
    res.json({ ok: true });
  }));

  app.get('/api/host/update', hostOnly, asyncRoute(async (req, res) => {
    const update = await updates.check();
    res.json(update && { version: update.version, url: update.url, canInstall: Boolean(update.setup) });
  }));

  // Answers once the setup window is starting; setup then closes this app itself.
  let installing = false;
  app.post('/api/host/update/install', hostOnly, asyncRoute(async (req, res) => {
    if (installing) return res.status(409).json({ error: 'the update is already being downloaded' });
    installing = true;
    try {
      await runInstaller(await updates.download());
      res.json({ ok: true });
    } catch (err) {
      log.warn('Installing the update failed:', err.message);
      res.status(502).json({ error: err.message });
    } finally {
      installing = false;
    }
  }));

  app.post('/api/admin/login', (req, res) => {
    const token = adminAuth.login(String(req.body?.pin ?? ''));
    if (!token) return res.status(401).json({ error: 'incorrect PIN' });
    res.json({ token });
  });

  // Lets a phone that already has a token (from localStorage, a previous
  // server run) find out whether it's still valid — tokens don't survive a
  // server restart, so a stale one must be detected and cleared client-side.
  app.get('/api/admin/session', adminAuth.middleware(), (req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/playback', (req, res) => {
    res.json({ ...playback.getState(), ...publicPlaybackState(orchestrator.getState()) });
  });

  // Open to everyone by default, admin-restrictable via restrictPlaybackControlsToAdmin
  // (see src/settings.js) — unlike speed/key below, which stay unconditionally
  // admin-only (that setting doesn't apply to them, wasn't part of the request).
  app.post('/api/playback/next', requireAdminForPlaybackControls, asyncRoute(async (req, res) => {
    await orchestrator.next();
    res.json(publicPlaybackState(orchestrator.getState()));
  }));

  app.post('/api/playback/pause', requireAdminForPlaybackControls, asyncRoute(async (req, res) => {
    try {
      res.json(publicPlaybackState(await orchestrator.setPaused(req.body?.paused)));
    } catch (err) {
      if (err instanceof RangeError) return res.status(400).json({ error: err.message });
      res.status(503).json({ error: err.message });
    }
  }));

  app.post('/api/playback/speed', requireAdminForPlaybackSliders, asyncRoute(async (req, res) => {
    try {
      res.json(await playback.setSpeed(Number(req.body?.speed)));
    } catch (err) {
      if (err instanceof RangeError) return res.status(400).json({ error: err.message });
      res.status(503).json({ error: err.message });
    }
  }));

  app.post('/api/playback/key', requireAdminForPlaybackSliders, asyncRoute(async (req, res) => {
    try {
      res.json(await playback.setKey(Number(req.body?.semitones)));
    } catch (err) {
      if (err instanceof RangeError) return res.status(400).json({ error: err.message });
      res.status(503).json({ error: err.message });
    }
  }));

  // Global volume/mute (see PlaybackOrchestrator's setVolume/setMuted) —
  // lives on the orchestrator, not PlaybackController, since it's the one
  // class that already owns every other mpv volume decision (intermission
  // fades, idle-screen mute) and needs to apply a chosen volume regardless
  // of what's currently loaded. Same admin gating as speed/key above.
  app.post('/api/playback/volume', requireAdminForPlaybackSliders, asyncRoute(async (req, res) => {
    try {
      res.json(publicPlaybackState(await orchestrator.setVolume(Number(req.body?.volume))));
    } catch (err) {
      if (err instanceof RangeError) return res.status(400).json({ error: err.message });
      res.status(503).json({ error: err.message });
    }
  }));

  app.post('/api/playback/mute', requireAdminForPlaybackSliders, asyncRoute(async (req, res) => {
    try {
      res.json(publicPlaybackState(await orchestrator.setMuted(req.body?.muted)));
    } catch (err) {
      if (err instanceof RangeError) return res.status(400).json({ error: err.message });
      res.status(503).json({ error: err.message });
    }
  }));

  // sort=alphabetical/recent/mostPlayed (settings.showLibraryBrowse:
  // without it there is no way to browse/find the full
  // library, e.g. a just-downloaded YouTube song, without typing a query
  // that happens to match it) — applies on top of whatever search() already
  // returned, including a plain "list everything" call (empty q). Anything
  // else (missing, unrecognized) leaves the existing relevance/scan order
  // alone. alphabetical is the frontend's default (2026-09-20 follow-up —
  // browsing no longer requires picking a sort first), by title rather than
  // artist since that's the song list's own primary/left-most label.
  // 'favorites' FILTERS down to only favorited songs (unlike the other three,
  // which just reorder) — most-recently-favorited first, per
  // favorites.ids()'s own ordering (see src/favorites.js).
  const songIdOf = (play) => songIndex.findPlayed(play)?.id ?? play.songId;

  function sortSongs(songs, sort) {
    if (sort === 'alphabetical') return [...songs].sort((a, b) => a.title.localeCompare(b.title));
    if (sort === 'recent') return [...songs].sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0));
    if (sort === 'mostPlayed') {
      const counts = new Map(statsLog.getTopSongs({ limit: Infinity, songIdOf }).map((s) => [s.songId, s.count]));
      return [...songs].sort((a, b) => (counts.get(b.id) ?? 0) - (counts.get(a.id) ?? 0));
    }
    if (sort === 'favorites') {
      const order = new Map(favorites.ids().map((id, i) => [id, i]));
      return songs.filter((s) => order.has(s.id)).sort((a, b) => order.get(a.id) - order.get(b.id));
    }
    return songs;
  }

  // What a client gets to see of a song: no folder names of the host computer
  // and no raw file tags. The extra flags are always sent; settings decide
  // whether the frontend shows them (favorites, lyrics, the edit button).
  function publicSongs(songs) {
    return songs.map(({ filePath, metadata, ...song }) => ({
      ...song,
      fileName: filePath ? path.parse(filePath).name : null, // tells versions apart in the duplicate picker
      isFavorite: favorites.has(song.id),
      hasLyrics: lyrics.has(song.id),
      isDownloaded: isDownloadedSongPath(filePath),
    }));
  }

  app.get('/api/songs', (req, res) => {
    const results = sortSongs(songIndex.search(req.query.q, settings.getState().russianTransliterationSearch), req.query.sort);
    res.json(publicSongs(results));
  });

  // Before /api/songs/:id, which would take "count" for an id.
  app.get('/api/songs/count', (req, res) => {
    res.json({ count: songIndex.getAll().length });
  });

  // Favorites (settings.favoritesEnabled) — global, no accounts, open to every guest like the
  // rest of the queue/search surface; the setting only gates whether the
  // frontend shows the star UI at all, same convention as searchFiltersEnabled.
  app.get('/api/favorites', (req, res) => {
    const songs = favorites.ids().map((id) => songIndex.getById(id)).filter(Boolean);
    res.json(publicSongs(songs));
  });

  app.post('/api/favorites/:songId', asyncRoute(async (req, res) => {
    if (!songIndex.getById(req.params.songId)) return res.status(404).json({ error: 'not found' });
    await favorites.add(req.params.songId);
    res.json({ ok: true });
  }));

  app.delete('/api/favorites/:songId', asyncRoute(async (req, res) => {
    const removed = await favorites.remove(req.params.songId);
    if (!removed) return res.status(404).json({ error: 'not found' });
    res.json({ ok: true });
  }));

  // Main-search filters (settings.searchFiltersEnabled). Public and
  // ungated, same convention as /api/artists above: the setting only gates
  // whether the frontend shows the filter icon that fetches this. Distinct
  // channel names only (no per-channel song counts needed by the toggle
  // list) — songs with no channel (root-level files) are omitted since
  // they're never individually toggleable, only "hide compilations" covers
  // those that also happen to be compilations.
  //
  // libraryChannels excludes every YouTube-fallback download's own channel
  // subfolder: each download nests
  // under its own per-video channel (see POST /api/youtube/download above),
  // so a party doing a handful of one-off downloads used to flood this list
  // with one-song channels a guest would never actually want to toggle.
  // hasDownloadedSongs instead lets the frontend offer one umbrella
  // "hide YouTube downloads" toggle covering all of them at once.
  app.get('/api/songs/channels', (req, res) => {
    const libraryChannels = new Set();
    let hasDownloadedSongs = false;
    for (const song of songIndex.getAll()) {
      if (isDownloadedSongPath(song.filePath)) {
        hasDownloadedSongs = true;
      } else if (song.channel) {
        libraryChannels.add(song.channel);
      }
    }
    res.json({ libraryChannels: [...libraryChannels].sort(), hasDownloadedSongs });
  });

  // Registered BEFORE the /api/songs/:id route below — Express matches in
  // registration order, so "recommendations" would otherwise be swallowed as
  // an :id lookup (404, since no real song has that id) and this route would
  // never be reached. hot/bestOfAllTime are only included when they have at
  // least one real qualifying play (see resolveTopSongs above) — an empty
  // array rather than topping up with random filler, per explicit request:
  // `random` alone covers a party with no stats yet. Frontend only renders a
  // section that isn't empty.
  app.get('/api/songs/recommendations', (req, res) => {
    const hot = resolveTopSongs(statsLog.getTopSongs({ windowDays: 7, limit: Infinity, weighted: true, songIdOf }), songIndex, RECOMMENDATION_LIMIT);
    const bestOfAllTime = resolveTopSongs(statsLog.getTopSongs({ limit: Infinity, songIdOf }), songIndex, RECOMMENDATION_LIMIT);
    const random = pickRandomSongs(songIndex.getAll(), RECOMMENDATION_LIMIT);
    res.json({
      hot: publicSongs(hot),
      bestOfAllTime: publicSongs(bestOfAllTime),
      random: publicSongs(random),
    });
  });

  // isFavorite lets the now-playing bar star bootstrap its correct state for
  // a song that arrived via the 'nowPlaying' WS broadcast rather than a
  // rendered list (see loadNowPlayingFavoriteState() in public/app.js).
  app.get('/api/songs/:id', (req, res) => {
    const song = songIndex.getById(req.params.id);
    if (!song) return res.status(404).json({ error: 'not found' });
    res.json(publicSongs([song])[0]);
  });

  // Caps concurrent lazy thumbnail extractions across simultaneous requests — a burst of
  // fresh search results each triggering a first-time extraction could
  // otherwise spawn an unbounded pile of concurrent ffmpeg processes. Cache
  // hits (the common case once "Optimize library" has run) resolve almost
  // instantly even while queued behind slower extractions, so this only
  // meaningfully throttles genuine first-time extractions.
  let activeThumbnailExtractions = 0;
  const thumbnailExtractionQueue = [];
  function withThumbnailConcurrencyLimit(fn) {
    return new Promise((resolve, reject) => {
      const run = () => {
        activeThumbnailExtractions++;
        fn().then(resolve, reject).finally(() => {
          activeThumbnailExtractions--;
          const next = thumbnailExtractionQueue.shift();
          if (next) next();
        });
      };
      if (activeThumbnailExtractions < DEFAULT_PROBE_CONCURRENCY) run();
      else thumbnailExtractionQueue.push(run);
    });
  }

  // Lazily extracted and cached on first request (see src/thumbnails.js) —
  // most files have no embedded cover art at all, so extracting eagerly for every song at scan time would
  // mostly be wasted work.
  app.get('/api/songs/:id/thumbnail', asyncRoute(async (req, res) => {
    const song = songIndex.getById(req.params.id);
    if (!song?.hasThumbnail) return res.status(404).end();
    const { thumbnailExtractionEnabled } = settings.getState();
    const thumbPath = await withThumbnailConcurrencyLimit(() =>
      ensureThumbnail(song, { allowExtraction: thumbnailExtractionEnabled }));
    if (!thumbPath) return res.status(404).end();
    res.sendFile(thumbPath);
  }));

  // Lazy, same convention as the thumbnail route above — lyrics text is
  // only fetched when the fullscreen lyrics panel is actually opened
  // (public/app.js), not pushed to every song list response.
  app.get('/api/songs/:id/lyrics', (req, res) => {
    const song = songIndex.getById(req.params.id);
    if (!song || !lyrics.has(song.id)) return res.status(404).json({ error: 'not found' });
    res.json({ lyrics: lyrics.get(song.id).lyrics });
  });

  // Sibling members of a song's duplicate group (see src/duplicateDetection.js
  // + src/songIndex.js's SongIndex.setSongs) for the frontend's version
  // picker — includes the song itself so the frontend can render the whole
  // group directly from one response. Empty array when the song has no
  // group (nothing to pick between) or doesn't exist.
  app.get('/api/songs/:id/duplicates', (req, res) => {
    const song = songIndex.getById(req.params.id);
    if (!song?.duplicateGroupId) return res.json([]);
    res.json(publicSongs(songIndex.getAll().filter((s) => s.duplicateGroupId === song.duplicateGroupId)));
  });

  // Artist catalogue.
  // Public, not gated on settings.catalogueEnabled — that only gates whether
  // the frontend shows the entry point, same as /api/stats/party. :key is an
  // opaque namespaced key from GET /api/artists ("artist:ac/dc"); the client
  // URL-encodes it and Express decodes it back.
  app.get('/api/artists', (req, res) => {
    res.json(songIndex.getArtists());
  });

  app.get('/api/artists/:key/songs', (req, res) => {
    const songs = songIndex.getArtistSongs(req.params.key);
    if (!songs) return res.status(404).json({ error: 'not found' });
    res.json(publicSongs(songs));
  });

  // For the desktop catalogue while no artist is open: covers of random
  // artists. Only real covers, a frame of a karaoke video is mostly lyrics.
  app.get('/api/catalogue/covers', (req, res) => {
    const covers = [];
    for (const { key } of pickRandomSongs(songIndex.getArtists().filter((a) => !a.special), Infinity)) {
      const [song] = pickRandomSongs(songIndex.getArtistSongs(key).filter((s) => s.thumbnailStreamIndex != null), 1);
      if (song) covers.push({ key, songId: song.id });
      if (covers.length === CATALOGUE_COVERS) break;
    }
    res.json(covers);
  });

  // One photo, or two for a duo like "A, B" that has none of its own. Only
  // artists from the library, so nobody can make the server look up anything else.
  app.get('/api/artists/:key/photos', asyncRoute(async (req, res) => {
    const artist = songIndex.getArtists().find((a) => a.key === req.params.key);
    if (!artist) return res.status(404).json({ error: 'not found' });
    if (artist.special || !settings.getState().artistPhotosEnabled) return res.json([]);
    let photos = [await artistPhotos.find(artist.name)];
    const names = artist.name.split(/\s*[,&]\s*/).filter(Boolean);
    if (!photos[0] && names.length > 1) photos = await Promise.all(names.slice(0, 2).map((name) => artistPhotos.find(name)));
    res.json(photos.filter(Boolean).map(({ file, ...credit }) => ({ url: `/api/artist-photos/${file}`, ...credit })));
  }));

  app.get('/api/artist-photos/:file', (req, res) => {
    const filePath = artistPhotos.filePath(req.params.file);
    if (!filePath) return res.status(404).end();
    res.sendFile(filePath, { maxAge: '1d' }, (err) => {
      if (err && !res.headersSent) res.status(404).end();
    });
  });

  // Admin-only, unconditionally (not gated by a restrict* setting — this is
  // a real filesystem/ffprobe operation, not a party-fairness knob). Reuses
  // the same scanMediaFolder + scanCache mechanism buildSongIndex() runs at
  // boot: the directory walk itself always runs fresh (needed to notice
  // added/removed files), but per-file ffprobe is skipped for anything whose
  // relativePath::size::mtimeMs cache key is unchanged (src/scanCache.js) —
  // so a rescan after a handful of files changed only actually probes those
  // few, not the whole library. Replacing songIndex wholesale with the fresh
  // scan result is what prunes gone files — anything
  // missing from the new list just isn't there anymore, no separate "is this
  // still on disk" check needed.
  // For the button in the phone settings: what GET /api/library/rescan reports.
  let rescan = { running: false, done: 0, total: 0 };

  async function rescanLibrary() {
    const current = { running: true, done: 0, total: 0 };
    rescan = current;
    const finish = (status, body) => {
      Object.assign(current, { running: false, cancelled: Boolean(body.cancelled), failed: status !== 200 });
      return { status, body };
    };
    const scannedDir = mediaDir;
    if (!scannedDir) return finish(503, { error: 'no media folder configured' });
    let songs;
    try {
      const cache = await loadScanCache();
      let lastSavedAt = Date.now();
      songs = await scanMediaFolder(scannedDir, {
        cache,
        probe,
        channelParserRules: resolveChannelParserRules(loadConfig()),
        isCancelled: scanStatus.isCancelled,
        onFilesFound: (total) => { current.total = total; },
        onProgress: (done, total) => {
          current.done = done;
          // Throttled to ~10s (matching buildSongIndex()'s own status-write
          // throttle) rather than firing on every file — a large library
          // rescan can tick hundreds of times a second, which was hammering
          // the status file with an unthrottled synchronous write per file.
          // The final (done === total) tick always writes so the splash
          // still gets an accurate last update.
          const now = Date.now();
          const dueToSave = now - lastSavedAt >= 10_000;
          if (dueToSave || done === total) {
            scanStatus.writeStatus({ phase: 'Rescanning library...', done, total });
          }
          // Piggybacks on the same throttle — a cancelled rescan still
          // keeps whatever files it already re-probed cached for next time,
          // rather than only saving once at the very end. Fire-and-forget:
          // the final `await saveScanCache(cache)` after the loop is the
          // authoritative save, so this doesn't also need a done === total
          // branch (that would just be a redundant concurrent save right at
          // the end).
          if (dueToSave) {
            lastSavedAt = now;
            saveScanCache(cache).catch((err) => log.warn('Failed to save scan cache (next scan will be slower):', err.message));
          }
        },
      });
      await saveScanCache(cache);
    } catch (err) {
      // Mirrors buildSongIndex()'s boot-time handling of an unreachable
      // MEDIA_DIR (drive unplugged/remounted): report it cleanly instead of
      // 500ing, and leave the existing songIndex/queue untouched (we never
      // reach setSongs below) rather than wiping the library to empty.
      // ponytail: single active song index, no per-drive history — a
      // reconnect of the *same* drive is fine (kept as-is), but swapping to
      // a different drive still means starting over; upgrade path is
      // caching the last few drives' scan results keyed by volume if that's
      // ever needed.
      log.warn(`Library rescan failed to read ${scannedDir}: ${err.message}`);
      scanStatus.writeStatus({ phase: 'Rescan failed', finished: true, error: err.message });
      scanStatus.clearCancelFlag(); // or it would stop the next scan
      return finish(503, { error: `Media folder not reachable: ${scannedDir}` });
    }
    // The folder was changed during this scan: its songs must not replace the new folder's.
    if (scannedDir !== mediaDir) {
      scanStatus.clearCancelFlag(); // it was meant for this scan, not for the new folder's
      scanStatus.writeStatus({ phase: 'Rescan cancelled', finished: true });
      return finish(409, { error: 'the song folder was changed during the scan' });
    }
    if (scanStatus.isCancelled()) {
      scanStatus.clearCancelFlag();
      scanStatus.writeStatus({ phase: 'Rescan cancelled', finished: true });
      return finish(200, { cancelled: true, songCount: songIndex.getAll().length });
    }
    needsScan = false;
    // Songs downloaded while there was no song folder live in the app's own folder.
    for (const song of songIndex.getAll()) {
      if (!isPathInside(APP_LOCAL_MEDIA_ROOT, song.filePath) || songs.some((s) => s.id === song.id)) continue;
      if (await fs.access(song.filePath).then(() => true, () => false)) songs.push(song);
    }
    const previousIds = new Set(songIndex.getAll().map((s) => s.id));
    const newIds = new Set(songs.map((s) => s.id));
    const added = songs.filter((s) => !previousIds.has(s.id)).length;
    const removed = [...previousIds].filter((id) => !newIds.has(id)).length;
    songIndex.setSongs(songs);
    queue.pruneMissingSongs(newIds);
    jobProgress.emit('library');
    scanStatus.writeStatus({ phase: 'Rescan complete', finished: true });
    return finish(200, { songCount: songs.length, added, removed });
  }

  // `background` answers at once: a phone gives up on a request that takes minutes.
  app.post('/api/library/rescan', adminAuth.middleware(), asyncRoute(async (req, res) => {
    const start = () => rescanLibrary().catch((err) => {
      Object.assign(rescan, { running: false, failed: true });
      throw err;
    });
    if (req.body?.background) {
      if (!rescan.running) start().catch((err) => log.warn('Library rescan failed:', err.message));
      return res.status(202).json({});
    }
    const { status, body } = await start();
    res.status(status).json(body);
  }));

  app.get('/api/library/rescan', adminAuth.middleware(), (req, res) => {
    res.json({ ...rescan, songCount: songIndex.getAll().length });
  });

  app.post('/api/library/rescan/cancel', adminAuth.middleware(), (req, res) => {
    if (rescan.running) scanStatus.requestCancel();
    res.json({});
  });

  // Admin-only batch thumbnail pre-extraction ("Optimize library"): runs the
  // exact same ensureThumbnail() every GET /api/songs/:id/thumbnail already
  // does lazily per-request, but as one deliberate pass over every song
  // missing a cached thumbnail — for a user willing to wait through a
  // one-time prep run instead of hitting lazy-extraction latency live
  // during a party. Same concurrency cap and
  // time-throttled progress logging as buildSongIndex()'s scan, so a large
  // library doesn't look hung.
  app.post('/api/library/optimize', adminAuth.middleware(), asyncRoute(async (req, res) => {
    const songs = songIndex.getAll().filter((s) => s.hasThumbnail);
    let lastLogAt = Date.now();
    let extracted = 0;
    let completed = 0;
    await mapWithConcurrency(
      songs,
      DEFAULT_PROBE_CONCURRENCY,
      async (song) => {
        const path = await ensureThumbnail(song);
        if (path) extracted++;
        return path;
      },
      (done, total) => {
        completed = done;
        // Throttled to ~10s, same reasoning as the rescan route above —
        // only the periodic/final tick writes status, not every song.
        const now = Date.now();
        if (now - lastLogAt >= 10_000 || done === total) {
          scanStatus.writeStatus({ phase: 'Optimizing library...', done, total });
          console.log(`Library optimize: extracting thumbnails... ${done}/${total}`);
          lastLogAt = now;
        }
      },
      scanStatus.isCancelled,
    );
    if (scanStatus.isCancelled()) {
      scanStatus.clearCancelFlag();
      scanStatus.writeStatus({ phase: 'Optimize cancelled', finished: true });
      return res.json({ cancelled: true, songCount: songs.length, extracted, failed: completed - extracted });
    }
    scanStatus.writeStatus({ phase: 'Optimize complete', finished: true });
    res.json({ songCount: songs.length, extracted, failed: completed - extracted });
  }));

  // Public, same reasoning as GET /api/settings — showPartyStats only gates
  // whether the frontend *renders* this data (see updatePartyStatsVisibility
  // in public/app.js), not whether the route exists; matches how
  // showQueueEta/showModeSelector etc. work (no route gating).
  app.get('/api/stats/party', (req, res) => {
    res.json(statsLog.getPartyStats(songIdOf));
  });

  // deviceId (see public/app.js's getDeviceId()) scopes this to one device's
  // own history — there's no auth on it (same trust model as everything else
  // in this app), but nothing links a
  // deviceId back to a real identity either.
  app.get('/api/stats/personal', (req, res) => {
    const deviceId = String(req.query.deviceId || '');
    if (!deviceId) return res.status(400).json({ error: 'deviceId is required' });
    res.json(statsLog.getPersonalStats(deviceId, songIdOf));
  });

  // ---- Stats management (admin) ----
  // Always available regardless of logServerStats — cleaning up or restoring
  // old data is just as useful with logging currently off.

  app.get('/api/stats/export', adminAuth.middleware(), (req, res) => {
    res.json(statsLog.getEntries());
  });

  // Every logged song with its play count, for the admin's "delete one
  // song's plays" picker.
  app.get('/api/stats/songs', adminAuth.middleware(), (req, res) => {
    res.json(statsLog.getTopSongs({ limit: Infinity, songIdOf }));
  });

  // from/to are inclusive host-local days (YYYY-MM-DD), matching the
  // <input type="date"> values the admin panel sends.
  function playsInRange(req, res) {
    const from = parseLocalDay(req.query.from);
    const to = parseLocalDay(req.query.to);
    if (from === null || to === null) {
      res.status(400).json({ error: 'from and to must be YYYY-MM-DD dates' });
      return null;
    }
    if (from > to) {
      res.status(400).json({ error: 'from must not be after to' });
      return null;
    }
    const end = new Date(to);
    end.setDate(end.getDate() + 1); // exclusive end: start of the day after `to`
    return (e) => e.startedAt >= from && e.startedAt < end.getTime();
  }

  // Preview count for the confirmation popup.
  app.get('/api/stats/range', adminAuth.middleware(), (req, res) => {
    const predicate = playsInRange(req, res);
    if (predicate) res.json({ count: statsLog.countWhere(predicate) });
  });

  app.delete('/api/stats/range', adminAuth.middleware(), asyncRoute(async (req, res) => {
    const predicate = playsInRange(req, res);
    if (predicate) res.json({ removed: await statsLog.deleteWhere(predicate) });
  }));

  app.delete('/api/stats/songs/:songId', adminAuth.middleware(), asyncRoute(async (req, res) => {
    res.json({ removed: await statsLog.deleteWhere((e) => songIdOf(e) === req.params.songId) });
  }));

  app.delete('/api/stats', adminAuth.middleware(), asyncRoute(async (req, res) => {
    res.json({ removed: await statsLog.deleteWhere(() => true) });
  }));

  // Raw JSONL body (text/plain) rather than JSON: a long party history easily
  // exceeds the global express.json() 100kb limit.
  app.post('/api/stats/import', adminAuth.middleware(), express.text({ type: 'text/plain', limit: '50mb' }), asyncRoute(async (req, res) => {
    if (typeof req.body !== 'string' || !req.body.trim()) return res.status(400).json({ error: 'empty import file' });
    const result = await statsLog.importJsonl(req.body);
    if (result.imported === 0 && result.duplicates === 0) return res.status(400).json({ error: 'no valid play records found' });
    res.json(result);
  }));

  // Public preview as long as the feature isn't fully disabled — everyone can
  // search/preview YouTube results, only requireAdminForDownloads (below)
  // gates the actual download. Never throws (see src/youtube.js); an empty
  // or missing query just returns [] rather than erroring.
  //
  // `ytDlpAvailable` rides along in the same response rather than a separate
  // endpoint — a missing yt-dlp binary and a real "found nothing" both look
  // like an empty results array, and without this the frontend has no way to
  // tell a genuine empty search apart from the feature quietly doing nothing
  // (found during real use: yt-dlp wasn't on PATH yet, so every search
  // silently resolved [] with zero feedback — looked exactly like the button
  // "not doing anything").
  //
  // Results already downloaded through this app's own fallback (see
  // downloadedVideos/POST /api/youtube/download below) are filtered out here
  // rather than left for the frontend to dedupe — always on, no settings
  // flag, same reasoning as the always-on "already in library" text-match
  // check in the confirm modal (docs/youtube-fallback.md's Duplicate
  // detection section): it only ever helps, there's no heuristic to misfire.
  app.get('/api/youtube/search', requireYoutubeEnabled, asyncRoute(async (req, res) => {
    const [results, ytDlpAvailable] = await Promise.all([
      searchYoutubeImpl(req.query.q),
      checkYtDlpAvailableImpl(),
    ]);
    // A download that has since been deleted from the library is offered again.
    const isInLibrary = (videoId) => {
      const songId = downloadedVideos.songId(videoId);
      return downloadedVideos.has(videoId) && (songId === null || Boolean(songIndex.getById(songId)));
    };
    res.json({ results: results.filter((r) => !isInLibrary(r.videoId)), ytDlpAvailable });
  }));

  // Backend correction of the frontend's synchronous naive "Artist - Title"
  // split (public/app.js's splitYoutubeTitle) — see resolveYoutubeArtistTitle
  // above for why this exists and what it fixes. Same access gating as
  // search itself: anyone who can search can get a corrected guess; only the
  // actual download (below) is admin-gated when restrictDownloadsToAdmin is on.
  app.get('/api/youtube/resolve-title', requireYoutubeEnabled, asyncRoute(async (req, res) => {
    const rawTitle = String(req.query.title || '');
    if (!rawTitle.trim()) return res.status(400).json({ error: 'title is required' });
    const channel = req.query.channel ? String(req.query.channel) : null;
    res.json(await resolveYoutubeArtistTitle(rawTitle, channel, lookupRecordingImpl));
  }));

  // Confirmed Artist/Songname from the frontend's confirm modal
  // are what's actually saved as the filename and the song index's
  // title/artist — MusicBrainz only enriches embedded tags afterward, it
  // never overrides these.
  // Wrapped in try/catch top to bottom — found via a real environment, not
  // hypothetical: Express 4's async route handlers don't auto-forward a
  // rejected promise to an error handler (fixed in Express 5, not what this
  // app is on), so an unhandled rejection here (e.g. fs.mkdir failing
  // because MEDIA_DIR points at a drive that momentarily isn't mounted —
  // exactly the "USB drive remounting under a different letter" scenario)
  // meant the
  // request never got any response at all, not even an error one. A test
  // client awaiting that response then hangs forever, which — because the
  // hang happens *inside* the awaited request, before the test's own
  // `finally { closeServer(server) }` can run — leaks that server's open
  // socket and keeps the entire `node --test` process alive well past every
  // other test finishing. Confirmed by reproducing it directly: a real
  // dev-machine MEDIA_DIR pointing at a drive letter that isn't currently
  // mounted, isolated down to this exact fs.mkdir call.
  const activeDownloads = new Set(); // output paths, so two guests can't write the same file
  app.post('/api/youtube/download', requireYoutubeEnabled, requireAdminForDownloads, asyncRoute(async (req, res) => {
    const { videoId, artist, title, channel, progressId } = req.body || {};
    const { addedBy, avatar, deviceId } = singerFromRequest(req.body);
    if (!videoId || !artist || !title) {
      return res.status(400).json({ error: 'videoId, artist, and title are required' });
    }
    if (!/^[\w-]+$/.test(videoId)) return res.status(400).json({ error: 'invalid videoId' });
    const reportProgress = (step, status) => {
      if (progressId) jobProgress.emit('progress', { progressId, step, status });
    };
    // Cancel support (real report: the confirm modal's Cancel button was
    // disabled — and so entirely unusable — for the whole download): the
    // frontend aborts its own fetch, which Node surfaces here as the
    // *response's* 'close' event firing before it was ever finished. That's
    // the actual signal a client gave up — no bespoke cancel protocol needed.
    // Deliberately `res`, not `req`, on('close') — confirmed empirically:
    // `req`'s 'close' means "the request body finished being received,"
    // which for a small JSON POST fires almost immediately, well before any
    // response is sent, and falsely aborted every single download attempt.
    // The `signal` this drives is threaded into downloadYoutubeVideoImpl,
    // which hands it straight to execFile (kills yt-dlp natively on abort).
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    try {
      // MEDIA_DIR unset, or pointing at a drive that isn't actually mounted
      // right now (e.g. a USB library drive unplugged) — falls back to a
      // folder inside the app's own directory rather than failing the
      // download outright. Found via a real download attempt in exactly
      // this state, which failed with `ENOENT ... mkdir '\\?'`.
      const effectiveMediaDir = await resolveDownloadsRootImpl(mediaDir);
      const downloadsDir = getDownloadsDir(effectiveMediaDir);
      // Nested one level by channel (sanitized the same way artist/title
      // are) so "channel = nearest containing folder" (src/songIndex.js's
      // resolveChannel) is one rule for every file, scanned or downloaded.
      // Falls back to a generic "YouTube" bucket when no channel was sent
      // (e.g. an older/API-only caller).
      const channelName = sanitizeFilenameComponent(channel || '');
      const channelFolder = /^\.*$/.test(channelName) ? 'YouTube' : channelName; // "" or ".." is not a folder name
      const downloadDir = path.join(downloadsDir, channelFolder);
      await fs.mkdir(downloadDir, { recursive: true });
      const filenameStem = `${sanitizeFilenameComponent(artist)} - ${sanitizeFilenameComponent(title)}`;
      const outPath = path.join(downloadDir, `${filenameStem}.mp4`);
      if (activeDownloads.has(outPath)) return res.status(409).json({ error: 'this song is already being downloaded' });
      activeDownloads.add(outPath);
      res.on('close', () => activeDownloads.delete(outPath));
      // Already downloaded earlier: use that file, and never delete it on cancel.
      const alreadyThere = await fs.access(outPath).then(() => true, () => false);
      const discardDownload = () => (alreadyThere ? undefined : cleanupPartialDownloadImpl(downloadDir, filenameStem));

      reportProgress('downloading', 'active');
      const { ok: downloaded, reason: downloadFailureReason } = alreadyThere
        ? { ok: true }
        : await downloadYoutubeVideoImpl(videoId, outPath, { signal: controller.signal });
      reportProgress('downloading', 'done');
      // Canceled mid-download: yt-dlp was killed (downloaded resolves false
      // either way), and whatever it had written so far — the finished file,
      // or in-progress fragments — must not linger. The client is already
      // gone, so there's nothing to respond to.
      if (controller.signal.aborted) {
        await discardDownload();
        return;
      }
      if (!downloaded) {
        // The client shows its own short text for the code; yt-dlp's full
        // message is in the log.
        return res.status(502).json({ error: 'download failed', code: `youtube.failed.${downloadFailureKind(downloadFailureReason)}` });
      }

      // Both best-effort — a tagging or metadata-lookup failure must not fail
      // an otherwise-successful download (same philosophy as the pause/loop-file
      // resets in playbackOrchestrator.js).
      //
      // The confirmed artist/title are always written as a tags floor, even
      // when MusicBrainz finds nothing to enrich with (a real gap: this API
      // skews Western/English, so an obscure or non-English artist — a real
      // one hit this — often just isn't in it) — found via a real downloaded
      // file coming back with **no embedded tags at all**, not even the values
      // the admin had just confirmed in the modal, because the old code only
      // called applyMetadataTagsImpl when lookupRecordingImpl returned
      // non-null. MusicBrainz's own artist/title/album/date (spread on top,
      // when found) are enrichment over that floor, same as before — still
      // never touches the actual filename or song-index record, only the
      // file's embedded tags.
      //
      // MusicBrainz is tried first; Yandex Music (src/yandexMusic.js) is a
      // fallback consulted only when MusicBrainz genuinely finds nothing —
      // added by explicit request for better coverage of Russian/CIS artists,
      // which MusicBrainz's own catalog is weak on. Both are
      // best-effort/never-throwing; either failing or finding nothing just
      // means less enrichment on top of the confirmed-artist/title floor
      // above, never a failed download.
      reportProgress('metadata', 'active');
      let enrichment = await lookupRecordingImpl(artist, title).catch(() => null);
      if (!enrichment) enrichment = await lookupYandexTrackImpl(artist, title).catch(() => null);
      reportProgress('metadata', 'done');

      // artist/title/album/date/comment are the only fields that actually
      // survive as mp4 container tags (see src/musicbrainz.js) —
      // recordingId/releaseGroupId/releaseId are MusicBrainz-only IDs, kept
      // out of the written tags and used below just to fetch cover art.
      const { recordingId, releaseGroupId, releaseId, ...enrichmentFields } = enrichment || {};
      const tags = { artist, title, album: null, date: null, comment: null, ...enrichmentFields };

      // Real album art, not just text fields — best-effort, only attempted
      // when MusicBrainz (not Yandex, which has no MusicBrainz IDs to look
      // art up by) found a match. A cover-fetch/write/attach failure must
      // never fail an otherwise-successful download; the temp cover file is
      // always cleaned up regardless of outcome.
      reportProgress('cover', 'active');
      let coverImagePath = null;
      if (releaseGroupId || releaseId) {
        const cover = await fetchCoverArtImpl(releaseGroupId, releaseId).catch(() => null);
        if (cover) {
          coverImagePath = `${outPath}.cover.tmp${cover.contentType?.includes('png') ? '.png' : '.jpg'}`;
          await fs.writeFile(coverImagePath, cover.buffer).catch(() => { coverImagePath = null; });
        }
      }
      reportProgress('cover', 'done');

      // Lyrics — same
      // best-effort, never-fail contract as the enrichment above. The song's
      // id doesn't exist yet (buildSongRecord hasn't run) so the result is
      // only stored once `record` is built, below.
      reportProgress('lyrics', 'active');
      let lyricsResult = null;
      if (settings.getState().lyricsEnabled) {
        lyricsResult = await fetchLyricsImpl(artist, title).catch(() => null);
      }
      reportProgress('lyrics', 'done');

      reportProgress('tagging', 'active');
      const tagged = await applyMetadataTagsImpl(outPath, tags, coverImagePath ? { coverImagePath } : {}).catch(() => false);
      if (!tagged) log.warn(`No metadata tags written for ${outPath} — see the ffmpeg failure above, if any.`);
      if (coverImagePath) await fs.rm(coverImagePath, { force: true }).catch(() => {});
      reportProgress('tagging', 'done');

      // Canceled while the file was already fully downloaded, during the
      // MusicBrainz/Yandex/tagging enrichment above (the exact case reported:
      // Cancel clicked after the file existed but before it was queued) — the
      // completed file must still not survive, and must never reach the song
      // index or the queue.
      if (controller.signal.aborted) {
        await discardDownload();
        return;
      }

      // Real remaining work (record build, full reindex, queue insert) with
      // no step of its own otherwise — see the frontend's own comment on
      // DOWNLOAD_PROGRESS_STEPS/EDIT_PROGRESS_STEPS (public/app.js).
      reportProgress('queuing', 'active');
      const record = await buildSongRecord(effectiveMediaDir, outPath, probe);
      if (lyricsResult) await lyrics.set(record.id, lyricsResult).catch((err) => log.warn(`Failed to save lyrics for ${record.id}:`, err.message));
      songIndex.setSongs([...songIndex.getAll().filter((s) => s.id !== record.id), record]);
      const queueItem = queue.add(record.id, addedBy, avatar, deviceId, settings.getState().queueOrderMode);
      // Best-effort, same as every other persistence write in this app — a
      // failure to record it just means this exact video could show up in a
      // future search again, not a failed download.
      await downloadedVideos.add(videoId, record.id).catch((err) => log.warn('Failed to record downloaded YouTube video id:', err.message));
      reportProgress('queuing', 'done');
      // Surfaced to the frontend so a guest/admin sees *why* an artist/title
      // guess wasn't enriched further, instead of a silently plain-looking
      // result indistinguishable from a real MusicBrainz/Yandex miss vs this
      // app just not trying.
      res.status(201).json({ song: publicSongs([record])[0], queueItem: withOwnerKey(queueItem), metadataFound: Boolean(enrichment) });
    } catch (err) {
      if (!controller.signal.aborted) res.status(502).json({ error: err.message });
    }
  }));

  // Narrow exception to the rule that the song library is read-only:
  // MusicBrainz/Yandex auto-tagging (see POST /api/youtube/download above)
  // isn't always right, and until now there was no way to fix a wrong
  // artist/title afterward short of hand-editing the file. Scoped to exactly
  // what an admin can actually be trusted to touch — a file THIS app itself
  // downloaded (isDownloadedSongPath) — never a scanned library file, which
  // stays read-only exactly as before.
  //
  // Renames the file (not just its tags): src/songIndex.js's buildSongRecord
  // treats filename parsing as authoritative over embedded tags for exactly
  // this reason (provider tags are unreliable) — leaving the old, wrong
  // filename in place would mean a later rescan silently reverts this edit
  // right back. A renamed file gets a new id (ids are a hash of the path
  // relative to mediaDir) — handled the
  // same way a rescan already handles any file appearing/disappearing:
  // replace the record wholesale. Queue entries, favorites and play history
  // that point at the old id are moved to the new one.
  app.post('/api/library/downloaded-songs/:id/metadata', adminAuth.middleware(), asyncRoute(async (req, res) => {
    const song = songIndex.getById(req.params.id);
    if (!song) return res.status(404).json({ error: 'not found' });
    if (!isDownloadedSongPath(song.filePath)) {
      return res.status(403).json({ error: 'only songs downloaded through this app can have their metadata edited' });
    }
    const artist = sanitizeFilenameComponent(req.body?.artist || '');
    const title = sanitizeFilenameComponent(req.body?.title || '');
    if (!artist || !title) return res.status(400).json({ error: 'artist and title are required' });
    const { progressId } = req.body || {};
    const reportProgress = (step, status) => {
      if (progressId) jobProgress.emit('progress', { progressId, step, status });
    };

    const newPath = path.join(path.dirname(song.filePath), `${artist} - ${title}${path.extname(song.filePath)}`);
    if (newPath !== song.filePath) {
      // A real collision, not this same file under a case-insensitive FS —
      // fs.access happily "finds" song.filePath itself on Windows when only
      // casing differs, which would otherwise 409 a no-op-ish rename.
      const collides = await fs.access(newPath).then(() => true, () => false);
      if (collides && path.resolve(newPath) !== path.resolve(song.filePath)) {
        return res.status(409).json({ error: 'a file with that artist/title already exists' });
      }
    }

    // Re-run the exact same MusicBrainz -> Yandex -> cover-art enrichment as
    // a fresh download (see POST /api/youtube/download above) — a real gap
    // reported live: correcting a wrong artist/title guess only fixed the
    // filename/floor tags, it never re-looked-up album/date/cover art, so a
    // song corrected from a bad guess to the right one kept whatever (or no)
    // enrichment the ORIGINAL wrong guess had happened to find.
    reportProgress('metadata', 'active');
    let enrichment = await lookupRecordingImpl(artist, title).catch(() => null);
    if (!enrichment) enrichment = await lookupYandexTrackImpl(artist, title).catch(() => null);
    reportProgress('metadata', 'done');

    const { recordingId, releaseGroupId, releaseId, ...enrichmentFields } = enrichment || {};
    const tags = { artist, title, album: null, date: null, comment: null, ...enrichmentFields };

    reportProgress('cover', 'active');
    let coverImagePath = null;
    if (releaseGroupId || releaseId) {
      const cover = await fetchCoverArtImpl(releaseGroupId, releaseId).catch(() => null);
      if (cover) {
        coverImagePath = `${song.filePath}.cover.tmp${cover.contentType?.includes('png') ? '.png' : '.jpg'}`;
        await fs.writeFile(coverImagePath, cover.buffer).catch(() => { coverImagePath = null; });
      }
    }
    reportProgress('cover', 'done');

    // Lyrics — same
    // best-effort, never-fail contract as the enrichment above. The song's
    // id doesn't exist yet (buildSongRecord hasn't run) so the result is
    // only stored once `record` is built, below.
    reportProgress('lyrics', 'active');
    let lyricsResult = null;
    if (settings.getState().lyricsEnabled) {
      lyricsResult = await fetchLyricsImpl(artist, title).catch(() => null);
      // Rename gives the song a new id (id = hash of path relative to
      // mediaDir), so a fresh lookup miss (rate limit, site down,
      // title/artist not matched verbatim) would otherwise silently orphan
      // lyrics that were already known-good under the old id — carry them
      // forward instead of losing them.
      if (!lyricsResult && lyrics.has(song.id)) lyricsResult = lyrics.get(song.id);
    }
    reportProgress('lyrics', 'done');

    // Best-effort, same philosophy as the download route's own tagging call
    // above — filename parsing (below) is what actually makes the new
    // artist/title take effect either way, tags are enrichment on top.
    reportProgress('tagging', 'active');
    const tagged = await applyMetadataTagsImpl(song.filePath, tags, coverImagePath ? { coverImagePath } : {}).catch(() => false);
    if (!tagged) log.warn(`No metadata tags written for ${song.filePath} during edit — see the ffmpeg failure above, if any.`);
    if (coverImagePath) await fs.rm(coverImagePath, { force: true }).catch(() => {});
    reportProgress('tagging', 'done');

    reportProgress('renaming', 'active');
    if (newPath !== song.filePath) await fs.rename(song.filePath, newPath);
    reportProgress('renaming', 'done');

    // Real remaining work (record build, full reindex) with no step of its
    // own otherwise — see the frontend's own comment on
    // DOWNLOAD_PROGRESS_STEPS/EDIT_PROGRESS_STEPS (public/app.js).
    reportProgress('finishing', 'active');
    const effectiveMediaDir = resolveMediaRootForDownloadedPath(newPath, mediaDir);
    const record = await buildSongRecord(effectiveMediaDir, newPath, probe);
    if (lyricsResult) await lyrics.set(record.id, lyricsResult).catch((err) => log.warn(`Failed to save lyrics for ${record.id}:`, err.message));
    songIndex.setSongs([...songIndex.getAll().filter((s) => s.id !== song.id), record]);
    queue.replaceSong(song.id, record.id);
    await Promise.all([
      favorites.replaceSong(song.id, record.id),
      statsLog.replaceSong(song.id, record),
      downloadedVideos.replaceSong(song.id, record.id),
    ]).catch((err) => log.warn(`Failed to carry over the history of ${record.title}:`, err.message));
    jobProgress.emit('library');
    reportProgress('finishing', 'done');
    res.json({ song: publicSongs([record])[0], metadataFound: Boolean(enrichment) });
  }));

  app.get('/api/queue', (req, res) => {
    res.json(enrichQueueSnapshot(queue.snapshot(), songIndex));
  });

  app.post('/api/queue', (req, res) => {
    const { songId } = req.body || {};
    if (!songId) return res.status(400).json({ error: 'songId is required' });
    if (!songIndex.getById(songId)) return res.status(404).json({ error: 'this song is not in the library' });
    const { addedBy, avatar, deviceId } = singerFromRequest(req.body);
    res.status(201).json(withOwnerKey(queue.add(songId, addedBy, avatar, deviceId, settings.getState().queueOrderMode)));
  });

  app.get('/api/queue/owner-key', (req, res) => {
    res.json({ ownerKey: ownerKey(singerFromRequest(req.query).deviceId) });
  });

  // "Remove my own song" (settings.allowRemoveOwnSong):
  // bypasses the restrictQueueControlsToAdmin gate entirely when the request
  // names a deviceId that matches this specific item's own addedBy deviceId
  // (Queue.add stores it, see src/queue.js) — checked per-request, not
  // cached, so toggling the setting live takes effect immediately. Falls
  // through to the normal conditional-admin gate otherwise (unknown item,
  // no/mismatched deviceId, or the setting off).
  app.delete('/api/queue/:id', (req, res, next) => {
    if (settings.getState().allowRemoveOwnSong) {
      const item = queue.get(req.params.id);
      const deviceId = req.body?.deviceId;
      if (item && deviceId && item.deviceId === deviceId) return next();
    }
    return requireAdminForQueueControls(req, res, next);
  }, (req, res) => {
    const removed = queue.remove(req.params.id);
    if (!removed) return res.status(404).json({ error: 'not found' });
    res.status(204).end();
  });

  app.post('/api/queue/reorder', requireAdminForQueueControls, (req, res) => {
    const { orderedIds } = req.body || {};
    if (!Array.isArray(orderedIds)) return res.status(400).json({ error: 'orderedIds must be an array' });
    try {
      res.json(queue.reorder(orderedIds).map(withOwnerKey));
    } catch (err) {
      if (err instanceof ConflictError) return res.status(409).json({ error: err.message });
      throw err;
    }
  });

  // Last-resort net for anything asyncRoute() forwards (or a synchronous
  // throw Express's own routing already catches, like the `reorder`
  // re-throw above) — without this, an escaped error falls through to
  // Express's default HTML error page instead of the JSON shape every other
  // error response in this app already uses.
  app.use((err, req, res, next) => {
    log.error('Unhandled route error:', err);
    if (res.headersSent) return next(err);
    res.status(500).json({ error: 'internal server error' });
  });

  return app;
}

function attachWebSocketServer(
  server,
  queue,
  songIndex = new SongIndex(),
  playback = new PlaybackController(null),
  settings = new Settings(),
  orchestrator = new PlaybackOrchestrator(null, queue, songIndex, settings),
  jobProgress = new EventEmitter(),
  // Trailing options object, same injectable convention as createApp's
  // `ensureThumbnail`/`youtubeDeps` — lets tests use a short interval
  // instead of waiting out the real 15s cadence.
  { heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS, tvPlayer = null } = {},
) {
  const wss = new WebSocketServer({ server, verifyClient: ({ req }) => isSameOrigin(req) });

  const broadcast = (payload) => {
    const message = JSON.stringify(payload);
    for (const client of wss.clients) {
      if (client.readyState === client.OPEN && !client.isTv) client.send(message);
    }
  };

  // Where the current song really is, asked from mpv. Clients count on from there
  // themselves, so this only has to correct them now and then. Counting alone
  // would go wrong: a phone's clock can be off, and it can't know about pauses
  // from before the page was opened.
  const sendPosition = async (client) => {
    const payload = { type: 'position', position: await orchestrator.getPosition() };
    if (payload.position === null) return;
    if (!client) broadcast(payload);
    else if (client.readyState === client.OPEN) client.send(JSON.stringify(payload));
  };

  // Reads queue.snapshot() fresh instead of trusting the emitted argument —
  // load-bearing, not stylistic. orchestrator's own internal 'change'
  // listener (registered first, at its construction in main()/startServer())
  // reentrantly calls queue.remove() from inside #tryAdvance() while THIS
  // listener is still mid-dispatch for the original queue.add() emit. Node's
  // EventEmitter delivers that nested remove's broadcast first (correct),
  // then still calls this listener a second time for the original add-emit —
  // but with the snapshot argument captured back when the item was still
  // queued, now stale. Broadcasting that stale argument re-added the
  // already-started song to every client's queue list right after the
  // nowPlaying broadcast, producing a normal (non-highlighted) queue row for
  // the song that's already playing. Reading
  // current state instead means a "late" redelivery of this listener just
  // re-broadcasts the same, still-correct snapshot — redundant, never stale.
  queue.on('change', () => broadcast({ type: 'queue', queue: enrichQueueSnapshot(queue.snapshot(), songIndex) }));
  playback.on('change', (state) => broadcast({ type: 'playback', ...state }));
  settings.on('change', (state) => broadcast({ type: 'settings', ...state }));
  orchestrator.on('change', (state) => broadcast({ type: 'nowPlaying', ...publicPlaybackState(state) }));
  // Ephemeral, per-request signal (no persistent "model" to emit a change on)
  // — routes in createApp() emit on this shared EventEmitter instead of
  // calling broadcast() directly, since broadcast() is private to this
  // closure.
  jobProgress.on('progress', (payload) => broadcast({ type: 'jobProgress', ...payload }));
  // The library was rescanned or a song was renamed: lists already shown are out of date.
  jobProgress.on('library', () => broadcast({ type: 'library' }));

  // Real open-connection count, feeding the idle overlay's "N connected"
  // line (see PlaybackOrchestrator#setConnectedCount /
  // src/idleOverlayTemplates.js) — the only genuinely live "how many people
  // are here" number this app has, since there's no guest-identity system. Recomputed from wss.clients rather than
  // hand-tracked with a counter, so it can't drift out of sync with reality.
  const notifyConnectedCount = () => {
    const count = [...wss.clients].filter((client) => client.readyState === client.OPEN && !client.isTv).length;
    orchestrator.setConnectedCount(count);
  };

  wss.on('connection', (ws, req) => {
    // A ws client socket's 'error' event throws if nothing listens for it
    // (plain EventEmitter behavior) — one phone's connection resetting
    // (WiFi drop, etc.) would otherwise crash the entire process and take
    // down every other connection and mpv control with it. 'close' always
    // follows 'error' for a socket, so no extra cleanup is needed here.
    ws.on('error', (err) => log.warn('WebSocket client error:', err.message));

    // Standard `ws` idle-connection pattern: mark alive on every pong, and
    // the interval below terminates anyone who didn't respond since the
    // last ping. Without this, a phone that vanishes without a clean close
    // (WiFi drop that never resets the TCP session, rather than a graceful
    // tab close) lingers in wss.clients forever — inflating the idle
    // screen's "N connected" count and leaking memory over a long party.
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    if (tvPlayer && req.url === '/tv') { // the TV app, not a guest
      ws.isTv = true;
      tvPlayer.attach(ws);
      return;
    }

    ws.send(JSON.stringify({ type: 'queue', queue: enrichQueueSnapshot(queue.snapshot(), songIndex) }));
    ws.send(JSON.stringify({ type: 'playback', ...playback.getState() }));
    ws.send(JSON.stringify({ type: 'settings', ...settings.getState() }));
    ws.send(JSON.stringify({ type: 'nowPlaying', ...publicPlaybackState(orchestrator.getState()) }));
    sendPosition(ws);
    notifyConnectedCount();
    ws.on('close', notifyConnectedCount);
  });

  // Two jobs sharing one interval: (1) a raw ws ping/pong round-trip so dead
  // sockets that never fire 'close' get pruned server-side (see isAlive
  // above); (2) a plain `{type:'heartbeat'}` broadcast so the browser side
  // (public/app.js), which cannot observe ping/pong control frames at all,
  // has *something* arriving on a schedule to tell "quiet, nothing
  // happening" apart from "the connection silently died" during an idle
  // stretch with no real state changes to broadcast.
  const heartbeatTimer = setInterval(() => {
    for (const client of wss.clients) {
      if (client.isAlive === false) {
        client.terminate();
        continue;
      }
      client.isAlive = false;
      client.ping();
    }
    broadcast({ type: 'heartbeat', t: Date.now() });
    sendPosition();
  }, heartbeatIntervalMs);
  heartbeatTimer.unref();
  server.on('close', () => clearInterval(heartbeatTimer));

  return wss;
}

// Actually launches mpv now (Phase 5 — previously only an IPC *client*
// existed; nothing spawned mpv or loaded anything into it).
// Spawn failure is non-fatal, matching this app's existing
// graceful-degradation pattern for missing mpv/MEDIA_DIR/network: the
// server still starts, MpvClient just keeps retrying the pipe in the
// background (with backoff, see src/mpv.js) in case mpv gets started some
// other way.
//
// Real-usage finding, not a hypothetical: with only one display attached,
// mpv's fullscreen window can end up minimized/losing focus (e.g. clicking
// away to another window) and the mpv *process itself* then exits a few
// seconds later — confirmed by watching it happen to a real spawned
// instance, though the exact internal mechanism (Windows/GPU-driver side,
// not this app's IPC code) wasn't fully pinned down. Whatever the trigger,
// MpvClient's own reconnect loop above only retries the *IPC socket* — if
// the process is actually gone, that pipe will never come back on its own,
// so without this, one lost-focus event would permanently kill playback
// until someone manually relaunches the whole server. `#launchMpvProcess`
// below listens for the child process's own `exit` and respawns it, with a
// simple cooldown-based cap (MAX_CONSECUTIVE_RESPAWNS within
// RESPAWN_COOLDOWN_MS) so a persistently broken environment (corrupted
// install, etc.) logs a clear message and gives up instead of spinning
// forever.
const RESPAWN_COOLDOWN_MS = 30_000;
const MAX_CONSECUTIVE_RESPAWNS = 5;

// Returns { mpv, stopMpv } rather than just the MpvClient — stopMpv() is how
// callers (see main()'s shutdown handling below) distinguish "the process
// died on its own, respawn it" from "the server is shutting down on purpose,
// don't." Without that distinction, there was no way to actually close mpv
// at all: it would just come back a moment later regardless of how it was
// asked to stop, which is exactly the "I cannot end it" problem found live.
async function startMpv() {
  let binaryPath;
  let ipcPath;
  try {
    binaryPath = platform.getMpvBinaryPath();
    ipcPath = platform.getMpvIpcPath();
  } catch (err) {
    log.warn('mpv not started:', err.message);
    return { mpv: null, stopMpv: async () => {} };
  }

  try {
    const hasRubberband = await platform.checkRubberbandSupport();
    if (!hasRubberband) {
      log.warn('mpv does not report rubberband support — key/pitch changes will not work.');
    }
  } catch (err) {
    log.warn('Could not check mpv rubberband support:', err.message);
  }

  const mpv = new MpvClient(ipcPath);
  mpv.on('connect', () => console.log('mpv IPC connected'));
  mpv.on('disconnect', () => console.log('mpv IPC disconnected, retrying...'));
  mpv.on('error', (err) => log.warn('mpv IPC error:', err.message));

  let consecutiveRespawns = 0;
  let lastExitAt = 0;
  let shuttingDown = false;
  let currentChild = null;

  const envOverrides = platform.getMpvEnvOverrides();

  async function launchMpvProcess() {
    try {
      const child = await spawnMpv(binaryPath, ipcPath, { envOverrides });
      currentChild = child;
      console.log(`mpv process started (${binaryPath})`);
      child.once('exit', (code, signal) => {
        currentChild = null;
        if (shuttingDown) return; // intentional stop (see stopMpv below) — never respawn this one
        const now = Date.now();
        consecutiveRespawns = now - lastExitAt < RESPAWN_COOLDOWN_MS ? consecutiveRespawns + 1 : 1;
        lastExitAt = now;
        if (consecutiveRespawns > MAX_CONSECUTIVE_RESPAWNS) {
          log.error(
            `mpv exited ${consecutiveRespawns} times in a row (code=${code}, signal=${signal}) — giving up on ` +
              'auto-respawn. Restart the server once the underlying issue is resolved.',
          );
          return;
        }
        log.warn(`mpv process exited unexpectedly (code=${code}, signal=${signal}) — respawning...`);
        launchMpvProcess().then(() => mpv.connect()); // connect() resets backoff to the base delay for a quick reconnect
      });
    } catch (err) {
      log.warn(`Failed to start mpv (${err.message}) — will keep trying to connect in case one starts another way.`);
    }
  }

  // Called once, from main()'s own shutdown handling (Ctrl+C, the console
  // window closing, etc. — see below) — sets shuttingDown first so the exit
  // handler above sees it and skips respawning, then actually closes mpv:
  // a clean IPC `quit` if connected, falling back to killing the tracked
  // child directly (e.g. mpv never finished connecting yet) so this can't
  // just hang waiting for an IPC round-trip that will never arrive.
  async function stopMpv() {
    shuttingDown = true; // set first: if 'exit' fires while we're still in here, it must not respawn
    const child = currentChild;
    if (!child) return; // never actually running (spawn failed, or already stopped)
    await mpv.sendCommand(['quit']).catch(() => {});
    if (currentChild !== child) return; // the 'exit' handler already ran (currentChild is set to null there) and quit already worked
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL'); // quit's IPC round-trip never resolved anything — force it
        resolve();
      }, 2000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  await launchMpvProcess();
  mpv.connect();
  return { mpv, stopMpv };
}

function startTvPlayer(queue, songIndex) {
  const tvPlayer = new TvPlayer({
    media: new TvMedia(),
    isIdleFile: (file) => path.dirname(file) === path.dirname(IDLE_SCREEN_PATH),
  });
  queue.on('change', () => {
    tvPlayer.setUpcoming(queue.snapshot().slice(0, 2).map((item) => songIndex.getById(item.songId)?.filePath).filter(Boolean));
  });
  console.log('Playing on the TV app. Waiting for it to connect.');
  return tvPlayer;
}

// MEDIA_DIR holds the song folder. It is set by the Windows installer or by
// POST /api/host/choose-folder (saved through platform.saveMediaDir).
// Rough relative weights for the boot splash's progress bar (see
// scanStatus.js's `progress` field) — not measured percentages, just enough
// to make the bar advance continuously across boot's three real phases
// instead of resetting/sweeping at each one. The library scan gets the bulk
// of the range since it's by far the most variable-duration phase (seconds
// on a cache hit, minutes on a cold scan of a large library); startMpv() and
// the web server coming up are comparatively quick and fixed-ish.
const BOOT_PROGRESS = { scanStart: 0.05, scanEnd: 0.7, mpvEnd: 0.9 };

// Songs downloaded while there was no song folder, or a read-only one. Few, so not cached. Only
// their own subfolder: the app's folder can also hold the idle video and songs converted for a TV.
function scanFallbackDownloads() {
  return scanMediaFolder(APP_LOCAL_MEDIA_ROOT, { subfolder: DOWNLOADS_DIRNAME, channelParserRules: resolveChannelParserRules(loadConfig()) })
    .catch(() => []); // nothing was downloaded there yet
}

async function buildSongIndex({ statusPath } = {}) {
  const mediaDir = process.env.MEDIA_DIR;
  if (!mediaDir) {
    log.warn('MEDIA_DIR not set — starting with an empty song index.');
    scanStatus.writeStatus(
      { phase: 'No media folder configured — starting with an empty library.', progress: BOOT_PROGRESS.scanEnd },
      statusPath,
    );
    return new SongIndex(await scanFallbackDownloads());
  }
  try {
    // Cache (src/scanCache.js): keyed by relative path + size + mtime, not
    // by mediaDir, so a rescan of the same USB drive skips ffprobe entirely
    // for unchanged files even if it comes back under a different drive
    // letter next time. Loaded/saved once per boot, mutated in place during
    // the scan.
    const cache = await loadScanCache();

    // Time-throttled, not count-throttled: scan speed varies a lot by drive
    // and file count, so "every 10s" gives a predictable heartbeat where
    // "every N files" wouldn't. Without the onFilesFound warning + this
    // heartbeat, a multi-minute scan produces zero output and is
    // indistinguishable from a hang — found via real use, not a
    // hypothetical.
    let lastLogAt = Date.now();
    // channelParserRules (config.local.json, plus the older channelFilenameOrder
    // key folded in — see resolveChannelParserRules in config.js): per-channel-
    // folder filename parsing overrides for messy providers — see the
    // "Per-folder parser rules" section in songIndex.js.
    const songs = await scanMediaFolder(mediaDir, {
      cache,
      channelParserRules: resolveChannelParserRules(loadConfig()),
      onFilesFound: (total) => {
        console.log(
          `Song index: found ${total} file(s) to scan in ${mediaDir}. ` +
            'Large libraries can take several minutes on first scan — this is normal ' +
            '(progress logs every ~10s below); repeat scans of the same files are much faster.',
        );
        scanStatus.writeStatus(
          { phase: 'Scanning library...', done: 0, total, progress: BOOT_PROGRESS.scanStart },
          statusPath,
        );
      },
      onProgress: (done, total) => {
        const now = Date.now();
        if (now - lastLogAt >= 10_000 || done === total) {
          console.log(`Song index: scanning... ${done}/${total} files`);
          const scanFraction = total > 0 ? done / total : 0;
          const progress = BOOT_PROGRESS.scanStart + scanFraction * (BOOT_PROGRESS.scanEnd - BOOT_PROGRESS.scanStart);
          scanStatus.writeStatus({ phase: 'Scanning library...', done, total, progress }, statusPath);
          lastLogAt = now;
          // Keeps what is already read if a long first scan gets interrupted. The save after the
          // scan is the one that counts.
          if (done < total) {
            saveScanCache(cache).catch((err) => log.warn('Failed to save scan cache (next scan will be slower):', err.message));
          }
        }
      },
    });
    await saveScanCache(cache);
    console.log(`Song index: found ${songs.length} song(s) in ${mediaDir}`);
    return new SongIndex([...songs, ...await scanFallbackDownloads()]);
  } catch (err) {
    log.warn(`Song index: failed to scan ${mediaDir} (${err.message}) — starting empty.`);
    scanStatus.writeStatus({ phase: `Library scan failed: ${err.message}`, progress: BOOT_PROGRESS.scanEnd }, statusPath);
    return Object.assign(new SongIndex(await scanFallbackDownloads()), { scanFailed: true });
  }
}

// Last-resort net for a real production boot only (see the trustLoopback
// precedent above — main()-only, opt-in, risky-by-nature behavior stays out
// of every test's default). This app's whole design already leans on
// "degrade gracefully, never let one bad subsystem take down the rest" (mpv
// spawn failure, missing yt-dlp, a failed scan, a WS client's own socket
// error just above, etc.) — but that philosophy is only as good as its
// weakest untested corner. Without this, literally any single uncaught
// throw or unhandled rejection anywhere in the process (including inside a
// dependency) crashes the whole server mid-party, taking down every
// connection and mpv control with it. Logging and continuing is the right
// trade for a LAN party app where staying up in a possibly-degraded state
// beats a hard crash; it cannot undo whatever state the error left behind,
// but every state-owning class here (Queue, Settings, PlaybackOrchestrator)
// is a plain in-memory object that isn't left half-written by a throw
// elsewhere in the process.
function installCrashSafetyNet() {
  process.on('uncaughtException', (err) => log.error('Uncaught exception (continuing):', err));
  process.on('unhandledRejection', (reason) => log.error('Unhandled rejection (continuing):', reason));
}

async function main() {
  const fixedPin = readFixedPin(); // before the net below, so a wrong one stops the start
  installCrashSafetyNet();
  const queue = new Queue();
  const songIndex = await buildSongIndex();
  // Loaded once at boot (see src/statsLog.js) — a missing/corrupt file
  // resolves to [], same graceful-degradation convention as loadScanCache().
  const statsLog = new StatsLog(await loadStatsLog());
  // Same warn-don't-fail shape as checkRubberbandSupport() below — a missing
  // yt-dlp just means the download-fallback feature quietly does nothing
  // (search resolves [], download resolves false) rather than crashing boot.
  const hasYtDlp = await checkYtDlpAvailable();
  if (!hasYtDlp) {
    log.warn('yt-dlp not found on PATH — the YouTube download fallback will not work until it is installed.');
  }
  scanStatus.writeStatus({ phase: 'Starting mpv...', progress: BOOT_PROGRESS.scanEnd });
  // mpv on this computer's screen, or the TV app.
  const tvPlayer = process.env.KARAOKE_PLAYER === 'tv' ? startTvPlayer(queue, songIndex) : null;
  const { mpv, stopMpv } = tvPlayer ? { mpv: tvPlayer, stopMpv: async () => {} } : await startMpv();
  const playback = new PlaybackController(mpv);
  // trustLoopback: true is what makes the host's own control-center tab
  // (opened by launch.bat at http://localhost:PORT/) come up pre-authenticated
  // as admin with no PIN step — see src/auth.js.
  // Only main() (a real boot) opts into this; every test constructs its own
  // AdminAuth directly and gets the plain-token-only default.
  // A server without a screen gets its PIN from KARAOKE_ADMIN_PIN. Then nobody is admin without
  // it: requests passed on by a proxy on the same machine would look like the host's own.
  const adminAuth = new AdminAuth(fixedPin, { trustLoopback: !fixedPin });
  // Loaded before Settings so config.local.json's optional `defaultSettings`
  // object (same file as wifiSsid/wifiPassword — see src/config.js) can seed
  // the flags below with different boot-time defaults; an admin can still
  // change any of them live afterward via the settings panel regardless.
  const config = loadConfig();
  // data/settings.json (src/settingsPersistence.js) wins over config.local.json's
  // static defaultSettings when both are present — it's a snapshot of the
  // admin's actual last-known live state, not a hand-edited starting point,
  // so it should survive a restart rather than be shadowed by it. Every
  // subsequent live change re-saves this same file (see the settings.on('change')
  // listener below), which is what makes admin-panel edits durable at all —
  // previously nothing ever persisted them.
  const persistedSettings = await loadPersistedSettings();
  const settings = new Settings({ ...config.defaultSettings, ...persistedSettings });
  settings.on('change', (state) => {
    savePersistedSettings(state).catch((err) => log.warn('Failed to persist settings:', err.message));
  });
  const modePresets = await CustomModePresets.load();
  const downloadedVideos = await DownloadedVideoIds.load();
  const favorites = await Favorites.load();
  const lyrics = await LyricsStore.load();
  const jobProgress = new EventEmitter();
  const hostInfo = await buildHostInfo(platform, PORT, adminAuth, {
    ssid: config.wifiSsid,
    password: config.wifiPassword,
  });

  // Generated once per boot (src/idleScreen.js) and loaded into mpv itself
  // whenever nothing's playing (see PlaybackOrchestrator#refreshIdleScreen)
  // — this is what replaced the separate public/host.html browser window:
  // one fewer OS window on the TV side, mpv shows the join screen itself.
  // Failure here is non-fatal, same graceful-degradation pattern as
  // everything else in this bootstrap sequence: mpv just shows a blank
  // --idle=yes screen instead, same as before this feature existed.
  const idleScreenPath = await buildIdleScreen({
    url: hostInfo.url,
    ssid: config.wifiSsid,
    password: config.wifiPassword,
  });
  if (!idleScreenPath) {
    log.warn('Could not generate the idle-screen video (ffmpeg missing/failed?) — mpv will show a blank screen when nothing is queued.');
  }

  // Live "up next" panel composited on top of the idle background via mpv's
  // own overlay-add command — see src/idleOverlay.js for the spike this grew out of. Best-effort like the
  // idle screen itself: IdleOverlay.create() never throws, it resolves null
  // if Playwright/Chromium isn't available, and everything downstream
  // (PlaybackOrchestrator) already treats a null idleOverlay as "skip it".
  const idleOverlay = tvPlayer ? tvOverlay : await IdleOverlay.create();

  // Tells the overlay's caption labels (see idleOverlayTemplates.js's
  // renderQrCaptions) whether the actual baked QR row (see idleScreen.js)
  // has one or two codes, and the WiFi ssid to name if so — the QR images
  // themselves stay baked in the video, invisible to PlaybackOrchestrator,
  // so it needs this passed in rather than inferring it. `url`/`password`
  // are the exception: the live playback-time corner join/WiFi QRs
  // (settings.showJoinQrDuringPlayback, see renderPlaybackJoinQrHtml) have
  // no baked equivalent to defer to — the real karaoke video is on screen,
  // not the idle background — so PlaybackOrchestrator generates those QRs
  // itself and needs the real join URL and WiFi password, not just a
  // boolean/ssid (which is all the idle overlay's caption text needs).
  const hasWifiQr = !!(config.wifiSsid && config.wifiPassword);
  const qrInfo = {
    hasAppQr: !!hostInfo.url,
    hasWifiQr,
    ssid: hasWifiQr ? config.wifiSsid : null,
    password: hasWifiQr ? config.wifiPassword : null,
    url: hostInfo.url,
  };

  const orchestrator = new PlaybackOrchestrator(mpv, queue, songIndex, settings, idleScreenPath, idleOverlay, qrInfo, statsLog);
  if (tvPlayer) await keepQueue(queue, orchestrator, songIndex);
  // Established on every (re)connect, not just once at boot, so the idle
  // screen also comes back if mpv's IPC connection ever drops and
  // reconnects later (see MpvClient's own backoff/reconnect in src/mpv.js).
  mpv?.on('connect', () => orchestrator.initialize());
  // Also call it once right here, unconditionally — found via a real live
  // boot, not a hypothetical: buildHostInfo()/buildIdleScreen() above can
  // easily take longer than mpv's IPC reconnect delay, so by the time this
  // line runs, mpv may have *already* connected and fired 'connect' before
  // the listener above even existed to hear it — EventEmitter never replays
  // a past event to a late listener, so the idle screen silently never
  // loaded. This call is a safe no-op if mpv isn't connected yet (its
  // sendCommand calls just reject and get swallowed, same as any other
  // best-effort mpv call here); the listener above still handles every
  // later (re)connect.
  orchestrator.initialize();

  // Applies a Wi-Fi change from the settings panel without a restart. mpv may
  // have the current idle video open, so the new one goes to the other of two
  // files. Chained, so two quick saves can't write the same file at once.
  let currentIdlePath = idleScreenPath;
  let wifiChain = Promise.resolve();
  const onWifiChange = ({ ssid, password }) => {
    const apply = async () => {
      Object.assign(hostInfo, await buildHostInfo(platform, PORT, adminAuth, { ssid, password }));
      const outPath = currentIdlePath === IDLE_SCREEN_PATH ? IDLE_SCREEN_PATH.replace(/\.mp4$/, '-2.mp4') : IDLE_SCREEN_PATH;
      // null if there is nothing to show or it failed: never keep a code with the old password.
      currentIdlePath = await buildIdleScreen({ url: hostInfo.url, ssid, password }, outPath);
      const wifi = Boolean(ssid && password);
      await orchestrator.setIdleScreen(currentIdlePath, {
        hasAppQr: !!hostInfo.url, hasWifiQr: wifi, ssid: wifi ? ssid : null, password: wifi ? password : null, url: hostInfo.url,
      });
    };
    wifiChain = wifiChain.then(apply, apply);
    return wifiChain;
  };

  const updates = new UpdateChecker({ current: require('../package.json').version, assetSuffix: platform.getUpdateAssetSuffix() });
  const app = createApp(queue, songIndex, playback, adminAuth, hostInfo, settings, orchestrator, ensureThumbnailExtracted, { onWifiChange, updates, tvPlayer }, statsLog, modePresets, downloadedVideos, favorites, lyrics, jobProgress);
  const server = http.createServer(app);
  const wss = attachWebSocketServer(server, queue, songIndex, playback, settings, orchestrator, jobProgress, { tvPlayer });

  scanStatus.writeStatus({ phase: 'Starting web server...', progress: BOOT_PROGRESS.mpvEnd });
  // On wss, not server: ws passes the server's errors on and throws if nobody listens there.
  wss.on('error', async (err) => {
    const message = err.code === 'EADDRINUSE'
      ? `Port ${PORT} is already in use. Is the app already running?`
      : `The web server could not start: ${err.message}`;
    log.error(message);
    scanStatus.writeStatus({ phase: message, finished: true, error: message });
    await stopMpv();
    await idleOverlay?.close();
    process.exit(1);
  });
  server.listen(PORT, () => {
    console.log(`karaoke server listening on http://localhost:${PORT}`);
    console.log(`Admin PIN: ${hostInfo.pin}${hostInfo.url ? ` — join/host display: ${hostInfo.url}` : ''}`);
    if (!hostInfo.url) log.warn('Could not determine a LAN IP — host display QR code will be unavailable.');
  });

  // Found live: there was no shutdown handling at all before this, so there
  // was no way to actually close mpv short of killing its process directly —
  // closing the server console window or Ctrl+C just orphaned mpv (Windows
  // doesn't cascade-kill child processes when a parent exits) and, worse,
  // startMpv()'s own auto-respawn couldn't tell that apart from an
  // unexpected crash, so it would come back on its own regardless. SIGHUP is
  // what Node.js delivers on Windows when the console window itself is
  // closed (Ctrl+C/Ctrl+Break are SIGINT/SIGBREAK) — handling all three is
  // what makes "close the window" actually mean "shut everything down."
  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nReceived ${signal}, shutting down...`);
    await stopMpv();
    await idleOverlay?.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref(); // safety net if server.close() ever hangs
  }
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGHUP', () => shutdown('SIGHUP'));

  return { app, server, wss, queue, songIndex, playback, orchestrator, adminAuth, settings, hostInfo, mpv, stopMpv };
}

if (require.main === module) {
  main();
}

module.exports = { createApp, attachWebSocketServer, buildSongIndex, main };
