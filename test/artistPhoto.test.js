const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { ArtistPhotos } = require('../src/artistPhoto');
const { createApp } = require('../src/server');
const { Queue } = require('../src/queue');
const { SongIndex } = require('../src/songIndex');
const { Settings } = require('../src/settings');

const json = (body) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
const value = (v) => [{ mainsnak: { datavalue: { value: v } } }];
const ENTITIES = {
  Q1: { labels: { en: { value: 'Boston' } }, claims: { P18: value('City.jpg') } }, // no musician
  Q2: { labels: { en: { value: 'Boston Symphony' } }, claims: { P18: value('Hall.jpg'), P434: value('x') } },
  Q3: { labels: { en: { value: 'Boston (band)' } }, aliases: { en: [{ value: 'BOSTON' }] }, claims: { P18: value('Band.jpg'), P434: value('y') } },
};

async function setup(t, answers = {}) {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-photos-'));
  t.after(() => fs.rm(cacheDir, { recursive: true, force: true }));
  const asked = [];
  const clock = { now: 1_000_000 };
  const fetchImpl = async (url) => {
    const { hostname, searchParams } = new URL(url);
    const action = searchParams.get('action');
    asked.push(action ?? 'picture');
    if (answers.status) return new Response('', { status: answers.status, headers: { 'retry-after': '20' } });
    if (action === 'wbsearchentities') return json({ search: answers.none ? [] : Object.keys(ENTITIES).map((id) => ({ id })) });
    if (action === 'wbgetentities') return json({ entities: ENTITIES });
    if (hostname === 'commons.wikimedia.org') {
      assert.equal(searchParams.get('titles'), 'File:Band.jpg');
      return json({ query: { pages: { 1: { imageinfo: [{
        thumburl: answers.elsewhere ? 'https://example.org/band.jpg' : 'https://thumb.wikimedia.org/band.jpg',
        descriptionurl: 'https://commons.wikimedia.org/wiki/File:Band.jpg',
        extmetadata: { Artist: { value: '<a href="x">Ann &amp; Bob</a>' }, LicenseShortName: { value: 'CC BY-SA 4.0' } },
      }] } } } });
    }
    return new Response('jpeg', { headers: { 'content-type': 'image/jpeg' } });
  };
  const open = () => new ArtistPhotos({ cacheDir, fetchImpl, now: () => clock.now });
  return { asked, answers, clock, open };
}

test('finds the musician with exactly that name, keeps the photo and names its author', async (t) => {
  const { asked, open } = await setup(t);
  const photos = open();
  const [photo, same] = await Promise.all([photos.find('Boston'), photos.find('boston')]);
  assert.deepEqual({ ...photo, file: undefined }, {
    file: undefined, author: 'Ann & Bob', license: 'CC BY-SA 4.0', page: 'https://commons.wikimedia.org/wiki/File:Band.jpg',
  });
  assert.equal(same, photo);
  assert.equal(await fs.readFile(photos.filePath(photo.file), 'utf8'), 'jpeg');
  assert.equal(asked.length, 4);
  assert.deepEqual(await open().find('Boston'), photo, 'also after a restart');
  assert.equal(asked.length, 4, 'nothing asked twice');
});

test('an artist without a photo is asked for again after a month, not before', async (t) => {
  const { asked, clock, open } = await setup(t, { none: true });
  assert.equal(await open().find('Nobody'), null);
  assert.equal(await open().find('Nobody'), null);
  assert.equal(asked.length, 1);
  clock.now += 31 * 24 * 60 * 60 * 1000;
  await open().find('Nobody');
  assert.equal(asked.length, 2);
});

test('asked too often: waits as long as Wikimedia says, then tries again', async (t) => {
  const { asked, answers, clock, open } = await setup(t, { status: 429 });
  const photos = open();
  assert.equal(await photos.find('Boston'), null);
  answers.status = null;
  clock.now += 10_000;
  assert.equal(await photos.find('Boston'), null);
  assert.equal(asked.length, 1, 'still waiting');
  clock.now += 11_000;
  assert.ok(await photos.find('Boston'));
});

test('a picture from another address is not loaded, and not remembered as "no photo"', async (t) => {
  const { asked, answers, open } = await setup(t, { elsewhere: true });
  const photos = open();
  assert.equal(await photos.find('Boston'), null);
  assert.ok(!asked.includes('picture'));
  answers.elsewhere = false;
  assert.ok(await photos.find('Boston'));
});

test('only stored photos are served', async (t) => {
  const { open } = await setup(t);
  for (const name of ['../settings.json', '..\\settings.json', 'a.json', `${'a'.repeat(40)}.json`]) assert.equal(open().filePath(name), null);
});

test('photos are only looked up for artists of the library, and not at all when turned off', async (t) => {
  const looked = [];
  const artistPhotos = {
    find: async (name) => {
      looked.push(name);
      return name === 'Ann, Bob' ? null : { file: `${name}.jpg`, author: null, license: null, page: 'p' };
    },
    filePath: () => null,
  };
  const song = (id, artist, more) => ({ id, title: id, artist, filePath: `/x/${id}.mp4`, ...more });
  const index = new SongIndex([song('1', 'Ann, Bob', { thumbnailStreamIndex: 2 }), song('2', 'Cleo')]);
  const settings = new Settings();
  const app = createApp(new Queue(), index, undefined, undefined, undefined, settings, undefined, undefined, { artistPhotos });
  const server = app.listen(0);
  await once(server, 'listening');
  t.after(() => server.close());
  const get = (url) => fetch(`http://localhost:${server.address().port}${url}`);
  const photosOf = (key) => get(`/api/artists/${encodeURIComponent(key)}/photos`);

  assert.deepEqual((await (await photosOf('artist:ann, bob')).json()).map((p) => p.url), ['/api/artist-photos/Ann.jpg', '/api/artist-photos/Bob.jpg']);
  assert.equal((await photosOf('artist:someone else')).status, 404);
  assert.deepEqual(looked, ['Ann, Bob', 'Ann', 'Bob']);
  settings.update({ artistPhotosEnabled: false });
  assert.deepEqual(await (await photosOf('artist:cleo')).json(), []);
  assert.equal(looked.length, 3);
  assert.deepEqual(await (await get('/api/catalogue/covers')).json(), [{ key: 'artist:ann, bob', songId: '1' }], 'real covers only');
});
