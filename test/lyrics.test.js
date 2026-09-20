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

test('fetchLyrics does not call Genius when lrclib already found a result', async () => {
  let geniusCalled = false;
  const fetchImpl = async (url) => {
    if (url.startsWith('https://lrclib.net')) return { ok: true, json: async () => [{ plainLyrics: 'lrclib text', instrumental: false }] };
    geniusCalled = true;
    throw new Error('should not be called');
  };
  const result = await fetchLyrics('a', 'b', { fetchImpl, geniusApiToken: 'token' });
  assert.deepEqual(result, { lyrics: 'lrclib text', source: 'lrclib' });
  assert.equal(geniusCalled, false);
});

test('fetchLyrics does not call Genius when lrclib finds nothing and no token is configured', async () => {
  let geniusCalled = false;
  const fetchImpl = async (url) => {
    if (url.startsWith('https://lrclib.net')) return { ok: true, json: async () => [] };
    geniusCalled = true;
    throw new Error('should not be called');
  };
  assert.equal(await fetchLyrics('a', 'b', { fetchImpl }), null);
  assert.equal(geniusCalled, false);
});

test('fetchLyrics falls back to Genius (search + page scrape) when lrclib finds nothing and a token is configured', async () => {
  let capturedAuth;
  const genuisHtml = `<html><body><div data-lyrics-container="true">First line<br>Second <a href="#">link</a> line</div></body></html>`;
  const fetchImpl = async (url, options) => {
    if (url.startsWith('https://lrclib.net')) return { ok: true, json: async () => [] };
    if (url.startsWith('https://api.genius.com/search')) {
      capturedAuth = options.headers.Authorization;
      return { ok: true, json: async () => ({ response: { hits: [{ result: { url: 'https://genius.com/some-song-lyrics' } }] } }) };
    }
    if (url === 'https://genius.com/some-song-lyrics') return { ok: true, text: async () => genuisHtml };
    throw new Error(`unexpected url ${url}`);
  };
  const result = await fetchLyrics('a', 'b', { fetchImpl, geniusApiToken: 'my-token' });
  assert.equal(capturedAuth, 'Bearer my-token');
  assert.deepEqual(result, { lyrics: 'First line\nSecond link line', source: 'genius' });
});

test('fetchLyrics resolves null when Genius search finds no hit, and never throws on a scrape failure', async () => {
  const noHit = async (url) => (url.startsWith('https://lrclib.net') ? { ok: true, json: async () => [] } : { ok: true, json: async () => ({ response: { hits: [] } }) });
  assert.equal(await fetchLyrics('a', 'b', { fetchImpl: noHit, geniusApiToken: 't' }), null);

  const scrapeThrows = async (url) => {
    if (url.startsWith('https://lrclib.net')) return { ok: true, json: async () => [] };
    if (url.startsWith('https://api.genius.com')) return { ok: true, json: async () => ({ response: { hits: [{ result: { url: 'https://genius.com/x' } }] } }) };
    throw new Error('page fetch failed');
  };
  assert.equal(await fetchLyrics('a', 'b', { fetchImpl: scrapeThrows, geniusApiToken: 't' }), null);
});

test('extractLyricsContainers finds the correctly-matched closing div even when the container has nested divs', () => {
  const { extractLyricsContainers } = require('../src/lyrics');
  const html = `<div data-lyrics-container="true">Line one<div class="annotation"><div>nested</div></div>Line two</div><p>not lyrics</p>`;
  const containers = extractLyricsContainers(html);
  assert.equal(containers.length, 1);
  assert.ok(containers[0].includes('Line one'));
  assert.ok(containers[0].includes('Line two'));
  assert.ok(!containers[0].includes('not lyrics'));
});
