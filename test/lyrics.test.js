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

test('fetchLyrics skips an instrumental result and a result with no plainLyrics', async () => {
  const fetchImpl = async (url) => (url.startsWith('https://lrclib.net')
    ? { ok: true, json: async () => [{ plainLyrics: null, instrumental: false }, { plainLyrics: 'real lyrics', instrumental: true }] }
    : { ok: false, status: 404 });
  assert.equal(await fetchLyrics('a', 'b', { fetchImpl }), null);
});

test('fetchLyrics resolves null when every source is down', async () => {
  assert.equal(await fetchLyrics('!', 'b', { fetchImpl: async () => ({ ok: false, status: 404 }) }), null);
  assert.equal(await fetchLyrics('!', 'b', { fetchImpl: async () => { throw new Error('network down'); } }), null);
});

test('fetchLyrics asks the chord sites only when lrclib finds nothing, and never Genius', async () => {
  const asked = [];
  let lrclibHits = [{ plainLyrics: 'lrclib text', instrumental: false }];
  const song = 'one\ntwo\nthree\nfour\nfive\nsix';
  const fetchImpl = async (url) => {
    asked.push(new URL(url).hostname);
    if (url.startsWith('https://lrclib.net')) return { ok: true, json: async () => lrclibHits };
    if (url === 'https://akkordov.net/akkordi/a') {
      return { ok: true, text: async () => '{"@type":"MusicRecording","name":"b","url":"https://akkordov.net/akkordi/a/b"}' };
    }
    if (url === 'https://akkordov.net/akkordi/a/b') return { ok: true, text: async () => `<pre>${song}</pre>` };
    throw new Error(`unexpected url ${url}`);
  };
  assert.deepEqual(await fetchLyrics('a', 'b', { fetchImpl }), { lyrics: 'lrclib text', source: 'lrclib' });
  assert.deepEqual(asked, ['lrclib.net']);

  lrclibHits = [];
  assert.deepEqual(await fetchLyrics('a', 'b', { fetchImpl }), { lyrics: song, source: 'akkordov' });
  assert.ok(!asked.some((host) => host.endsWith('genius.com')));
});
