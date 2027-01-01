const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {
  DOWNLOADS_DIRNAME,
  getDownloadsDir,
  checkYtDlpAvailable,
  searchYoutube,
  parseSearchLine,
  sanitizeFilenameComponent,
  stripYoutubeNoiseSuffix,
  downloadYoutubeVideo,
  applyMetadataTags,
} = require('../src/youtube');

test('getDownloadsDir joins mediaDir with the fixed downloads dirname', () => {
  assert.equal(getDownloadsDir('/media'), path.join('/media', DOWNLOADS_DIRNAME));
});

test('checkYtDlpAvailable resolves true/false based on execFile succeeding or erroring, never throws', async () => {
  assert.equal(await checkYtDlpAvailable({ execFileImpl: (bin, args, opts, cb) => cb(null) }), true);
  assert.equal(await checkYtDlpAvailable({ execFileImpl: (bin, args, opts, cb) => cb(new Error('not found')) }), false);
});

test('parseSearchLine extracts the expected fields, preferring channel over uploader and the last (largest) thumbnail', () => {
  assert.deepEqual(
    parseSearchLine(JSON.stringify({
      id: 'abc123',
      title: 'Take on Me',
      channel: 'a-ha',
      duration: 225,
      thumbnails: [{ url: 'small.jpg' }, { url: 'large.jpg' }],
    })),
    { videoId: 'abc123', title: 'Take on Me', channel: 'a-ha', duration: 225, thumbnailUrl: 'large.jpg' },
  );
});

test('parseSearchLine falls back to uploader, id, and null thumbnail when fields are missing', () => {
  assert.deepEqual(
    parseSearchLine(JSON.stringify({ id: 'xyz', uploader: 'Some Channel' })),
    { videoId: 'xyz', title: 'xyz', channel: 'Some Channel', duration: null, thumbnailUrl: null },
  );
});

test('parseSearchLine returns null for invalid JSON or an entry with no id', () => {
  assert.equal(parseSearchLine('not json'), null);
  assert.equal(parseSearchLine(JSON.stringify({ title: 'no id here' })), null);
});

test('searchYoutube resolves [] for an empty query without shelling out', async () => {
  let called = false;
  const execFileImpl = () => { called = true; };
  assert.deepEqual(await searchYoutube('', { execFileImpl }), []);
  assert.deepEqual(await searchYoutube('   ', { execFileImpl }), []);
  assert.equal(called, false);
});

test('searchYoutube parses multi-line JSON output into an array of results', async () => {
  const lines = [
    JSON.stringify({ id: '1', title: 'Song One', channel: 'Chan', duration: 100, thumbnails: [{ url: 'a.jpg' }] }),
    JSON.stringify({ id: '2', title: 'Song Two', channel: 'Chan2', duration: 200, thumbnails: [{ url: 'b.jpg' }] }),
  ].join('\n');
  const execFileImpl = (bin, args, opts, cb) => cb(null, lines);
  const results = await searchYoutube('a query', { execFileImpl });
  assert.equal(results.length, 2);
  assert.equal(results[0].videoId, '1');
  assert.equal(results[1].videoId, '2');
});

test('searchYoutube resolves [] on execFile error or missing stdout, never throws', async () => {
  assert.deepEqual(await searchYoutube('q', { execFileImpl: (bin, args, opts, cb) => cb(new Error('boom')) }), []);
  assert.deepEqual(await searchYoutube('q', { execFileImpl: (bin, args, opts, cb) => cb(null, '') }), []);
});

test('sanitizeFilenameComponent strips filesystem-hostile characters and collapses whitespace', () => {
  assert.equal(sanitizeFilenameComponent('  A/B: C*D?  '), 'AB CD');
  assert.equal(sanitizeFilenameComponent('a-ha'), 'a-ha');
  assert.equal(sanitizeFilenameComponent('Multiple   Spaces'), 'Multiple Spaces');
});

test('downloadYoutubeVideo resolves { ok, reason } based on execFile succeeding or erroring, never throws', async () => {
  assert.deepEqual(
    await downloadYoutubeVideo('vid123', '/out.mp4', { execFileImpl: (bin, args, opts, cb) => cb(null) }),
    { ok: true, reason: null },
  );
  const failed = await downloadYoutubeVideo('vid123', '/out.mp4', { execFileImpl: (bin, args, opts, cb) => cb(new Error('fail')) });
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, 'fail'); // no stderr given here — falls back to err.message
});

