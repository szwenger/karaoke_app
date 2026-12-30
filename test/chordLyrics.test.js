// No network; all lyrics are invented.
const { test, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const { fetchFromChordSites, cleanSheet, sameTitle, slug } = require('../src/chordLyrics');

const noWait = async () => {};
const VERSE = 'Чайник стоит на столе\nА рядом стакан\nКипит вода\nИдёт пар\nЖдём гостей\nПьём чай';

// A fake web: { url: html }. Everything else is a 404.
function fakeWeb(pages) {
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(url);
    return url in pages ? { ok: true, text: async () => pages[url] } : { ok: false, status: 404 };
  };
  return { fetchImpl, asked };
}

test('sameTitle ignores case, punctuation, ё, brackets and features, but not different words', () => {
  assert.ok(sameTitle('Ёлка, моя', 'елка моя'));
  assert.ok(sameTitle('Зелёный чайник (feat. Кто-то)', 'Зеленый чайник'));
  assert.ok(!sameTitle('Синий чайник', 'Чайник'));
  assert.ok(!sameTitle('?', '!'));
});

test('slug transliterates the way the chord sites do', () => {
  assert.equal(slug('Зелёный Чайник', '_'), 'zelenyy_chaynik');
  assert.equal(slug('Die Größe', '-'), 'die-grosse');
  assert.equal(slug('椎名林檎', '-'), '');
});

test('cleanSheet drops chords, tabs and headings, and repeats the chorus', () => {
  const sheet = 'Вступление: <span class="chord" data-chord="E">E</span> <span class="chord">A7</span>\n\n'
    + '<div class="podbor__chord" data-chord="C"><span>C</span></div>   Am7  G/H  Em7+ Cbass\n'
    + 'Чайник стоит на столе\nА рядом стакан\n\n'
    + 'Припев:\nПей чай\nПей чай (2 раза)\n\n'
    + 'e|---0---2---3---|\nСнова кипит вода\n\nПрипев.\n';
  assert.equal(cleanSheet(sheet),
    'Чайник стоит на столе\nА рядом стакан\n\nПей чай\nПей чай\n\nСнова кипит вода\n\nПей чай\nПей чай');
});

test('cleanSheet decodes entities and keeps words that look like chords', () => {
  assert.equal(cleanSheet('<div>Intro &amp; Chorus</div><div>Tea &amp; milk</div><div>&nbsp;</div><div>A cup</div>'), 'Tea & milk\n\nA cup');
  assert.equal(cleanSheet('A big cat\nDad\nА я?'), 'A big cat\nDad\nА я?');
});

test('cleanSheet repeats the chorus for a bare marker and keeps the next verse', () => {
  const sheet = 'Припев:\nПой со мной\n\nКуплет строка\n\nПрипев.\n\nТретий куплет\n\nПрипев.';
  assert.equal(cleanSheet(sheet), 'Пой со мной\n\nКуплет строка\n\nПой со мной\n\nТретий куплет\n\nПой со мной');
  // Here every heading has a gap below it, so the marker is followed by its text.
  assert.equal(cleanSheet('Припев:\n\nПой\n\nКуплет строка\n\nПрипев:\n\nПой снова'), 'Пой\n\nКуплет строка\n\nПой снова');
});

test('cleanSheet understands repeat marks after a chorus heading', () => {
  for (const marker of ['Припев x2', 'Припев 2 раза', 'Припев (2 раза):', '[Chorus 2x]']) {
    assert.equal(cleanSheet(`Припев:\nПой\n\nСтрока\n\n${marker}`), 'Пой\n\nСтрока\n\nПой', marker);
  }
});

test('cleanSheet removes repeat marks but not words that end in a number', () => {
  assert.equal(cleanSheet('Нас было трёх 5\nбольше в 2 раза'), 'Нас было трёх 5\nбольше в 2 раза');
  assert.equal(cleanSheet('Пой x2\nПой (2 раза)\nПой 2х\nПой | х3'), 'Пой\nПой\nПой\nПой');
});

test('cleanSheet stays fast on a long chord line that ends in a word', () => {
  const started = performance.now();
  cleanSheet(`${'Am7--G7 '.repeat(2000)}чай`);
  assert.ok(performance.now() - started < 1000);
});

