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

  // orderMode ('fifo', the default, or 'round-robin' — see Settings'
  // queueOrderMode) only changes where a NEW item is inserted; it never
  // touches items already in the queue, so it composes cleanly with
  // whatever an admin last did via reorder() below.
  add(songId, addedBy, avatar, deviceId, orderMode = 'fifo') {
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
    if (orderMode === 'round-robin') {
      this.#items.splice(this.#roundRobinInsertIndex(item), 0, item);
    } else {
      this.#items.push(item);
    }
    this.#emitChange();
    return item;
  }

  // "Round" = how many-th song this singer has added, counting only items
  // currently in the queue (1 for a singer's first still-queued song, 2 for
  // their second, etc). A new item is inserted right after the last item
  // whose round is <= its own round — i.e. after everyone's Nth song before
  // anyone's (N+1)th. Items with no deviceId (no identity known) each count
  // as their own singer-of-one, so they stay FIFO relative to each other
  // without being unfairly lumped together.
  #roundRobinInsertIndex(newItem) {
    const priorSameSinger = newItem.deviceId
      ? this.#items.filter((i) => i.deviceId === newItem.deviceId).length
      : 0;
    const newRound = priorSameSinger + 1;

    const counts = new Map();
    let insertIndex = 0;
    this.#items.forEach((item, idx) => {
      let round = 1;
      if (item.deviceId) {
        round = (counts.get(item.deviceId) ?? 0) + 1;
        counts.set(item.deviceId, round);
      }
      if (round <= newRound) insertIndex = idx + 1;
    });
    return insertIndex;
  }

  // Puts back what src/queuePersistence.js saved before a restart.
  restore(items) {
    this.#items = [...items];
    this.#emitChange();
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

  // A song whose file was renamed has a new id; keep its place in the queue.
  replaceSong(oldId, newId) {
    if (oldId === newId || !this.#items.some((item) => item.songId === oldId)) return;
    this.#items = this.#items.map((item) => (item.songId === oldId ? { ...item, songId: newId } : item));
    this.#emitChange();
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