test('downloadYoutubeVideo surfaces yt-dlp\'s stderr as the failure reason when given', async () => {
  const failed = await downloadYoutubeVideo('vid123', '/out.mp4', {
    execFileImpl: (bin, args, opts, cb) => cb(new Error('fail'), '', 'first line\nERROR: Sign in to confirm you are not a bot\n'),
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, 'ERROR: Sign in to confirm you are not a bot');
});

test('downloadYoutubeVideo resolves { ok: false, reason: null } on a canceled (aborted) download', async () => {
  const controller = new AbortController();
  controller.abort();
  const result = await downloadYoutubeVideo('vid123', '/out.mp4', {
    execFileImpl: (bin, args, opts, cb) => cb(new Error('aborted')),
    signal: controller.signal,
  });
  assert.deepEqual(result, { ok: false, reason: null });
});

test('downloadYoutubeVideo calls yt-dlp with the videoId watch URL and out path', async () => {
  let capturedArgs;
  const execFileImpl = (bin, args, opts, cb) => {
    capturedArgs = args;
    cb(null);
  };
  await downloadYoutubeVideo('vid123', '/out.mp4', { execFileImpl });
  assert.ok(capturedArgs.includes('https://www.youtube.com/watch?v=vid123'));
  assert.ok(capturedArgs.includes('/out.mp4'));
});

test('applyMetadataTags resolves false without shelling out when there are no non-null tags', async () => {
  let called = false;
  const execFileImpl = () => { called = true; };
  assert.equal(await applyMetadataTags('/song.mp4', null, { execFileImpl }), false);
  assert.equal(await applyMetadataTags('/song.mp4', { artist: null, title: null }, { execFileImpl }), false);
  assert.equal(called, false);
});

test('applyMetadataTags resolves false when ffmpeg fails, without touching the original file', async () => {
  const execFileImpl = (bin, args, opts, cb) => cb(new Error('ffmpeg failed'));
  assert.equal(await applyMetadataTags('/song.mp4', { artist: 'a-ha' }, { execFileImpl }), false);
});

test('applyMetadataTags shells out even with no tags when a coverImagePath is given', async () => {
  let capturedArgs;
  const execFileImpl = (bin, args, opts, cb) => {
    capturedArgs = args;
    cb(null);
  };
  await applyMetadataTags('/song.mp4', null, { execFileImpl, coverImagePath: '/cover.jpg' });
  assert.ok(capturedArgs.includes('/cover.jpg'));
  assert.ok(capturedArgs.includes('attached_pic'));
});

test('applyMetadataTags maps the cover image as an attached-pic mjpeg stream alongside the original streams', async () => {
  let capturedArgs;
  const execFileImpl = (bin, args, opts, cb) => {
    capturedArgs = args;
    cb(null);
  };
  await applyMetadataTags('/song.mp4', { artist: 'Akon' }, { execFileImpl, coverImagePath: '/cover.jpg' });
  const joined = capturedArgs.join(' ');
  assert.ok(joined.includes('-i /song.mp4 -i /cover.jpg -map 0 -map 1 -c copy -c:v:1 mjpeg -disposition:v:1 attached_pic'));
  assert.ok(joined.includes('-metadata artist=Akon'));
});

test('stripYoutubeNoiseSuffix strips "(Official Audio)"-style markers, repeatedly if stacked, and leaves clean titles alone', () => {
  assert.equal(stripYoutubeNoiseSuffix('You Owe Me'), 'You Owe Me');
  assert.equal(stripYoutubeNoiseSuffix('Malcolm Todd (Official Audio)'), 'Malcolm Todd');
  assert.equal(stripYoutubeNoiseSuffix('Some Song [Official Video] (Lyrics)'), 'Some Song');
});

test('stripYoutubeNoiseSuffix strips a noise bracket even when it is not the last thing in the string', () => {
  // Real case found live: a real YouTube search result title with trailing
  // plain text (a "ft." credit) after the noise bracket.
  assert.equal(
    stripYoutubeNoiseSuffix('Umbrella (Orange Version) (Official Music Video) ft. JAŸ-Z'),
    'Umbrella (Orange Version) ft. JAŸ-Z',
  );
});

test('cancelling a download leaves other songs that start with the same name alone', async () => {
  const { cleanupPartialDownload } = require('../src/youtube');
  const os = require('node:os');
  const fsp = require('node:fs/promises');
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'karaoke-yt-cleanup-'));
  try {
    const keep = ['Artist - Hello World.mp4', 'Artist - Hello (Live).mp4'];
    for (const name of [...keep, 'Artist - Hello.mp4', 'Artist - Hello.f137.mp4.part', 'Artist - Hello.temp.mp4']) await fsp.writeFile(path.join(dir, name), '');
    await cleanupPartialDownload(dir, 'Artist - Hello');
    assert.deepEqual((await fsp.readdir(dir)).sort(), keep.sort());
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('downloadFailureKind sorts yt-dlp errors', () => {
  const { downloadFailureKind } = require('../src/youtube');
  assert.equal(downloadFailureKind("ERROR: Sign in to confirm you're not a bot"), 'blocked');
  assert.equal(downloadFailureKind('ERROR: Sign in to confirm your age'), 'age');
  assert.equal(downloadFailureKind('ERROR: Video unavailable'), 'unavailable');
  assert.equal(downloadFailureKind('<urlopen error [Errno 11001] getaddrinfo failed>'), 'offline');
  assert.equal(downloadFailureKind('spawn yt-dlp ENOENT'), 'missing');
  assert.equal(downloadFailureKind(null), 'other');
});
