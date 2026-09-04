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

function createApp(
  queue,
  songIndex = new SongIndex(),
  playback = new PlaybackController(null),
  adminAuth = new AdminAuth(),
  hostInfo = { pin: adminAuth.getPin(), url: null, qrDataUrl: null },
) {
  const app = express();
  app.use(express.json());
  app.use(express.static(path.join(__dirname, '..', 'public')));

  // Public: this is exactly what's meant to be shown on the TV/host screen
  // (public/host.html fetches it), so there's nothing to gate — the PIN is
  // already visible to the whole room by design.
  app.get('/api/admin/display-info', (req, res) => {
    res.json(hostInfo);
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

  app.delete('/api/queue/:id', adminAuth.middleware(), (req, res) => {
    const removed = queue.remove(req.params.id);
    if (!removed) return res.status(404).json({ error: 'not found' });
    res.status(204).end();
  });

  app.post('/api/queue/reorder', adminAuth.middleware(), (req, res) => {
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

function attachWebSocketServer(server, queue, songIndex = new SongIndex(), playback = new PlaybackController(null)) {
  const wss = new WebSocketServer({ server });

  const broadcast = (payload) => {
    const message = JSON.stringify(payload);
    for (const client of wss.clients) {
      if (client.readyState === client.OPEN) client.send(message);
    }
  };

  queue.on('change', (snapshot) => broadcast({ type: 'queue', queue: enrichQueueSnapshot(snapshot, songIndex) }));
  playback.on('change', (state) => broadcast({ type: 'playback', ...state }));

  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'queue', queue: enrichQueueSnapshot(queue.snapshot(), songIndex) }));
    ws.send(JSON.stringify({ type: 'playback', ...playback.getState() }));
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
    const songs = await scanMediaFolder(mediaDir);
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
  const hostInfo = await buildHostInfo(platform, PORT, adminAuth);
  const app = createApp(queue, songIndex, playback, adminAuth, hostInfo);
  const server = http.createServer(app);
  const wss = attachWebSocketServer(server, queue, songIndex, playback);

  server.listen(PORT, () => {
    console.log(`karaoke server listening on http://localhost:${PORT}`);
    console.log(`Admin PIN: ${hostInfo.pin}${hostInfo.url ? ` — join/host display: ${hostInfo.url}` : ''}`);
    if (!hostInfo.url) console.warn('Could not determine a LAN IP — host display QR code will be unavailable.');
  });

  return { app, server, wss, queue, songIndex, playback, adminAuth, hostInfo, mpv };
}

if (require.main === module) {
  main();
}

module.exports = { createApp, attachWebSocketServer, buildSongIndex, main };
