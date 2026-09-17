# Catalogue — Design

Date: 2026-09-17
Status: approved in brainstorming, pending implementation plan

Browse the song library by artist: a full-page catalogue with an A-Z / А-Я artist index and a
per-artist song page. **Out of scope:** the main-search filters (channel toggles, hide
compilations) — a separate implementation run afterwards (see CLAUDE.md "Next up" item 3).
The only thing this run contributes to that is the `isCompilation` song flag.

## Context (real library, measured 2026-09-17)

~8,085 files, ~3,500 distinct raw artist strings, 70% of them with a single song. Collaboration
strings fragment the big artists (Taylor Swift: 8 variants, Ariana Grande: 13; 255 artists
affected). Case variants exist (`Егор Крид` / `ЕГОР КРИД`, `Billie EIlish`). Latin and Cyrillic
first letters split roughly evenly. 117 files have no parsed artist; compilations currently get
artist `Channel: <channel>` from `buildSongRecord`.

## 1. Artist grouping rules — `src/artistCatalog.js` (new, pure)

Exports `buildArtistCatalog(songs)` → `{ artists, songIdsByKey }` (exact internal shape is
the plan's call), plus the small helpers it's built from (for tests).

### 1.1 Credits per song

Input is `song.artist` after channel parser rules.

1. **Featured split (always):** a `ft.` / `feat.` / `featuring` marker (case-insensitive,
   optionally inside `(...)`) splits the string into a *primary* segment and a *featured*
   segment. Trailing `)` and whitespace are stripped.
2. **Joiner split (conditional):** each segment may be further split on `&`, `and`, `и`,
   `,`, ` x ` — **only if every resulting piece is a known standalone artist**, otherwise the
   segment stays whole.
   - *Known standalone artist*: a merge key (see 1.2) that is the entire artist of at least
     one song, after the featured split's primary segment is taken (i.e. `Ed Sheeran ft.
     Khalid` makes `ed sheeran` standalone).
   - `Ed Sheeran ft. 50 Cent & Eminem` → Ed Sheeran, 50 Cent, Eminem (if the latter two exist
     alone). `Simon & Garfunkel`, `Время и Стекло`, `Earth, Wind & Fire` stay whole.
   - Accepted consequence: `Элджей & FEDUK` stays one entry (not listed under Элджей) unless
     FEDUK has a solo song. "Any piece known" was considered and rejected — it creates junk
     entries like "the Heartbreakers".
3. A song is listed under every credited artist; duplicate credits within one song collapse.

### 1.2 Merge key and display name

- **Key:** NFKC-normalize, lowercase, collapse whitespace, trim, `ё`→`е`.
- **Display name:** most frequent original spelling among songs sharing the key; tie → prefer
  a spelling that is not all-caps; still tied → first seen.

### 1.3 Special entries

- **All keys are namespaced** so specials can never collide with a real artist (e.g. a band
  literally named "Unknown"): real artists `artist:<merge key>`, no artist `special:unknown`,
  compilations `special:compilations:<channel>`.
- No artist (null/empty) → one entry, key `special:unknown`, display name localized
  client-side ("Unknown artist").
- Compilations → one entry per channel, key `special:compilations:<channel>`, display name
  `<channel>` with a localized "(compilations)" suffix client-side.
- `buildSongRecord` (src/songIndex.js) sets an explicit `isCompilation: true` on compilation
  records (false otherwise) — the catalogue keys off this flag, never the `Channel: X` string.
  It is part of the song record, not the probe result, so `src/scanCache.js` is unaffected.

### 1.4 Sections and order

- Section = first character of the display name, uppercased: Latin `A`–`Z` → that letter;
  Cyrillic `А`–`Я` → that letter (`Ё` → `Е`); anything else (digits, symbols) → `#`.
- Section order: `A`–`Z`, then `А`–`Я`, then `#`.
- Within a section: `localeCompare`. Special entries (unknown, then compilations) come last
  in `#`.

### 1.5 Artist song list

Songs sorted by title (`localeCompare`). Duplicate-version collapsing happens client-side with
the same `collapseDuplicatesForDisplay` the main search uses.

## 2. Setting, API, server wiring

### Setting

- `catalogueEnabled` boolean in `src/settings.js` `DEFAULTS` + `VALIDATORS`, **default
  `false`** (admin opt-in, same convention as `showPartyStats` / `showRecommendations`).
- Admin-panel toggle; settable via `config.local.json` `defaultSettings`; included in
  `MODE_SETTINGS_KEYS`.

### Routes (public, not gated server-side — setting only gates frontend rendering, like `/api/stats/party`)

- `GET /api/artists` → `[{ key, name, nameTranslit?, count, section, special? }]`, already in
  section/display order. `nameTranslit` (via `src/transliterate.js`) only when it differs from
  `name`. `special` is `'unknown'` / `'compilations'` for the special entries.
- `GET /api/artists/:key/songs` → full song records for that artist, sorted by title; `404`
  for an unknown key. Client URL-encodes the key.
- Both registered so they can't be shadowed by other routes.

### Wiring

- `SongIndex.setSongs()` calls `buildArtistCatalog` once and stores it; new
  `getArtists()` / `getArtistSongs(key)` back the routes.
- A rescan goes through `setSongs`, so the catalogue refreshes automatically. No live push:
  the client re-fetches `/api/artists` on every open.

## 3. Frontend (`public/index.html`, `public/app.js`, `public/styles.css`, `public/i18n.js`)

### Entry point

- `#catalogue-toggle` icon button in `.header-right`, immediately left of `#settings-toggle`.
- Open-book outline SVG, 19px, `stroke-width="1.7"`, `stroke-linecap="round"` — same visual
  language as the settings icon.
- Hidden when `catalogueEnabled` is off; visibility driven on the `<button>` (not an inline
  `<svg>`'s `hidden`), and no explicit `display` on a class that's also toggled via `hidden`
  (CLAUDE.md rule).

### `#catalogue` full-page overlay

Structured like `#now-playing-fullscreen`: covers the entire viewport including header and tab
bar. Two views swapped in place.

**Artist index view**

- Top bar: "Catalogue" title + close ✕.
- **Pinned search bar** directly beneath, stays put while the list scrolls. Narrows the
  *artist list* by name: case-insensitive substring on `name`, plus `nameTranslit` when
  `russianTransliterationSearch` is on. While non-empty: letter headers and jump strip hide,
  flat list of matches, empty-state line if none. Clearing restores the full index.
- List: plain `<ul>` (no virtualization — ~3,500 simple rows), sticky letter headers, rows =
  artist name (left) + song count (right).
- Jump strip: vertical, right edge, only sections that exist. Tap or drag → `scrollIntoView`
  on that section's header.

**Artist page view**

- Top bar: back arrow (returns to the index preserving scroll position and search text),
  artist name, song count.
- Song rows use the **same row renderer and click handling as main search results** (queue
  button, version picker, details line, thumbnails). The row builder currently inside
  `appendSearchResultsBatch` is extracted into a shared function used by both — no duplicated
  markup. Thumbnails load normally (no `loading="lazy"` / IntersectionObserver — see memory
  note / pinned tests).

**Behavior**

- `/api/artists` fetched fresh on each open; index view state (search text, scroll) resets on
  close.
- Queuing a song shows the normal queue feedback and keeps the catalogue open.
- If `catalogueEnabled` turns off while open, the overlay closes.
- Hardware back button is not intercepted (no history handling exists anywhere in the app).
- Desktop: same overlay, content column capped to a readable max-width and centered, per the
  existing desktop layout section in `styles.css`.

**i18n (en/de/ru):** catalogue title, search placeholder, "Unknown artist", "(compilations)"
suffix, song count (following however existing count strings in `i18n.js` handle plurals), empty state, load error + retry,
"Artist not found", no-library text reuse, aria labels (open, close, back, jump strip).

## 4. Error handling

- `/api/artists` fetch failure → inline error line with a Retry button in the index view.
- `/api/artists/:key/songs` `404` (artist vanished after a rescan) → "Artist not found" in the
  artist view; back re-fetches the index.
- No media library → index shows the same no-library wording the main search uses.

## 5. Testing

Repo convention: `node --test`, no frontend test harness.

- `test/artistCatalog.test.js`: featured split; conditional joiner split (known pieces split;
  `Simon & Garfunkel`, `Время и Стекло` stay whole); case + `ё` merging; display-name choice
  (frequency, non-all-caps tiebreak); unknown and compilation entries with reserved keys /
  `special`; section assignment (Latin, Cyrillic with `Ё`→`Е`, `#`) and section order; songs
  credited under multiple artists; song ordering.
- Server tests: `GET /api/artists` shape/order; `GET /api/artists/:key/songs` with an encoded
  key (Cyrillic + spaces) and `404`; catalogue reflects a `setSongs` rescan.
- `buildSongRecord` sets `isCompilation` true/false correctly.
- Settings: `catalogueEnabled` defaults false, rejects non-booleans.
- Manual: Playwright (from its cache) against a test server on a fixture library — never
  `npm start` / `launch.bat`. Verify: header button shows/hides with the setting, index
  renders with sections, jump strip, pinned search (incl. transliteration), artist page,
  queuing from it, close-on-disable.

## 6. Docs

- CLAUDE.md architecture list: add a "Catalogue" entry (module, routes, setting); update the
  "Next up" item once shipped.
- `docs/feedback.md`: no matching item as of 2026-09-17 — nothing to mark.
