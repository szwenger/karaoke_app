const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { scanMediaFolder, buildSongRecord, parseFilename, SongIndex } = require('../src/songIndex');

test('buildSongRecord sets channel to the nearest containing folder, null when directly in mediaDir root', async () => {
  const probe = async () => null;
  const nested = await buildSongRecord('/media', '/media/Sing King/Queen - Bohemian Rhapsody.mp4', probe);
  assert.equal(nested.channel, 'Sing King');
  const root = await buildSongRecord('/media', '/media/Queen - Bohemian Rhapsody.mp4', probe);
  assert.equal(root.channel, null);
});

test('SongIndex.setSongs attaches duplicateGroupId to near-duplicate songs, null otherwise', () => {
  const index = new SongIndex();
  index.setSongs([
    { id: 'a', title: "Don't Stop Believin'", artist: 'Journey' },
    { id: 'b', title: 'Journey', artist: "Don't Stop Believin" },
    { id: 'c', title: 'Dancing Queen', artist: 'ABBA' },
  ]);
  const [a, b, c] = index.getAll();
  assert.ok(a.duplicateGroupId);
  assert.equal(a.duplicateGroupId, b.duplicateGroupId);
  assert.equal(c.duplicateGroupId, null);
  // getById/search return the same enriched records, not the raw input.
  assert.equal(index.getById('a').duplicateGroupId, a.duplicateGroupId);
});

test('parseFilename splits "Artist - Title" and falls back to the bare name otherwise', () => {
  assert.deepEqual(parseFilename('/media/Queen - Bohemian Rhapsody.mp4'), {
    artist: 'Queen',
    title: 'Bohemian Rhapsody',
  });
  assert.deepEqual(parseFilename('/media/some_random_rip.mkv'), {
    artist: null,
    title: 'some_random_rip',
  });
});

test('parseFilename does not mistake a hyphen inside a name for the separator', () => {
  // Regression: "a-ha" has no spaces around its internal hyphen, so it must
  // not be split there — only the real " - " separator before the title.
  assert.deepEqual(parseFilename('/media/a-ha - Take On Me.m4a'), {
    artist: 'a-ha',
    title: 'Take On Me',
  });
  assert.deepEqual(parseFilename('/media/Blink-182 - Rock Show.mp4'), {
    artist: 'Blink-182',
    title: 'Rock Show',
  });
});

test('parseFilename strips a trailing "(Karaoke...)"/"(Караоке...)" marker', () => {
  // Confirmed on ~97% of a real ~8000-file library sample (Sing King,
  // Kalinka Karaoke) — the dominant real-world pattern, not an edge case.
  assert.deepEqual(parseFilename('/media/Iggy Azalea and Rita Ora - Black Widow (Karaoke Version).mkv'), {
    artist: 'Iggy Azalea and Rita Ora',
    title: 'Black Widow',
  });
  assert.deepEqual(parseFilename('/media/Алексей Глызин - Зимний сад (Караоке).mkv'), {
    artist: 'Алексей Глызин',
    title: 'Зимний сад',
  });
  assert.deepEqual(parseFilename('/media/Some Artist - Some Title [Karaoke].mp4'), {
    artist: 'Some Artist',
    title: 'Some Title',
  });
  // No separator at all: still strips the suffix from the fallback title.
  assert.deepEqual(parseFilename('/media/Военные песни (Караоке).mkv'), {
    artist: null,
    title: 'Военные песни',
  });
  // A parenthetical that isn't a karaoke marker is left alone.
  assert.deepEqual(parseFilename('/media/Artist - Title (Live).mp4'), {
    artist: 'Artist',
    title: 'Title (Live)',
  });
});

test('buildSongRecord prefers filename parsing over probed tags', async () => {
  // Regression: real-world tags are often channel branding ("Musisi
  // Karaoke", "Karaoke.online") rather than the actual artist, so a clean
  // filename split must win over a probed tag, not lose to it.
  const probe = async () => ({ title: 'Wrong - Name (Karaoke Songs)', artist: 'Some Channel', duration: 123.4 });
  const song = await buildSongRecord('/media', '/media/Queen - Bohemian Rhapsody.mp4', probe);
  assert.equal(song.title, 'Bohemian Rhapsody');
  assert.equal(song.artist, 'Queen');
  assert.equal(song.duration, 123.4);
  assert.equal(typeof song.id, 'string');
});

