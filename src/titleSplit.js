// Shared "Artist - Title" parsing, used by both src/songIndex.js (library
// filenames) and src/server.js (YouTube video titles, see the YouTube-download
// fallback in docs/youtube-fallback.md) — same convention, same edge cases.

// Requires whitespace around the hyphen so a hyphen inside a name (e.g.
// "a-ha", "Blink-182") isn't mistaken for the artist/title separator.
function splitArtistTitle(text) {
  const match = String(text).match(/^(.+?)\s+-\s+(.+)$/);
  if (!match) return null;
  return { artist: match[1].trim(), title: match[2].trim() };
}

// Strips a trailing "(...)"/"[...]" marker whose contents match one of
// `keywords` (case-insensitive substring) — e.g. "(Karaoke Version)" for
// library filenames, "(Official Audio)" for YouTube titles. Strips
// repeatedly in case more than one such marker is stacked.
function stripTrailingBracketedSuffix(text, keywords) {
  let result = text;
  for (;;) {
    const match = result.match(/\s*[([]([^()[\]]*)[)\]]\s*$/u);
    if (!match) return result;
    const inner = match[1].toLowerCase();
    if (!keywords.some((kw) => inner.includes(kw))) return result;
    result = result.slice(0, match.index).trim();
  }
}

// Strips every "(...)"/"[...]" bracket group whose contents match one of
// `keywords`, anywhere in the string — not just one anchored at the very
// end. Confirmed live against a real YouTube search result that
// stripTrailingBracketedSuffix misses: "Umbrella (Orange Version) (Official
// Music Video) ft. JAŸ-Z" has plain trailing text (the ft. credit) after its
// last bracket, so the end-anchored version never even attempts a strip —
// this one removes "(Official Music Video)" regardless of what follows it.
function stripBracketedSuffixesAnywhere(text, keywords) {
  return String(text)
    .replace(/[([]([^()[\]]*)[)\]]/gu, (whole, inner) => (keywords.some((kw) => inner.toLowerCase().includes(kw)) ? '' : whole))
    .replace(/\s+/g, ' ')
    .trim();
}

module.exports = { splitArtistTitle, stripTrailingBracketedSuffix, stripBracketedSuffixesAnywhere };
