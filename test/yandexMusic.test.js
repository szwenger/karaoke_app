const test = require('node:test');
const assert = require('node:assert/strict');
const { lookupTrack, buildSearchUrl, CLIENT_HEADERS } = require('../src/yandexMusic');

test('buildSearchUrl combines artist+title into a single text query against the search endpoint', () => {
  const url = buildSearchUrl('a-ha', 'Take on Me');
  assert.ok(url.startsWith('https://api.music.yandex.net/search?'));
  assert.ok(url.includes('text=a-ha+Take+on+Me') || url.includes('text=a-ha%20Take%20on%20Me'));
  assert.ok(url.includes('type=track'));
});

test('lookupTrack returns null without calling fetch when artist or title is missing', async () => {
  let called = false;
  const fetchImpl = async () => {
    called = true;
    return { ok: true, json: async () => ({}) };
  };
  assert.equal(await lookupTrack('', 'Take on Me', { fetchImpl }), null);
  assert.equal(await lookupTrack('a-ha', '', { fetchImpl }), null);
  assert.equal(called, false);
});

test('lookupTrack sends the required client header and parses a matching result', async () => {
  let capturedUrl;
  let capturedHeaders;
  const fetchImpl = async (url, options) => {
    capturedUrl = url;
    capturedHeaders = options.headers;
    return {
      ok: true,
      json: async () => ({
        result: {
          tracks: {
            results: [
              {
                title: 'Da ili Net',
                artists: [{ name: 'MILKOVSKYI' }],
                albums: [{ title: 'Some Album', year: 2020, releaseDate: '2020-05-01' }],
              },
            ],
          },
        },
      }),
    };
  };

  const result = await lookupTrack('MILKOVSKYI', 'Da ili Net', { fetchImpl });
  assert.equal(capturedHeaders['X-Yandex-Music-Client'], CLIENT_HEADERS['X-Yandex-Music-Client']);
  assert.ok(capturedUrl.startsWith('https://api.music.yandex.net/search?'));
  assert.deepEqual(result, {
    artist: 'MILKOVSKYI',
    title: 'Da ili Net',
    album: 'Some Album',
    date: '2020-05-01',
  });
});

test('lookupTrack falls back to the year when releaseDate is absent, and to the confirmed artist/title when the response omits them', async () => {
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({
      result: { tracks: { results: [{ albums: [{ year: 2020 }] }] } },
    }),
  });
  const result = await lookupTrack('MILKOVSKYI', 'Da ili Net', { fetchImpl });
  assert.deepEqual(result, { artist: 'MILKOVSKYI', title: 'Da ili Net', album: null, date: '2020' });
});

test('lookupTrack resolves null on a non-200 response (including a 451 geo-block), empty results, or a network error', async () => {
  assert.equal(await lookupTrack('a', 'b', { fetchImpl: async () => ({ ok: false, status: 451 }) }), null);
  assert.equal(
    await lookupTrack('a', 'b', { fetchImpl: async () => ({ ok: true, json: async () => ({ result: { tracks: { results: [] } } }) }) }),
    null,
  );
  assert.equal(
    await lookupTrack('a', 'b', {
      fetchImpl: async () => {
        throw new Error('network down');
      },
    }),
    null,
  );
});
