const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { log } = require('./log');

// Plays on the TV app instead of mpv (KARAOKE_PLAYER=tv). Offers the part of MpvClient that
// PlaybackOrchestrator and PlaybackController use, so neither knows the difference, and keeps
// what the TV should be showing. A TV that comes back is simply told again.
//
// Messages are JSON over a WebSocket at /tv.
// From the TV:
//   hello      { id, resume }       first message. resume: reconnecting by itself, not opened by a person
//   can-play   { ask, video, audio }  answer to can-play: true for each track it has a decoder for
//   playing    { play }             the first picture or sound is there
//   position   { play, position }   seconds, about once a second while a song plays
//   ended      { play }
//   failed     { play, position, reason }
//   pause      { paused }           the remote's middle button
// To the TV:
//   can-play   { ask, video, audio }  track formats, see TvMedia.formats
//   load       { play, url, loop, start, pause, volume, pitch, speed }
//   set        { pause, volume, pitch, speed }
//   stop       {}
//   screen     { url }              web page to lay over the video, null for none
//   replaced   {}                   another TV took over. A new hello without resume takes it back

const ANSWER_TIMEOUT_MS = 10_000;
// Between two position reports the song goes on. Longer than this without one, and it probably doesn't.
const MAX_GUESS_SECONDS = 3;
const SCREEN_SIZE = { w: 1920, h: 1080 }; // what the screens are drawn for; the app scales them

class TvPlayer extends EventEmitter {
  #media;
  #isIdleFile;
  #failedScreenMs;
  #awayMs;
  #socket = null;
  #tvId = null;
  #props = { pause: false, volume: 100, pitch: 1, speed: 1 };
  #current = null; // what the TV should play, whether or not one is connected
  #entryCounter = 0;
  #upcoming = [];
  #aheadRun = 0;
  #screenHtml = null;
  #screenVersion = 0;
  #asks = new Map(); // ask number -> { resolve, reject }
  #askCounter = 0;
  #answers = new Map(); // what this TV said about a format
  #awayTimer = null;

  // failedScreenMs: how long "can't be played" stays. awayMs: a song isn't continued after the TV was gone this long.
  constructor({ media, isIdleFile = () => false, failedScreenMs = 4000, awayMs = 30 * 60_000 }) {
    super();
    this.#media = media;
    this.#isIdleFile = isIdleFile;
    this.#failedScreenMs = failedScreenMs;
    this.#awayMs = awayMs;
  }

  // No song is taken from the queue while no TV is there to play it.
  get waiting() {
    return !this.#socket;
  }

  // ---- the MpvClient part ----

  async sendCommand([name, ...args]) {
    if (name === 'loadfile') return this.#load(args[0]);
    if (name === 'stop') this.#stop();
    return null; // observe_property: the size of the screens never changes
  }

