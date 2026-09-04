const { EventEmitter } = require('node:events');

// Drives what actually plays: pulls the next item off the Queue, loads its
// file into mpv, and watches for mpv reporting the file has ended to
// advance again. Neither Queue nor SongIndex know this exists (see
// CLAUDE.md's architecture notes on those) — this is the one place that
// ties queue state + song data + mpv control together.
//
// A song that starts playing is *removed* from the Queue (dequeued, not
// just marked) and tracked here as `nowPlaying` instead — the queue
// represents "waiting to play", not "waiting or currently playing". This
// avoids needing to special-case "index 0 might be playing" anywhere in
// Queue's reorder/remove logic.
class PlaybackOrchestrator extends EventEmitter {
  #mpv;
  #queue;
  #songIndex;
  #settings;
  #nowPlaying = null;
  #skipRequested = false;

  constructor(mpv, queue, songIndex, settings) {
    super();
    this.#mpv = mpv;
    this.#queue = queue;
    this.#songIndex = songIndex;
    this.#settings = settings;

    this.#mpv?.on('event', (message) => this.#onMpvEvent(message));
    this.#queue.on('change', () => {
      if (this.#settings.getState().autoAdvance) this.#tryAdvance();
    });
    this.#settings.on('change', (state) => {
      if (state.autoAdvance) this.#tryAdvance();
    });
  }

  getState() {
    return { nowPlaying: this.#nowPlaying };
  }

  // Admin action: works the same whether auto-advance is on or off. If
  // something's playing, stop it (which naturally advances once mpv's
  // end-file event arrives — see #onMpvEvent); if nothing is, try to start
  // the next queued song directly.
  async next() {
    if (this.#nowPlaying) {
      this.#skipRequested = true;
      await this.#mpv?.sendCommand(['stop']).catch(() => {});
    } else {
      await this.#tryAdvance();
    }
  }

  #onMpvEvent(message) {
    if (message.event !== 'end-file') return;
    const wasSkip = this.#skipRequested;
    this.#skipRequested = false;
    if (!this.#nowPlaying) return; // end-file for something we didn't start (e.g. a stray file)
    this.#nowPlaying = null;
    this.#emitChange();
    // Natural completion always tries to move on if auto-advance is on;
    // an explicit skip advances regardless of that setting, since the
    // admin just asked for exactly that.
    if (wasSkip || this.#settings.getState().autoAdvance) this.#tryAdvance();
  }

  async #tryAdvance() {
    if (this.#nowPlaying || !this.#mpv) return;
    const snapshot = this.#queue.snapshot();
    if (snapshot.length === 0) return;
    const nextItem = snapshot[0];
    const song = this.#songIndex.getById(nextItem.songId);
    if (!song) {
      // Song no longer resolves (e.g. the library was rescanned and this
      // file is gone) — drop the dead queue entry and try the next one
      // instead of getting stuck on it forever.
      this.#queue.remove(nextItem.id);
      return this.#tryAdvance();
    }

    this.#queue.remove(nextItem.id);
    this.#nowPlaying = { id: nextItem.id, songId: song.id, title: song.title, artist: song.artist, startedAt: Date.now() };
    this.#emitChange();

    try {
      await this.#mpv.sendCommand(['loadfile', song.filePath, 'replace']);
    } catch (err) {
      this.#nowPlaying = null;
      this.#emitChange();
    }
  }

  #emitChange() {
    this.emit('change', this.getState());
  }
}

module.exports = { PlaybackOrchestrator };
