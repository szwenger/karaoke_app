# karaoke_app

A self-hosted karaoke system for a house party. One host machine (Windows or Linux) plays
video/audio through mpv to a TV; phones on the same WiFi network open a small webapp — no
install — to search a local song library, add to a shared queue, and (if allowed) control
playback.

## Screenshots

On guests' phones:

<p>
  <img src="docs/screenshots/search.png" width="260" alt="Song search on a phone, with matching songs and add buttons">
  <img src="docs/screenshots/queue.png" width="260" alt="Queue with playback controls and the now-playing bar">
  <img src="docs/screenshots/admin-settings.png" width="260" alt="Admin settings sheet">
</p>

The control center on the host laptop:

![Desktop control center with search results beside the queue](docs/screenshots/control-center.png)

The TV while nothing is queued:

![Idle screen with a join QR code](docs/screenshots/tv-idle.png)

*Songs and artists shown are made up.*

## What you need

- **Windows**, or **Linux** (see [Linux](#linux) below). macOS is not supported yet.
- **[Node.js](https://nodejs.org/)** 18 or later.
- **[mpv](https://mpv.io/)** with `librubberband` support — the
  [shinchiro Windows builds](https://sourceforge.net/projects/mpv-player-windows/) work; on
  Windows you can also `winget install shinchiro.mpv`. It doesn't need to be on your `PATH`.
- **ffmpeg/ffprobe** on your `PATH` — used to read song metadata and (optionally) extract
  embedded cover art. A `winget`/`choco install ffmpeg` is the easiest route.
- **[yt-dlp](https://github.com/yt-dlp/yt-dlp)** on your `PATH` — optional, only needed for the
  "search YouTube" fallback when a song isn't in your local library
  (`winget install yt-dlp.yt-dlp` or `pip install -U yt-dlp`). If it's missing, the rest of the
  app works fine; that one feature just does nothing (a startup warning says so).
- A folder of karaoke video/audio files (`.mkv`, `.mp4`, `.m4a`), ideally named
  `Artist - Title.ext`.

## Quick start (no command line needed)

1. Double-click **`launch.bat`**.
2. The first time, it asks for the folder your karaoke files live in and remembers it.
3. It starts the server (minimized console window) and opens one browser window — the
   **control center** (search, queue, and admin controls), meant for your own laptop.
4. mpv itself opens as the other window, showing a join QR code whenever nothing's playing;
   drag that one to your second monitor/TV (it's already fullscreen). It switches to playing
   the actual video the moment a song is queued, and back to the QR screen once the queue's
   empty again — no separate TV-side browser page to manage.
5. Phones connect to the same WiFi/hotspot the host is on, then scan the QR code (or open the
   printed URL) to join.
6. Searching for a song that isn't in your library? A "Search YouTube" button offers to find
   and download it (via yt-dlp) into your library, tag it, and queue it right away — open to
   everyone by default, an admin can restrict or fully disable it in Settings.

Optional: edit **`config.local.json`** (created from `config.example.json` on first launch) to
add your hotspot's WiFi name/password, which adds a second, WiFi-join QR code to the TV
display so guests don't have to type a password.

If one of your library's provider folders names its files "Title - Artist" instead of the
usual "Artist - Title" (most rips get this right on their own, and a correct pair of
embedded ARTIST/TITLE tags is detected and corrects it automatically), add it to
`channelParserRules` in `config.local.json`, keyed by that folder's exact name:
`"channelParserRules": { "Some Provider Folder": { "order": "title-artist" } }`. (The older
`"channelFilenameOrder": { "Some Provider Folder": "title-artist" }` form still works.)

For a folder with messier names, the same entry takes more rules. A folder without an
entry is parsed exactly as before, and no rescan is needed (parsing re-runs on every boot):

| Rule | Effect |
|---|---|
| `order` | `"title-artist"` or `"artist-title"` for the whole folder |
| `orderExceptions` | `{ "<filename prefix>": "artist-title" }` for single files that break the folder's order |
| `compilationThresholdMinutes` | files longer than this become `Channel: <folder>` / `Compilation: <name>` |
| `compilationsIncluded` | `false` leaves those compilations out of the library entirely |
| `splitOutsideBrackets` | ignore a ` - ` inside `(...)`/`[...]` when splitting artist/title |
| `stripTrailingNoise` | phrases to cut from the end of the filename, e.g. `["HIQH QUALITY", "plus Lirik"]` |
| `artistSuffixesToStrip` | phrases to cut from the end of the artist, e.g. `["Acoustic Piano", "Piano"]` |
| `normalizeFullwidth` | turn Windows-safe full-width characters (`＂`, `＊`) back into `"`, `*` |
| `ignoreProbedArtist` | never fall back to the file's ARTIST tag (for providers that put their brand there) |

## Linux

Developed on Fedora with GNOME. Besides Node.js 18+, install:

```sh
sudo dnf install nodejs mpv ffmpeg-free yt-dlp zenity python3-gobject gtk3 libappindicator-gtk3 gnome-shell-extension-appindicator
gnome-extensions enable appindicatorsupport@rgcjonas.gmail.com   # after logging out and back in
```

Then run `./launch.sh`. The first run installs the npm packages and the headless Chromium
that draws the TV screen's text (after a manual `npm install`, add it with
`npx playwright install chromium`). The first time it asks for your song folder and saves it in
`~/.config/karaoke-app/media-dir` (edit or delete that file to change it; the `MEDIA_DIR`
environment variable overrides it). `scripts/linux/install-desktop-entry.sh` adds a
"Karaoke" icon to the app grid.

A tray icon offers: open control center, show admin PIN, rescan library, optimize library,
open config file, and quit (stops the server and mpv). Without the GNOME extension a small
window with the same buttons appears instead. The server log is
`~/.local/state/karaoke-app/server.log`.

- **Hotspot:** the app only detects it. Turn it on yourself (Settings > Wi-Fi > Turn On
  Wi-Fi Hotspot) or put the host and phones on the same network.
- **Phones can't connect?** Open the port in the firewall. On your own hotspot, Fedora
  blocks it by default: `sudo firewall-cmd --zone=nm-shared --add-port=3000/tcp`. On an
  ordinary network, leave out `--zone=nm-shared`. Add `--permanent` and run it again to keep it.

## Running it directly (for development)

```sh
npm install
MEDIA_DIR="D:/Karaoke" npm start   # PowerShell: $env:MEDIA_DIR="D:/Karaoke"; npm start
```

Then open `http://localhost:3000/` (control center) yourself. Without `MEDIA_DIR` the server
still starts, just with an empty song library. mpv (see prerequisites above) is spawned
automatically as the TV-side window — no separate URL to open for that.

## Admin controls

There's no login system — a random 4-digit PIN is generated each time the server starts and
printed to the console (also shown in the control center's QR modal). Anyone who enters it
gets a token that unlocks reordering the queue, restricting queue/playback controls to admins
only, and adjusting playback speed/key. This is a courtesy gate for people already in the
room, not real access control.

## Running the tests

```sh
npm test
python3 -m unittest discover -s scripts/linux   # Linux tray host
```

## More detail

`plan.md` is the full design document (architecture, decisions, and their reasoning);
`CLAUDE.md` is a working-notes summary aimed at an AI assistant picking up this codebase, but
is equally useful as a terse technical reference for a human.
