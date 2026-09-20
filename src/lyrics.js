// src/lyrics.js
const { log } = require('./log');

const LRCLIB_SEARCH_URL = 'https://lrclib.net/api/search';
const GENIUS_SEARCH_URL = 'https://api.genius.com/search';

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

// Genius's lyrics containers can nest other tags (line-annotation <a>s,
// nested <div>s for the annotation UI) but never another
// data-lyrics-container div — a non-greedy regex would stop at the first
// inner </div> (an annotation wrapper) and truncate the lyrics, so this
// counts div open/close tags from each marker to find its real matching
// close. Small self-contained scan, not general HTML parsing — no new
// dependency added for it (see docs/superpowers/specs/2026-09-20-lyrics-design.md).
function extractLyricsContainers(html) {
  const containers = [];
  const markerRe = /<div[^>]*data-lyrics-container="true"[^>]*>/g;
  let markerMatch;
  while ((markerMatch = markerRe.exec(html))) {
    const contentStart = markerMatch.index + markerMatch[0].length;
    const tagRe = /<div\b[^>]*>|<\/div>/g;
    tagRe.lastIndex = contentStart;
    let depth = 1;
    let contentEnd = html.length;
    let tagMatch;
    while ((tagMatch = tagRe.exec(html))) {
      depth += tagMatch[0] === '</div>' ? -1 : 1;
      if (depth === 0) {
        contentEnd = tagMatch.index;
        break;
      }
    }
    containers.push(html.slice(contentStart, contentEnd));
    markerRe.lastIndex = contentEnd;
  }
  return containers;
}

const HTML_ENTITIES = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' };

function decodeHtmlEntities(text) {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (full, entity) => {
    if (entity[0] === '#') {
      const isHex = entity[1] === 'x' || entity[1] === 'X';
      const code = parseInt(isHex ? entity.slice(2) : entity.slice(1), isHex ? 16 : 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    return HTML_ENTITIES[entity.toLowerCase()] ?? full;
  });
}

function containerToPlainText(containerHtml) {
  const withBreaks = containerHtml.replace(/<br\s*\/?>/gi, '\n');
  return decodeHtmlEntities(withBreaks.replace(/<[^>]+>/g, '')).trim();
}

async function fetchFromGenius(artist, title, fetchImpl, geniusApiToken) {
  const searchUrl = `${GENIUS_SEARCH_URL}?${new URLSearchParams({ q: `${artist} ${title}` })}`;
  const searchRes = await fetchImpl(searchUrl, { headers: { Authorization: `Bearer ${geniusApiToken}` } });
  if (!searchRes.ok) return null;
  const searchData = await searchRes.json();
  const url = searchData?.response?.hits?.[0]?.result?.url;
  if (!url) return null;

  const pageRes = await fetchImpl(url);
  if (!pageRes.ok) return null;
  const html = await pageRes.text();
  const containers = extractLyricsContainers(html);
  if (!containers.length) return null;
  const lyrics = containers.map(containerToPlainText).join('\n\n').trim();
  return lyrics ? { lyrics, source: 'genius' } : null;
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
  if (!geniusApiToken) return null;
  try {
    return await fetchFromGenius(artist, title, fetchImpl, geniusApiToken);
  } catch (err) {
    log.warn(`Genius lookup threw for "${artist} - ${title}":`, err.message);
    return null;
  }
}

module.exports = { fetchLyrics, buildLrclibUrl, extractLyricsContainers };
