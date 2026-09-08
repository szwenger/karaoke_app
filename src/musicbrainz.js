// Enriches a downloaded YouTube video's embedded tags (see src/youtube.js) with
// real metadata — deliberately never touches the Artist/Songname the admin
// already confirmed in the download modal, since this app's own song index
// already treats the filename as authoritative over embedded tags (see
// src/songIndex.js/CLAUDE.md's Song index notes) for real, tested reasons.
// This is enrichment only, not a source of truth.

// MusicBrainz's API policy requires a real, identifying User-Agent — generic
// or missing ones get rejected/rate-limited. Confirmed against the real API
// (not assumed from docs) that this exact header works.
const USER_AGENT = 'karaoke_app/0.1.0 ( local self-hosted karaoke app )';

// MusicBrainz's search query is Lucene syntax — the field values themselves
// need their own quotes/special characters escaped so a title like `Rock "n"
// Roll` or an artist with a colon in it doesn't break the query structure.
// Confirmed against the real API with a plain artist/title pair; this covers
// the Lucene special characters documented for query strings.
function escapeLucene(value) {
  return String(value).replace(/([+\-&|!(){}[\]^"~*?:\\/])/g, '\\$1');
}

function buildQuery(artist, title) {
  return `artist:"${escapeLucene(artist)}" AND recording:"${escapeLucene(title)}"`;
}

// Never throws — resolves null on any network error, non-200, empty result
// set, or parse failure, same graceful-degradation convention as every other
// external call in this app. Only the handful of fields src/youtube.js
// actually writes as tags are returned; MusicBrainz's real response carries
// much more than this (confirmed empirically), most of it not useful here.
async function lookupRecording(artist, title, { fetchImpl = fetch } = {}) {
  if (!artist || !title) return null;
  const url = `https://musicbrainz.org/ws/2/recording/?query=${encodeURIComponent(buildQuery(artist, title))}&fmt=json&limit=1`;
  try {
    const res = await fetchImpl(url, { headers: { 'User-Agent': USER_AGENT } });
    if (!res.ok) return null;
    const data = await res.json();
    const recording = data?.recordings?.[0];
    if (!recording) return null;
    const release = recording.releases?.[0];
    return {
      artist: recording['artist-credit']?.[0]?.name || artist,
      title: recording.title || title,
      album: release?.title || null,
      date: release?.date || recording['first-release-date'] || null,
    };
  } catch {
    return null;
  }
}

module.exports = { lookupRecording, buildQuery, escapeLucene, USER_AGENT };
