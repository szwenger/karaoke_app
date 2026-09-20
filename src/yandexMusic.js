// Second-choice metadata enrichment for the YouTube-download flow (see
// src/server.js's POST /api/youtube/download) — src/musicbrainz.js is tried
// first; this is only consulted when that genuinely finds nothing, which is
// common for Russian/CIS artists since MusicBrainz's own catalog skews
// Western/English (see CLAUDE.md's Song index notes on this). Same
// enrichment-only scope as musicbrainz.js: never touches the confirmed
// Artist/Songname or the actual filename, only the file's embedded tags.

// Yandex Music has no official public API. This calls the same undocumented
// endpoint (`api.music.yandex.net/search`) that community-maintained
// unofficial clients use for anonymous search — confirmed by reading the
// source of the most widely used one (MarshalX/yandex-music-api): its
// Client can be constructed with no token, and search() only attaches an
// Authorization header when a token is actually set. The
// X-Yandex-Music-Client value below is that same project's long-established
// Android-client identifier; a missing/generic one risks rejection the same
// way MusicBrainz rejects a generic User-Agent (see src/musicbrainz.js).
//
// NOT verified against a real successful response in this session — every
// live request from this sandbox's network came back `451 Unavailable For
// Legal Reasons` on api.music.yandex.net specifically (the plain
// music.yandex.ru web frontend returned 200 from the same network, so this
// is a block on the API host, not the whole site), so the parsing below is
// based on reading the unofficial library's model definitions (search.py /
// track.py / artist.py / album.py), not an actual payload. This resolves
// null on literally any problem (see lookupTrack below), so a wrong field
// name here just means quieter fallback, never a crash — but if you're
// touching this file from a network that isn't blocked, do confirm a real
// response actually parses the way this expects.
const { log } = require('./log');

const SEARCH_URL = 'https://api.music.yandex.net/search';
const CLIENT_HEADERS = {
  'X-Yandex-Music-Client': 'YandexMusicAndroid/24023621',
  'User-Agent': 'Yandex-Music-API',
};

function buildSearchUrl(artist, title) {
  const params = new URLSearchParams({
    text: `${artist} ${title}`,
    nocorrect: 'false',
    type: 'track',
    page: '0',
    'playlist-in-best': 'true',
  });
  return `${SEARCH_URL}?${params.toString()}`;
}

// Never throws — resolves null on any network error, non-200 (including the
// 451 this sandbox's network actually hit), empty result set, or parse
// failure, same graceful-degradation convention as musicbrainz.js's
// lookupRecording. Only the handful of fields src/youtube.js actually writes
// as tags are returned.
async function lookupTrack(artist, title, { fetchImpl = fetch } = {}) {
  if (!artist || !title) return null;
  try {
    const res = await fetchImpl(buildSearchUrl(artist, title), { headers: CLIENT_HEADERS });
    // Not logged as a warning: per the doc comment above, a 451 here is the
    // *expected* result on a network where this host is blocked, not a
    // problem with this app — spamming a "not found" fallback's non-2xx as a
    // warning every single call would just be noise, not signal.
    if (!res.ok) return null;
    const data = await res.json();
    const track = data?.result?.tracks?.results?.[0];
    if (!track) return null;
    const album = track.albums?.[0];
    return {
      artist: track.artists?.[0]?.name || artist,
      title: track.title || title,
      album: album?.title || null,
      date: album?.releaseDate || (album?.year ? String(album.year) : null),
    };
  } catch (err) {
    log.warn(`Yandex Music lookup threw for "${artist} - ${title}":`, err.message);
    return null;
  }
}

module.exports = { lookupTrack, buildSearchUrl, CLIENT_HEADERS };
