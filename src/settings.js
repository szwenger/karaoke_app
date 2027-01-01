const { EventEmitter } = require('node:events');
const { log } = require('./log');

// This class itself is in-memory only, same as everything else in this app
// (see plan.md) — it never touches disk. Durable persistence across a
// restart is layered on top of it by the caller: main() in src/server.js
// seeds the constructor from src/settingsPersistence.js's saved snapshot and
// re-saves it on every 'change' event, so this class doesn't need to know
// persistence exists at all.
const DEFAULTS = {
  // Open to everyone by default, per explicit user request: queue
  // reorder/remove start unrestricted, and an admin can restrict them to
  // admin-only, not the other way around.
  restrictQueueControlsToAdmin: false,
  // Auto-advance the queue when a song ends (or when the queue goes from
  // empty to non-empty) is the karaoke-night default; an admin can turn it
  // off to require an explicit "Next" press between songs instead — see
  // src/playbackOrchestrator.js, which is the actual consumer of this flag.
  autoAdvance: true,
  // Same open-by-default, admin-can-restrict shape as restrictQueueControlsToAdmin
  // above, but for play/pause/next — added by explicit request. Deliberately
  // does NOT cover speed/key, which stay unconditionally admin-only (that
  // wasn't part of the ask).
  restrictPlaybackControlsToAdmin: false,
  // Bottom "now playing" mini-player: an admin can hide it entirely, or just
  // hide the thumbnail within it (e.g. if album art turns out distracting on
  // the TV-adjacent control laptop) without losing the bar itself.
  showNowPlayingBar: true,
  showThumbnailInNowPlayingBar: true,
  // Tapping the cover (in the bar, or its queue-row stand-in when the bar is
  // hidden) opens a full-screen now-playing view with a flip-to-reveal-metadata
  // cover — independent of showNowPlayingBar since the queue's own now-playing
  // row cover is a valid trigger too when the bar is off.
  nowPlayingFullscreenEnabled: true,
  // Two independent flags, not one, for the YouTube-download fallback (see
  // src/youtube.js) — explicit user request: a full kill switch (off means
  // off for everyone, including admins, not just "restricted") plus a
  // separate open-by-default/admin-can-restrict flag for the download
  // action specifically, same shape as the other restrict* flags above.
  // Search/preview is only gated by the enabled flag; only the actual
  // download is gated by the restrict flag.
  youtubeDownloadsEnabled: true,
  restrictDownloadsToAdmin: false,
  // "Add to Home Screen" nudge banner (see initInstallBanner() in
  // public/app.js) — default OFF by explicit request, unlike every other
  // flag above. The banner itself already has real per-viewer suppression
  // (dismissed/standalone checks in localStorage), but the request was for
  // an admin opt-in rather than an opt-out, so this starts closed rather
  // than open like the others.
  installBannerEnabled: false,
  // Which HTML/CSS template (src/idleOverlayTemplates.js) the live "up
  // next" panel on the idle/in-between-songs screen uses — see
  // src/idleOverlay.js and CLAUDE.md's idle-screen entry. 'rich' is the
  // fuller party-vibe design (kicker, connected-count pill, big "up next"
  // display); 'minimal' shows the same underlying data with no decorative
  // framing. Both only ever show data the app actually has right now (see
  // that file's own comments on the `addedBy` field) — this setting picks
  // presentation, not which fields are real.
  idleOverlayTemplate: 'rich',
  // Seconds of intermission (idle screen shown, with a "Non-stop Karaoke"
  // 0 meaning "current/classic behavior" — no pause at all) between one
  // song ending and the next auto-starting. 0 is deliberately the default:
  // this app's original, simplest behavior must stay reachable as a named,
  // one-setting choice as more features get layered on top, not something
  // you have to reconstruct by disabling several other things (see
  // docs/feedback.md section 6 and CLAUDE.md's Settings entry for the
  // broader "mode preset" principle this is the first concrete instance
  // of). Only takes effect when autoAdvance is also on and the queue
  // actually has a next song — see PlaybackOrchestrator's #startIntermission.
  intermissionSeconds: 0,
  // Whether an explicit skip (next(), see src/playbackOrchestrator.js) goes
  // through the configured intermission like a natural end-of-song does,
  // instead of cutting straight to the next song — explicit request. Only
  // matters when intermissionSeconds > 0; with the default 0 there's no
  // intermission for either path to go through anyway. Default on, since
  // that's the actual behavior asked for; an admin can flip it back to the
  // original instant-skip.
  intermissionOnSkip: true,
  // Silences the idle screen's baked-in ambient audio bed (see AMBIENT_VOLUME
  // in src/idleScreen.js) during an intermission instead of fading it in/out
  // — the bed itself is muxed into the idle video at bake time and isn't
  // live-editable, but mpv's `volume` property is (same mechanism
  // #startIntermission's fade already drives), so muting needs no rebake.
  // Off by default: same classic-behavior-stays-reachable principle as
  // intermissionSeconds: 0 above.
  intermissionMuted: false,
  // Same idea as intermissionMuted above, but for every other time the idle
  // screen shows its ambient audio bed — empty queue, boot, and auto-advance
  // off (see PlaybackOrchestrator#refreshIdleScreen) — cases intermissionMuted
  // deliberately doesn't cover, since that one only ever applies during the
  // pause an active intermission creates. Off by default, same
  // classic-behavior-stays-reachable principle.
  idleScreenMuted: false,
  // Whether/how the queue UI shows who added each song (Queue.add's
  // addedBy/avatar fields — see docs/feedback.md 1.1). 'off' (default)
  // keeps the queue exactly as it looked before this feature existed; an
  // admin opts in and picks which field(s) to show. Same
  // classic-behavior-stays-reachable-as-one-named-default principle as
  // intermissionSeconds: 0 above.
  singerIdentityDisplay: 'off',
  // Lets a guest see their own queue position + a rough ETA (personal menu,
  // see public/app.js's computeMyQueueStatus()) — off by default, admin
  // opt-in, same shape as installBannerEnabled: it's new UI surface, not a
  // classic behavior to preserve, so it doesn't get the open-by-default
  // treatment restrictQueueControlsToAdmin etc. get.
  showQueueEta: false,
  // Gates the pre-launch Mode Selector (see src/modes.js) — off by default,
  // explicit request: opening the browser must behave exactly as it does
  // today unless an admin opts in. Deliberately excluded from every mode
  // preset's own `settings` object (see modes.js's MODE_SETTINGS_KEYS) so
  // applying a preset can never silently turn this back off.
  showModeSelector: false,
  // Whether re-adding a song that's already in the queue asks for
  // confirmation first (see queueSong() in public/app.js, shared by local
  // search tap-to-add and the YouTube modal's "use existing" button). Off by
  // default so tap-to-add stays instant (docs/feedback.md 1.4); an admin
  // opts in to add the extra step.
  confirmDuplicateQueueAdd: false,
  // Reveals a personal, per-device "hide song thumbnails" toggle (stored in
  // that browser's own localStorage, see public/app.js) in the settings
  // sheet's "This device" group — off by default, admin opt-in, same shape
  // as showQueueEta. The personal choice itself is independent of this flag
  // once made: toggling this off/on again doesn't reset it, it only shows or
  // hides the control (explicit request — a guest shouldn't have to re-hide
  // thumbnails every time an admin flips this).
  allowHideThumbnailsToggle: false,
  // Stats/recommendations (src/statsLog.js, docs/superpowers/specs — the
  // 2026-09-13 metadata/stats design). logServerStats is a pure background
  // logging switch (no UI surface of its own), so it defaults ON — unlike
  // the two below, there's nothing to "reveal" by turning it on, and off
  // means stats/recommendations just never accumulate data. showPartyStats/
  // showRecommendations are new UI surfaces and default OFF, admin opt-in,
  // same shape as showQueueEta/showModeSelector.
  logServerStats: true,
  showPartyStats: false,
  showRecommendations: false,
  // Full-library browse (Recently added / Most played sorts, docs/feedback.md
  // live-party feedback) below the recommendations panel — same admin-opt-in
  // shape as showRecommendations right above it.
  showLibraryBrowse: false,
  // Same shape as showPartyStats — admin opt-in, off by default — but gates
  // the per-device "Your Stats" panel instead. Explicit request: personal
  // stats used to be always-on/unconditional, which cluttered the settings
  // sheet for a party where the admin doesn't want that surface at all.
  showPersonalStats: false,
  // Guest identity (docs/feedback.md 1.1) — two independent flags, same
  // open-by-default-except-new-surface split used everywhere else in this
  // file. requireSingerIdentity forces the account-name modal on first join
  // (see public/app.js's initAccountModal "required mode") before it's just
  // an opt-in settings-sheet picker; off by default so an existing party's
  // flow is unchanged unless an admin turns it on. allowRemoveOwnSong lets a
  // guest remove a queue item whose deviceId matches their own device
  // (src/queue.js's Queue.get/deviceId), regardless of
  // restrictQueueControlsToAdmin — off by default, since it's new exposure,
  // not classic behavior to preserve.
  requireSingerIdentity: false,
  allowRemoveOwnSong: false,
  // Cross-file "same song, different karaoke channel" duplicate grouping +
  // picker (see docs/superpowers/specs/2026-09-15-duplicate-version-detection-design.md)
  // — default ON since it's meant to help every guest by default; the escape
  // hatch is turning it off if the fuzzy-matching heuristic misfires on a
  // real library, unlike the opt-in-reveal flags elsewhere in this file.
  duplicateVersionPicker: true,
  // Global "show song thumbnails at all" switch — every thumbnail in the
  // app (search/queue/recommendations/picker, one shared render path, see
  // public/app.js's songThumbHtml), not just search despite this flag's
  // former name (lazyThumbnailsEnabled — renamed because it leaked the
  // "extraction is lazy" implementation detail into a name that also wrongly
  // implied "just search"). Default on since it's classic behavior to
  // preserve, same shape as duplicateVersionPicker above.
  thumbnailsEnabled: true,
  // Child of thumbnailsEnabled: gates only the on-the-go extraction that
  // GET /api/songs/:id/thumbnail does on a cache miss (src/thumbnails.js) —
  // off still serves whatever's already cached (e.g. from "Optimize
  // library"), it just stops spawning ffmpeg live mid-party. Default on,
  // same classic-behavior-preserved shape. Unlike every other
  // parent/child pair in this file (parent off just greys the child out in
  // the UI, see updateSettingsDependencies() in public/app.js — the child's
  // stored value is never touched), thumbnailsEnabled is a hard "no
  // thumbnails" switch: turning it off also forces this off (see update()
  // below), since leaving extraction silently enabled underneath a
  // fully-hidden feature serves no purpose. thumbnailExtractionEnabledMemory
  // is what lets turning thumbnailsEnabled back on restore whatever this was
  // explicitly set to beforehand, instead of resetting to the default.
  thumbnailExtractionEnabled: true,
  // Not a real setting of its own — no UI control, never read by any
  // feature directly. Exists purely as update()'s scratch space for the
  // thumbnailsEnabled/thumbnailExtractionEnabled pair described above.
  thumbnailExtractionEnabledMemory: true,
  // The in-app "Scan to join" QR modal (public/index.html's qr-modal, opened
  // from the "This device" group — reachable by every guest, not just an
  // admin) shows the admin PIN alongside the QR code so a phone that's
  // already in the room can read it off without walking up to the TV. off
  // hides that block client-side *and* omits the pin field server-side (see
  // GET /api/admin/display-info) — an admin opting out of guests being able
  // to self-promote via that modal. Default off: with it on, every guest can
  // become admin, which defeats all the admin-only settings.
  showAdminPinInQrModal: false,
  // Lets a Latin-letter query match a Cyrillic title/artist via a
  // precomputed transliterated field (src/transliterate.js, e.g. "Lazarev"
  // finds "Лазарев") — default ON, same shape as duplicateVersionPicker: it
  // only helps by default, the escape hatch is turning it off if it ever
  // produces an unwanted match.
  russianTransliterationSearch: true,
  // Extra per-row metadata line (channel folder + duration) in song rows with
  // an add action (public/app.js's songItemHtml — search results and
  // recommendations). Parent off by default: the row must look exactly like
  // it did before this existed. The two children use the normal grey-out-only
  // dependency pattern and default on, so flipping just the parent shows both.
  showSearchResultDetails: false,
  showSearchResultChannel: true,
  showSearchResultDuration: true,
  // Artist catalogue (book button in the header → full-page A-Z artist index,
  // docs/superpowers/specs/2026-09-17-catalogue-design.md). New UI surface, so
  // admin opt-in and off by default, same shape as showPartyStats.
  catalogueEnabled: false,
  // Main-search channel/compilation filters (CLAUDE.md's "Next up" #2, see
  // public/app.js's filterSongsForDisplay) — a filter icon next to the search
  // box lets each guest hide individual channels and/or compilations from
  // their own search results. This flag only gates whether the filter icon
  // itself is shown; the actual choices are per-guest/per-device (localStorage,
  // same as allowHideThumbnailsToggle's hide-thumbnails choice) and have no
  // admin-facing per-filter toggle. New UI surface, off by default, same shape
  // as showPartyStats/catalogueEnabled.
  searchFiltersEnabled: false,
  // Queue fairness (docs/feedback.md 1.2, src/queue.js's Queue#add) — 'fifo'
  // (default) keeps the classic "whoever taps first plays first" behavior;
  // 'round-robin' inserts a new song right after the last song from anyone
  // who has queued fewer songs than this singer, so one enthusiastic guest
  // can't front-load the whole queue. Only changes where NEW songs land —
  // manual admin drag-reorder (Queue#reorder) is completely unaffected by
  // this setting, by design.
  queueOrderMode: 'fifo',
  // Groups Speed/Key/Volume in the queue screen behind one restriction,
  // replacing the previous unconditional "speed/key are always admin-only,
  // guests just see them disabled" behavior — explicit request: a guest who
  // can't use them shouldn't see a dead control at all. Default true, since
  // that matches the real behavior these controls already had before this
  // flag existed (nothing opens up by default just because this flag was
  // added). Volume joins the same gate at launch, no separate flag.
  restrictPlaybackSlidersToAdmin: true,
  // Small "scan to join" QR badge in a screen corner while a real song is
  // playing (docs/feedback.md live-test feedback, 2026-09-20) — the baked
  // idle-screen QR only ever shows while nothing's playing, so late arrivals
  // during a song previously had nothing to scan until the next intermission.
  // New UI surface with a real (if small) on-screen footprint during actual
  // performances, so it defaults off like every other opt-in reveal flag in
  // this file, e.g. showRecommendations/catalogueEnabled above.
  showJoinQrDuringPlayback: false,
  // Global (no accounts) favorites — a star on every song row plus a
  // "Favorites only" Browse sort (src/favorites.js). New UI surface added to
  // every row for every guest, so it defaults off/admin opt-in, same shape
  // as catalogueEnabled/searchFiltersEnabled above.
  favoritesEnabled: false,
  // Child toggle of favoritesEnabled — only meaningful while that's on. A
  // small star badge on every favorited row (search/recommendations/browse/
  // catalogue), separate from desktop's clickable toggle star, so mobile
  // (which has no per-row star at all, see attachLongPressFavorite) still
  // gets a visible "you favorited this" indicator.
  favoriteStarBadge: true,
  // Lyrics for YouTube-downloaded songs (docs/superpowers/specs/2026-09-20-lyrics-design.md,
  // src/lyrics.js/src/lyricsStore.js) — unlike favoritesEnabled/catalogueEnabled,
  // defaults ON: it adds no visible UI surface until a song actually has
  // lyrics and a guest opens the fullscreen view, unlike a star on every row.
  lyricsEnabled: true,
};

