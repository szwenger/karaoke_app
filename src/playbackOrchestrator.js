const { EventEmitter } = require('node:events');
const { renderRichOverlayHtml, renderMinimalOverlayHtml, renderPlaybackJoinQrHtml } = require('./idleOverlayTemplates');
const { log } = require('./log');

// Coalesces bursts of rapid triggers (several queue adds in a row, a run of
// WS reconnects from initVisibilityResync() — see public/app.js) into one
// render instead of one per event; a render isn't free (headless-browser
// screenshot + IPC push, see src/idleOverlay.js), so this avoids piling up
// redundant ones when several changes land within the same moment.
const OVERLAY_REFRESH_DEBOUNCE_MS = 400;

// Intermission (see #startIntermission): a fade only makes sense if there's
// enough time to actually hear it move, hence the 5s floor on the setting
// itself — below that, the idle screen still shows for the configured
// duration, just at flat volume, same as it always has. Fade duration is
// capped at half the intermission's own length so a short-but-still->=5s
// intermission (e.g. 5s exactly) can't have its fade-in and fade-out
// overlap or cut each other off.
const INTERMISSION_FADE_MIN_SECONDS = 5;
const INTERMISSION_FADE_MS = 1500;
const INTERMISSION_FADE_STEPS = 10;
const MPV_DEFAULT_VOLUME = 100;

// mpv scopes observe_property ids per IPC connection, and this class only
// ever observes this one property, so a fixed id is fine (same reasoning as
// idleOverlay.js's fixed OVERLAY_ID).
const OSD_DIMENSIONS_OBSERVE_ID = 1;

