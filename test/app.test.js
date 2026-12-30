const test = require('node:test');
const assert = require('node:assert/strict');
// public/app.js detects `typeof document === 'undefined'` and exports its
// pure helpers via module.exports in that case (no DOM/browser needed) —
// this is the one part of the frontend testable without a real browser.
const {
  escapeHtml,
  formatSpeed,
  formatKey,
  formatIntermission,
  songLabel,
  parseModeState,
  buildCustomizedSnapshot,
  filterKnownSettingsKeys,
  normalizeForMatch,
  findMatchingSong,
  collapseDuplicatesForDisplay,
  filterSongsForDisplay,
  deriveFileDisplayName,
  artistLabel,
  filterArtists,
  rememberSongsById,
  buildProgressSteps,
  createLatestOnly,
} = require('../public/app.js');

test('createLatestOnly drops an older answer, whichever arrives first', async () => {
  for (const oldFirst of [true, false]) {
    const requests = createLatestOnly();
    const answers = {};
    const ask = (name) => requests.run(() => new Promise((resolve) => { answers[name] = () => resolve(name); }));
    const old = ask('alphabetical');
    const recent = ask('recent');
    answers[oldFirst ? 'alphabetical' : 'recent']();
    await (oldFirst ? old : recent);
    assert.equal(requests.isLoading(), oldFirst); // the newest is still on its way
    answers[oldFirst ? 'recent' : 'alphabetical']();
    assert.equal(await old, null);
    assert.deepEqual(await recent, { value: 'recent' });
    assert.equal(requests.isLoading(), false);
  }
});

test('createLatestOnly reports only the newest failure and forgets cancelled requests', async () => {
  const requests = createLatestOnly();
  const old = requests.run(async () => { throw new Error('old'); });
  const newest = requests.run(async () => { throw new Error('newest'); });
  assert.equal(await old, null);
  await assert.rejects(newest, /newest/);
  assert.equal(requests.isLoading(), false);
  const cancelled = requests.run(async () => 'x');
  requests.cancel();
  assert.equal(requests.isLoading(), false);
  assert.equal(await cancelled, null);
});

test('escapeHtml neutralizes HTML-significant characters', () => {
  assert.equal(escapeHtml(`<script>alert("hi")</script>`), '&lt;script&gt;alert(&quot;hi&quot;)&lt;/script&gt;');
  assert.equal(escapeHtml("O'Brien & Sons"), 'O&#39;Brien &amp; Sons');
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(undefined), '');
});

test('escapeHtml leaves real-world unicode song titles untouched', () => {
  assert.equal(escapeHtml('Алексей Глызин - Зимний сад'), 'Алексей Глызин - Зимний сад');
  assert.equal(escapeHtml('1 HOUR KARAOKE SONGS 🎤'), '1 HOUR KARAOKE SONGS 🎤');
});

test('formatSpeed renders a fixed 2-decimal multiplier', () => {
  assert.equal(formatSpeed(1), '1.00x');
  assert.equal(formatSpeed(1.5), '1.50x');
  assert.equal(formatSpeed(0.5), '0.50x');
});

test('formatKey signs positive values, leaves negative/zero as-is', () => {
  assert.equal(formatKey(0), '0');
  assert.equal(formatKey(3), '+3');
  assert.equal(formatKey(-3), '-3');
});

test('formatIntermission spells out the non-stop case at 0, otherwise a plain seconds label', () => {
  assert.equal(formatIntermission(0), 'Non-stop');
  assert.equal(formatIntermission(0, 'Durchgehend'), 'Durchgehend', 'accepts a translated label rather than hardcoding English');
  assert.equal(formatIntermission(5), '5s');
  assert.equal(formatIntermission(30), '30s');
});

test('songLabel combines artist and title, or falls back to title alone', () => {
  assert.equal(songLabel({ title: 'Take On Me', artist: 'a-ha' }), 'a-ha — Take On Me');
  assert.equal(songLabel({ title: 'Some Compilation', artist: null }), 'Some Compilation');
});

test('parseModeState: missing/empty localStorage value resolves to "nothing chosen yet"', () => {
  assert.deepEqual(parseModeState(null), { selectedModeId: null, customizedSettings: null });
  assert.deepEqual(parseModeState(''), { selectedModeId: null, customizedSettings: null });
});

