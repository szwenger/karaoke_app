const test = require('node:test');
const assert = require('node:assert/strict');
const { Settings } = require('../src/settings');

const DEFAULT_STATE = {
  restrictQueueControlsToAdmin: false,
  autoAdvance: true,
  restrictPlaybackControlsToAdmin: false,
  showNowPlayingBar: true,
  showThumbnailInNowPlayingBar: true,
  nowPlayingFullscreenEnabled: true,
  youtubeDownloadsEnabled: true,
  restrictDownloadsToAdmin: false,
  installBannerEnabled: false,
  idleOverlayTemplate: 'rich',
  intermissionSeconds: 0,
  intermissionOnSkip: true,
  intermissionMuted: false,
  idleScreenMuted: false,
  singerIdentityDisplay: 'off',
  showQueueEta: false,
  showModeSelector: false,
  confirmDuplicateQueueAdd: false,
  allowHideThumbnailsToggle: false,
  logServerStats: true,
  showPartyStats: false,
  showRecommendations: false,
  showLibraryBrowse: false,
  showPersonalStats: false,
  requireSingerIdentity: false,
  allowRemoveOwnSong: false,
  duplicateVersionPicker: true,
  thumbnailsEnabled: true,
  thumbnailExtractionEnabled: true,
  thumbnailExtractionEnabledMemory: true,
  showAdminPinInQrModal: false,
  russianTransliterationSearch: true,
  showSearchResultDetails: false,
  showSearchResultChannel: true,
  showSearchResultDuration: true,
  catalogueEnabled: false,
  artistPhotosEnabled: true,
  searchFiltersEnabled: false,
  queueOrderMode: 'fifo',
  restrictPlaybackSlidersToAdmin: true,
  showJoinQrDuringPlayback: false,
  favoritesEnabled: false,
  favoriteStarBadge: true,
  lyricsEnabled: true,
};

test('defaults: everything open/on except queue/playback control restriction, which starts open', () => {
  const settings = new Settings();
  assert.deepEqual(settings.getState(), DEFAULT_STATE);
});

test('update() merges only the given keys, leaving others untouched', () => {
  const settings = new Settings();
  const events = [];
  settings.on('change', (state) => events.push(state));

  const afterFirst = settings.update({ restrictQueueControlsToAdmin: true });
  assert.deepEqual(afterFirst, { ...DEFAULT_STATE, restrictQueueControlsToAdmin: true });

  const afterSecond = settings.update({ autoAdvance: false });
  assert.deepEqual(afterSecond, { ...DEFAULT_STATE, restrictQueueControlsToAdmin: true, autoAdvance: false });

  assert.deepEqual(events, [
    { ...DEFAULT_STATE, restrictQueueControlsToAdmin: true },
    { ...DEFAULT_STATE, restrictQueueControlsToAdmin: true, autoAdvance: false },
  ]);
});

test('update() can change multiple keys in one call', () => {
  const settings = new Settings();
  const result = settings.update({ restrictQueueControlsToAdmin: true, autoAdvance: false });
  assert.deepEqual(result, { ...DEFAULT_STATE, restrictQueueControlsToAdmin: true, autoAdvance: false });
});

test('update() can change the new playback-controls/now-playing-bar settings', () => {
  const settings = new Settings();
  const result = settings.update({
    restrictPlaybackControlsToAdmin: true,
    showNowPlayingBar: false,
    showThumbnailInNowPlayingBar: false,
  });
  assert.deepEqual(result, {
    ...DEFAULT_STATE,
    restrictPlaybackControlsToAdmin: true,
    showNowPlayingBar: false,
    showThumbnailInNowPlayingBar: false,
  });
});

test('update() rejects non-boolean values without applying any change in the same call', () => {
  const settings = new Settings();
  assert.throws(() => settings.update({ restrictQueueControlsToAdmin: 'yes' }), RangeError);
  assert.throws(() => settings.update({ autoAdvance: 1 }), RangeError);
  assert.throws(() => settings.update({ restrictPlaybackControlsToAdmin: 'yes' }), RangeError);
  assert.throws(() => settings.update({ showNowPlayingBar: 1 }), RangeError);
  assert.throws(() => settings.update({ showThumbnailInNowPlayingBar: 'nope' }), RangeError);
  // A bad field alongside a good one should apply neither.
  assert.throws(() => settings.update({ autoAdvance: false, restrictQueueControlsToAdmin: 'nope' }), RangeError);
  assert.deepEqual(settings.getState(), DEFAULT_STATE);
});

test('update() can change the YouTube-download settings', () => {
  const settings = new Settings();
  const result = settings.update({ youtubeDownloadsEnabled: false, restrictDownloadsToAdmin: true });
  assert.deepEqual(result, {
    ...DEFAULT_STATE,
    youtubeDownloadsEnabled: false,
    restrictDownloadsToAdmin: true,
  });
  assert.throws(() => settings.update({ youtubeDownloadsEnabled: 'nope' }), RangeError);
  assert.throws(() => settings.update({ restrictDownloadsToAdmin: 1 }), RangeError);
});

test('update() rejects unknown keys and non-object input', () => {
  const settings = new Settings();
  assert.throws(() => settings.update({ notARealSetting: true }), RangeError);
  assert.throws(() => settings.update(null), RangeError);
  assert.throws(() => settings.update('nope'), RangeError);
});

