const test = require('node:test');
const assert = require('node:assert/strict');
const { buildArtistCatalog, splitFeatured, mergeKey, sectionFor } = require('../src/artistCatalog');
const { cyrillicToLatin } = require('../src/transliterate');

let nextId = 0;
function song(artist, title, extra = {}) {
  nextId += 1;
  return { id: `s${nextId}`, artist, title: title ?? `Song ${nextId}`, ...extra };
}

function titlesFor(catalog, key) {
  return (catalog.songsByKey.get(key) || []).map((s) => s.title);
}

test('splitFeatured splits on ft./feat./featuring (incl. inside parentheses) only', () => {
  assert.deepEqual(splitFeatured('Taylor Swift feat. Brendon Urie'), ['Taylor Swift', 'Brendon Urie']);
  assert.deepEqual(splitFeatured('Ed Sheeran ft. 50 Cent & Eminem'), ['Ed Sheeran', '50 Cent & Eminem']);
  assert.deepEqual(splitFeatured("Ленинград ft. Глюк'oZa (ft. ST)"), ['Ленинград', "Глюк'oZa", 'ST']);
  assert.deepEqual(splitFeatured('Artist (Featuring Other)'), ['Artist', 'Other']);
  assert.deepEqual(splitFeatured('Daft Punk'), ['Daft Punk']);
  assert.deepEqual(splitFeatured('Simon & Garfunkel'), ['Simon & Garfunkel']);
});

test('splitFeatured keeps balanced parentheses that are not part of a feat. split', () => {
  assert.deepEqual(splitFeatured('Tony Bennett (with Lady Gaga)'), ['Tony Bennett (with Lady Gaga)']);
  assert.deepEqual(splitFeatured('Nautilus Pompilius (Наутилус Помпилиус)'), ['Nautilus Pompilius (Наутилус Помпилиус)']);
  assert.deepEqual(splitFeatured('Artist feat. X (Remix)'), ['Artist', 'X (Remix)']);
  assert.deepEqual(splitFeatured('(hed) p.e.'), ['(hed) p.e.']);
});

test('mergeKey folds case, whitespace, NFKC and ё', () => {
  assert.equal(mergeKey('  Billie   EIlish '), 'billie eilish');
  assert.equal(mergeKey('ЕГОР КРИД'), 'егор крид');
  assert.equal(mergeKey('Ёлка'), 'елка');
  assert.equal(mergeKey('ＡＢＢＡ'), 'abba');
});

test('featured artists are credited under every artist', () => {
  const catalog = buildArtistCatalog([
    song('Taylor Swift', 'Love Story'),
    song('Taylor Swift feat. Brendon Urie', 'ME!'),
  ]);
  assert.deepEqual(titlesFor(catalog, 'artist:taylor swift'), ['Love Story', 'ME!']);
  assert.deepEqual(titlesFor(catalog, 'artist:brendon urie'), ['ME!']);
});

test('joiners split only when every piece is a known standalone artist', () => {
  const catalog = buildArtistCatalog([
    song('Ed Sheeran', 'Perfect'),
    song('Justin Bieber', 'Sorry'),
    song('Taylor Swift', 'Love Story'),
    song('50 Cent', 'In Da Club'),
    song('Eminem', 'Lose Yourself'),
    song('Ed Sheeran & Justin Bieber', "I Don't Care"),
    song('Taylor Swift and Ed Sheeran', 'Run'),
    song('Ed Sheeran ft. 50 Cent & Eminem', 'Remember The Name'),
    song('Simon & Garfunkel', 'The Boxer'),
    song('Время и Стекло', 'Имя 505'),
    song('Элджей', 'Минимал'),
    song('Элджей & FEDUK', 'Розовое вино'),
  ]);
  assert.ok(titlesFor(catalog, 'artist:ed sheeran').includes("I Don't Care"));
  assert.ok(titlesFor(catalog, 'artist:justin bieber').includes("I Don't Care"));
  assert.ok(titlesFor(catalog, 'artist:taylor swift').includes('Run'));
  assert.ok(titlesFor(catalog, 'artist:ed sheeran').includes('Run'));
  assert.ok(titlesFor(catalog, 'artist:50 cent').includes('Remember The Name'));
  assert.ok(titlesFor(catalog, 'artist:eminem').includes('Remember The Name'));
  assert.ok(!catalog.songsByKey.has('artist:ed sheeran & justin bieber'));
  assert.deepEqual(titlesFor(catalog, 'artist:simon & garfunkel'), ['The Boxer']);
  assert.deepEqual(titlesFor(catalog, 'artist:время и стекло'), ['Имя 505']);
  assert.deepEqual(titlesFor(catalog, 'artist:элджей & feduk'), ['Розовое вино']);
  assert.deepEqual(titlesFor(catalog, 'artist:элджей'), ['Минимал']);
});

