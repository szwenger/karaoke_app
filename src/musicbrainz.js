// Enriches a downloaded YouTube video's embedded tags (see src/youtube.js) with
// real metadata — deliberately never touches the Artist/Songname the admin
// already confirmed in the download modal, since this app's own song index
// already treats the filename as authoritative over embedded tags (see
// src/songIndex.js/CLAUDE.md's Song index notes) for real, tested reasons.
// This is enrichment only, not a source of truth.

const { log } = require('./log');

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

// Loose fallback query: artist stays a strict quoted match (this is the one
// thing kept non-negotiable — see the safety note on lookupRecording below),
// but the title becomes an unquoted, punctuation-stripped term group instead
// of an exact phrase. Exists for decorated YouTube titles a phrase query
// can't match *at all* — confirmed empirically: MusicBrainz's recording
// field for "Umbrella" is literally the single word "Umbrella", so a 6-word
// quoted phrase like "Umbrella (Orange Version) ft. JAY-Z" returns zero
// results outright, not just a low score, regardless of order or which
// words are "extra."
function buildRelaxedQuery(artist, title) {
  const looseTitleTerms = String(title).replace(/[^\p{L}\p{N}\s]/gu, ' ').trim();
  return `artist:"${escapeLucene(artist)}" AND recording:(${looseTitleTerms})`;
}

// Note: a differently-behaved, differently-thresholded normalizeTokens also exists in
// src/duplicateDetection.js (order-independent Jaccard grouping) — same name, unrelated logic,
// do not merge them.
function normalizeTokens(text) {
  return String(text).toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
}

// Fraction of the *shorter* title's tokens that also appear in the other —
// deliberately simple (no library, no NLP), and only has to answer one
// question: "are these plausibly the same song, or not?" Needed because
// MusicBrainz's own `score` field is not a safe trust gate for the relaxed
// query above — confirmed empirically: `artist:"Rihanna" AND
// recording:(Some Completely Made Up Nonexistent Song Title XYZ123)`
// returned `score: 100` for "Get Up, Stand Up" (a real Rihanna recording,
// just not the one asked for) — MusicBrainz's search apparently still rates
// a query highly on a strong artist match alone even when none of the
// recording terms matched anything. Comparing the ACTUAL matched title back
// against what was searched for is the real safety net.
function titleSimilarity(a, b) {
  const tokensA = new Set(normalizeTokens(a));
  const tokensB = new Set(normalizeTokens(b));
  if (!tokensA.size || !tokensB.size) return 0;
  let overlap = 0;
  for (const token of tokensA) if (tokensB.has(token)) overlap++;
  return overlap / Math.min(tokensA.size, tokensB.size);
}

// Chosen with margin around the only two real data points measured: a
// genuine match ("Umbrella (Orange Version) ft. JAY-Z" vs the real title
// "Umbrella") scores 1.0 here, the confirmed-wrong match above
// ("...XYZ123" vs "Get Up, Stand Up") scores 0.33.
const TITLE_SIMILARITY_THRESHOLD = 0.5;

async function runRecordingQuery(query, fetchImpl, delayImpl) {
  const url = `https://musicbrainz.org/ws/2/recording/?query=${encodeURIComponent(query)}&fmt=json&limit=1`;
  let res = await fetchImpl(url, { headers: { 'User-Agent': USER_AGENT } });
  if (res.status === 503) {
    const retryAfterSec = Number(res.headers?.get?.('retry-after'));
    await delayImpl((Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec : 1.1) * 1000);
    res = await fetchImpl(url, { headers: { 'User-Agent': USER_AGENT } });
  }
  if (!res.ok) {
    // Not a "no match" (that's a 200 with an empty recordings array, handled
    // by the caller) — a real problem: rate-limited past the one retry
    // above, a malformed query, or MusicBrainz itself down.
    log.warn(`MusicBrainz lookup got HTTP ${res.status} for query: ${query}`);
    return null;
  }
  const data = await res.json();
  return data?.recordings?.[0] || null;
}

function recordingToResult(recording, fallbackArtist, fallbackTitle) {
  const release = recording.releases?.[0];
  const releaseGroup = release?.['release-group'];
  return {
    artist: recording['artist-credit']?.[0]?.name || fallbackArtist,
    title: recording.title || fallbackTitle,
    album: release?.title || null,
    date: release?.date || recording['first-release-date'] || null,
    comment: recording.id ? `MusicBrainz: https://musicbrainz.org/recording/${recording.id}` : null,
    recordingId: recording.id || null,
    releaseGroupId: releaseGroup?.id || null,
    releaseId: release?.id || null,
  };
}

