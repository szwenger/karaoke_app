// src/lyrics.js
const { log } = require('./log');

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
// src/yandexMusic.js/src/musicbrainz.js.
async function fetchLyrics(artist, title, { fetchImpl = fetch, geniusApiToken } = {}) {
  if (!artist || !title) return null;
  try {
    const lrclibResult = await fetchFromLrclib(artist, title, fetchImpl);
    if (lrclibResult) return lrclibResult;
  } catch (err) {
    log.warn(`lrclib lookup threw for "${artist} - ${title}":`, err.message);
  }
  return null;
}

module.exports = { fetchLyrics, buildLrclibUrl };
