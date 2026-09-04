const http = require('node:http');
const path = require('node:path');
const express = require('express');
const { WebSocketServer } = require('ws');
const { Queue, ConflictError } = require('./queue');
const { MpvClient } = require('./mpv');
const { scanMediaFolder, SongIndex } = require('./songIndex');
const { PlaybackController } = require('./playback');
const { AdminAuth } = require('./auth');
const { buildHostInfo } = require('./hostInfo');
const { Settings } = require('./settings');
const { loadScanCache, saveScanCache } = require('./scanCache');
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

// Reorder/remove are admin-gated only when settings say so — defaults to
// open (see src/settings.js) per explicit request: everyone can manage the
// queue by default, and an admin can lock that down, not the other way
// around. Speed/key stay unconditionally admin-only; that setting doesn't
// apply to them (not asked for).
function requireAdminIfRestricted(adminAuth, settings) {
  const requireAdmin = adminAuth.middleware();
  return (req, res, next) => {
    if (!settings.getState().restrictQueueControlsToAdmin) return next();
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
) {
  const app = express();
  const requireAdminForQueueControls = requireAdminIfRestricted(adminAuth, settings);
  app.use(express.json());
  app.use(express.static(path.join(__dirname, '..', 'public')));

  // Public: this is exactly what's meant to be shown on the TV/host screen
  // (public/host.html and the in-app QR modal both fetch it), so there's
  // nothing to gate — the PIN is already visible to the whole room by design.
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
      res.json(settings.setRestrictQueueControlsToAdmin(req.body?.restrictQueueControlsToAdmin));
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
    res.json(playback.getState());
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

  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'queue', queue: enrichQueueSnapshot(queue.snapshot(), songIndex) }));
    ws.send(JSON.stringify({ type: 'playback', ...playback.getState() }));
    ws.send(JSON.stringify({ type: 'settings', ...settings.getState() }));
  });

  return wss;
}

function connectMpv() {
  let ipcPath;
  try {
    ipcPath = platform.getMpvIpcPath();
  } catch (err) {
    console.warn('mpv IPC not started:', err.message);
    return null;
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
  const mpv = connectMpv();
  const playback = new PlaybackController(mpv);
  const adminAuth = new AdminAuth();
  const settings = new Settings();
  const hostInfo = await buildHostInfo(platform, PORT, adminAuth);
  const app = createApp(queue, songIndex, playback, adminAuth, hostInfo, settings);
  const server = http.createServer(app);
  const wss = attachWebSocketServer(server, queue, songIndex, playback, settings);

  server.listen(PORT, () => {
    console.log(`karaoke server listening on http://localhost:${PORT}`);
    console.log(`Admin PIN: ${hostInfo.pin}${hostInfo.url ? ` — join/host display: ${hostInfo.url}` : ''}`);
    if (!hostInfo.url) console.warn('Could not determine a LAN IP — host display QR code will be unavailable.');
  });

  return { app, server, wss, queue, songIndex, playback, adminAuth, settings, hostInfo, mpv };
}

if (require.main === module) {
  main();
}

module.exports = { createApp, attachWebSocketServer, buildSongIndex, main };
