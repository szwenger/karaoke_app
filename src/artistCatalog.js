const { cyrillicToLatin } = require('./transliterate');

// Artist catalogue index (docs/superpowers/specs/2026-09-17-catalogue-design.md).
// Pure: built once per SongIndex.setSongs() — boot and every rescan — never
// per request.

// "ft." / "feat." / "featuring", preceded by whitespace or an opening
// parenthesis. Needs that leading separator rather than \b, which is
// ASCII-only in JS and wouldn't guard Cyrillic neighbors.
const FEATURED_SPLIT = /(?:\s+|\s*\()(?:feat\.?|ft\.?|featuring)\s+/iu;
// Joiners that may or may not separate two artists — "Ed Sheeran & Justin
// Bieber" vs "Simon & Garfunkel". Only applied when every piece is a known
// standalone artist (see creditNames).
const JOINER_SPLIT = /\s*[,&]\s*|\s+(?:and|и|x)\s+/iu;

function cleanPart(text) {
  // Only strip a leading "(" / trailing ")" left dangling by a feat./ft. split
  // (e.g. "Artist (ft. X)" -> "... (" + "X)"). A part with balanced
  // parentheses of its own -- "Tony Bennett (with Lady Gaga)", "(hed) p.e." --
  // must come through untouched.
  let result = text.trim();
  const opens = (s) => (s.match(/\(/gu) || []).length;
  const closes = (s) => (s.match(/\)/gu) || []).length;
  while (result.startsWith('(') && opens(result) > closes(result)) {
    result = result.slice(1).trimStart();
  }
  while (result.endsWith(')') && closes(result) > opens(result)) {
    result = result.slice(0, -1).trimEnd();
  }
  return result.replace(/\s+/gu, ' ');
}

function splitFeatured(artist) {
  return artist.split(FEATURED_SPLIT).map(cleanPart).filter(Boolean);
}

function mergeKey(name) {
  return name.normalize('NFKC').toLowerCase().replace(/ё/gu, 'е').replace(/\s+/gu, ' ').trim();
}

function creditNames(artist, knownKeys) {
  const names = [];
  for (const segment of splitFeatured(artist)) {
    const pieces = segment.split(JOINER_SPLIT).map(cleanPart).filter(Boolean);
    const splittable = pieces.length > 1 && pieces.every((piece) => knownKeys.has(mergeKey(piece)));
    names.push(...(splittable ? pieces : [segment]));
  }
  return names;
}

function isAllCaps(text) {
  return text === text.toUpperCase() && text !== text.toLowerCase();
}

// Most frequent spelling wins; on a tie a non-all-caps spelling beats an
// all-caps one; otherwise first seen (Map iteration = insertion order).
function pickDisplayName(spellings) {
  let best = null;
  let bestCount = -1;
  for (const [name, count] of spellings) {
    if (count > bestCount || (count === bestCount && isAllCaps(best) && !isAllCaps(name))) {
      best = name;
      bestCount = count;
    }
  }
  return best;
}

function sectionFor(name) {
  const first = name.charAt(0).toUpperCase();
  if (first === 'Ё') return 'Е';
  if (first >= 'А' && first <= 'Я') return first;
  // NFD only for Latin: it would also decompose Й into И + breve.
  const latin = first.normalize('NFD').charAt(0);
  if (latin >= 'A' && latin <= 'Z') return latin;
  return '#';
}

// A-Z (0-25), А-Я (26-57), # last.
function sectionRank(section) {
  if (section === '#') return 1000;
  const code = section.charCodeAt(0);
  return code <= 90 ? code - 65 : 26 + (code - 0x410);
}

const SPECIAL_RANK = { unknown: 1, compilations: 2 };

function buildArtistCatalog(songs) {
  // A "known standalone artist" is the whole primary (pre-"ft.") segment of
  // at least one song.
  const knownKeys = new Set();
  for (const song of songs) {
    const artist = song.artist?.trim();
    if (song.isCompilation || !artist) continue;
    const [primary] = splitFeatured(artist);
    if (primary) knownKeys.add(mergeKey(primary));
  }

  const groups = new Map();
  function groupFor(key, init) {
    let group = groups.get(key);
    if (!group) {
      group = { ...init, spellings: new Map(), songs: [] };
      groups.set(key, group);
    }
    return group;
  }

  for (const song of songs) {
    if (song.isCompilation) {
      groupFor(`special:compilations:${song.channel}`, { special: 'compilations', name: song.channel }).songs.push(song);
      continue;
    }
    const artist = song.artist?.trim();
    if (!artist) {
      groupFor('special:unknown', { special: 'unknown', name: null }).songs.push(song);
      continue;
    }
    const credited = new Set();
    for (const name of creditNames(artist, knownKeys)) {
      const key = `artist:${mergeKey(name)}`;
      if (credited.has(key)) continue;
      credited.add(key);
      const group = groupFor(key, { special: null, name: null });
      group.spellings.set(name, (group.spellings.get(name) || 0) + 1);
      group.songs.push(song);
    }
  }

  const artists = [];
  const songsByKey = new Map();
  for (const [key, group] of groups) {
    const name = group.special ? group.name : pickDisplayName(group.spellings);
    const entry = { key, name, count: group.songs.length, section: group.special ? '#' : sectionFor(name), special: group.special };
    if (name !== null) {
      const translit = cyrillicToLatin(name);
      if (translit !== name) entry.nameTranslit = translit;
    }
    artists.push(entry);
    songsByKey.set(key, group.songs.sort((a, b) => String(a.title ?? '').localeCompare(String(b.title ?? ''))));
  }
  artists.sort(
    (a, b) =>
      sectionRank(a.section) - sectionRank(b.section) ||
      (SPECIAL_RANK[a.special] || 0) - (SPECIAL_RANK[b.special] || 0) ||
      String(a.name ?? '').localeCompare(String(b.name ?? '')),
  );
  return { artists, songsByKey };
}

module.exports = { buildArtistCatalog, splitFeatured, mergeKey, sectionFor };