test('buildSongRecord falls back to probed tags only when the filename has no separator', async () => {
  const probe = async () => ({ title: 'Real Title', artist: 'Real Artist', duration: 123.4 });
  const song = await buildSongRecord('/media', '/media/some_random_rip.mkv', probe);
  assert.equal(song.title, 'some_random_rip'); // filenameGuess.title is never empty, so it still wins
  assert.equal(song.artist, 'Real Artist'); // filenameGuess.artist is null here, so probe fills the gap
  assert.equal(song.duration, 123.4);
});

test('buildSongRecord swaps filename artist/title when probed tags confirm the opposite order', async () => {
  // The user's real case: "#2Маши - Босая (Караоке).mkv" happened to already be in the
  // default order, but some providers write "Title - Artist" filenames, e.g. a file named
  // "Bohemian Rhapsody - Queen (Karaoke).mp4" whose (now-reliable) tags say ARTIST=Queen,
  // TITLE=Bohemian Rhapsody — the reverse of the naive filename-order guess.
  const probe = async () => ({ title: 'Bohemian Rhapsody', artist: 'Queen', duration: 123.4 });
  const song = await buildSongRecord('/media', '/media/Bohemian Rhapsody - Queen (Karaoke).mp4', probe);
  assert.equal(song.artist, 'Queen');
  assert.equal(song.title, 'Bohemian Rhapsody');
});

test('buildSongRecord does not swap when probed tags confirm the filename order is already correct', async () => {
  const probe = async () => ({ title: 'Bohemian Rhapsody', artist: 'Queen', duration: 123.4 });
  const song = await buildSongRecord('/media', '/media/Queen - Bohemian Rhapsody.mp4', probe);
  assert.equal(song.artist, 'Queen');
  assert.equal(song.title, 'Bohemian Rhapsody');
});

test('buildSongRecord ignores probed tags that match neither filename order (provider brand-name junk)', async () => {
  const probe = async () => ({ title: 'Wrong - Name (Karaoke Songs)', artist: 'Some Channel', duration: 123.4 });
  const song = await buildSongRecord('/media', '/media/Queen - Bohemian Rhapsody.mp4', probe);
  assert.equal(song.artist, 'Queen');
  assert.equal(song.title, 'Bohemian Rhapsody');
});

test('buildSongRecord falls back to a channel order rule only when probed tags do not settle it', async () => {
  const noTags = async () => null;
  const rules = { 'Musisi Karaoke': { order: 'title-artist' } };
  const swapped = await buildSongRecord('/media', '/media/Musisi Karaoke/Bohemian Rhapsody - Queen.mp4', noTags, rules);
  assert.equal(swapped.artist, 'Queen');
  assert.equal(swapped.title, 'Bohemian Rhapsody');

  // Untouched channel, or no rule configured at all: default order stands.
  const untouched = await buildSongRecord('/media', '/media/Some Other Channel/Bohemian Rhapsody - Queen.mp4', noTags, rules);
  assert.equal(untouched.artist, 'Bohemian Rhapsody');
  assert.equal(untouched.title, 'Queen');

  // A confirmed probed tag still wins over a channel rule that would otherwise disagree.
  const confirmed = async () => ({ artist: 'Bohemian Rhapsody', title: 'Queen' });
  const overridden = await buildSongRecord('/media', '/media/Musisi Karaoke/Bohemian Rhapsody - Queen.mp4', confirmed, rules);
  assert.equal(overridden.artist, 'Bohemian Rhapsody');
  assert.equal(overridden.title, 'Queen');
});

// Real MusisiKaraoke config + filenames (D:\MusisiKaraoke, 2026-09-17).
const MUSISI_RULES = {
  MusisiKaraoke: {
    order: 'title-artist',
    compilationsIncluded: true,
    compilationThresholdMinutes: 15,
    normalizeFullwidth: true,
    splitOutsideBrackets: true,
    ignoreProbedArtist: true,
    stripTrailingNoise: ['HIQH QUALITY', 'Acoustic', 'Backing Track', 'Tik Tok Songs', 'plus Lirik'],
    artistSuffixesToStrip: ['Acoustic Piano', 'Piano'],
    orderExceptions: { 'Peterpan - ': 'artist-title' },
  },
};

async function parseMusisi(filename, probed = { artist: 'Musisi Karaoke', duration: 240 }, rules = MUSISI_RULES) {
  const song = await buildSongRecord('/media', `/media/MusisiKaraoke/${filename}`, async () => probed, rules);
  return song && { artist: song.artist, title: song.title };
}

