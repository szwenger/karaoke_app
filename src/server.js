const http = require('node:http');
const express = require('express');
const { WebSocketServer } = require('ws');
const { Queue, ConflictError } = require('./queue');
const { MpvClient } = require('./mpv');
const platform = require('../platform');

const PORT = process.env.PORT || 3000;

function createApp(queue) {
  const app = express();
  app.use(express.json());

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

function main() {
  const queue = new Queue();
  const app = createApp(queue);
  const server = http.createServer(app);
  const wss = attachWebSocketServer(server, queue);
  const mpv = connectMpv();

  server.listen(PORT, () => {
    console.log(`karaoke server listening on http://localhost:${PORT}`);
  });

  return { app, server, wss, queue, mpv };
}

if (require.main === module) {
  main();
}

module.exports = { createApp, attachWebSocketServer, main };