test('update() can change installBannerEnabled', () => {
  const settings = new Settings();
  const result = settings.update({ installBannerEnabled: true });
  assert.deepEqual(result, { ...DEFAULT_STATE, installBannerEnabled: true });
  assert.throws(() => settings.update({ installBannerEnabled: 'nope' }), RangeError);
});

test('showModeSelector defaults to false and can be turned on; rejects non-boolean', () => {
  const settings = new Settings();
  assert.equal(settings.getState().showModeSelector, false);
  const result = settings.update({ showModeSelector: true });
  assert.deepEqual(result, { ...DEFAULT_STATE, showModeSelector: true });
  assert.throws(() => settings.update({ showModeSelector: 'yes' }), RangeError);
});

test('confirmDuplicateQueueAdd defaults to false and can be turned on; rejects non-boolean', () => {
  const settings = new Settings();
  assert.equal(settings.getState().confirmDuplicateQueueAdd, false);
  const result = settings.update({ confirmDuplicateQueueAdd: true });
  assert.deepEqual(result, { ...DEFAULT_STATE, confirmDuplicateQueueAdd: true });
  assert.throws(() => settings.update({ confirmDuplicateQueueAdd: 'yes' }), RangeError);
});

test('allowHideThumbnailsToggle defaults to false and can be turned on; rejects non-boolean', () => {
  const settings = new Settings();
  assert.equal(settings.getState().allowHideThumbnailsToggle, false);
  const result = settings.update({ allowHideThumbnailsToggle: true });
  assert.deepEqual(result, { ...DEFAULT_STATE, allowHideThumbnailsToggle: true });
  assert.throws(() => settings.update({ allowHideThumbnailsToggle: 'yes' }), RangeError);
});

test('logServerStats defaults to true, showPartyStats/showRecommendations default to false; all reject non-boolean', () => {
  const settings = new Settings();
  assert.equal(settings.getState().logServerStats, true);
  assert.equal(settings.getState().showPartyStats, false);
  assert.equal(settings.getState().showRecommendations, false);
  const result = settings.update({ logServerStats: false, showPartyStats: true, showRecommendations: true });
  assert.deepEqual(result, { ...DEFAULT_STATE, logServerStats: false, showPartyStats: true, showRecommendations: true });
  assert.throws(() => settings.update({ logServerStats: 'yes' }), RangeError);
  assert.throws(() => settings.update({ showPartyStats: 'yes' }), RangeError);
  assert.throws(() => settings.update({ showRecommendations: 'yes' }), RangeError);
});

test('turning thumbnailsEnabled off forces thumbnailExtractionEnabled off too, and back on restores its prior value', () => {
  const settings = new Settings();

  // Off while extraction was on: extraction is force-disabled, not just
  // greyed out (the one deliberate exception to the usual dependency-card
  // convention, see settings.js's own comment).
  settings.update({ thumbnailsEnabled: false });
  assert.equal(settings.getState().thumbnailExtractionEnabled, false);

  // Back on: restores true, since that's what it was before being forced off.
  settings.update({ thumbnailsEnabled: true });
  assert.equal(settings.getState().thumbnailExtractionEnabled, true);

  // An admin had explicitly turned extraction off first, independent of the
  // parent — off/on the parent again must restore that explicit choice, not
  // reset to the true default.
  settings.update({ thumbnailExtractionEnabled: false });
  settings.update({ thumbnailsEnabled: false });
  assert.equal(settings.getState().thumbnailExtractionEnabled, false);
  settings.update({ thumbnailsEnabled: true });
  assert.equal(settings.getState().thumbnailExtractionEnabled, false);
});

test('constructor applies valid overrides (e.g. from config.local.json\'s defaultSettings) on top of DEFAULTS', () => {
  const settings = new Settings({ installBannerEnabled: true, autoAdvance: false });
  assert.deepEqual(settings.getState(), { ...DEFAULT_STATE, installBannerEnabled: true, autoAdvance: false });
});

test('constructor silently drops unknown/invalid overrides rather than throwing', () => {
  const settings = new Settings({ installBannerEnabled: 'yes', notARealSetting: true });
  assert.deepEqual(settings.getState(), DEFAULT_STATE);
});

test('constructor with no overrides behaves like the no-arg case', () => {
  const settings = new Settings(undefined);
  assert.deepEqual(settings.getState(), DEFAULT_STATE);
});

test('catalogueEnabled defaults to false and rejects non-boolean', () => {
  const settings = new Settings();
  assert.equal(settings.getState().catalogueEnabled, false);
  assert.equal(settings.update({ catalogueEnabled: true }).catalogueEnabled, true);
  assert.throws(() => settings.update({ catalogueEnabled: 'yes' }), RangeError);
});

test('searchFiltersEnabled defaults to false and rejects non-boolean', () => {
  const settings = new Settings();
  assert.equal(settings.getState().searchFiltersEnabled, false);
  assert.equal(settings.update({ searchFiltersEnabled: true }).searchFiltersEnabled, true);
  assert.throws(() => settings.update({ searchFiltersEnabled: 'yes' }), RangeError);
});
