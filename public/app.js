(function () {
  'use strict';

  // ---- Pure helpers (exported at the bottom for node:test; no DOM here) ----

  function escapeHtml(str) {
    return String(str ?? '').replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    })[ch]);
  }

  function formatSpeed(speed) {
    return `${speed.toFixed(2)}x`;
  }

  function formatKey(semitones) {
    if (semitones === 0) return '0';
    return semitones > 0 ? `+${semitones}` : `${semitones}`;
  }

  // 0 is "Non-stop Karaoke" (see src/settings.js) — spelled out rather than
  // just "0s" so the slider's own value label makes that meaning obvious
  // without needing to also read the row's static label text. `nonStopLabel`
  // is passed in (translated, at the DOM call site) rather than hardcoded,
  // so this stays a pure, i18n-free function testable under node:test like
  // formatSpeed/formatKey above — it isn't itself English text baked in.
  function formatIntermission(seconds, nonStopLabel = 'Non-stop') {
    return seconds === 0 ? nonStopLabel : `${seconds}s`;
  }

  function songLabel(song) {
    return song.artist ? `${song.artist} — ${song.title}` : song.title;
  }

  // Search results, browse, recommendations, and the catalogue each fetch
  // their own song array and render it via the shared songItemHtml() below —
  // this merges every array that comes through any of those four into one
  // id->song map, so a row's edit-metadata action can look its song up
  // regardless of which surface rendered it (see attachAddToQueueHandler).
  function rememberSongsById(map, songs) {
    for (const song of songs) map.set(song.id, song);
    return map;
  }

  // ---- Library-duplicate matching ----
  //
  // Deliberately an exact match after normalizing case/diacritics/punctuation
  // rather than fuzzy scoring — the candidate list already comes from Fuse.js
  // (see checkForDuplicate() below, which queries GET /api/songs?q=), so this
  // just decides which of those candidates is really the same song. A fuzzy
  // threshold here would risk flagging "Wonderwall (Acoustic)" as a duplicate
  // of "Wonderwall", which isn't the failure mode this is guarding against.
  function normalizeForMatch(str) {
    return String(str ?? '')
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  }

  function findMatchingSong(songs, artist, title) {
    const wantArtist = normalizeForMatch(artist);
    const wantTitle = normalizeForMatch(title);
    return songs.find((s) => normalizeForMatch(s.artist) === wantArtist && normalizeForMatch(s.title) === wantTitle) || null;
  }

  // ---- Duplicate-version collapsing (search results only show one card per
  // group of confident duplicates — see src/duplicateDetection.js)

  // Collapses songs sharing a non-null duplicateGroupId down to one
  // representative per group (whichever one appears first — the list is
  // already relevance-ordered by Fuse.js server-side), preserving the
  // relative order of every other song. A no-op when `enabled` is false, so
  // the setting being off means search behaves exactly as it did before this
  // feature existed.
  function collapseDuplicatesForDisplay(songs, enabled) {
    if (!enabled) return songs;
    const seenGroupIds = new Set();
    const result = [];
    for (const song of songs) {
      if (!song.duplicateGroupId) {
        result.push(song);
        continue;
      }
      if (seenGroupIds.has(song.duplicateGroupId)) continue;
      seenGroupIds.add(song.duplicateGroupId);
      result.push(song);
    }
    return result;
  }

  // Runs requests of which only the newest counts: an older one that answers
  // late resolves to null instead of its value (or its error).
  function createLatestOnly() {
    let newest = 0;
    let loading = false;
    return {
      isLoading: () => loading,
      cancel() {
        newest += 1;
        loading = false;
      },
      async run(request) {
        newest += 1;
        const id = newest;
        loading = true;
        try {
          const value = await request();
          return id === newest ? { value } : null;
        } catch (err) {
          if (id !== newest) return null;
          throw err;
        } finally {
          if (id === newest) loading = false;
        }
      },
    };
  }

  // ---- Main-search filters (settings.searchFiltersEnabled) — per-guest/per-device channel + compilation filtering of
  // main search results only (not the catalogue, not recommendations).

  // Pure filter, no-op (returns songs as-is) when neither filter is active —
  // so a guest who's never touched the controls sees search behave exactly
  // as it did before this feature existed.
  function filterSongsForDisplay(songs, filterState) {
    const { hiddenChannels, hideCompilations, hideYoutubeDownloads } = filterState;
    if ((!hiddenChannels || hiddenChannels.length === 0) && !hideCompilations && !hideYoutubeDownloads) return songs;
    const hidden = new Set(hiddenChannels);
    return songs.filter((song) => {
      if (hideCompilations && song.isCompilation) return false;
      // YouTube downloads get one umbrella toggle instead of individual
      // per-channel ones — hiddenChannels only
      // ever applies to a library song's channel, never a download's.
      if (song.isDownloaded) return !hideYoutubeDownloads;
      if (song.channel && hidden.has(song.channel)) return false;
      return true;
    });
  }

  // ---- Artist catalogue ----

  // Special entries arrive from GET /api/artists with name null (unknown) or
  // the bare channel name (compilations); their wording is client-side i18n.
  function artistLabel(artist, unknownText, compilationsSuffix) {
    if (artist.special === 'unknown') return unknownText;
    if (artist.special === 'compilations') return `${artist.name} ${compilationsSuffix}`;
    return artist.name;
  }

  function foldForArtistMatch(text) {
    return String(text ?? '').toLowerCase().replace(/ё/g, 'е');
  }

  // The catalogue's pinned search bar — narrows the artist list only (not the
  // main-search filters feature). Substring, not fuzzy: ~3,500 short names,
  // instant per keystroke on a phone.
  function filterArtists(artists, query, useTranslit) {
    const q = foldForArtistMatch(query).trim();
    if (!q) return artists;
    return artists.filter(
      (artist) => foldForArtistMatch(artist.label).includes(q) || (useTranslit && foldForArtistMatch(artist.nameTranslit).includes(q)),
    );
  }

  // mm:ss, used by the desktop now-playing bar's seek readout (see
  // renderNowPlaying below) — the mobile bar has no room for it and never
  // calls this. Floors/clamps so a slightly-stale elapsed computation (the
  // interval tick and the actual clock drifting a few ms apart) never
  // renders a negative or fractional value.
  function formatDuration(totalSeconds) {
    const s = Math.max(0, Math.floor(totalSeconds || 0));
    const m = Math.floor(s / 60);
    const sec = s % 60;
    return `${m}:${String(sec).padStart(2, '0')}`;
  }

  // ---- Mode-preset pure helpers (see src/modes.js and the "---- Modes
  // ----" section far below, which is the only place these are called from)

  // Parses the persisted { selectedModeId, customizedSettings } blob —
  // missing key, corrupted JSON, or a value of the wrong shape all safely
  // resolve to "nothing chosen yet" rather than ever blocking the app from
  // starting (same graceful-degradation convention as src/config.js's
  // loadConfig()).
  function parseModeState(raw) {
    const empty = { selectedModeId: null, customizedSettings: null };
    if (!raw) return empty;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return empty;
    }
    if (!parsed || typeof parsed !== 'object') return empty;
    return {
      selectedModeId: typeof parsed.selectedModeId === 'string' ? parsed.selectedModeId : null,
      customizedSettings:
        parsed.customizedSettings && typeof parsed.customizedSettings === 'object' ? parsed.customizedSettings : null,
    };
  }

  // The live settings state minus showModeSelector (a meta/startup flag, not
  // a party-behavior setting — see src/modes.js's MODE_SETTINGS_KEYS, which
  // this mirrors on the client so the two never need to be kept in sync by
  // hand).
  function buildCustomizedSnapshot(settingsState) {
    const { showModeSelector, ...rest } = settingsState;
    return rest;
  }

  // Drops any key a persisted Customized snapshot might carry that the
  // currently-running server doesn't recognize (e.g. a setting removed in a
  // later version) — applying it as-is would otherwise 400 on an "unknown
  // setting" instead of just quietly not restoring that one field.
  function filterKnownSettingsKeys(snapshot, knownKeys) {
    const known = new Set(knownKeys);
    return Object.fromEntries(Object.entries(snapshot || {}).filter(([key]) => known.has(key)));
  }

  // Inline SVG (currentColor-filled, so theme/CSS color rules apply for
  // free) instead of emoji glyphs for the transport controls — emoji glyph
  // rendering/sizing is inconsistent across platforms and looked
  // specifically bad on iPhone (reported by real testing, not assumed).
  // Shapes match the Warm Room design handoff: play/
  // pause stay solid (they sit on a solid accent circle), skip/add/remove
  // are outlined 1.7-2.2px round-cap strokes, matching every other icon in
  // that redesign.
  const ICONS = {
    play: '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M8 5.5 L18.5 12 L8 18.5 Z"/></svg>',
    pause:
      '<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4.5" height="16" rx="1.6"/><rect x="13.5" y="4" width="4.5" height="16" rx="1.6"/></svg>',
    skip: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 5 L16 12 L6 19 Z"/><line x1="18" y1="5" x2="18" y2="19"/></svg>',
    playing:
      '<svg viewBox="0 0 24 24" width="11" height="11" fill="currentColor" aria-hidden="true"><path d="M8 5 L19 12 L8 19 Z"/></svg>',
    add: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><line x1="12" y1="6" x2="12" y2="18"/><line x1="6" y1="12" x2="18" y2="12"/></svg>',
    added:
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5 L10 17.5 L19 7"/></svg>',
    download:
      '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11M7 10.5l5 5 5-5M5 20h14"/></svg>',
    remove:
      '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><line x1="6" y1="12" x2="18" y2="12"/></svg>',
    edit: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
    // fill deliberately omitted — styles.css's .favorite/.is-favorited rules
    // control it, so a single icon serves both the empty and filled state.
    favorite:
      '<svg viewBox="0 0 24 24" width="15" height="15" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="M12 3.4l2.62 5.52 6.02.7-4.4 4.18 1.14 6-5.38-2.9-5.38 2.9 1.14-6-4.4-4.18 6.02-.7z"/></svg>',
  };

  // Pure state-transition for the download/edit-metadata progress step list — the caller derives
  // `activeStep`/`doneSteps` from incoming jobProgress WS messages, this just
  // maps that onto an ordered per-step render state.
  function buildProgressSteps(stepKeys, activeStep, doneSteps) {
    return stepKeys.map((key) => ({
      key,
      state: doneSteps.includes(key) ? 'done' : key === activeStep ? 'active' : 'pending',
    }));
  }

  // Code-accurate step order.
  // Trailing 'queuing'/'finishing' steps: both routes do real work AFTER their last
  // reportProgress call — rebuilding the song record, a full songIndex
  // reindex, queue.add/pruneMissingSongs — with no step representing it, so
  // the spinner had nothing left to animate and the modal looked stuck for
  // that whole tail before it self-closed. A spinner now stays active right
  // up until the response comes back and the modal closes (src/server.js
  // reports these two the same way as every other step).
  const DOWNLOAD_PROGRESS_STEPS = ['downloading', 'metadata', 'cover', 'lyrics', 'tagging', 'queuing'];
  const EDIT_PROGRESS_STEPS = ['metadata', 'cover', 'lyrics', 'tagging', 'renaming', 'finishing'];

  const PROGRESS_STEP_LABEL_KEYS = {
    downloading: 'youtube.progressDownloading',
    metadata: 'youtube.progressMetadata',
    cover: 'youtube.progressCover',
    lyrics: 'youtube.progressLyrics',
    tagging: 'youtube.progressTagging',
    renaming: 'youtube.progressRenaming',
    queuing: 'youtube.progressQueuing',
    finishing: 'youtube.progressFinishing',
  };

  // ---- Browser-only code below; skipped entirely under node:test ----

  if (typeof document === 'undefined') {
    module.exports = {
      createLatestOnly,
      escapeHtml,
      formatSpeed,
      formatKey,
      formatIntermission,
      formatDuration,
      songLabel,
      parseModeState,
      buildCustomizedSnapshot,
      filterKnownSettingsKeys,
      normalizeForMatch,
      findMatchingSong,
      collapseDuplicatesForDisplay,
      artistLabel,
      filterArtists,
      filterSongsForDisplay,
      rememberSongsById,
      buildProgressSteps,
    };
    return;
  }

  const state = {
    queue: [],
    playback: { speed: 1, keySemitones: 0, volume: 100, muted: false },
    settings: {
      restrictQueueControlsToAdmin: false,
      autoAdvance: true,
      restrictPlaybackControlsToAdmin: false,
      showNowPlayingBar: true,
      showThumbnailInNowPlayingBar: true,
      youtubeDownloadsEnabled: true,
      restrictDownloadsToAdmin: false,
      installBannerEnabled: false,
      idleOverlayTemplate: 'rich',
      intermissionSeconds: 0,
      intermissionMuted: false,
      singerIdentityDisplay: 'off',
      showQueueEta: false,
      showModeSelector: false,
      confirmDuplicateQueueAdd: false,
      duplicateVersionPicker: true,
      thumbnailsEnabled: true,
      thumbnailExtractionEnabled: true,
      showAdminPinInQrModal: true,
      russianTransliterationSearch: true,
      showSearchResultDetails: false,
      showSearchResultChannel: true,
      showSearchResultDuration: true,
      logServerStats: true,
      showPartyStats: false,
      showRecommendations: false,
      showPersonalStats: false,
      queueOrderMode: 'fifo',
    },
    nowPlaying: null,
    // Fetched via GET /api/songs/:id on every real song change — see
    // loadNowPlayingSongMeta(). false until that fetch resolves, and reset
    // to false immediately on any song change so a stale true doesn't
    // flash the lyrics button before the new song's fetch resolves.
    nowPlayingHasLyrics: false,
    paused: false,
    // Whether the currently-playing song is favorited — nowPlaying's own WS
    // payload doesn't carry this (built at song-start time by
    // PlaybackOrchestrator, which has no favorites store access), so it's
    // fetched separately via loadNowPlayingFavoriteState() whenever the
    // playing song changes. Not known until that fetch resolves; false is
    // the safe default (an unfavorited-looking star, not a wrongly-filled one).
    nowPlayingFavorite: false,
    // Total song count, learned via one refreshLibrarySize() call at init and
    // kept in sync after a successful YouTube download — null until that
    // first fetch resolves (see renderSearchResults()'s libraryEmpty check).
    librarySize: null,
    // GET /api/host/setup; stays null on every device but the host computer.
    hostSetup: null,
    scanningFolder: false,
    lastSongs: [],
    ownerKey: null, // see loadOwnerKey()
    searchError: null, // message of the last failed search, shown in place of "no results"
    // id->song map covering every song rendered anywhere (search results,
    // browse, recommendations, catalogue) — see rememberSongsById(), used by
    // the edit-metadata action so it can look up a song regardless of which
    // of those four surfaces rendered its row.
    songsById: new Map(),
    // Collapsed search results not yet appended to #search-results — see
    // appendSearchResultsBatch()/SEARCH_RESULTS_BATCH_SIZE.
    searchResultsPending: [],
    // Same, for #search-browse-list — see appendBrowseResultsBatch().
    browseResultsPending: [],
    lastYoutubeResults: [],
    connected: false,
    // True from the moment a socket is opened up to its first 'open' event
    // (or a scheduled retry waiting to fire) — drives the connection dot's
    // subtle "connecting" breathing state, distinct from a steady
    // connected/disconnected look.
    connecting: false,
    isAdmin: false,
    adminToken: null,
    modes: [],
    modesLoaded: false,
    modeState: { selectedModeId: null, customizedSettings: null },
  };

  // Gates every desktop-only JS behavior below (keyboard shortcuts, the
  // now-playing seek readout) — checked live at the moment each matters
  // rather than cached once, so resizing across the 900px breakpoint (see
  // styles.css's "Desktop browser layout" section) doesn't leave stale
  // behavior from whichever width the page happened to load at. The mobile
  // app experience must stay byte-for-byte as it was before this redesign,
  // so nothing gated by this may run below the breakpoint.
  function isDesktopLayout() {
    return window.matchMedia('(min-width: 900px)').matches;
  }

  // Reorder/remove are open to everyone unless an admin has restricted them
  // (see src/settings.js) — an admin can always use them regardless.
  function queueControlsVisible() {
    return state.isAdmin || !state.settings.restrictQueueControlsToAdmin;
  }

  // Same shape as queueControlsVisible above, but for play/pause/skip (see
  // src/settings.js's restrictPlaybackControlsToAdmin) — a distinct setting,
  // independent of the queue-controls one.
  function playbackControlsVisible() {
    return state.isAdmin || !state.settings.restrictPlaybackControlsToAdmin;
  }

  // Same shape again, but for the Speed/Key/Volume slider group (see
  // src/settings.js's restrictPlaybackSlidersToAdmin) — used both to hide
  // the whole section for a guest who can't use it (see
  // updatePlaybackSlidersVisibility) and to decide whether the sliders
  // themselves are enabled once shown.
  function playbackSlidersVisible() {
    return state.isAdmin || !state.settings.restrictPlaybackSlidersToAdmin;
  }

  // Same shape again, but for the confirm modal's actual Download button
  // (src/settings.js's restrictDownloadsToAdmin) — search/preview itself is
  // gated only by youtubeDownloadsEnabled (a full kill switch, handled
  // separately in updateYoutubeVisibility), not by this.
  function downloadsVisible() {
    return state.isAdmin || !state.settings.restrictDownloadsToAdmin;
  }
  const t = (key) => window.i18n.t(key);
  const ADMIN_TOKEN_STORAGE_KEY = 'karaoke.adminToken';

  function loadStoredAdminToken() {
    try {
      return localStorage.getItem(ADMIN_TOKEN_STORAGE_KEY);
    } catch {
      return null; // private mode, blocked site data, etc.
    }
  }

  function setAdminToken(token) {
    state.adminToken = token;
    try {
      localStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, token);
    } catch {
      // per-viewer convenience only; fine if it doesn't persist
    }
  }

  function clearAdminToken() {
    state.adminToken = null;
    state.isAdmin = false;
    try {
      localStorage.removeItem(ADMIN_TOKEN_STORAGE_KEY);
    } catch {
      // ignore, see setAdminToken
    }
  }

  // A string body is sent as plain text, anything else as JSON.
  async function api(method, path, body, { signal } = {}) {
    const headers = {};
    const isText = typeof body === 'string';
    if (body !== undefined) headers['content-type'] = isText ? 'text/plain' : 'application/json';
    if (state.adminToken) headers.authorization = `Bearer ${state.adminToken}`;
    let res;
    let text;
    try {
      res = await fetch(path, { method, headers, body: body === undefined || isText ? body : JSON.stringify(body), signal });
      text = await res.text();
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      throw Object.assign(new Error(t('error.offline')), { status: 0 });
    }
    let data = null;
    try {
      if (text) data = JSON.parse(text);
    } catch {
      // an error page instead of JSON: res.ok below decides
    }
    if (!res.ok) {
      // A 401 on a request that carried a token means that token is no
      // longer valid (most likely: the server restarted, which invalidates
      // every in-memory token) — drop it rather than keep failing silently
      // on every subsequent admin action. A 401 with no token attached
      // (e.g. a wrong-PIN login attempt) isn't this case.
      if (res.status === 401 && state.adminToken) {
        clearAdminToken();
        updateAdminUI();
      }
      const message = (data?.code && t(data.code)) || data?.error || `${method} ${path} failed (${res.status})`;
      throw Object.assign(new Error(message), { status: res.status });
    }
    return data;
  }

  // Paints the colored portion of a <input type="range"> via the
  // --fill-start/--fill-end/--fill-color custom properties styles.css reads
  // (native range inputs have no built-in way to color "up to the thumb").
  // `centered: true` (the Key slider) fills from the midpoint outward in
  // either direction instead of from the left edge, matching a value that
  // can be negative or positive.
  function setRangeFill(input, { centered = false, color } = {}) {
    const min = Number(input.min);
    const max = Number(input.max);
    const value = Number(input.value);
    const percent = ((value - min) / (max - min)) * 100;
    const start = centered ? Math.min(50, percent) : 0;
    const end = centered ? Math.max(50, percent) : percent;
    input.style.setProperty('--fill-start', `${start}%`);
    input.style.setProperty('--fill-end', `${end}%`);
    if (color) input.style.setProperty('--fill-color', `var(${color})`);
  }

  function showToast(message) {
    const toast = document.getElementById('toast');
    toast.textContent = message;
    toast.hidden = false;
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => {
      toast.hidden = true;
    }, 3000);
  }

  // ---- Tabs ----

  function initTabs() {
    const buttons = document.querySelectorAll('.tab-button');
    buttons.forEach((btn) => {
      btn.addEventListener('click', () => {
        buttons.forEach((b) => {
          b.classList.toggle('active', b === btn);
          b.setAttribute('aria-selected', String(b === btn));
        });
        document.querySelectorAll('.tab-panel').forEach((panel) => {
          panel.classList.toggle('active', panel.id === `tab-${btn.dataset.tab}`);
        });
      });
    });
  }

  // ---- Search ----

  // Counts non-space characters only — a query of just spaces shouldn't
  // count as "2 characters typed" for the Search YouTube? prompt below.
  function nonSpaceLength(str) {
    return str.replace(/\s+/g, '').length;
  }

  // The empty-state message depends on whether a query has been typed, not
  // just on the result count, so it's derived fresh each render (and
  // re-derived on a language switch, via the i18n:applied listener below)
  // rather than being a static data-i18n string. Same for the "Search
  // YouTube?" prompt nested inside it (see index.html) — it only makes sense
  // once local search has actually come up empty for a real query.
  // Real artwork when a song has it (same GET /api/songs/:id/thumbnail
  // endpoint the now-playing bar already uses), a plain diagonal-stripe swatch
  // otherwise — most files in this library have no embedded cover art at all, so this avoids a guaranteed-404
  // image request for the common case.
  const HIDE_THUMBNAILS_KEY = 'karaoke.hideThumbnails';

  // Per-device preference, independent of settings.allowHideThumbnailsToggle
  // (which only controls whether the control revealing this is shown) —
  // once set, it stays set even if that setting is later turned off, so a
  // guest never has to re-hide thumbnails every time an admin flips it.
  function thumbnailsHiddenLocally() {
    try {
      return localStorage.getItem(HIDE_THUMBNAILS_KEY) === '1';
    } catch {
      return false;
    }
  }

  function setThumbnailsHiddenLocally(hidden) {
    try {
      if (hidden) localStorage.setItem(HIDE_THUMBNAILS_KEY, '1');
      else localStorage.removeItem(HIDE_THUMBNAILS_KEY);
    } catch {
      // per-viewer convenience only; fine if it doesn't persist
    }
  }

  function songThumbHtml(song) {
    // thumbnailsEnabled (renamed from lazyThumbnailsEnabled) is the global
    // "no thumbnails at all" switch — off skips rendering entirely. Its
    // child thumbnailExtractionEnabled (src/settings.js) is the narrower
    // escape hatch for a library where extraction-on-first-request tanks
    // search responsiveness: it leaves rendering on but stops the
    // extraction-on-request that GET /api/songs/:id/thumbnail would
    // otherwise trigger, entirely server-side (nothing to branch on here).
    //
    // Deliberately eager (plain src=, no loading="lazy", no IntersectionObserver):
    // a real repro (Ed Sheeran search, left sitting for 5+ minutes, covers never
    // appeared) traced back to native loading="lazy" reliably never firing for
    // <img>s inside #search-results, which is itself a scrolling container
    // (overflow-y: auto, not the document — see styles.css); a hand-rolled
    // IntersectionObserver replacement had the same real-world failure (still
    // depends on browser intersection timing this container apparently doesn't
    // give it). Thumbnails are small (tens of KB, cached to disk after first
    // extraction) and the server already caps concurrent ffmpeg extractions
    // (withThumbnailConcurrencyLimit in src/server.js). Every image does get
    // loaded, just a few at a time (loadThumbs).
    // onload adds .loaded to stop the CSS pulse (styles.css) — a plain
    // inline handler since there's nothing to clean up per-element and this is
    // the one shared render path for every thumbnail in the app
    // (search/queue/recommendations/picker). A failed one: see onImageError.
    if (!song.hasThumbnail || !state.settings.thumbnailsEnabled || thumbnailsHiddenLocally()) {
      return '<div class="song-thumb-placeholder" aria-hidden="true"></div>';
    }
    clearTimeout(thumbTimer);
    thumbTimer = setTimeout(loadThumbs); // once the caller has put the HTML on the page
    return `<img class="song-thumb" data-src="/api/songs/${encodeURIComponent(song.id)}/thumbnail" alt="" onload="this.classList.add('loaded')" />`;
  }

  // A browser opens only 6 connections to one server. With hundreds of covers
  // requested at once, each needing a first extraction, a search waited behind
  // all of them (9 s measured). So: a few at a time, those on screen first.
  const MAX_THUMBS_LOADING = 4;
  const thumbsLoading = new Set();
  let thumbTimer;
  function loadThumbs() {
    while (thumbsLoading.size < MAX_THUMBS_LOADING) {
      const waiting = [...document.querySelectorAll('img[data-src]')];
      const img = waiting.find((i) => {
        const { top, bottom, height } = i.getBoundingClientRect();
        return height > 0 && bottom > 0 && top < window.innerHeight;
      }) || waiting.find((i) => i.offsetParent) || waiting[0];
      if (!img) return;
      const done = () => {
        if (thumbsLoading.delete(img)) loadThumbs();
      };
      thumbsLoading.add(img);
      img.addEventListener('load', done, { once: true });
      img.addEventListener('error', done, { once: true });
      img.src = img.dataset.src;
      delete img.dataset.src;
    }
  }

  const BLANK_IMAGE = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  const THUMB_RETRY_MS = 65_000; // the server tries a failed thumbnail again after a minute
  const THUMB_RETRIES = 3;

  // The striped placeholder instead of the browser's broken-image icon.
  function onImageError({ target: img }) {
    if (img.id === 'now-playing-thumb') {
      img.hidden = true;
      document.getElementById('now-playing-thumb-placeholder').hidden = false;
    } else if (img.id === 'np-fs-cover-img') {
      document.getElementById('np-fs-cover-front').classList.add('no-thumb');
    } else if (img.classList?.contains('song-thumb')) {
      const url = img.src;
      const tries = Number(img.dataset.tries || 0);
      img.dataset.tries = tries + 1;
      img.classList.add('song-thumb-placeholder');
      img.src = BLANK_IMAGE;
      if (tries < THUMB_RETRIES) setTimeout(() => { img.dataset.src = url; loadThumbs(); }, THUMB_RETRY_MS);
    }
  }
  document.addEventListener('error', onImageError, true); // image errors don't bubble

  // Parent + Length child both on — shared by search rows and the duplicate
  // picker, which always shows the channel regardless and only adds length.
  function showDurationDetail(song) {
    return state.settings.showSearchResultDetails && state.settings.showSearchResultDuration && song.duration > 0;
  }

  // Optional "channel · 3:42" line under the artist (showSearchResultDetails +
  // its two children, src/settings.js). Returns '' — no element at all — when
  // off or when there's nothing to show, so rows are byte-identical to before.
  // Skipped for a collapsed duplicate-group row: one version's channel/length
  // would misrepresent the group — the picker shows them per version instead.
  function songDetailsHtml(song, isDuplicateGroup) {
    const s = state.settings;
    if (!s.showSearchResultDetails || isDuplicateGroup) return '';
    const parts = [];
    if (s.showSearchResultChannel && song.channel) parts.push(`<span class="song-details-channel">${escapeHtml(song.channel)}</span>`);
    if (showDurationDetail(song)) parts.push(`<span class="song-details-duration">${formatDuration(song.duration)}</span>`);
    return parts.length ? `<div class="song-details">${parts.join('<span aria-hidden="true"> · </span>')}</div>` : '';
  }

  function renderProgressStepsHtml(steps) {
    return steps.map(({ key, state }) => `
      <li class="progress-step progress-step-${state}">
        ${state === 'active' ? '<span class="spinner"></span>' : state === 'done' ? ICONS.added : ''}
        <span>${escapeHtml(t(PROGRESS_STEP_LABEL_KEYS[key]))}</span>
      </li>`).join('');
  }

  // Renders `stepKeys` into `listEl` from the jobProgress events seen so far
  // for one in-flight request. Returns a handler to pass to a jobProgress WS
  // listener; `doneSteps` accumulates as 'done' events arrive.
  function createProgressRenderer(listEl, stepKeys) {
    const doneSteps = [];
    listEl.innerHTML = renderProgressStepsHtml(buildProgressSteps(stepKeys, null, doneSteps));
    listEl.hidden = false;
    return (msg) => {
      if (msg.status === 'done') doneSteps.push(msg.step);
      const activeStep = msg.status === 'active' ? msg.step : null;
      listEl.innerHTML = renderProgressStepsHtml(buildProgressSteps(stepKeys, activeStep, doneSteps));
    };
  }

  // Shared markup for a song row with an "add" action — used by both real
  // search results and the recommendation lists below.
  function songItemHtml(song) {
    // Only surfaced when the setting is on — duplicateGroupId is always
    // present on the song record itself (src/songIndex.js), the setting
    // just gates whether the frontend acts on it.
    const duplicateGroupId = state.settings.duplicateVersionPicker ? song.duplicateGroupId : null;
    const duplicateAttr = duplicateGroupId ? ` data-duplicate-group-id="${escapeHtml(duplicateGroupId)}"` : '';
    const duplicateBadge = duplicateGroupId ? `<span class="version-badge">${escapeHtml(t('search.multipleVersions'))}</span>` : '';
    // Narrow carve-out of the read-only library: only songs this app itself downloaded carry
    // isDownloaded (see GET /api/songs in src/server.js) — admin-only via the
    // plain .admin-only class, same CSS-driven gate as every other admin
    // affordance in this app, not a JS conditional here.
    const editButton = song.isDownloaded
      ? `<button type="button" class="song-action edit admin-only" data-edit-metadata="${escapeHtml(song.id)}" aria-label="${escapeHtml(t('action.editMetadata'))}">${ICONS.edit}</button>`
      : '';
    // Desktop-only (styles.css hides it below 900px — see attachLongPressFavorite
    // for the mobile equivalent); not rendered at all unless the admin has
    // turned the feature on, same JS-conditional convention as duplicateBadge.
    const favoriteButton = state.settings.favoritesEnabled
      ? `<button type="button" class="song-action favorite${song.isFavorite ? ' is-favorited' : ''}" data-favorite="${escapeHtml(song.id)}" aria-label="${escapeHtml(t(song.isFavorite ? 'action.removeFavorite' : 'action.addFavorite'))}">${ICONS.favorite}</button>`
      : '';
    // Always-visible highlight (settings.favoriteStarBadge, a child of
    // favoritesEnabled) — separate from favoriteButton above, which is
    // desktop-only and IS the toggle control. This is just an indicator, so
    // it also shows on mobile, which has no per-row star button at all.
    const favoriteBadge = state.settings.favoritesEnabled && state.settings.favoriteStarBadge && song.isFavorite
      ? `<span class="song-favorite-badge" aria-hidden="true">${ICONS.favorite}</span>`
      : '';
    return `
      <li class="song-item" data-id="${escapeHtml(song.id)}"${duplicateAttr}>
        ${songThumbHtml(song)}
        <div class="song-info">
          <div class="song-title">${favoriteBadge}${escapeHtml(song.title)}</div>
          <div class="song-artist">${escapeHtml(song.artist || '')}</div>
          ${songDetailsHtml(song, Boolean(duplicateGroupId))}
          ${duplicateBadge}
        </div>
        ${editButton}
        ${favoriteButton}
        <button type="button" class="song-action add" data-add="${escapeHtml(song.id)}" aria-label="${escapeHtml(duplicateGroupId ? t('duplicatePicker.title') : t('action.addToQueue'))}">${ICONS.add}</button>
      </li>`;
  }

  // Favorites (settings.favoritesEnabled, src/favorites.js) — optimistic
  // toggle + revert-on-failure, same pattern as flashAdded's add-to-queue
  // flow. `button` is the specific row's star (desktop tap) or, for a
  // mobile long-press confirm, the same row's otherwise-hidden star element
  // (still in the DOM even though CSS hides it below 900px) — reused here so
  // both paths keep the DOM and state.songsById in sync the same way.
  // songItemHtml()'s favoriteBadge is baked into each row's markup at render
  // time and never re-rendered on its own — without this, the title-badge
  // star silently drifts from the real state (visible only after a refresh
  // or a fresh search re-render) even though the toggle itself succeeded.
  // Every row for this song across all currently-rendered containers (search
  // results + recommendations can both show the same song at once) shares
  // data-id, so update them all.
  function updateFavoriteBadges(songId, favorited) {
    if (!state.settings.favoritesEnabled || !state.settings.favoriteStarBadge) return;
    document.querySelectorAll(`.song-item[data-id="${CSS.escape(songId)}"] .song-title`).forEach((titleEl) => {
      const badge = titleEl.querySelector('.song-favorite-badge');
      if (favorited && !badge) {
        titleEl.insertAdjacentHTML('afterbegin', `<span class="song-favorite-badge" aria-hidden="true">${ICONS.favorite}</span>`);
      } else if (!favorited && badge) {
        badge.remove();
      }
    });
  }

  async function toggleFavorite(songId, button) {
    const wasFavorited = button.classList.contains('is-favorited');
    const nextFavorited = !wasFavorited;
    const applyState = (favorited) => {
      button.classList.toggle('is-favorited', favorited);
      button.setAttribute('aria-label', t(favorited ? 'action.removeFavorite' : 'action.addFavorite'));
      const song = state.songsById.get(songId);
      if (song) song.isFavorite = favorited;
      // renderNowPlaying() derives the bar star's class from this on every
      // render (not from the button's own class), so it must be kept in
      // sync here too or the next unrelated render would stomp the toggle.
      if (state.nowPlaying?.songId === songId) state.nowPlayingFavorite = favorited;
      updateFavoriteBadges(songId, favorited);
    };
    applyState(nextFavorited);
    try {
      await api(nextFavorited ? 'POST' : 'DELETE', `/api/favorites/${encodeURIComponent(songId)}`);
      showToast(t(nextFavorited ? 'toast.addedToFavorites' : 'toast.removedFromFavorites'));
    } catch (err) {
      applyState(wasFavorited);
      showToast(err.message);
    }
  }

  // Set by attachLongPressFavorite() right before it opens the mobile
  // confirm modal, so the click that the browser still fires once the held
  // finger lifts doesn't also queue the song — see that function's own
  // comment for why a long press doesn't simply preventDefault() instead.
  let suppressNextClickForSongId = null;

  // Tapping anywhere on a row adds it, not just the small "+" button — the
  // button stays as a visual affordance but is no longer the only tappable
  // target (reported as too fiddly on a phone). Shared by #search-results and
  // #search-recommendations, the only two containers that render song rows
  // with this add-to-queue behavior.
  function attachAddToQueueHandler(containerId) {
    document.getElementById(containerId).addEventListener('click', async (e) => {
      const li = e.target?.closest?.('.song-item');
      const songId = li?.dataset?.id;
      if (!songId) return;
      if (suppressNextClickForSongId === songId) {
        suppressNextClickForSongId = null;
        return;
      }
      // Edit-metadata action (downloaded songs only, admin-only — see
      // songItemHtml) takes over the tap instead of the whole-row
      // add-to-queue behavior below.
      if (e.target.closest('[data-edit-metadata]')) {
        const song = state.songsById.get(songId);
        if (song) openEditSongModal(song);
        return;
      }
      // Favorite star (desktop only — see songItemHtml) toggles instantly,
      // same "takes over the tap" precedence as edit-metadata above.
      const favoriteButton = e.target.closest('[data-favorite]');
      if (favoriteButton) {
        toggleFavorite(songId, favoriteButton);
        return;
      }
      // A collapsed duplicate-group representative opens the version picker
      // instead of queueing directly (see openDuplicatePickerModal below) —
      // the actual add-to-queue happens once a specific version is chosen.
      const duplicateGroupId = li.dataset.duplicateGroupId;
      if (duplicateGroupId) {
        openDuplicatePickerModal(songId);
        return;
      }
      const btn = li.querySelector('[data-add]');
      if (btn?.dataset?.flashing) return; // already mid-confirmation, ignore extra taps
      try {
        const added = await queueSong(songId);
        if (!added) return; // user declined the "already queued" confirm
        showToast(t('toast.addedToQueue'));
        flashAdded(btn);
      } catch (err) {
        showToast(err.message);
      }
    });
  }

  const LONG_PRESS_MS = 500;
  const LONG_PRESS_MOVE_TOLERANCE_PX = 10;

  // Mobile-only favorites entry point (settings.favoritesEnabled) — no star
  // icon on a mobile row (see songItemHtml/styles.css), so a long hold on
  // the row itself opens a confirm modal instead. Shares each container with
  // attachAddToQueueHandler above. Deliberately doesn't preventDefault() on
  // pointerdown to stop the browser's own compatibility click: doing that
  // unconditionally would also break the normal one-finger-drag-to-scroll
  // gesture every row participates in, and there's no way to know yet, at
  // pointerdown time, whether this touch will turn into a long press or a
  // scroll. Opening the confirm modal is deferred one tick (setTimeout 0)
  // past pointerup instead, so the browser's own compatibility click (fired
  // right after pointerup on a real touch device) has already run — and been
  // caught by attachAddToQueueHandler's suppressNextClickForSongId check —
  // before the modal exists to accidentally eat that same tap as a
  // backdrop-dismiss.
  function attachLongPressFavorite(containerId) {
    const container = document.getElementById(containerId);
    let timer = null;
    let startX = 0;
    let startY = 0;
    let longPressLi = null;
    let fired = false;

    function cancel() {
      clearTimeout(timer);
      timer = null;
    }

    container.addEventListener('pointerdown', (e) => {
      if (!state.settings.favoritesEnabled || isDesktopLayout()) return;
      const li = e.target?.closest?.('.song-item');
      if (!li || e.target.closest('[data-edit-metadata]')) return;
      if (!li.dataset.id) return;
      startX = e.clientX;
      startY = e.clientY;
      longPressLi = li;
      fired = false;
      cancel();
      li.classList.add('long-press-active');
      timer = setTimeout(() => {
        fired = true;
        // Second-stage cue: outline alone only says "this is registering" —
        // this says "let go now, it'll trigger the favorite confirm."
        longPressLi?.classList.add('long-press-ready');
      }, LONG_PRESS_MS);
    });

    container.addEventListener('pointermove', (e) => {
      if (!timer) return;
      if (Math.hypot(e.clientX - startX, e.clientY - startY) > LONG_PRESS_MOVE_TOLERANCE_PX) {
        cancel();
        longPressLi?.classList.remove('long-press-active', 'long-press-ready');
      }
    });

    async function endPress() {
      cancel();
      longPressLi?.classList.remove('long-press-active', 'long-press-ready');
      if (!fired || !longPressLi) {
        fired = false;
        longPressLi = null;
        return;
      }
      const li = longPressLi;
      fired = false;
      longPressLi = null;
      const songId = li.dataset.id;
      suppressNextClickForSongId = songId;
      // Self-expiring: if the browser never actually fires the compatibility
      // click this was meant to catch (observed to vary across touch
      // browsers), the flag must not linger and swallow some later,
      // unrelated tap on the same song.
      setTimeout(() => {
        if (suppressNextClickForSongId === songId) suppressNextClickForSongId = null;
      }, 700);
      setTimeout(async () => {
        const button = li.querySelector('[data-favorite]');
        if (!button) return;
        const wasFavorited = button.classList.contains('is-favorited');
        const ok = await confirmDialog(t(wasFavorited ? 'favorites.confirmRemove' : 'favorites.confirmAdd'));
        if (ok) toggleFavorite(li.dataset.id, button);
      }, 0);
    }

    container.addEventListener('pointerup', endPress);
    container.addEventListener('pointercancel', () => {
      cancel();
      longPressLi?.classList.remove('long-press-active', 'long-press-ready');
      fired = false;
      longPressLi = null;
    });
    // Suppresses the native long-press context menu/text-selection UI a
    // touch browser would otherwise show over a row mid-hold.
    container.addEventListener('contextmenu', (e) => {
      if (e.target?.closest?.('.song-item')) e.preventDefault();
    });
  }

  // Search results render in batches (state.searchResultsPending holds whatever hasn't hit
  // the DOM yet) rather than all at once — a broad query can match hundreds of songs, and
  // rendering every row immediately means every row's thumbnail <img> fires its request
  // immediately too (songThumbHtml is deliberately eager, see its comment — native
  // loading="lazy"/IntersectionObserver reliably failed to ever fire inside this scrolling
  // container in real testing). Capping how many rows *exist* caps how many thumbnail
  // requests go out per keystroke without deferring any image that does get rendered.
  const SEARCH_RESULTS_BATCH_SIZE = 50;

  function appendSearchResultsBatch() {
    const list = document.getElementById('search-results');
    const batch = state.searchResultsPending.splice(0, SEARCH_RESULTS_BATCH_SIZE);
    list.insertAdjacentHTML('beforeend', batch.map(songItemHtml).join(''));
  }

  // Wires the "append the next batch once the last rendered row nears the
  // bottom of the viewport" behavior shared by #search-results and
  // #search-browse-list. Checked via the row's own getBoundingClientRect()
  // rather than the container's scrollTop/scrollHeight — these containers
  // are only their own scrolling element (overflow-y: auto) at the ≥900px
  // two-column layout (styles.css); below that breakpoint .tab-panel is
  // just normal flow and the *page* scrolls instead, so a container-scroll
  // listener alone never fires on mobile. Bounding-rect distance from the
  // viewport works the same way regardless of which element actually owns
  // the scrollbar, so one check covers both layouts. Scroll events don't
  // bubble, hence one capturing listener on the window: it hears whichever
  // element scrolls (naming the element broke when the layout changed). offsetParent check skips the
  // (irrelevant, display:none) hidden tab on mobile, so scrolling the Queue
  // tab can't silently drain the other tab's pending batch.
  function attachInfiniteScroll(listId, hasPending, appendBatch) {
    function maybeLoadMore() {
      if (!hasPending()) return;
      const list = document.getElementById(listId);
      const lastRow = list.lastElementChild;
      if (!lastRow || list.offsetParent === null) return;
      if (lastRow.getBoundingClientRect().bottom <= window.innerHeight + 200) appendBatch();
    }
    window.addEventListener('scroll', maybeLoadMore, { passive: true, capture: true });
  }

  function renderSearchResults(rawSongs) {
    state.lastSongs = rawSongs;
    rememberSongsById(state.songsById, rawSongs);
    // searchFilterState (channels/compilations, see the "Main-search filters"
    // section below) is applied here, not at fetch time, so a guest changing
    // a filter can just re-call renderSearchResults(state.lastSongs) to
    // re-filter in place with no re-fetch.
    const songs = state.settings.searchFiltersEnabled ? filterSongsForDisplay(rawSongs, searchFilterState) : rawSongs;
    const list = document.getElementById('search-results');
    const empty = document.getElementById('search-empty');
    const emptyText = document.getElementById('search-empty-text');
    const noLibraryText = document.getElementById('search-empty-no-library');
    const noLibraryYoutubeHint = document.getElementById('search-empty-no-library-youtube-hint');
    const youtubePrompt = document.getElementById('youtube-search-prompt');
    const recoContainer = document.getElementById('search-recommendations');
    state.searchResultsPending = collapseDuplicatesForDisplay(songs, state.settings.duplicateVersionPicker);
    list.innerHTML = '';
    appendSearchResultsBatch();

    const query = document.getElementById('search-input').value.trim();
    const hasQuery = query.length > 0;

    // The library itself has zero songs (state.librarySize === 0, see
    // refreshLibrarySize()) — a distinct fallback from "no results for this
    // query" or an empty recommendations panel, both misleading here. Only
    // possible with no query, since a query can't return results a library
    // never had. `null` means "not checked yet" — treat as not-empty so the
    // normal empty state shows during that brief window instead of flashing
    // this one first.
    const libraryEmpty = !hasQuery && songs.length === 0 && state.librarySize === 0;

    // Recommendations (settings.showRecommendations, admin opt-in) replace
    // the plain "nothing to show yet" empty state when the search box is
    // untouched — only makes sense with no query and no local results.
    const showRecommendations = !hasQuery && songs.length === 0 && !libraryEmpty && state.settings.showRecommendations;
    recoContainer.hidden = !showRecommendations;
    if (showRecommendations) loadRecommendations();

    // Library browse (settings.showLibraryBrowse, admin opt-in) — sits below
    // Recommendations in the same empty-search-box screen, same gating.
    // Loads automatically (2026-09-20 follow-up — no more "choose a sort
    // first" dead end) the first time it becomes visible; the dropdown stays
    // around just to switch to Recent/Most played afterward, so this only
    // fires once per empty-search-box visit rather than on every re-render.
    const showLibraryBrowse = !hasQuery && songs.length === 0 && !libraryEmpty && state.settings.showLibraryBrowse;
    const browseSection = document.getElementById('search-browse');
    browseSection.hidden = !showLibraryBrowse;
    if (showLibraryBrowse && document.getElementById('search-browse-list').children.length === 0 && state.browseResultsPending.length === 0 && !browseRequests.isLoading()) {
      loadLibraryBrowse(document.getElementById('search-browse-sort').value);
    }

    // The host computer gets the reason and a button instead of "ask the host".
    const showSetup = libraryEmpty && Boolean(state.hostSetup);
    document.getElementById('search-empty-setup').hidden = !showSetup;
    noLibraryText.hidden = !libraryEmpty || showSetup;
    noLibraryYoutubeHint.hidden = !libraryEmpty || !state.settings.youtubeDownloadsEnabled;

    // Offered for any real query (>= 2 non-space characters, per explicit
    // request — a 1-character query is too noisy to bother yt-dlp with) as
    // long as the feature isn't fully disabled (the kill switch) —
    // deliberately independent of whether local search found anything: a
    // real report was a near-miss local match (title spelled slightly
    // differently) hiding the YouTube option entirely, when the actual song
    // still wasn't in the library.
    const canOfferYoutube = nonSpaceLength(query) >= 2 && state.settings.youtubeDownloadsEnabled;

    // #search-empty also hosts the "Search YouTube?" button, so it must stay
    // visible whenever that's offered even alongside real local results —
    // same box/button look as the classic zero-results case, just shown
    // lower down the page now too. The "no results" text inside stays
    // hidden whenever real results exist (below), so the zero-results look
    // itself is unchanged.
    empty.hidden = songs.length > 0 && !canOfferYoutube;
    emptyText.hidden = showRecommendations || libraryEmpty || songs.length > 0;
    emptyText.textContent =
      showRecommendations || libraryEmpty || songs.length > 0
        ? ''
        : (hasQuery && state.searchError) || t(hasQuery ? 'search.empty.noResults' : 'search.empty.initial');

    youtubePrompt.hidden = !canOfferYoutube;
    if (!canOfferYoutube) {
      // Clear any stale YouTube results from a previous query/state — this
      // covers the input changing, local results reappearing, and the kill
      // switch flipping off, all in one place. Uses clearYoutubeResults(),
      // not renderYoutubeResults([]) — the latter unhides #youtube-empty
      // with "No YouTube results.", which is only true once a search has
      // actually run, not just because the prompt itself isn't showing.
      clearYoutubeResults();
    }
  }

  // See state.librarySize.
  async function refreshLibrarySize() {
    try {
      state.librarySize = (await api('GET', '/api/songs/count')).count;
    } catch {
      return; // best-effort — worst case the no-library fallback just never shows
    }
    renderSearchResults(state.lastSongs);
  }

  // ---- Recommendations (settings.showRecommendations, search box empty) ----
  //
  // hot/bestOfAllTime only ever arrive non-empty once real plays exist (see
  // GET /api/songs/recommendations in src/server.js) — random is always
  // populated, so a fresh party with no stats yet still shows something.

  async function loadRecommendations() {
    let body;
    try {
      body = await api('GET', '/api/songs/recommendations');
    } catch {
      return; // best-effort — recommendations are a nicety, not critical
    }
    renderRecoSection('hot', body.hot);
    renderRecoSection('best', body.bestOfAllTime);
    renderRecoSection('random', body.random);
  }

  // The server side (src/statsLog.js) is live — GET /api/songs/recommendations
  // recomputes 'hot' fresh from an in-memory play log on every request, no
  // restart needed. But renderSearchResults() (above) only ever calls
  // loadRecommendations() once, the moment the panel first becomes visible —
  // a guest sitting on the empty search tab never sees it update as songs get
  // played elsewhere during the party. Re-fetch on every real 'nowPlaying'
  // song change (that's the moment a play gets counted, see
  // PlaybackOrchestrator#tryAdvance's recordPlay call) while the panel is
  // actually on screen; a no-op the rest of the time.
  function refreshRecommendationsIfVisible() {
    const recoContainer = document.getElementById('search-recommendations');
    if (recoContainer && !recoContainer.hidden) loadRecommendations();
  }

  function renderRecoSection(key, songs) {
    const section = document.getElementById(`reco-${key}`);
    const list = document.getElementById(`reco-${key}-list`);
    section.hidden = songs.length === 0;
    rememberSongsById(state.songsById, songs);
    list.innerHTML = collapseDuplicatesForDisplay(songs, state.settings.duplicateVersionPicker).map(songItemHtml).join('');
  }

  // ---- Library browse (settings.showLibraryBrowse, search box empty) ----
  //
  // Sits below Recommendations in the same empty-search-box screen — a real
  // gap reported live: there was no way to list/sort the full library at
  // all (e.g. to find a song just downloaded from YouTube) short of typing
  // a query that happens to match it. Loads alphabetically as soon as it's
  // visible (see renderSearchResults()'s showLibraryBrowse block) — the
  // dropdown is just for switching to Recent/Most played afterward, not a
  // required first step anymore.

  function appendBrowseResultsBatch() {
    const list = document.getElementById('search-browse-list');
    const batch = state.browseResultsPending.splice(0, SEARCH_RESULTS_BATCH_SIZE);
    list.insertAdjacentHTML('beforeend', batch.map(songItemHtml).join(''));
  }

  // Switching the sort while the previous list was still loading used to put
  // both lists on the page, the old one on top.
  const browseRequests = createLatestOnly();

  async function loadLibraryBrowse(sort) {
    const list = document.getElementById('search-browse-list');
    state.browseResultsPending = [];
    list.innerHTML = '';
    browseRequests.cancel();
    if (!sort) return;
    let songs;
    try {
      const result = await browseRequests.run(() => api('GET', `/api/songs?sort=${encodeURIComponent(sort)}`));
      if (!result) return;
      songs = result.value;
    } catch (err) {
      showToast(err.message);
      return;
    }
    // Same batch-render as #search-results (SEARCH_RESULTS_BATCH_SIZE) —
    // rendering the whole library (every row's thumbnail firing at once) is
    // exactly what made this crash/hang the app when tried unbatched.
    rememberSongsById(state.songsById, songs);
    state.browseResultsPending = collapseDuplicatesForDisplay(songs, state.settings.duplicateVersionPicker);
    appendBrowseResultsBatch();
  }

  // Browse's list is fetched once and cached in the DOM/state.browseResultsPending
  // indefinitely (see loadLibraryBrowse/renderSearchResults's "only load when
  // empty" guard) — unlike search, which re-queries on every keystroke. A
  // download or edit-metadata save changes/creates song ids (renamed files get
  // a new id, src/songIndex.js) with no live push to tell Browse its cached
  // rows are now stale, so a tap on a since-invalidated row silently queues a
  // songId nothing resolves to (queue.add() never validates it — see
  // src/queue.js — so it "succeeds" client-side with no visible effect). Called
  // after both flows succeed so the next time Browse is shown it refetches.
  function invalidateLibraryBrowse() {
    browseRequests.cancel();
    document.getElementById('search-browse-list').innerHTML = '';
    state.browseResultsPending = [];
  }

  // Another scan or a renamed song: ids in the lists shown may no longer exist.
  function onLibraryChanged() {
    searchFilterChannels = null;
    invalidateLibraryBrowse();
    refreshLibrarySize();
    if (document.getElementById('search-input').value.trim()) document.getElementById('search-input').dispatchEvent(new Event('search'));
  }

  function initLibraryBrowse() {
    attachAddToQueueHandler('search-browse-list');
    attachLongPressFavorite('search-browse-list');
    document.getElementById('search-browse-sort').addEventListener('change', (e) => {
      loadLibraryBrowse(e.target.value);
    });
    attachInfiniteScroll('search-browse-list', () => state.browseResultsPending.length > 0, appendBrowseResultsBatch);
  }

  function initSearch() {
    const input = document.getElementById('search-input');
    const clearButton = document.getElementById('search-clear');
    let debounceTimer = null;
    // Monotonic token, same pattern as duplicatePickerRequestId above — a
    // slower/older query's response can otherwise land after a newer one's
    // and overwrite what's on screen with stale results.
    let searchRequestId = 0;

    async function runSearch() {
      const q = input.value.trim();
      const requestId = ++searchRequestId;
      state.searchError = null;
      if (!q) {
        renderSearchResults([]);
        return;
      }
      try {
        const songs = await api('GET', `/api/songs?q=${encodeURIComponent(q)}`);
        if (requestId !== searchRequestId) return; // superseded by a newer query
        renderSearchResults(songs);
      } catch (err) {
        if (requestId !== searchRequestId) return;
        state.searchError = err.message;
        renderSearchResults([]);
      }
    }

    input.addEventListener('input', () => {
      clearYoutubeResults(); // stale results for the previous query, not this one
      clearButton.hidden = input.value.length === 0;
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(runSearch, 250);
    });

    // type="search" fires this natively on Enter/mobile-keyboard "Go" (and on
    // the built-in clear-x tap, see #search-input::-webkit-search-cancel-button
    // in styles.css — stripped in favor of #search-clear below) — skips the
    // debounce wait instead of adding a manual keydown handler.
    input.addEventListener('search', () => {
      clearButton.hidden = input.value.length === 0;
      clearTimeout(debounceTimer);
      runSearch();
    });

    clearButton.addEventListener('click', () => {
      input.value = '';
      input.dispatchEvent(new Event('input')); // reuses the handler above: hides this button, clears stale YouTube results, re-runs the (now empty) search
      input.focus();
    });

    attachAddToQueueHandler('search-results');
    attachAddToQueueHandler('search-recommendations');
    attachLongPressFavorite('search-results');
    attachLongPressFavorite('search-recommendations');

    attachInfiniteScroll('search-results', () => state.searchResultsPending.length > 0, appendSearchResultsBatch);
  }

  // Shared by local search tap-to-add and the YouTube modal's "use existing"
  // button (see checkForDuplicate() below) — the only two places a raw
  // songId gets added to the queue. Gated by settings.confirmDuplicateQueueAdd
  // (default off, so tap-to-add stays instant); an
  // admin can opt in to ask first when the song's already queued. Returns
  // false (nothing posted) if the user declines that confirm.
  async function queueSong(songId) {
    // Belt-and-suspenders alongside the forced modal itself (settings.requireSingerIdentity,
    // see accountModalController above) — re-forces it here too in case a
    // guest somehow reached the add action without it (e.g. a very fast
    // click before the first 'settings' broadcast landed).
    if (state.settings.requireSingerIdentity && !loadAccountProfile().name) {
      accountModalController.forceOpenIfRequired?.();
      return false;
    }
    const alreadyQueued = state.queue.some((item) => item.songId === songId);
    if (alreadyQueued && state.settings.confirmDuplicateQueueAdd && !(await confirmDialog(t('queue.confirmDuplicateAdd')))) {
      return false;
    }
    const profile = loadAccountProfile();
    await api('POST', '/api/queue', { songId, addedBy: profile.name || null, avatar: profile.avatar, deviceId: getDeviceId() });
    return true;
  }

  // Brief per-button confirmation on top of the toast (which is easy to
  // miss) — swaps the "+" for a checkmark and turns it green for ~1.5s.
  function flashAdded(btn) {
    if (btn.dataset.flashing) return; // already mid-animation, don't stack timers
    btn.dataset.flashing = '1';
    const original = btn.innerHTML;
    btn.innerHTML = ICONS.added;
    btn.classList.add('added');
    btn.disabled = true;
    setTimeout(() => {
      btn.innerHTML = original;
      btn.classList.remove('added');
      btn.disabled = false;
      delete btn.dataset.flashing;
    }, 1500);
  }

  // ---- Duplicate-version picker ----

  // Monotonically-incrementing token so a slower, superseded fetch (e.g. two
  // quick taps on different duplicate-group rows) can't overwrite what a
  // newer tap already resolved.
  let duplicatePickerRequestId = 0;

  async function openDuplicatePickerModal(songId) {
    const modal = document.getElementById('duplicate-picker-modal');
    const list = document.getElementById('duplicate-picker-list');
    const loading = document.getElementById('duplicate-picker-loading');
    const requestId = ++duplicatePickerRequestId;
    list.innerHTML = '';
    loading.hidden = false;
    modal.hidden = false;
    let candidates;
    try {
      candidates = await api('GET', `/api/songs/${encodeURIComponent(songId)}/duplicates`);
    } catch (err) {
      if (requestId !== duplicatePickerRequestId) return; // superseded by a newer tap
      loading.hidden = true;
      modal.hidden = true;
      showToast(err.message);
      return;
    }
    if (requestId !== duplicatePickerRequestId) return; // superseded by a newer tap
    loading.hidden = true;
    list.innerHTML = candidates
      .map(
        (candidate) => `
      <li class="song-item duplicate-picker-item" data-id="${escapeHtml(candidate.id)}">
        ${songThumbHtml(candidate)}
        <div class="song-info">
          <div class="song-title duplicate-picker-filename"><span>${escapeHtml(candidate.fileName || candidate.title)}</span></div>
          <div class="song-artist">${escapeHtml(candidate.channel || candidate.artist || '')}${showDurationDetail(candidate) ? `<span aria-hidden="true"> · </span><span class="song-details-duration">${formatDuration(candidate.duration)}</span>` : ''}</div>
        </div>
        <button type="button" class="song-action add" aria-label="${escapeHtml(t('action.addToQueue'))}">${ICONS.add}</button>
      </li>`,
      )
      .join('');
    list.querySelectorAll('.duplicate-picker-filename').forEach(enableDragToScroll);
  }

  // Long file names (Fix E): overflow-x/white-space in CSS already gives
  // native touch-swipe on mobile for free. This adds real click-and-drag
  // scrolling on desktop, since a plain scrollbar isn't what was asked for.
  function enableDragToScroll(el) {
    let dragging = false;
    let startX = 0;
    let startScroll = 0;
    el.addEventListener('pointerdown', (e) => {
      dragging = true;
      startX = e.clientX;
      startScroll = el.scrollLeft;
      el.setPointerCapture(e.pointerId);
    });
    el.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      el.scrollLeft = startScroll - (e.clientX - startX);
    });
    const stop = () => { dragging = false; };
    el.addEventListener('pointerup', stop);
    el.addEventListener('pointercancel', stop);
    // The click that ends a drag must not also queue the song.
    el.addEventListener('click', (e) => {
      if (Math.abs(e.clientX - startX) > LONG_PRESS_MOVE_TOLERANCE_PX) e.stopPropagation();
    });
  }

  function initDuplicatePicker() {
    const modal = document.getElementById('duplicate-picker-modal');
    document.getElementById('duplicate-picker-cancel').addEventListener('click', () => {
      modal.hidden = true;
    });
    document.getElementById('duplicate-picker-list').addEventListener('click', async (e) => {
      const li = e.target?.closest?.('.duplicate-picker-item');
      const songId = li?.dataset?.id;
      if (!songId) return;
      try {
        const added = await queueSong(songId);
        if (!added) return;
        modal.hidden = true;
        showToast(t('toast.addedToQueue'));
      } catch (err) {
        showToast(err.message);
      }
    });
  }

  // ---- YouTube download fallback ----

  // Simple client-side "Artist - Title" split for the confirm modal's
  // prefill — good enough for a starting point the user can freely edit,
  // matching the same convention this library's own filenames already use
  // (see src/songIndex.js's parseFilename). Falls back to putting the whole
  // title in the songname field with no artist guess if there's no " - ".
  function splitYoutubeTitle(title) {
    const match = title.match(/^(.+?)\s+-\s+(.+)$/);
    if (match) return { artist: match[1].trim(), title: match[2].trim() };
    return { artist: '', title };
  }

  // `ytDlpAvailable` (from GET /api/youtube/search's response, see
  // src/server.js) distinguishes "we searched and truly found nothing" from
  // "yt-dlp isn't installed on the host" — both look identical as an empty
  // array, but silently showing "No results" for the latter is exactly what
  // made a real test pass look like "clicking did nothing."
  // Resets the YouTube results area to nothing-shown — used whenever there's
  // no completed search to report on (query changed, local results came
  // back, the prompt itself is hidden, the kill switch flipped off). Distinct
  // from renderYoutubeResults([], ...), which means "we searched and found
  // zero results" and shows #youtube-empty's message accordingly — collapsing
  // the two previously made "No YouTube results." flash on every keystroke.
  function clearYoutubeResults() {
    state.lastYoutubeResults = [];
    const list = document.getElementById('youtube-results');
    const empty = document.getElementById('youtube-empty');
    list.hidden = true;
    list.innerHTML = '';
    empty.hidden = true;
    empty.textContent = '';
  }

  function renderYoutubeResults(results, ytDlpAvailable = true) {
    state.lastYoutubeResults = results;
    const list = document.getElementById('youtube-results');
    const empty = document.getElementById('youtube-empty');
    list.hidden = results.length === 0;
    empty.hidden = results.length > 0;
    empty.textContent = results.length > 0 ? '' : t(ytDlpAvailable ? 'youtube.resultsEmpty' : 'youtube.notAvailable');
    list.innerHTML = results
      .map(
        (r) => `
      <li class="song-item" data-video-id="${escapeHtml(r.videoId)}">
        ${r.thumbnailUrl ? `<img class="song-thumb" src="${escapeHtml(r.thumbnailUrl)}" alt="" />` : '<div class="song-thumb-placeholder" aria-hidden="true"></div>'}
        <div class="song-info">
          <div class="song-title">${escapeHtml(r.title)}</div>
          <div class="song-artist">${escapeHtml(r.channel || '')}</div>
        </div>
        <button type="button" class="song-action add" aria-label="${escapeHtml(t('youtube.confirmTitle'))}">${ICONS.download}</button>
      </li>`,
      )
      .join('');
  }

  // Locks an element's current rendered width via min-width so swapping its
  // label into a loading state (shorter/longer text, an added spinner)
  // doesn't visibly resize/shift it — a real report against the YouTube
  // search/download buttons. releaseWidth() undoes it once done.
  function freezeWidth(el) {
    el.style.minWidth = `${el.offsetWidth}px`;
  }
  function releaseWidth(el) {
    el.style.minWidth = '';
  }

  function initYoutubeSearch() {
    const button = document.getElementById('youtube-search-prompt');
    const label = button.querySelector('.btn-label');
    const spinner = button.querySelector('.spinner');
    button.addEventListener('click', async () => {
      const q = document.getElementById('search-input').value.trim();
      if (!q) return;
      button.disabled = true;
      // yt-dlp search shells out to a real subprocess and can take a few
      // seconds — with no visible change, this previously looked like the
      // button "did nothing" (a real report). Swap its own label to a
      // loading state (fixed width, own spinner), same pattern as the
      // download confirm button's "Downloading…" swap below.
      freezeWidth(button);
      label.textContent = t('youtube.searching');
      spinner.hidden = false;
      try {
        // Always bias the YouTube query toward karaoke versions — the app's
        // whole point is karaoke tracks, and a bare artist/title search
        // mostly surfaces original music videos instead.
        const ytQuery = `${q} Karaoke`;
        const { results, ytDlpAvailable } = await api('GET', `/api/youtube/search?q=${encodeURIComponent(ytQuery)}`);
        if (document.getElementById('search-input').value.trim() !== q) return; // another search by now
        renderYoutubeResults(results, ytDlpAvailable);
      } catch (err) {
        showToast(err.message);
      } finally {
        button.disabled = false;
        label.textContent = t('youtube.searchPrompt');
        spinner.hidden = true;
        releaseWidth(button);
      }
    });

    document.getElementById('youtube-results').addEventListener('click', (e) => {
      const li = e.target?.closest?.('.song-item');
      const videoId = li?.dataset?.videoId;
      if (!videoId) return;
      const result = state.lastYoutubeResults.find((r) => r.videoId === videoId);
      if (result) openYoutubeConfirmModal(result);
    });
  }

  // Only one of the download/edit-metadata modals can be submitting at a
  // time (they're mutually exclusive modals) — a single active handler is
  // enough, no need for a Map keyed by progressId.
  let activeProgressId = null;
  let activeProgressHandler = null;

  function openYoutubeConfirmModal(result) {
    const modal = document.getElementById('youtube-confirm-modal');
    const thumb = document.getElementById('youtube-confirm-thumb');
    const artistInput = document.getElementById('youtube-confirm-artist');
    const titleInput = document.getElementById('youtube-confirm-title');
    const error = document.getElementById('youtube-confirm-error');
    const downloadButton = document.getElementById('youtube-confirm-download');
    const downloadLabel = downloadButton.querySelector('.btn-label');
    const progressNote = document.getElementById('youtube-confirm-progress');
    const cancelButton = document.getElementById('youtube-confirm-cancel');
    const duplicateNotice = document.getElementById('youtube-confirm-duplicate');
    const duplicateText = document.getElementById('youtube-confirm-duplicate-text');
    const useExistingButton = document.getElementById('youtube-confirm-use-existing');

    // Tracks the in-flight download's fetch so Cancel can actually abort it
    // (real report: Cancel used to just be disabled for the whole download,
    // making it unusable) — null whenever there's nothing to cancel.
    let activeDownloadController = null;

    const guess = splitYoutubeTitle(result.title);
    thumb.hidden = !result.thumbnailUrl;
    if (result.thumbnailUrl) thumb.src = result.thumbnailUrl;
    artistInput.value = guess.artist;
    titleInput.value = guess.title;
    error.hidden = true;
    duplicateNotice.hidden = true;
    useExistingButton.onclick = null;
    downloadButton.disabled = false;
    cancelButton.disabled = false;
    downloadLabel.textContent = t('youtube.downloadButton');
    progressNote.hidden = true;
    modal.hidden = false;

    // Library-duplicate check, informational only —
    // doesn't block Download. Checked once, off the initial title guess
    // (rather than re-checking on every keystroke in the editable fields
    // below) since this is a hint, not a guarantee.
    checkForDuplicate(guess.artist, guess.title);
    refineArtistTitleGuess(guess);

    // splitYoutubeTitle is a same-tick, no-network guess — good for an
    // instantly-populated modal, but wrong whenever the video title doesn't
    // actually follow "Artist - Title" (a real bug: many "(Official Audio)"
    // self-uploads use "Title - Artist" instead, which produced real
    // swapped-artist/title duplicates in the library — see
    // src/server.js's resolveYoutubeArtistTitle). This asks the backend to
    // validate/correct that guess against MusicBrainz, then quietly
    // reprefills the fields if it disagrees — best-effort and silent (no
    // spinner/note): only overwrites while the fields still hold the
    // untouched naive guess, never once the user has started editing.
    async function refineArtistTitleGuess(naiveGuess) {
      let resolved;
      try {
        resolved = await api('GET', `/api/youtube/resolve-title?title=${encodeURIComponent(result.title)}&channel=${encodeURIComponent(result.channel || '')}`);
      } catch {
        return; // best-effort — a failed correction just leaves the naive guess in place
      }
      if (!resolved?.artist || !resolved?.title) return;
      if (resolved.artist === naiveGuess.artist && resolved.title === naiveGuess.title) return;
      if (artistInput.value !== naiveGuess.artist || titleInput.value !== naiveGuess.title) return;
      artistInput.value = resolved.artist;
      titleInput.value = resolved.title;
      checkForDuplicate(resolved.artist, resolved.title);
    }

    async function checkForDuplicate(artist, title) {
      if (!artist || !title) return;
      let songs;
      try {
        songs = await api('GET', `/api/songs?q=${encodeURIComponent(`${artist} ${title}`)}`);
      } catch {
        return; // best-effort — a failed lookup just means no warning shown
      }
      const match = findMatchingSong(songs, artist, title);
      if (!match) return;
      duplicateText.textContent = `${t('youtube.alreadyInLibrary')} ${songLabel(match)}`;
      duplicateNotice.hidden = false;
      useExistingButton.onclick = async () => {
        try {
          const added = await queueSong(match.id);
          if (added) {
            modal.hidden = true;
            showToast(t('toast.addedToQueue'));
          }
        } catch (err) {
          error.textContent = err.message;
          error.hidden = false;
        }
      };
    }

    async function download() {
      const artist = artistInput.value.trim();
      const title = titleInput.value.trim();
      if (!artist || !title) {
        error.textContent = t('youtube.fieldsRequired');
        error.hidden = false;
        return;
      }
      downloadButton.disabled = true;
      error.hidden = true;
      freezeWidth(downloadButton);
      downloadLabel.textContent = t('youtube.downloading');
      const progressId = randomId();
      activeProgressId = progressId;
      activeProgressHandler = createProgressRenderer(progressNote, DOWNLOAD_PROGRESS_STEPS);
      activeDownloadController = new AbortController();
      try {
        const profile = loadAccountProfile();
        const downloadResponse = await api(
          'POST',
          '/api/youtube/download',
          {
            videoId: result.videoId,
            artist,
            title,
            channel: result.channel || null,
            addedBy: profile.name || null,
            avatar: profile.avatar,
            deviceId: getDeviceId(),
            progressId,
          },
          { signal: activeDownloadController.signal },
        );
        modal.hidden = true;
        // metadataFound (src/server.js) distinguishes "downloaded fine, just
        // nothing to enrich with" from a real failure — surfaced instead of
        // silently succeeding, so a wrong-looking artist/title has an
        // obvious next step (the edit action) instead
        // of looking like this app just didn't try.
        showToast(t(downloadResponse.metadataFound === false ? 'toast.downloadSuccessNoMetadata' : 'toast.downloadSuccess'));
        searchFilterChannels = null;
        invalidateLibraryBrowse();
        refreshLibrarySize();
      } catch (err) {
        if (err.name === 'AbortError') return; // user canceled — modal is already closed
        error.textContent = err.message;
        error.hidden = false;
        downloadButton.disabled = false;
        downloadLabel.textContent = t('youtube.downloadButton');
        progressNote.hidden = true;
        releaseWidth(downloadButton);
      } finally {
        activeDownloadController = null;
        if (activeProgressId === progressId) {
          activeProgressId = null;
          activeProgressHandler = null;
        }
      }
    }

    downloadButton.onclick = download;
    cancelButton.onclick = () => {
      if (activeDownloadController) activeDownloadController.abort();
      modal.hidden = true;
    };
  }

  // Narrow carve-out of the read-only library: lets an admin fix a wrong artist/title on a song
  // this app itself downloaded — see POST
  // /api/library/downloaded-songs/:id/metadata in src/server.js. Only ever
  // opened on a song with isDownloaded set (see songItemHtml), so no
  // separate "is this editable" check here.
  function openEditSongModal(song) {
    const modal = document.getElementById('edit-song-modal');
    const artistInput = document.getElementById('edit-song-artist');
    const titleInput = document.getElementById('edit-song-title');
    const error = document.getElementById('edit-song-error');
    const saveButton = document.getElementById('edit-song-save');
    const cancelButton = document.getElementById('edit-song-cancel');
    const forceRefetchCheckbox = document.getElementById('edit-song-force-refetch');

    artistInput.value = song.artist || '';
    titleInput.value = song.title || '';
    error.hidden = true;
    saveButton.disabled = false;
    forceRefetchCheckbox.checked = false;
    modal.hidden = false;
    document.getElementById('edit-song-progress').hidden = true;

    async function save() {
      const artist = artistInput.value.trim();
      const title = titleInput.value.trim();
      if (!artist || !title) {
        error.textContent = t('youtube.fieldsRequired');
        error.hidden = false;
        return;
      }
      // The endpoint always re-runs metadata+lyrics lookup regardless of
      // whether artist/title actually changed — but submitting with
      // unchanged fields by accident is easy, so require the explicit
      // checkbox to do that on purpose.
      if (artist === (song.artist || '') && title === (song.title || '') && !forceRefetchCheckbox.checked) {
        error.textContent = t('editSong.forceRefetchRequired');
        error.hidden = false;
        return;
      }
      saveButton.disabled = true;
      error.hidden = true;
      const progressId = randomId();
      activeProgressId = progressId;
      const progressEl = document.getElementById('edit-song-progress');
      activeProgressHandler = createProgressRenderer(progressEl, EDIT_PROGRESS_STEPS);
      try {
        const editResponse = await api('POST', `/api/library/downloaded-songs/${encodeURIComponent(song.id)}/metadata`, { artist, title, progressId });
        modal.hidden = true;
        showToast(t(editResponse.metadataFound === false ? 'toast.metadataUpdatedNoMatch' : 'toast.metadataUpdated'));
        // The song's id changed server-side (a renamed file gets a new id,
        // see the route's own comment); the server's 'library' message makes
        // every client reload its lists, this one included.
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
      } finally {
        saveButton.disabled = false;
        progressEl.hidden = true;
        if (activeProgressId === progressId) {
          activeProgressId = null;
          activeProgressHandler = null;
        }
      }
    }

    saveButton.onclick = save;
    cancelButton.onclick = () => {
      modal.hidden = true;
    };
  }

  // ---- Queue ----

  let sortable = null;

  // When the bottom now-playing bar is hidden (admin setting), the currently
  // playing song shouldn't just disappear — it's shown as a highlighted row
  // at the top of the queue instead, with the same play/pause/skip controls
  // (gated by the same .playback-controls-only condition as the bar).
  // Off by default (settings.singerIdentityDisplay === 'off') so the queue
  // looks exactly as it did before this feature existed — see
  // src/settings.js. When enabled, only ever shows fields the item actually
  // has (a queue item added before a guest set a profile, or before this
  // feature existed at all, just has no addedBy/avatar — same
  // graceful-degradation shape as the idle overlay's own addedBy handling).
  function singerIdentityHtml(item) {
    const mode = state.settings.singerIdentityDisplay;
    if (mode === 'off') return '';
    const showAvatar = (mode === 'avatar' || mode === 'both') && item.avatar;
    const showName = (mode === 'name' || mode === 'both') && item.addedBy;
    if (!showAvatar && !showName) return '';
    const avatarHtml = showAvatar
      ? `<img class="singer-avatar" src="/assets/avatars/${encodeURIComponent(item.avatar)}" alt="" />`
      : '';
    const nameHtml = showName ? `<span class="singer-name">${escapeHtml(item.addedBy)}</span>` : '';
    return `<div class="singer-identity">${avatarHtml}${nameHtml}</div>`;
  }

  function renderNowPlayingQueueRow(song) {
    return `
      <li class="song-item now-playing-item">
        <button type="button" class="song-thumb-button" data-open-fullscreen aria-label="${escapeHtml(t('nowPlaying.openFullscreen'))}">
          ${songThumbHtml({ id: song.songId, hasThumbnail: song.hasThumbnail })}
        </button>
        <div class="song-info">
          <span class="now-playing-item-label">${ICONS.playing}${escapeHtml(t('nowPlaying.label'))}</span>
          <div class="song-title">${escapeHtml(song.title)}</div>
          <div class="song-artist">${escapeHtml(song.artist || '')}</div>
          ${singerIdentityHtml(song)}
        </div>
        <div class="now-playing-item-controls playback-controls-only">
          <button type="button" class="icon-button" data-queue-playpause aria-label="${escapeHtml(t(state.paused ? 'nowPlaying.play' : 'nowPlaying.pause'))}">${state.paused ? ICONS.play : ICONS.pause}</button>
          <button type="button" class="icon-button" data-queue-skip aria-label="${escapeHtml(t('nowPlaying.skip'))}">${ICONS.skip}</button>
        </div>
      </li>`;
  }

  // The queue names each guest only by a key derived from their device id (the
  // id itself would let anyone remove their songs), so ask the server for ours.
  async function loadOwnerKey() {
    const deviceId = getDeviceId();
    if (!deviceId) return;
    try {
      state.ownerKey = (await api('GET', `/api/queue/owner-key?deviceId=${encodeURIComponent(deviceId)}`)).ownerKey;
      renderQueue();
    } catch {
      // the remove button on own songs stays hidden until the next connect
    }
  }

  function isOwnQueueItem(item) {
    return Boolean(state.settings.allowRemoveOwnSong && state.ownerKey && item?.ownerKey === state.ownerKey);
  }

  function renderQueue() {
    const list = document.getElementById('queue-list');
    const empty = document.getElementById('queue-empty');

    const showNowPlayingRow = Boolean(state.nowPlaying) && !state.settings.showNowPlayingBar;
    const nowPlayingRowHtml = showNowPlayingRow ? renderNowPlayingQueueRow(state.nowPlaying) : '';

    const dragHandleDots = '<span><i></i><i></i></span>'.repeat(3);
    list.innerHTML = nowPlayingRowHtml + state.queue
      .map((item) => {
        // "Remove my own song" (settings.allowRemoveOwnSong): a guest whose deviceId matches this item's own deviceId can
        // always remove it, regardless of restrictQueueControlsToAdmin — so
        // this button drops the queue-controls-only class (which is what
        // restrictQueueControlsToAdmin actually hides via CSS) rather than
        // being gated by it, for this one row only.
        const isOwnSong = isOwnQueueItem(item);
        const removeButtonClass = isOwnSong ? 'song-action remove' : 'song-action remove queue-controls-only';
        return `
      <li class="song-item" data-id="${escapeHtml(item.id)}">
        <span class="drag-handle queue-controls-only" aria-hidden="true">${dragHandleDots}</span>
        ${songThumbHtml({ id: item.songId, hasThumbnail: item.hasThumbnail })}
        <div class="song-info">
          <div class="song-title">${escapeHtml(item.title)}</div>
          <div class="song-artist">${escapeHtml(item.artist || '')}</div>
          ${singerIdentityHtml(item)}
        </div>
        <button type="button" class="${removeButtonClass}" data-remove="${escapeHtml(item.id)}" aria-label="${escapeHtml(t('action.removeFromQueue'))}">${ICONS.remove}</button>
      </li>`;
      })
      .join('');

    empty.hidden = state.queue.length > 0 || showNowPlayingRow;
    // Two badges share this count: the mobile tab button's (#queue-count)
    // and the desktop column heading's (#queue-count-desktop, see
    // index.html/styles.css) — only one of the two is ever visible at a
    // given width, but both stay in sync so neither goes stale when the
    // viewport crosses the breakpoint.
    document.querySelectorAll('.queue-count-badge').forEach((badge) => {
      badge.hidden = state.queue.length === 0;
      badge.textContent = String(state.queue.length);
    });

    const controlsVisible = queueControlsVisible();
    document.body.classList.toggle('queue-controls-visible', controlsVisible);
    if (!sortable && window.Sortable) {
      sortable = window.Sortable.create(list, {
        handle: '.drag-handle',
        filter: '.now-playing-item',
        animation: 150,
        disabled: !controlsVisible,
        onEnd: onQueueReordered,
      });
    } else if (sortable) {
      sortable.option('disabled', !controlsVisible);
    }
  }

  async function onQueueReordered() {
    // The highlighted now-playing row (see renderNowPlayingQueueRow) isn't a
    // real queue entry and has no drag handle, but it's excluded here too in
    // case Sortable's DOM manipulation ever shifts it — it must never be
    // sent as part of the reorder payload.
    const orderedIds = Array.from(document.querySelectorAll('#queue-list .song-item:not(.now-playing-item)')).map(
      (li) => li.dataset.id,
    );
    try {
      await api('POST', '/api/queue/reorder', { orderedIds });
    } catch {
      showToast(t('toast.queueChangedRefreshing'));
      await refreshQueue();
    }
  }

  async function refreshQueue() {
    try {
      state.queue = await api('GET', '/api/queue');
      renderQueue();
    } catch (err) {
      showToast(err.message);
    }
  }

  // Shared by both the bottom now-playing bar's buttons and the
  // highlighted-queue-row buttons (renderNowPlayingQueueRow) that replace it
  // when the bar is hidden — same action, two possible places to trigger it
  // from.
  async function togglePause() {
    try {
      await api('POST', '/api/playback/pause', { paused: !state.paused });
    } catch (err) {
      showToast(err.message);
    }
  }

  async function skipSong() {
    try {
      await api('POST', '/api/playback/next');
    } catch (err) {
      showToast(err.message);
    }
  }

  function initQueue() {
    document.getElementById('queue-list').addEventListener('click', async (e) => {
      const fullscreenButton = e.target?.closest?.('[data-open-fullscreen]');
      if (fullscreenButton) {
        openNowPlayingFullscreen(fullscreenButton);
        return;
      }
      const removeId = e.target?.closest?.('[data-remove]')?.dataset.remove;
      if (removeId) {
        const item = state.queue.find((i) => i.id === removeId);
        const isOwnSong = isOwnQueueItem(item);
        if (!queueControlsVisible() && !isOwnSong) return;
        try {
          await api('DELETE', `/api/queue/${encodeURIComponent(removeId)}`, { deviceId: getDeviceId() });
        } catch (err) {
          showToast(err.message);
          // A 404 here means this row is stale — the item was already
          // dequeued server-side (most likely: it started playing) but the
          // WS 'queue' broadcast that should have removed it never reached
          // this client (e.g. a backgrounded phone tab silently missing a
          // message). Refetching resyncs the UI to reality instead of
          // leaving a dead row that will just 404 again on every retry —
          // same refetch-and-retry pattern already used for a 409 reorder
          // conflict in onQueueReordered() above.
          await refreshQueue();
        }
        return;
      }
      if (e.target?.closest?.('[data-queue-playpause]')) {
        await togglePause();
      } else if (e.target?.closest?.('[data-queue-skip]')) {
        await skipSong();
      }
    });
  }

  // Floating "jump back to top" buttons (#queue-back-to-top,
  // #search-back-to-top) — only shown once the relevant tab is actually
  // scrolled down some. `scrollEls` covers every element that might be the
  // real scrolling container: the panel itself (mobile's whole-page passive
  // scroll, and desktop's Recommendations/Browse passive scroll — see
  // styles.css's ">=900px .tab-panel{overflow-y:auto}") plus any internally-
  // scrolling list within it (desktop's #queue-list/#search-results/
  // #youtube-results, each overflow-y:auto — see styles.css). At most one of
  // these is ever actually scrolled at a given breakpoint/state, so taking
  // the max works in every layout without needing to detect which one
  // currently applies — same dual-listener idea as attachInfiniteScroll()
  // above, just for the opposite direction (show past a threshold instead of
  // load near the bottom).
  const BACK_TO_TOP_THRESHOLD = 240;

  function initBackToTop(buttonId, panelId, scrollElIds) {
    const button = document.getElementById(buttonId);
    const panel = document.getElementById(panelId);
    const scrollEls = [panel, ...scrollElIds.map((id) => document.getElementById(id))];

    function updateVisibility() {
      if (panel.offsetParent === null) return; // this tab not visible (mobile, other tab active)
      const maxScroll = Math.max(window.scrollY, ...scrollEls.map((el) => el.scrollTop));
      button.hidden = maxScroll < BACK_TO_TOP_THRESHOLD;
    }

    scrollEls.forEach((el) => el.addEventListener('scroll', updateVisibility, { passive: true }));
    window.addEventListener('scroll', updateVisibility, { passive: true });

    button.addEventListener('click', () => {
      scrollEls.forEach((el) => el.scrollTo({ top: 0, behavior: 'smooth' }));
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  }

  // ---- Now playing (bottom bar) ----

  // Desktop-only seek readout (see index.html/styles.css — "there is no
  // room for [this] on a phone").
  // Degrades to elapsed-only, no fill/total, when the song's probed
  // duration is unknown (src/songIndex.js — not every file has one) —
  // never fakes a fraction it doesn't actually know.
  let nowPlayingSeekInterval = null;

  // The last position known for the current song and when that was. Counted on
  // from there at the current speed, and corrected by the server's 'position'
  // message. Call setSeekPosition() before anything that changes the pace
  // (pause, resume, speed), so the time until then is counted at the old one.
  let seekBase = { position: 0, at: Date.now() };

  function seekPosition() {
    if (state.paused) return seekBase.position;
    return seekBase.position + ((Date.now() - seekBase.at) / 1000) * state.playback.speed;
  }

  function setSeekPosition(position = seekPosition()) {
    seekBase = { position, at: Date.now() };
  }

  // Also drives the full-screen view's own seek readout (elapsed/fill/total,
  // #np-fs-*) whenever it's open — same computation, second set of DOM
  // targets, so the two never drift out of sync with each other.
  function updateNowPlayingSeek() {
    const seek = document.getElementById('now-playing-seek');
    const song = state.nowPlaying;
    if (!song) {
      seek.hidden = true;
      return;
    }
    seek.hidden = false;
    const elapsedSeconds = seekPosition();
    const elapsedText = formatDuration(elapsedSeconds);
    document.getElementById('now-playing-elapsed').textContent = elapsedText;
    const fill = document.getElementById('now-playing-seek-fill');
    const totalEl = document.getElementById('now-playing-total');
    const fillPercent = song.duration ? `${Math.min(100, (elapsedSeconds / song.duration) * 100)}%` : '0%';
    if (song.duration) {
      totalEl.hidden = false;
      totalEl.textContent = formatDuration(song.duration);
      fill.style.width = fillPercent;
    } else {
      totalEl.hidden = true;
      fill.style.width = '0%';
    }

    if (!npFsOpen) return;
    document.getElementById('np-fs-elapsed').textContent = elapsedText;
    const fsFill = document.getElementById('np-fs-seek-fill');
    const fsTotal = document.getElementById('np-fs-total');
    fsFill.style.width = fillPercent;
    fsTotal.hidden = !song.duration;
    if (song.duration) fsTotal.textContent = formatDuration(song.duration);
  }

  function renderNowPlaying() {
    const bar = document.getElementById('now-playing-bar');
    const thumb = document.getElementById('now-playing-thumb');
    const thumbPlaceholder = document.getElementById('now-playing-thumb-placeholder');
    const coverButton = document.getElementById('now-playing-cover-button');
    const titleEl = document.getElementById('now-playing-bar-title');
    const artistEl = document.getElementById('now-playing-bar-artist');
    const skipButton = document.getElementById('skip-button');
    const playPauseButton = document.getElementById('playpause-button');
    const favoriteButton = document.getElementById('now-playing-favorite-button');
    const song = state.nowPlaying;

    document.body.classList.toggle('now-playing-bar-visible', Boolean(song) && state.settings.showNowPlayingBar);
    bar.hidden = !song || !state.settings.showNowPlayingBar;
    skipButton.innerHTML = ICONS.skip;
    favoriteButton.innerHTML = ICONS.favorite;
    coverButton.disabled = !song || !state.settings.nowPlayingFullscreenEnabled;

    updateNowPlayingSeek();
    clearInterval(nowPlayingSeekInterval);
    if (song) nowPlayingSeekInterval = setInterval(updateNowPlayingSeek, 1000);

    if (!song) {
      skipButton.disabled = true;
      playPauseButton.disabled = true;
      favoriteButton.disabled = true;
      document.getElementById('now-playing-bar-identity').innerHTML = '';
      renderNowPlayingFullscreen();
      return;
    }

    titleEl.textContent = song.title;
    artistEl.textContent = song.artist || '';
    document.getElementById('now-playing-bar-identity').innerHTML = singerIdentityHtml(song);

    const showThumb = state.settings.showThumbnailInNowPlayingBar && song.hasThumbnail && !thumbnailsHiddenLocally();
    thumb.hidden = !showThumb;
    thumb.src = showThumb ? `/api/songs/${encodeURIComponent(song.songId)}/thumbnail` : '';
    thumbPlaceholder.hidden = showThumb;

    skipButton.disabled = false;
    playPauseButton.disabled = false;
    playPauseButton.innerHTML = state.paused ? ICONS.play : ICONS.pause;
    playPauseButton.setAttribute('aria-label', t(state.paused ? 'nowPlaying.play' : 'nowPlaying.pause'));

    favoriteButton.disabled = false;
    favoriteButton.classList.toggle('is-favorited', state.nowPlayingFavorite);
    favoriteButton.setAttribute('aria-label', t(state.nowPlayingFavorite ? 'action.removeFavorite' : 'action.addFavorite'));

    renderNowPlayingFullscreen();
  }

  // See state.nowPlayingFavorite's own comment — the nowPlaying WS payload
  // doesn't carry this, so it's fetched separately whenever the playing song
  // changes. requestToken guards against an older song's fetch resolving
  // after a newer song has already started (same monotonic-token pattern as
  // initSearch()'s searchRequestId).
  let nowPlayingFavoriteRequestToken = 0;
  async function loadNowPlayingFavoriteState(songId) {
    const token = ++nowPlayingFavoriteRequestToken;
    try {
      const song = await api('GET', `/api/songs/${encodeURIComponent(songId)}`);
      if (token !== nowPlayingFavoriteRequestToken) return; // superseded by a newer song change
      state.nowPlayingFavorite = Boolean(song?.isFavorite);
    } catch {
      if (token !== nowPlayingFavoriteRequestToken) return;
      state.nowPlayingFavorite = false; // best-effort — a guest can still favorite it fresh
    }
    renderNowPlaying();
  }

  function updateFavoritesVisibility() {
    document.getElementById('now-playing-favorite-button').hidden = !state.settings.favoritesEnabled;
  }

  function initNowPlaying() {
    document.getElementById('skip-button').addEventListener('click', skipSong);
    document.getElementById('playpause-button').addEventListener('click', togglePause);
    document.getElementById('now-playing-favorite-button').addEventListener('click', (e) => {
      if (state.nowPlaying) toggleFavorite(state.nowPlaying.songId, e.currentTarget);
    });
    document.getElementById('now-playing-cover-button').addEventListener('click', (e) => openNowPlayingFullscreen(e.currentTarget));
  }

  // ---- Now playing (full-screen view) ----

  // Opened by tapping the cover in the bar (#now-playing-cover-button) or
  // the queue's own now-playing row ([data-open-fullscreen], see
  // renderNowPlayingQueueRow) — those two triggers are already mutually
  // exclusive (the queue row only exists when the bar is hidden, see
  // renderQueue). Morphs the tapped cover's actual on-screen rect into the
  // centered full-screen cover via a manual FLIP (Web Animations API,
  // transform/border-radius only — nothing width/height-based, so no layout
  // thrash) rather than the View Transitions API, for broader phone-browser
  // support. The morph runs on #np-fs-cover-wrap; the coin-flip-to-metadata
  // rotateY runs on the nested #np-fs-cover — kept on separate elements so
  // the two transforms never fight over the same element's transform
  // property. Skipped under prefers-reduced-motion — the view just appears.
  let npFsOpen = false;
  let npFsFlipped = false;
  let npFsSongId = null;

  function reducedMotion() {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  // ---- Full-screen cover tilt (drag / device-tilt specular tracking) ----
  // Pointer drag or phone gyroscope shifts a rotateX/Y tilt on
  // #np-fs-cover-tilt plus a matching shimmer offset, damped each frame
  // (lerp toward target) rather than CSS-transitioned — see the CSS
  // comment on .np-fs-cover-tilt for why this is a separate element from
  // the flip's own rotateY.
  let npFsTiltRunning = false;
  let npFsTiltDragging = false;
  let npFsTargetTiltX = 0;
  let npFsTargetTiltY = 0;
  let npFsCurrentTiltX = 0;
  let npFsCurrentTiltY = 0;
  let npFsMotionPermissionAsked = false;

  // iOS requires a user-gesture-initiated call to unlock deviceorientation
  // events. Callers are all synchronous click/pointerdown handlers.
  function ensureNpFsMotionPermission() {
    if (npFsMotionPermissionAsked) return;
    npFsMotionPermissionAsked = true;
    if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
      DeviceOrientationEvent.requestPermission().catch(() => {});
    }
  }

  function setNpFsTiltTargetFromPoint(clientX, clientY) {
    const rect = document.getElementById('np-fs-cover-wrap').getBoundingClientRect();
    if (!rect.width) return;
    const normX = (clientX - (rect.left + rect.width / 2)) / (rect.width / 2);
    const normY = (clientY - (rect.top + rect.height / 2)) / (rect.height / 2);
    npFsTargetTiltX = Math.max(-15, Math.min(15, normX * 13));
    npFsTargetTiltY = Math.max(-15, Math.min(15, normY * 13));
  }

  function npFsTiltFrame() {
    if (!npFsTiltRunning) return;
    npFsCurrentTiltX += (npFsTargetTiltX - npFsCurrentTiltX) * 0.12;
    npFsCurrentTiltY += (npFsTargetTiltY - npFsCurrentTiltY) * 0.12;
    document.getElementById('np-fs-cover-tilt').style.transform =
      `rotateX(${(-npFsCurrentTiltY).toFixed(2)}deg) rotateY(${npFsCurrentTiltX.toFixed(2)}deg)`;
    const shimmerX = (npFsCurrentTiltX * 10).toFixed(1);
    const shimmerY = (npFsCurrentTiltY * 10).toFixed(1);
    document.querySelectorAll('#np-fs-cover-tilt .np-fs-cover-shimmer').forEach((el) => {
      el.style.transform = `translate(${shimmerX}px, ${shimmerY}px)`;
    });
    requestAnimationFrame(npFsTiltFrame);
  }

  function startNpFsTilt() {
    if (reducedMotion() || npFsTiltRunning) return;
    npFsTiltRunning = true;
    requestAnimationFrame(npFsTiltFrame);
  }

  // Also resets transforms to neutral so a reopen doesn't inherit the last
  // session's tilt/shimmer offset.
  function stopNpFsTilt() {
    npFsTiltRunning = false;
    npFsTiltDragging = false;
    npFsTargetTiltX = 0;
    npFsTargetTiltY = 0;
    npFsCurrentTiltX = 0;
    npFsCurrentTiltY = 0;
    const tilt = document.getElementById('np-fs-cover-tilt');
    if (tilt) tilt.style.transform = '';
    document.querySelectorAll('#np-fs-cover-tilt .np-fs-cover-shimmer').forEach((el) => {
      el.style.transform = '';
    });
  }

  function handleNpFsDeviceOrientation(e) {
    if (!npFsOpen || npFsTiltDragging || e.gamma === null || e.beta === null) return;
    npFsTargetTiltX = Math.max(-14, Math.min(14, e.gamma * 0.35));
    npFsTargetTiltY = Math.max(-14, Math.min(14, (e.beta - 45) * 0.35));
  }

  function initNowPlayingCoverTilt() {
    const wrap = document.getElementById('np-fs-cover-wrap');
    wrap.addEventListener('pointerdown', (e) => {
      if (reducedMotion()) return;
      ensureNpFsMotionPermission();
      npFsTiltDragging = true;
      wrap.setPointerCapture(e.pointerId);
      setNpFsTiltTargetFromPoint(e.clientX, e.clientY);
    });
    wrap.addEventListener('pointermove', (e) => {
      if (npFsTiltDragging) setNpFsTiltTargetFromPoint(e.clientX, e.clientY);
    });
    const stopDrag = (e) => {
      if (!npFsTiltDragging) return;
      npFsTiltDragging = false;
      try {
        wrap.releasePointerCapture(e.pointerId);
      } catch (err) {
        // pointer capture already released (e.g. pointercancel) — ignore.
      }
    };
    wrap.addEventListener('pointerup', stopDrag);
    wrap.addEventListener('pointercancel', stopDrag);
    if (typeof DeviceOrientationEvent !== 'undefined') {
      window.addEventListener('deviceorientation', handleNpFsDeviceOrientation);
    }
  }

  // The actual visible cover element inside a trigger button, not the
  // button itself — its own padding/border would throw the morph's start
  // rect off.
  function coverVisibleEl(triggerEl) {
    const img = triggerEl.querySelector('img');
    if (img && !img.hidden && img.src) return img;
    return triggerEl.querySelector('.song-thumb-placeholder, .now-playing-thumb-placeholder') || triggerEl;
  }

  // Only real fields ever appear — no Album/Year/Genre row is fabricated for
  // a file whose tags don't have it (see src/songIndex.js/playbackOrchestrator.js).
  function renderNowPlayingFullscreenMeta(song) {
    const rows = [
      song.artist && [t('nowPlaying.metaArtist'), song.artist],
      song.album && [t('nowPlaying.metaAlbum'), song.album],
      song.year && [t('nowPlaying.metaYear'), song.year],
      song.genre && [t('nowPlaying.metaGenre'), song.genre],
    ].filter(Boolean);
    const rowsHtml = rows
      .map(
        ([label, value]) =>
          `<div class="np-fs-meta-row"><span class="np-fs-meta-label">${escapeHtml(label)}</span><span class="np-fs-meta-value">${escapeHtml(value)}</span></div>`,
      )
      .join('');
    return rowsHtml + singerIdentityHtml(song);
  }

  // GET /api/songs/:id carries hasLyrics (Task 5), which the 'nowPlaying' WS
  // payload itself doesn't (it's built by PlaybackOrchestrator, which has no
  // LyricsStore access) — so fetch it separately on every real song change.
  // requestToken guards against an older song's fetch resolving after a
  // newer song has already started (same monotonic-token pattern as
  // initSearch()'s searchRequestId).
  let nowPlayingSongMetaRequestToken = 0;
  async function loadNowPlayingSongMeta(songId) {
    const token = ++nowPlayingSongMetaRequestToken;
    try {
      const song = await api('GET', `/api/songs/${encodeURIComponent(songId)}`);
      if (token !== nowPlayingSongMetaRequestToken) return; // superseded by a newer song change
      state.nowPlayingHasLyrics = Boolean(song?.hasLyrics);
    } catch {
      if (token !== nowPlayingSongMetaRequestToken) return;
      state.nowPlayingHasLyrics = false; // best-effort — worst case the button stays hidden
    }
    updateLyricsVisibility();
  }

  function updateLyricsVisibility() {
    document.getElementById('np-fs-lyrics-button').hidden = !state.settings.lyricsEnabled || !state.nowPlayingHasLyrics;
  }

  function renderNowPlayingFullscreenContent() {
    const song = state.nowPlaying;
    if (!song) return;
    document.getElementById('np-fs-title').textContent = song.title;
    document.getElementById('np-fs-artist').textContent = song.artist || '';
    document.getElementById('np-fs-meta').innerHTML = renderNowPlayingFullscreenMeta(song);
    updateLyricsVisibility();

    const showThumb = song.hasThumbnail && state.settings.thumbnailsEnabled && !thumbnailsHiddenLocally();
    document.getElementById('np-fs-cover-front').classList.toggle('no-thumb', !showThumb);
    document.getElementById('np-fs-cover-img').src = showThumb ? `/api/songs/${encodeURIComponent(song.songId)}/thumbnail` : '';

    const playPauseButton = document.getElementById('np-fs-playpause-button');
    playPauseButton.innerHTML = state.paused ? ICONS.play : ICONS.pause;
    playPauseButton.setAttribute('aria-label', t(state.paused ? 'nowPlaying.play' : 'nowPlaying.pause'));
    document.getElementById('np-fs-skip-button').innerHTML = ICONS.skip;
  }

  // Re-run on every state.nowPlaying change (see renderNowPlaying) so the
  // view stays live while open. A song change while open (including it
  // ending with nothing next) closes it — there's no sane morph target for
  // a song that isn't the one that was tapped anymore.
  function renderNowPlayingFullscreen() {
    if (!npFsOpen) return;
    const song = state.nowPlaying;
    if (!song || song.songId !== npFsSongId) {
      closeNowPlayingFullscreen();
      return;
    }
    renderNowPlayingFullscreenContent();
  }

  function openNowPlayingFullscreen(triggerEl) {
    if (!state.settings.nowPlayingFullscreenEnabled || !state.nowPlaying) return;
    const overlay = document.getElementById('now-playing-fullscreen');
    const wrap = document.getElementById('np-fs-cover-wrap');
    const front = document.getElementById('np-fs-cover-front');
    const cover = document.getElementById('np-fs-cover');

    npFsOpen = true;
    npFsFlipped = false;
    npFsSongId = state.nowPlaying.songId;
    cover.classList.remove('np-fs-cover-flipped');
    renderNowPlayingFullscreenContent();
    updateNowPlayingSeek();

    overlay.hidden = false;
    // In case this reopens mid-close (rapid close/tap-cover again): drop any
    // still-pending close-fade state so the reopened view isn't left at
    // opacity 0, and so that close's own delayed finish() (guarded below)
    // doesn't hide it again after it does have.
    overlay.classList.remove('np-fs-closing');
    document.body.classList.add('np-fs-open');

    ensureNpFsMotionPermission();
    stopNpFsTilt();
    startNpFsTilt();

    if (reducedMotion()) return;

    const sourceEl = coverVisibleEl(triggerEl);
    const sourceRect = sourceEl.getBoundingClientRect();
    const targetRect = wrap.getBoundingClientRect();
    if (!sourceRect.width || !targetRect.width) return; // nothing sane to animate from/to

    const translateX = sourceRect.left + sourceRect.width / 2 - (targetRect.left + targetRect.width / 2);
    const translateY = sourceRect.top + sourceRect.height / 2 - (targetRect.top + targetRect.height / 2);
    const scaleX = sourceRect.width / targetRect.width;
    const scaleY = sourceRect.height / targetRect.height;
    const timing = { duration: 420, easing: 'cubic-bezier(.4, 0, .2, 1)' };

    wrap.animate([{ transform: `translate(${translateX}px, ${translateY}px) scale(${scaleX}, ${scaleY})` }, { transform: 'none' }], timing);
    front.animate([{ borderRadius: getComputedStyle(sourceEl).borderRadius }, { borderRadius: getComputedStyle(front).borderRadius }], timing);
  }

  function closeNowPlayingFullscreen() {
    if (!npFsOpen) return;
    npFsOpen = false;
    npFsSongId = null;
    stopNpFsTilt();
    const overlay = document.getElementById('now-playing-fullscreen');
    document.body.classList.remove('np-fs-open');
    if (reducedMotion()) {
      overlay.hidden = true;
      return;
    }
    overlay.classList.add('np-fs-closing');
    const finish = () => {
      // Guards a reopen that happened during this close's fade — npFsOpen
      // would be true again by the time this fires, and this stale close
      // must not hide it out from under the reopened view.
      if (npFsOpen) return;
      overlay.hidden = true;
      overlay.classList.remove('np-fs-closing');
    };
    overlay.addEventListener('transitionend', finish, { once: true });
    // Belt-and-suspenders: transitionend can be missed (e.g. tab backgrounded
    // mid-transition) — same convention as other transition-driven UI here.
    setTimeout(finish, 300);
  }

  async function openLyricsPanel() {
    if (!state.nowPlaying) return;
    const panel = document.getElementById('lyrics-panel');
    const textEl = document.getElementById('lyrics-panel-text');
    textEl.textContent = '';
    panel.hidden = false;
    try {
      const { lyrics } = await api('GET', `/api/songs/${encodeURIComponent(state.nowPlaying.songId)}/lyrics`);
      textEl.textContent = lyrics;
    } catch (err) {
      panel.hidden = true;
      showToast(err.message);
    }
  }

  function closeLyricsPanel() {
    document.getElementById('lyrics-panel').hidden = true;
  }

  function initLyricsPanel() {
    document.getElementById('lyrics-panel-close').addEventListener('click', closeLyricsPanel);
  }

  function toggleNowPlayingFlip() {
    npFsFlipped = !npFsFlipped;
    document.getElementById('np-fs-cover').classList.toggle('np-fs-cover-flipped', npFsFlipped);
  }

  function initNowPlayingFullscreen() {
    document.getElementById('np-fs-close-button').addEventListener('click', closeNowPlayingFullscreen);
    document.getElementById('np-fs-flip-button').addEventListener('click', toggleNowPlayingFlip);
    document.getElementById('np-fs-playpause-button').addEventListener('click', togglePause);
    document.getElementById('np-fs-skip-button').addEventListener('click', skipSong);
    document.getElementById('np-fs-lyrics-button').addEventListener('click', openLyricsPanel);
    initNowPlayingCoverTilt();
  }

  // ---- Main-search filters UI (settings.searchFiltersEnabled) ----
  //
  // Choices (which channels are hidden, whether compilations are hidden) are
  // per-device, in localStorage — same convention as HIDE_THUMBNAILS_KEY
  // above — and outlive the admin setting being toggled off, same as that
  // one. The channel list itself is fetched once per page load and cached,
  // not re-fetched every time the panel opens (it only changes on a rescan).

  const SEARCH_FILTERS_KEY = 'karaoke.searchFilters';

  function loadSearchFilterState() {
    try {
      const parsed = JSON.parse(localStorage.getItem(SEARCH_FILTERS_KEY));
      if (!parsed || typeof parsed !== 'object') throw new Error('no stored filters');
      return {
        hiddenChannels: Array.isArray(parsed.hiddenChannels) ? parsed.hiddenChannels : [],
        hideCompilations: parsed.hideCompilations === true,
        hideYoutubeDownloads: parsed.hideYoutubeDownloads === true,
      };
    } catch {
      return { hiddenChannels: [], hideCompilations: false, hideYoutubeDownloads: false };
    }
  }

  function saveSearchFilterState() {
    try {
      localStorage.setItem(SEARCH_FILTERS_KEY, JSON.stringify(searchFilterState));
    } catch {
      // per-viewer convenience only; fine if it doesn't persist
    }
  }

  const searchFilterState = loadSearchFilterState();
  let searchFilterChannels = null; // null = not fetched yet; see openSearchFiltersModal()

  function updateSearchFilterVisibility() {
    document.getElementById('search-filter-toggle').hidden = !state.settings.searchFiltersEnabled;
    if (!state.settings.searchFiltersEnabled) document.getElementById('search-filters-modal').hidden = true;
  }

  function updateSearchFilterBadge() {
    const count = searchFilterState.hiddenChannels.length
      + (searchFilterState.hideCompilations ? 1 : 0)
      + (searchFilterState.hideYoutubeDownloads ? 1 : 0);
    const badge = document.getElementById('search-filter-badge');
    badge.hidden = count === 0;
    badge.textContent = String(count);
  }

  function renderSearchFilterChannels() {
    const libraryChannels = searchFilterChannels?.libraryChannels || [];
    document.getElementById('search-filters-channels-empty').hidden = libraryChannels.length > 0;
    document.getElementById('search-filters-channel-list').innerHTML = libraryChannels
      .map((channel) => {
        const checked = searchFilterState.hiddenChannels.includes(channel) ? '' : 'checked';
        const safeChannel = escapeHtml(channel);
        return `<label class="switch-row"><span>${safeChannel}</span><input type="checkbox" data-channel="${safeChannel}" ${checked} /></label>`;
      })
      .join('');
    // One umbrella toggle for every YouTube-fallback download instead of a
    // per-video-channel row each —
    // only shown at all once there's at least one downloaded song to hide.
    document.getElementById('search-filter-youtube-row').hidden = !searchFilterChannels?.hasDownloadedSongs;
    document.getElementById('search-filter-hide-youtube-downloads').checked = searchFilterState.hideYoutubeDownloads;
  }

  // Checkbox checked = channel visible (the natural reading), so it's the
  // *unchecked* ones that get added to hiddenChannels.
  function applySearchFilterChange() {
    saveSearchFilterState();
    updateSearchFilterBadge();
    renderSearchResults(state.lastSongs); // re-filter in place, no re-fetch
  }

  // Desktop only (see styles.css's #search-filters-modal override in the
  // 900px media query) — positions the sheet as a floating popover anchored
  // at the filter icon's top-right corner. Mobile keeps the plain CSS-only
  // bottom sheet, so this clears any stale inline position left over from a
  // wider viewport rather than ever positioning it there.
  function positionSearchFiltersPopover() {
    const sheet = document.querySelector('#search-filters-modal .settings-sheet');
    if (!isDesktopLayout()) {
      sheet.style.top = '';
      sheet.style.right = '';
      return;
    }
    const rect = document.getElementById('search-filter-toggle').getBoundingClientRect();
    sheet.style.top = `${rect.bottom + 8}px`;
    sheet.style.right = `${window.innerWidth - rect.right}px`;
  }

  async function openSearchFiltersModal() {
    document.getElementById('search-filters-modal').hidden = false;
    positionSearchFiltersPopover();
    document.getElementById('search-filter-hide-compilations').checked = searchFilterState.hideCompilations;
    if (searchFilterChannels === null) {
      try {
        searchFilterChannels = await api('GET', '/api/songs/channels');
      } catch {
        searchFilterChannels = { libraryChannels: [], hasDownloadedSongs: false };
      }
    }
    renderSearchFilterChannels();
  }

  function closeSearchFiltersModal() {
    document.getElementById('search-filters-modal').hidden = true;
  }

  function initSearchFilters() {
    document.getElementById('search-filter-toggle').addEventListener('click', openSearchFiltersModal);
    document.getElementById('search-filters-close').addEventListener('click', closeSearchFiltersModal);
    document.getElementById('search-filter-hide-compilations').addEventListener('change', (e) => {
      searchFilterState.hideCompilations = e.target.checked;
      applySearchFilterChange();
    });
    document.getElementById('search-filter-hide-youtube-downloads').addEventListener('change', (e) => {
      searchFilterState.hideYoutubeDownloads = e.target.checked;
      applySearchFilterChange();
    });
    document.getElementById('search-filters-channel-list').addEventListener('change', (e) => {
      const checkbox = e.target.closest('input[data-channel]');
      if (!checkbox) return;
      const channel = checkbox.dataset.channel;
      searchFilterState.hiddenChannels = checkbox.checked
        ? searchFilterState.hiddenChannels.filter((c) => c !== channel)
        : [...searchFilterState.hiddenChannels, channel];
      applySearchFilterChange();
    });
    updateSearchFilterBadge();
  }

  // ---- Artist catalogue overlay (settings.catalogueEnabled) ----
  //
  // Two views swapped in place: the artist index (pinned artist search bar,
  // letter sections, jump strip) and one artist's songs. Song rows reuse
  // songItemHtml + attachAddToQueueHandler, so queueing / version picker /
  // details line behave exactly like main search. The artist list is fetched
  // fresh on every open — a rescan is picked up on next open, no live push.

  const catalogueState = { open: false, artists: [], indexScrollTop: 0, requestId: 0, reloadOnBack: false, loaded: false };

  function updateCatalogueVisibility() {
    document.getElementById('catalogue-toggle').hidden = !state.settings.catalogueEnabled;
    if (!state.settings.catalogueEnabled) closeCatalogue();
  }

  function setCatalogueIndexStatus(text, { retry = false } = {}) {
    document.getElementById('catalogue-index-status').hidden = !text;
    document.getElementById('catalogue-index-status-text').textContent = text;
    document.getElementById('catalogue-retry').hidden = !retry;
  }

  // The wide-screen half of the catalogue, see catalogueStage.js.
  const catalogueStage = window.createCatalogueStage(document.getElementById('catalogue-stage'), {
    loadImages: loadThumbs,
    onPickArtist: openCatalogueArtist,
    onPickSong: (id) => catalogueSongRow(id)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }),
  });

  function catalogueSongRow(id) {
    return document.querySelector(`#catalogue-song-list [data-id="${CSS.escape(id)}"]`);
  }

  function catalogueCoversShown() {
    return state.settings.thumbnailsEnabled && !thumbnailsHiddenLocally();
  }

  async function showCatalogueDrift() {
    if (!catalogueStage.isWide() || !catalogueCoversShown()) return catalogueStage.clear();
    const requestId = catalogueState.requestId;
    const covers = await api('GET', '/api/catalogue/covers').catch(() => []);
    if (catalogueState.open && requestId === catalogueState.requestId) catalogueStage.showDrift(covers);
  }

  function showCatalogueArtistStage(artist, songs) {
    const setPhotos = catalogueStage.showArtist({
      name: artist.label,
      countText: t('catalogue.songCount').replace('{count}', String(artist.count)),
      songs,
      showCovers: catalogueCoversShown(),
    });
    if (!catalogueStage.isWide() || !state.settings.artistPhotosEnabled) return;
    api('GET', `/api/artists/${encodeURIComponent(artist.key)}/photos`).then(setPhotos).catch(() => {}); // decoration only
  }

  function showCatalogueView(view) {
    document.getElementById('catalogue-index-view').hidden = view !== 'index';
    document.getElementById('catalogue-artist-view').hidden = view !== 'artist';
  }

  function openCatalogue() {
    if (!state.settings.catalogueEnabled) return;
    catalogueState.open = true;
    document.getElementById('catalogue-search').value = '';
    showCatalogueView('index');
    document.getElementById('catalogue').hidden = false;
    document.body.classList.add('catalogue-open');
    loadCatalogueArtists();
    showCatalogueDrift();
  }

  function closeCatalogue() {
    if (!catalogueState.open) return;
    catalogueState.open = false;
    catalogueState.requestId += 1; // drops any in-flight fetch
    document.getElementById('catalogue').hidden = true;
    document.body.classList.remove('catalogue-open');
    catalogueStage.clear();
    hideCatalogueJumpBubble();
  }

  async function loadCatalogueArtists() {
    const requestId = ++catalogueState.requestId;
    catalogueState.artists = [];
    catalogueState.loaded = false;
    document.getElementById('catalogue-artist-list').innerHTML = '';
    document.getElementById('catalogue-jump-strip').innerHTML = '';
    setCatalogueIndexStatus('');
    try {
      const artists = await api('GET', '/api/artists');
      if (requestId !== catalogueState.requestId) return;
      const unknownText = t('catalogue.unknownArtist');
      const compilationsSuffix = t('catalogue.compilationsSuffix');
      catalogueState.artists = artists.map((artist) => ({ ...artist, label: artistLabel(artist, unknownText, compilationsSuffix) }));
      catalogueState.loaded = true;
      renderCatalogueIndex();
      document.getElementById('catalogue-index-scroll').scrollTop = 0;
    } catch {
      if (requestId !== catalogueState.requestId) return;
      setCatalogueIndexStatus(t('catalogue.loadError'), { retry: true });
    }
  }

  function renderCatalogueIndex() {
    const query = document.getElementById('catalogue-search').value;
    const searching = query.trim().length > 0;
    const artists = filterArtists(catalogueState.artists, query, state.settings.russianTransliterationSearch);
    let html = '';
    let lastSection = null;
    for (const artist of artists) {
      if (!searching && artist.section !== lastSection) {
        lastSection = artist.section;
        html += `<li class="catalogue-section-header" data-section="${escapeHtml(artist.section)}">${escapeHtml(artist.section)}</li>`;
      }
      html += `<li><button type="button" class="catalogue-artist-row" data-key="${escapeHtml(artist.key)}"><span class="catalogue-artist-name">${escapeHtml(artist.label)}</span><span class="catalogue-artist-count">${artist.count}</span></button></li>`;
    }
    document.getElementById('catalogue-artist-list').innerHTML = html;

    const strip = document.getElementById('catalogue-jump-strip');
    strip.hidden = searching;
    strip.innerHTML = searching
      ? ''
      : [...new Set(artists.map((a) => a.section))].map((s) => `<button type="button" data-section="${escapeHtml(s)}">${escapeHtml(s)}</button>`).join('');

    if (!catalogueState.loaded) {
      // Not loaded yet (still loading, or the fetch failed) — leave the
      // status line (spinner text, or the error + Retry button) as-is; don't
      // overwrite it with "no library" just because artists is still empty.
    } else if (catalogueState.artists.length === 0) setCatalogueIndexStatus(t('search.empty.noLibrary'));
    else setCatalogueIndexStatus(artists.length === 0 ? t('catalogue.noMatches') : '');
  }

  // Deliberately doesn't scrollIntoView() the header itself: once a
  // position:sticky header has ever been "stuck" (true for every section
  // above the one currently on screen, not just the active one — sticky's
  // containing block here is the whole shared <ul>), Chromium/Firefox report
  // its getBoundingClientRect()/offsetTop as its clamped stuck position, not
  // its real place in the flow. scrollIntoView then sees the header as
  // already satisfying block:'start' and no-ops — the real bug behind
  // "scrolling to the bottom blocks jumping back up via the strip" (any
  // header you've scrolled past is permanently misreported this way).
  // header.nextElementSibling (the section's first artist row, a normal
  // position:static <li>) always reports its true static offset regardless
  // of scroll, so anchor off that instead and back off by the header's own
  // (position-independent) height.
  function jumpToCatalogueSectionAt(x, y) {
    const button = document.elementFromPoint(x, y)?.closest?.('#catalogue-jump-strip button');
    if (!button) {
      hideCatalogueJumpBubble();
      return;
    }
    const header = document.querySelector(`#catalogue-artist-list .catalogue-section-header[data-section="${CSS.escape(button.dataset.section)}"]`);
    if (!header) return;
    const scroller = document.getElementById('catalogue-index-scroll');
    const anchor = header.nextElementSibling || header;
    scroller.scrollTop = Math.max(0, anchor.offsetTop - header.offsetHeight);
    showCatalogueJumpBubble(button.dataset.section, y);
  }

  // y is the touch/pointer's viewport clientY — .catalogue-jump-bubble is
  // positioned absolutely within .catalogue-body, so its `top` needs that
  // ancestor's own viewport offset subtracted back out.
  function showCatalogueJumpBubble(letter, y) {
    const bodyRect = document.querySelector('.catalogue-body').getBoundingClientRect();
    document.getElementById('catalogue-jump-bubble-letter').textContent = letter;
    document.getElementById('catalogue-jump-bubble').style.top = `${y - bodyRect.top}px`;
    document.getElementById('catalogue-jump-bubble').hidden = false;
  }

  function hideCatalogueJumpBubble() {
    document.getElementById('catalogue-jump-bubble').hidden = true;
  }

  async function openCatalogueArtist(key) {
    const artist = catalogueState.artists.find((a) => a.key === key);
    if (!artist) return;
    catalogueState.reloadOnBack = false;
    catalogueState.indexScrollTop = document.getElementById('catalogue-index-scroll').scrollTop;
    const requestId = ++catalogueState.requestId;
    document.getElementById('catalogue-artist-name').textContent = artist.label;
    document.getElementById('catalogue-artist-count').textContent = t('catalogue.songCount').replace('{count}', String(artist.count));
    const list = document.getElementById('catalogue-song-list');
    list.innerHTML = '';
    document.getElementById('catalogue-artist-status').hidden = true;
    showCatalogueView('artist');
    document.getElementById('catalogue-artist-scroll').scrollTop = 0;
    try {
      const songs = await api('GET', `/api/artists/${encodeURIComponent(key)}/songs`);
      if (requestId !== catalogueState.requestId) return;
      rememberSongsById(state.songsById, songs);
      const shown = collapseDuplicatesForDisplay(songs, state.settings.duplicateVersionPicker);
      list.innerHTML = shown.map(songItemHtml).join('');
      showCatalogueArtistStage(artist, shown);
    } catch (err) {
      if (requestId !== catalogueState.requestId) return;
      // 404 = the artist vanished in a rescan since the index loaded — Back
      // then refetches the index instead of restoring the stale one.
      catalogueState.reloadOnBack = err.status === 404;
      document.getElementById('catalogue-artist-status-text').textContent = t(err.status === 404 ? 'catalogue.artistNotFound' : 'catalogue.loadError');
      document.getElementById('catalogue-artist-status').hidden = false;
    }
  }

  function backToCatalogueIndex() {
    catalogueState.requestId += 1;
    showCatalogueView('index');
    if (catalogueState.reloadOnBack) {
      catalogueState.reloadOnBack = false;
      loadCatalogueArtists();
      showCatalogueDrift();
      return;
    }
    showCatalogueDrift();
    document.getElementById('catalogue-index-scroll').scrollTop = catalogueState.indexScrollTop;
  }

  function initCatalogue() {
    document.getElementById('catalogue-toggle').addEventListener('click', openCatalogue);
    document.getElementById('catalogue-close').addEventListener('click', closeCatalogue);
    document.getElementById('catalogue-back').addEventListener('click', backToCatalogueIndex);
    document.getElementById('catalogue-retry').addEventListener('click', loadCatalogueArtists);
    document.getElementById('catalogue-search').addEventListener('input', () => {
      renderCatalogueIndex();
      document.getElementById('catalogue-index-scroll').scrollTop = 0;
    });
    document.getElementById('catalogue-artist-list').addEventListener('click', (e) => {
      const row = e.target?.closest?.('.catalogue-artist-row');
      if (row) openCatalogueArtist(row.dataset.key);
    });

    // Tap or drag along the strip, contacts-app style.
    const strip = document.getElementById('catalogue-jump-strip');
    let dragging = false;
    strip.addEventListener('pointerdown', (e) => {
      dragging = true;
      strip.setPointerCapture(e.pointerId);
      jumpToCatalogueSectionAt(e.clientX, e.clientY);
    });
    strip.addEventListener('pointermove', (e) => {
      if (dragging) jumpToCatalogueSectionAt(e.clientX, e.clientY);
    });
    const stopDragging = () => {
      dragging = false;
      hideCatalogueJumpBubble();
    };
    strip.addEventListener('pointerup', stopDragging);
    strip.addEventListener('pointercancel', stopDragging);

    // Pointing at a song lifts its cover on the stage.
    const songList = document.getElementById('catalogue-song-list');
    const highlight = (e) => catalogueStage.highlight(e.target.closest('[data-id]')?.dataset.id);
    songList.addEventListener('mouseover', highlight);
    songList.addEventListener('focusin', highlight);
    songList.addEventListener('mouseleave', () => catalogueStage.highlight(null));
    songList.addEventListener('focusout', () => catalogueStage.highlight(null));

    attachAddToQueueHandler('catalogue-song-list');
    attachLongPressFavorite('catalogue-song-list');
  }

  // ---- Playback controls ----

  function renderPlayback() {
    const speedSlider = document.getElementById('speed-slider');
    const keySlider = document.getElementById('key-slider');
    const volumeSlider = document.getElementById('volume-slider');
    if (document.activeElement !== speedSlider) speedSlider.value = String(state.playback.speed);
    if (document.activeElement !== keySlider) keySlider.value = String(state.playback.keySemitones);
    if (document.activeElement !== volumeSlider) volumeSlider.value = String(state.playback.volume);
    document.getElementById('speed-value').textContent = formatSpeed(state.playback.speed);
    document.getElementById('key-value').textContent = formatKey(state.playback.keySemitones);
    document.getElementById('volume-value').textContent = `${Math.round(state.playback.volume)}%`;
    setRangeFill(speedSlider, { color: '--accent' });
    setRangeFill(keySlider, { centered: true, color: '--accent-2' });
    setRangeFill(volumeSlider, { color: '--accent' });
    const muteButton = document.getElementById('mute-button');
    muteButton.classList.toggle('is-muted', state.playback.muted);
    muteButton.setAttribute('aria-label', t(state.playback.muted ? 'playback.unmute' : 'playback.mute'));
  }

  function initPlayback() {
    const speedSlider = document.getElementById('speed-slider');
    const keySlider = document.getElementById('key-slider');
    const volumeSlider = document.getElementById('volume-slider');
    const muteButton = document.getElementById('mute-button');
    const status = document.getElementById('playback-status');

    speedSlider.addEventListener('input', () => {
      document.getElementById('speed-value').textContent = formatSpeed(Number(speedSlider.value));
      setRangeFill(speedSlider, { color: '--accent' });
    });
    keySlider.addEventListener('input', () => {
      document.getElementById('key-value').textContent = formatKey(Number(keySlider.value));
      setRangeFill(keySlider, { centered: true, color: '--accent-2' });
    });
    volumeSlider.addEventListener('input', () => {
      document.getElementById('volume-value').textContent = `${volumeSlider.value}%`;
      setRangeFill(volumeSlider, { color: '--accent' });
    });

    speedSlider.addEventListener('change', async () => {
      try {
        status.hidden = true;
        await api('POST', '/api/playback/speed', { speed: Number(speedSlider.value) });
      } catch (err) {
        status.hidden = false;
        status.textContent = err.message;
      }
    });
    keySlider.addEventListener('change', async () => {
      try {
        status.hidden = true;
        await api('POST', '/api/playback/key', { semitones: Number(keySlider.value) });
      } catch (err) {
        status.hidden = false;
        status.textContent = err.message;
      }
    });
    volumeSlider.addEventListener('change', async () => {
      try {
        status.hidden = true;
        await api('POST', '/api/playback/volume', { volume: Number(volumeSlider.value) });
      } catch (err) {
        status.hidden = false;
        status.textContent = err.message;
      }
    });
    muteButton.addEventListener('click', async () => {
      try {
        status.hidden = true;
        await api('POST', '/api/playback/mute', { muted: !state.playback.muted });
      } catch (err) {
        status.hidden = false;
        status.textContent = err.message;
      }
    });

    initPlaybackControlsCollapse();
  }

  // Collapsible Speed/Key/Volume section (see #playback-controls-toggle) —
  // a personal, per-device display preference (not a permission), so it
  // applies to every viewer including guests who can't move the sliders at
  // all, same localStorage convention as HIDE_THUMBNAILS_KEY/SEARCH_FILTERS_KEY.
  const PLAYBACK_CONTROLS_COLLAPSED_KEY = 'karaoke.playbackControlsCollapsed';

  function playbackControlsCollapsedLocally() {
    try {
      return localStorage.getItem(PLAYBACK_CONTROLS_COLLAPSED_KEY) === '1';
    } catch {
      return false;
    }
  }

  function setPlaybackControlsCollapsedLocally(collapsed) {
    try {
      if (collapsed) localStorage.setItem(PLAYBACK_CONTROLS_COLLAPSED_KEY, '1');
      else localStorage.removeItem(PLAYBACK_CONTROLS_COLLAPSED_KEY);
    } catch {
      // per-viewer convenience only; fine if it doesn't persist
    }
  }

  function applyPlaybackControlsCollapsed(collapsed) {
    document.getElementById('playback-controls-body').hidden = collapsed;
    document.getElementById('playback-controls-toggle').setAttribute('aria-expanded', String(!collapsed));
  }

  function initPlaybackControlsCollapse() {
    applyPlaybackControlsCollapsed(playbackControlsCollapsedLocally());
    document.getElementById('playback-controls-toggle').addEventListener('click', () => {
      const collapsed = !document.getElementById('playback-controls-body').hidden;
      applyPlaybackControlsCollapsed(collapsed);
      setPlaybackControlsCollapsedLocally(collapsed);
    });
  }

  // ---- WebSocket ----

  // Tracks the current socket so a resume-from-background reconnect (see
  // initVisibilityResync below) can tell its own stale socket's 'close'
  // handler "a newer connection already replaced you, don't also schedule
  // your own reconnect" — without this, forcing a reconnect on resume would
  // leave a second, redundant socket connecting 2s later on every
  // background/foreground cycle.
  let activeWs = null;

  // Reconnect backoff: doubles on each consecutive failure (capped), reset
  // to the base on a real 'open' — same shape as MpvClient's own backoff in
  // src/mpv.js, reused here for the same reason (don't hammer a server
  // that's actually down). A ~0-40% jitter on top avoids every phone in the
  // room retrying on the exact same tick after a server restart.
  const RECONNECT_BASE_DELAY_MS = 2000;
  const RECONNECT_MAX_DELAY_MS = 15000;
  let reconnectDelayMs = RECONNECT_BASE_DELAY_MS;

  // The server broadcasts real state changes plus a plain {type:'heartbeat'}
  // every ~15s (see HEARTBEAT_INTERVAL_MS in src/server.js) specifically so
  // this can tell "quiet, nothing happening" apart from "the connection
  // silently died" — a WiFi drop that never resets the TCP session fires no
  // 'close' event at all, so the socket would otherwise sit at
  // readyState === OPEN forever with nothing arriving. Updated on every
  // message, not just heartbeats, so real traffic counts too.
  const HEARTBEAT_STALE_MS = 35_000;
  let lastMessageAt = 0;

  function updateConnectionDot() {
    const dot = document.getElementById('connection-dot');
    const pill = document.getElementById('connection-pill');
    const label = document.getElementById('connection-label');
    const text = t(state.connected ? 'connection.connected' : 'connection.disconnected');
    const connecting = !state.connected && state.connecting;
    dot.classList.toggle('connected', state.connected);
    dot.classList.toggle('disconnected', !state.connected);
    dot.classList.toggle('connecting', connecting);
    dot.title = text;
    // pill/label are only ever actually visible on desktop (see
    // styles.css's "Desktop browser layout" section) — kept in sync
    // unconditionally anyway since that's simpler than branching on
    // viewport width here, and has no visible/functional effect on mobile.
    pill.classList.toggle('connected', state.connected);
    pill.classList.toggle('disconnected', !state.connected);
    pill.classList.toggle('connecting', connecting);
    label.textContent = text;
  }

  function connectWebSocket() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}`);
    activeWs = ws;
    state.connecting = true;
    updateConnectionDot();

    ws.addEventListener('open', () => {
      state.connected = true;
      state.connecting = false;
      reconnectDelayMs = RECONNECT_BASE_DELAY_MS;
      lastMessageAt = Date.now();
      updateConnectionDot();
      if (!state.ownerKey) loadOwnerKey();
      if (state.searchError) document.getElementById('search-input').dispatchEvent(new Event('search'));
    });

    ws.addEventListener('message', (event) => {
      lastMessageAt = Date.now();
      const msg = JSON.parse(event.data);
      if (msg.type === 'queue') {
        state.queue = msg.queue;
        renderQueue();
        updateQueueEtaUi();
      } else if (msg.type === 'playback') {
        // Merged, not replaced — volume/muted arrive on the separate
        // 'nowPlaying' broadcast (see src/playbackOrchestrator.js's
        // getState(), the source of those two fields) and must survive a
        // speed/key-only update landing here in between.
        setSeekPosition();
        state.playback = { ...state.playback, speed: msg.speed, keySemitones: msg.keySemitones };
        renderPlayback();
      } else if (msg.type === 'settings') {
        // The server broadcasts { type: 'settings', ...settings.getState() } — the
        // full current state, not a hand-picked field list (see src/server.js) — so
        // mirror that here with a spread instead of naming each key. A hand-maintained
        // list silently drops any setting added after it was written: this used to omit
        // idleOverlayTemplate and intermissionSeconds, so the very next broadcast after
        // changing the intermission slider (including the echo of that same change)
        // reset state.settings.intermissionSeconds to undefined, making the admin panel
        // look like the change hadn't been saved even though the server had it.
        const { type, ...settingsState } = msg;
        state.settings = settingsState;
        renderQueue(); // queue-controls visibility depends on this
        renderNowPlaying(); // bar/thumbnail visibility depends on this too
        updateAdminSettingsPanel();
        updatePlaybackControlsVisibility();
        updatePlaybackSlidersVisibility();
        updateDownloadsVisibility();
        updateYoutubeVisibility();
        updateInstallBannerVisibility();
        updateQueueEtaUi();
        updateHideThumbnailsRowVisibility();
        updateStatsRowVisibility();
        updateCatalogueVisibility();
        updateSearchFilterVisibility();
        updateFavoritesVisibility();
        updateLyricsVisibility();
        maybeOpenModesAtStartup();
        accountModalController.forceOpenIfRequired?.();
      } else if (msg.type === 'nowPlaying') {
        const songChanged = msg.nowPlaying?.songId !== state.nowPlaying?.songId;
        setSeekPosition(msg.nowPlaying?.id === state.nowPlaying?.id ? undefined : 0);
        state.nowPlaying = msg.nowPlaying;
        if (songChanged) {
          nowPlayingSongMetaRequestToken++; // invalidate any in-flight fetch for the previous song
          state.nowPlayingHasLyrics = false; // unknown until the fetch below resolves
          if (msg.nowPlaying) loadNowPlayingSongMeta(msg.nowPlaying.songId);
        }
        state.paused = msg.paused;
        // volume/muted live on PlaybackOrchestrator (this message's source),
        // not PlaybackController (the 'playback' message above) — merged
        // into the same state.playback object renderPlayback() reads from,
        // same reasoning as that handler's own merge.
        state.playback = { ...state.playback, volume: msg.volume, muted: msg.muted };
        if (songChanged) {
          nowPlayingFavoriteRequestToken++; // invalidate any in-flight fetch for the previous song
          if (msg.nowPlaying) {
            state.nowPlayingFavorite = false; // unknown until the fetch below resolves
            loadNowPlayingFavoriteState(msg.nowPlaying.songId);
          } else {
            state.nowPlayingFavorite = false;
          }
        }
        renderPlayback();
        renderNowPlaying();
        renderQueue(); // the highlighted queue row (see renderNowPlayingQueueRow) depends on this too
        updateQueueEtaUi();
        if (songChanged && msg.nowPlaying) refreshRecommendationsIfVisible();
      } else if (msg.type === 'position') {
        setSeekPosition(msg.position);
        updateNowPlayingSeek();
        updateQueueEtaUi();
      } else if (msg.type === 'library') {
        onLibraryChanged();
      } else if (msg.type === 'jobProgress') {
        if (activeProgressHandler && msg.progressId === activeProgressId) activeProgressHandler(msg);
      }
    });

    ws.addEventListener('close', () => {
      if (activeWs !== ws) return; // superseded by a newer connection already, e.g. a visibility-resume reconnect
      state.connected = false;
      state.connecting = true; // a retry is about to be scheduled below
      updateConnectionDot();
      const jitter = Math.random() * 0.4 * reconnectDelayMs;
      setTimeout(connectWebSocket, reconnectDelayMs + jitter);
      reconnectDelayMs = Math.min(reconnectDelayMs * 2, RECONNECT_MAX_DELAY_MS);
    });

    ws.addEventListener('error', () => ws.close());
  }

  // Shared by the visibility resync and the stale-connection watchdog below —
  // both need "open a fresh socket, then close whatever the old one was"
  // rather than trusting a socket that might be a zombie.
  function forceReconnect() {
    const stale = activeWs;
    connectWebSocket();
    if (stale) stale.close();
  }

  // Mobile browsers can suspend a backgrounded tab's JS/timers (screen
  // locked, app switched away — the normal way this app is actually used,
  // phone in hand at a party) without ever delivering the socket's 'close'
  // event, so a state change broadcast while backgrounded (e.g. the queue
  // update when a song starts playing) can be silently missed even though
  // the socket looks "connected" once the tab is foregrounded again. Force a
  // fresh connection whenever the page becomes visible, which re-syncs
  // everything via the normal four-message burst rather than trusting a
  // socket that might be a zombie. Found investigating a real report: a
  // queue item stayed visible (and un-removable, 404ing on delete) after it
  // had already started playing — see also the 404 self-heal in
  // initQueue()'s remove handler above, which fixes the same underlying
  // staleness for whoever hits it before this resync kicks in.
  function initVisibilityResync() {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      forceReconnect();
    });
  }

  // Covers the other half of "zombie connection" that visibility resync
  // above doesn't: a phone that's awake, on-screen, and its socket still
  // reports readyState === OPEN, but the underlying WiFi link went quiet
  // (dropped hotspot association, roaming hiccup — common in a crowded
  // party) without ever delivering a 'close' or 'error' event. The server
  // broadcasts something (a real state change, or the {type:'heartbeat'}
  // keepalive — see the 'message' listener above) at least every ~15s;
  // going twice that long with nothing arriving means the connection is
  // almost certainly dead, so force a fresh one exactly like the visibility
  // path already does.
  function initConnectionWatchdog() {
    setInterval(() => {
      if (state.connected && Date.now() - lastMessageAt > HEARTBEAT_STALE_MS) forceReconnect();
    }, 10_000);
  }

  // ---- Admin ----

  function updatePlaybackControlsVisibility() {
    document.body.classList.toggle('playback-controls-visible', playbackControlsVisible());
  }

  // Toggles both the whole section's visibility (hidden entirely when
  // restricted and not admin) and whether the sliders inside it are usable
  // (enabled whenever the section is visible) — one function so every call
  // site (admin login/logout, a live settings broadcast) stays in sync.
  function updatePlaybackSlidersVisibility() {
    const visible = playbackSlidersVisible();
    document.body.classList.toggle('playback-sliders-visible', visible);
    document.getElementById('speed-slider').disabled = !visible;
    document.getElementById('key-slider').disabled = !visible;
    document.getElementById('volume-slider').disabled = !visible;
    document.getElementById('mute-button').disabled = !visible;
  }

  function updateDownloadsVisibility() {
    document.body.classList.toggle('downloads-visible', downloadsVisible());
  }

  // The whole feature's kill switch (see src/settings.js) — distinct from
  // downloadsVisible() above, which only gates the confirm modal's actual
  // Download button. The Search YouTube? prompt itself is computed inside
  // renderSearchResults() (it also depends on the current query and local
  // result count, not just this setting) — re-running it here is what hides
  // the prompt (and clears any stale results) the moment this flips off,
  // live over the WS broadcast, for everyone including admins.
  function updateYoutubeVisibility() {
    renderSearchResults(state.lastSongs);
  }

  // ---- Personal queue position/ETA (settings.showQueueEta, admin opt-in) ----
  //
  // Matches "mine" by profile display name against each queue item's
  // addedBy (see Queue.add) — there's no real per-guest identity, just the
  // same localStorage name/avatar the account picker already uses (see
  // initAccountModal below), so two guests sharing a name would see each
  // other's rows too. Acceptable: the whole singer-identity feature already
  // has that same limitation, and there's no accounts system to do better.
  const DEFAULT_SONG_SECONDS = 180; // ponytail: naive fallback for a song with no probed duration; revisit if ETAs look consistently off

  function computeMyQueueStatus() {
    const name = loadAccountProfile().name.trim();
    if (!name) return [];
    // ETA is only meaningful when the queue actually auto-advances on its
    // own — with it off, the host advances manually and "time until you're
    // up" has no real answer, so waitSeconds stays null (position still
    // shows; see updateQueueEtaUi()).
    const withEta = state.settings.autoAdvance;
    const intermission = state.settings.intermissionSeconds || 0;
    let wait = 0;
    if (state.nowPlaying) {
      const remaining = (state.nowPlaying.duration ?? DEFAULT_SONG_SECONDS) - seekPosition();
      wait = Math.max(0, remaining) / state.playback.speed + intermission;
    }
    const mine = [];
    state.queue.forEach((item, index) => {
      if (item.addedBy === name) mine.push({ position: index + 1, waitSeconds: withEta ? wait : null });
      wait += (item.duration ?? DEFAULT_SONG_SECONDS) / state.playback.speed + intermission;
    });
    return mine;
  }

  function updateQueueEtaUi() {
    const mine = state.settings.showQueueEta ? computeMyQueueStatus() : [];
    const badge = document.getElementById('account-position-badge');
    badge.hidden = mine.length === 0;
    if (mine.length > 0) badge.textContent = String(mine[0].position);

    const section = document.getElementById('account-queue-status');
    section.hidden = mine.length === 0;
    if (mine.length === 0) return;
    document.getElementById('account-queue-status-list').innerHTML = mine
      .map((entry) => {
        const positionText = t('account.positionLabel').replace('{n}', String(entry.position));
        const waitText =
          entry.waitSeconds == null
            ? ''
            : `<span class="wait-label">${escapeHtml(t('account.waitLabel').replace('{time}', formatDuration(entry.waitSeconds)))}</span>`;
        return `<li><span class="position-label">${escapeHtml(positionText)}</span>${waitText}</li>`;
      })
      .join('');
  }

  function updateAdminUI() {
    document.body.classList.toggle('is-admin', state.isAdmin);
    const pill = document.getElementById('settings-admin-pill');
    pill.classList.toggle('is-admin', state.isAdmin);
    // Login/logout changes queueControlsVisible()'s/playbackControlsVisible()'s/
    // playbackSlidersVisible()'s results too (admins always see everything
    // regardless of their restriction settings), so re-derive that half of
    // the UI here rather than duplicating the logic.
    updatePlaybackSlidersVisibility();
    const controlsVisible = queueControlsVisible();
    document.body.classList.toggle('queue-controls-visible', controlsVisible);
    if (sortable) sortable.option('disabled', !controlsVisible);
    updatePlaybackControlsVisibility();
    updateDownloadsVisibility();
    updateAdminSettingsPanel();
    updateStatsRowVisibility();
  }

  const SETTINGS_CHECKBOXES = {
    'restrict-queue-controls-checkbox': 'restrictQueueControlsToAdmin',
    'auto-advance-checkbox': 'autoAdvance',
    'restrict-playback-controls-checkbox': 'restrictPlaybackControlsToAdmin',
    'restrict-playback-sliders-checkbox': 'restrictPlaybackSlidersToAdmin',
    'intermission-on-skip-checkbox': 'intermissionOnSkip',
    'intermission-muted-checkbox': 'intermissionMuted',
    'show-now-playing-bar-checkbox': 'showNowPlayingBar',
    'show-thumbnail-checkbox': 'showThumbnailInNowPlayingBar',
    'now-playing-fullscreen-checkbox': 'nowPlayingFullscreenEnabled',
    'lyrics-enabled-checkbox': 'lyricsEnabled',
    'youtube-downloads-enabled-checkbox': 'youtubeDownloadsEnabled',
    'restrict-downloads-checkbox': 'restrictDownloadsToAdmin',
    'install-banner-enabled-checkbox': 'installBannerEnabled',
    'show-queue-eta-checkbox': 'showQueueEta',
    'show-mode-selector-checkbox': 'showModeSelector',
    'confirm-duplicate-queue-add-checkbox': 'confirmDuplicateQueueAdd',
    'duplicate-version-picker-checkbox': 'duplicateVersionPicker',
    'allow-hide-thumbnails-checkbox': 'allowHideThumbnailsToggle',
    'thumbnails-enabled-checkbox': 'thumbnailsEnabled',
    'thumbnail-extraction-enabled-checkbox': 'thumbnailExtractionEnabled',
    'show-admin-pin-in-qr-modal-checkbox': 'showAdminPinInQrModal',
    'russian-transliteration-search-checkbox': 'russianTransliterationSearch',
    'show-search-result-details-checkbox': 'showSearchResultDetails',
    'show-search-result-channel-checkbox': 'showSearchResultChannel',
    'show-search-result-duration-checkbox': 'showSearchResultDuration',
    'log-server-stats-checkbox': 'logServerStats',
    'idle-screen-muted-checkbox': 'idleScreenMuted',
    'show-join-qr-during-playback-checkbox': 'showJoinQrDuringPlayback',
    'show-party-stats-checkbox': 'showPartyStats',
    'show-personal-stats-checkbox': 'showPersonalStats',
    'show-recommendations-checkbox': 'showRecommendations',
    'show-library-browse-checkbox': 'showLibraryBrowse',
    'require-singer-identity-checkbox': 'requireSingerIdentity',
    'allow-remove-own-song-checkbox': 'allowRemoveOwnSong',
    'catalogue-enabled-checkbox': 'catalogueEnabled',
    'artist-photos-enabled-checkbox': 'artistPhotosEnabled',
    'search-filters-enabled-checkbox': 'searchFiltersEnabled',
    'favorites-enabled-checkbox': 'favoritesEnabled',
    'favorite-star-badge-checkbox': 'favoriteStarBadge',
  };

  function updateAdminSettingsPanel() {
    for (const [elementId, settingKey] of Object.entries(SETTINGS_CHECKBOXES)) {
      document.getElementById(elementId).checked = state.settings[settingKey];
    }
    document.getElementById('idle-overlay-template-select').value = state.settings.idleOverlayTemplate;
    document.getElementById('singer-identity-select').value = state.settings.singerIdentityDisplay;
    document.getElementById('queue-order-mode-select').value = state.settings.queueOrderMode;
    const intermissionSlider = document.getElementById('intermission-slider');
    if (document.activeElement !== intermissionSlider) intermissionSlider.value = String(state.settings.intermissionSeconds);
    document.getElementById('intermission-value').textContent = formatIntermission(state.settings.intermissionSeconds, t('settings.intermissionNonStop'));
    setRangeFill(intermissionSlider, { color: '--accent-2' });
    updateSettingsDependencies();
  }

  // Dependent settings grey out (without changing their own stored value)
  // when their parent is off.
  // Driven entirely from state.settings, same as the rest of
  // updateAdminSettingsPanel() above, so it stays correct across admin
  // login/logout, this device's own toggles, and another admin's changes
  // arriving over WebSocket.
  function setRowDisabled(id, disabled) {
    const el = document.getElementById(id);
    el.classList.toggle('is-disabled', disabled);
    el.querySelectorAll('input, select').forEach((input) => {
      input.disabled = disabled;
    });
  }

  function updateSettingsDependencies() {
    const s = state.settings;
    setRowDisabled('intermission-subcard', !s.autoAdvance);
    setRowDisabled('intermission-on-skip-row', !s.autoAdvance || Number(s.intermissionSeconds) === 0);
    setRowDisabled('intermission-muted-row', !s.autoAdvance || Number(s.intermissionSeconds) === 0);
    setRowDisabled('now-playing-bar-subcard', !s.showNowPlayingBar);
    setRowDisabled('thumbnail-extraction-subcard', !s.thumbnailsEnabled);
    setRowDisabled('search-result-details-subcard', !s.showSearchResultDetails);
    setRowDisabled('downloads-subcard', !s.youtubeDownloadsEnabled);
    setRowDisabled('stats-subcard', !s.logServerStats);
    setRowDisabled('favorite-star-badge-subcard', !s.favoritesEnabled);
  }

  // Generic yes/no confirmation matching the app's own modal look (dimmed
  // backdrop, centered card) instead of the browser's native confirm() —
  // used for mode-change-sized "are you sure?" moments: switching party
  // mode, turning stats logging off, and logging out of admin (a single
  // tap on the settings-sheet pill used to log out instantly). Resolves
  // true/false, never rejects. With askForText it shows a text field instead
  // of only a question, and resolves to the typed text (or false).
  // title, detail (a bold line above the message) and okText replace the
  // generic wording, for a question that needs explaining.
  function confirmDialog(message, { askForText = false, title, detail, okText } = {}) {
    return new Promise((resolve) => {
      const modal = document.getElementById('confirm-modal');
      const input = document.getElementById('confirm-modal-input');
      input.hidden = !askForText;
      input.value = '';
      const heading = document.getElementById('confirm-modal-heading');
      heading.hidden = askForText;
      heading.textContent = title || t('confirm.title');
      const detailLine = document.getElementById('confirm-modal-detail');
      detailLine.hidden = !detail;
      detailLine.textContent = detail || '';
      modal.classList.toggle('confirm-explained', Boolean(title));
      document.getElementById('confirm-modal-message').textContent = message;
      const okButton = document.getElementById('confirm-modal-ok');
      okButton.textContent = okText || t('confirm.confirmButton');
      const cancelButton = document.getElementById('confirm-modal-cancel');
      function finish(result) {
        modal.hidden = true;
        okButton.removeEventListener('click', onOk);
        cancelButton.removeEventListener('click', onCancel);
        modal.removeEventListener('click', onOverlay);
        input.onkeydown = null;
        resolve(result);
      }
      function onOk() {
        finish(askForText ? input.value.trim() : true);
      }
      input.onkeydown = (e) => {
        if (e.key === 'Enter') onOk();
      };
      function onCancel() {
        finish(false);
      }
      function onOverlay(e) {
        if (e.target === modal) finish(false);
      }
      okButton.addEventListener('click', onOk);
      cancelButton.addEventListener('click', onCancel);
      modal.addEventListener('click', onOverlay);
      modal.hidden = false;
      syncDialogs();
      if (askForText) input.focus();
    });
  }

  function initAdminSettings() {
    for (const [elementId, settingKey] of Object.entries(SETTINGS_CHECKBOXES)) {
      const checkbox = document.getElementById(elementId);
      checkbox.addEventListener('change', async () => {
        const desired = checkbox.checked;
        // "Big" change per explicit request: confirm only turning stats
        // logging OFF, not on — turning it on is the harmless direction.
        if (settingKey === 'logServerStats' && !desired) {
          const ok = await confirmDialog(t('confirm.statsLoggingOffMessage'));
          if (!ok) {
            checkbox.checked = true;
            return;
          }
        }
        try {
          await patchSettings({ [settingKey]: desired });
          // No local state update here — the server broadcasts the change
          // back over WebSocket (to this client too), which is what actually
          // updates state.settings and re-renders. Keeps a single source of
          // truth instead of updating optimistically and then reconciling.
        } catch (err) {
          checkbox.checked = !desired; // revert the optimistic native checkbox toggle
          showToast(err.message);
        }
      });
    }

    // Not a checkbox (a 'rich'/'minimal' choice, not a boolean), so it isn't
    // in SETTINGS_CHECKBOXES above — same server-broadcast-is-truth pattern
    // otherwise: no optimistic local state update, revert on failure.
    const templateSelect = document.getElementById('idle-overlay-template-select');
    templateSelect.addEventListener('change', async () => {
      const desired = templateSelect.value;
      const previous = state.settings.idleOverlayTemplate;
      try {
        await patchSettings({ idleOverlayTemplate: desired });
      } catch (err) {
        templateSelect.value = previous;
        showToast(err.message);
      }
    });

    const singerIdentitySelect = document.getElementById('singer-identity-select');
    singerIdentitySelect.addEventListener('change', async () => {
      const desired = singerIdentitySelect.value;
      const previous = state.settings.singerIdentityDisplay;
      try {
        await patchSettings({ singerIdentityDisplay: desired });
      } catch (err) {
        singerIdentitySelect.value = previous;
        showToast(err.message);
      }
    });

    const queueOrderModeSelect = document.getElementById('queue-order-mode-select');
    queueOrderModeSelect.addEventListener('change', async () => {
      const desired = queueOrderModeSelect.value;
      const previous = state.settings.queueOrderMode;
      try {
        await patchSettings({ queueOrderMode: desired });
      } catch (err) {
        queueOrderModeSelect.value = previous;
        showToast(err.message);
      }
    });

    // Live label while dragging (input), commit on release (change) — same
    // two-event split as the speed/key sliders in initPlayback() above, so
    // dragging doesn't fire a POST per pixel of movement.
    const intermissionSlider = document.getElementById('intermission-slider');
    intermissionSlider.addEventListener('input', () => {
      document.getElementById('intermission-value').textContent = formatIntermission(Number(intermissionSlider.value), t('settings.intermissionNonStop'));
      setRangeFill(intermissionSlider, { color: '--accent-2' });
    });
    intermissionSlider.addEventListener('change', async () => {
      const desired = Number(intermissionSlider.value);
      const previous = state.settings.intermissionSeconds;
      try {
        await patchSettings({ intermissionSeconds: desired });
      } catch (err) {
        intermissionSlider.value = String(previous);
        document.getElementById('intermission-value').textContent = formatIntermission(previous, t('settings.intermissionNonStop'));
        showToast(err.message);
      }
    });
  }

  // ---- Stats data management (admin — see the /api/stats routes in src/server.js) ----
  //
  // The stats sheet and recommendations refetch on every open, so nothing
  // here needs to push a refresh after a delete or import.

  async function refreshStatsSongSelect() {
    let songs;
    try {
      songs = await api('GET', '/api/stats/songs');
    } catch {
      return;
    }
    const options = songs.map((s) => new Option(`${s.artist ? `${s.artist} – ` : ''}${s.title ?? s.songId} (${s.count})`, s.songId));
    document.getElementById('stats-song-select').replaceChildren(...options);
  }

  async function confirmAndDelete(message, path) {
    if (!(await confirmDialog(message))) return;
    try {
      const { removed } = await api('DELETE', path);
      showToast(t('statsManage.deletedToast').replace('{count}', String(removed)));
      refreshStatsSongSelect();
    } catch (err) {
      showToast(err.message);
    }
  }

  // ---- Rescan library (only with a TV app as the player) ----

  let rescan = { running: false, songCount: 0 };
  let rescanTimer = null;

  function renderRescan() {
    const number = (n) => n.toLocaleString(window.i18n.getLocale());
    document.getElementById('rescan-hint').textContent = rescan.running
      ? t('rescan.progress').replace('{done}', number(rescan.done)).replace('{total}', number(rescan.total))
      : t('rescan.hint');
    document.getElementById('rescan-count').textContent = rescan.running ? '' : t('rescan.count').replace('{count}', number(rescan.songCount));
    document.getElementById('rescan-button').textContent = t(rescan.running ? 'admin.cancel' : 'rescan.start');
  }

  // Asks until the scan is over, also with the settings closed, then says how it ended.
  async function followRescan() {
    clearTimeout(rescanTimer);
    const wasRunning = rescan.running;
    try {
      rescan = await api('GET', '/api/library/rescan');
      renderRescan();
      if (wasRunning && !rescan.running) {
        showToast(rescan.failed ? t('rescan.failed')
          : rescan.cancelled ? t('rescan.cancelled')
            : t('rescan.done').replace('{count}', rescan.songCount.toLocaleString(window.i18n.getLocale())));
      }
    } catch (err) {
      if (err.status === 401) rescan.running = false; // logged out meanwhile
    }
    clearTimeout(rescanTimer); // another call may have started one while this one waited
    if (rescan.running) rescanTimer = setTimeout(followRescan, 1000);
  }

  function initRescan() {
    renderRescan();
    document.getElementById('rescan-button').addEventListener('click', async () => {
      try {
        if (rescan.running) {
          await api('POST', '/api/library/rescan/cancel');
        } else {
          await api('POST', '/api/library/rescan', { background: true });
          rescan = { ...rescan, running: true, done: 0, total: 0 };
        }
        followRescan();
      } catch (err) {
        showToast(err.message);
      }
    });
  }

  function initStatsManagement() {
    document.getElementById('stats-export').addEventListener('click', async () => {
      try {
        const entries = await api('GET', '/api/stats/export');
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob(entries.map((e) => `${JSON.stringify(e)}\n`), { type: 'text/plain' }));
        link.download = `stats-log-${new Date().toISOString().slice(0, 10)}.jsonl`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      } catch (err) {
        showToast(err.message);
      }
    });

    const fileInput = document.getElementById('stats-import-file');
    document.getElementById('stats-import').addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files[0];
      fileInput.value = ''; // lets the same file be picked again
      if (!file) return;
      try {
        // Raw text, not JSON — a long history exceeds the server's JSON body limit.
        const data = await api('POST', '/api/stats/import', await file.text());
        showToast(t('statsManage.importedToast').replace('{imported}', String(data.imported)).replace('{skipped}', String(data.duplicates + data.invalid)));
        refreshStatsSongSelect();
      } catch (err) {
        showToast(err.message);
      }
    });

    document.getElementById('stats-range-delete').addEventListener('click', async () => {
      const fromEl = document.getElementById('stats-range-from');
      const toEl = document.getElementById('stats-range-to');
      // One date filled in = that single day.
      const from = fromEl.value || toEl.value;
      const to = toEl.value || from;
      if (!from) return showToast(t('statsManage.pickDate'));
      const query = `from=${from}&to=${to}`;
      try {
        const { count } = await api('GET', `/api/stats/range?${query}`);
        if (count === 0) return showToast(t('statsManage.nothingInRange'));
        await confirmAndDelete(t('statsManage.confirmRange').replace('{count}', String(count)), `/api/stats/range?${query}`);
      } catch (err) {
        showToast(err.message);
      }
    });

    document.getElementById('stats-song-delete').addEventListener('click', () => {
      const select = document.getElementById('stats-song-select');
      const option = select.selectedOptions[0];
      if (!option) return showToast(t('statsManage.noSongs'));
      confirmAndDelete(t('statsManage.confirmSong').replace('{song}', option.text), `/api/stats/songs/${encodeURIComponent(option.value)}`);
    });

    document.getElementById('stats-delete-all').addEventListener('click', async () => {
      let total;
      try {
        total = (await api('GET', '/api/stats/party')).totalPlaysAllTime;
      } catch (err) {
        return showToast(err.message);
      }
      if (total === 0) return showToast(t('statsManage.noSongs'));
      confirmAndDelete(t('statsManage.confirmAll').replace('{count}', String(total)), '/api/stats');
    });
  }

  // ---- Modes (see src/modes.js) ----
  //
  // Modes are presets for the one shared, admin-gated Settings state (see
  // src/settings.js) — not a separate per-viewer settings system. Selecting
  // a preset POSTs its values through the exact same /api/settings write
  // path the customizer above already uses; presets themselves are never
  // mutated (src/modes.js only ever hands out plain data). "Customized" is
  // the one mode that isn't server data — it's tracked per-device in
  // localStorage, same convention as the theme/language/profile pickers
  // elsewhere in this file, and is kept in sync automatically: every edit
  // made through the customizer above now flows through patchSettings()
  // (used by all four handlers in initAdminSettings()), which is what flips
  // the active mode to 'customized' and snapshots the result.

  const MODE_STATE_KEY = 'karaoke.modeState';

  function loadModeState() {
    try {
      return parseModeState(localStorage.getItem(MODE_STATE_KEY));
    } catch {
      return parseModeState(null); // private mode, blocked site data, etc.
    }
  }

  function saveModeState(modeState) {
    try {
      localStorage.setItem(MODE_STATE_KEY, JSON.stringify(modeState));
    } catch {
      // per-viewer convenience only; fine if it doesn't persist
    }
  }

  function setSelectedMode(modeId, customizedSettings) {
    state.modeState = {
      selectedModeId: modeId,
      customizedSettings: customizedSettings !== undefined ? customizedSettings : state.modeState.customizedSettings,
    };
    saveModeState(state.modeState);
    updateCurrentModeLabel();
  }

  // Small indicator next to the "Manage modes" button in the settings sheet
  // — shows which mode/Customized is currently active without opening the
  // modal. Preset names need state.modes loaded, so this is a best-effort
  // render: it shows what it already knows (blank until the first fetch).
  function updateCurrentModeLabel() {
    const el = document.getElementById('settings-current-mode');
    if (!el) return;
    const id = state.modeState.selectedModeId;
    if (!id) {
      el.textContent = '';
    } else if (id === 'customized') {
      el.textContent = t('modes.customized.name');
    } else {
      const mode = state.modes.find((m) => m.id === id);
      el.textContent = mode ? modeName(mode) : '';
    }
  }

  // The one path every settings-customizer edit above now goes through
  // instead of calling api() directly. Any successful edit means the live
  // settings no longer match whichever preset was active, so it
  // unconditionally becomes "Customized": changing a setting must never change the preset itself.
  async function patchSettings(partial) {
    const result = await api('POST', '/api/settings', partial);
    setSelectedMode('customized', buildCustomizedSnapshot(result));
    return result;
  }

  // Static preset list rarely changes mid-session, so this is fetched once
  // and cached — same lazy-on-first-open convention as the QR modal's own
  // display-info fetch (initQrModal above), just also memoized since
  // GET /api/modes has nothing per-viewer in it to go stale.
  async function fetchModes() {
    if (!state.modesLoaded) {
      state.modes = await api('GET', '/api/modes');
      state.modesLoaded = true;
    }
    return state.modes;
  }

  // Appends the client-only "Customized" pseudo-mode to the server's preset
  // list — see the section comment above for why it isn't server data.
  function allModeCards() {
    return [
      ...state.modes,
      {
        id: 'customized',
        nameKey: 'modes.customized.name',
        descriptionKey: 'modes.customized.description',
        settings: state.modeState.customizedSettings,
      },
    ];
  }

  // A handful of representative rows shown on each mode card — not every
  // setting a mode carries (a dozen-row wall of flags would bury what
  // actually distinguishes one mode from another); each formatter reuses an
  // existing settings-sheet i18n key rather than inventing new copy.
  const MODE_SUMMARY_ROWS = [
    ['autoAdvance', 'settings.autoAdvance', (v) => t(v ? 'modes.on' : 'modes.off')],
    ['intermissionSeconds', 'settings.intermissionSeconds', (v) => formatIntermission(v, t('settings.intermissionNonStop'))],
    ['restrictQueueControlsToAdmin', 'settings.restrictQueueControls', (v) => t(v ? 'modes.on' : 'modes.off')],
    [
      'singerIdentityDisplay',
      'settings.singerIdentityDisplay',
      (v) => t(`settings.singerIdentity${v.charAt(0).toUpperCase()}${v.slice(1)}`),
    ],
  ];

  // Built-in presets (src/modes.js) carry i18n keys; a custom preset
  // (mode.custom === true, see src/modePresets.js) carries a raw admin-typed
  // `name` instead — it has no translations to look up.
  function modeName(mode) {
    return mode.custom ? mode.name : t(mode.nameKey);
  }

  function renderModeCard(mode) {
    const isActive = state.modeState.selectedModeId === mode.id;
    const name = modeName(mode);
    const description = mode.custom ? '' : t(mode.descriptionKey);
    const rows = mode.settings
      ? MODE_SUMMARY_ROWS.filter(([key]) => key in mode.settings)
          .map(([key, labelKey, format]) => `<li><span>${escapeHtml(t(labelKey))}</span><span>${escapeHtml(format(mode.settings[key]))}</span></li>`)
          .join('')
      : '';
    const showReset = mode.id === 'customized' && mode.settings;
    return `
      <li class="mode-card${isActive ? ' is-active' : ''}" data-mode-id="${mode.id}">
        <div class="mode-card-head">
          <span class="mode-card-name">${escapeHtml(name)}</span>
          ${isActive ? `<span class="mode-card-badge">${escapeHtml(t('modes.active'))}</span>` : ''}
        </div>
        ${description ? `<p class="mode-card-description">${escapeHtml(description)}</p>` : ''}
        ${rows ? `<ul class="mode-card-settings">${rows}</ul>` : ''}
        <div class="mode-card-actions">
          <button type="button" class="modal-button primary admin-only" data-mode-select="${mode.id}">${escapeHtml(t('modes.select'))}</button>
          ${showReset ? `<button type="button" class="modal-button secondary admin-only" data-mode-reset="${mode.id}">${escapeHtml(t('modes.reset'))}</button>` : ''}
          ${mode.custom ? `<button type="button" class="modal-button secondary admin-only" data-mode-delete="${mode.id}">${escapeHtml(t('modes.delete'))}</button>` : ''}
        </div>
        <p class="mode-card-hint admin-only-hint">${escapeHtml(t('modes.adminOnlyHint'))}</p>
      </li>`;
  }

  function renderModesCarousel() {
    const cards = allModeCards();
    document.getElementById('modes-carousel').innerHTML = cards.map(renderModeCard).join('');
    document.getElementById('modes-dots').innerHTML = cards
      .map((mode, i) => `<button type="button" data-dot-index="${i}" aria-label="${escapeHtml(modeName(mode))}"></button>`)
      .join('');
    updateModesDots();
  }

  // Rect-based (not offsetLeft-based — offsetLeft is relative to whichever
  // ancestor happens to be positioned, which isn't reliably the carousel
  // itself) nearest-card lookup, used both to highlight the active dot while
  // scrolling and to know where prev/next should move from.
  function currentModeIndex(carousel) {
    const carouselLeft = carousel.getBoundingClientRect().left;
    let closest = 0;
    let closestDist = Infinity;
    [...carousel.children].forEach((el, i) => {
      const dist = Math.abs(el.getBoundingClientRect().left - carouselLeft);
      if (dist < closestDist) {
        closestDist = dist;
        closest = i;
      }
    });
    return closest;
  }

  function updateModesDots() {
    const carousel = document.getElementById('modes-carousel');
    const index = carousel.children.length ? currentModeIndex(carousel) : 0;
    [...document.getElementById('modes-dots').children].forEach((dot, i) => dot.classList.toggle('is-active', i === index));
  }

  function scrollModesTo(index) {
    const target = document.getElementById('modes-carousel').children[index];
    if (target) target.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
  }

  // Applies a mode's settings through the existing customizer's own write
  // path (a plain /api/settings PATCH) — this is the only place other than
  // patchSettings() above that changes live settings, and unlike
  // patchSettings() it sets selectedModeId to the mode's own id, not
  // 'customized' (selecting a preset must not immediately look like an
  // unsaved edit). Non-admins never reach this — see the admin-only class on
  // the button that calls it.
  async function applyMode(modeId) {
    const mode = allModeCards().find((m) => m.id === modeId);
    if (!mode) return;
    try {
      if (modeId === 'customized') {
        // Nothing stored yet (first time Customized is picked, with no prior
        // edits) — nothing to apply, just mark it active.
        if (mode.settings) {
          const knownKeys = Object.keys(state.settings).filter((k) => k !== 'showModeSelector');
          await api('POST', '/api/settings', filterKnownSettingsKeys(mode.settings, knownKeys));
        }
      } else {
        await api('POST', '/api/settings', mode.settings);
      }
    } catch (err) {
      showToast(err.message);
      return;
    }
    setSelectedMode(modeId);
    showToast(t('modes.appliedToast'));
    renderModesCarousel();
    closeModesModal();
  }

  // "Falls back cleanly to the selected/default preset behavior" — the
  // first registered preset acts as that default by construction (see
  // src/modes.js: Non-Stop Karaoke is listed first because it IS the app's
  // classic/default behavior), so this never hardcodes a preset id.
  async function resetCustomized() {
    state.modeState.customizedSettings = null;
    saveModeState(state.modeState);
    const fallback = state.modes[0];
    if (fallback) await applyMode(fallback.id);
    else renderModesCarousel();
  }

  // Saves whatever settings are live *right now* (server-side, via
  // settings.getState() — see POST /api/modes in src/server.js) as a new
  // named preset, not whatever's in `state.settings` client-side, so this
  // works the same whether the current mode is a preset or "Customized".
  async function saveCurrentAsNewMode() {
    const name = await confirmDialog(t('modes.saveNamePrompt'), { askForText: true });
    if (!name) return;
    try {
      await api('POST', '/api/modes', { name });
    } catch (err) {
      showToast(err.message);
      return;
    }
    state.modesLoaded = false;
    await fetchModes();
    renderModesCarousel();
    showToast(t('modes.savedToast'));
  }

  async function deleteCustomMode(modeId) {
    const mode = state.modes.find((m) => m.id === modeId);
    const ok = await confirmDialog(t('confirm.deleteModeMessage').replace('{mode}', mode ? mode.name : ''));
    if (!ok) return;
    try {
      await api('DELETE', `/api/modes/${modeId}`);
    } catch (err) {
      showToast(err.message);
      return;
    }
    state.modesLoaded = false;
    await fetchModes();
    renderModesCarousel();
  }

  async function openModesModal() {
    try {
      await fetchModes();
    } catch (err) {
      showToast(err.message);
      return;
    }
    renderModesCarousel();
    document.getElementById('modes-modal').hidden = false;
  }

  function closeModesModal() {
    document.getElementById('modes-modal').hidden = true;
  }

  function initModesModal() {
    const modal = document.getElementById('modes-modal');
    const carousel = document.getElementById('modes-carousel');

    document.getElementById('settings-manage-modes').addEventListener('click', () => {
      closeSettingsSheet();
      openModesModal();
    });
    document.getElementById('modes-close').addEventListener('click', closeModesModal);
    document.getElementById('modes-continue').addEventListener('click', closeModesModal);
    document.getElementById('modes-save-new').addEventListener('click', saveCurrentAsNewMode);
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeModesModal();
    });
    document.getElementById('modes-prev').addEventListener('click', () => {
      scrollModesTo(Math.max(0, currentModeIndex(carousel) - 1));
    });
    document.getElementById('modes-next').addEventListener('click', () => {
      scrollModesTo(Math.min(carousel.children.length - 1, currentModeIndex(carousel) + 1));
    });
    document.getElementById('modes-dots').addEventListener('click', (e) => {
      const dot = e.target.closest('[data-dot-index]');
      if (dot) scrollModesTo(Number(dot.dataset.dotIndex));
    });
    let scrollTimer;
    carousel.addEventListener('scroll', () => {
      clearTimeout(scrollTimer);
      scrollTimer = setTimeout(updateModesDots, 100);
    });
    carousel.addEventListener('click', async (e) => {
      const selectBtn = e.target.closest('[data-mode-select]');
      const resetBtn = e.target.closest('[data-mode-reset]');
      const deleteBtn = e.target.closest('[data-mode-delete]');
      if (selectBtn) {
        const modeId = selectBtn.dataset.modeSelect;
        if (modeId === state.modeState.selectedModeId) return; // already active, nothing to confirm
        const mode = allModeCards().find((m) => m.id === modeId);
        const ok = await confirmDialog(t('confirm.modeChangeMessage').replace('{mode}', mode ? modeName(mode) : ''));
        if (ok) applyMode(modeId);
      } else if (resetBtn) {
        resetCustomized();
      } else if (deleteBtn) {
        deleteCustomMode(deleteBtn.dataset.modeDelete);
      }
    });
  }

  // Shown once per page load, right after the first real settings snapshot
  // arrives (see connectWebSocket()'s 'settings' handler below) — not on
  // every WebSocket reconnect (initVisibilityResync() re-triggers the whole
  // four-message burst on every tab refocus), which would otherwise pop
  // this up constantly. A guest with no authority to change party-wide
  // settings still sees it (same "opening the app shows it" behavior the
  // flag promises for everyone) but only gets a Continue button — see the
  // admin-only class on each card's Select/Reset buttons.
  let modesStartupChecked = false;
  async function maybeOpenModesAtStartup() {
    if (modesStartupChecked) return;
    modesStartupChecked = true;
    if (!state.settings.showModeSelector) return;
    await openModesModal();
  }

  // Tokens don't survive a server restart (see src/auth.js) — a token in
  // localStorage from a previous run must be checked, not just trusted.
  // Always makes the request, even with no stored token: the server itself
  // auto-admits a request arriving over loopback (see src/auth.js's
  // trustLoopback) — that's how the host machine's
  // own control-center tab discovers it's pre-authenticated as admin, with
  // no PIN ever entered on that device. A guest phone (no token, not
  // loopback) just gets one harmless 401 at load, same cost as before.
  async function checkAdminSession() {
    state.adminToken = loadStoredAdminToken();
    try {
      await api('GET', '/api/admin/session');
      state.isAdmin = true;
    } catch {
      // api() already cleared a stale stored token on a 401, if there was one.
      state.isAdmin = false;
    }
    updateAdminUI();
  }

  // Reflects the input's current value into the four decorative boxes (see
  // index.html's #pin-boxes) — the real, focusable <input> stays invisible
  // on top of them so typing/paste/backspace/mobile-numeric-keyboard all
  // keep working exactly as a plain input would; this only changes how it
  // looks. `active` marks the next box to be filled, for the blinking caret.
  function updatePinBoxesDisplay(pinInput) {
    const value = pinInput.value;
    document.querySelectorAll('#pin-boxes .pin-box').forEach((box, i) => {
      box.textContent = value[i] || '';
      box.classList.toggle('active', i === value.length && value.length < 4);
    });
  }

  function initAdmin() {
    const pill = document.getElementById('settings-admin-pill');
    const modal = document.getElementById('admin-modal');
    const pinInput = document.getElementById('admin-pin-input');
    const pinError = document.getElementById('admin-pin-error');

    function openModal() {
      pinInput.value = '';
      pinError.hidden = true;
      modal.hidden = false;
      updatePinBoxesDisplay(pinInput);
      syncDialogs();
      pinInput.focus();
    }
    function closeModal() {
      modal.hidden = true;
    }

    pill.addEventListener('click', async () => {
      if (state.isAdmin) {
        // Stays inside the settings sheet throughout — #confirm-modal is
        // designed to stack on top of an already-open .modal-overlay (see
        // its z-index in styles.css), same as the logServerStats-off
        // confirmation below, so there's no need to close the sheet first.
        const ok = await confirmDialog(t('admin.confirmLogout'));
        if (!ok) return;
        clearAdminToken();
        updateAdminUI();
        showToast(t('admin.loggedOutToast'));
      } else {
        closeSettingsSheet();
        openModal();
      }
    });

    pinInput.addEventListener('input', () => updatePinBoxesDisplay(pinInput));
    document.getElementById('admin-pin-cancel').addEventListener('click', closeModal);

    async function submitPin() {
      try {
        const { token } = await api('POST', '/api/admin/login', { pin: pinInput.value.trim() });
        setAdminToken(token);
        state.isAdmin = true;
        closeModal();
        updateAdminUI();
        showToast(t('admin.unlockedToast'));
        // The pill's own click handler closed the settings sheet before
        // opening this modal (same convention as the QR modal) — reopen it
        // now that unlock succeeded, so the admin lands back where they
        // were (now showing "Party rules") instead of the home screen.
        openSettingsSheet();
      } catch (err) {
        pinError.textContent = err.status === 401 ? t('admin.incorrectPin') : err.message;
        pinError.hidden = false;
      }
    }

    document.getElementById('admin-pin-submit').addEventListener('click', submitPin);
    pinInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') submitPin();
    });
  }

  // ---- Theme ----
  //
  // Three-way Auto/Light/Dark segmented control (in the settings sheet),
  // replacing the old binary sun/moon toggle button per the Warm Room
  // redesign. 'auto' means "no explicit choice" — removing the data-theme
  // attribute entirely lets styles.css's existing
  // @media(prefers-color-scheme) block do the work (including reacting live
  // to the OS theme changing, with no JS needed for that), so 'auto' is
  // just the same untouched state this app already had before any theme
  // control existed at all.

  const THEME_STORAGE_KEY = 'karaoke.theme';

  function loadStoredTheme() {
    try {
      const stored = localStorage.getItem(THEME_STORAGE_KEY);
      return stored === 'light' || stored === 'dark' ? stored : 'auto';
    } catch {
      return 'auto';
    }
  }

  function applyTheme(theme) {
    if (theme === 'light' || theme === 'dark') {
      document.documentElement.setAttribute('data-theme', theme);
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
    document.querySelectorAll('#theme-segmented button').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.themeChoice === theme);
    });
  }

  function initTheme() {
    let theme = loadStoredTheme();
    applyTheme(theme);

    document.querySelectorAll('#theme-segmented button').forEach((btn) => {
      btn.addEventListener('click', () => {
        theme = btn.dataset.themeChoice;
        try {
          localStorage.setItem(THEME_STORAGE_KEY, theme);
        } catch {
          // per-viewer convenience only; fine if it doesn't persist
        }
        applyTheme(theme);
      });
    });
  }

  // Personal "hide song thumbnails" toggle (settings.allowHideThumbnailsToggle
  // gates only whether this row is shown, not the stored choice itself — see
  // src/settings.js). Same simple localStorage-toggle shape as initTheme()
  // above.
  function updateHideThumbnailsRowVisibility() {
    document.getElementById('hide-thumbnails-row').hidden = !state.settings.allowHideThumbnailsToggle;
  }

  function initHideThumbnailsToggle() {
    const checkbox = document.getElementById('hide-thumbnails-checkbox');
    checkbox.checked = thumbnailsHiddenLocally();
    checkbox.addEventListener('change', () => {
      setThumbnailsHiddenLocally(checkbox.checked);
      renderSearchResults(state.lastSongs);
      renderQueue();
      renderNowPlaying();
    });
  }

  // The pill-shaped line at the top of the settings/account sheets
  // (.settings-sheet-handle) looks exactly like a native bottom-sheet drag
  // handle, but was purely decorative — swiping down on it did nothing. Tracks a downward drag on the handle, moves the
  // sheet with the finger (the native pattern it's already imitating
  // visually), and closes it past a threshold on release; a drag that
  // doesn't clear the threshold snaps back. `panel` is the actual
  // `.settings-sheet` element to translate, not the dimmed overlay behind it.
  function initSheetSwipeToClose(panel, closeFn) {
    const handle = panel.querySelector('.settings-sheet-handle');
    if (!handle) return;
    const CLOSE_THRESHOLD_PX = 90;
    let startY = null;
    let dragDistance = 0;

    function onTouchMove(e) {
      if (startY === null) return;
      dragDistance = Math.max(0, e.touches[0].clientY - startY);
      panel.style.transform = `translateY(${dragDistance}px)`;
    }
    function onTouchEnd() {
      if (startY === null) return;
      const shouldClose = dragDistance > CLOSE_THRESHOLD_PX;
      startY = null;
      panel.style.transition = 'transform 0.2s ease';
      panel.style.transform = '';
      const clearTransition = () => {
        panel.style.transition = '';
        panel.removeEventListener('transitionend', clearTransition);
      };
      panel.addEventListener('transitionend', clearTransition);
      if (shouldClose) closeFn();
    }

    handle.addEventListener('touchstart', (e) => {
      startY = e.touches[0].clientY;
      dragDistance = 0;
      panel.style.transition = 'none';
    }, { passive: true });
    handle.addEventListener('touchmove', onTouchMove, { passive: true });
    handle.addEventListener('touchend', onTouchEnd);
    handle.addEventListener('touchcancel', onTouchEnd);
  }

  // ---- Settings sheet ----

  function openSettingsSheet() {
    document.getElementById('settings-modal').hidden = false;
    // Asked on every open: after an update, a page left open would show the old version.
    api('GET', '/api/version').then(({ version, tv }) => {
      document.getElementById('app-version').textContent = `Karaoke Queue ${version}`;
      // A server without a screen has no tray menu that shows the PIN.
      const pinHelper = document.querySelector('#admin-modal .modal-subtitle');
      pinHelper.dataset.i18n = tv ? 'admin.pinHelperTextTv' : 'admin.pinHelperText';
      pinHelper.textContent = t(pinHelper.dataset.i18n);
      for (const id of ['rescan-eyebrow', 'rescan-group']) document.getElementById(id).hidden = !tv;
      if (tv && state.isAdmin) followRescan();
    }).catch(() => {});
    updateCurrentModeLabel();
    // Preset names need state.modes loaded — cheap/memoized, and only
    // admins ever see the row this backfills (it's inside .admin-only).
    if (state.isAdmin) fetchModes().then(updateCurrentModeLabel).catch(() => {});
    if (state.isAdmin) refreshStatsSongSelect();
  }
  function closeSettingsSheet() {
    document.getElementById('settings-modal').hidden = true;
  }

  // ---- Host setup: song folder, Wi-Fi, updates (host computer only) ----

  async function refreshHostSetup() {
    try {
      state.hostSetup = await api('GET', '/api/host/setup');
    } catch {
      state.hostSetup = null; // a guest's device
    }
    renderHostSetup();
  }

  function folderStatusText() {
    const { folderStatus, songCount } = state.hostSetup;
    if (state.scanningFolder) return t('hostSetup.scanning');
    if (folderStatus === 'ok') return t('hostSetup.songCount').replace('{count}', String(songCount));
    return t(`hostSetup.${folderStatus}`);
  }

  function renderHostSetup() {
    document.getElementById('host-setup').hidden = !state.hostSetup;
    if (state.hostSetup) {
      document.getElementById('song-folder-path').textContent = state.hostSetup.mediaDir || '';
      document.getElementById('song-folder-status').textContent = folderStatusText();
      const { folderStatus, wifiSsid } = state.hostSetup;
      const folderOk = folderStatus === 'ok' && !state.scanningFolder;
      const summary = document.getElementById('host-setup-summary');
      summary.textContent = folderOk
        ? `${folderStatusText()}, ${t(wifiSsid ? 'hostSetup.wifiIsOn' : 'hostSetup.wifiIsOff')}`
        : folderStatusText().match(/^.*?[.…](?=\s|$)/)?.[0] || folderStatusText(); // the first sentence is enough here
      summary.classList.toggle('host-setup-problem', !folderOk && !state.scanningFolder);
      document.getElementById('wifi-clear').hidden = !wifiSsid;
      document.getElementById('search-empty-setup-text').textContent = folderStatusText();
      document.getElementById('song-folder-change').disabled = state.scanningFolder;
      document.getElementById('search-empty-choose-folder').disabled = state.scanningFolder;
      for (const id of ['song-folder-scan', 'search-empty-scan']) {
        document.getElementById(id).hidden = state.scanningFolder || state.hostSetup.folderStatus !== 'unscanned';
      }
    }
    renderSearchResults(state.lastSongs);
  }

  // The scan of a new folder drops waiting songs it doesn't contain.
  async function confirmQueueLoss(folder) {
    const count = state.queue.length;
    if (!count) return true;
    const message = t(count === 1 ? 'hostSetup.queueLossOne' : 'hostSetup.queueLoss').replace('{count}', String(count));
    return confirmDialog(state.nowPlaying ? `${message} ${t('hostSetup.currentSongStays')}` : message, {
      title: t('hostSetup.changeTitle'),
      detail: t('hostSetup.newFolder').replace('{folder}', () => folder),
      okText: t('hostSetup.changeConfirm'),
    });
  }

  async function chooseSongFolder() {
    if (state.scanningFolder) return;
    try {
      const chosen = await api('POST', '/api/host/choose-folder');
      if (chosen.cancelled) return;
      if (chosen.mediaDir !== state.hostSetup.mediaDir && !(await confirmQueueLoss(chosen.mediaDir))) return;
      state.hostSetup.mediaDir = (await api('POST', '/api/host/use-folder')).mediaDir;
    } catch (err) {
      showToast(err.message);
      return;
    }
    await loadSongs();
  }

  async function loadSongs() {
    if (state.scanningFolder) return;
    state.scanningFolder = true;
    renderHostSetup();
    try {
      const { songCount, cancelled } = await api('POST', '/api/library/rescan');
      if (cancelled) showToast(t('hostSetup.unscanned'));
      else showToast(songCount > 0 ? t('hostSetup.songCount').replace('{count}', String(songCount)) : t('hostSetup.empty'));
    } catch (err) {
      showToast(err.message);
    } finally {
      state.scanningFolder = false;
      await refreshHostSetup();
      await refreshLibrarySize();
    }
  }

  async function saveWifi(e) {
    e.preventDefault();
    const ssid = document.getElementById('wifi-ssid').value.trim();
    const password = document.getElementById('wifi-password').value;
    let problem = '';
    if (ssid && password.length < 8) problem = t('hostSetup.wifiPasswordShort');
    else if (!ssid && password) problem = t('hostSetup.wifiNameMissing');
    if (problem) showWifiResult({ problem });
    else if (await storeWifi(ssid, password)) {
      closeHostSetup();
      showToast(t(ssid ? 'hostSetup.wifiSaved' : 'hostSetup.wifiOff'));
    }
  }

  async function storeWifi(ssid, password) {
    try {
      await api('POST', '/api/host/wifi', { ssid, password });
      Object.assign(state.hostSetup, { wifiSsid: ssid, wifiPassword: password });
      renderHostSetup();
      showWifiResult({ status: t(ssid ? 'hostSetup.wifiSaved' : 'hostSetup.wifiOff') });
      return true;
    } catch (err) {
      showWifiResult({ problem: err.message });
      return false;
    }
  }

  async function clearWifi() {
    if (!(await storeWifi('', ''))) return;
    fillWifiFields();
    document.getElementById('wifi-ssid').focus(); // the button that had the focus is gone
  }

  function showWifiResult({ problem = '', status = '' }) {
    const error = document.getElementById('wifi-error');
    error.textContent = problem;
    error.hidden = !problem;
    document.getElementById('wifi-status').textContent = status;
  }

  function fillWifiFields() {
    document.getElementById('wifi-ssid').value = state.hostSetup.wifiSsid;
    document.getElementById('wifi-password').value = state.hostSetup.wifiPassword;
  }

  function setWifiPasswordVisible(visible) {
    document.getElementById('wifi-password').type = visible ? 'text' : 'password';
    const button = document.getElementById('wifi-password-show');
    button.dataset.i18n = visible ? 'hostSetup.hide' : 'hostSetup.show';
    button.textContent = t(button.dataset.i18n);
  }

  // Always starts with what is saved and the password hidden.
  function openHostSetup() {
    fillWifiFields();
    setWifiPasswordVisible(false);
    showWifiResult({});
    document.getElementById('host-setup-modal').hidden = false;
  }

  function closeHostSetup() {
    document.getElementById('host-setup-modal').hidden = true;
  }

  const UPDATE_SKIPPED_KEY = 'karaoke.updateSkippedVersion'; // localStorage: until a newer version
  const UPDATE_HIDDEN_KEY = 'karaoke.updateHiddenVersion'; // sessionStorage: until the page is opened again

  function storedValue(storage, key) {
    try {
      return window[storage].getItem(key);
    } catch {
      return null; // blocked site data
    }
  }

  let availableUpdate = null;
  let updateDownloading = false;
  function renderUpdateBanner() {
    if (!availableUpdate) return;
    const install = document.getElementById('update-install');
    install.textContent = t(updateDownloading ? 'update.downloading' : availableUpdate.canInstall ? 'update.install' : 'update.open');
    install.disabled = updateDownloading;
    document.getElementById('update-banner-text').textContent = t('update.available').replace('{version}', availableUpdate.version);
  }

  async function checkForUpdate() {
    if (!state.hostSetup) return;
    const update = await api('GET', '/api/host/update').catch(() => null);
    if (!update) return;
    if (storedValue('localStorage', UPDATE_SKIPPED_KEY) === update.version) return;
    if (storedValue('sessionStorage', UPDATE_HIDDEN_KEY) === update.version) return;
    availableUpdate = update;
    renderUpdateBanner();
    document.getElementById('update-banner').hidden = false;
  }

  async function installUpdate() {
    if (!availableUpdate.canInstall) {
      window.open(availableUpdate.url, '_blank', 'noopener');
      return;
    }
    updateDownloading = true;
    renderUpdateBanner();
    try {
      await api('POST', '/api/host/update/install');
      showToast(t('update.started'));
    } catch {
      // A browser blocks a tab that opens this long after the click, so the
      // button turns into the link to the release page instead.
      availableUpdate.canInstall = false;
      showToast(t('update.failed'));
    } finally {
      updateDownloading = false;
      renderUpdateBanner();
    }
  }

  function dismissUpdate(storage, key) {
    try {
      window[storage].setItem(key, availableUpdate.version);
    } catch {
      // hidden for now either way
    }
    document.getElementById('update-banner').hidden = true;
  }

  // The tray's "Settings" and "Change song folder..." open the page at these.
  function openSectionFromHash() {
    if (!['#settings', '#song-folder'].includes(location.hash)) return;
    const wantsFolder = location.hash === '#song-folder';
    history.replaceState(null, '', location.pathname); // so choosing the same entry again works
    if (!wantsFolder || !state.hostSetup) return openSettingsSheet();
    openHostSetup();
    document.getElementById('song-folder-change').focus();
  }

  async function initHostSetup() {
    document.getElementById('song-folder-change').addEventListener('click', chooseSongFolder);
    document.getElementById('search-empty-choose-folder').addEventListener('click', chooseSongFolder);
    document.getElementById('song-folder-scan').addEventListener('click', loadSongs);
    document.getElementById('search-empty-scan').addEventListener('click', loadSongs);
    document.getElementById('wifi-form').addEventListener('submit', saveWifi);
    document.getElementById('wifi-clear').addEventListener('click', clearWifi);
    document.getElementById('wifi-password-show').addEventListener('click', () => {
      setWifiPasswordVisible(document.getElementById('wifi-password').type === 'password');
    });
    document.getElementById('host-setup-open').addEventListener('click', openHostSetup);
    document.getElementById('host-setup-close').addEventListener('click', closeHostSetup);
    document.getElementById('host-setup-modal').addEventListener('click', (e) => {
      if (e.target.id === 'host-setup-modal') closeHostSetup();
    });
    document.getElementById('update-install').addEventListener('click', installUpdate);
    document.getElementById('update-hide').addEventListener('click', () => dismissUpdate('sessionStorage', UPDATE_HIDDEN_KEY));
    document.getElementById('update-skip').addEventListener('click', () => dismissUpdate('localStorage', UPDATE_SKIPPED_KEY));
    window.addEventListener('hashchange', openSectionFromHash);
    document.getElementById('settings-toggle').addEventListener('click', () => { if (state.hostSetup) refreshHostSetup(); });
    await refreshHostSetup();
    openSectionFromHash();
    checkForUpdate();
  }

  function initSettingsSheet() {
    const modal = document.getElementById('settings-modal');
    document.getElementById('settings-toggle').addEventListener('click', openSettingsSheet);
    document.getElementById('settings-close').addEventListener('click', closeSettingsSheet);
    initSheetSwipeToClose(modal.querySelector('.settings-sheet'), closeSettingsSheet);
    // Tapping the dimmed backdrop closes it too — a standard bottom-sheet
    // affordance, on top of the explicit close button.
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeSettingsSheet();
    });
  }

  // ---- Account picker (placeholder) ----
  //
  // Name + avatar only, no backing account system yet, persisted per-viewer
  // the same way as the theme/language pickers. A natural future consumer
  // is guest queue attribution (Queue.add's existing addedBy field, see
  // src/queue.js) — this just builds the picker UI and storage ahead of
  // that hookup.

  // Hidden per-device id used only for stats attribution (src/statsLog.js) —
  // distinct from the self-reported display name/avatar above, which are
  // prone to collisions between guests. Never shown in the UI.
  // crypto.randomUUID() only exists in a secure context (HTTPS/localhost) —
  // this app is deliberately plain HTTP on a LAN hotspot, so
  // every guest phone needs the fallback. Used for one-shot ids (e.g.
  // download/edit-metadata progress tracking) — see generateDeviceId() below
  // for the same guard applied to a persisted per-device id.
  function randomId() {
    if (window.crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }

  const DEVICE_ID_KEY = 'karaoke.deviceId';
  function generateDeviceId() {
    // crypto.randomUUID() only exists in a secure context (HTTPS/localhost)
    // — this app is deliberately plain HTTP on a LAN hotspot, so a real guest phone can hit this without it. A plain
    // random fallback is fine here — this id only needs to be unique-ish per
    // device, not cryptographically strong.
    if (window.crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    return `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
  function getDeviceId() {
    try {
      let id = localStorage.getItem(DEVICE_ID_KEY);
      if (!id) {
        id = generateDeviceId();
        localStorage.setItem(DEVICE_ID_KEY, id);
      }
      return id;
    } catch {
      return null; // private mode, blocked site data, etc. — stats just won't attribute this device
    }
  }

  const ACCOUNT_NAME_KEY = 'karaoke.profileName';
  const ACCOUNT_AVATAR_KEY = 'karaoke.profileAvatar';
  const AVATAR_FILES = [
    'avatar-01.jfif', 'avatar-02.jfif', 'avatar-03.jfif', 'avatar-04.jfif',
    'avatar-05.jfif', 'avatar-06.jfif', 'avatar-07.jfif', 'avatar-08.jfif',
  ];

  function loadAccountProfile() {
    try {
      return { name: localStorage.getItem(ACCOUNT_NAME_KEY) || '', avatar: localStorage.getItem(ACCOUNT_AVATAR_KEY) || null };
    } catch {
      return { name: '', avatar: null };
    }
  }

  function updateHeaderAvatar(avatar) {
    const defaultIcon = document.getElementById('account-avatar-default');
    const img = document.getElementById('account-avatar-img');
    if (avatar) {
      img.src = `/assets/avatars/${encodeURIComponent(avatar)}`;
      img.hidden = false;
      defaultIcon.style.display = 'none';
    } else {
      img.hidden = true;
      img.removeAttribute('src');
      defaultIcon.style.display = '';
    }
  }

  // Populated by initAccountModal() with a real forceOpenIfRequired()
  // function — declared out here so the WS 'settings' handler (registered
  // before initAccountModal runs, see initApp's call order) can reference it
  // without a load-order dependency.
  const accountModalController = {};

  function initAccountModal() {
    const modal = document.getElementById('account-modal');
    const nameInput = document.getElementById('account-name-input');
    const grid = document.getElementById('avatar-grid');
    let selectedAvatar = null;

    grid.innerHTML = AVATAR_FILES.map(
      (file) => `<button type="button" class="avatar-option" data-avatar="${escapeHtml(file)}"><img src="/assets/avatars/${escapeHtml(file)}" alt="" /></button>`,
    ).join('');

    function markSelected() {
      grid.querySelectorAll('.avatar-option').forEach((btn) => {
        const selected = btn.dataset.avatar === selectedAvatar;
        btn.classList.toggle('selected', selected);
        btn.setAttribute('aria-pressed', String(selected));
        btn.setAttribute('aria-label', `${t('account.avatar')} ${AVATAR_FILES.indexOf(btn.dataset.avatar) + 1}`);
      });
    }

    grid.addEventListener('click', (e) => {
      const btn = e.target.closest('.avatar-option');
      if (!btn) return;
      selectedAvatar = btn.dataset.avatar;
      markSelected();
    });

    // "Require a nickname before joining" (settings.requireSingerIdentity): the modal can't be dismissed until a name has
    // actually been saved, when that setting is on and no name is saved yet
    // — checked against localStorage (the source of truth for "has a name"),
    // not the live, possibly-unsaved input value, so Cancel can't be used to
    // bypass it by typing without saving.
    function identitySatisfied() {
      return !state.settings.requireSingerIdentity || Boolean(loadAccountProfile().name);
    }
    function refreshRequiredUi() {
      const blocked = !identitySatisfied();
      document.getElementById('account-required-hint').hidden = !blocked;
      document.getElementById('account-close').hidden = blocked;
      document.getElementById('account-cancel').hidden = blocked;
    }

    function open() {
      const profile = loadAccountProfile();
      nameInput.value = profile.name;
      selectedAvatar = profile.avatar;
      markSelected();
      updateQueueEtaUi();
      refreshRequiredUi();
      modal.hidden = false;
    }
    document.getElementById('account-toggle').addEventListener('click', open);
    // Called from the WS 'settings' handler whenever requireSingerIdentity is
    // on and no name is saved yet — opens the same modal, just forced.
    accountModalController.forceOpenIfRequired = () => {
      if (!identitySatisfied() && modal.hidden) open();
    };

    function close() {
      if (!identitySatisfied()) return; // can't dismiss without a saved name while required
      modal.hidden = true;
    }
    document.getElementById('account-close').addEventListener('click', close);
    document.getElementById('account-cancel').addEventListener('click', close);
    // Position/ETA only recomputes on a queue/nowPlaying/settings WS event
    // (see updateQueueEtaUi()) — this just re-runs the same math against the
    // current clock, for whoever's staring at the sheet between events.
    document.getElementById('account-queue-refresh').addEventListener('click', (e) => {
      updateQueueEtaUi();
      e.currentTarget.classList.remove('is-spinning');
      void e.currentTarget.offsetWidth; // restart the CSS animation on repeat clicks
      e.currentTarget.classList.add('is-spinning');
    });
    modal.addEventListener('click', (e) => {
      if (e.target === modal) close();
    });
    initSheetSwipeToClose(modal.querySelector('.settings-sheet'), close);

    document.getElementById('account-save').addEventListener('click', () => {
      const name = nameInput.value.trim();
      if (state.settings.requireSingerIdentity && !name) {
        showToast(t('account.nameRequired'));
        return;
      }
      try {
        localStorage.setItem(ACCOUNT_NAME_KEY, name);
        if (selectedAvatar) localStorage.setItem(ACCOUNT_AVATAR_KEY, selectedAvatar);
        else localStorage.removeItem(ACCOUNT_AVATAR_KEY);
      } catch {
        // per-viewer convenience only; fine if it doesn't persist
      }
      updateHeaderAvatar(selectedAvatar);
      updateQueueEtaUi(); // the saved name may now match/unmatch queue rows
      refreshRequiredUi();
      close();
    });

    updateHeaderAvatar(loadAccountProfile().avatar);
  }

  // ---- Party & personal stats (settings.showPartyStats/showPersonalStats, both
  // admin opt-in) — hero tiles, an hourly activity chart, and a ranked top-songs
  // list instead of a flat settings-style row list. See docs/ for the design
  // brief/mockup this was implemented from.

  const STATS_ICON_MUSIC = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>';
  const STATS_ICON_MIC = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19v3M8 22h8"/><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0"/></svg>';

  function statsHeroRowHtml(tiles) {
    const html = tiles.map((tile) => `<div class="stats-hero-tile ${tile.variant}"><span class="stats-hero-n">${escapeHtml(tile.n)}</span><span class="stats-hero-l">${escapeHtml(tile.l)}</span></div>`).join('');
    return `<div class="stats-hero-row">${html}</div>`;
  }

  function statsChipHtml(label, value) {
    return `<span class="stats-chip"><span class="stats-chip-l">${escapeHtml(label)}</span><span class="stats-chip-v">${escapeHtml(value)}</span></span>`;
  }

  function statsChipRowHtml(chips) {
    const html = chips.filter(Boolean).join('');
    return html ? `<div class="stats-chip-row">${html}</div>` : '';
  }

  function statsCardHtml(title, innerHtml, extraClass) {
    return `<div class="stats-card${extraClass ? ` ${extraClass}` : ''}"><p class="stats-card-title">${escapeHtml(title)}</p>${innerHtml}</div>`;
  }

  // One song row: rank badge, title/artist, count with a bar scaled relative
  // to this list's own top count (not shared across week/month/year, since
  // each window's own leader is what "full bar" should mean for it).
  function statsRankListHtml(songs) {
    if (songs.length === 0) return `<p class="stats-list-empty">—</p>`;
    const max = songs[0].count;
    const rows = songs
      .map((s, i) => {
        const pct = Math.max(4, Math.round((s.count / max) * 100));
        return `<li><span class="stats-rank-badge">${String(i + 1).padStart(2, '0')}</span><span class="stats-song-name"><span class="stats-song-title">${escapeHtml(s.title)}</span>${s.artist ? `<span class="stats-song-artist">${escapeHtml(s.artist)}</span>` : ''}</span><span class="stats-song-count"><span class="stats-cnt">${s.count}</span><span class="stats-song-bar"><i style="width:${pct}%"></i></span></span></li>`;
      })
      .join('');
    return `<ol class="stats-rank-list">${rows}</ol>`;
  }

  // Week/month/year share one card, switched by an inline mini-tab strip
  // instead of three separate stacked lists — see the delegated click
  // handler on #stats-modal in initStatsModal().
  function statsTopSongsCardHtml(windows) {
    const tabs = `<div class="stats-mini-tabs" role="tablist">
      <button type="button" class="active" data-window="week">${escapeHtml(t('stats.topWeek'))}</button>
      <button type="button" data-window="month">${escapeHtml(t('stats.topMonth'))}</button>
      <button type="button" data-window="year">${escapeHtml(t('stats.topYear'))}</button>
    </div>`;
    const panels = ['week', 'month', 'year']
      .map((w) => `<div data-window-panel="${w}" ${w === 'week' ? '' : 'hidden'}>${statsRankListHtml(windows[w])}</div>`)
      .join('');
    return statsCardHtml(t('stats.topSongsTitle'), tabs + panels);
  }

  // 24 bars, one per hour-of-day, scaled to that hour's own share of the
  // busiest hour — a real chart instead of a single "busiest hour: N" row.
  function statsChartHtml(hourlyDistribution, busiestHour) {
    const max = Math.max(1, ...hourlyDistribution);
    const bars = hourlyDistribution
      .map((v, h) => `<i class="${h === busiestHour.hour ? 'peak' : ''}" style="height:${Math.max(6, Math.round((v / max) * 100))}%"></i>`)
      .join('');
    const caption = t('stats.peaksAt')
      .replace('{hour}', `${String(busiestHour.hour).padStart(2, '0')}:00`)
      .replace('{count}', String(busiestHour.count));
    const inner = `<div class="stats-chart-bars">${bars}</div>
      <div class="stats-chart-ticks"><span>00</span><span>06</span><span>12</span><span>18</span><span>23</span></div>
      <p class="stats-chart-caption">${escapeHtml(caption)}</p>`;
    return statsCardHtml(t('stats.busiestHoursTitle'), inner);
  }

  function statsMostSungCardHtml(song) {
    const inner = `<div class="stats-highlight-row">
      <span class="stats-highlight-count">${song.count}</span>
      <span class="stats-song-name"><span class="stats-song-title">${escapeHtml(song.title)}</span>${song.artist ? `<span class="stats-song-artist">${escapeHtml(song.artist)}</span>` : ''}</span>
    </div>`;
    return statsCardHtml(t('stats.mostSung'), inner, 'stats-highlight');
  }

  function statsPillCloudHtml(artists) {
    if (artists.length === 0) return '';
    const pills = artists.map((a) => `<span>${escapeHtml(a.artist)}</span>`).join('');
    return statsCardHtml(t('stats.topArtists'), `<div class="stats-pill-cloud">${pills}</div>`);
  }

  // Compact "Xh Ym" / "Xm" form for a stat total — formatDuration() above is
  // mm:ss for the live playback seek readout, unsuitable for a total that can
  // run into hours over a night.
  function formatStatsDuration(totalSeconds) {
    const totalMinutes = Math.round(Math.max(0, totalSeconds || 0) / 60);
    const h = Math.floor(totalMinutes / 60);
    const m = totalMinutes % 60;
    return h === 0 ? `${m}m` : `${h}h ${m}m`;
  }

  // Both panels read the same play log (src/statsLog.js), so with
  // logServerStats off neither can ever have data — treat that combo as
  // "unavailable" too, not just each show*Stats flag on its own.
  // Drives the settings-sheet entry row (hidden entirely when neither panel
  // is available), the Party/Personal tab strip (only shown when BOTH panels
  // are — a lone panel shows directly with no tabs), and which of the two
  // independently-gated sections inside #stats-modal is visible.
  function updateStatsRowVisibility() {
    const partyVisible = state.settings.logServerStats && state.settings.showPartyStats;
    const personalVisible = state.settings.logServerStats && state.settings.showPersonalStats;
    document.getElementById('stats-row').hidden = !(partyVisible || personalVisible);

    const tabsEl = document.getElementById('stats-tabs');
    const bothVisible = partyVisible && personalVisible;
    tabsEl.hidden = !bothVisible;

    if (bothVisible) {
      // Tabs own which section shows once both are available — reset to
      // Party whenever this recomputes (e.g. an admin just turned Personal
      // on mid-party and this sheet happens to be open).
      tabsEl.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.statsTab === 'party'));
      document.getElementById('party-stats-section').hidden = false;
      document.getElementById('personal-stats-section').hidden = true;
    } else {
      document.getElementById('party-stats-section').hidden = !partyVisible;
      document.getElementById('personal-stats-section').hidden = !personalVisible;
    }
  }

  function openStatsModal() {
    document.getElementById('stats-modal').hidden = false;
    if (state.settings.logServerStats && state.settings.showPersonalStats) loadPersonalStats();
    if (state.settings.logServerStats && state.settings.showPartyStats) loadPartyStats();
  }
  function closeStatsModal() {
    document.getElementById('stats-modal').hidden = true;
  }

  function initStatsModal() {
    document.getElementById('stats-row').addEventListener('click', openStatsModal);
    document.getElementById('stats-close').addEventListener('click', closeStatsModal);

    document.getElementById('stats-tabs').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-stats-tab]');
      if (!btn) return;
      document.querySelectorAll('#stats-tabs button').forEach((b) => b.classList.toggle('active', b === btn));
      document.getElementById('party-stats-section').hidden = btn.dataset.statsTab !== 'party';
      document.getElementById('personal-stats-section').hidden = btn.dataset.statsTab !== 'personal';
    });

    // Delegated on the whole modal (not the rebuilt content div) so it keeps
    // working across every loadPartyStats() re-render.
    document.getElementById('stats-modal').addEventListener('click', (e) => {
      const btn = e.target.closest('.stats-mini-tabs button[data-window]');
      if (!btn) return;
      const card = btn.closest('.stats-card');
      card.querySelectorAll('.stats-mini-tabs button').forEach((b) => b.classList.toggle('active', b === btn));
      card.querySelectorAll('[data-window-panel]').forEach((p) => {
        p.hidden = p.dataset.windowPanel !== btn.dataset.window;
      });
    });
  }

  // Shared by both panels' "nothing to show" paths (no plays yet, or the
  // fetch itself failed) — an icon + friendly one-liner beats a blank sheet.
  function renderStatsEmpty(container, icon, emptyKey) {
    container.innerHTML = `<div class="stats-empty">${icon}<p>${escapeHtml(t(emptyKey))}</p></div>`;
  }

  async function loadPartyStats() {
    const container = document.getElementById('party-stats-content');
    let stats;
    try {
      stats = await api('GET', '/api/stats/party');
    } catch {
      renderStatsEmpty(container, STATS_ICON_MUSIC, 'stats.partyEmpty');
      return;
    }
    if (stats.totalPlaysAllTime === 0) {
      renderStatsEmpty(container, STATS_ICON_MUSIC, 'stats.partyEmpty');
      return;
    }
    const heroRow = statsHeroRowHtml([
      { n: String(stats.totalPlaysAllTime), l: t('stats.totalPlays'), variant: 'accent' },
      { n: String(stats.uniqueDevices), l: t('stats.uniqueSingers'), variant: 'accent2' },
    ]);
    const chipRow = statsChipRowHtml([
      stats.mostActiveDay ? statsChipHtml(t('stats.mostActiveDay'), `${stats.mostActiveDay.date} (${stats.mostActiveDay.count})`) : '',
      statsChipHtml(t('stats.avgPerSession'), String(stats.avgSongsPerSession)),
      statsChipHtml(t('stats.longestSession'), String(stats.longestSession)),
    ]);
    // busiestHour is only ever null alongside totalPlaysAllTime === 0, which
    // already returned above — this check is just belt-and-suspenders.
    const chart = stats.busiestHour ? statsChartHtml(stats.hourlyDistribution, stats.busiestHour) : '';
    const topSongs = statsTopSongsCardHtml({ week: stats.topSongsWeek, month: stats.topSongsMonth, year: stats.topSongsYear });
    container.innerHTML = heroRow + chipRow + chart + topSongs;
  }

  async function loadPersonalStats() {
    const deviceId = getDeviceId();
    const container = document.getElementById('personal-stats-content');
    if (!deviceId) return;
    let stats;
    try {
      stats = await api('GET', `/api/stats/personal?deviceId=${encodeURIComponent(deviceId)}`);
    } catch {
      renderStatsEmpty(container, STATS_ICON_MIC, 'stats.personalEmpty');
      return;
    }
    if (stats.totalSongs === 0) {
      renderStatsEmpty(container, STATS_ICON_MIC, 'stats.personalEmpty');
      return;
    }
    const heroRow = statsHeroRowHtml([
      { n: String(stats.totalSongs), l: t('stats.totalSongs'), variant: 'accent' },
      { n: formatStatsDuration(stats.totalSeconds), l: t('stats.totalTime'), variant: 'accent2' },
    ]);
    const highlight = stats.mostSungSong ? statsMostSungCardHtml(stats.mostSungSong) : '';
    const chipRow = statsChipRowHtml([
      stats.firstSungAt ? statsChipHtml(t('stats.firstSung'), new Date(stats.firstSungAt).toLocaleDateString()) : '',
      stats.biggestNight ? statsChipHtml(t('stats.biggestNight'), `${stats.biggestNight.date} (${stats.biggestNight.count})`) : '',
    ]);
    const artists = statsPillCloudHtml(stats.topArtists);
    container.innerHTML = heroRow + highlight + chipRow + artists;
  }

  // ---- Install banner ("Add to Home Screen") ----

  const INSTALL_DISMISSED_KEY = 'karaoke.installBannerDismissed';
  // Tracks which message is currently showing ('ios' | 'android' | null) so
  // updateInstallBannerText() can re-apply the right translation key on a
  // language switch — see the i18n:applied listener in initLanguage() below.
  let installBannerKind = null;
  // True once this viewer is otherwise eligible for the banner (platform
  // detected as iOS, or Android's beforeinstallprompt already captured) —
  // separate from state.settings.installBannerEnabled below, since that
  // setting (default OFF, see src/settings.js) can arrive/change over the
  // WebSocket well after eligibility is known, or vice versa.
  let installBannerEligible = false;
  let installBannerDismissed = false;
  let installBannerEl = null;
  // Every iOS browser is a WebKit/Safari wrapper under the hood (Apple
  // requires it) and all of them still carry "Safari" in their user-agent
  // string, so this can't be "does the UA say Safari" — it has to look for
  // each other browser's own added token instead (Chrome's CriOS, Firefox's
  // FxiOS, Edge's EdgiOS, Opera's OPiOS). Why this matters: real testing
  // found Safari's "Add to Home Screen" picks up this app's apple-touch-icon
  // correctly, but Chrome-for-iOS's own version of that feature shows a
  // generic letter-avatar icon instead — most likely because Chrome relies
  // on the standard web-manifest icon path used everywhere else, and that
  // path (per the same installability rules Chrome enforces on desktop/
  // Android) requires a secure context (https, or localhost) to be honored
  // at all, while Safari's older, simpler bookmark-icon behavior reads
  // apple-touch-icon regardless — and this app is deliberately plain HTTP on
  // a LAN hotspot with no TLS, so it never satisfies that requirement. There's no icon file this
  // app can ship that fixes that from Chrome's side; the one thing actually
  // in this app's control is telling an iOS-but-not-Safari visitor where to
  // get the correct result instead.
  let installBannerIosNonSafari = false;

  function isStandaloneDisplay() {
    return window.navigator.standalone === true || Boolean(window.matchMedia?.('(display-mode: standalone)').matches);
  }

  function updateInstallBannerText() {
    if (!installBannerKind) return;
    const key =
      installBannerKind === 'ios'
        ? installBannerIosNonSafari
          ? 'install.iosNonSafariBannerText'
          : 'install.iosBannerText'
        : 'install.androidBannerText';
    document.getElementById('install-banner-text').textContent = t(key);
  }

  // Re-run whenever either half of "should this be visible" can have
  // changed: banner eligibility (set once per page load) or the admin
  // setting (can change live over the WebSocket at any time).
  function updateInstallBannerVisibility() {
    if (!installBannerEl) return;
    installBannerEl.hidden = !(installBannerEligible && !installBannerDismissed && state.settings.installBannerEnabled);
  }

  // Neither iOS nor Android lets a page trigger its own "install"/"add to
  // home screen" flow without a real user gesture on an in-page control —
  // there is no way to auto-prompt this from a QR-code scan or a page load
  // on either platform (a deliberate browser security boundary, not
  // something this app can work around). This banner is the closest
  // achievable substitute: plain instructions on iOS (Safari exposes no
  // programmatic install API at all), a real native install prompt on
  // Android (via the browser's own beforeinstallprompt event, still only
  // fireable from a tap on this banner's button). Gated by the
  // installBannerEnabled setting (default off, admin opt-in — see
  // src/settings.js) on top of the existing per-viewer
  // dismissed/standalone checks below.
  function initInstallBanner() {
    const banner = document.getElementById('install-banner');
    installBannerEl = banner;
    const actionButton = document.getElementById('install-banner-action');
    const dismissButton = document.getElementById('install-banner-dismiss');

    try {
      installBannerDismissed = localStorage.getItem(INSTALL_DISMISSED_KEY) === '1';
    } catch {
      // per-viewer convenience only; fine if it doesn't persist
    }
    if (installBannerDismissed || isStandaloneDisplay()) return;

    function dismiss() {
      installBannerDismissed = true;
      installBannerKind = null;
      updateInstallBannerVisibility();
      try {
        localStorage.setItem(INSTALL_DISMISSED_KEY, '1');
      } catch {
        // per-viewer convenience only
      }
    }
    dismissButton.addEventListener('click', dismiss);

    const isIos = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
    if (isIos) {
      installBannerIosNonSafari = /CriOS|FxiOS|EdgiOS|OPiOS/.test(navigator.userAgent);
      installBannerKind = 'ios';
      updateInstallBannerText();
      installBannerEligible = true;
      updateInstallBannerVisibility();
      return;
    }

    // Android/Chrome only: capture the browser's own install prompt instead
    // of showing instructions. Nothing fires this event at all on iOS
    // Safari or desktop browsers without install support, so the banner
    // simply never appears there — no separate "unsupported" messaging
    // needed.
    let deferredPrompt = null;
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredPrompt = e;
      installBannerKind = 'android';
      updateInstallBannerText();
      actionButton.hidden = false;
      installBannerEligible = true;
      updateInstallBannerVisibility();
    });

    actionButton.addEventListener('click', async () => {
      if (!deferredPrompt) return;
      actionButton.disabled = true;
      await deferredPrompt.prompt();
      deferredPrompt = null;
      dismiss();
    });

    window.addEventListener('appinstalled', dismiss);
  }

  // ---- QR modal ----

  // Same data mpv's own generated idle screen shows (GET /api/admin/display-info,
  // public — see src/server.js, src/idleScreen.js), just reachable without
  // leaving the app (and without walking over to the TV to read a PIN).
  function initQrModal() {
    const modal = document.getElementById('qr-modal');
    const content = document.getElementById('qr-content');
    const unavailable = document.getElementById('qr-unavailable');

    async function openModal() {
      content.hidden = true;
      unavailable.hidden = true;
      modal.hidden = false;
      try {
        const info = await api('GET', '/api/admin/display-info');
        if (info.qrDataUrl) {
          document.getElementById('qr-image').src = info.qrDataUrl;
          // info.pin is null when an admin turned off showAdminPinInQrModal
          // (see GET /api/admin/display-info) — hide the block rather than
          // show an empty PIN.
          document.getElementById('qr-pin-block').hidden = info.pin == null;
          document.getElementById('qr-pin').textContent = info.pin;
          content.hidden = false;
        } else {
          unavailable.hidden = false;
        }
      } catch (err) {
        showToast(err.message);
        modal.hidden = true;
      }
    }

    document.getElementById('settings-scan-to-join').addEventListener('click', () => {
      closeSettingsSheet();
      openModal();
    });
    document.getElementById('qr-close').addEventListener('click', () => {
      modal.hidden = true;
    });
  }

  // ---- Language switcher ----

  function initLanguage() {
    const select = document.getElementById('lang-select');
    select.value = window.i18n.getLocale();
    select.addEventListener('change', () => window.i18n.setLocale(select.value));

    // Re-render everything that embeds translated text in generated HTML
    // (search/queue item aria-labels, the query-dependent empty-state
    // message, the connection dot's title) — applyTranslations() only
    // covers static [data-i18n] elements already in the DOM.
    document.addEventListener('i18n:applied', () => {
      renderSearchResults(state.lastSongs);
      renderQueue();
      renderNowPlaying();
      updateConnectionDot();
      updateAdminUI();
      updateInstallBannerText();
      updateCurrentModeLabel();
      renderHostSetup();
      renderUpdateBanner();
      renderRescan();
    });
  }

  // ---- Dialogs ----
  //
  // Everything that covers the page (the .modal-overlay dialogs, the catalogue,
  // the full-screen player and its lyrics) is shown and hidden through the
  // `hidden` attribute from many places. Watching that attribute gives all of
  // them the same keyboard behaviour: focus moves in and back out, the page
  // behind can't be reached, and Esc does what the dialog's own close or cancel
  // button does. That last part matters: only the dialog itself knows what
  // cancelling means (stop a download, or refuse while a nickname is required).

  const DIALOG_SELECTOR = '.modal-overlay, .catalogue, .np-fs';

  function topDialog() {
    return [...document.querySelectorAll(DIALOG_SELECTOR)]
      .filter((el) => !el.hidden)
      .reduce((top, el) => (top && Number(getComputedStyle(top).zIndex) > Number(getComputedStyle(el).zIndex) ? top : el), null);
  }

  // Opened over another dialog, a dialog is inert until this has run, and then
  // focusing a field in it does nothing. It runs by itself, but only after the
  // current handler, and an iPhone opens its keyboard only from within the tap.
  let syncDialogs = () => {};

  function initDialogs() {
    const dialogs = [...document.querySelectorAll(DIALOG_SELECTOR)];
    const returnFocusTo = new Map(); // open dialog -> what had focus before it

    for (const el of dialogs) {
      const heading = el.querySelector('h1, h2');
      heading.id ||= `${el.id}-heading`;
      el.setAttribute('role', 'dialog');
      el.setAttribute('aria-modal', 'true');
      el.setAttribute('aria-labelledby', heading.id);
      el.tabIndex = -1;
    }

    function sync() {
      let previous = null;
      for (const el of dialogs) {
        if (el.hidden && returnFocusTo.has(el)) {
          previous = returnFocusTo.get(el);
          returnFocusTo.delete(el);
        }
      }
      for (const el of dialogs) {
        if (!el.hidden && !returnFocusTo.has(el)) returnFocusTo.set(el, previous || document.activeElement);
      }
      const top = topDialog();
      for (const child of document.body.children) {
        if (child.id !== 'toast' && child.tagName !== 'SCRIPT') child.inert = Boolean(top) && child !== top;
      }
      if (top?.contains(document.activeElement)) return;
      const target = previous?.isConnected && (!top || top.contains(previous)) ? previous : top;
      // The dialog itself, not its first field: that would open a phone's keyboard.
      target?.focus({ preventScroll: true });
    }

    syncDialogs = sync;
    const observer = new MutationObserver(sync);
    for (const el of dialogs) observer.observe(el, { attributes: true, attributeFilter: ['hidden'] });
    sync();

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const button = topDialog()?.querySelector('[id$="-cancel"]:not([hidden]), [id$="-close"]:not([hidden]), [id$="-close-button"]:not([hidden])');
      if (!button) return;
      // One Esc closes one thing: without this the search field behind would be cleared too.
      e.stopImmediatePropagation();
      button.click();
    });
  }

  // ---- Desktop keyboard shortcuts ----
  //
  // Per the desktop layout spec's "Keyboard, desktop only" list. Every
  // handler re-checks isDesktopLayout() itself (rather than gating the
  // listener registration once) so resizing across the breakpoint can't
  // leave stale behavior either way — and so this is provably a no-op on
  // mobile at every point in time, not just at page load.

  // True while a button or menu is focused from the keyboard: Space belongs to
  // it then, not to play/pause.
  function isKeyboardFocused(target) {
    return Boolean(target?.closest?.('button, select, a, summary')) && target.matches(':focus-visible');
  }

  function initDesktopShortcuts() {
    document.addEventListener('keydown', (e) => {
      if (!isDesktopLayout()) return;
      const target = e.target;
      // The full-screen player keeps its shortcuts; any other dialog turns them off.
      const dialog = topDialog();
      if (dialog && dialog.id !== 'now-playing-fullscreen') return;
      const isTyping = Boolean(target) && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);

      if (e.key === '/' && !isTyping && !dialog) {
        e.preventDefault(); // also Firefox's own quick-find shortcut otherwise
        document.getElementById('search-input').focus();
        return;
      }

      if (e.key === 'Escape') {
        const searchInput = document.getElementById('search-input');
        if (document.activeElement === searchInput && searchInput.value) {
          searchInput.value = '';
          searchInput.dispatchEvent(new Event('input'));
        }
        return;
      }

      if (e.code === 'Space' && !isTyping && !isKeyboardFocused(target) && playbackControlsVisible()) {
        e.preventDefault(); // default is page-scroll
        togglePause();
      }
    });
  }

  // ---- Init ----

  document.addEventListener('DOMContentLoaded', () => {
    state.modeState = loadModeState();
    updateCurrentModeLabel();
    window.i18n.applyTranslations();
    // Stops iOS from zooming in on every small text field. iOS still lets people
    // pinch to zoom with this set; other browsers don't, so they don't get it.
    if (/iPad|iPhone|iPod/.test(navigator.userAgent)) document.querySelector('meta[name="viewport"]').content += ', maximum-scale=1';
    initTheme();
    initHideThumbnailsToggle();
    initLanguage();
    initTabs();
    initSearch();
    initDuplicatePicker();
    initYoutubeSearch();
    initQueue();
    initBackToTop('queue-back-to-top', 'tab-queue', ['queue-list']);
    initBackToTop('search-back-to-top', 'tab-search', ['search-results', 'youtube-results']);
    initPlayback();
    initNowPlaying();
    initNowPlayingFullscreen();
    initLyricsPanel();
    initCatalogue();
    initSearchFilters();
    initLibraryBrowse();
    initSettingsSheet();
    initAccountModal();
    initAdmin();
    initAdminSettings();
    initRescan();
    initStatsManagement();
    initModesModal();
    initStatsModal();
    initQrModal();
    initInstallBanner();
    initDialogs();
    initDesktopShortcuts();
    document.getElementById('app-brand-reload').addEventListener('click', () => location.reload());
    renderSearchResults([]);
    refreshLibrarySize();
    renderNowPlaying();
    updateConnectionDot();
    updateAdminUI();
    updateYoutubeVisibility();
    updateQueueEtaUi();
    checkAdminSession();
    initHostSetup();
    connectWebSocket();
    initVisibilityResync();
    initConnectionWatchdog();
  });
})();