// Drives what actually plays: pulls the next item off the Queue, loads its
// file into mpv, and watches for mpv reporting the file has ended to
// advance again. Neither Queue nor SongIndex know this exists — this is the one place that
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
  #idleOverlay;
  #qrInfo;
  #statsLog;
  #nowPlaying = null;
  #skipRequested = false;
  #paused = false;
  #idleScreenShowing = false;
  #currentEntryId = null;
  #songStatus = null; // 'loading' or 'failed', only from the TV player (src/tvPlayer.js)
  #connectedCount = 0;
  #overlayRefreshTimer = null;
  // Bumped on every playing/idle transition (song starts in #tryAdvance,
  // song ends in #onMpvEvent). clearTimeout() on #overlayRefreshTimer only
  // cancels a render that hasn't started yet — it can't stop one already
  // past its debounce and mid-flight inside #renderOverlay's await
  // (screenshot + IPC push, see idleOverlay.js). A stale render like that
  // can land its overlay-add *after* the transition's own clear(), leaving
  // the wrong overlay (the "up next" panel, or the playback corner QR)
  // stuck on top of the video for the whole song (confirmed real bug, not
  // hypothetical — only ever went away again at the next idle/intermission
  // render). #renderOverlay checks this after its await and self-corrects
  // if it's gone stale.
  #overlayGeneration = 0;
  #intermissionTimer = null;
  // Bumped on every cancel/new intermission so a fade loop scheduled by a
  // now-superseded intermission (skipped early, or mpv disconnected mid-fade)
  // can tell it's stale and stop touching mpv's volume — without this, a
  // late-arriving fade step from a cancelled intermission could stomp on the
  // real song's volume after it's already started.
  #intermissionGeneration = 0;

  // Global volume/mute (queue screen, see src/server.js's
  // /api/playback/volume and /mute) — the one thing that applies uniformly
  // regardless of what's currently loaded (real song, intermission, or idle
  // screen), unlike intermissionMuted/idleScreenMuted below which are each
  // scoped to their own context. Starts at the same default #tryAdvance()
  // always used to hardcode, so behavior is unchanged until a client
  // actually calls setVolume()/setMuted().
  #userVolume = MPV_DEFAULT_VOLUME;
  #userMuted = false;

  // `qrInfo` mirrors what src/idleScreen.js actually baked into the video's
  // QR row (see computeQrLayout there) — the overlay's caption labels need
  // to know whether a WiFi QR exists (and its ssid) to render the right
  // layout, since the QR images themselves stay baked in the video and
  // aren't visible to this class at all. Defaults to "one app QR, no WiFi
  // QR" — true for every caller (tests included) that predates this field
  // and doesn't pass it.
  constructor(
    mpv,
    queue,
    songIndex,
    settings,
    idleScreenPath = null,
    idleOverlay = null,
    qrInfo = { hasAppQr: true, hasWifiQr: false, ssid: null, password: null },
    // Null for every existing caller that predates this (tests included) —
    // recording a play is then just skipped, same "optional dependency,
    // degrade gracefully" shape as idleOverlay/idleScreenPath above.
    statsLog = null,
  ) {
    super();
    this.#mpv = mpv;
    this.#queue = queue;
    this.#songIndex = songIndex;
    this.#settings = settings;
    this.#idleScreenPath = idleScreenPath;
    this.#idleOverlay = idleOverlay;
    this.#qrInfo = qrInfo;
    this.#statsLog = statsLog;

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
      this.#cancelIntermission();
      clearTimeout(this.#overlayRefreshTimer);
      this.#emitChange();
    });
    // Runs on every queue change regardless of autoAdvance, not just when it
    // triggers a real #tryAdvance() — the idle screen's "up next" panel (see
    // #scheduleOverlayRefresh) needs to track the queue even when
    // auto-advance is off and nothing about mpv itself changes. Checking
    // `!this.#nowPlaying` after the (possibly no-op) #tryAdvance() call
    // works either way: if a song just started, #tryAdvance() already set
    // #nowPlaying synchronously before its first await (see that method),
    // so this correctly skips refreshing an overlay that's about to be
    // cleared anyway.
    this.#queue.on('change', () => {
      if (this.#settings.getState().autoAdvance) this.#tryAdvance();
      if (!this.#nowPlaying) this.#scheduleOverlayRefresh();
    });
    this.#settings.on('change', (state) => {
      if (state.autoAdvance) this.#tryAdvance();
      // Covers idleOverlayTemplate changing live (admin flips rich/minimal
      // in the settings panel) as well as anything else that might affect
      // the panel's content, without needing a dedicated listener per field.
      if (!this.#nowPlaying) {
        this.#scheduleOverlayRefresh();
        this.#applyLiveMute();
      }
    });
  }

  // Called from src/server.js whenever a WebSocket connects/disconnects
  // (real open-connection count, not a guess) — the only genuinely live
  // number the idle overlay's "N connected" line has to work with; see
  // src/idleOverlayTemplates.js for why it's labeled "connected" rather
  // than "singers".
  setConnectedCount(count) {
    this.#connectedCount = count;
    if (!this.#nowPlaying) this.#scheduleOverlayRefresh();
  }

  // The Wi-Fi details changed (see onWifiChange in src/server.js): show the
  // rebuilt idle screen now, or after the current song. A null path blanks the TV.
  // The small codes shown during a song are redrawn right away.
  async setIdleScreen(idleScreenPath, qrInfo) {
    this.#idleScreenPath = idleScreenPath;
    this.#qrInfo = qrInfo;
    if (this.#nowPlaying) {
      this.#scheduleOverlayRefresh();
      return;
    }
    const wasShowing = this.#idleScreenShowing;
    this.#idleScreenShowing = false;
    if (idleScreenPath) await this.#refreshIdleScreen();
    else if (wasShowing) await this.#mpv?.sendCommand(['stop']).catch((err) => log.warn('Could not clear the idle screen:', err.message));
  }

  #scheduleOverlayRefresh() {
    if (!this.#idleOverlay) return;
    clearTimeout(this.#overlayRefreshTimer);
    this.#overlayRefreshTimer = setTimeout(() => this.#renderOverlay(), OVERLAY_REFRESH_DEBOUNCE_MS);
  }

  // Builds the overlay's data from exactly what's already available
  // elsewhere in this app right now — the same `songIndex.getById()` lookup
  // #tryAdvance() already does, `item.addedBy` as Queue already stores it
  // (see src/queue.js), nothing invented. See idleOverlayTemplates.js's own
  // comments for how each template handles a field that's usually empty.
  async #renderOverlay() {
    if (!this.#idleOverlay || !this.#mpv) return;
    const generation = this.#overlayGeneration;
    let html;
    if (this.#nowPlaying && this.#songStatus) {
      html = renderRichOverlayHtml({
        connectedCount: this.#connectedCount,
        upcoming: [this.#nowPlaying, ...this.#upcomingSongs(5)],
        qr: this.#qrInfo,
        status: this.#songStatus,
        nextFollows: this.#settings.getState().autoAdvance,
      });
    } else if (this.#nowPlaying) {
      // Only reachable via #scheduleOverlayRefresh() called from #tryAdvance
      // below — the normal "up next" overlay never renders while a song is
      // playing, this is the opt-in small corner join-QR instead (settings.
      // showJoinQrDuringPlayback, off by default).
      if (!this.#settings.getState().showJoinQrDuringPlayback) return;
      // Fetched here (not left to idleOverlay.js's own later re-fetch) so the
      // QR aspect-ratio correction below is computed from the same
      // dimensions the screenshot actually gets stretched to — see
      // renderPlaybackJoinQrHtml's qrAspectCorrectionStyle comment.
      const dims = await this.#mpv.getProperty('osd-dimensions').catch(() => null);
      html = renderPlaybackJoinQrHtml({
        url: this.#qrInfo?.url,
        hasWifiQr: this.#qrInfo?.hasWifiQr,
        ssid: this.#qrInfo?.ssid,
        password: this.#qrInfo?.password,
        windowSize: dims ? { w: dims.w, h: dims.h } : null,
      });
      if (!html) {
        await this.#idleOverlay.clear(this.#mpv); // no join URL and no WiFi to share (any more)
        return;
      }
    } else {
      const template = this.#settings.getState().idleOverlayTemplate === 'minimal' ? renderMinimalOverlayHtml : renderRichOverlayHtml;
      html = template({ connectedCount: this.#connectedCount, upcoming: this.#upcomingSongs(6), qr: this.#qrInfo });
    }
    const rendered = await this.#idleOverlay.render(this.#mpv, html);
    // A real song started while the render above was in flight — its
    // overlay-add already reached mpv by now, so undo it instead of leaving
    // it stuck on screen (see #overlayGeneration's comment).
    if (rendered && generation !== this.#overlayGeneration) await this.#idleOverlay.clear(this.#mpv);
  }

  #upcomingSongs(count) {
    return this.#queue
      .snapshot()
      .slice(0, count)
      .map((item) => {
        const song = this.#songIndex.getById(item.songId);
        return { title: song ? song.title : item.songId, artist: song ? song.artist : null, addedBy: item.addedBy || null };
      });
  }

  // Called once from server.js whenever mpv (re)connects — establishes the
  // right boot-time (or reconnect-time) state without waiting for the first
  // queue/settings 'change' event: a non-empty queue with auto-advance on
  // should start playing immediately, everything else should show the idle
  // screen (see src/idleScreen.js — this is what replaced the separate
  // public/host.html browser window).
  async initialize() {
    // overlay-add's dw/dh (see idleOverlay.js) is a one-shot value baked in
    // at push time — mpv does NOT continuously rescale a pushed overlay
    // bitmap the way it rescales its own video layer on a window resize.
    // Confirmed live: resizing a real mpv window mid-overlay left the
    // "up next" text/QR captions at their old scale/position while the
    // background correctly rescaled underneath them. Observing osd-dimensions and
    // re-rendering on change (see #onMpvEvent's property-change handling)
    // fixes this generically for any resize, not just the boot-time size.
    if (this.#idleOverlay) {
      await this.#mpv?.sendCommand(['observe_property', OSD_DIMENSIONS_OBSERVE_ID, 'osd-dimensions']).catch(() => {});
    }
    if (this.#settings.getState().autoAdvance) await this.#tryAdvance();
    else await this.#refreshIdleScreen();
  }

  getState() {
    return { nowPlaying: this.#nowPlaying, paused: this.#paused, volume: this.#userVolume, muted: this.#userMuted };
  }

  // Seconds into the current song, or null when nothing plays or mpv can't say.
  async getPosition() {
    const song = this.#nowPlaying;
    if (!song || !this.#mpv?.getProperty) return null;
    const position = await this.#mpv.getProperty('time-pos').catch(() => null);
    return song === this.#nowPlaying && typeof position === 'number' ? position : null;
  }

  // Applies immediately regardless of what's currently loaded — unlike
  // setPaused() above, there's no "disabled while idle" case: a volume/mute
  // change should be heard right away whether a real song, an intermission,
  // or the idle screen is currently showing.
  async setVolume(volume) {
    if (typeof volume !== 'number' || !Number.isFinite(volume) || volume < 0 || volume > 100) {
      throw new RangeError('volume must be a number between 0 and 100');
    }
    this.#userVolume = volume;
    await this.#applyCurrentVolume();
    this.#emitChange();
    return this.getState();
  }

  async setMuted(muted) {
    if (typeof muted !== 'boolean') throw new RangeError('muted must be a boolean');
    this.#userMuted = muted;
    await this.#applyCurrentVolume();
    this.#emitChange();
    return this.getState();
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
    // An admin pressing Next during an active intermission means "now,
    // don't make me wait out the timer" — cancel it and advance immediately,
    // same spirit as an explicit skip already bypassing auto-advance's own
    // gating elsewhere in this method.
    if (this.#intermissionTimer) {
      this.#cancelIntermission();
      await this.#tryAdvance();
      return;
    }
    if (this.#nowPlaying) {
      this.#skipRequested = true;
      await this.#mpv?.sendCommand(['stop']).catch(() => {});
    } else {
      await this.#tryAdvance();
    }
  }

  #onMpvEvent(message) {
    if (message.event === 'property-change' && message.name === 'osd-dimensions') {
      // The window/OSD size actually changed — re-render so the overlay's
      // next overlay-add push picks up fresh dimensions (idleOverlay.js
      // already re-queries osd-dimensions on every render). Always
      // scheduled, playing or not: #renderOverlay() itself already decides
      // what (if anything) belongs on screen for either state — the corner
      // join-QR while playing, the "up next" panel while idle, or nothing at
      // all if neither applies — so gating this on !nowPlaying was actually
      // a real bug once the corner-QR feature existed (real feedback,
      // 2026-09-20): it left that badge's overlay-add stuck at whatever
      // dw/dh it was pushed with at song start, silently mispositioned by
      // any resize/move made mid-song instead of following it like the idle
      // overlay already does.
      this.#scheduleOverlayRefresh();
      return;
    }
    if (message.event === 'pause-request') { // the TV's remote
      this.setPaused(message.paused).catch((err) => log.warn('Could not pause:', err.message));
      return;
    }
    if (message.event === 'song-status') {
      if (!this.#nowPlaying) return;
      this.#songStatus = message.status === 'playing' ? null : message.status;
      if (!this.#songStatus) {
        this.#overlayGeneration++; // takes the loading screen away, even one still being drawn
        this.#idleOverlay?.clear(this.#mpv);
      }
      this.#scheduleOverlayRefresh();
      return;
    }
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
    // Symmetric with #tryAdvance's own bump: invalidates any in-flight
    // playback-corner-QR render from the song that just ended, so it can't
    // land after the idle/intermission overlay it's about to be replaced by
    // (see #overlayGeneration's comment and #renderOverlay's self-cleanup).
    this.#overlayGeneration++;
    this.#emitChange();
    // An explicit skip goes through the same intermission check as a
    // natural completion when intermissionOnSkip is on (default) — explicit
    // request: a skip should feel like the song ended, not cut straight to
    // the next one. Off (or intermissionSeconds: 0 either way) restores the
    // original instant-advance-on-skip behavior, same reasoning as next()
    // bypassing an already-active intermission timer above (that's a
    // different case: skipping *out of* a pause that's already happening,
    // not *into* one). #tryAdvance() itself falls back to the idle screen
    // when the queue's empty either way, so there's no separate "empty
    // queue" branch to handle here.
    if (wasSkip) {
      if (this.#settings.getState().intermissionOnSkip) this.#advanceOrStartIntermission();
      else this.#tryAdvance();
    } else if (this.#settings.getState().autoAdvance) {
      this.#advanceOrStartIntermission();
    } else {
      // Auto-advance off: nothing would otherwise notice mpv is now idle —
      // show the idle screen ourselves instead of leaving a bare stopped
      // frame. The intermission setting doesn't apply here at all: it only
      // delays an auto-advance that would otherwise already be happening,
      // and with auto-advance off there isn't one.
      this.#refreshIdleScreen();
    }
  }

  // Shared by both the natural-completion and (when intermissionOnSkip is
  // on) explicit-skip paths above: an intermission only actually happens
  // when one's configured and there's a real next song waiting for it.
  #advanceOrStartIntermission() {
    const { intermissionSeconds } = this.#settings.getState();
    if (intermissionSeconds > 0 && this.#queue.snapshot().length > 0) this.#startIntermission(intermissionSeconds);
    else this.#tryAdvance();
  }

  // Shows the idle screen (with its "up next" overlay already reflecting
  // the very song about to play, since it hasn't been dequeued yet — see
  // #tryAdvance()) for `seconds`, then advances for real. Only reachable
  // when auto-advance is on and the queue already has a next song (see
  // #onMpvEvent above) — this is a deliberate pause between two songs that
  // were both going to play regardless, not a substitute for the idle
  // screen's normal empty-queue/auto-advance-off behavior.
  async #startIntermission(seconds) {
    const generation = ++this.#intermissionGeneration;
    const endsAt = Date.now() + seconds * 1000;
    // Set before the first await: #tryAdvance() checks it, and a queue change
    // while the idle screen was still loading used to start the next song and
    // then fade it to silence.
    this.#intermissionTimer = setTimeout(() => this.#endIntermission(generation), seconds * 1000);
    await this.#refreshIdleScreen();
    if (generation !== this.#intermissionGeneration) return; // cancelled while the loadfile was in flight

    if (this.#effectiveIntermissionMuted()) {
      // Flat silence for the whole intermission — no fade needed since
      // there's nothing to ramp to/from. #tryAdvance() unconditionally
      // resets volume back to full once the next real song loads. Muted via
      // idleScreenMuted too: fading back up would otherwise briefly defeat a
      // "mute the idle screen" setting, since the intermission IS the idle
      // screen showing.
      await this.#mpv?.setProperty('volume', 0).catch(() => {});
    } else if (seconds >= INTERMISSION_FADE_MIN_SECONDS) {
      const fadeMs = Math.min(INTERMISSION_FADE_MS, (seconds * 1000) / 2);
      await this.#mpv?.setProperty('volume', 0).catch(() => {});
      this.#fadeVolume(0, this.#userVolume, fadeMs, generation); // fire-and-forget fade in
      setTimeout(() => {
        if (generation === this.#intermissionGeneration) this.#fadeVolume(this.#userVolume, 0, fadeMs, generation);
      }, endsAt - fadeMs - Date.now());
    }
  }

  #endIntermission(generation) {
    if (generation !== this.#intermissionGeneration) return; // superseded by a skip/cancel
    this.#cancelIntermission(); // also stops a fade that runs a moment too long
    this.#tryAdvance();
  }

  #cancelIntermission() {
    this.#intermissionGeneration++; // invalidates any in-flight #fadeVolume loop for the old intermission
    clearTimeout(this.#intermissionTimer);
    this.#intermissionTimer = null;
  }

  // A plain linear fade via repeated set_property calls — mpv has no single
  // IPC command for "fade volume over N ms". Checks `generation` before
  // every step (not just at the start) so a skip/cancel/disconnect midway
  // through stops it from continuing to touch mpv's volume afterward —
  // #tryAdvance() already resets volume to the user's chosen volume/mute
  // unconditionally once a real song loads, so a stopped-early fade never
  // leaves the wrong volume behind.
  async #fadeVolume(from, to, durationMs, generation) {
    for (let i = 1; i <= INTERMISSION_FADE_STEPS; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, durationMs / INTERMISSION_FADE_STEPS));
      if (generation !== this.#intermissionGeneration || !this.#mpv) return;
      // Mute toggled on live mid-fade (see #applyLiveMute) — hold silent and
      // stop stepping instead of the next tick talking volume back up. Not
      // "generation++"-cancelled: that field is shared with the intermission
      // timer itself (see #startIntermission), so bumping it here would also
      // skip the eventual #endIntermission() advance.
      if (this.#effectiveIntermissionMuted()) {
        await this.#mpv.setProperty('volume', 0).catch(() => {});
        return;
      }
      const value = Math.round(from + ((to - from) * i) / INTERMISSION_FADE_STEPS);
      await this.#mpv.setProperty('volume', value).catch(() => {});
    }
  }

  // The global mute (see setMuted() above) always applies on top of the
  // context-specific ones below — one physical output, one mute switch.
  #effectiveIntermissionMuted() {
    const { intermissionMuted, idleScreenMuted } = this.#settings.getState();
    return this.#userMuted || intermissionMuted || idleScreenMuted;
  }

  // intermissionMuted/idleScreenMuted used to only be checked when the idle
  // screen (re)loads (see #refreshIdleScreen below) — flipping either one
  // while it was already showing silently did nothing until the next
  // natural reload. Called on every settings change while nothing's playing
  // so the toggle actually takes effect immediately instead.
  #applyLiveMute() {
    if (!this.#idleScreenShowing || !this.#mpv) return;
    const muted = this.#intermissionTimer
      ? this.#effectiveIntermissionMuted()
      : this.#userMuted || this.#settings.getState().idleScreenMuted;
    this.#mpv.setProperty('volume', muted ? 0 : this.#userVolume).catch(() => {});
  }

  // Applies the admin's chosen volume/mute immediately, regardless of what's
  // currently loaded — used only by setVolume()/setMuted() above, so a
  // slider change is heard right away instead of waiting for the next
  // song/idle-screen reload. Unlike #applyLiveMute() above (settings-change
  // triggered, idle-screen-only), this covers a real song playing too: real
  // playback only ever respects the global mute, never the
  // intermission-/idle-screen-specific mute settings, which don't apply
  // outside their own context.
  async #applyCurrentVolume() {
    if (!this.#mpv) return;
    let muted;
    if (this.#intermissionTimer) muted = this.#effectiveIntermissionMuted();
    else if (this.#idleScreenShowing) muted = this.#userMuted || this.#settings.getState().idleScreenMuted;
    else muted = this.#userMuted;
    await this.#mpv.setProperty('volume', muted ? 0 : this.#userVolume).catch(() => {});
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
      // Only touch volume here when muted — leaving it alone otherwise
      // preserves whatever #tryAdvance() already left it at (the user's
      // chosen volume once a real song has played, mpv's own default
      // before that), same as before this setting existed. Covers every
      // idle screen show this class ever triggers: boot, empty queue,
      // auto-advance off, and the initial load #startIntermission also does
      // below (which then layers its own intermissionMuted/fade logic on
      // top). Toggling the setting (or the global mute) later while this
      // same idle screen is still showing is handled live by #applyLiveMute
      // (settings 'change' listener above) / #applyCurrentVolume
      // (setVolume()/setMuted()), not by another reload.
      if (this.#settings.getState().idleScreenMuted || this.#userMuted) await this.#mpv.setProperty('volume', 0).catch(() => {});
      this.#idleScreenShowing = true;
      this.#scheduleOverlayRefresh();
    } catch {
      // leave #idleScreenShowing false so a later call retries
    }
  }

  async #tryAdvance() {
    // this.#nowPlaying is deliberately null for the whole duration of an
    // intermission (see #startIntermission) — without also checking
    // #intermissionTimer here, anything that re-triggers this while one is
    // pending (a queue change, or — since the live-mute fix — any settings
    // change, see #applyLiveMute above) would see "idle, queue non-empty"
    // and jump straight to the next song, cutting the intermission short.
    // next()/#endIntermission() both explicitly clear the timer before
    // calling this, so an intentional skip/natural end still goes through.
    // waiting: no TV is connected (src/tvPlayer.js), so the songs stay in the queue.
    if (this.#nowPlaying || !this.#mpv || this.#mpv.waiting || this.#intermissionTimer) return;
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
    clearTimeout(this.#overlayRefreshTimer);
    this.#overlayGeneration++; // invalidates any in-flight #renderOverlay() from before this transition
    this.#idleOverlay?.clear(this.#mpv); // best-effort, never throws — see idleOverlay.js
    this.#nowPlaying = {
      id: nextItem.id,
      songId: song.id,
      title: song.title,
      artist: song.artist,
      // Only consumed by the full-screen now-playing view's cover back face
      // (public/app.js) — null when the file has no embedded tag for it, in
      // which case that field is simply omitted there, never fabricated.
      album: song.album ?? null,
      genre: song.genre ?? null,
      year: song.year ?? null,
      hasThumbnail: song.hasThumbnail,
      // Carried over from the dequeued item so the queue UI's singer-identity
      // display (settings.singerIdentityDisplay) still has something to show
      // for the currently-playing row once it's no longer a real queue entry.
      addedBy: nextItem.addedBy ?? null,
      avatar: nextItem.avatar ?? null,
      deviceId: nextItem.deviceId ?? null,
      // Only consumed by the desktop now-playing bar's seek readout (see
      // public/app.js) — the mobile bar has no room for it and ignores it.
      // Null for a file ffprobe couldn't determine a duration for; the
      // frontend degrades to an elapsed-only readout with no total/fill.
      duration: song.duration ?? null,
      startedAt: Date.now(),
    };
    this.#paused = false;
    this.#songStatus = null;
    this.#queue.remove(nextItem.id);
    this.#emitChange();
    // Only actually shows anything if settings.showJoinQrDuringPlayback is
    // on (see #renderOverlay's nowPlaying branch) — scheduled rather than
    // rendered inline so a rapid skip immediately into the next song still
    // only pays for one render, same debounce #scheduleOverlayRefresh
    // already provides for idle/queue-change bursts.
    this.#scheduleOverlayRefresh();

    // A play counts the moment it starts (no completion threshold — matches
    // how most streaming services count a "play"). Best-effort and
    // fire-and-forget: a stats-log write failure must never block/undo an
    // otherwise-successful song load, same philosophy as every other
    // best-effort mpv call in this method.
    if (this.#statsLog && this.#settings.getState().logServerStats) {
      this.#statsLog
        .recordPlay({
          songId: song.id,
          title: song.title,
          artist: song.artist,
          duration: song.duration ?? null,
          deviceId: nextItem.deviceId ?? null,
          addedBy: nextItem.addedBy ?? null,
          startedAt: this.#nowPlaying.startedAt,
        })
        .catch((err) => log.warn(`Failed to record play for stats (${song.title}):`, err.message));
    }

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
      // Unconditional, regardless of whether an intermission fade was ever
      // running: mpv's `volume` is player-wide and doesn't reset on
      // loadfile, same story as pause/loop-file above. Belt-and-suspenders
      // with #cancelIntermission()/#fadeVolume()'s own generation check —
      // this is what actually guarantees a real song never starts at a
      // faded-down volume, even if timing was ever slightly off. Restores
      // the user's chosen volume/mute (see setVolume()/setMuted() above),
      // not a hardcoded default — real playback only ever respects the
      // global mute, never the intermission-/idle-screen-specific ones.
      await this.#mpv.setProperty('volume', this.#userMuted ? 0 : this.#userVolume).catch(() => {});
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
