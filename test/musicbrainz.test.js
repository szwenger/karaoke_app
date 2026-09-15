const test = require('node:test');
const assert = require('node:assert/strict');
const { lookupRecording, fetchCoverArt, buildQuery, buildRelaxedQuery, titleSimilarity, escapeLucene, USER_AGENT } = require('../src/musicbrainz');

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
            id: 'rec-mbid',
            title: 'Take on Me',
            'artist-credit': [{ name: 'a-ha' }],
            'first-release-date': '1985',
            releases: [{ id: 'release-mbid', title: 'Hunting High and Low', date: '1985-06-19', 'release-group': { id: 'rg-mbid' } }],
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
    comment: 'MusicBrainz: https://musicbrainz.org/recording/rec-mbid',
    recordingId: 'rec-mbid',
    releaseGroupId: 'rg-mbid',
    releaseId: 'release-mbid',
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

test('lookupRecording retries once after a 503 (rate limit) and succeeds on the second attempt', async () => {
  let calls = 0;
  let delayedMs;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) return { ok: false, status: 503, headers: { get: () => null } };
    return {
      ok: true,
      status: 200,
      json: async () => ({ recordings: [{ title: 'Take on Me', 'artist-credit': [{ name: 'a-ha' }] }] }),
    };
  };
  const delayImpl = async (ms) => {
    delayedMs = ms;
  };
  const result = await lookupRecording('a-ha', 'Take on Me', { fetchImpl, delayImpl });
  assert.equal(calls, 2);
  assert.equal(delayedMs, 1100);
  assert.deepEqual(result, {
    artist: 'a-ha',
    title: 'Take on Me',
    album: null,
    date: null,
    comment: null,
    recordingId: null,
    releaseGroupId: null,
    releaseId: null,
  });
});

test('buildRelaxedQuery keeps the artist strictly quoted but strips punctuation from the title into an unquoted term group', () => {
  assert.equal(
    buildRelaxedQuery('Rihanna', 'Umbrella (Orange Version) ft. JAY-Z'),
    'artist:"Rihanna" AND recording:(Umbrella  Orange Version  ft  JAY Z)',
  );
});

test('titleSimilarity is the fraction of the shorter title\'s tokens found in the other', () => {
  assert.equal(titleSimilarity('Umbrella (Orange Version) ft. JAY-Z', 'Umbrella'), 1);
  assert.equal(titleSimilarity('Some Completely Made Up Nonexistent Song Title XYZ123', 'Get Up, Stand Up'), 1 / 3);
  assert.equal(titleSimilarity('', 'Umbrella'), 0);
});

test('lookupRecording never tries the relaxed query when the strict exact-phrase query already found a match', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return { ok: true, json: async () => ({ recordings: [{ id: 'x', title: 'Take on Me', 'artist-credit': [{ name: 'a-ha' }] }] }) };
  };
  await lookupRecording('a-ha', 'Take on Me', { fetchImpl });
  assert.equal(calls, 1);
});

test('lookupRecording falls back to a relaxed query when the strict one finds nothing, trusting it only when the returned title actually overlaps', async () => {
  const calledQueries = [];
  const fetchImpl = async (url) => {
    calledQueries.push(decodeURIComponent(url));
    if (url.includes('recording%3A%22')) {
      // strict (quoted) query: a decorated title can't phrase-match a bare recording title at all
      return { ok: true, json: async () => ({ recordings: [] }) };
    }
    // relaxed (unquoted) query: matches the real, much shorter recording title
    return { ok: true, json: async () => ({ recordings: [{ id: 'rec', title: 'Umbrella', 'artist-credit': [{ name: 'Rihanna' }] }] }) };
  };
  const result = await lookupRecording('Rihanna', 'Umbrella (Orange Version) ft. JAY-Z', { fetchImpl });
  assert.equal(calledQueries.length, 2);
  assert.equal(result.title, 'Umbrella');
  assert.equal(result.artist, 'Rihanna');
});

test('lookupRecording rejects a relaxed match whose actual title does not overlap enough, even when MusicBrainz scores it highly', async () => {
  // The exact real failure mode this safety net exists for: MusicBrainz's
  // own `score` said 100 for a completely unrelated recording once a real
  // artist name was in the query, regardless of the (nonsense) title terms.
  const fetchImpl = async (url) => {
    if (url.includes('recording%3A%22')) return { ok: true, json: async () => ({ recordings: [] }) };
    return {
      ok: true,
      json: async () => ({ recordings: [{ id: 'wrong-rec', score: 100, title: 'Get Up, Stand Up', 'artist-credit': [{ name: 'Rihanna' }] }] }),
    };
  };
  const result = await lookupRecording('Rihanna', 'Some Completely Made Up Nonexistent Song Title XYZ123', { fetchImpl });
  assert.equal(result, null);
});

test('lookupRecording falls back to the confirmed artist/title and null album/date when the response omits them', async () => {
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({ recordings: [{}] }),
  });
  const result = await lookupRecording('a-ha', 'Take on Me', { fetchImpl });
  assert.deepEqual(result, {
    artist: 'a-ha',
    title: 'Take on Me',
    album: null,
    date: null,
    comment: null,
    recordingId: null,
    releaseGroupId: null,
    releaseId: null,
  });
});

test('fetchCoverArt tries the release-group front image first, falling back to the release front image', async () => {
  const calledUrls = [];
  const fetchImpl = async (url) => {
    calledUrls.push(url);
    if (url.includes('release-group')) return { ok: false, status: 404 };
    return { ok: true, headers: { get: () => 'image/jpeg' }, arrayBuffer: async () => Buffer.from('fake-jpeg-bytes') };
  };
  const result = await fetchCoverArt('rg-mbid', 'release-mbid', { fetchImpl });
  assert.deepEqual(calledUrls, [
    'https://coverartarchive.org/release-group/rg-mbid/front',
    'https://coverartarchive.org/release/release-mbid/front',
  ]);
  assert.equal(result.contentType, 'image/jpeg');
  assert.equal(result.buffer.toString(), 'fake-jpeg-bytes');
});

test('fetchCoverArt resolves null when neither candidate has art, a network error, or no ids are given', async () => {
  assert.equal(await fetchCoverArt(null, null), null);
  assert.equal(await fetchCoverArt('rg', 'rel', { fetchImpl: async () => ({ ok: false, status: 404 }) }), null);
  assert.equal(
    await fetchCoverArt('rg', 'rel', {
      fetchImpl: async () => {
        throw new Error('network down');
      },
    }),
    null,
  );
});
