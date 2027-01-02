const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { writeJsonAtomic } = require('./atomicWrite');
const { log } = require('./log');
const { paths } = require('./paths');
const { mergeKey } = require('./artistCatalog');

// Artist photos for the desktop catalogue, from Wikimedia Commons: the pictures
// there are free to use and to store, as long as author and licence are named
// (the page shows them). Wikidata says which picture belongs to which artist.

const DEFAULT_CACHE_DIR = path.join(paths.cacheDir, 'artist-photos');
const USER_AGENT = 'karaoke-app (self-hosted karaoke app)';
const TIMEOUT_MS = 10_000;
const MAX_BYTES = 8 * 1024 * 1024;
const RETRY_MISS_MS = 30 * 24 * 60 * 60 * 1000; // someone may have added a photo by then
const DEFAULT_BACKOFF_MS = 60_000;
const EXTENSIONS = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const PHOTO_FILE = /^[0-9a-f]{40}\.(jpg|png|webp)$/;

const plainText = (html) => String(html ?? '').replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/\s+/g, ' ').trim();

class ArtistPhotos {
  #cacheDir;
  #fetch;
  #now;
  #known = new Map(); // merge key -> promise of a photo or null
  #queue = Promise.resolve(); // one lookup at a time: Wikimedia limits how fast one may ask
  #pausedUntil = 0;

  constructor({ cacheDir = DEFAULT_CACHE_DIR, fetchImpl = fetch, now = Date.now } = {}) {
    this.#cacheDir = cacheDir;
    this.#fetch = fetchImpl;
    this.#now = now;
  }

  // { file, author, license, page } or null. Never rejects.
  find(name) {
    const key = mergeKey(name);
    let result = this.#known.get(key);
    if (!result) {
      result = this.#load(key, name).catch((err) => {
        this.#known.delete(key); // no connection or asked too often: try again next time
        log.warn(`No artist photo for "${name}":`, err.message);
        return null;
      });
      this.#known.set(key, result);
    }
    return result;
  }

  // The path of a stored photo, or null for anything that isn't one.
  filePath(file) {
    return PHOTO_FILE.test(file) ? path.join(this.#cacheDir, file) : null;
  }

  async #load(key, name) {
    const id = crypto.createHash('sha1').update(key).digest('hex');
    const infoPath = path.join(this.#cacheDir, `${id}.json`);
    const saved = await fs.readFile(infoPath, 'utf8').then(JSON.parse).catch(() => null);
    if (saved && (saved.photo || this.#now() - saved.checkedAt < RETRY_MISS_MS)) return saved.photo;
    const lookup = this.#queue.then(() => this.#download(id, name));
    this.#queue = lookup.catch(() => {});
    const photo = await lookup;
    await writeJsonAtomic(infoPath, { name, photo, checkedAt: this.#now() });
    return photo;
  }

  async #get(url) {
    if (this.#now() < this.#pausedUntil) throw new Error('waiting, Wikimedia was asked too often');
    const res = await this.#fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.status === 429 || res.status === 503) {
      this.#pausedUntil = this.#now() + (Number(res.headers.get('retry-after')) * 1000 || DEFAULT_BACKOFF_MS);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
  }

  async #query(host, params) {
    const body = await (await this.#get(`https://${host}/w/api.php?${new URLSearchParams({ format: 'json', ...params })}`)).json();
    if (body.error) throw new Error(body.error.info);
    return body;
  }

  async #download(id, name) {
    const picture = await this.#findPicture(name);
    if (!picture) return null;
    const { query } = await this.#query('commons.wikimedia.org', {
      action: 'query', titles: `File:${picture}`, prop: 'imageinfo', iiprop: 'url|extmetadata', iiurlwidth: 1280, iiextmetadatafilter: 'Artist|LicenseShortName',
    });
    const info = Object.values(query.pages)[0]?.imageinfo?.[0];
    if (!info) return null;
    if (!/^https:\/\/[a-z]+\.wikimedia\.org\//.test(info.thumburl)) throw new Error(`unexpected picture address ${info.thumburl}`);
    const res = await this.#get(info.thumburl);
    const extension = EXTENSIONS[res.headers.get('content-type')?.split(';')[0]];
    if (!extension || Number(res.headers.get('content-length')) > MAX_BYTES) return null;
    const file = `${id}.${extension}`;
    await fs.mkdir(this.#cacheDir, { recursive: true });
    await fs.writeFile(path.join(this.#cacheDir, file), Buffer.from(await res.arrayBuffer()));
    return {
      file,
      author: plainText(info.extmetadata?.Artist?.value) || null,
      license: plainText(info.extmetadata?.LicenseShortName?.value) || null,
      page: info.descriptionurl,
    };
  }

  // Only an entry with exactly this name and a MusicBrainz artist id (P434),
  // so neither the city of Boston nor a song called "Queen".
  async #findPicture(name) {
    const { search } = await this.#query('www.wikidata.org', {
      action: 'wbsearchentities', search: name, language: /\p{Script=Cyrillic}/u.test(name) ? 'ru' : 'en', type: 'item', limit: 10,
    });
    if (!search.length) return null;
    const { entities } = await this.#query('www.wikidata.org', {
      action: 'wbgetentities', ids: search.map((s) => s.id).join('|'), props: 'claims|labels|aliases', languages: 'en|de|ru|uk|mul',
    });
    const wanted = mergeKey(name);
    for (const { id } of search) {
      const { claims = {}, labels = {}, aliases = {} } = entities[id] ?? {};
      const names = [...Object.values(labels), ...Object.values(aliases).flat()].map((n) => mergeKey(n.value));
      const picture = claims.P18?.[0].mainsnak.datavalue?.value;
      if (picture && claims.P434 && names.includes(wanted)) return picture;
    }
    return null;
  }
}

module.exports = { ArtistPhotos };
