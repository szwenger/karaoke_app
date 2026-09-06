const http = require('node:http');
const path = require('node:path');
const express = require('express');
const { WebSocketServer } = require('ws');
const { Queue, ConflictError } = require('./queue');
const { MpvClient } = require('./mpv');
const { spawnMpv } = require('./mpvProcess');
const { scanMediaFolder, SongIndex } = require('./songIndex');
const { PlaybackController } = require('./playback');
const { PlaybackOrchestrator } = require('./playbackOrchestrator');
const { AdminAuth } = require('./auth');
const { buildHostInfo } = require('./hostInfo');
const { Settings } = require('./settings');
const { loadScanCache, saveScanCache } = require('./scanCache');
const { ensureThumbnailExtracted } = require('./thumbnails');
const { loadConfig } = require('./config');
const { buildIdleScreen } = require('./idleScreen');
const platform = require('../platform');

const PORT = process.env.PORT || 3000;

// Queue items only store an opaque songId (see src/queue.js — it doesn't
// know about songs on purpose). Clients need title/artist to display
// anything meaningful, so the server resolves it here before responding,
// rather than making every client fetch each song individually.
function enrichQueueSnapshot(snapshot, songIndex) {
  return snapshot.map((item) => {
    const song = songIndex.getById(item.songId);
    return { ...item, title: song ? song.title : item.songId, artist: song ? song.artist : null };
  });
}

