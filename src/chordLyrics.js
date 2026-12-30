// Lyrics from chord sites (akkordov.net, MyChords, AmDm), the fallback behind
// lrclib in src/lyrics.js. They cover Russian songs well and need no token.
// Each site has one page per artist that links every song, so a lookup is two
// requests: artist page, then the matching song. Their search pages are off
// limits (robots.txt), the pages used here are not.
const { setTimeout: sleep } = require('node:timers/promises');
const { log } = require('./log');

const TIMEOUT_MS = 10000;
const TOTAL_TIMEOUT_MS = 15_000; // for all sites: a YouTube download waits for the lyrics
const USER_AGENT = 'Mozilla/5.0 (compatible; karaoke-app)';
const AMDM_CRAWL_DELAY_MS = 5000; // from its robots.txt
const MIN_LINES = 6; // fewer is a stub page, not a song

// The sites' own URL spelling, which differs from src/transliterate.js (х, ц, щ).
const SLUG_MAP = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l',
  м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'c', ч: 'ch', ш: 'sh',
  щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya', ß: 'ss',
};

function slug(artist, separator) {
  return artist.toLowerCase()
    .replace(/[а-яёß]/g, (char) => SLUG_MAP[char])
    .normalize('NFKD').replace(/[^\x00-\x7f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim().replaceAll(' ', separator);
}

function normalizeTitle(title) {
  return title.toLowerCase().replace(/\(.*?\)|\[.*?\]|(?<!\p{L})feat\..*/gu, '').replaceAll('ё', 'е')
    .normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '');
}

// Exact after normalizing: a missing text is better than another song's text.
function sameTitle(a, b) {
  const normalized = normalizeTitle(a);
  return normalized !== '' && normalized === normalizeTitle(b);
}

const HTML_ENTITIES = {
  amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ', laquo: '«', raquo: '»', ndash: '–', mdash: '—', hellip: '…',
};

function decodeHtmlEntities(text) {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (full, entity) => {
    if (entity[0] !== '#') return HTML_ENTITIES[entity.toLowerCase()] ?? full;
    const isHex = /^#x/i.test(entity);
    const code = parseInt(entity.slice(isHex ? 2 : 1), isHex ? 16 : 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : full;
  });
}

// --- Chord sheet -> plain lyrics ---

// JavaScript's \w and \b only know ASCII, so Cyrillic needs these spelled out.
const NOT_WORD = String.raw`[^\p{L}\p{N}_]`;
const CHORD = String.raw`[A-H][#b♯♭]?(?:maj|min|dim|aug|sus|add|m|M|\+|-)*\d*(?:(?:sus|add|maj|b|#|\+|-)\d+)*[+-]?(?:bass)?(?:\/[A-H][#b]?\d*)?`;
const CHORD_TOKEN_RE = new RegExp(String.raw`^(?:${CHORD}(?:-${CHORD})*|[x×х\/.\-\d]+|N\.?C\.?)$`);
const TAB_LINE_RE = /^(?=(?:[^-]*-){4})[eBGDAEH]?[-\d|hpbrx/\\~\s]+$/;
const CHORUS = 'припев|chorus|refrain|refr';
const CHORUS_RE = new RegExp(`^(?:${CHORUS})`, 'i');
const HEADING_RE = new RegExp(
  String.raw`^${NOT_WORD}*(?:\d+${NOT_WORD}*)?(${CHORUS}|куплет|проигрыш|вступление|интро|соло|кода|бридж|концовка|`
  + String.raw`verse|strophe|intro|outro|bridge|solo|coda|instrumental)(?![\p{L}\p{N}_])(?:\s*[&+\/]\s*[\p{L}\p{N}_]+)?`
  + String.raw`[\s\d.]*(?:[:\-–\/]\s*(.*)|${NOT_WORD}*)$`, 'iu');
// "2 раза" can be part of a sentence, so outside brackets it only counts after a heading.
const REPEAT_MARK_RE = /(?:^|[\s([|/])[\s([|/]*(?:[xх×]\s*\d+|\d+\s*[xх×]|(?<=[([|/]\s*)\d+\s*раза?)[\s)\]|/]*$/i;
const HEADING_REPEAT_RE = /[\s([|/]+(?:[xх×]\s*\d+|\d+\s*(?:раза?|[xх×]))[\s)\]|/]*:?$/i;

// Checked word by word: one regex for the whole line backtracks exponentially.
function isChordLine(line) {
  return line.split(/[\s|\\,:;()~*]+/).every((token) => token === '' || (token.length <= 30 && CHORD_TOKEN_RE.test(token)));
}

// A bare "chorus" heading is replaced by the chorus text.
function cleanSheet(html) {
  const text = decodeHtmlEntities(html
    .replace(/<(\w+)[^>]*class="[^"]*(?:chord|accord__symbol)[^"]*"[^>]*>(?:<span>)?[^<]*(?:<\/span>)?<\/\1>/g, '')
    .replace(/<br\s*\/?>|<\/(?:div|p)>/g, '\n')
    .replace(/<[^>]+>/g, ''));
  const blocks = [];
  let current = { isChorus: false, lines: [] };
  let chorusKnown = false;
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.replace(/\s+/g, ' ').trim();
    if (TAB_LINE_RE.test(line)) continue;
    const heading = HEADING_RE.exec(line) || HEADING_RE.exec(line.replace(HEADING_REPEAT_RE, ''));
    if (heading) {
      blocks.push(current);
      current = { isChorus: CHORUS_RE.test(heading[1]), lines: [] };
      line = heading[2] || '';
    } else if (!line && (current.lines.length || (current.isChorus && chorusKnown))) {
      blocks.push(current); // without lines: a bare "chorus" marker, the next lines are a verse
      current = { isChorus: false, lines: [] };
    }
    // ponytail: a "x2" mark is only removed, the line is not repeated
    line = line.replace(REPEAT_MARK_RE, '');
    if (/\p{L}/u.test(line) && !isChordLine(line)) {
      // A sheet that leaves a gap below its first chorus heading does so for all of them.
      if (current.isChorus && !current.lines.length && !current.gap) chorusKnown = true;
      current.lines.push(line);
    } else if (!rawLine.trim()) {
      current.gap = true;
    }
  }
  blocks.push(current);

  const out = [];
  let chorus = [];
  for (const { isChorus, lines } of blocks) {
    if (isChorus && lines.length) chorus = lines;
    const shown = isChorus ? chorus : lines;
    if (shown.length) out.push(shown.join('\n'));
  }
  return out.join('\n\n');
}

function extractSheet(page) {
  const pre = /<pre\b[^>]*>([\s\S]*?)<\/pre>/.exec(page);
  if (pre) return pre[1];
  const start = /<div class="w-words__text"[^>]*>/.exec(page);
  if (!start) return '';
  // The lines can hold nested divs, so count to the matching </div>.
  const from = start.index + start[0].length;
  const tagRe = /<div\b|<\/div>/g;
  tagRe.lastIndex = from;
  let depth = 1;
  let tag;
  while ((tag = tagRe.exec(page))) {
    depth += tag[0] === '</div>' ? -1 : 1;
    if (depth === 0) return page.slice(from, tag.index);
  }
  return '';
}

// --- Sites: each lists an artist's songs as { title, url } ---

const SITES = [
  {
    name: 'akkordov',
    separator: '-',
    artistUrl: (s) => `https://akkordov.net/akkordi/${s}`,
    links: (page) => [...page.matchAll(/"@type":"MusicRecording"[^{}]*?"name":"((?:[^"\\]|\\.)*)","url":"(https:\/\/akkordov\.net\/[^"]+)"/g)]
      .map((m) => ({ title: JSON.parse(`"${m[1]}"`), url: m[2] })),
  },
  {
    name: 'mychords',
    separator: '-',
    artistUrl: (s) => `https://mychords.net/ru/${s}`,
    links: (page) => [...page.matchAll(/class="b-listing__item__link"\s+href="(\/[^"]+)"[^>]*>([^<]+)/g)]
      .map((m) => ({ title: decodeHtmlEntities(m[2]).trim().replace(/^.*? - /, ''), url: `https://mychords.net${m[1]}` })),
  },
  {
    name: 'amdm',
    separator: '_',
    delayMs: AMDM_CRAWL_DELAY_MS,
    artistUrl: (s) => `https://amdm.ru/akkordi/${s}/`,
    links: (page) => [...page.matchAll(/href="(?:(?:https?:)?\/\/amdm\.ru)?(\/akkordi\/[a-z0-9_]+\/\d+\/[^"]+)"[^>]*>([^<]+)/g)]
      .map((m) => ({ title: decodeHtmlEntities(m[2]).trim(), url: `https://amdm.ru${m[1]}` })),
  },
];

const nextSlot = new Map(); // site name -> earliest time of its next request

async function getPage(site, url, fetchImpl, wait, deadline) {
  const now = Date.now();
  if (now >= deadline) throw new Error('out of time');
  if (site.delayMs) {
    const slot = Math.max(now, nextSlot.get(site.name) || 0);
    if (slot >= deadline) throw new Error('out of time');
    nextSlot.set(site.name, slot + site.delayMs);
    if (slot > now) await wait(slot - now);
  }
  const res = await fetchImpl(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(Math.max(1, Math.min(TIMEOUT_MS, deadline - Date.now()))) });
  if (res.ok) return res.text();
  if (res.status !== 404) log.warn(`${site.name} answered HTTP ${res.status} for ${url}`);
  return '';
}

// Never throws: a site that fails is logged and the next one is asked.
async function fetchFromChordSites(artist, title, fetchImpl = fetch, wait = sleep) {
  const deadline = Date.now() + TOTAL_TIMEOUT_MS;
  for (const site of SITES) {
    const artistSlug = slug(artist, site.separator);
    if (!artistSlug) return null;
    try {
      const links = site.links(await getPage(site, site.artistUrl(artistSlug), fetchImpl, wait, deadline));
      // Artist pages also link popular songs by others (AmDm shows only those for an artist it doesn't know).
      const match = links.find((link) => link.url.includes(`/${artistSlug}/`) && sameTitle(link.title, title));
      if (!match) continue;
      const lyrics = cleanSheet(extractSheet(await getPage(site, match.url, fetchImpl, wait, deadline)));
      if (lyrics.split('\n').length >= MIN_LINES) return { lyrics, source: site.name };
    } catch (err) {
      log.warn(`${site.name} lookup threw for "${artist} - ${title}":`, err.message);
    }
  }
  return null;
}

module.exports = { fetchFromChordSites, cleanSheet, sameTitle, slug };
