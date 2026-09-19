# Idle screen / QR / live overlay — detailed history

Moved out of CLAUDE.md. Read before touching `src/hostInfo.js`, `src/idleScreen.js`,
`src/idleOverlay.js`, `src/idleOverlayTemplates.js`, `src/qrCard.js`.

## src/hostInfo.js

`buildHostInfo()` resolves a LAN URL at boot (platform hotspot IP first, then
`os.networkInterfaces()` fallback) and renders a QR (`qrcode`, data URL). Feeds
`GET /api/admin/display-info` (intentionally public), consumed by the control-center's
in-app QR modal. There used to be a second consumer — a separate `public/host.html` page
dragged to a second monitor — removed entirely per real feedback ("still a 3-window layout
which sucks"); mpv itself now shows the join screen.

**Network fallback needed two real fixes**, both found by booting on the real dev machine
and reading the logged PIN/URL line: a naive "first non-internal IPv4" pick returned a
169.254.x.x (APIPA) address from a Tailscale adapter; even after excluding link-local, it
then picked a WSL/Hyper-V `vEthernet` adapter over the real WiFi adapter purely due to
object-key iteration order. Fixed by deprioritizing names matching
`VIRTUAL_ADAPTER_NAME_PATTERN` (vEthernet, Hyper-V, WSL, Tailscale, VPN, Docker, etc.)
rather than trusting scan order.

## src/idleScreen.js — baked background + QR

`buildIdleScreen()` generates `.cache/idle/idle.mp4` once per boot via one `ffmpeg`
invocation (never-throw convention, same as thumbnails.js/songIndex.js probes).

- **Background**: `assets/idle-background.mp4`, a real pre-rendered 1920x1080/22s/30fps
  video of the old CSS `.idle-blob`/`idle-drift` animation, committed like other static
  assets. Replaces an earlier version that tried to approximate the look purely in ffmpeg's
  filtergraph (`geq`/`gblur`/`overlay` with sine-wave expressions) — real feedback was it
  "doesn't look as good and [is] kinda bloated." `scripts/bake-idle-background.js`
  (one-off dev tool) produces the asset: drives headless Chromium via Playwright over
  `scripts/idle-background-source.html` (fixed 1920x1080 canvas), pauses every
  `document.getAnimations()`, then for each of 660 frames sets `currentTime` explicitly and
  screenshots — driving the real CSS `ease-in-out` timing frame-by-frame rather than
  recording wall-clock video, which is also what makes the loop seamless (frame 660 ≡ frame
  0 by construction, never actually rendered). Rerun only if the animation's look/timing
  changes. `IDLE_DURATION_SECONDS` (22) must equal the baked asset's own duration — the two
  are a single source of truth split across files by construction, not enforced by code.
- **QR code(s)**: real PNG files via `QRCode.toFile`, sized to exact final on-screen pixel
  size up front (no post-scale — scaling a QR bitmap after the fact softens per-module
  detail a scanner relies on), composited via plain `overlay=x=:y=` at literal pixel
  coordinates (this pass's output canvas is a fixed 1920x1080).
- **No text/drawtext at all** — removed entirely (see "Unified text rendering" below for
  where it went). Used to need a Windows-drive-letter-colon escape for `fontfile=` and a
  fallback ladder for a null font path; all gone. The one remaining fallback is a single
  static-frame image (QR only, no text/audio) if the real compose fails.
- **Ambient audio**: 3 detuned `sine` lavfi tones mixed, `lowpass` + slow `tremolo`, then
  `volume=0.5` (`AMBIENT_VOLUME`), muxed into the same output file so it loops in lockstep.

## src/idleOverlay.js + idleOverlayTemplates.js — live "up next" panel

Second layer composited on top of the baked background/QR, showing live queue state — the
baked pipeline can't reasonably reflect mid-party changes without a multi-minute re-bake.

**Mechanism**: `IdleOverlay` keeps one headless Chromium browser+page alive for the
server's lifetime (`IdleOverlay.create()`, called once in `main()`). Each render writes a
self-contained HTML string to `.cache/idle/overlay-render.html`, navigates via `file://`
(needs its own origin for sibling font files, no CORS wrinkles), screenshots with
`omitBackground:true` (transparent PNG), decodes to raw BGRA via `pngjs`, pushes as one
`overlay-add` bitmap scaled to real `osd-dimensions` (queried fresh each render — see the
resize bug below). Deliberately not `osd-overlay`/ASS — the bitmap approach already covers
everything ASS would, plus real CSS.

**Graceful degradation**: `IdleOverlay.create()` never throws — resolves `null` if
Playwright/Chromium isn't available, and every caller treats `null` as "skip it." The baked
background/QR is left completely unchanged and is the only thing guaranteed to show — QR
scanning must never depend on Chromium being available.

**Unified text rendering** (found via explicit review, using mpv's own
`screenshot-to-file ... window` on a real composited frame): the overlay's "up next" title
was literally overlapping the baked video's "Join WiFi" caption, in a mismatched font — two
independently-guessing renderers (ffmpeg filtergraph vs. CSS) with no shared layout. Fixed
by moving ALL text (title + captions) into the overlay exclusively; `idleScreen.js` now
composites background + QR only. `computeQrLayout({hasAppQr, hasWifiQr})` (exported from
idleScreen.js, along with `WIDTH`/`HEIGHT`/`QR_COLUMN_X`/`QR_COLUMN_WIDTH`) is the single
shared function both the ffmpeg overlay filter and `renderQrCaptions()` call, rather than
duplicating pixel numbers. Right-hand column (`x>=1280`) reserved for QR, 500px clear of
the panel's own region (`x<=780`) — deliberately generous headroom. `PlaybackOrchestrator`
takes a `qrInfo` constructor param (`{hasAppQr, hasWifiQr, ssid}`) so
`#renderOverlay()` can pass it to the active template.

**Supersampled rendering** (fixed a real "washed out" text complaint): Chromium can't use
subpixel AA against a transparent background (needed for compositing), falling back to
softer grayscale-coverage AA. Fixed by rendering at `SUPERSAMPLE = 2x` (Playwright
`deviceScaleFactor`) and box-filtering down to real size in `pngBufferToBgra(buffer,
factor)` — averaged in **premultiplied** alpha space (each channel scaled by its own
pixel's alpha before summing, divided back out after) so transparent neighbor pixels don't
bleed garbage color into real glyph edges; `test/idleOverlay.test.js` has a dedicated test
for exactly that. At `factor=1` this reduces to the original plain byte-swap.

**Resize-safe overlay** (fixed a real live-resize misalignment, reproduced deliberately via
`set_property window-scale <n>` and before/after screenshots): `overlay-add`'s `dw`/`dh` is
one-shot at push time — mpv doesn't continuously rescale a pushed bitmap on window resize
the way it rescales its own video. Fixed by observing `osd-dimensions`
(`observe_property`, only when an idleOverlay exists) and treating any `property-change`
named `osd-dimensions` as another debounced overlay-refresh trigger; `render()` already
re-queries `osd-dimensions` fresh each call, so no change was needed there.

**Modern QR card presentation** (real feedback: "still look really generic"): each QR now
sits on a soft, flat, rounded-corner card (`src/qrCard.js`'s `renderQrCardBuffer()` — pure
JS pixel math via `pngjs`, a rounded-box signed-distance function, `test/qrCard.test.js`
covers the SDF and rendered alpha values). Deliberately **no drop shadow** (simpler math on
a static frame with no real light source, and flatter reads as more minimalist). Off-white
card matching the panel's own `--text` tone; QR modules recolored to near-black `#20222b`
(still very high contrast against pure-white `color.light`, so scan reliability isn't a
question). QR's own square corners left untouched — rounding risks clipping real modules
near corners on a real scanner, not a risk worth taking cosmetically. `computeQrLayout()`
now also returns `padding`; card sizes (420px single-QR, 360px dual-QR) are comfortably
inside the reserved column rather than nearly filling it.

**Real fonts, no network**: `assets/fonts/*.ttf` (Unbounded, Manrope, Space Mono) via
`@font-face src: url('file:///...')` — deliberately not a live Google Fonts `@import`,
since this app must run fully offline on a LAN hotspot and a render-time fetch would
silently degrade with no internet, undetectable on a dev machine that happens to be online.

**Two templates** (`renderRichOverlayHtml`/`renderMinimalOverlayHtml`), selected via
`idleOverlayTemplate` setting (`'rich'` default). Both only show genuinely-available data:
`connectedCount` (real open-WS count, labeled "connected" not "singers" — a connection is a
device, not necessarily a person), song title/artist, `addedBy` (an existing but
unpopulated `Queue.add(songId, addedBy)` field — no guest-identity feature exists yet, see
`docs/feedback.md` 1.1; rich template shows it when present, minimal never shows it).
Deliberately no ETA/countdown — nothing is playing yet on the idle screen so "starts in Xs"
isn't a real number here.

**Rich template's right-side "coming up" list**: the rest of the queue (positions 2-6, the
data layer already caps at 6 total via `.slice(0, 6)` in `#renderOverlay`) used to render as
a list right under the "up next" headline — real screenshots showed it routinely clipped a
few rows in, since the headline/subline left little vertical room. Moved to its own
`.side-panel`, top-aligned with the "Up next" eyebrow on the right side of the screen instead
of fighting the headline for space. Height-capped the same way the left panel already caps
itself against a dual-QR's bottom-left corner (`sideListHeightCapStyle`, mirroring
`panelHeightCapStyle`) — but unlike that one, this cap applies in *every* QR configuration,
not just dual-QR: a single QR sits vertically centered in this same right-hand column, so the
list needs clearance from it regardless. Minimal template intentionally left alone (still one
flat, `slice(0, 5)`-capped list) — it's meant to stay the plain, no-decoration option.

**Debounced** (`OVERLAY_REFRESH_DEBOUNCE_MS = 400`, trailing `setTimeout`) — a render is a
real headless-browser screenshot, not free. Refreshes on queue change, settings change
(covers template switching), connected-count change, or first entering idle — all gated on
`!nowPlaying`; `idleOverlay.clear()` (`overlay-remove`) called the moment a real song
starts.

**Verified**: pure pieces (BGRA byte-swap, both templates' HTML) unit-tested;
`playbackOrchestrator.test.js` covers debounce/clear/connected-count against a fake
IdleOverlay; a real end-to-end run (real mpv, real Chromium, real fonts/background)
confirmed both templates render correctly and live-switch via `settings.update()` — full
render (navigate + font load + screenshot + decode + IPC push) settled well under 900ms
warm (~1.3s cold browser launch), a large improvement over an early spike's ~9.3s
*cold*-launch figure, consistent with keeping one browser/page alive server-lifetime.

### Exploratory spike history (why it's built this way)

Against real mpv v0.41.0-244: both `osd-overlay` (ASS) and `overlay-add` (bitmap) work over
the same IPC connection, confirmed via `screenshot-to-file ... window` (not just "no IPC
error"). Two IPC gotchas: `osd-overlay`'s entire `"command"` field must be a single
named-argument object, not the `["name", {...}]` shape every other command here uses; and
`overlay-add`'s `x`/`y` are actual window pixels at *current* window size (unlike
`osd-overlay`'s resolution-independent `res_x`/`res_y`) — a naive 1920x1080-relative
position rendered silently off-screen against a smaller window, no error either way. ASS's
own styling is real but limited (no flexbox/pills) — confirmed by comparing an `osd-overlay`
render against an HTML/CSS mockup, which is what motivated the HTML→PNG→`overlay-add` path
that actually shipped.

## WiFi QR

`buildWifiQrPayload(ssid, password)` builds the standard `WIFI:T:WPA;S:...;P:...;;` payload
(`escapeWifiField()` escapes `\ ; , " :`). Values come from `config.local.json`
(`src/config.js`'s `loadConfig()`, optional path param for tests) — not autodetected (see
hostInfo.js note above on why). Shown as a *second*, separate QR alongside the app-join one
— a WiFi QR only ever joins the network, can't chain into opening a URL after.
