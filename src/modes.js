const { DEFAULTS } = require('./settings');

// Every Settings flag except showModeSelector itself — that one's a meta
// "how does the app start" toggle, not a party-behavior setting, so a preset
// must never overwrite it (selecting a preset would otherwise silently turn
// the Mode Selector back off for next time). See src/settings.js.
const MODE_SETTINGS_KEYS = Object.keys(DEFAULTS).filter((key) => key !== 'showModeSelector');

function pick(obj, keys) {
  return Object.fromEntries(keys.map((key) => [key, obj[key]]));
}

// Presets are configuration data, not code — adding a future mode (Party
// mode / Family mode / whatever, see docs/feedback.md section 6) means
// appending another object here, nothing else in the app needs to change.
// `nameKey`/`descriptionKey` are i18n keys (see public/i18n.js's `modes.*`
// entries), not raw strings — same convention as every other user-facing
// string in this app.
const MODE_PRESETS = [
  {
    id: 'non-stop-karaoke',
    nameKey: 'modes.nonStopKaraoke.name',
    descriptionKey: 'modes.nonStopKaraoke.description',
    // Literally the app's real defaults — this preset IS "current/classic
    // behavior" by construction (see CLAUDE.md's Settings entry and
    // docs/feedback.md section 6, which already named intermissionSeconds: 0
    // "Non-stop Karaoke" before this feature existed).
    settings: pick(DEFAULTS, MODE_SETTINGS_KEYS),
  },
];

// `pick` is also exported so server.js can build a *custom* preset's
// `settings` snapshot from live Settings state the same way this file builds
// the built-in ones above — same MODE_SETTINGS_KEYS filter, one definition.
module.exports = { MODE_PRESETS, MODE_SETTINGS_KEYS, pick };