test('parseModeState: corrupted/invalid JSON never throws, falls back safely', () => {
  assert.deepEqual(parseModeState('not json'), { selectedModeId: null, customizedSettings: null });
  assert.deepEqual(parseModeState('42'), { selectedModeId: null, customizedSettings: null });
  assert.deepEqual(parseModeState('null'), { selectedModeId: null, customizedSettings: null });
  assert.deepEqual(parseModeState('{"selectedModeId": 5, "customizedSettings": "nope"}'), {
    selectedModeId: null,
    customizedSettings: null,
  });
});

test('parseModeState: round-trips a real, valid persisted blob', () => {
  const raw = JSON.stringify({ selectedModeId: 'customized', customizedSettings: { autoAdvance: false } });
  assert.deepEqual(parseModeState(raw), { selectedModeId: 'customized', customizedSettings: { autoAdvance: false } });
});

test('buildCustomizedSnapshot strips showModeSelector (a meta flag, not a mode-relevant setting)', () => {
  const snapshot = buildCustomizedSnapshot({ autoAdvance: true, showModeSelector: true, intermissionSeconds: 5 });
  assert.deepEqual(snapshot, { autoAdvance: true, intermissionSeconds: 5 });
});

test('filterKnownSettingsKeys drops keys the running server no longer recognizes', () => {
  const filtered = filterKnownSettingsKeys(
    { autoAdvance: false, retiredSetting: true },
    ['autoAdvance', 'intermissionSeconds'],
  );
  assert.deepEqual(filtered, { autoAdvance: false });
});

test('filterKnownSettingsKeys handles a missing/null snapshot safely', () => {
  assert.deepEqual(filterKnownSettingsKeys(null, ['autoAdvance']), {});
});

test('normalizeForMatch ignores case, punctuation, and diacritics', () => {
  assert.equal(normalizeForMatch('Mr. Brightside!'), 'mr brightside');
  assert.equal(normalizeForMatch('Café del Mar'), 'cafe del mar');
  assert.equal(normalizeForMatch(null), '');
});

test('findMatchingSong requires both artist and title to match after normalizing', () => {
  const songs = [
    { id: 'a', artist: 'The Killers', title: 'Mr. Brightside' },
    { id: 'b', artist: 'The Killers', title: 'Somebody Told Me' },
  ];
  assert.equal(findMatchingSong(songs, 'the killers', 'MR BRIGHTSIDE')?.id, 'a');
  assert.equal(findMatchingSong(songs, 'The Killers', 'Mr. Brightside (Acoustic)'), null);
  assert.equal(findMatchingSong(songs, 'Someone Else', 'Mr. Brightside'), null);
  assert.equal(findMatchingSong([], 'The Killers', 'Mr. Brightside'), null);
});

test('collapseDuplicatesForDisplay keeps one representative per duplicate group, in order, and is a no-op when disabled', () => {
  const songs = [
    { id: 'a', duplicateGroupId: 'dup-0' },
    { id: 'b', duplicateGroupId: null },
    { id: 'c', duplicateGroupId: 'dup-0' },
    { id: 'd', duplicateGroupId: 'dup-1' },
  ];
  assert.deepEqual(collapseDuplicatesForDisplay(songs, true).map((s) => s.id), ['a', 'b', 'd']);
  assert.deepEqual(collapseDuplicatesForDisplay(songs, false).map((s) => s.id), ['a', 'b', 'c', 'd']);
});

test('rememberSongsById merges each call\'s songs into the same id->song map, across repeated calls from different sources', () => {
  const map = new Map();
  rememberSongsById(map, [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }]);
  rememberSongsById(map, [{ id: 'c', title: 'C' }]);
  assert.equal(map.size, 3);
  assert.equal(map.get('a').title, 'A');
  assert.equal(map.get('b').title, 'B');
  assert.equal(map.get('c').title, 'C');
});