const VALIDATORS = {
  restrictQueueControlsToAdmin: (v) => typeof v === 'boolean',
  autoAdvance: (v) => typeof v === 'boolean',
  restrictPlaybackControlsToAdmin: (v) => typeof v === 'boolean',
  showNowPlayingBar: (v) => typeof v === 'boolean',
  showThumbnailInNowPlayingBar: (v) => typeof v === 'boolean',
  nowPlayingFullscreenEnabled: (v) => typeof v === 'boolean',
  youtubeDownloadsEnabled: (v) => typeof v === 'boolean',
  restrictDownloadsToAdmin: (v) => typeof v === 'boolean',
  installBannerEnabled: (v) => typeof v === 'boolean',
  idleOverlayTemplate: (v) => v === 'rich' || v === 'minimal',
  intermissionSeconds: (v) => Number.isInteger(v) && v >= 0 && v <= 30,
  intermissionOnSkip: (v) => typeof v === 'boolean',
  intermissionMuted: (v) => typeof v === 'boolean',
  idleScreenMuted: (v) => typeof v === 'boolean',
  singerIdentityDisplay: (v) => v === 'off' || v === 'name' || v === 'avatar' || v === 'both',
  showQueueEta: (v) => typeof v === 'boolean',
  showModeSelector: (v) => typeof v === 'boolean',
  confirmDuplicateQueueAdd: (v) => typeof v === 'boolean',
  allowHideThumbnailsToggle: (v) => typeof v === 'boolean',
  logServerStats: (v) => typeof v === 'boolean',
  showPartyStats: (v) => typeof v === 'boolean',
  showRecommendations: (v) => typeof v === 'boolean',
  showLibraryBrowse: (v) => typeof v === 'boolean',
  showPersonalStats: (v) => typeof v === 'boolean',
  requireSingerIdentity: (v) => typeof v === 'boolean',
  allowRemoveOwnSong: (v) => typeof v === 'boolean',
  duplicateVersionPicker: (v) => typeof v === 'boolean',
  thumbnailsEnabled: (v) => typeof v === 'boolean',
  thumbnailExtractionEnabled: (v) => typeof v === 'boolean',
  thumbnailExtractionEnabledMemory: (v) => typeof v === 'boolean',
  showAdminPinInQrModal: (v) => typeof v === 'boolean',
  russianTransliterationSearch: (v) => typeof v === 'boolean',
  showSearchResultDetails: (v) => typeof v === 'boolean',
  showSearchResultChannel: (v) => typeof v === 'boolean',
  showSearchResultDuration: (v) => typeof v === 'boolean',
  catalogueEnabled: (v) => typeof v === 'boolean',
  searchFiltersEnabled: (v) => typeof v === 'boolean',
  queueOrderMode: (v) => v === 'fifo' || v === 'round-robin',
  restrictPlaybackSlidersToAdmin: (v) => typeof v === 'boolean',
  showJoinQrDuringPlayback: (v) => typeof v === 'boolean',
  favoritesEnabled: (v) => typeof v === 'boolean',
  favoriteStarBadge: (v) => typeof v === 'boolean',
  lyricsEnabled: (v) => typeof v === 'boolean',
};

