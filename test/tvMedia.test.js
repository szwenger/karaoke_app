const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { TvMedia, parseFormats } = require('../src/tvMedia');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karaoke-tv-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Stands in for ffmpeg: writes `bytes` to the output file, or waits until aborted.
function fakeFfmpeg({ bytes = 100, hang = false } = {}) {
  const calls = [];
  const run = (cmd, args, { signal } = {}) => new Promise((resolve, reject) => {
    calls.push(args);
    signal?.addEventListener('abort', () => reject(new Error('aborted')));
    fs.writeFileSync(args.at(-1), Buffer.alloc(bytes));
    if (!hang) resolve('');
  });
  return { run, calls };
}

function song(dir, name) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, name);
  return file;
}

test('parseFormats names the tracks the way Android does and ignores a cover picture', () => {
  const formats = parseFormats(JSON.stringify({ streams: [
    { codec_type: 'video', codec_name: 'mjpeg', disposition: { attached_pic: 1 } },
    { codec_type: 'video', codec_name: 'h264', profile: 'High 10', width: 1920, height: 1080, avg_frame_rate: '60000/1001' },
    { codec_type: 'audio', codec_name: 'flac', channels: 2, sample_rate: '44100' },
  ] }));
  assert.deepEqual(formats, {
    video: { mime: 'video/avc', width: 1920, height: 1080, fps: 60, profile: 16 },
    audio: { mime: 'audio/flac', channels: 2, rate: 44100 },
  });
  assert.throws(() => parseFormats('{"streams":[]}'));
});

test('a song that fits is sent as it is, and only the track that does not fit is converted', async (t) => {
  const dir = tempDir(t);
  const { run, calls } = fakeFfmpeg();
  const media = new TvMedia({ dir: path.join(dir, 'cache'), run });
  const file = song(dir, 'a.mkv');
  assert.equal(await media.prepare(file, {}), file);
  assert.equal(calls.length, 0);

  const out = await media.prepare(file, { convertAudio: true });
  assert.ok(fs.existsSync(out));
  assert.equal(calls[0][calls[0].indexOf('-c:v') + 1], 'copy');
  assert.equal(calls[0][calls[0].indexOf('-c:a') + 1], 'aac');
  assert.equal(await media.prepare(file, { convertAudio: true }), out);
  assert.equal(calls.length, 1, 'the second time comes from the cache');
});

test('two requests for the same conversion share it', async (t) => {
  const dir = tempDir(t);
  const { run, calls } = fakeFfmpeg();
  const media = new TvMedia({ dir: path.join(dir, 'cache'), run });
  const file = song(dir, 'a.mkv');
  const [a, b] = await Promise.all([media.prepare(file, { convertVideo: true }), media.prepare(file, { convertVideo: true })]);
  assert.equal(a, b);
  assert.equal(calls.length, 1);
});

test('a conversion nobody waits for any more is stopped and leaves no file behind', async (t) => {
  const dir = tempDir(t);
  const cache = path.join(dir, 'cache');
  const media = new TvMedia({ dir: cache, run: fakeFfmpeg({ hang: true }).run });
  const file = song(dir, 'a.mkv');
  media.setWanted([file]);
  const job = media.prepare(file, { convertVideo: true });
  const rejected = assert.rejects(job);
  while (fs.readdirSync(cache).length === 0) await new Promise((r) => setTimeout(r, 5));
  media.setWanted([]);
  await rejected;
  assert.deepEqual(fs.readdirSync(cache), []);
});

test('over the size limit, the copies used longest ago go first, but never one still wanted', async (t) => {
  const dir = tempDir(t);
  const media = new TvMedia({ dir: path.join(dir, 'cache'), maxBytes: 250, run: fakeFfmpeg({ bytes: 100 }).run });
  const files = ['a.mkv', 'b.mkv', 'c.mkv'].map((name) => song(dir, name));
  media.setWanted([files[0]]);
  const outs = [];
  for (const [i, file] of files.entries()) {
    outs.push(await media.prepare(file, { convertAudio: true }));
    if (i < 2) fs.utimesSync(outs[i], i + 1, i + 1);
  }
  assert.deepEqual(outs.map((f) => fs.existsSync(f)), [true, false, true]);
});

test('leftovers of a crashed conversion are deleted at start', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'x.mkv.1.part'), 'x');
  new TvMedia({ dir });
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('with the real ffmpeg, a FLAC and an oversized video become AAC and H.264', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'song.mkv');
  try {
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=2560x1440:rate=10:duration=1', '-f', 'lavfi', '-i', 'sine=duration=1', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'flac', file]);
  } catch (err) {
    t.skip(`this ffmpeg can't make the test song (${err.message})`);
    return;
  }
  const media = new TvMedia({ dir: path.join(dir, 'cache') });
  const before = await media.formats(file);
  assert.equal(before.audio.mime, 'audio/flac');
  assert.equal(before.video.width, 2560);
  const after = await media.formats(await media.prepare(file, { convertVideo: true, convertAudio: true }));
  assert.equal(after.audio.mime, 'audio/mp4a-latm');
  assert.equal(after.video.mime, 'video/avc');
  assert.equal(after.video.width, 1920);
});