test('filterSongsForDisplay drops hidden channels and/or compilations, and is a no-op when neither filter is active', () => {
  const songs = [
    { id: 'a', channel: 'ChannelA', isCompilation: false },
    { id: 'b', channel: 'ChannelB', isCompilation: true },
    { id: 'c', channel: null, isCompilation: false },
    { id: 'd', channel: 'ChannelA', isCompilation: true },
  ];
  assert.deepEqual(
    filterSongsForDisplay(songs, { hiddenChannels: [], hideCompilations: false }).map((s) => s.id),
    ['a', 'b', 'c', 'd'],
  );
  assert.deepEqual(
    filterSongsForDisplay(songs, { hiddenChannels: ['ChannelA'], hideCompilations: false }).map((s) => s.id),
    ['b', 'c'],
  );
  assert.deepEqual(
    filterSongsForDisplay(songs, { hiddenChannels: [], hideCompilations: true }).map((s) => s.id),
    ['a', 'c'],
  );
  assert.deepEqual(
    filterSongsForDisplay(songs, { hiddenChannels: ['ChannelA'], hideCompilations: true }).map((s) => s.id),
    ['c'],
  );
});

test('filterSongsForDisplay hides every downloaded song under one umbrella toggle, bypassing per-channel hiddenChannels for them', () => {
  const songs = [
    { id: 'a', channel: 'ChannelA', isCompilation: false, isDownloaded: false },
    { id: 'b', channel: 'Some One-Off Channel', isCompilation: false, isDownloaded: true },
    { id: 'c', channel: 'ChannelA', isCompilation: false, isDownloaded: true },
  ];
  assert.deepEqual(
    filterSongsForDisplay(songs, { hiddenChannels: [], hideCompilations: false, hideYoutubeDownloads: true }).map((s) => s.id),
    ['a'],
  );
  // A downloaded song incidentally sharing a channel name with a hidden
  // library channel must not be caught by that unrelated toggle — only the
  // umbrella one governs downloads.
  assert.deepEqual(
    filterSongsForDisplay(songs, { hiddenChannels: ['ChannelA'], hideCompilations: false, hideYoutubeDownloads: false }).map((s) => s.id),
    ['b', 'c'],
  );
});

test('deriveFileDisplayName strips a known extension and keeps just the file name', () => {
  assert.equal(deriveFileDisplayName('D:\\Karaoke\\Sing King\\Ed Sheeran - Bad Habits.mkv'), 'Ed Sheeran - Bad Habits');
  assert.equal(deriveFileDisplayName('/media/Sing King/Ed Sheeran - Bad Habits.mp4'), 'Ed Sheeran - Bad Habits');
  assert.equal(deriveFileDisplayName('Song With No Extension'), 'Song With No Extension');
  assert.equal(deriveFileDisplayName(''), '');
  assert.equal(deriveFileDisplayName(null), '');
});

test('artistLabel localizes special catalogue entries', () => {
  assert.equal(artistLabel({ name: 'Queen', special: null }, 'Unknown artist', '(compilations)'), 'Queen');
  assert.equal(artistLabel({ name: null, special: 'unknown' }, 'Unknown artist', '(compilations)'), 'Unknown artist');
  assert.equal(artistLabel({ name: 'Sing King', special: 'compilations' }, 'Unknown artist', '(compilations)'), 'Sing King (compilations)');
});

test('filterArtists: trimmed case- and ё-insensitive substring on label, translit only when enabled', () => {
  const artists = [
    { label: 'Queen' },
    { label: 'Ёлка', nameTranslit: 'Yolka' },
    { label: 'Лазарев', nameTranslit: 'Lazarev' },
  ];
  assert.equal(filterArtists(artists, '   ', true), artists);
  assert.deepEqual(filterArtists(artists, '  QUE ', true).map((a) => a.label), ['Queen']);
  assert.deepEqual(filterArtists(artists, 'елк', false).map((a) => a.label), ['Ёлка']);
  assert.deepEqual(filterArtists(artists, 'lazar', true).map((a) => a.label), ['Лазарев']);
  assert.deepEqual(filterArtists(artists, 'lazar', false), []);
});

test('buildProgressSteps marks steps before the active one done, the active one active, the rest pending', () => {
  const steps = buildProgressSteps(['downloading', 'metadata', 'cover'], 'metadata', ['downloading']);
  assert.deepEqual(steps, [
    { key: 'downloading', state: 'done' },
    { key: 'metadata', state: 'active' },
    { key: 'cover', state: 'pending' },
  ]);
});

test('buildProgressSteps marks every step done once none is active', () => {
  const steps = buildProgressSteps(['a', 'b'], null, ['a', 'b']);
  assert.deepEqual(steps, [{ key: 'a', state: 'done' }, { key: 'b', state: 'done' }]);
});
