const { EventEmitter } = require('node:events');

// In-memory, like everything else in this app (see plan.md) — resets to
// defaults on restart, no persistence needed.
const DEFAULTS = {
  // Open to everyone by default, per explicit user request: queue
  // reorder/remove start unrestricted, and an admin can restrict them to
  // admin-only, not the other way around.
  restrictQueueControlsToAdmin: false,
  // Auto-advance the queue when a song ends (or when the queue goes from
  // empty to non-empty) is the karaoke-night default; an admin can turn it
  // off to require an explicit "Next" press between songs instead — see
  // src/playbackOrchestrator.js, which is the actual consumer of this flag.
  autoAdvance: true,
  // Same open-by-default, admin-can-restrict shape as restrictQueueControlsToAdmin
  // above, but for play/pause/next — added by explicit request. Deliberately
  // does NOT cover speed/key, which stay unconditionally admin-only (that
  // wasn't part of the ask).
  restrictPlaybackControlsToAdmin: false,
  // Bottom "now playing" mini-player: an admin can hide it entirely, or just
  // hide the thumbnail within it (e.g. if album art turns out distracting on
  // the TV-adjacent control laptop) without losing the bar itself.
  showNowPlayingBar: true,
  showThumbnailInNowPlayingBar: true,
  // Two independent flags, not one, for the YouTube-download fallback (see
  // src/youtube.js) — explicit user request: a full kill switch (off means
  // off for everyone, including admins, not just "restricted") plus a
  // separate open-by-default/admin-can-restrict flag for the download
  // action specifically, same shape as the other restrict* flags above.
  // Search/preview is only gated by the enabled flag; only the actual
  // download is gated by the restrict flag.
  youtubeDownloadsEnabled: true,
  restrictDownloadsToAdmin: false,
};

const VALIDATORS = {
  restrictQueueControlsToAdmin: (v) => typeof v === 'boolean',
  autoAdvance: (v) => typeof v === 'boolean',
  restrictPlaybackControlsToAdmin: (v) => typeof v === 'boolean',
  showNowPlayingBar: (v) => typeof v === 'boolean',
  showThumbnailInNowPlayingBar: (v) => typeof v === 'boolean',
  youtubeDownloadsEnabled: (v) => typeof v === 'boolean',
  restrictDownloadsToAdmin: (v) => typeof v === 'boolean',
};

class Settings extends EventEmitter {
  #state = { ...DEFAULTS };

  getState() {
    return { ...this.#state };
  }

  // Merges only the keys present in `partial` (like a PATCH) — validates
  // each one before applying any of them, so a request with one bad field
  // doesn't partially apply. Unknown keys are rejected rather than
  // silently ignored, to catch typos in the client.
  update(partial) {
    if (partial === null || typeof partial !== 'object') {
      throw new RangeError('settings update must be an object');
    }
    for (const key of Object.keys(partial)) {
      if (!(key in VALIDATORS)) throw new RangeError(`unknown setting: ${key}`);
      if (!VALIDATORS[key](partial[key])) throw new RangeError(`${key} must be a boolean`);
    }
    this.#state = { ...this.#state, ...partial };
    this.emit('change', this.getState());
    return this.getState();
  }
}

module.exports = { Settings };