test('spelling variants merge; display name is the most frequent, non-all-caps on a tie', () => {
  const catalog = buildArtistCatalog([
    song('ЕГОР КРИД', 'A'),
    song('Егор Крид', 'B'),
    song('Billie Eilish', 'C'),
    song('Billie EIlish', 'D'),
    song('Billie Eilish', 'E'),
  ]);
  const byKey = Object.fromEntries(catalog.artists.map((a) => [a.key, a]));
  assert.equal(byKey['artist:егор крид'].name, 'Егор Крид');
  assert.equal(byKey['artist:егор крид'].count, 2);
  assert.equal(byKey['artist:billie eilish'].name, 'Billie Eilish');
  assert.equal(byKey['artist:billie eilish'].count, 3);
});

test('a song crediting the same artist twice is counted once', () => {
  const catalog = buildArtistCatalog([song('Taylor Swift feat. Taylor Swift', 'X')]);
  assert.equal(catalog.artists.length, 1);
  assert.equal(catalog.artists[0].count, 1);
});

test('unknown-artist and compilation entries are namespaced and sorted last', () => {
  const catalog = buildArtistCatalog([
    song('Queen', 'We Will Rock You'),
    song('50 Cent', 'In Da Club'),
    song(null, 'mystery_rip'),
    song('', 'another_rip'),
    song('Channel: Sing King', 'Compilation: Best Of', { isCompilation: true, channel: 'Sing King' }),
    song('Channel: MusisiKaraoke', 'Compilation: TOP 5', { isCompilation: true, channel: 'MusisiKaraoke' }),
  ]);
  assert.deepEqual(catalog.artists.map((a) => a.key), [
    'artist:queen',
    'artist:50 cent',
    'special:unknown',
    'special:compilations:MusisiKaraoke',
    'special:compilations:Sing King',
  ]);
  assert.deepEqual(catalog.artists[2], { key: 'special:unknown', name: null, count: 2, section: '#', special: 'unknown' });
  assert.deepEqual(catalog.artists[3], { key: 'special:compilations:MusisiKaraoke', name: 'MusisiKaraoke', count: 1, section: '#', special: 'compilations' });
  assert.ok(!catalog.songsByKey.has('artist:channel: musisikaraoke'));
});

test('sectionFor: Latin letters (accents folded), Cyrillic letters (Ё→Е, Й kept), else #', () => {
  assert.equal(sectionFor('queen'), 'Q');
  assert.equal(sectionFor('Évora'), 'E');
  assert.equal(sectionFor('Ёлка'), 'Е');
  assert.equal(sectionFor('Йорш'), 'Й');
  assert.equal(sectionFor('би-2'), 'Б');
  assert.equal(sectionFor('50 Cent'), '#');
  assert.equal(sectionFor('$uicideboy$'), '#');
});

test('artists are ordered A-Z, then А-Я, then #; songs by title; entry shape', () => {
  const catalog = buildArtistCatalog([
    song('Zedd', 'Clarity'),
    song('Ария', 'Беспечный ангел'),
    song('5ive', 'Keep On Movin'),
    song('Ёлка', 'Прованс'),
    song('Би-2', 'Полковнику никто не пишет'),
    song('ABBA', 'Waterloo'),
    song('Queen', 'We Will Rock You'),
    song('Queen', 'Bohemian Rhapsody'),
  ]);
  assert.deepEqual(catalog.artists.map((a) => a.name), ['ABBA', 'Queen', 'Zedd', 'Ария', 'Би-2', 'Ёлка', '5ive']);
  assert.deepEqual(titlesFor(catalog, 'artist:queen'), ['Bohemian Rhapsody', 'We Will Rock You']);
  const queen = catalog.artists.find((a) => a.key === 'artist:queen');
  assert.deepEqual(queen, { key: 'artist:queen', name: 'Queen', count: 2, section: 'Q', special: null });
  const aria = catalog.artists.find((a) => a.key === 'artist:ария');
  assert.equal(aria.nameTranslit, cyrillicToLatin('Ария'));
});