// Generic "admin-gated only if a settings flag says so" middleware factory —
// used for both queue controls (restrictQueueControlsToAdmin) and playback
// controls (restrictPlaybackControlsToAdmin, play/pause/next). Both default
// to open (see src/settings.js) per explicit request: everyone can use them
// by default, and an admin can lock either down independently, not the other
// way around. Speed/key stay unconditionally admin-only; neither setting
// applies to them (not asked for).
function conditionalAdmin(adminAuth, settings, settingKey) {
  const requireAdmin = adminAuth.middleware();
  return (req, res, next) => {
    if (!settings.getState()[settingKey]) return next();
    return requireAdmin(req, res, next);
  };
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
) {
  const app = express();
  const requireAdminForQueueControls = conditionalAdmin(adminAuth, settings, 'restrictQueueControlsToAdmin');
  const requireAdminForPlaybackControls = conditionalAdmin(adminAuth, settings, 'restrictPlaybackControlsToAdmin');
  app.use(express.json());
  app.use(express.static(path.join(__dirname, '..', 'public')));

  // Public: the control-center page's own in-app QR modal fetches this (the
  // TV/host side no longer does — mpv shows its own generated idle screen
  // now, see src/idleScreen.js, not a separate public/host.html page). The
  // PIN it carries is only ever rendered in that in-app modal, not anywhere
  // room-visible, so there's nothing to gate here.
  app.get('/api/admin/display-info', (req, res) => {
    res.json(hostInfo);
  });

  // Public read (every client needs to know the current restriction to
  // decide whether to show its own queue controls); only admins can change it.
  app.get('/api/settings', (req, res) => {
    res.json(settings.getState());
  });

  app.post('/api/settings', adminAuth.middleware(), (req, res) => {
    try {
      res.json(settings.update(req.body));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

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
    res.json({ ...playback.getState(), ...orchestrator.getState() });
  });

  // Open to everyone by default, admin-restrictable via restrictPlaybackControlsToAdmin
  // (see src/settings.js) — unlike speed/key below, which stay unconditionally
  // admin-only (that setting doesn't apply to them, wasn't part of the request).
  app.post('/api/playback/next', requireAdminForPlaybackControls, async (req, res) => {
    await orchestrator.next();
    res.json(orchestrator.getState());
  });

  app.post('/api/playback/pause', requireAdminForPlaybackControls, async (req, res) => {
    try {
      res.json(await orchestrator.setPaused(req.body?.paused));
    } catch (err) {
      if (err instanceof RangeError) return res.status(400).json({ error: err.message });
      res.status(503).json({ error: err.message });
    }
  });

  app.post('/api/playback/speed', adminAuth.middleware(), async (req, res) => {
    try {
      res.json(await playback.setSpeed(Number(req.body?.speed)));
    } catch (err) {
      if (err instanceof RangeError) return res.status(400).json({ error: err.message });
      res.status(503).json({ error: err.message });
    }
  });

  app.post('/api/playback/key', adminAuth.middleware(), async (req, res) => {
    try {
      res.json(await playback.setKey(Number(req.body?.semitones)));
    } catch (err) {
      if (err instanceof RangeError) return res.status(400).json({ error: err.message });
      res.status(503).json({ error: err.message });
    }
  });

  app.get('/api/songs', (req, res) => {
    res.json(songIndex.search(req.query.q));
  });

  app.get('/api/songs/:id', (req, res) => {
    const song = songIndex.getById(req.params.id);
    if (!song) return res.status(404).json({ error: 'not found' });
    res.json(song);
  });

  // Lazily extracted and cached on first request (see src/thumbnails.js) —
  // most files have no embedded cover art at all (see the Song index notes
  // in CLAUDE.md), so extracting eagerly for every song at scan time would
  // mostly be wasted work.
  app.get('/api/songs/:id/thumbnail', async (req, res) => {
    const song = songIndex.getById(req.params.id);
    if (!song?.hasThumbnail) return res.status(404).end();
    const thumbPath = await ensureThumbnail(song);
    if (!thumbPath) return res.status(404).end();
    res.sendFile(thumbPath);
  });

  app.get('/api/queue', (req, res) => {
    res.json(enrichQueueSnapshot(queue.snapshot(), songIndex));
  });

  app.post('/api/queue', (req, res) => {
    const { songId, addedBy } = req.body || {};
    if (!songId) return res.status(400).json({ error: 'songId is required' });
    res.status(201).json(queue.add(songId, addedBy));
  });

  app.delete('/api/queue/:id', requireAdminForQueueControls, (req, res) => {
    const removed = queue.remove(req.params.id);
    if (!removed) return res.status(404).json({ error: 'not found' });
    res.status(204).end();
  });

  app.post('/api/queue/reorder', requireAdminForQueueControls, (req, res) => {
    const { orderedIds } = req.body || {};
    if (!Array.isArray(orderedIds)) return res.status(400).json({ error: 'orderedIds must be an array' });
    try {
      res.json(queue.reorder(orderedIds));
    } catch (err) {
      if (err instanceof ConflictError) return res.status(409).json({ error: err.message });
      throw err;
    }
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
) {
  const wss = new WebSocketServer({ server });

  const broadcast = (payload) => {
    const message = JSON.stringify(payload);
    for (const client of wss.clients) {
      if (client.readyState === client.OPEN) client.send(message);
    }
  };

  queue.on('change', (snapshot) => broadcast({ type: 'queue', queue: enrichQueueSnapshot(snapshot, songIndex) }));
  playback.on('change', (state) => broadcast({ type: 'playback', ...state }));
  settings.on('change', (state) => broadcast({ type: 'settings', ...state }));
  orchestrator.on('change', (state) => broadcast({ type: 'nowPlaying', ...state }));

  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'queue', queue: enrichQueueSnapshot(queue.snapshot(), songIndex) }));
    ws.send(JSON.stringify({ type: 'playback', ...playback.getState() }));
    ws.send(JSON.stringify({ type: 'settings', ...settings.getState() }));
    ws.send(JSON.stringify({ type: 'nowPlaying', ...orchestrator.getState() }));
  });

  return wss;
}

