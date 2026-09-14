# Tech Stack

## Backend
- **Node.js + Express** — HTTP server, REST API, static file serving.
- **ws** — WebSocket server; pushes live queue/playback/settings/nowPlaying state to every connected phone.
- **In-memory state** — no database. Nothing persists across a restart except `config.local.json` (hand-edited) and `data/stats-log.jsonl` (append-only play history).

## Playback
- **mpv** — spawned as a child process, drives the actual video/audio output to the host's display/TV. Controlled entirely over JSON IPC (named pipe on Windows).
- **rubberband** (mpv audio filter) — pitch shifting (key change) independent of playback speed.
- **ffmpeg / ffprobe** — probes media files for title/artist/duration/embedded thumbnail tags, extracts thumbnails, remuxes metadata tags onto downloaded files, bakes the idle-screen background video.

## Search
- **Fuse.js** — fuzzy search over the in-memory song index.

## Frontend
- **Vanilla JS, no bundler/framework** — `public/app.js`, served via `express.static`.
- **Sortable.js** — drag-and-drop queue reordering.
- **qrcode** (npm) — generates the join/WiFi QR codes as PNGs/data URLs.
- Hand-rolled i18n (`public/i18n.js`): English/German/Russian.
- PWA manifest + iOS meta tags for "Add to Home Screen" (no service worker — app is inherently online-only).

## Idle-screen overlay
- **Playwright (headless Chromium)** — renders the live "up next" HTML/CSS panel to a transparent PNG screenshot, composited onto mpv's video via `overlay-add`.
- **pngjs** — raw PNG decode/encode (BGRA conversion, supersample downfilter, QR card rendering) without shelling out to ffmpeg.

## YouTube download fallback
- **yt-dlp** (external binary, shelled out to) — search + download when a song isn't in the local library.
- **MusicBrainz API** / **Yandex Music (unofficial API)** — best-effort metadata tag enrichment for downloaded files, tried in that order.

## Platform layer
- Windows-first. OS-specific behavior (hotspot detection, mpv binary/IPC path, rubberband check, font path) isolated behind one adapter interface in `platform/<os>.js`. Linux/macOS adapters are stubs.
- **launch.bat + PowerShell (tray.ps1) + VBScript shim** — Windows launcher: folder picker, hidden system-tray process hosting the server, balloon notifications, log files.

## Testing
- **Node's built-in `node:test` runner** — no separate test framework. No linter/formatter configured.

## Notable absence
- No database, no build step/bundler, no CSS framework, no frontend test framework (no jsdom) — manual Playwright verification only.
