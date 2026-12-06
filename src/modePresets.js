const fs = require('node:fs/promises');
const path = require('node:path');
const { log } = require('./log');
const { paths } = require('./paths');

// User-created mode presets — saved via the "Save current as new mode"
// action in the Modes modal (public/app.js), distinct from the hardcoded
// built-in list in src/modes.js. Lives in /data (not .cache/), same
// not-disposable convention as src/settingsPersistence.js: an admin's named
// presets are real configuration, not a regenerable cache.
const DEFAULT_PRESETS_PATH = path.join(paths.dataDir, 'mode-presets.json');

async function loadCustomPresets(presetsPath = DEFAULT_PRESETS_PATH) {
  try {
    const parsed = JSON.parse(await fs.readFile(presetsPath, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    if (err.code !== 'ENOENT') log.warn(`Failed to read ${presetsPath} — starting with no custom mode presets:`, err.message);
    return []; // missing/corrupt file — first boot, or hand-edited away — start empty
  }
}

async function saveCustomPresets(presets, presetsPath = DEFAULT_PRESETS_PATH) {
  await fs.mkdir(path.dirname(presetsPath), { recursive: true });
  await fs.writeFile(presetsPath, JSON.stringify(presets, null, 2), 'utf8');
}

// Slugifies the name for a stable, readable id and de-dupes against existing
// ids (two presets named "Party" both get valid, distinct ids) — 'custom-'
// prefix keeps these ids from ever colliding with a built-in preset's id
// (see src/modes.js) or the client-only 'customized' pseudo-mode id.
function makePresetId(name, existingIds) {
  const slug = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const base = `custom-${slug || 'preset'}`;
  let id = base;
  let n = 2;
  while (existingIds.includes(id)) id = `${base}-${n++}`;
  return id;
}

// Same in-memory-object-plus-fs-backing shape as src/settings.js's Settings
// class: one shared instance, mutated through add()/remove(), each write
// persisted to disk before resolving.
class CustomModePresets {
  #presets;
  #path;

  constructor(presets = [], presetsPath = DEFAULT_PRESETS_PATH) {
    this.#presets = presets;
    this.#path = presetsPath;
  }

  static async load(presetsPath = DEFAULT_PRESETS_PATH) {
    return new CustomModePresets(await loadCustomPresets(presetsPath), presetsPath);
  }

  list() {
    return [...this.#presets];
  }

  async add(name, settings) {
    const preset = { id: makePresetId(name, this.#presets.map((p) => p.id)), name, custom: true, settings };
    this.#presets = [...this.#presets, preset];
    await saveCustomPresets(this.#presets, this.#path);
    return preset;
  }

  // Returns false (no throw) for an unknown id — including any built-in
  // preset's id, which never lives in this store — so the route handler can
  // turn that into a plain 404.
  async remove(id) {
    const next = this.#presets.filter((p) => p.id !== id);
    if (next.length === this.#presets.length) return false;
    this.#presets = next;
    await saveCustomPresets(this.#presets, this.#path);
    return true;
  }
}

module.exports = { CustomModePresets, loadCustomPresets, saveCustomPresets, makePresetId, DEFAULT_PRESETS_PATH };
