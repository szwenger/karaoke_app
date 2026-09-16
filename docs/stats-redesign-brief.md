# Stats View Redesign Brief

Handoff brief for redesigning the karaoke app's Stats view. Current state: functional,
data is correct, but purely a stack of `label — value` list rows with no visual
hierarchy. Goal: make it feel like a stats screen worth looking at, not a settings sheet
that happens to show numbers.

## What this app is

Self-hosted karaoke party system. One host machine runs the server + plays video on a
TV/projector; guests join over local WiFi on their phones and use a mobile-first webapp
to search songs and queue up (FIFO). No app install, no accounts — just a PWA in the
phone browser. Visual language should read as "party app on a phone," not "admin
dashboard."

## Where the Stats view lives today

- Entry point: a row in the guest settings sheet, labelled "Stats" (`public/index.html`
  `#stats-row`), only shown at all if an admin has turned on stats logging + at least one
  of the two panels below.
- Opens `#stats-modal`: on mobile a bottom sheet (matches every other settings panel in
  the app), on desktop a centered ~480px dialog.
- Two independent sections inside it, each independently admin-toggleable:
  - **Personal Stats** — this device's own play history.
  - **Party Stats** — aggregate across everyone at the party.
- Rendering code: `public/app.js`, search for `statsRowHtml` / `statsGroupHtml` /
  `statsSongListHtml` / `loadPartyStats` / `loadPersonalStats` (~line 2446 onward).
- Data comes from `GET /api/stats/party` and `GET /api/stats/personal?deviceId=...`
  (`src/server.js`, `src/statsLog.js`), reading an append-only play-history log. Nobody
  needs to touch the backend for this redesign — the data shape below is fixed as-is
  unless you specifically flag a new field you want computed.

## The actual problem: it's just `<ul><li>` rows

Every single stat — a hero number like total plays, a "most active day," and a top-5
song list — is rendered as the exact same `<li><span>label</span><span>value</span></li>`
row, visually identical to a row of admin toggle settings, just grouped under small
uppercase "eyebrow" section headers (Overview / Activity / Top Songs). There is no:

- Differentiation between a big headline number and a minor detail.
- Chart, sparkline, bar, or any graphical representation — everything is text.
- Icon or color coding per stat type.
- Sense of "this is the fun screen," it looks exactly like the admin config sheet.

That sameness is the entire complaint — "too listy."

## Full data available

### Party Stats (`GET /api/stats/party`)

| Field | Shape | Meaning |
|---|---|---|
| `totalPlaysAllTime` | number | Total songs ever played |
| `uniqueDevices` | number | Distinct singers/devices seen |
| `mostActiveDay` | `{ date, count }` \| null | Single busiest calendar day |
| `busiestHour` | `{ hour, count }` \| null | Hour-of-day (0–23) with most plays, aggregated across all days |
| `avgSongsPerSession` | number | Mean songs per "session" (a session = a burst of plays close together in time) |
| `longestSession` | number | Longest session, in songs |
| `topSongsWeek` / `topSongsMonth` / `topSongsYear` | `{ title, artist, count }[]` | Top songs in each rolling window |

Currently zero data (`totalPlaysAllTime === 0`) renders one empty-state row.

### Personal Stats (`GET /api/stats/personal?deviceId=`)

| Field | Shape | Meaning |
|---|---|---|
| `totalSongs` | number | Songs this device has sung |
| `totalSeconds` | number | Total singing time (formatted client-side as duration) |
| `mostSungSong` | `{ title, count }` \| null | This device's most-repeated song |
| `firstSungAt` | ISO timestamp \| null | First-ever play from this device |
| `biggestNight` | `{ date, count }` \| null | This device's busiest single day |
| `topArtists` | `{ artist }[]` | List of artists sung (currently just joined into a comma string) |

Currently zero data (`totalSongs === 0`) renders one empty-state row.

Scoped per-device via a locally-stored anonymous `deviceId` — no login, no name tied to
it unless the guest set a display name/avatar elsewhere in the app (out of scope here).

## Design system to stay consistent with

Pulled from `public/styles.css`. The rest of the app should be treated as reference —
don't invent a new visual language just for this screen.

- **Palette** (CSS custom properties, full light + dark variants already defined):
  `--bg` (warm cream `#f4f0e9` / dark `#16140f`), `--surface` (card bg), `--surface-2`
  (secondary/inset bg), `--text`, `--text-dim` (secondary text), `--accent` (purple
  `#6b4fd0` / dark-mode lavender `#a894ff`), `--accent-2` (warm orange `#d98a2b` / dark
  `#e8a94f`). Redesign should use these tokens, not hardcoded colors, so it stays correct
  in both themes automatically.
- **Type**: `Unbounded` (display/heading font, used for big numbers/titles elsewhere in
  the app), `Manrope` (body text), `Space Mono` (used for numeric/monospace values e.g.
  countdowns and codes — worth considering for the hero stat numbers).
- **Shape language**: soft rounded corners everywhere (`--radius-sheet` etc.), soft
  inset/drop shadows, no hard edges or dense borders.
- **Container**: the modal itself (`.settings-sheet` bottom sheet on mobile, centered
  ~480px dialog on desktop) is reusable as-is — this brief is about what's *inside* it,
  not the sheet/dialog shell, though a design could reasonably propose the container grow
  taller / go full-screen on mobile if the new content wants more room.
- Existing precedent for a livelier, non-listy treatment elsewhere in the app: the
  now-playing bar and avatar picker use bigger illustrative/iconic treatments rather than
  plain rows — worth a look for tone reference.

## Constraints

- **Mobile-first, phone-width primary target** (~360–430px wide content area). Desktop
  is a secondary, wider-dialog case — design mobile first.
- **No build step / no new dependencies.** Frontend is vanilla JS + hand-written CSS, no
  bundler, no charting library currently installed. If the design calls for a chart,
  favor something implementable with plain SVG/CSS (bars, simple sparkline) over pulling
  in a charting dependency — flag it if you think a real chart lib is worth the
  exception, don't just assume it in the mockup.
- **i18n**: every string must go through the existing `data-i18n` translation system
  (en/de/ru). Don't design copy that only works in English (e.g. avoid designs that
  depend on a specific string length or grammatical structure).
- **Two independent sections stay independent.** Personal and Party sections are shown
  separately based on two separate admin toggles — a guest may see only one, or both.
  Design each section so it stands alone (not, e.g., a layout that only makes sense with
  both present).
- **Empty states matter.** A fresh party has zero data — the empty state is not an edge
  case, it's a common first-open case. Needs its own considered treatment, not just "0"
  everywhere.
- **Theme**: must work in both light and dark automatically via the CSS variables above,
  no separate dark-mode-specific asset work.
- **This is a read-only view.** No interactivity beyond opening/closing and whatever the
  design adds (e.g. tab switching between Personal/Party, if that's proposed instead of
  stacking both).

## What I'm asking for

A visual redesign of the *contents* of the Stats sheet (both Personal and Party
sections) that replaces the flat label/value list with real hierarchy — e.g. a couple of
hero stat tiles for the headline numbers, some lightweight chart/bar treatment for
things like the top-songs lists or activity-by-hour, icons per stat, etc. Open to
restructuring information grouping (e.g. tabs instead of stacked sections) if it serves
the goal, as long as the constraints above hold.

Deliverable: mockup(s) for both the empty state and populated state, mobile primary,
desktop secondary. Implementation (translating the mockup into the actual HTML/CSS/JS)
will happen separately after the design is settled.