test('channel parser rules clean up real MusisiKaraoke filenames', async () => {
  const cases = [
    ['Hello - Adele (Karaoke Songs With Lyrics - Higher Key).mkv', 'Adele', 'Hello'],
    ['My Heart Will Go On - Celine Dion (Karaoke Songs With Lyrics - Original Key) HIQH QUALITY.mkv', 'Celine Dion', 'My Heart Will Go On'],
    ['Someone Like You - Adele (Karaoke Songs With Lyrics - Lower Key) Acoustic.mkv', 'Adele', 'Someone Like You'],
    ['Locked Out Of Heaven X Easy On Me - Bruno Mars, Adele (Karaoke Songs With Lyrics) Tik Tok Songs.mkv', 'Bruno Mars, Adele', 'Locked Out Of Heaven X Easy On Me'],
    ['A Thousand Years - Christina Perri Acoustic Piano (Karaoke Songs With Lyrics).mkv', 'Christina Perri', 'A Thousand Years'],
    ['Love Is Gone (Acoustic)- Dylan Matthew, SLANDER (Karaoke Songs With Lyrics - Lower Key).mkv', 'Dylan Matthew, SLANDER', 'Love Is Gone (Acoustic)'],
    ['f＊ck love - XXXTENTACION ft. Trippie Redd (Karaoke Songs With Lyrics - Original Key).mkv', 'XXXTENTACION ft. Trippie Redd', 'f*ck love'],
    ['Peterpan - Di Atas Normal (Karaoke Version) plus Lirik.mkv', 'Peterpan', 'Di Atas Normal'],
    // No real separator: title only, and the brand-name ARTIST tag is ignored.
    ['Not The End Of The World Katy Perry (Karaoke Songs With Lyrics - Original Key).mkv', null, 'Not The End Of The World Katy Perry'],
    ['We Don\'t Talk About Bruno from ＂Encanto＂ (Karaoke Songs With Lyrics - HQ).mkv', null, 'We Don\'t Talk About Bruno from "Encanto"'],
  ];
  for (const [filename, artist, title] of cases) {
    assert.deepEqual(await parseMusisi(filename), { artist, title }, filename);
  }
});

test('channel parser rules turn over-threshold files into compilations, or drop them when excluded', async () => {
  const hour = { artist: 'Musisi Karaoke', duration: 70.5 * 60 };
  assert.deepEqual(await parseMusisi('TOP 5 Adele Songs (Karaoke Songs With Lyrics).mkv', hour), {
    artist: 'Channel: MusisiKaraoke',
    title: 'Compilation: TOP 5 Adele Songs',
  });
  // Real 10.2-minute song stays a song under a 15-minute threshold.
  assert.deepEqual(
    await parseMusisi('All Too Well 10 Minutes Version - Taylor Swift (Karaoke Songs With Lyrics - Original Key).mkv', { duration: 612 }),
    { artist: 'Taylor Swift', title: 'All Too Well 10 Minutes Version' },
  );
  const excluded = { MusisiKaraoke: { ...MUSISI_RULES.MusisiKaraoke, compilationsIncluded: false } };
  assert.equal(await parseMusisi('TOP 5 Adele Songs (Karaoke Songs With Lyrics).mkv', hour, excluded), null);
});

test('buildSongRecord flags compilations with isCompilation, everything else false', async () => {
  const hour = async () => ({ artist: 'Musisi Karaoke', duration: 70.5 * 60 });
  const song = async () => ({ artist: 'Musisi Karaoke', duration: 240 });
  const compilation = await buildSongRecord('/media', '/media/MusisiKaraoke/TOP 5 Adele Songs (Karaoke Songs With Lyrics).mkv', hour, MUSISI_RULES);
  assert.equal(compilation.isCompilation, true);
  const regular = await buildSongRecord('/media', '/media/MusisiKaraoke/Hello - Adele (Karaoke Songs With Lyrics - Higher Key).mkv', song, MUSISI_RULES);
  assert.equal(regular.isCompilation, false);
  const noRules = await buildSongRecord('/media', '/media/Queen - Bohemian Rhapsody.mp4', async () => ({ duration: 240 }));
  assert.equal(noRules.isCompilation, false);
});

