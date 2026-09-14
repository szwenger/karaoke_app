const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');

class ConflictError extends Error {}

// Server-authoritative FIFO queue. Reorder is race-safe by construction: it
// takes the full set of current item ids and rejects if that set doesn't
// exactly match what the server currently holds (i.e. something else changed
// the queue since the client last fetched it), rather than trusting
// client-supplied positions.
class Queue extends EventEmitter {
  #items = [];

  add(songId, addedBy, avatar, deviceId) {
    const item = {
      id: crypto.randomUUID(),
      songId,
      addedBy: addedBy ?? null,
      avatar: avatar ?? null,
      // Hidden per-device id (see public/app.js's getDeviceId(), src/statsLog.js)
      // — distinct from addedBy/avatar, which are self-reported display
      // fields prone to name collisions. Used for stats attribution
      // accuracy, not shown anywhere in the UI.
      deviceId: deviceId ?? null,
      addedAt: Date.now(),
    };
    this.#items.push(item);
    this.#emitChange();
    return item;
  }

  // Read-only lookup by id — used by the "remove my own song" permission
  // check (see src/server.js's DELETE /api/queue/:id), which needs to see an
  // item's deviceId before deciding whether to bypass the admin gate.
  get(id) {
    return this.#items.find((item) => item.id === id) ?? null;
  }

  remove(id) {
    const before = this.#items.length;
    this.#items = this.#items.filter((item) => item.id !== id);
    if (this.#items.length === before) return false;
    this.#emitChange();
    return true;
  }

  // Drops queued items whose song no longer exists in the library (e.g. a
  // rescan found the backing file gone) — same "drop what's gone" convention
  // PlaybackOrchestrator#tryAdvance already uses at play time, applied here
  // so a stale entry doesn't just sit in the queue until someone taps it and
  // hits a 404.
  pruneMissingSongs(validSongIds) {
    const before = this.#items.length;
    this.#items = this.#items.filter((item) => validSongIds.has(item.songId));
    if (this.#items.length !== before) this.#emitChange();
  }

  reorder(orderedIds) {
    const currentIds = this.#items.map((item) => item.id);
    const sameSet =
      orderedIds.length === currentIds.length &&
      new Set(orderedIds).size === orderedIds.length &&
      currentIds.every((id) => orderedIds.includes(id));
    if (!sameSet) {
      throw new ConflictError('Reorder does not match the current queue — refetch and retry.');
    }
    const byId = new Map(this.#items.map((item) => [item.id, item]));
    this.#items = orderedIds.map((id) => byId.get(id));
    this.#emitChange();
    return this.snapshot();
  }

  snapshot() {
    return this.#items.map((item) => ({ ...item }));
  }

  #emitChange() {
    this.emit('change', this.snapshot());
  }
}

module.exports = { Queue, ConflictError };
