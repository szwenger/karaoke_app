// src/lyrics.js
const { log } = require('./log');
const { fetchFromChordSites } = require('./chordLyrics');

const LRCLIB_SEARCH_URL = 'https://lrclib.net/api/search';

function buildLrclibUrl(artist, title) {
  const params = new URLSearchParams({ track_name: title, artist_name: artist });
  return `${LRCLIB_SEARCH_URL}?${params.toString()}`;
}

async function fetchFromLrclib(artist, title, fetchImpl) {
  const res = await fetchImpl(buildLrclibUrl(artist, title));
  if (!res.ok) return null;
  const results = await res.json();
  const match = Array.isArray(results) ? results.find((r) => r?.plainLyrics && !r.instrumental) : null;
  return match ? { lyrics: match.plainLyrics, source: 'lrclib' } : null;
}

// Never throws — resolves null on any network error, non-200, no qualifying
// result, or parse failure, same graceful-degradation convention as
// src/yandexMusic.js/src/musicbrainz.js. Genius used to be the fallback here:
// its API returns no lyrics and its pages answer 403 with a Cloudflare
// challenge, so it never worked.
async function fetchLyrics(artist, title, { fetchImpl = fetch } = {}) {
  if (!artist || !title) return null;
  try {
    const lrclibResult = await fetchFromLrclib(artist, title, fetchImpl);
    if (lrclibResult) return lrclibResult;
  } catch (err) {
    log.warn(`lrclib lookup threw for "${artist} - ${title}":`, err.message);
  }
  return fetchFromChordSites(artist, title, fetchImpl);
}

module.exports = { fetchLyrics, buildLrclibUrl };