// Never throws — resolves null on any network error, non-200, empty result
// set, or parse failure, same graceful-degradation convention as every other
// external call in this app. `album`/`date`/`comment` are the fields
// src/youtube.js's applyMetadataTags actually writes into the file (mp4's
// muxer only round-trips a fixed whitelist of tag names — confirmed
// empirically that arbitrary keys like a raw MusicBrainz ID get silently
// dropped, so `comment` carries a link back to the full MusicBrainz record
// rather than flattening fields that wouldn't survive anyway).
// `releaseGroupId`/`releaseId` are for fetchCoverArt below, not written as
// tags themselves. genre/tags/ISRC were tried and dropped: confirmed
// empirically that MusicBrainz's recording-search response never carries
// them without a second per-recording lookup (`inc=genres+tags+isrcs`), and
// that second call came back empty even for huge, obviously-catalogued
// songs (Akon, the Beatles) — not worth another rate-limited request for a
// field that's realistically always empty.
//
// MusicBrainz enforces ~1 req/sec and answers a 503 when that's exceeded —
// confirmed empirically: the exact same query that 200s in isolation 503s
// when fired right after another request. That 503 used to be treated
// identically to "no match," silently losing enrichment on real downloads
// even for huge, obviously-catalogued songs. One retry after a short wait
// (respecting `Retry-After` if MusicBrainz sends one) covers it without a
// general-purpose backoff/queue library this app makes exactly one of these
// calls per download.
//
// Tries a strict exact-phrase match first (as before); only when that finds
// nothing does it fall back to the relaxed query, and only trusts *that*
// result when titleSimilarity clears the threshold above. The artist clause
// is never relaxed — a wrong artist match is a much worse failure than a
// wrong title, and this app already has a confirmed artist from the
// download modal, so there's no reason to guess at it here too.
async function lookupRecording(artist, title, { fetchImpl = fetch, delayImpl = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  if (!artist || !title) return null;
  try {
    const strictRecording = await runRecordingQuery(buildQuery(artist, title), fetchImpl, delayImpl);
    if (strictRecording) return recordingToResult(strictRecording, artist, title);

    const relaxedRecording = await runRecordingQuery(buildRelaxedQuery(artist, title), fetchImpl, delayImpl);
    if (relaxedRecording && titleSimilarity(title, relaxedRecording.title || '') >= TITLE_SIMILARITY_THRESHOLD) {
      return recordingToResult(relaxedRecording, artist, title);
    }
    return null;
  } catch (err) {
    log.warn(`MusicBrainz lookup threw for "${artist} - ${title}":`, err.message);
    return null;
  }
}

// Real album art, not just text fields — the Cover Art Archive (run by the
// Internet Archive, keyed by MusicBrainz release/release-group MBIDs) is a
// separate host from the MusicBrainz API itself, not subject to its 1/sec
// rate limit. Tries the release-group's front image first (the "canonical"
// one for the release as a whole, confirmed empirically to resolve even when
// the specific release linked to the recording is an obscure compilation),
// falling back to the specific release's own front image. Never throws —
// resolves null on any failure, same enrichment-only contract as
// lookupRecording; a missing cover must never fail an otherwise-successful
// download.
async function fetchCoverArt(releaseGroupId, releaseId, { fetchImpl = fetch } = {}) {
  const candidateUrls = [
    releaseGroupId && `https://coverartarchive.org/release-group/${releaseGroupId}/front`,
    releaseId && `https://coverartarchive.org/release/${releaseId}/front`,
  ].filter(Boolean);
  for (const url of candidateUrls) {
    try {
      const res = await fetchImpl(url);
      if (!res.ok) continue;
      const buffer = Buffer.from(await res.arrayBuffer());
      if (!buffer.length) continue;
      return { buffer, contentType: res.headers?.get?.('content-type') || 'image/jpeg' };
    } catch (err) {
      // A plain non-ok (no cover art for this release) is expected and not
      // logged — this is only a real network/parse problem, worth knowing
      // about if cover art keeps silently not showing up.
      log.warn(`Cover art fetch failed for ${url}:`, err.message);
    }
  }
  return null;
}

module.exports = { lookupRecording, fetchCoverArt, buildQuery, buildRelaxedQuery, titleSimilarity, escapeLucene, USER_AGENT };