// AmDm's crawl delay is shared by all lookups, so every test starts an hour later.
let clock = Date.now();
beforeEach(() => {
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now: clock += 3_600_000 });
});

test('fetchFromChordSites reads akkordov.net', async () => {
  const { fetchImpl } = fakeWeb({
    'https://akkordov.net/akkordi/kto-to': '{"@type":"MusicRecording","name":"Синий чайник","url":"https://akkordov.net/akkordi/kto-to/siniy"}',
    'https://akkordov.net/akkordi/kto-to/siniy': `<pre class="x">${VERSE}</pre>`,
  });
  assert.deepEqual(await fetchFromChordSites('Кто-то', 'Синий чайник', fetchImpl, noWait), { lyrics: VERSE, source: 'akkordov' });
});

test('fetchFromChordSites reads mychords.net, including nested divs', async () => {
  const body = VERSE.split('\n').map((l) => `<div><div>${l}</div></div>`).join('');
  const { fetchImpl } = fakeWeb({
    'https://mychords.net/ru/kto-to': '<a class="b-listing__item__link" href="/ru/kto-to/1.html">Кто-то - Синий чайник</a>',
    'https://mychords.net/ru/kto-to/1.html': `<div class="w-words__text" x="1">${body}</div><div>Comment</div>`,
  });
  const result = await fetchFromChordSites('Кто-то', 'Синий чайник', fetchImpl, noWait);
  assert.equal(result.source, 'mychords');
  assert.deepEqual(result.lyrics.split(/\n+/), VERSE.split('\n'));
});

test('fetchFromChordSites reads amdm.ru', async () => {
  const { fetchImpl } = fakeWeb({
    'https://amdm.ru/akkordi/kto_to/': '<a href="//amdm.ru/akkordi/kto_to/1/siniy/">Синий чайник</a>',
    'https://amdm.ru/akkordi/kto_to/1/siniy/': `<pre>${VERSE}</pre>`,
  });
  assert.deepEqual(await fetchFromChordSites('Кто-то', 'Синий чайник', fetchImpl, noWait), { lyrics: VERSE, source: 'amdm' });
});

test('a failing site does not stop the next one, and a song page is only opened for the right title', async () => {
  const { fetchImpl, asked } = fakeWeb({
    'https://mychords.net/ru/kto-to': '<a class="b-listing__item__link" href="/ru/kto-to/2.html">Кто-то - Чайник</a>',
    'https://amdm.ru/akkordi/kto_to/': '<a href="/akkordi/kto_to/1/siniy/">Синий чайник</a>',
    'https://amdm.ru/akkordi/kto_to/1/siniy/': `<pre>${VERSE}</pre>`,
  });
  const flaky = async (url) => {
    if (url.startsWith('https://akkordov.net')) throw new Error('network down');
    return fetchImpl(url);
  };
  assert.equal((await fetchFromChordSites('Кто-то', 'Синий чайник', flaky, noWait)).source, 'amdm');
  assert.ok(!asked.includes('https://mychords.net/ru/kto-to/2.html'));
});

test('a song with the same title by another artist on the page is not used', async () => {
  const { fetchImpl } = fakeWeb({
    'https://amdm.ru/akkordi/kto_to/': '<a href="/akkordi/drugoy/1/siniy/">Синий чайник</a>',
    'https://amdm.ru/akkordi/drugoy/1/siniy/': `<pre>${VERSE}</pre>`,
  });
  assert.equal(await fetchFromChordSites('Кто-то', 'Синий чайник', fetchImpl, noWait), null);
});

test('the whole lookup stops at a time limit', async () => {
  let asked = 0;
  const slow = async () => { asked += 1; mock.timers.tick(10_000); throw new Error('timeout'); };
  assert.equal(await fetchFromChordSites('Кто-то', 'Синий чайник', slow, noWait), null);
  assert.equal(asked, 2);
});

test('no request is made for an artist name that has no usable slug', async () => {
  const { fetchImpl, asked } = fakeWeb({});
  assert.equal(await fetchFromChordSites('椎名林檎', 'x', fetchImpl, noWait), null);
  assert.equal(asked.length, 0);
});
