const http = require('node:http');
const express = require('express');
const { WebSocketServer } = require('ws');
const { Queue, ConflictError } = require('./queue');
const { MpvClient } = require('./mpv');
const { scanMediaFolder, SongIndex } = require('./songIndex');
const platform = require('../platform');

const PORT = process.env.PORT || 3000;

function createApp(queue, songIndex = new SongIndex()) {
  const app = express();
  app.use(express.json());

  app.get('/api/songs', (req, res) => {
    res.json(songIndex.search(req.query.q));
  });

  app.get('/api/songs/:id', (req, res) => {
    const song = songIndex.getById(req.params.id);
    if (!song) return res.status(404).json({ error: 'not found' });
    res.json(song);
  });

  app.get('/api/queue', (req, res) => {
    res.json(queue.snapshot());
  });

  app.post('/api/queue', (req, res) => {
    const { songId, addedBy } = req.body || {};
    if (!songId) return res.status(400).json({ error: 'songId is required' });
    res.status(201).json(queue.add(songId, addedBy));
  });

  app.delete('/api/queue/:id', (req, res) => {
    const removed = queue.remove(req.params.id);
    if (!removed) return res.status(404).json({ error: 'not found' });
    res.status(204).end();
  });

  app.post('/api/queue/reorder', (req, res) => {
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

function attachWebSocketServer(server, queue) {
  const wss = new WebSocketServer({ server });

  const broadcastQueue = (snapshot) => {
    const payload = JSON.stringify({ type: 'queue', queue: snapshot });
    for (const client of wss.clients) {
      if (client.readyState === client.OPEN) client.send(payload);
    }
  };

  queue.on('change', broadcastQueue);

  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'queue', queue: queue.snapshot() }));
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
  const app = createApp(queue, songIndex);
  const server = http.createServer(app);
  const wss = attachWebSocketServer(server, queue);
  const mpv = connectMpv();

  server.listen(PORT, () => {
    console.log(`karaoke server listening on http://localhost:${PORT}`);
  });

  return { app, server, wss, queue, songIndex, mpv };
}

if (require.main === module) {
  main();
}

module.exports = { createApp, attachWebSocketServer, buildSongIndex, main };