class Settings extends EventEmitter {
  #state;

  // `overrides` lets the caller change what these flags boot up as, without
  // touching the built-in DEFAULTS above — an admin can still change any of
  // them live afterward via POST /api/settings, same as always; this only
  // affects the starting point. main() in src/server.js builds `overrides`
  // by spreading config.local.json's hand-edited `defaultSettings` (see
  // src/config.js) under the previous boot's auto-saved live state (see
  // src/settingsPersistence.js) — the persisted state wins where both set
  // the same key, since it reflects what the admin actually last had live,
  // not just a static starting point. Invalid or unrecognized keys are
  // dropped with a warning rather than thrown, since both sources can be
  // hand-edited/stale (same graceful-degradation convention as loadConfig()
  // itself never throwing).
  constructor(overrides = {}) {
    super();
    this.#state = { ...DEFAULTS };
    if (overrides && typeof overrides === 'object') {
      for (const key of Object.keys(overrides)) {
        if (key in VALIDATORS && VALIDATORS[key](overrides[key])) {
          this.#state[key] = overrides[key];
        } else {
          log.warn(`Settings: ignoring invalid defaultSettings override "${key}" from config.local.json`);
        }
      }
    }
  }

  getState() {
    return { ...this.#state };
  }

  // Merges only the keys present in `partial` (like a PATCH) — validates
  // each one before applying any of them, so a request with one bad field
  // doesn't partially apply. Unknown keys are rejected rather than
  // silently ignored, to catch typos in the client.
  update(partial) {
    if (partial === null || typeof partial !== 'object') {
      throw new RangeError('settings update must be an object');
    }
    for (const key of Object.keys(partial)) {
      if (!(key in VALIDATORS)) throw new RangeError(`unknown setting: ${key}`);
      if (!VALIDATORS[key](partial[key])) throw new RangeError(`invalid value for ${key}`);
    }
    const next = { ...this.#state, ...partial };
    // Exception to the grey-out-only dependency pattern (see
    // thumbnailExtractionEnabled's own comment above): force the child off
    // with its parent, remembering the prior value so re-enabling the parent
    // restores it instead of resetting to the default.
    if ('thumbnailsEnabled' in partial && partial.thumbnailsEnabled !== this.#state.thumbnailsEnabled) {
      if (partial.thumbnailsEnabled === false) {
        next.thumbnailExtractionEnabledMemory = this.#state.thumbnailExtractionEnabled;
        next.thumbnailExtractionEnabled = false;
      } else {
        next.thumbnailExtractionEnabled = this.#state.thumbnailExtractionEnabledMemory;
      }
    }
    this.#state = next;
    this.emit('change', this.getState());
    return this.getState();
  }
}

// Exported so src/modes.js can build the "Non-Stop Karaoke" preset directly
// from these values instead of duplicating them — the preset can never drift
// from the app's actual defaults this way.
module.exports = { Settings, DEFAULTS };