  async setProperty(name, value) {
    if (!(name in this.#props)) return; // loop-file: only the idle video loops, see #start
    if (name === 'pause' || name === 'speed') this.#freezePosition();
    this.#props[name] = value;
    this.#send({ type: 'set', ...this.#props });
  }

  async getProperty(name) {
    if (name === 'time-pos') return this.#current?.started ? this.#position() : null;
    if (name === 'osd-dimensions') return SCREEN_SIZE;
    throw new Error(`property unavailable: ${name}`);
  }

  // ---- for the server ----

  // The next songs in the queue, converted ahead so they start at once.
  setUpcoming(files) {
    if (files.join('\n') === this.#upcoming.join('\n')) return;
    this.#upcoming = files;
    this.#updateWanted();
    this.#prepareAhead();
  }

  showScreen(html) {
    if (html === this.#screenHtml) return;
    this.#screenHtml = html;
    this.#screenVersion += 1;
    this.#sendScreen();
  }

  screenHtml() {
    return this.#screenHtml;
  }

  // The file behind a url from a load message, or null if it isn't the current one.
  fileFor(play) {
    return this.#current?.play === play ? this.#current.served : null;
  }

  attach(ws) {
    ws.on('message', (data) => {
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        return;
      }
      if (!message || typeof message !== 'object') return;
      if (message.type === 'hello') this.#hello(ws, message);
      else if (ws === this.#socket) this.#onMessage(message);
    });
    ws.on('close', () => { if (ws === this.#socket) this.#detach(); });
  }

  // ---- connection ----

  #hello(ws, { id, resume }) {
    // The TV opened last plays. One that only lost its connection must not take over from it.
    if (resume && this.#tvId && id !== this.#tvId) {
      ws.send(JSON.stringify({ type: 'replaced' }));
      return;
    }
    const previous = this.#socket;
    if (previous) {
      this.#detach();
      if (previous !== ws) {
        if (id === this.#tvId) previous.terminate?.(); // the same TV's dead connection
        else if (previous.readyState === previous.OPEN) previous.send(JSON.stringify({ type: 'replaced' }));
      }
    }
    clearTimeout(this.#awayTimer);
    if (id !== this.#tvId) this.#answers.clear();
    this.#tvId = id;
    this.#socket = ws;
    log.info('TV connected');
    this.#sendScreen();
    this.#start();
    this.#prepareAhead();
    this.emit('connect');
  }

  #detach() {
    this.#freezePosition();
    this.#socket = null;
    for (const { reject } of this.#asks.values()) reject(new Error('the TV is gone'));
    this.#asks.clear();
    log.info('TV disconnected');
    clearTimeout(this.#awayTimer);
    if (!this.#current || this.#current.idle) return;
    this.#awayTimer = setTimeout(() => {
      this.#clearCurrent();
      this.emit('disconnect');
    }, this.#awayMs);
    this.#awayTimer.unref();
  }

  #send(message) {
    if (this.#socket?.readyState === this.#socket?.OPEN) this.#socket?.send(JSON.stringify(message));
  }

  #sendScreen() {
    this.#send({ type: 'screen', url: this.#screenHtml === null ? null : `/tv/screen?v=${this.#screenVersion}` });
  }

  #onMessage(message) {
    if (message.type === 'can-play') {
      this.#asks.get(message.ask)?.resolve({ video: message.video === true, audio: message.audio === true });
      return;
    }
    if (message.type === 'pause') {
      if (typeof message.paused === 'boolean') this.emit('event', { event: 'pause-request', paused: message.paused });
      return;
    }
    const current = this.#current;
    if (!current || !current.play || message.play !== current.play) return; // about something already replaced
    if (typeof message.position === 'number' && message.position >= 0) this.#setPosition(message.position);
    if (message.type === 'playing') {
      if (!current.started) this.#setPosition(current.position);
      current.started = true;
      this.#emitStatus('playing');
    } else if (message.type === 'ended') {
      if (!current.idle) this.#end();
    } else if (message.type === 'failed') {
      this.#failed(String(message.reason ?? 'unknown').slice(0, 300));
    }
  }

  // ---- position ----

  #position() {
    const { position, positionAt } = this.#current;
    if (!this.#socket || this.#props.pause || positionAt === null) return position;
    return position + Math.min((Date.now() - positionAt) / 1000, MAX_GUESS_SECONDS) * this.#props.speed;
  }

  #setPosition(position) {
    this.#current.position = position;
    this.#current.positionAt = Date.now();
  }

  #freezePosition() {
    if (this.#current?.started) this.#setPosition(this.#position());
  }

  // ---- playing ----

  #load(file) {
    this.#clearCurrent();
    const entryId = ++this.#entryCounter;
    this.#current = {
      entryId, file, idle: this.#isIdleFile(file), play: null, served: null, run: 0,
      fullyConverted: false, started: false, position: 0, positionAt: null, failedTimer: null,
    };
    this.#emitStatus('loading');
    this.#updateWanted();
    this.#start();
    this.#prepareAhead();
    return { playlist_entry_id: entryId };
  }

  #clearCurrent() {
    clearTimeout(this.#current?.failedTimer);
    this.#current = null;
  }

  // Brings the current file onto the connected TV, from the place it had reached.
  async #start() {
    const current = this.#current;
    if (!current || !this.#socket || current.failedTimer) return;
    const run = ++current.run;
    const stale = () => this.#current !== current || current.run !== run;
    current.play = null; // reports about the previous attempt no longer count
    current.started = false;
    current.positionAt = null;
    try {
      const tracks = current.idle ? {} : current.fullyConverted ? { convertVideo: true, convertAudio: true } : await this.#whatToConvert(current.file);
      if (stale()) return;
      if (tracks.convertVideo && tracks.convertAudio) current.fullyConverted = true;
      const served = await this.#media.prepare(current.file, tracks);
      if (stale()) return;
      current.served = served;
      current.play = crypto.randomUUID();
      this.#send({ type: 'load', play: current.play, url: `/tv/media/${current.play}`, loop: current.idle, start: current.position, ...this.#props });
    } catch (err) {
      if (!stale() && this.#socket) this.#failed(err.message);
    }
  }

  async #whatToConvert(file) {
    let formats;
    try {
      formats = await this.#media.formats(file);
    } catch {
      return { convertVideo: true, convertAudio: true }; // unreadable for ffprobe; ffmpeg may still rescue it
    }
    const key = JSON.stringify(formats);
    if (!this.#answers.has(key)) this.#answers.set(key, await this.#ask(formats));
    const can = this.#answers.get(key);
    return { convertVideo: !!formats.video && !can.video, convertAudio: !!formats.audio && !can.audio };
  }

  async #ask(formats) {
    const ask = ++this.#askCounter;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        if (!this.#socket) throw new Error('the TV is gone');
        this.#asks.set(ask, { resolve, reject });
        timer = setTimeout(() => reject(new Error('the TV does not answer')), ANSWER_TIMEOUT_MS);
        this.#send({ type: 'can-play', ask, ...formats });
      });
    } finally {
      clearTimeout(timer);
      this.#asks.delete(ask);
    }
  }

  // First failure: a fully converted copy, from the same place. Second: say so and go on.
  #failed(reason) {
    const current = this.#current;
    if (current.failedTimer) return;
    log.warn(`The TV could not play ${current.file}: ${reason}`);
    if (current.idle) return;
    current.play = null;
    if (!current.fullyConverted) {
      current.fullyConverted = true;
      this.#emitStatus('loading');
      this.#start();
      return;
    }
    this.#send({ type: 'stop' });
    this.#emitStatus('failed');
    current.failedTimer = setTimeout(() => this.#end(), this.#failedScreenMs);
  }

  #stop() {
    this.#send({ type: 'stop' });
    if (this.#current && !this.#current.idle) this.#end();
    else this.#clearCurrent();
  }

  #end() {
    const { entryId } = this.#current;
    this.#clearCurrent();
    this.#updateWanted();
    setImmediate(() => this.emit('event', { event: 'end-file', playlist_entry_id: entryId })); // never inside the caller, like mpv
  }

  #emitStatus(status) {
    if (!this.#current.idle) this.emit('event', { event: 'song-status', status });
  }

  // ---- converting ahead ----

  #updateWanted() {
    this.#media.setWanted([this.#current?.file, ...this.#upcoming].filter(Boolean));
  }

  async #prepareAhead() {
    const run = ++this.#aheadRun;
    for (const file of this.#upcoming) {
      // The song on screen goes first: converting two at once would make it wait longer.
      while (this.#socket && this.#current && !this.#current.idle && !this.#current.play && !this.#current.failedTimer) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      if (run !== this.#aheadRun || !this.#socket) return;
      try {
        await this.#media.prepare(file, await this.#whatToConvert(file));
      } catch {
        // Tried again, and reported, when it is this song's turn.
      }
      if (run !== this.#aheadRun) return;
    }
  }
}

// Stands in for IdleOverlay: the same pages, shown by the TV app's web view instead of drawn by Chromium here.
const tvOverlay = {
  async render(player, html) {
    player.showScreen(html
      .replace(/file:\/\/\/[^']*\/fonts\//g, '/assets/fonts/')
      .replace('<head>', '<head><meta name="viewport" content="width=1920">')); // fills the TV at any pixel density
    return true;
  },
  async clear(player) {
    player?.showScreen(null);
  },
  async close() {},
};

module.exports = { TvPlayer, tvOverlay };
