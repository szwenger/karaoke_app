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

  remove(id) {
    const before = this.#items.length;
    this.#items = this.#items.filter((item) => item.id !== id);
    if (this.#items.length === before) return false;
    this.#emitChange();
    return true;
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
