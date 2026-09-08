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
  #idleScreenPath;
  #nowPlaying = null;
  #skipRequested = false;
  #paused = false;
  #idleScreenShowing = false;
  #currentEntryId = null;

  constructor(mpv, queue, songIndex, settings, idleScreenPath = null) {
    super();
    this.#mpv = mpv;
    this.#queue = queue;
    this.#songIndex = songIndex;
    this.#settings = settings;
    this.#idleScreenPath = idleScreenPath;

    this.#mpv?.on('event', (message) => this.#onMpvEvent(message));
    // A disconnect (see src/mpv.js/src/server.js — in practice this means
    // the mpv *process* died and is being auto-respawned, not a transient
    // socket blip) means whatever this instance thinks is currently loaded
    // is wrong: a fresh mpv process has nothing loaded at all. Found live —
    // without this, #idleScreenShowing stayed stuck true from the dead
    // process, so #refreshIdleScreen() silently no-op'd forever after every
    // respawn, thinking the idle screen was "already showing" in a process
    // that no longer even exists. Reset everything and let the 'connect'
    // handler's initialize() call (see server.js) re-establish real state
    // once the new process is actually up.
    this.#mpv?.on('disconnect', () => {
      this.#nowPlaying = null;
      this.#paused = false;
      this.#idleScreenShowing = false;
      this.#currentEntryId = null;
      this.#skipRequested = false;
      this.#emitChange();
    });
    this.#queue.on('change', () => {
      if (this.#settings.getState().autoAdvance) this.#tryAdvance();
    });
    this.#settings.on('change', (state) => {
      if (state.autoAdvance) this.#tryAdvance();
    });
  }

  // Called once from server.js whenever mpv (re)connects — establishes the
  // right boot-time (or reconnect-time) state without waiting for the first
  // queue/settings 'change' event: a non-empty queue with auto-advance on
  // should start playing immediately, everything else should show the idle
  // screen (see src/idleScreen.js — this is what replaced the separate
  // public/host.html browser window).
  async initialize() {
    if (this.#settings.getState().autoAdvance) await this.#tryAdvance();
    else await this.#refreshIdleScreen();
  }

  getState() {
    return { nowPlaying: this.#nowPlaying, paused: this.#paused };
  }

  // Admin action (or open-to-everyone, per restrictPlaybackControlsToAdmin —
  // gating lives at the route, not here): no-ops rather than erroring when
  // nothing's playing, since the client-side button is already disabled in
  // that case and this isn't really an error condition. mpv's `pause`
  // property is player-wide and does NOT reset itself when a new file loads
  // (see #tryAdvance), so this is the only place that actually flips it.
  async setPaused(paused) {
    if (typeof paused !== 'boolean') throw new RangeError('paused must be a boolean');
    if (!this.#nowPlaying) return this.getState();
    await this.#requireMpv().setProperty('pause', paused);
    this.#paused = paused;
    this.#emitChange();
    return this.getState();
  }

  #requireMpv() {
    if (!this.#mpv) throw new Error('mpv is not connected');
    return this.#mpv;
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
    // mpv's own `loadfile ... replace` semantics stop whatever was
    // previously loaded before switching to the new file, which generates a
    // *real* end-file event for the OLD entry — confirmed against a real
    // mpv instance, not assumed: swapping the idle screen for a real song
    // produced exactly this, arriving after #nowPlaying had already been set
    // to the new song, and without this check it was misread as "the song
    // that was just loaded already ended". playlist_entry_id (present on
    // both loadfile's own response and its end-file event on this mpv
    // version) is what lets us tell a stale end-file from the current one;
    // fall through unfiltered if it's absent (older mpv, or this codebase's
    // fakeMpv test doubles, which don't set it).
    if (message.playlist_entry_id != null && message.playlist_entry_id !== this.#currentEntryId) return;
    if (!this.#nowPlaying) return; // end-file for something we didn't start (e.g. a stray file, or the idle screen looping)
    this.#nowPlaying = null;
    this.#emitChange();
    // Natural completion always tries to move on if auto-advance is on;
    // an explicit skip advances regardless of that setting, since the
    // admin just asked for exactly that. #tryAdvance() itself falls back to
    // the idle screen when the queue's empty (see below), so exactly one of
    // these two branches runs — calling both would race two loadfile calls
    // against the same #idleScreenShowing flag.
    if (wasSkip || this.#settings.getState().autoAdvance) this.#tryAdvance();
    // Auto-advance off and a natural (non-skip) end: #tryAdvance() above
    // didn't run, so nothing would otherwise notice mpv is now idle — show
    // the idle screen ourselves instead of leaving a bare stopped frame.
    else this.#refreshIdleScreen();
  }

  // Loads the generated idle asset (src/idleScreen.js) into mpv so the TV
  // side never sits on a bare --idle=yes blank screen — this is the one
  // piece of state that has nothing to do with the queue/auto-advance, only
  // with "is anything currently playing". No-ops if something's already
  // playing, it's already showing, there's no mpv client, or no idle screen
  // was built (see server.js — buildIdleScreen() can fail gracefully).
  // Best-effort like every other mpv call here: a failure just leaves mpv on
  // whatever it already had, not a crash.
  async #refreshIdleScreen() {
    if (this.#nowPlaying || this.#idleScreenShowing || !this.#mpv || !this.#idleScreenPath) return;
    try {
      const result = await this.#mpv.sendCommand(['loadfile', this.#idleScreenPath, 'replace']);
      this.#currentEntryId = result?.playlist_entry_id ?? null;
      // Confirmed against a real mpv instance (not assumed): passing
      // 'loop-file=inf' as loadfile's inline per-file-options argument is
      // rejected outright ("invalid parameter") on this mpv build, even
      // though the exact same value works fine as its own set_property call
      // right after — so that's what this does instead, best-effort (a
      // failure here just means the idle screen won't loop past its ~20s
      // length, not that the load itself failed).
      await this.#mpv.setProperty('loop-file', 'inf').catch(() => {});
      this.#idleScreenShowing = true;
    } catch {
      // leave #idleScreenShowing false so a later call retries
    }
  }

  async #tryAdvance() {
    if (this.#nowPlaying || !this.#mpv) return;
    const snapshot = this.#queue.snapshot();
    if (snapshot.length === 0) {
      await this.#refreshIdleScreen();
      return;
    }
    const nextItem = snapshot[0];
    const song = this.#songIndex.getById(nextItem.songId);
    if (!song) {
      // Song no longer resolves (e.g. the library was rescanned and this
      // file is gone) — drop the dead queue entry and try the next one
      // instead of getting stuck on it forever.
      this.#queue.remove(nextItem.id);
      return this.#tryAdvance();
    }

    // Set #nowPlaying *before* dequeuing, not after: Queue.remove() emits its
    // own synchronous 'change', which re-enters this same #tryAdvance() via
    // the queue.on('change') listener in the constructor. If #nowPlaying were
    // still null at that point, that reentrant call would see an empty
    // queue and spuriously (re)load the idle screen mid-transition, right
    // before this call's own loadfile — a real bug caught by
    // test/playbackOrchestrator.test.js, not a hypothetical.
    this.#idleScreenShowing = false; // loadfile below replaces it; reload it later once idle again
    this.#nowPlaying = {
      id: nextItem.id,
      songId: song.id,
      title: song.title,
      artist: song.artist,
      hasThumbnail: song.hasThumbnail,
      startedAt: Date.now(),
    };
    this.#paused = false;
    this.#queue.remove(nextItem.id);
    this.#emitChange();

    try {
      const result = await this.#mpv.sendCommand(['loadfile', song.filePath, 'replace']);
      this.#currentEntryId = result?.playlist_entry_id ?? null;
      // Belt-and-suspenders: mpv's `pause` property is player-wide and
      // doesn't reset on loadfile, so a song ending while paused (e.g. via
      // an explicit skip mid-pause) would otherwise leave the next one
      // frozen too. Best-effort — a failure here shouldn't undo an
      // otherwise-successful song load.
      await this.#mpv.setProperty('pause', false).catch(() => {});
      // Same story as `pause` above, confirmed the same way (a real mpv
      // instance, not assumed): `loop-file` is also player-wide and doesn't
      // reset on loadfile, so the idle screen's own loop-file=inf (see
      // #refreshIdleScreen) was still in effect for the next real song too —
      // it looped forever instead of ever emitting a natural end-file.
      await this.#mpv.setProperty('loop-file', 'no').catch(() => {});
    } catch (err) {
      this.#nowPlaying = null;
      this.#emitChange();
      await this.#refreshIdleScreen();
    }
  }

  #emitChange() {
    this.emit('change', this.getState());
  }
}

module.exports = { PlaybackOrchestrator };
