// "New version available": asks GitHub for the newest release and, on an
// installed Windows copy, downloads and starts its setup program.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { log } = require('./log');

const REPO = 'szwenger/karaoke_app';
const LATEST_URL = `https://api.github.com/repos/${REPO}/releases/latest`; // drafts and pre-releases are left out
const DOWNLOAD_PREFIX = `https://github.com/${REPO}/releases/download/`;
const RELEASE_PREFIX = `https://github.com/${REPO}/releases/`;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const RETRY_INTERVAL_MS = 15 * 60 * 1000; // after a failed check, e.g. no internet yet
const VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;

function isNewer(candidate, current) {
  const a = VERSION_RE.exec(candidate);
  const b = VERSION_RE.exec(current);
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i += 1) {
    if (Number(a[i]) !== Number(b[i])) return Number(a[i]) > Number(b[i]);
  }
  return false;
}

class UpdateChecker {
  #current;
  #assetSuffix;
  #fetch;
  #tmpDir;
  #checkedAt = -Infinity;
  #validFor = 0;
  #update = null;

  // assetSuffix: which release file this copy can install itself, or null
  // (Linux packages, a source checkout), see platform.getUpdateAssetSuffix.
  constructor({ current, assetSuffix = null, fetchImpl = fetch, tmpDir = path.join(os.tmpdir(), 'karaoke-update') }) {
    this.#current = current;
    this.#assetSuffix = assetSuffix;
    this.#fetch = fetchImpl;
    this.#tmpDir = tmpDir;
  }

  // Never throws. Resolves { version, url, setup } for a newer release, else null.
  async check(now = Date.now()) {
    if (now - this.#checkedAt < this.#validFor) return this.#update;
    this.#checkedAt = now;
    this.#validFor = RETRY_INTERVAL_MS;
    try {
      const res = await this.#fetch(LATEST_URL, {
        headers: { accept: 'application/vnd.github+json', 'user-agent': 'karaoke-app' },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return this.#update; // 404: no release is published
      const release = await res.json();
      this.#update = this.#parse(release);
      this.#validFor = CHECK_INTERVAL_MS;
    } catch (err) {
      log.info?.(`Update check failed: ${err.message}`);
    }
    return this.#update;
  }

  #parse(release) {
    const version = String(release.tag_name).replace(/^v/, '');
    if (!isNewer(version, this.#current) || !String(release.html_url).startsWith(RELEASE_PREFIX)) return null;
    const asset = this.#assetSuffix && release.assets?.find((a) => a.name.endsWith(this.#assetSuffix));
    const sha256 = /^sha256:([0-9a-f]{64})$/.exec(asset?.digest || '')?.[1];
    // Without a checksum to verify, the release page is offered instead.
    const installable = sha256 && asset.browser_download_url.startsWith(DOWNLOAD_PREFIX);
    return { version, url: release.html_url, setup: installable ? { url: asset.browser_download_url, sha256 } : null };
  }

  // Downloads the setup program and resolves its path once the checksum matches.
  async download() {
    const setup = this.#update?.setup;
    if (!setup) throw new Error('this update cannot be installed automatically');
    const res = await this.#fetch(setup.url, { signal: AbortSignal.timeout(30 * 60_000) });
    if (!res.ok) throw new Error(`the download failed (HTTP ${res.status})`);
    // Emptied first, so old setup programs (about 100 MB each) don't pile up.
    await fs.promises.rm(this.#tmpDir, { recursive: true, force: true });
    await fs.promises.mkdir(this.#tmpDir, { recursive: true });
    // tray.ps1 recognises a running update by this name.
    const file = path.join(this.#tmpDir, `karaoke-queue-${this.#update.version}-setup.exe`);
    const hash = crypto.createHash('sha256');
    const hasher = new Transform({ transform(chunk, _encoding, done) { hash.update(chunk); done(null, chunk); } });
    await pipeline(Readable.fromWeb(res.body), hasher, fs.createWriteStream(file));
    if (hash.digest('hex') !== setup.sha256) {
      await fs.promises.rm(file, { force: true });
      throw new Error('the downloaded file is damaged');
    }
    return file;
  }
}

module.exports = { UpdateChecker, isNewer };
