const { EventEmitter } = require('node:events');

// In-memory, like everything else in this app (see plan.md) — resets to
// defaults on restart, no persistence needed. Defaults to "open to
// everyone" per explicit user request: queue reorder/remove start
// unrestricted, and an admin can restrict them to admin-only, not the
// other way around.
class Settings extends EventEmitter {
  #restrictQueueControlsToAdmin = false;

  getState() {
    return { restrictQueueControlsToAdmin: this.#restrictQueueControlsToAdmin };
  }

  setRestrictQueueControlsToAdmin(value) {
    if (typeof value !== 'boolean') {
      throw new RangeError('restrictQueueControlsToAdmin must be a boolean');
    }
    this.#restrictQueueControlsToAdmin = value;
    this.emit('change', this.getState());
    return this.getState();
  }
}

module.exports = { Settings };
