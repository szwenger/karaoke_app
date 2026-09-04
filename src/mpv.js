const net = require('node:net');
const { EventEmitter } = require('node:events');

// Thin client for mpv's JSON IPC protocol over a named pipe (Windows) or unix
// socket (Linux/macOS) opened by mpv via --input-ipc-server=<path>. The path
// itself is OS-specific and supplied by the caller (see platform/*.js
// getMpvIpcPath()) — this module never branches on OS.
class MpvClient extends EventEmitter {
  #path;
  #socket = null;
  #buffer = '';
  #nextRequestId = 1;
  #pending = new Map();
  #reconnectDelayMs;
  #reconnectTimer = null;
  #closed = true;

  constructor(ipcPath, { reconnectDelayMs = 2000 } = {}) {
    super();
    this.#path = ipcPath;
    this.#reconnectDelayMs = reconnectDelayMs;
  }

  connect() {
    this.#closed = false;
    this.#openSocket();
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#reconnectTimer);
    if (this.#socket) this.#socket.end();
  }

  sendCommand(command) {
    if (!this.#socket) return Promise.reject(new Error('mpv IPC not connected'));
    const requestId = this.#nextRequestId++;
    const payload = JSON.stringify({ command, request_id: requestId }) + '\n';
    const socket = this.#socket;
    return new Promise((resolve, reject) => {
      this.#pending.set(requestId, { resolve, reject });
      socket.write(payload, (err) => {
        if (err) {
          this.#pending.delete(requestId);
          reject(err);
        }
      });
    });
  }

  getProperty(name) {
    return this.sendCommand(['get_property', name]);
  }

  setProperty(name, value) {
    return this.sendCommand(['set_property', name, value]);
  }

  #openSocket() {
    const socket = net.createConnection(this.#path);
    this.#socket = socket;

    socket.on('connect', () => this.emit('connect'));
    socket.on('data', (chunk) => this.#handleData(chunk));
    // 'close' always follows 'error' for a socket, so reconnect scheduling
    // lives only in the 'close' handler to avoid double-scheduling.
    socket.on('error', (err) => this.emit('error', err));
    socket.on('close', () => {
      this.#socket = null;
      this.#buffer = '';
      this.#rejectAllPending(new Error('mpv IPC connection closed'));
      this.emit('disconnect');
      if (!this.#closed) this.#scheduleReconnect();
    });
  }

  #scheduleReconnect() {
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = setTimeout(() => this.#openSocket(), this.#reconnectDelayMs);
  }

  #handleData(chunk) {
    this.#buffer += chunk.toString('utf8');
    let newlineIndex;
    while ((newlineIndex = this.#buffer.indexOf('\n')) !== -1) {
      const line = this.#buffer.slice(0, newlineIndex);
      this.#buffer = this.#buffer.slice(newlineIndex + 1);
      if (line.trim()) this.#handleLine(line);
    }
  }

  #handleLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return; // ignore malformed/partial line
    }
    if (message.event) {
      this.emit('event', message);
      return;
    }
    const pending = this.#pending.get(message.request_id);
    if (!pending) return;
    this.#pending.delete(message.request_id);
    if (message.error && message.error !== 'success') pending.reject(new Error(message.error));
    else pending.resolve(message.data);
  }

  #rejectAllPending(err) {
    for (const { reject } of this.#pending.values()) reject(err);
    this.#pending.clear();
  }
}

module.exports = { MpvClient };
