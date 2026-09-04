const { EventEmitter } = require('node:events');

const SPEED_MIN = 0.5;
const SPEED_MAX = 2.0;
const KEY_MIN_SEMITONES = -12;
const KEY_MAX_SEMITONES = 12;

function semitonesToPitchScale(semitones) {
  return 2 ** (semitones / 12);
}

// Confirmed empirically against a real mpv+rubberband instance (see plan.md
// Phase 3): "speed" is mpv's standard property (tempo change; pitch stays
// constant automatically because mpv's audio-pitch-correction, on by
// default, uses the already-loaded rubberband filter for it). Independent
// key/pitch change has no top-level property — it's
// `af-command all pitch-scale <value>`, where "all" is required as the
// target (the filter's own name, e.g. "rubberband", is not a valid label
// unless explicitly assigned with `--af=@label:rubberband`).
//
// mpv has no reliable getter for the filter's current pitch-scale (the `af`
// property's `params` doesn't reflect runtime af-command changes), so this
// class is the source of truth for "what was last set", not mpv.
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
    await this.#requireMpv().sendCommand(['af-command', 'all', 'pitch-scale', String(pitchScale)]);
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
