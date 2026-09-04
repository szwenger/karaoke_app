const test = require('node:test');
const assert = require('node:assert/strict');
const { PlaybackController, semitonesToPitchScale } = require('../src/playback');

function fakeMpv() {
  const calls = [];
  return {
    calls,
    setProperty: async (name, value) => {
      calls.push(['setProperty', name, value]);
    },
    sendCommand: async (command) => {
      calls.push(['sendCommand', command]);
    },
  };
}

test('semitonesToPitchScale: 0 is unity, +12 doubles, -12 halves', () => {
  assert.equal(semitonesToPitchScale(0), 1);
  assert.ok(Math.abs(semitonesToPitchScale(12) - 2) < 1e-9);
  assert.ok(Math.abs(semitonesToPitchScale(-12) - 0.5) < 1e-9);
});

test('setSpeed sends the mpv speed property and updates state', async () => {
  const mpv = fakeMpv();
  const playback = new PlaybackController(mpv);
  const events = [];
  playback.on('change', (state) => events.push(state));

  const result = await playback.setSpeed(1.25);

  assert.deepEqual(mpv.calls, [['setProperty', 'speed', 1.25]]);
  assert.deepEqual(result, { speed: 1.25, keySemitones: 0 });
  assert.deepEqual(playback.getState(), { speed: 1.25, keySemitones: 0 });
  assert.deepEqual(events, [{ speed: 1.25, keySemitones: 0 }]);
});

test('setSpeed rejects out-of-range values without touching mpv', async () => {
  const mpv = fakeMpv();
  const playback = new PlaybackController(mpv);
  await assert.rejects(playback.setSpeed(10), RangeError);
  await assert.rejects(playback.setSpeed(0.1), RangeError);
  await assert.rejects(playback.setSpeed(NaN), RangeError);
  assert.deepEqual(mpv.calls, []);
});

test('setKey sends af-command pitch-scale targeted at "all" and updates state', async () => {
  const mpv = fakeMpv();
  const playback = new PlaybackController(mpv);

  await playback.setKey(12);

  assert.equal(mpv.calls.length, 1);
  const [kind, command] = mpv.calls[0];
  assert.equal(kind, 'sendCommand');
  assert.equal(command[0], 'af-command');
  assert.equal(command[1], 'all');
  assert.equal(command[2], 'pitch-scale');
  assert.ok(Math.abs(Number(command[3]) - 2) < 1e-9);
  assert.deepEqual(playback.getState(), { speed: 1, keySemitones: 12 });
});

test('setKey rejects out-of-range values', async () => {
  const mpv = fakeMpv();
  const playback = new PlaybackController(mpv);
  await assert.rejects(playback.setKey(13), RangeError);
  await assert.rejects(playback.setKey(-13), RangeError);
});

test('setSpeed/setKey reject clearly when mpv is not connected', async () => {
  const playback = new PlaybackController(null);
  await assert.rejects(playback.setSpeed(1.1), /not connected/);
  await assert.rejects(playback.setKey(2), /not connected/);
});