// Actually launches mpv now (Phase 5 — previously only an IPC *client*
// existed, see CLAUDE.md; nothing spawned mpv or loaded anything into it).
// Spawn failure is non-fatal, matching this app's existing
// graceful-degradation pattern for missing mpv/MEDIA_DIR/network: the
// server still starts, MpvClient just keeps retrying the pipe in the
// background (with backoff, see src/mpv.js) in case mpv gets started some
// other way.
async function startMpv() {
  let binaryPath;
  let ipcPath;
  try {
    binaryPath = platform.getMpvBinaryPath();
    ipcPath = platform.getMpvIpcPath();
  } catch (err) {
    console.warn('mpv not started:', err.message);
    return null;
  }

  try {
    const hasRubberband = await platform.checkRubberbandSupport();
    if (!hasRubberband) {
      console.warn('mpv does not report rubberband support — key/pitch changes will not work.');
    }
  } catch (err) {
    console.warn('Could not check mpv rubberband support:', err.message);
  }

  try {
    await spawnMpv(binaryPath, ipcPath);
    console.log(`mpv process started (${binaryPath})`);
  } catch (err) {
    console.warn(`Failed to start mpv (${err.message}) — will keep trying to connect in case one starts another way.`);
  }

  const mpv = new MpvClient(ipcPath);
  mpv.on('connect', () => console.log('mpv IPC connected'));
  mpv.on('disconnect', () => console.log('mpv IPC disconnected, retrying...'));
  mpv.on('error', (err) => console.warn('mpv IPC error:', err.message));
  mpv.connect();
  return mpv;
}

// MEDIA_DIR is a stopgap for plan.md's still-open "media folder location"
// question (fixed OS convention vs. first-run config UI) — there's no
// frontend yet to drive a config step, so an env var is the simplest thing
// that lets Phase 2 be testable end to end. Revisit once Phase 3 lands.
async function buildSongIndex() {
  const mediaDir = process.env.MEDIA_DIR;
  if (!mediaDir) {
    console.warn('MEDIA_DIR not set — starting with an empty song index.');
    return new SongIndex();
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
    // hypothetical (see plan.md's Interim section).
    let lastLogAt = Date.now();
    const songs = await scanMediaFolder(mediaDir, {
      cache,
      onFilesFound: (total) => {
        console.log(
          `Song index: found ${total} file(s) to scan in ${mediaDir}. ` +
            'Large libraries can take several minutes on first scan — this is normal ' +
            '(progress logs every ~10s below); repeat scans of the same files are much faster.',
        );
      },
      onProgress: (done, total) => {
        const now = Date.now();
        if (now - lastLogAt >= 10_000 || done === total) {
          console.log(`Song index: scanning... ${done}/${total} files`);
          lastLogAt = now;
        }
      },
    });
    await saveScanCache(cache);
    console.log(`Song index: found ${songs.length} song(s) in ${mediaDir}`);
    return new SongIndex(songs);
  } catch (err) {
    console.warn(`Song index: failed to scan ${mediaDir} (${err.message}) — starting empty.`);
    return new SongIndex();
  }
}

async function main() {
  const queue = new Queue();
  const songIndex = await buildSongIndex();
  const mpv = await startMpv();
  const playback = new PlaybackController(mpv);
  const adminAuth = new AdminAuth();
  const settings = new Settings();
  const config = loadConfig();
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
  const idleScreenPath = await buildIdleScreen(
    { url: hostInfo.url, ssid: config.wifiSsid, password: config.wifiPassword },
    platform,
  );
  if (!idleScreenPath) {
    console.warn('Could not generate the idle-screen video (ffmpeg missing/failed?) — mpv will show a blank screen when nothing is queued.');
  }

  const orchestrator = new PlaybackOrchestrator(mpv, queue, songIndex, settings, idleScreenPath);
  // Established on every (re)connect, not just once at boot, so the idle
  // screen also comes back if mpv's IPC connection ever drops and
  // reconnects later (see MpvClient's own backoff/reconnect in src/mpv.js).
  mpv?.on('connect', () => orchestrator.initialize());

  const app = createApp(queue, songIndex, playback, adminAuth, hostInfo, settings, orchestrator);
  const server = http.createServer(app);
  const wss = attachWebSocketServer(server, queue, songIndex, playback, settings, orchestrator);

  server.listen(PORT, () => {
    console.log(`karaoke server listening on http://localhost:${PORT}`);
    console.log(`Admin PIN: ${hostInfo.pin}${hostInfo.url ? ` — join/host display: ${hostInfo.url}` : ''}`);
    if (!hostInfo.url) console.warn('Could not determine a LAN IP — host display QR code will be unavailable.');
  });

  return { app, server, wss, queue, songIndex, playback, orchestrator, adminAuth, settings, hostInfo, mpv };
}

if (require.main === module) {
  main();
}

module.exports = { createApp, attachWebSocketServer, buildSongIndex, main };
