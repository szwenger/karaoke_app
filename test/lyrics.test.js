const test = require('node:test');
const assert = require('node:assert/strict');
const { fetchLyrics, buildLrclibUrl } = require('../src/lyrics');

test('buildLrclibUrl combines artist+title as track_name/artist_name query params', () => {
  const url = buildLrclibUrl('a-ha', 'Take on Me');
  assert.ok(url.startsWith('https://lrclib.net/api/search?'));
  assert.ok(url.includes('track_name=Take+on+Me') || url.includes('track_name=Take%20on%20Me'));
  assert.ok(url.includes('artist_name=a-ha'));
});

test('fetchLyrics returns null without calling fetch when artist or title is missing', async () => {
  let called = false;
  const fetchImpl = async () => { called = true; return { ok: true, json: async () => [] }; };
  assert.equal(await fetchLyrics('', 'Take on Me', { fetchImpl }), null);
  assert.equal(await fetchLyrics('a-ha', '', { fetchImpl }), null);
  assert.equal(called, false);
});

test('fetchLyrics returns the first lrclib result with plainLyrics, tagged with source "lrclib"', async () => {
  const fetchImpl = async (url) => {
    assert.ok(url.startsWith('https://lrclib.net/api/search?'));
    return { ok: true, json: async () => [{ plainLyrics: 'la la la', instrumental: false }] };
  };
  const result = await fetchLyrics('a-ha', 'Take on Me', { fetchImpl });
  assert.deepEqual(result, { lyrics: 'la la la', source: 'lrclib' });
});

test('fetchLyrics skips an instrumental result and a result with no plainLyrics, resolves null with no Genius token', async () => {
  const fetchImpl = async () => ({
    ok: true,
    json: async () => [
      { plainLyrics: null, instrumental: false },
      { plainLyrics: 'real lyrics', instrumental: true },
    ],
  });
  assert.equal(await fetchLyrics('a', 'b', { fetchImpl }), null);
});

test('fetchLyrics resolves null on a non-200 lrclib response or a network error, with no Genius token', async () => {
  assert.equal(await fetchLyrics('a', 'b', { fetchImpl: async () => ({ ok: false, status: 404 }) }), null);
  assert.equal(await fetchLyrics('a', 'b', { fetchImpl: async () => { throw new Error('network down'); } }), null);
});
