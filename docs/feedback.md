# Product Feedback

## Overall assessment

The core product concept is strong and coherent: a self-hosted karaoke system where the host machine handles the server, playback, and TV display while guests use their phones to search and queue songs. The existing separation between host, TV, and guest experiences is a good foundation.

The biggest opportunity is not adding lots of features. It is making the existing experience feel effortless and robust enough for a chaotic real-world party.

The current product is best described as a technically capable networked karaoke player. The goal should be to turn it into a party-aware karaoke system.

---

## 1. High-priority UX improvements

### 1.1 Give guests a session identity

The queue currently consists primarily of songs. Introduce a lightweight guest identity:

- Guest enters a nickname on first join.
- Optionally chooses an avatar/color.
- Identity persists for the duration of the party session.
- Queue entries become `Simon — Mr. Brightside` rather than just `Mr. Brightside`.

This enables much better TV presentation and naturally supports permissions such as "remove my own song".

No real account system is required.

> **Partially implemented (2026-09-13):** the queue UI now shows `addedBy`/`avatar` next
> to each queue item (`src/settings.js`'s `singerIdentityDisplay` — `'off'` default,
> `'name'`/`'avatar'`/`'both'` when an admin turns it on), sourced from the account
> picker (`public/app.js`'s `loadAccountProfile()`, see section 1.6) now actually wired
> into `POST /api/queue`. Default is `'off'` specifically so an existing deployment's
> queue looks unchanged until an admin opts in — see the section 6 note below on why.
> Still missing from the original ask: no first-join nickname prompt (the account picker
> is opt-in via the settings sheet, not a forced first-run step), and no
> "remove my own song" permission built on top of it yet.

> **Both remaining pieces implemented (2026-09-14):** `settings.requireSingerIdentity`
> (default off, config- and admin-settings-toggleable) forces the account modal on first
> join — it won't close until a name is saved, and `queueSong()` (`public/app.js`)
> refuses to add a song until one exists, so this is now a real "must have a name to
> queue" mode when an admin turns it on. `settings.allowRemoveOwnSong` (default off, same
> toggle shape) lets a guest remove a queue item whose `deviceId` matches their own,
> bypassing `restrictQueueControlsToAdmin` — `DELETE /api/queue/:id` checks it
> server-side via the new `Queue.get(id)`.
>
> **Known gap, left as a deliberate scope cut, not an oversight:** `requireSingerIdentity`
> is enforced client-side only — `POST /api/queue` itself doesn't check for a name. This
> matches every other "party rule" setting in this app (no real auth boundary exists at
> all, see CLAUDE.md's Admin auth entry), but it does mean a guest hitting the API
> directly (not through the webapp UI) can still queue anonymously even with the setting
> on. Worth a server-side check too if this ever needs to be a hard requirement rather
> than a UI nudge — not done now since it wasn't asked for and this app has never
> enforced anything else at the API layer either.

### 1.2 Add queue fairness

A shared FIFO queue can easily be dominated by one enthusiastic guest.

Consider queue modes:

- FIFO
- Round-robin by singer
- Maximum N queued songs per singer
- One active song per singer

Round-robin should probably be the default once singer identities exist.

The goal is to prevent "whoever taps fastest controls the night".

> **Round-robin mode implemented (2026-09-19):** `settings.queueOrderMode`
> (`'fifo'` default / `'round-robin'`, admin-panel select next to "Admin-only
> queue controls") changes only where a *newly added* song is inserted
> (`Queue#add` in `src/queue.js`) — grouped by the hidden per-device
> `deviceId`, not the self-reported `addedBy` name, so it works even when
> `singerIdentityDisplay` is off. Explicit design goal: manual admin
> drag-reorder (`Queue#reorder`, `POST /api/queue/reorder`) is completely
> untouched by this — round-robin only decides where new items land, never
> re-sorts existing ones, so an admin's manual order is never fought or
> overridden. Still open from the original ask: "max N queued songs per
> singer" and "one active song per singer" caps are not implemented.

### 1.3 Show queue position and ETA

Guests should be able to see:

- Their position in the queue.
- Approximate time until their song.
- Number of songs ahead of them.

Example:

> You're #4 in the queue  
> Approximately 12 minutes until your turn.

This can be based on known media durations and does not need to be perfectly accurate.

> **Implemented**, gated by `settings.showQueueEta` (default `false`, admin opt-in — same
> shape as `singerIdentityDisplay`). See `updateQueueEtaUi()`/`computeMyQueueStatus()` in
> `public/app.js`.

### 1.4 Make adding songs instantaneous

Search results should support immediate tap-to-add:

```text
Wonderwall
Oasis                         [+]

Wonder
Shawn Mendes                  [+]
```

After tapping:

> ✓ Added to queue

with a short undo action.

Avoid unnecessary confirmation screens.

> **Adjacent fix (2026-09-20), from live-party feedback:** the search input had no way to
> clear it besides deleting every character by hand. Added an X/clear button
> (`#search-clear`, `public/app.js`) that appears once there's text, clears the field, and
> refocuses it.

### 1.5 Chrome for iOS shows a generic icon on "Add to Home Screen," unlike Safari

> **Confirmed by the project owner, not just a reviewer guess:** saving the app via Safari on
> iPhone gives the real app icon; saving via Chrome on the same phone gives a generic "K"
> letter-avatar icon instead. (2026-09-10)
>
> Root cause (researched, not confirmed on a real device — see `CLAUDE.md`'s Installable PWA
> entry for the full writeup): Chrome for iOS has its own separate "Add to Home Screen"
> feature, distinct from Safari's, and its icon path most likely requires a secure context
> (HTTPS or `localhost`) the same way Chrome's installable-web-app criteria does everywhere
> else — this app is deliberately plain HTTP on a LAN hotspot with no TLS, which Safari's
> older, simpler bookmark-icon behavior doesn't require but Chrome's manifest-driven one does.
> There's no icon file that fixes this from Chrome's side without adding HTTPS, which trades
> away this app's easy no-cert-warnings LAN setup — not a trade worth making by default.
>
> Two real mitigations shipped anyway: explicit larger favicon sizes in `index.html` (in case
> a non-installable bookmark/shortcut icon path picks from regular favicons rather than
> `apple-touch-icon`/manifest, and was only ever offered a bare 32px one), and the install
> banner now tells a detected non-Safari iOS browser (Chrome/Firefox/Edge — all WebKit
> wrappers) to open the page in Safari specifically for the correct icon, rather than showing
> generic install instructions. If HTTPS-on-LAN is ever revisited for another reason, confirm
> whether that alone finally closes this gap.

### 1.6 Redesign the app shell: settings menu, account placeholder, and an organic visual language

> Requested by the project owner (2026-09-11): make the guest webapp feel more like a native
> app, starting with its top-level chrome, ahead of a full visual redesign.
>
> **Implemented (2026-09-12)**, from a Claude Design canvas exploring two directions — the
> project owner picked "Warm Room." See `CLAUDE.md`'s Frontend section and `plan.md`'s dated
> Interim section for the full write-up. All four bullets below shipped: settings moved into
> a bottom sheet opened from the header, an account/avatar placeholder sits at the header's
> far right, and the whole guest webapp was re-skinned to the new organic visual language.

- **Move admin settings out of the page body.** They currently live inline in the Queue tab
  as the `.admin-settings` block (`public/index.html`/`styles.css`) — nine checkboxes/a
  `<select>`/a slider, shown only via `.admin-only` once `state.isAdmin` is true. Move all of
  it into a dedicated settings menu/panel instead of leaving it embedded in a content tab.
- **Settings entry point goes in the header, top-right.** The header (`.app-header
  .header-right`) currently holds, left to right: language `<select>`, theme toggle
  (`#theme-toggle`), QR/join button (`#qr-toggle`), Admin unlock button (`#admin-toggle`),
  connection-status dot (`#connection-dot`). A settings button (opening the moved admin
  panel above) replaces/joins this cluster at the top-right.
- **Add a placeholder "Account" affordance at the very right edge of the header** — the
  rightmost element, past everything else. For now this is just a UI surface: an avatar
  picker where a display name and avatar can be set, with no backing account system (this
  app has no accounts beyond the existing 4-digit admin PIN, and that stays out of scope —
  see CLAUDE.md's "Explicitly out of scope"). Persist locally per-viewer for now, same as the
  theme/language pickers (`localStorage`, see CLAUDE.md's i18n entry). It doesn't need to be
  wired into anything yet, but a natural future consumer is guest queue attribution (see 1.1
  above, "Give guests a session identity") — this placeholder should be built so that hookup
  is easy later, not necessarily built now. `assets/avatars/` already holds eight candidate
  flat-vector avatar icons plus `avatar_style_guide.md` (a prompt template for generating more
  in the same style) from an earlier session, committed for exactly this kind of feature but
  not wired into anything — reuse those as the avatar picker's choices rather than sourcing a
  new set, unless the Claude Design output below calls for a different style.
- **Paired with a broader "more organic" visual redesign**, explored separately (outside this
  codebase, via Claude Design) before implementation — see `plan.md`'s dated Interim section
  for the design-handoff prompt this produced. Don't improvise new visual styling for the
  settings menu/account placeholder ahead of that design coming back; the structural/IA
  changes above (what moves where) can proceed independently of the final look.

### 1.7 Settings sheet: cramped intermission-slider spacing, regressed by the Warm Room redesign

> **High priority, from the project owner (2026-09-12):** the intermission slider now looks
> "way too cramped underneath the slider itself."

**Fixed (2026-09-12).** Confirmed root cause, more precisely than the original guess above:
the base `.control-row:last-of-type { margin-bottom: 0 }` rule (`public/styles.css`) has the
*same* specificity as `.settings-group .control-row`'s own `0.3rem` override and comes later
in the file, so it wins the cascade whenever a `.control-row` happens to be the last child of
a `.settings-group` — true today for the intermission slider specifically, since it's the
last control in the admin-only "Party rules" group. That collapsed its margin-bottom to
`0`, leaving only the settings-group's own `0.25rem` bottom padding for the thumb's
`box-shadow` to clear before the group's rounded background edge. Fixed with a
`.settings-group .control-row:last-of-type` rule (3 selectors, so it always wins regardless
of source order) restoring `0.6rem` of clearance. Doesn't touch any other row's spacing.

### 1.8 Settings sheet: the drag-handle line doesn't actually support swipe-to-close

> **High priority, from the project owner (2026-09-12):** on iPhone, the pill-shaped line at
> the top of the settings sheet (and the account sheet, which shares the same markup) looks
> exactly like a native bottom-sheet drag handle — but swiping down on it does nothing. The
> requested fix is to make that gesture actually close the sheet.

**Fixed (2026-09-12).** Confirmed root cause: `.settings-sheet-handle` (`public/index.html`,
`public/styles.css`) was purely decorative — a plain styled `<div>` with no touch/pointer
event handling anywhere in `public/app.js`. Added a shared `initSheetSwipeToClose(panel,
closeFn)` helper (`app.js`), wired to both the settings sheet and the account sheet (they
share the same handle markup): tracks `touchstart`/`touchmove`/`touchend` on the handle,
translates the actual `.settings-sheet` panel with the finger via `transform: translateY`
during the drag (matching the native pattern it was already visually imitating), and either
closes the sheet past a 90px threshold on release or snaps back with a short transition.
`touch-action: none` on the handle stops the browser from also treating the drag as a page
scroll, and a `::before` pseudo-element enlarges the real touch target well past the visible
4px-tall pill without affecting layout (absolutely positioned, out of flow).

### 1.9 Settings sheet closes to the home screen after an admin PIN unlock, instead of staying open

> **High priority, from the project owner (2026-09-12):** entering the admin PIN from inside
> the settings sheet "throws you back onto the home screen" — after unlocking, the settings
> sheet should still be open (now showing the admin-only "Party rules" section), not closed.

**Fixed (2026-09-12).** Confirmed root cause, `initAdmin()` in `public/app.js`: the admin
pill's click handler calls `closeSettingsSheet()` unconditionally before opening the PIN
modal (`admin-modal`) on top of it, and `submitPin()`'s success path only closed the PIN
modal — it never reopened the settings sheet afterward, so a successful unlock left both
modals closed and the user back at the main tab view. Fixed via the second of the two
options above (reopen after success, rather than keeping it open underneath the PIN modal —
stacking two `.modal-overlay`s would need real z-index/DOM-order work since every modal in
this app currently shares the same layer): `submitPin()` now calls `openSettingsSheet()`
right after a successful login, so the admin lands back in the sheet (now showing the
admin-only "Party rules" section) instead of the home screen. The logout branch is
untouched — it still just closes the sheet, same as before.

> **Logout branch fixed too (2026-09-14).** The admin pill was reworked (real request, not a
> tracked item originally): fixed text (`"Admin"`) with a lock/unlock icon showing state
> instead of the old `textContent` swap to `"Admin ✓ (tap to log out)"`, and logging out now
> goes through the existing `confirmDialog()` (same "are you sure?" used for mode switches /
> turning off stats logging) instead of logging out on a single tap. First pass wrongly
> carried over `closeSettingsSheet()` into the logout branch too, recreating this exact bug
> for logout; fixed by leaving the sheet open and letting `#confirm-modal` stack on top of it
> (it already has a higher z-index for exactly this, see `docs/frontend-notes.md`) — same
> "stay in the sheet" outcome as the login fix above, without a close/reopen round-trip.

### 1.10 Automatic admin mode for the host machine — not implemented yet

> **High priority, from the project owner (2026-09-12):** asked whether the host laptop's own
> control-center browser tab already opens pre-authenticated as admin.

**Fixed (2026-09-12).** Confirmed prior to the fix: not implemented — nothing in `src/` or
`public/app.js` granted `state.isAdmin` without a real PIN submission. This is the same ask
already tracked as `docs/feedback.md` section 6.1 ("Persist admin state per device") — see
that entry for the original request (the host's own tab specifically should need no PIN
step, since that machine running the server is inherently trusted).

Implemented via a new `AdminAuth` constructor option, `trustLoopback` (`src/auth.js`,
default `false`): when enabled, `middleware()` admits any request whose `req.socket.
remoteAddress` is a loopback address (`127.0.0.1`, `::1`, or the IPv4-mapped `::ffff:
127.0.0.1` form) with no token check at all — a request over loopback can only originate
from a process already running on the host machine itself, which is exactly the trust
boundary this ask described. Only `main()` in `src/server.js` turns this on
(`new AdminAuth(undefined, { trustLoopback: true })`) for a real boot; every test in this
repo constructs its own `AdminAuth` directly (same "bypasses `main()`" convention as never
calling `startMpv()` from a test, see CLAUDE.md's mpv-process entry) and keeps the strict
default — otherwise every test request would silently become "admin", since test requests
are themselves made over loopback (`baseUrl` is `http://localhost:<port>`).

On the frontend, `checkAdminSession()` (`public/app.js`) used to skip calling
`GET /api/admin/session` entirely when there was no stored token, on the reasoning that it
would just 401 — that shortcut would have hidden this feature from the one device meant to
use it, since the host tab never has a stored token either. It now always makes the request;
a guest phone with no token just gets one harmless extra 401 at page load, same cost as
before for everyone else. `docs/feedback.md` 6.1 is superseded by this fix.

---

## 2. Improve the TV experience

The TV should be treated as a dedicated shared party surface, not simply a video output.

### 2.1 Upgrade the idle screen into a party lobby

Instead of only showing a QR code, consider:

```text
KARAOKE NIGHT

Scan to join the party
[ QR CODE ]

7 singers connected

Queue is empty
Pick something!
```

### 2.2 Make the TV queue socially meaningful

While a song is playing:

```text
NOW SINGING
Simon
Mr. Brightside
The Killers

UP NEXT

Katja       Du hast
Alex        Wonderwall
Simon        Barbie Girl

Scan to add another song
```

The TV becomes a shared dashboard.

### 2.3 Add a clear "Now singing" state

When a song starts, show the singer prominently for a few seconds.

This is especially valuable if the system later supports multiple singers, duets, or other performer metadata.

### 2.4 Keep the intermission screen and the empty-queue idle screen visually consistent

> **Item for later, flagged by the project owner:** once an intermission (a deliberate
> pause between two songs, see `CLAUDE.md`'s Playback orchestrator entry) exists as a
> distinct concept from "the queue is genuinely empty," make sure the two don't visually
> drift apart over time.
>
> Current status: they're the same screen today, by construction, not by a separate effort
> to keep them in sync — the intermission literally reuses the idle screen's existing
> background/overlay mechanism (`PlaybackOrchestrator#refreshIdleScreen()` and the
> `idleOverlayTemplates.js` templates), just triggered on a different condition. Worth
> re-checking this note if that ever changes — e.g. if the intermission screen later gets
> its own distinct framing (a "thanks for singing X!" moment, say) instead of just showing
> "up next" like the empty-queue state does. (2026-09-09)

> **Real bug found at the project owner's first live party with 3 singers, fixed
> (2026-09-20):** the idle/"up next" overlay would sometimes stay on screen through an
> entire song instead of clearing when playback started. Root cause: `#renderOverlay()`
> is async (a headless-Chromium render), and a render already in flight when a song
> started could finish *after* the start-of-playback `clear()` call, redrawing the stale
> overlay back over the now-playing video with nothing left to clear it again. Fixed with
> a generation counter (`#overlayGeneration` in `src/playbackOrchestrator.js`) — every
> idle→playing and playing→idle transition bumps it, and a render that finishes against a
> stale generation self-clears instead of drawing. Covered by a regression test that
> reproduces the exact race (`test/playbackOrchestrator.test.js`).
>
> **Update (2026-09-10):** asked to review the shared screen's actual visual quality (not
> the consistency question above — this was already true) — a real composited screenshot
> found the overlay's song title genuinely overlapping the baked "Join WiFi" caption text,
> in a mismatched font, and the overlay's own text rendering visibly softer than the baked
> text next to it. All three fixed together: text unified into one renderer (the overlay)
> in one font family, the QR block and the "up next" panel given clearly separated screen
> regions via a single shared layout function instead of two hand-tuned pixel guesses, and
> the overlay now renders at 2x supersampling before compositing. See `CLAUDE.md`'s
> idle-screen entry ("Unified text rendering" / "Supersampled rendering") for the full
> before/after and mechanism. The consistency question this section was originally about
> remains true and unaffected by this pass.
>
> **Second update, same day (2026-09-10):** further real feedback — "resizing the player
> misalignes the texts and the qr codes" and "the qr codes still look really generic, make
> them more modern but still minimalistic." Both fixed: the overlay now re-renders whenever
> mpv's real window/OSD size changes (previously the pushed overlay bitmap was a one-shot
> value that never rescaled the way the background video does, confirmed by reproducing a
> live resize against real mpv), and each QR now sits on a soft rounded off-white card with
> its own modules recolored to a near-black tone instead of a bare stark-white square. See
> `CLAUDE.md`'s idle-screen entry ("Resize-safe overlay" / "Modern, minimalist QR
> presentation") for the mechanism and verification.

### 2.4.2 Reposition/space out the idle-screen QR codes — hard to scan

> **High priority, from the project owner (2026-09-14):** with both the app and WiFi QR
> codes showing (the dual-QR stacked layout, see `computeQrLayout()` in
> `src/idleScreen.js`), scanning is difficult because the two codes sit too close
> together — a phone camera framing one code often catches the other in the same shot.
> Not implemented yet — needs `QR_GAP_DUAL` (currently 40px between cards) increased
> and/or the two cards laid out with clearer separation (e.g. side-by-side instead of
> stacked, or each with its own more isolated region), verified against a real phone
> camera/scanner, not just measured in pixels.

> **Implemented:** `computeQrLayout()` (`src/idleScreen.js`) no longer stacks the two
> cards close together at all — the app QR now sits at the bottom-left corner
> (`QR_SIDE_MARGIN`) and the WiFi QR at the bottom-right (`WIDTH - QR_SIDE_MARGIN -
> ...`), opposite corners of the screen instead of a vertical stack. `QR_GAP_DUAL` is
> gone from the code entirely — there's no shared edge between the two cards left to
> space out. Not re-verified against a real phone camera per the original ask; worth
> a real scan test before calling the "hard to scan" complaint fully closed.

### 2.4.3 Show a small join-QR during actual playback, not just idle/intermission

> **Requested by the project owner from live-party feedback (2026-09-20):** the join QR
> only ever showed on the idle/intermission screen — while a song was actually playing,
> a guest had no way to see it and join. Asked for a small corner QR shown during
> playback too, redesigned (no caption line, a join icon centered in the app QR).

> **Implemented (2026-09-20):** `settings.showJoinQrDuringPlayback` (default `false`,
> admin opt-in — this sits directly over the video, so off-by-default matches every
> other guest-facing toggle). When on, `renderPlaybackJoinQrHtml()`
> (`src/idleOverlayTemplates.js`) draws a small bottom-corner card with the join QR and a
> centered circular join-icon badge, no caption text, reusing the idle screen's overlay
> compositing path. Only the app-join QR, not the WiFi QR — the WiFi credentials aren't
> needed again once already connected.

> **Bug found and fixed (2026-09-20):** the setting was fully implemented and tested
> server-side, but never actually wired into the admin settings UI — no checkbox existed
> in `index.html`, so there was no way to turn it on except hand-editing `data/settings.json`.
> Reported as "I can't find a setting for that and there are no QR codes on songs playing" —
> correct, it was completely unreachable as shipped. Added the missing checkbox under
> Settings -> Idle Screen (`public/index.html`/`app.js`/`i18n.js`, all 3 languages).

> **Bug found and fixed (2026-09-20):** live feedback — the corner badge was positioned
> correctly but didn't actually scan, and separately drifted to the wrong spot if the mpv
> window was moved/resized mid-song. Two distinct root causes, both in
> `src/idleOverlayTemplates.js`/`src/playbackOrchestrator.js`:
> - `renderQrSvg()` hand-built the badge's SVG straight from the raw QR module matrix with
>   **zero quiet zone** baked in — it only had the card's own CSS padding to look like one,
>   under the spec's 4-module minimum. Not the center logo (already within its
>   error-correction budget) — fixed by baking a real 4-module margin into the SVG's own
>   viewBox, matching how the known-working idle-screen QR gets its margin from the
>   `qrcode` library's own `margin` option. Also shrank the logo badge (0.34 → 0.26 of the
>   card) as extra headroom.
> - `PlaybackOrchestrator#onMpvEvent`'s `osd-dimensions` handler unconditionally skipped
>   rescheduling a render while `nowPlaying` — a leftover guard from before this feature
>   existed, assuming there was nothing to redraw during playback. Once the corner QR
>   existed, that was wrong: a resize/move mid-song left its `overlay-add` stuck at
>   whatever `dw/dh` it was pushed with at song start. Fixed by always rescheduling on
>   `osd-dimensions` change; `#renderOverlay()` itself already decides what (if anything)
>   belongs on screen for either state.
>
> Also swapped/added corners and a WiFi badge (2026-09-20 follow-up request): the join QR
> now sits bottom-left and a second WiFi-join badge (wifi-symbol icon, only rendered when
> `qrInfo.hasWifiQr`/`ssid`/`password` are all known) sits bottom-right — the same corners
> `computeQrLayout()` uses for the idle screen's own dual-QR layout, so returning to idle
> doesn't jump either code to a different corner. Required threading `config.wifiPassword`
> into `qrInfo` (`src/server.js`) — previously only `ssid` reached the playback overlay,
> since the idle screen's own WiFi QR is baked into video ahead of time and never needed it
> at render time the way this live-rendered badge does.

> **Bug found and fixed (2026-09-20, second round):** the join badge *still* didn't scan
> after the quiet-zone fix above — the WiFi badge (same card/badge code, different payload)
> scanned fine, which is what had made "the center logo" look ruled out the first time
> around. It wasn't: real QR error-correction isn't distributed evenly across a code, so
> "should be within H's ~30% budget" by area math doesn't prove a given mask pattern
> actually tolerates a given center occlusion — the join URL's specific module layout just
> happened to be more sensitive to it than the WiFi payload's. Verified for real this time
> with an actual headless-Chromium screenshot fed into a real QR decoder (`jsqr`, added as a
> devDependency) instead of reasoning about area alone — confirmed the 0.26 badge reliably
> **failed** to decode, swept badge sizes down to find where it started reliably passing
> (0.22), and landed on 0.20 for headroom. Also shrank the card's own CSS padding
> (14px → 9px, `CORNER_QR_PADDING`) to reduce the white border around the code, per the
> same round of feedback ("the white borders are quite large"). See
> `test/idleOverlayTemplates.test.js`'s new real-decode round-trip test — the
> viewBox-size-only test from the first round wouldn't have caught this.
>
> Also fixed (same round): the corner badge **stretched non-uniformly** (no longer square)
> in mpv fullscreen on a non-16:9 display (reported on a Surface Laptop 4's 3:2 panel; fine
> in a 1920x1080 window). Root cause: `overlay-add` (`src/idleOverlay.js`) stretches this
> overlay's fixed 1920x1080 render to fill mpv's actual window pixel size — a uniform design
> canvas but a *non-uniform* stretch whenever the window itself isn't 16:9. (The idle
> screen's own baked QR doesn't have this problem — it's part of the pre-rendered
> background video, a completely different, aspect-preserving mpv video-scaling pipeline.)
> Fixed by threading the real `osd-dimensions` through to `renderPlaybackJoinQrHtml()`
> (`playbackOrchestrator.js` now fetches it before building the html, instead of leaving it
> to `idleOverlay.js`'s own later re-fetch) and counter-scaling just the two QR cards
> (`transform:scaleX()`, anchored to each card's own corner) so they land square on screen
> regardless of the window's real aspect ratio — narrower in scope than fixing the overlay's
> general non-uniform stretch, since nothing else on it was reported as visibly distorted.
>
> **Implemented (2026-09-20, third round):** border still reported as "quite large" — shrank
> `CORNER_QR_PADDING` further (9px → 4px), leaving the SVG's own spec-required quiet zone
> (`marginModules`) untouched since that one is load-bearing for real-world scannability, not
> just cosmetic. Re-verified against the same real Playwright+jsQR decode round-trip test.

### 2.4.1 Bigger QR code on the intermission screen specifically

> **Item for later, from the project owner:** once the intermission screen (see 2.4 above)
> can carry its own distinct framing rather than being pixel-identical to the empty-queue
> idle screen, consider making its QR code larger/more prominent than the current shared
> size — the idea being that during an intermission there's a captive, already-engaged
> audience with a concrete reason to look at the screen (a song just ended), unlike the
> ambient empty-queue state. Not implemented — recorded during the 2026-09-10 visual-quality
> pass above, which touched QR sizing/positioning (see `computeQrLayout()` in
> `src/idleScreen.js`) but deliberately kept a single shared layout for both screens rather
> than introducing a size that varies by trigger. (2026-09-10)

---

## 3. Improve playback controls

### 3.1 Distinguish actions

There are three different concepts:

- Add to queue
- Play next
- Play now

Guests should normally only see "Add to queue".

Admins can additionally get:

- Play next
- Play now

"Play now" should require confirmation because it can interrupt the current singer.

### 3.2 Make skip extremely accessible

The admin interface should have an obvious emergency action:

> SKIP SONG

Potentially distinguish:

- Skip
- Skip & remove

Avoid making the host navigate through settings during playback.

### 3.3 Consider a performer/singing mode

When a guest's song starts, their phone could transition into:

```text
YOUR TURN

Mr. Brightside
The Killers

03:42

Next:
Katja — Du hast
```

Even without lyrics, this provides a useful personal state.

---

## 4. Improve discovery

### 4.1 Add favorites

Guests should be able to favorite songs for quick access.

> **Implemented (2026-09-20), gated by `settings.favoritesEnabled` (default off, admin
> opt-in):** global, no-accounts favorites (`src/favorites.js`, `data/favorites.json`),
> open to every guest like the rest of the search/queue surface. Desktop shows a star on
> every song row (search results, browse, recommendations, catalogue — one shared change in
> `songItemHtml`) that toggles instantly; mobile has no per-row star (no room), instead a
> ~500ms long-press on a row opens an "Add/Remove favorites?" confirm modal (new
> `attachLongPressFavorite()`, first long-press gesture in this codebase). The now-playing
> bar gets a 3rd star button to the left of play/pause, kept independent of
> `restrictPlaybackControlsToAdmin` since favoriting isn't a playback control. No dedicated
> favorites page — per project-owner follow-up, reuses the existing Browse-tab sort dropdown
> instead: a 4th "Favorites only" option filters to favorited songs, most-recently-favorited
> first (`sortSongs()` in `src/server.js`).

### 4.2 Add recently played

Useful for finding songs that were just performed.

### 4.3 Add "Popular tonight"

Track session-level popularity:

```text
🔥 Popular tonight

Mr. Brightside
Du hast
Wonderwall
Barbie Girl
```

This can make the system easier to use without requiring users to know exactly what they want.

> **Implemented (found on doc audit, 2026-09-14):** `GET /api/songs/recommendations`
> (`src/server.js`) returns a `hot` list — top plays by `StatsLog`, last 7 days — resolved
> back against the live `SongIndex`, gated by `settings.showRecommendations` (default
> `false`, admin opt-in). Shown in the search tab's empty state alongside `bestOfAllTime`/
> `random` (see 4.4 below) rather than as a separate "Popular tonight" surface, but
> functionally the same ask. See CLAUDE.md's Stats & recommendations entry.

> **Bug fixed (2026-09-20), from live-party feedback:** stats were being tracked
> correctly server-side, but the recommendations panel only ever fetched them once —
> whichever song was hot/recent at the moment a guest first opened the empty search
> state stayed frozen there for the rest of the party, since nothing re-fetched it as
> new plays came in. `public/app.js` now calls `refreshRecommendationsIfVisible()` off
> the WS `nowPlaying` handler whenever the now-playing song changes, so the panel
> reflects live play counts without a manual reload.

> **Second bug fixed (2026-09-20), still not updating after a real 2h party:** the
> previous fix was correct but incomplete — `hot` ranked by a flat 7-day play count with
> no recency weighting, so a whole party where every song was sung once could never
> outrank songs repeated earlier in the week; verified against the actual
> `data/stats-log.jsonl` from the reported session (37 plays logged correctly, all with
> count 1, while the top of the unweighted ranking was dominated by count-2/3/4 songs from
> days earlier). `StatsLog#getTopSongs()` gained a `weighted` option (recency-decayed
> score, 24h half-life, only used for `hot` — `bestOfAllTime` stays a pure count on
> purpose) so a single song from tonight can outrank several repeats from three nights ago,
> while same-session repeats still barely decay relative to each other.

### 4.4 Consider a random/surprise mode

A "Surprise me" action could pick a random suitable song from the library.

> **Implemented (found on doc audit, 2026-09-14):** the same `GET /api/songs/recommendations`
> response's `random` list (`pickRandomSongs()`) does this — a few uniformly random picks
> from the whole library, shown whenever the library has any songs at all (unlike `hot`/
> `bestOfAllTime`, which need real play history first). Same `showRecommendations` gate.

---

## 5. Improve the YouTube fallback

The existing YouTube fallback is a strong feature, but its UX should feel like an extension of the local library rather than a completely separate workflow.

### 5.1 Present local and YouTube results clearly

For example:

```text
LOCAL LIBRARY

Mr. Brightside
The Killers                    +

Mr. Brightside — Acoustic
The Killers                    +

------------------------------

NOT IN YOUR LIBRARY?

Search YouTube →
```

If YouTube results are shown, visually distinguish them as external/downloaded sources.

### 5.2 Make downloads asynchronous

Do not make the user wait on a blocking download operation.

Instead:

```text
⏳ Mr. Brightside — downloading
```

Then:

```text
✓ Mr. Brightside — ready
```

and automatically continue with queueing.

Failure should be explicit:

```text
⚠ Couldn't download Mr. Brightside

[Retry] [Remove]
```

#### 5.2.1 Give the download its own waiting state, with a cancel that actually works

Today, pressing Download disables both buttons and just relabels the Download
button to "downloading" until the request resolves — the Cancel button is
greyed out for the whole operation, so there is no way to actually back out
of a download once it has started.

Instead:

```text
⏳ Downloading "Mr. Brightside"...

[Cancel]
```

- The confirm modal should switch into a dedicated waiting state as soon as
  Download is pressed — not just a relabeled, still-mostly-disabled button.
- Cancel should stay live and pressable during the download, not just before
  it starts.
- Pressing Cancel should actually stop the in-flight download (kill the
  underlying process) and leave nothing half-downloaded behind, not merely
  hide the modal while the download keeps running in the background.

This is a smaller, more self-contained version of 5.2's broader "make
downloads asynchronous" ask — it doesn't require full background job
tracking, just a real waiting UI and a cancel path that is wired all the way
through to the actual download process.

### 5.3 Add duplicate detection

Before downloading or queueing:

> This song is already in the queue.

Offer:

- Queue anyway
- Cancel

> **Implemented (2026-09-13), split into two independent checks rather than
> one:**
>
> - **Already-in-queue** (local search tap-to-add, and the YouTube modal's
>   "use existing" button below): gated by a new `confirmDuplicateQueueAdd`
>   setting (`src/settings.js`, default `false`) — off means re-adding an
>   already-queued song stays instant, no dialog, per section 1.4's "avoid
>   unnecessary confirmation screens"; an admin can opt in, which pops a
>   native `window.confirm()` (no custom modal needed for a plain yes/no
>   gate) before adding. `queueSong()` in `public/app.js` is the one shared
>   codepath both add-to-queue entry points go through.
> - **Already-in-library** (YouTube search specifically — the one with a real
>   cost, a wasted download): always on, not gated by a setting, since it's
>   informational rather than an extra confirmation step. When the download
>   confirm modal opens, `checkForDuplicate()` queries the existing
>   `GET /api/songs?q=` (Fuse.js-backed) with the guessed artist/title and, on
>   an exact match after normalizing case/punctuation/diacritics
>   (`findMatchingSong()`/`normalizeForMatch()`), shows an inline "You already
>   have this in your library" notice with a **Queue existing instead**
>   button — Download still works normally alongside it, this never blocks.
>   Checked once, off the initial title guess, not re-run as the artist/title
>   fields are edited.

The library should also prevent the same downloaded track from being imported multiple times.

### 5.4 Make imported metadata editable

After a YouTube download, allow users to correct:

- Title
- Artist
- Artwork, if supported

The automatic MusicBrainz/Yandex metadata lookup is useful, but automated metadata will not always be correct.

> **Partially implemented (2026-09-20), narrow scope by deliberate choice:** an admin-only
> edit button (`.song-action.edit`, gated by `song.isDownloaded`) now appears on search
> results for songs downloaded through this app's own YouTube fallback specifically —
> `POST /api/library/downloaded-songs/:id/metadata` (`src/server.js`) lets artist/title be
> corrected, rewrites both the file's tags (`applyMetadataTags`) and its on-disk filename,
> then re-indexes and prunes the queue of the old id. Deliberately does **not** open this up
> to the rest of the library (CLAUDE.md's "no song-library editing UI, index is read-only" —
> scoped to only files this app itself downloaded, sign-off from the project owner). Artwork
> editing still not implemented.

> **Bug fixed (2026-09-20), from the project owner:** correcting a wrong artist/title guess
> only rewrote the filename and the floor tags — it never re-ran the MusicBrainz/Yandex
> lookup, so a song fixed from a bad guess to the right one kept whatever (or no) album/
> date/cover-art enrichment the *original wrong guess* had happened to find. `POST
> /api/library/downloaded-songs/:id/metadata` now re-runs the exact same MusicBrainz ->
> Yandex -> cover-art enrichment as a fresh download, and the response's `metadataFound`
> flag drives a distinct toast on both the download and edit flows ("no metadata match
> found, tap ✎ to fix") instead of a plain success hiding a silent enrichment miss.

> **Bug fixed (2026-09-20):** the ✎ edit button did nothing when tapped from Browse,
> Recommendations, or the artist catalogue — only the main search-results list actually
> opened the edit modal. Root cause: the click handler looked the tapped song up in
> `state.lastSongs`, an array only the main search renderer ever populated; the other three
> surfaces render the identical row markup (`songItemHtml`) but never touched that array, so
> the lookup silently failed and the modal never opened. Fixed once for all four surfaces by
> having every renderer that receives a song array (`public/app.js`) merge it into one shared
> `id -> song` map (`rememberSongsById`), and pointing the edit lookup at that map instead.

### 5.6 Browse/find downloaded songs, and reduce filter clutter from one-off downloads

> **Asked by the project owner (2026-09-20):** no way to search for a YouTube-downloaded
> song specifically without introducing a dedicated filter; asked for a "recently added"
> sort or similar, plus other sort recommendations. Separately, the main-search filter panel
> (1.4/CLAUDE.md's "Next up" #2) was listing every one-off YouTube download's own per-video
> channel subfolder as its own toggle, flooding the channel list.

> **Implemented (2026-09-20):** two changes, run by the project owner as design decisions
> before building:
> - `GET /api/songs/channels` now splits into `libraryChannels` (individually toggleable,
>   as before) and a `hasDownloadedSongs` flag; the frontend collapses every YouTube
>   download into one umbrella "Hide YouTube downloads" toggle instead of one per video's
>   channel (`filterSongsForDisplay()`, `public/app.js`).
> - A new "Browse library" section (`settings.showLibraryBrowse`, admin opt-in, off by
>   default) sits below Recommendations in the empty-search-box screen: a sort dropdown
>   (Recently added / Most played) lists the whole library that way, reusing `GET
>   /api/songs?sort=recent|mostPlayed` (`src/server.js`) — `recent` sorts by file `mtimeMs`,
>   `mostPlayed` by all-time play count from `StatsLog`. Doubles as the "find a downloaded
>   song" answer with no dedicated downloaded-only filter needed.

> **Fixed (2026-12-30):** "Recently added" showed the alphabetical list on top when the sort was
> switched while that list was still loading: both answers were added to the page. Now only the
> newest request counts (`createLatestOnly()`, `public/app.js`).

> **Bug found and fixed (2026-09-20):** turning on a sort crashed the app — `loadLibraryBrowse()`
> rendered the entire matching library in one unbatched write, firing every row's thumbnail
> request at once (same failure mode as CLAUDE.md's thumbnail-extraction item). Fixed by
> reusing the search results list's own `SEARCH_RESULTS_BATCH_SIZE` batching + scroll-
> triggered pagination, generalized into a shared `attachInfiniteScroll()` helper
> (`public/app.js`). Also moved `#search-browse` out of the `.empty-state` card so it reads
> as its own section below Recommendations instead of nested inside it.

> **Follow-up (2026-09-20):** the sort dropdown no longer requires a pick first — added a
> third `alphabetical` sort (by title, `src/server.js`'s `sortSongs()`) as the default, and
> `loadLibraryBrowse()` now fires automatically the first time the section becomes visible.
> Separately, on desktop the Recommendations/Browse section used to be forced into a
> fixed-height, independently-scrolling flex box (the same "fill the column" treatment as
> the results/queue lists) — collapsing instantly the moment a search hid it instead of
> scrolling out of view like mobile. Fixed by excluding `#search-empty`/`#search-browse`
> from that treatment and letting `.tab-panel` itself scroll instead (`public/styles.css`),
> matching mobile's plain page flow. `#queue-empty`/`#youtube-empty` keep the original
> fill-the-column behavior — that's a real, separately screenshot-verified fix, unrelated.

### 5.5 No spacing between the YouTube results list and the local-search panel above it

> **High priority, from the project owner (2026-09-12):** after searching YouTube, the first
> result sits flush against the local-search panel above it (the `#search-empty` block
> holding the "Search YouTube?" prompt) — there should be a bit of space before the first
> YouTube result.

**Fixed (2026-09-12).** Confirmed root cause, `public/styles.css`: `#youtube-results` reuses
`.song-list`, which sets `margin: 0` (its `gap: 0.6rem` only spaces items *within* the list,
not before it) — nothing else added space between `#search-empty` and `#youtube-results`
(`public/index.html`) when both are visible at once. Fixed with `margin-top: 0.9rem` on both
`#youtube-results` and `#youtube-empty` (the sibling `<p>` shown instead when a YouTube
search comes back empty, so the gap is consistent regardless of which one ends up visible).
Margin, not padding or a display change, so it doesn't reopen the `[hidden]`-vs-own-`display`
gotcha documented elsewhere in this codebase (`CLAUDE.md`'s "Frontend gotcha" entry).

---

## 6. Improve permissions without adding accounts

The existing PIN-based courtesy-admin model is appropriate for a house-party product.

Do not over-engineer authentication.

Instead, make permissions easier to understand through presets:

### Party mode

Guests can:

- Add songs
- Remove their own songs
- Skip
- Control playback

### Controlled mode

Guests can:

- Add songs

Admins can:

- Remove
- Skip
- Reorder
- Change key/speed
- Manage YouTube

### DJ mode

Guests can:

- Search

Admins control the queue and playback.

Advanced granular permissions can remain available underneath the presets.

> **Confirmed by the project owner, extending this idea beyond permissions specifically:**
> as the app grows more features, its original/simplest behavior should stay reachable as
> one clearly named mode — a "Non-stop Karaoke" mode was requested explicitly, meaning no
> forced pause between songs at all (the app's behavior before the intermission feature
> below existed). Rather than a guest having to reconstruct that by remembering which
> several settings to change, it should be one recognizable choice — selectable at boot via
> `config.local.json`, changeable live from the admin panel, same shape as the Party/
> Controlled/DJ presets above but for the overall "how simple vs. how featureful" axis, not
> just permissions. First concrete (partial) step taken: `intermissionSeconds: 0` is
> literally what "Non-stop Karaoke" means today — see `CLAUDE.md`'s Settings entry for the
> mechanism and why this is a step toward the idea, not the whole preset system yet.
> (2026-09-09)
>
> **Second instance (2026-09-13):** `singerIdentityDisplay: 'off'` (section 1.1) is the
> same shape — the queue's original, identity-free look stays reachable as the literal
> default, not something to reconstruct. Still no bundling/preset mechanism itself (this
> section's own core ask) — whoever builds that should have a "classic" preset resolve to
> `intermissionSeconds: 0` + `singerIdentityDisplay: 'off'` together, not reinvent either.

> **Bundling mechanism now exists, one preset only (found on doc audit, 2026-09-14):**
> `src/modes.js` (`MODE_PRESETS`) is real, data-only infrastructure for exactly this —
> each entry bundles a full settings object under one named/described id, applied wholesale
> via a startup "Mode Selector" (gated by `settings.showModeSelector`, default off;
> `GET /api/modes` in `src/server.js` serves the list, `public/app.js` shows it at load
> when the setting's on). Only one preset is defined so far, `'non-stop-karaoke'`, built by
> picking every `DEFAULTS` key except the meta `showModeSelector` flag itself (so selecting
> a preset can never silently turn the selector back off) — this is the "classic" preset the
> two notes above asked for, already resolving to the real defaults
> (`intermissionSeconds: 0`, `singerIdentityDisplay: 'off'`, etc.) by construction rather
> than hand-duplicated. **Not done yet:** the actual Party/Controlled/DJ presets from this
> section's original table — the mechanism to add them is built, the presets themselves
> aren't.

> **Custom presets + persistence fixed (2026-09-16):** two related gaps closed in the same
> change. First, a real bug: `src/settings.js`'s live state was purely in-memory with no
> save path at all — every admin-panel edit was lost on restart (`config.local.json`'s
> `defaultSettings` is a static, hand-edited starting point, never written back to). Live
> settings now auto-persist to `data/settings.json` (`src/settingsPersistence.js`) on every
> change and re-seed on boot. Second, an admin can now save whatever settings are
> currently live as a *named custom preset* (`POST/DELETE /api/modes`,
> `src/modePresets.js`, persisted to `data/mode-presets.json`), selectable from the same
> Mode Selector carousel as the built-in presets, with a delete action. **Still not done:**
> the specific curated Party/Controlled/DJ permission presets from this section's original
> table — an admin can now hand-build and save the equivalent themselves, but nothing
> ships them out of the box.

### 6.1 Persist admin state per device

The host laptop should automatically be an admin.

A trusted admin phone could enter the PIN once and remain admin until the session ends.

> **Confirmed by the project owner, not just a reviewer guess:** specifically, the
> control-center browser tab that `launch.bat` opens on the host machine itself should
> open already in admin mode, with no PIN step — that machine running the server is
> inherently trusted. (2026-09-09)

> **Fixed (2026-09-12):** see section 1.10 above for the mechanism — `AdminAuth`'s new
> `trustLoopback` option, enabled only for a real boot in `main()`. The host laptop's own
> control-center tab is now automatically admin, no PIN step.

> **Second half was already true, corrected on doc audit (2026-09-14):** a trusted admin
> phone entering the PIN once *does* already remain admin for the whole session — this
> predates the loopback fix above, from Phase 4. `AdminAuth`'s tokens (`src/auth.js`) have
> no expiry at all, only invalidating on a server restart or `regenerate()`; the frontend
> caches its token in `localStorage` and re-validates it via `GET /api/admin/session` on
> every load (`checkAdminSession()`, `public/app.js`). So a phone that logs in stays admin
> across reloads/reconnects for as long as the server process runs — exactly what this
> section originally asked for. No separate mechanism needed, and none was built; this
> entry was just never checked off.

---

## 7. Improve host setup

The stated goal is effectively "double-click and start karaoke". The setup flow should reinforce that.

Consider a small first-run wizard:

```text
1. Karaoke folder
   D:\Karaoke
   ✓ 4,821 songs found

2. Network
   Karaoke Wi-Fi
   ✓ Hotspot active

3. Display
   HDMI Display 2
   ✓ Detected

4. Start
   START KARAOKE NIGHT
```

After startup, clearly display:

- Guest URL
- QR code
- Admin PIN
- Current library size
- Network status

### 7.1 Replace the visible console with a tray application

> **Implemented (2026-09-12)**, hit two more real bugs across the next two real launches
> (both root-caused and fixed), then confirmed working end-to-end by the project owner's own
> real launch.bat test ("looks really good, good job!") — see `CLAUDE.md`'s `launch.bat`/
> `scripts/tray.ps1` entries for the full story. `launch.bat` now hands off to
> `scripts/launch-tray-hidden.vbs` → `scripts/tray.ps1`, a hidden PowerShell process hosting
> a single system-tray `NotifyIcon` with **Open control center**, **Show admin PIN**,
> **Open config file**, and **Quit** — no visible console window by default at all.
> Bug 1 (found on the user's first double-click): the server's console never actually got
> hidden, since .NET's `Process.MainWindowHandle` doesn't work for plain console apps —
> fixed via `AttachConsole`/`GetConsoleWindow`/`FreeConsole` instead, confirmed live
> end-to-end. Bug 2 (next launch): no tray icon, no browser auto-open, despite server+mpv
> running fine — this had two separate real causes, both now fixed: the tray icon used to
> only appear *after* a synchronous readiness wait (now created immediately, before
> `Application.Run()` even starts, via a restructured single-`Timer` design), and — the
> actual root cause of "server clearly running but tray never notices" —
> `Invoke-WebRequest`'s default progress-bar rendering throws in this console-less hidden
> process (`WScript.Shell.Run(cmd, 0, False)` allocates no console at all), silently and
> forever, inside an empty `catch {}`; fixed with `$ProgressPreference = 'SilentlyContinue'`.
> Bug 3 (surfaced while fixing bug 2, via a real user's `%TEMP%\karaoke-tray.log`): the
> server process can flat-out crash partway through boot with zero diagnostic output, since
> it was started fully hidden with no stdout/stderr capture — fixed by redirecting both
> streams to `%TEMP%\karaoke-server-std{out,err}.log`, which still persist today even
> though the in-app viewer that read them (see below) is gone. **The related "tray-only UI
> needs a fallback when the tray itself fails to show" gap** is meaningfully mitigated now
> (icon appears within under a second of launch, not minutes later or never) but not
> eliminated — still worth a real fallback if this keeps coming up.
>
> **A console/log-viewing menu item was tried three times the same evening and abandoned**:
> "Show console" (revealed the server's real, now-empty-since-redirection console, and
> closing it silently killed the whole app — it's the same shutdown-wired window `Invoke-Quit`
> deliberately closes on purpose), then "Show console output" (a live-tailing WinForms viewer
> over the redirected log files — two real bugs found and fixed, a quit-time null-ref race and
> a missing `TopMost` likely causing it to render behind mpv's `--fullscreen` window), which
> *still* didn't work on a real launch after both fixes, for a reason never pinned down. Since
> this class of bug (real Windows GUI z-order/focus behavior under a real fullscreen mpv
> window) isn't reproducible in a sandboxed dev environment, the menu item was removed
> entirely rather than continuing to guess blind — see item 25 below for the deferred
> follow-up.

A full Windows service is probably unnecessary initially.

If server diagnostics are needed today, `%TEMP%\karaoke-server-stdout.log`/`-stderr.log`
(written every launch, see Bug 3 above) can be opened by hand, e.g. in Notepad — there's no
in-app viewer for them anymore.

### 7.2 Improve the host laptop's own browser experience, without regressing the phone webapp

> ⚡ **NEXT UP — highest priority after the tray bug above (2026-09-12, explicit request from
> the project owner)**: this jumps ahead of the P1/P2 ordering in section 12 below. A design
> is in progress via a Claude Design canvas, not yet shared/accessible in this session
> (checked via the design-sync tooling — zero projects visible) — re-share the canvas link
> once it's ready, rather than starting from scratch here.
>
> `launch.bat` opens the same mobile-first guest webapp in the host laptop's own browser as
> its "control center" (see `CLAUDE.md`'s `launch.bat` entry) — right now that's literally
> the phone UI at a wide desktop viewport, and it doesn't translate well there (the
> single-column, bottom-tab, phone-width layout just stretches, rather than using the extra
> space). Whatever fixes this needs to be additive for desktop widths only — a wider layout,
> more columns, whatever — without changing anything about how the phone-width experience
> looks or behaves for joining guests, since that's the one this app is actually designed
> around.
>
> **Implemented**, via a `@media (min-width: 900px)` block in `public/styles.css` (commit
> `32781e3`) — additive only, no changes below that breakpoint.

---

## 8. Add connection-state feedback

Because the app is live and WebSocket-driven, guests need to know when their phone is connected.

Use a subtle status indicator:

- 🟢 Connected
- 🟡 Reconnecting…
- 🔴 Connection lost

A stale queue with no indication of a broken connection will otherwise create confusing duplicate taps and requests.

---

## 9. Add lightweight library diagnostics

The current decision not to build a full library-management UI makes sense.

However, basic diagnostics would be valuable:

```text
4,821 songs

4,798 indexed ✓
17 metadata issues ⚠
6 unsupported files ✕
```

Include:

- Rescan library
- Last scan time
- Basic indexing errors

> **Implemented (2026-09-14):** `POST /api/library/rescan` (admin-gated, `src/server.js`)
> re-walks `MEDIA_DIR`, replaces the song index wholesale with the fresh scan, and prunes
> any queue entry whose song is no longer in it (`Queue.pruneMissingSongs()`). Wired to a
> new **Rescan library** tray-menu item (`scripts/tray.ps1`), calling the route over
> loopback with no PIN needed (same `trustLoopback` path the host's own control-center tab
> already gets). No diagnostics UI (song counts by error type, "last scan time" in the
> admin panel) yet — just the rescan action itself and the prune-on-rescan behavior 9.1
> asked for.

### 9.1 Rescan should prune, not just add

> **Confirmed by the project owner, not just a reviewer guess:** the admin-triggered
> rescan above needs to actually remove song-index entries whose backing file is gone,
> not just pick up new ones. Concretely: a file downloaded via the YouTube fallback into
> `MEDIA_DIR/karaoke_app-downloads/` (see `src/youtube.js`'s `getDownloadsDir()`) and then
> deleted by hand from disk should disappear from search/the index on the next rescan,
> not linger as a dead entry that 404s if someone tries to queue or play it. (2026-09-09)

Today there is no rescan endpoint at all — `src/songIndex.js`'s scan only runs once, at
boot (see `CLAUDE.md`'s Song index entry) — so this needs both the rescan trigger itself
and the removal behavior, not just the removal behavior bolted onto an existing rescan.

This provides troubleshooting without turning the product into a file manager.

> ⚠ **Watch for when this gets built (2026-09-13):** `src/youtube.js`'s
> `resolveDownloadsRoot()` falls back to a downloads folder inside the app's own directory
> (`APP_LOCAL_MEDIA_ROOT`, i.e. `karaoke_app-downloads/` at the repo root) whenever
> `MEDIA_DIR` is unset or the drive it points at isn't currently mounted (found from a real
> download attempt with the library flash drive unplugged — see the fix in
> `src/server.js`'s `POST /api/youtube/download`). Those fallback downloads live **outside**
> `MEDIA_DIR`, so a future rescan of the real library folder will never see them — they stay
> searchable only for the rest of that server run (added directly via `songIndex.setSongs()`)
> and vanish on restart. Whoever builds the rescan feature above should either (a) also scan
> `APP_LOCAL_MEDIA_ROOT`'s downloads folder and merge its contents in, or (b) surface a
> warning/banner when fallback downloads exist, so they don't just silently disappear the
> next time the server restarts or the real library gets rescanned.

### 9.2 Rescan didn't handle a temporarily unreachable MEDIA_DIR

> **Bug found by the project owner (2026-09-14):** running "Rescan library" from the tray
> menu while the library drive was unplugged/unmounted returned a raw "(500) Internal
> Server Error" dialog — not a hang, but not a usable error message either. Also asked
> whether this could be avoided without losing the whole library from memory, e.g. by
> remembering the last few drives that were scanned.

**Fixed (2026-09-14).** Confirmed root cause: `POST /api/library/rescan` (`src/server.js`)
had no error handling around `scanMediaFolder()` — unlike the boot-time scan
(`buildSongIndex()`), which already catches an unreachable `MEDIA_DIR` and degrades to an
empty index with a warning log, the rescan route let the same `ENOENT` fall through to the
generic error handler as a bare 500. It now catches that failure and responds
`503 {"error": "Media folder not reachable: <path>"}` instead. The in-memory song index and
queue were already left untouched even before this fix (the crash happened before
`songIndex.setSongs()` was ever reached, so nothing was actually being wiped, just crashing
mid-request) — this fix is about the response, not data loss that was never happening.
`scripts/tray.ps1`'s rescan dialog now shows that real message instead of
`Invoke-RestMethod`'s generic ".NET exception" text.

> **Not implemented — the "remember the last few drives" idea:** today there is exactly one
> live `SongIndex` in memory, keyed by nothing. A reconnect of the *same* drive re-scans
> fine (the files are found again), but swapping to a genuinely different drive still means
> starting from an empty library, same as a fresh boot. If this ever needs to survive drive
> swaps smoothly, the shape would be caching the last few scan results keyed by volume (the
> existing file cache, `src/scanCache.js`, is keyed by relative path only and has no notion
> of "which drive"), and letting the index fall back to the most recent cached result for a
> currently-unreachable `MEDIA_DIR` instead of going empty. Flagged for later per explicit
> request ("maybe add a TODO for that") — not built now.

### 9.3 Improve scan-progress readability

> **Reported by the project owner (2026-09-15):** running `launch.bat` against a fresh
> checkout/worktree (no existing `.cache/song-scan-cache.json` yet, since the scan cache is
> per-directory, not shared across worktrees — see `src/scanCache.js`) triggers a full,
> uncached boot-time scan, and the scan-progress output as currently shown is hard to read.
> Today that's just `console.log('Song index: scanning... <done>/<total> files')`
> (`src/server.js`'s `buildSongIndex()`), throttled to one line every ~10s, going to whatever
> currently captures stdout — since section 7.1 above hid the console by default behind the
> tray app, in normal use that's the redirected `%TEMP%\karaoke-server-stdout.log`, not a
> visible window at all. Needs a real design pass: candidates include a proper progress
> indicator in the tray icon/tooltip itself, a lightweight status page the tray's
> "Open control center" link could show during boot, or at minimum a clearer/less
> repetitive log format if a log file remains the only place this is visible.
>
> **Idea from the project owner (2026-09-15):** a small non-interactable splash/loading
> window during boot — similar to GIMP's startup splash — showing a progress bar driven by
> the same `onProgress(done, total)` scan callback `buildSongIndex()` already has
> (`src/server.js`), closing itself once the scan finishes and the guest webapp/control
> center browser tab opens. Would need to fit this app's existing tray-hidden-console
> architecture (section 7.1 above) — likely a small always-on-top WinForms/WPF window
> spawned by `scripts/tray.ps1` alongside the server process, torn down on the same
> "server ready" signal that currently triggers the browser auto-open. Not implemented yet
> — flagging as an open item per explicit request.
>
> **Implemented (2026-09-16):** a borderless splash window (see
> `docs/superpowers/specs/2026-09-15-boot-scan-splash-design.md`) now shows live phase text
> and a progress bar for boot, rescan, and optimize, with a working Cancel button for all
> three.

### 9.4 Add an "Optimize library" batch thumbnail pre-extraction action

> **Idea from the project owner (2026-09-15):** found while testing the duplicate-version
> picker (`feature/duplicate-version-detection`) against the real library — opening the picker
> for a group whose sibling versions had never been shown in search before (so their
> thumbnails were never lazily extracted/cached yet) was very slow, worse on mobile. Thumbnail
> extraction (`src/thumbnails.js`'s `ensureThumbnailExtracted()`, a real `ffmpeg` frame-grab)
> only ever runs lazily today, on first `GET /api/songs/:id/thumbnail` request — before this
> feature, a duplicate group's non-representative siblings were never requested at all, so this
> is new load the picker feature introduces. Proposed: a new admin-triggered "Optimize
> library" action (parallel to the existing "Rescan library" action, §9 above) that batch
> pre-extracts every song's thumbnail (not just duplicate-group members) in one deliberate run,
> for an admin willing to do a one-time prep pass ahead of a party instead of hitting
> lazy-extraction latency live. Full analysis and a proposed endpoint shape in
> `.superpowers/sdd/duplicate-picker-postship-fixes.md` (Fix F) in the
> `karaoke_app-dup-detection` worktree.

> **Implemented (2026-09-15, commit `0d44c14` on `feature/duplicate-version-detection`, not yet
> merged to `main`):** `POST /api/library/optimize` (admin-gated) batch-extracts thumbnails for
> every song missing one, reusing `ensureThumbnailExtracted()` with the same concurrency cap and
> throttled progress logging as the boot scan. Wired into the tray menu as "Optimize library
> (extract thumbnails)", parallel to "Rescan library". Same commit also fixed the picker's
> file-name display and added drag/swipe scrolling for long names (§9.3-adjacent work, see the
> worktree's fix plan doc for the full picture — Fix A/B/C there are still open, pending live
> confirmation of the thumbnail-slowness root cause).
>
> **Implemented (2026-09-16):** a borderless splash window (see
> `docs/superpowers/specs/2026-09-15-boot-scan-splash-design.md`) now shows live phase text
> and a progress bar for boot, rescan, and optimize, with a working Cancel button for all
> three.

### 9.5 Log warnings/errors instead of silently swallowing them, app-wide

> **Reported by the project owner (2026-09-20):** YouTube downloads were giving error
> messages, but the logs were "a bit bare" — not enough to actually diagnose what went
> wrong. Asked for warnings/errors to be logged everywhere something can go wrong, YouTube
> first, then the rest of the app, plus clearer error states surfaced to the user (not just
> the log file).

> **Implemented (2026-09-20).** YouTube/downloads first, per the request's priority:
> - `src/musicbrainz.js`/`src/yandexMusic.js` had **zero logging at all** — every real
>   failure (network error, non-2xx, exception) was silently swallowed by design. Now
>   `log.warn` on genuine failures only (not on an expected "no match," which would just be
>   noise — e.g. Yandex's 451 on a network where its host is blocked is expected, not an
>   error).
> - `downloadYoutubeVideo()` (`src/youtube.js`) used to resolve a bare `true`/`false`,
>   discarding yt-dlp's actual stderr reason — every failed download showed the identical
>   generic "download failed" with no way to tell a bot-check from a missing format from a
>   disk error. Now resolves `{ ok, reason }`, and `POST /api/youtube/download` returns that
>   real reason in the error response instead of the generic message.
> - `applyMetadataTags()` (tagging/cover-art via ffmpeg) now logs ffmpeg's real failure
>   reason instead of a silent `false`; a `metadataFound` flag on the download/edit
>   responses (see 5.4 above) drives a distinct toast when no metadata match was found at
>   all, instead of a plain success hiding it.
>
> App-wide pass after that: every "load a persisted JSON file" function (`src/config.js`,
> `src/modePresets.js`, `src/settingsPersistence.js`, `src/scanCache.js`,
> `src/statsLog.js`'s `loadStatsLog`, `src/downloadedVideoIds.js`) now distinguishes a
> missing file (expected on first boot, stays silent) from one that exists but couldn't
> actually be read (corrupt JSON, permissions — now `log.warn`s, since that used to mean an
> admin's saved settings/presets/config silently reverted to defaults with zero
> explanation). Also: a stats-log write failure during a play (`PlaybackOrchestrator`), a
> scan-cache save failure, a corrupt stats-log line skipped on boot, and a YouTube download
> silently landing in the app's own folder instead of the real library when `MEDIA_DIR`
> isn't reachable, all now log a warning. High-frequency best-effort mpv calls (per-property
> volume/pause sets, dozens per song) were deliberately left alone — logging those would be
> noise, not signal, and `src/mpv.js`'s own connection-level `error` event is already logged
> by `src/server.js`.
>
> Also bumped `logs/`'s session-file retention from 3 to 10 (`src/log.js`'s
> `MAX_SESSION_LOGS`), per explicit request, so more history survives across restarts.

---

## 10. Party requests / moderation

Consider treating some actions as requests.

For example, if YouTube downloads are restricted:

```text
REQUESTS

Simon
Linkin Park — Numb
[Approve] [Reject]

Alex
Bohemian Rhapsody
[Approve] [Reject]
```

This can integrate naturally with the existing admin permissions.

You could make approval configurable:

- Automatic
- Admin approval required

---

## 11. Duplicate and ownership rules

Once singer identities exist, the queue can have intuitive ownership:

- Guests can remove their own songs.
- Admins can remove any song.
- Guests cannot remove somebody else's song unless explicitly allowed.
- Guests can requeue their own song.
- Admins can reorder everything.

This gives useful social permissions without requiring accounts.

---

## 12. Recommended priority order

> ⚡ **Overriding note (2026-09-12):** per explicit request from the project owner, item 7.2
> (host laptop desktop browser redesign) is the very next thing to work on, ahead of this
> list's own ordering below — the section 7.1 tray-icon work is now done and confirmed
> working. This list is otherwise left as originally written.

### P0 — Before release to strangers

1. Real party-scale hardware test with ~10 phones.
2. Connection loss/reconnection handling — **substantially implemented 2026-09-13**: a
   server heartbeat + client-side stale-connection watchdog now detects a socket that goes
   silent without ever firing `'close'` (a WiFi drop that doesn't reset the TCP session) and
   forces a reconnect, with jittered exponential backoff and a server-side dead-connection
   reaper. See CLAUDE.md's "Reliability hardening" entry. Still not verified against real
   hardware/a real flaky hotspot — that's what item 1 above still covers.
3. Singer identity.
4. Queue fairness.
5. Duplicate detection.
6. Clear error states.
7. Host tray application — **implemented and confirmed working 2026-09-12; see 7.1.**
8. Better first-run setup.
9. TV/second-monitor testing.
10. Concurrent queue-operation testing.

### P1 — Make it genuinely fun

11. Favorites.
12. Recently played.
13. Popular tonight.
14. Queue position/ETA.
15. Better TV queue/dashboard.
16. Performer/"your turn" state.
17. Party permission presets.
18. Better asynchronous YouTube workflow.
19. Tray console/log viewer — see 7.1. Tried three times and abandoned 2026-09-12 after
    real testing kept surfacing new failures (empty revealed console, then a viewer window
    that plain never appeared on screen despite two confirmed, fixed bugs along the way).
    Worth a fourth attempt eventually, but behind an explicit opt-in debug-mode flag rather
    than a plain menu item every user sees, and verified live by the user at each step
    rather than shipped speculatively.

### P2 — Expansion

20. Duets.
21. Song requests/moderation.
22. Multiple rooms.
23. Linux support.

    > **Implemented (2026-12)**: `platform/linux.js`, `launch.sh` and a tray host in
    > `scripts/linux/`. Real TV/phone/hotspot verification on Linux still pending.

24. macOS support.
25. More sophisticated admin roles.

---

## 13. Product-model suggestion

Conceptually, treat the running instance as a **party session**, even without accounts or a database.

```text
PARTY SESSION
│
├── Connected guests
│   ├── Simon
│   ├── Katja
│   └── Alex
│
├── Queue
│   ├── Simon → Song A
│   ├── Katja → Song B
│   └── Alex → Song C
│
├── Now Playing
│
├── Library
│
├── Requests
│
└── Settings
```

This does not require real user accounts. It is simply session state.

It gives the product a much richer model while preserving the core promise:

> Scan QR → you're in → no account → no setup.

---

## Bottom line

The current foundation is good. The biggest missing piece is **party awareness**.

Singer identity, fair queueing, a strong TV dashboard, personal queue state, and frictionless mobile interaction would turn the product from a "networked karaoke player" into a "party karaoke system".

I would prioritize those improvements over expanding platform support. Real-world Windows/TV/multi-phone validation is more valuable right now than starting Linux/macOS adapters.