test('scanMediaFolder drops files a parser rule excludes', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-songindex-rules-'));
  try {
    await fs.mkdir(path.join(dir, 'MusisiKaraoke'));
    await fs.writeFile(path.join(dir, 'MusisiKaraoke', 'Long Mix.mkv'), '');
    await fs.writeFile(path.join(dir, 'MusisiKaraoke', 'Hello - Adele.mkv'), '');
    const probe = async (filePath) => ({ duration: filePath.includes('Long Mix') ? 3600 : 240 });
    const rules = { MusisiKaraoke: { compilationThresholdMinutes: 15, compilationsIncluded: false } };
    const songs = await scanMediaFolder(dir, { probe, channelParserRules: rules });
    assert.deepEqual(songs.map((s) => s.title), ['Adele']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a folder with only an order rule keeps the exact legacy parse', async () => {
  // The first " - " sits inside the marker; the legacy parser splits there,
  // and an order-only folder (migrated channelFilenameOrder) must not change.
  const filename = 'Not The End Of The World Katy Perry (Karaoke Songs With Lyrics - Original Key).mkv';
  const orderOnly = { MusisiKaraoke: { order: 'artist-title' } };
  const song = await buildSongRecord('/media', `/media/MusisiKaraoke/${filename}`, async () => null, orderOnly);
  assert.deepEqual({ artist: song.artist, title: song.title }, parseFilename(filename));
});

test('buildSongRecord falls back to filename parsing when probing yields nothing', async () => {
  const probe = async () => null;
  const song = await buildSongRecord('/media', '/media/Queen - Bohemian Rhapsody.mp4', probe);
  assert.equal(song.title, 'Bohemian Rhapsody');
  assert.equal(song.artist, 'Queen');
  assert.equal(song.duration, null);
});

test('buildSongRecord carries thumbnailStreamIndex/hasThumbnail through from the probe', async () => {
  const withThumb = async () => ({ title: null, artist: null, duration: null, thumbnailStreamIndex: 2 });
  const song = await buildSongRecord('/media', '/media/Queen - Bohemian Rhapsody.mp4', withThumb);
  assert.equal(song.hasThumbnail, true);
  assert.equal(song.thumbnailStreamIndex, 2);

  const withoutThumb = async () => ({ title: null, artist: null, duration: null, thumbnailStreamIndex: null });
  const song2 = await buildSongRecord('/media', '/media/Queen - Bohemian Rhapsody.mp4', withoutThumb);
  assert.equal(song2.hasThumbnail, false);
  assert.equal(song2.thumbnailStreamIndex, null);

  // A probe that never resolves the field at all (e.g. probing failed
  // entirely, or an old cached entry from before this field existed).
  const noProbeResult = async () => null;
  const song3 = await buildSongRecord('/media', '/media/Queen - Bohemian Rhapsody.mp4', noProbeResult);
  assert.equal(song3.hasThumbnail, false);
  assert.equal(song3.thumbnailStreamIndex, null);
});

test('buildSongRecord: hasThumbnail is also true from a video stream with no cover art (fallback thumbnail)', async () => {
  const videoOnly = async () => ({ title: null, artist: null, duration: null, thumbnailStreamIndex: null, videoStreamIndex: 0 });
  const song = await buildSongRecord('/media', '/media/Queen - Bohemian Rhapsody.mp4', videoOnly);
  assert.equal(song.hasThumbnail, true);
  assert.equal(song.thumbnailStreamIndex, null);
  assert.equal(song.videoStreamIndex, 0);

  // Audio-only (.m4a), no cover, no video stream: no thumbnail at all.
  const audioOnly = async () => ({ title: null, artist: null, duration: null, thumbnailStreamIndex: null, videoStreamIndex: null });
  const song2 = await buildSongRecord('/media', '/media/Song.m4a', audioOnly);
  assert.equal(song2.hasThumbnail, false);
  assert.equal(song2.videoStreamIndex, null);
});

test('buildSongRecord carries the raw probed metadata tags through unfiltered, defaulting to {}', async () => {
  const withTags = async () => ({ title: null, artist: null, duration: null, metadata: { album: 'A Night at the Opera', genre: 'Rock', date: '1975' } });
  const song = await buildSongRecord('/media', '/media/Queen - Bohemian Rhapsody.mp4', withTags);
  assert.deepEqual(song.metadata, { album: 'A Night at the Opera', genre: 'Rock', date: '1975' });

  const noProbeResult = async () => null;
  const song2 = await buildSongRecord('/media', '/media/Queen - Bohemian Rhapsody.mp4', noProbeResult);
  assert.deepEqual(song2.metadata, {});
});

test('buildSongRecord ids are stable for the same relative path and stable across mediaDir moves', async () => {
  const probe = async () => null;
  const a = await buildSongRecord('/media', '/media/sub/Song.mp4', probe);
  const b = await buildSongRecord('/other/root', '/other/root/sub/Song.mp4', probe);
  assert.equal(a.id, b.id);
});

test('scanMediaFolder walks nested directories and only picks up supported extensions', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-songindex-'));
  try {
    await fs.mkdir(path.join(dir, 'Artist A'), { recursive: true });
    await fs.writeFile(path.join(dir, 'Artist A', 'Song One.mp4'), '');
    await fs.writeFile(path.join(dir, 'Song Two.mkv'), '');
    await fs.writeFile(path.join(dir, 'Song Three.m4a'), '');
    await fs.writeFile(path.join(dir, 'not-a-song.txt'), '');
    await fs.writeFile(path.join(dir, 'cover.jpg'), '');

    const probe = async () => null;
    const songs = await scanMediaFolder(dir, { probe });

    assert.equal(songs.length, 3);
    const titles = songs.map((s) => s.title).sort();
    assert.deepEqual(titles, ['Song One', 'Song Three', 'Song Two']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('scanMediaFolder probes files concurrently, not one at a time', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-songindex-concurrency-'));
  try {
    const fileCount = 12;
    for (let i = 0; i < fileCount; i++) {
      await fs.writeFile(path.join(dir, `Song ${i}.mp4`), '');
    }

    const delayMs = 30;
    let maxConcurrent = 0;
    let current = 0;
    const probe = async () => {
      current++;
      maxConcurrent = Math.max(maxConcurrent, current);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      current--;
      return null;
    };

    const start = Date.now();
    const songs = await scanMediaFolder(dir, { probe, concurrency: 4 });
    const elapsed = Date.now() - start;

    assert.equal(songs.length, fileCount);
    // Sequential would take fileCount * delayMs (~360ms); concurrency 4
    // should take roughly fileCount/4 * delayMs (~90ms). Assert well below
    // the sequential bound rather than pinning an exact figure, to avoid
    // flaking on a loaded machine.
    assert.ok(elapsed < fileCount * delayMs * 0.75, `expected concurrent run to be faster, took ${elapsed}ms`);
    assert.ok(maxConcurrent > 1, 'expected more than one probe in flight at once');
    assert.ok(maxConcurrent <= 4, `expected concurrency to be capped at 4, saw ${maxConcurrent}`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('mapWithConcurrency stops starting new items once isCancelled() returns true, without throwing', async () => {
  const { mapWithConcurrency } = require('../src/songIndex');
  let started = 0;
  const items = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const isCancelled = () => started >= 3;
  const results = await mapWithConcurrency(
    items,
    1, // concurrency 1 keeps this deterministic
    async (item) => {
      started++;
      return item * 2;
    },
    undefined,
    isCancelled,
  );
  assert.equal(started, 3);
  assert.equal(results.filter((r) => r !== undefined).length, 3);
});

test('scanMediaFolder reports progress via onProgress as files complete', async () => {
  // Regression: a real multi-minute scan produced zero console output until
  // it finished, which is indistinguishable from a hang (see plan.md Phase
  // 5). onProgress is what server.js hooks to log a heartbeat during that.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-songindex-progress-'));
  try {
    const fileCount = 5;
    for (let i = 0; i < fileCount; i++) {
      await fs.writeFile(path.join(dir, `Song ${i}.mp4`), '');
    }

    const calls = [];
    await scanMediaFolder(dir, { probe: async () => null, concurrency: 2, onProgress: (done, total) => calls.push([done, total]) });

    assert.equal(calls.length, fileCount);
    assert.deepEqual(
      calls.map((c) => c[0]).sort((a, b) => a - b),
      [1, 2, 3, 4, 5],
    );
    assert.ok(calls.every(([, total]) => total === fileCount));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('scanMediaFolder calls onFilesFound once with the total, before any probing', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-songindex-filesfound-'));
  try {
    await fs.writeFile(path.join(dir, 'A.mp4'), '');
    await fs.writeFile(path.join(dir, 'B.mp4'), '');

    const events = [];
    let probeCallsBeforeFilesFound = 0;
    const probe = async () => {
      events.push('probe');
      return null;
    };

    await scanMediaFolder(dir, {
      probe,
      onFilesFound: (count) => {
        events.push(`filesFound:${count}`);
        probeCallsBeforeFilesFound = events.filter((e) => e === 'probe').length;
      },
    });

    assert.equal(events[0], 'filesFound:2');
    assert.equal(probeCallsBeforeFilesFound, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('scanMediaFolder uses the cache to skip re-probing unchanged files across scans', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-songindex-cache-'));
  try {
    await fs.writeFile(path.join(dir, 'Artist - Title.mp4'), '');

    let probeCalls = 0;
    const probe = async () => {
      probeCalls++;
      return { title: 'Probed Title', artist: 'Probed Artist', duration: 42 };
    };

    const cache = {};
    const first = await scanMediaFolder(dir, { probe, cache });
    assert.equal(probeCalls, 1);
    assert.equal(first[0].duration, 42);

    const second = await scanMediaFolder(dir, { probe, cache });
    assert.equal(probeCalls, 1, 'second scan should hit the cache, not probe again');
    assert.equal(second[0].duration, 42);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('SongIndex.search returns everything for an empty query and fuzzy-matches otherwise', () => {
  const index = new SongIndex([
    { id: '1', title: 'Bohemian Rhapsody', artist: 'Queen' },
    { id: '2', title: 'Take On Me', artist: 'a-ha' },
    { id: '3', title: 'Africa', artist: 'Toto' },
  ]);

  assert.equal(index.search('').length, 3);
  assert.equal(index.search('   ').length, 3);

  const results = index.search('bohemian');
  assert.equal(results.length, 1);
  assert.equal(results[0].id, '1');

  // fuzzy: tolerates a typo
  const typoResults = index.search('rapsody');
  assert.ok(typoResults.some((s) => s.id === '1'));
});

test('SongIndex.getById and getAll', () => {
  const index = new SongIndex([{ id: 'abc', title: 'X' }]);
  assert.equal(index.getById('abc').title, 'X');
  assert.equal(index.getById('missing'), null);
  assert.equal(index.getAll().length, 1);
});

test('SongIndex.setSongs() fully replaces the index, immediately reflected by search() and getById()', () => {
  // Formalizes the live-update behavior the YouTube download fallback relies
  // on (see src/server.js's POST /api/youtube/download): setSongs() must
  // rebuild both the plain array and the Fuse instance, not just one of them,
  // or a newly added song would be findable via getById() but not search().
  const index = new SongIndex([{ id: '1', title: 'Bohemian Rhapsody', artist: 'Queen' }]);
  assert.equal(index.search('bohemian').length, 1);

  index.setSongs([
    { id: '1', title: 'Bohemian Rhapsody', artist: 'Queen' },
    { id: '2', title: 'Take on Me', artist: 'a-ha' },
  ]);

  assert.equal(index.getAll().length, 2);
  assert.equal(index.getById('2').title, 'Take on Me');
  const results = index.search('take on me');
  assert.ok(results.some((s) => s.id === '2'));

  // A song removed via setSongs() is no longer findable either way.
  index.setSongs([{ id: '2', title: 'Take on Me', artist: 'a-ha' }]);
  assert.equal(index.getById('1'), null);
  assert.equal(index.search('bohemian').length, 0);
});

test('SongIndex.search matches a Cyrillic artist/title via Latin transliteration by default', () => {
  const index = new SongIndex([{ id: '1', title: 'Я не робот', artist: 'Лазарев' }]);
  assert.ok(index.search('Lazarev').some((s) => s.id === '1'));
});

test('SongIndex.search(query, false) skips transliteration matching', () => {
  const index = new SongIndex([{ id: '1', title: 'Я не робот', artist: 'Лазарев' }]);
  assert.equal(index.search('Lazarev', false).length, 0);
});

test('search finds words spread over artist and title, in any order and without accents', () => {
  const index = new SongIndex([
    { id: 'a', title: 'Wonderwall', artist: 'Oasis' },
    { id: 'b', title: 'Halo', artist: 'Beyoncé' },
  ]);
  assert.equal(index.search('oasis wonderwall')[0].id, 'a');
  assert.equal(index.search('wonderwall oasis')[0].id, 'a');
  assert.equal(index.search('beyonce halo')[0].id, 'b');
});
