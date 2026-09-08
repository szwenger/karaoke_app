const test = require('node:test');
const assert = require('node:assert/strict');
const { lookupRecording, buildQuery, escapeLucene, USER_AGENT } = require('../src/musicbrainz');

test('escapeLucene escapes Lucene special characters', () => {
  assert.equal(escapeLucene('Rock "n" Roll'), 'Rock \\"n\\" Roll');
  assert.equal(escapeLucene('AC/DC'), 'AC\\/DC');
  assert.equal(escapeLucene('a-ha'), 'a\\-ha');
});

test('buildQuery builds an artist+recording Lucene query from escaped fields', () => {
  assert.equal(buildQuery('a-ha', 'Take on Me'), 'artist:"a\\-ha" AND recording:"Take on Me"');
});

test('lookupRecording returns null without calling fetch when artist or title is missing', async () => {
  let called = false;
  const fetchImpl = async () => {
    called = true;
    return { ok: true, json: async () => ({}) };
  };
  assert.equal(await lookupRecording('', 'Take on Me', { fetchImpl }), null);
  assert.equal(await lookupRecording('a-ha', '', { fetchImpl }), null);
  assert.equal(called, false);
});

test('lookupRecording sends the required User-Agent header and parses a matching result', async () => {
  let capturedUrl;
  let capturedHeaders;
  const fetchImpl = async (url, options) => {
    capturedUrl = url;
    capturedHeaders = options.headers;
    return {
      ok: true,
      json: async () => ({
        recordings: [
          {
            title: 'Take on Me',
            'artist-credit': [{ name: 'a-ha' }],
            'first-release-date': '1985',
            releases: [{ title: 'Hunting High and Low', date: '1985-06-19' }],
          },
        ],
      }),
    };
  };

  const result = await lookupRecording('a-ha', 'Take on Me', { fetchImpl });
  assert.equal(capturedHeaders['User-Agent'], USER_AGENT);
  assert.ok(capturedUrl.startsWith('https://musicbrainz.org/ws/2/recording/?query='));
  assert.deepEqual(result, {
    artist: 'a-ha',
    title: 'Take on Me',
    album: 'Hunting High and Low',
    date: '1985-06-19',
  });
});

test('lookupRecording resolves null on a non-200 response, empty results, or a network error', async () => {
  assert.equal(await lookupRecording('a', 'b', { fetchImpl: async () => ({ ok: false }) }), null);
  assert.equal(
    await lookupRecording('a', 'b', { fetchImpl: async () => ({ ok: true, json: async () => ({ recordings: [] }) }) }),
    null,
  );
  assert.equal(
    await lookupRecording('a', 'b', {
      fetchImpl: async () => {
        throw new Error('network down');
      },
    }),
    null,
  );
});

test('lookupRecording falls back to the confirmed artist/title and null album/date when the response omits them', async () => {
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({ recordings: [{}] }),
  });
  const result = await lookupRecording('a-ha', 'Take on Me', { fetchImpl });
  assert.deepEqual(result, { artist: 'a-ha', title: 'Take on Me', album: null, date: null });
});
