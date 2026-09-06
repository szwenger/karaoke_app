const { EventEmitter } = require('node:events');

const SPEED_MIN = 0.5;
const SPEED_MAX = 2.0;
const KEY_MIN_SEMITONES = -12;
const KEY_MAX_SEMITONES = 12;

function semitonesToPitchScale(semitones) {
  return 2 ** (semitones / 12);
}

// Confirmed empirically against a real mpv+rubberband instance (see plan.md
// Phase 3 and the Interim section documenting this fix): "speed" is mpv's
// standard property (tempo change; pitch stays constant automatically
// because mpv's audio-pitch-correction, on by default, uses the
// already-loaded rubberband filter for it). Independent key/pitch change is
// mpv's own `pitch` property (a plain multiplicative ratio, same shape as
// `semitonesToPitchScale()`'s output) — `set_property pitch <value>`.
//
// This replaced an earlier `af-command all pitch-scale <value>` approach
// that looked correct (mpv accepted it with no error) but was a dead
// command in current mpv builds: it silently no-oped instead of erroring.
// Caught by a real user report ("key doesn't work, speed does") and
// confirmed by actually measuring mpv's rendered audio output (not just
// checking for an IPC error) — af-command never shifted the output
// frequency at all, while `pitch` shifts it within about a second of being
// set, correctly, even with `--af=rubberband` in the filter chain. The
// original verification only checked that the command didn't error, which
// isn't the same as checking it did anything.
//
// mpv has no reliable getter for "what the audio actually sounds like" (the
// `af` property's `params` doesn't reflect runtime state either way), so
// this class is still the source of truth for "what was last set", not mpv
// — `pitch` is readable via get_property, but this class avoids relying on
// that round-trip for its own state.
class PlaybackController extends EventEmitter {
  #mpv;
  #speed = 1;
  #keySemitones = 0;

  constructor(mpv) {
    super();
    this.#mpv = mpv;
  }

  getState() {
    return { speed: this.#speed, keySemitones: this.#keySemitones };
  }

  async setSpeed(speed) {
    if (typeof speed !== 'number' || !Number.isFinite(speed) || speed < SPEED_MIN || speed > SPEED_MAX) {
      throw new RangeError(`speed must be a number between ${SPEED_MIN} and ${SPEED_MAX}`);
    }
    await this.#requireMpv().setProperty('speed', speed);
    this.#speed = speed;
    this.#emitChange();
    return this.getState();
  }

  async setKey(semitones) {
    if (
      typeof semitones !== 'number' ||
      !Number.isFinite(semitones) ||
      semitones < KEY_MIN_SEMITONES ||
      semitones > KEY_MAX_SEMITONES
    ) {
      throw new RangeError(`key must be a number between ${KEY_MIN_SEMITONES} and ${KEY_MAX_SEMITONES} semitones`);
    }
    const pitchScale = semitonesToPitchScale(semitones);
    await this.#requireMpv().setProperty('pitch', pitchScale);
    this.#keySemitones = semitones;
    this.#emitChange();
    return this.getState();
  }

  #requireMpv() {
    if (!this.#mpv) throw new Error('mpv is not connected');
    return this.#mpv;
  }

  #emitChange() {
    this.emit('change', this.getState());
  }
}

module.exports = {
  PlaybackController,
  SPEED_MIN,
  SPEED_MAX,
  KEY_MIN_SEMITONES,
  KEY_MAX_SEMITONES,
  semitonesToPitchScale,
};
