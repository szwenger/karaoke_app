<div align="center">

<img src="docs/img/icon.png" width="96" alt="Karaoke Queue app icon, a white microphone on a purple square">

# Karaoke Queue

**Turn any TV and a folder of songs into a party karaoke night. Guests scan a QR code and queue from their phones.**

[![Release](https://img.shields.io/badge/release-latest-blue)](../../releases/latest)
[![Platform](https://img.shields.io/badge/platform-Windows%20%C2%B7%20Linux-lightgrey)](#platform-support)
[![Node](https://img.shields.io/badge/node-%E2%89%A5%2020-green)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow)](LICENSE)

<img src="docs/screenshots/control-center.png" width="820" alt="Desktop control center with search results beside the queue">

</div>

## Why

Karaoke apps want accounts, subscriptions or a stream of whatever they licensed. This one plays
**your own song files** through [mpv](https://mpv.io/) on one computer, and every guest controls
it from their own phone browser with nothing to install. It runs on your network, with no
cloud and no sign-up.

Need songs to sing? Its sister project [Karaoke Companion](https://github.com/szwenger/karaoke_companion)
turns ordinary songs into karaoke videos.

## See it

| Guests, on their phones | | |
|:---:|:---:|:---:|
| <img src="docs/screenshots/search.png" width="220" alt="Song search on a phone, with matching songs and add buttons"> | <img src="docs/screenshots/queue.png" width="220" alt="Queue with playback controls and the now-playing bar"> | <img src="docs/screenshots/admin-settings.png" width="220" alt="Admin settings sheet"> |
| **Search** the library | **Queue** and playback controls | **Admin** settings for the host |

| On the TV, when nothing is playing |
|:---:|
| <img src="docs/screenshots/tv-idle.png" width="520" alt="TV idle screen with the next songs and a join QR code"> |
| **Idle screen** with the next songs and a join QR code |

*All songs and artists shown are fictional.*

## Contents

- [See it](#see-it)
- [Features](#features)
- [Platform support](#platform-support)
- [Requirements](#requirements)
- [Installation](#installation)
- [Usage](#usage)
- [Configuration](#configuration)
- [Admin controls and security](#admin-controls-and-security)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [License](#license)

## Features

**For guests**

- Fast search across your local library, including Latin-letter queries for Russian titles
- A shared, live-updating queue with a now-playing bar
- Lyrics, plus optional favorites, recommendations, party statistics and an A–Z artist catalogue
- English, German and Russian interface, with light and dark themes
- Installable as a web app, but works straight from the browser

**For the host**

- Live key and speed changes during a song
- Admin PIN, with optional restrictions on queue, playback and download controls
- Mode presets and detailed feature toggles in the settings panel
- A TV idle screen with join and Wi-Fi QR codes
- Optional YouTube search and download for songs missing from your library
- A system tray icon to open the control center, show the PIN or quit

Several of these features are off by default. An admin can enable them in **Settings**.

## Platform support

| Platform | Status |
|---|---|
| Windows | Supported (installer or from source) |
| Linux | Supported, developed on Fedora with GNOME. Testing with a real TV, phones and hotspot is still pending. |
| macOS | Not supported yet |

## Requirements

| Software | Purpose | Required |
|---|---|---|
| [Node.js](https://nodejs.org/) 20 or later | Runs the server | Yes |
| [mpv](https://mpv.io/) with `librubberband` | Video playback and key changes | Yes |
| [ffmpeg and ffprobe](https://ffmpeg.org/) | Song metadata, thumbnails and the idle screen | Yes |
| [yt-dlp](https://github.com/yt-dlp/yt-dlp) | YouTube search and download | No |

You also need a folder of karaoke files (`.mkv`, `.mp4` or `.m4a`), ideally named
`Artist - Title.ext`.

**No karaoke files yet?** [Karaoke Companion](https://github.com/szwenger/karaoke_companion) makes them
from your songs: it removes the vocals, finds the lyrics and highlights every word in time. Choose your
song folder as its `library` folder, and new songs are saved right where Karaoke Queue looks for them.

## Installation

### From a release (Windows, 64-bit)

Download `karaoke-queue-<version>-setup.exe` from the
[Releases page](https://github.com/szwenger/karaoke_app/releases) and run it. It installs for
your user only (no administrator rights) and includes Node.js, mpv, ffmpeg and yt-dlp. Setup asks
for your song folder; then start **Karaoke Queue** from the Start menu.

To update, run the setup of a newer version: it finds the existing install, closes the app and keeps
your settings. The control center on the host computer also tells you when a new version is out.

The installer is not code-signed, so Windows SmartScreen may say "unknown publisher": choose
**More info**, then **Run anyway**. The first start downloads the TV screen's text renderer
(about 300 MB, once); without an internet connection the app still runs and tries again next
time.

An installed copy keeps its files outside the install folder, so updating or uninstalling never
removes them:

| Content | Folder |
|---|---|
| `config.local.json` | `%APPDATA%\karaoke-app\` |
| Settings, favorites, statistics, fallback downloads | `%LOCALAPPDATA%\karaoke-app\data\` |
| Caches (thumbnails, song scan) | `%LOCALAPPDATA%\karaoke-app\cache\` |
| Logs | `%LOCALAPPDATA%\karaoke-app\logs\` |

### From a release (Linux, x86_64)

Download the package for your distribution from the
[Releases page](https://github.com/szwenger/karaoke_app/releases), then install it from the
folder you saved it in:

```sh
sudo dnf install ./karaoke-queue-*.rpm   # Fedora
sudo apt install ./karaoke-queue_*.deb   # Ubuntu and Debian-based systems
```

Start **Karaoke** from the app grid, or run `karaoke-queue`. Node.js is included, and the
package manager installs mpv and ffmpeg. The first start downloads the TV screen's text
renderer; without an internet connection the app still runs and tries again next time.

For a tray icon on GNOME, log out and back in and enable the AppIndicator extension (see
[Linux](#linux) below). Without it, a small window offers the same actions.

An installed copy keeps its files in your home folder:

| Content | Folder |
|---|---|
| `config.local.json` | `~/.config/karaoke-app/` |
| Settings, favorites, statistics, fallback downloads | `~/.local/share/karaoke-app/` |
| Caches (thumbnails, song scan) | `~/.cache/karaoke-app/` |
| Logs | `~/.local/state/karaoke-app/` |

### From source

First, get the code:

```sh
git clone https://github.com/szwenger/karaoke_app.git
cd karaoke_app
```

#### Windows

1. Install the requirements, for example with `winget`:
   ```powershell
   winget install OpenJS.NodeJS shinchiro.mpv Gyan.FFmpeg yt-dlp.yt-dlp
   ```
   mpv does not need to be on your `PATH`. `ffmpeg`, `ffprobe` and `yt-dlp` do.
2. Install the app's dependencies:
   ```powershell
   npm install
   npx playwright install chromium
   ```
   Chromium draws the text overlay on the TV screen. The app runs without it.
3. Double-click **`launch.bat`**.

#### Linux

1. Install the requirements (Fedora):
   ```sh
   sudo dnf install nodejs mpv ffmpeg-free yt-dlp zenity python3-gobject gtk3 libappindicator-gtk3 gnome-shell-extension-appindicator
   ```
2. Log out and back in, then enable tray icons:
   ```sh
   gnome-extensions enable appindicatorsupport@rgcjonas.gmail.com
   ```
   Without the extension, a small window with the same actions appears instead.
3. Start the app. The first run installs its dependencies, which takes a few minutes:
   ```sh
   ./launch.sh
   ```
4. Optional: add a "Karaoke" icon to the app grid:
   ```sh
   scripts/linux/install-desktop-entry.sh
   ```

## Usage

1. **Choose your song folder.** The Windows setup or the first start asks for it. You can change it
   any time under **Settings** in the control center.
2. **Use the control center.** It opens in your browser and is meant for the host computer.
3. **Set up the TV.** Move the fullscreen mpv window to the TV. It shows a join QR code while
   nothing is queued and switches to the video as soon as a song starts.
4. **Invite guests.** Phones join the same Wi-Fi network or hotspot, then scan the QR code.
5. **Sing.** Guests search and add songs. If a song is missing, **Search YouTube** can download
   it into your library and queue it. An admin can restrict or disable this.

> **Song rights:** The app comes without songs, downloads or lyrics. You are responsible for having
> the right to use what you play, and what you or your guests download with the YouTube search. The
> same goes for lyrics, which the app looks up on public websites when a song is downloaded. For
> events outside your home you may also need a public performance license.

## Configuration

### Song folder

On the host computer, open **Settings > Setup on this computer** and choose **Change…** next to
**Song folder**. By hand:

| Platform | Saved in | To change it |
|---|---|---|
| Windows | The `MEDIA_DIR` user environment variable | `setx MEDIA_DIR "D:\Karaoke"` |
| Linux | `~/.config/karaoke-app/media-dir` | Edit or delete the file |

On Linux, setting `MEDIA_DIR` for a single run overrides the saved folder.

### `config.local.json`

The Wi-Fi name and password are also in **Settings** on the host computer. Edits to the file itself
apply on the next start.

The launcher creates this file from [`config.example.json`](config.example.json) on first
start. In a source checkout it sits in the project folder and is ignored by Git; an installed
package keeps it in `%APPDATA%\karaoke-app\` on Windows and `~/.config/karaoke-app/` on Linux.

| Key | Purpose |
|---|---|
| `wifiSsid`, `wifiPassword` | Adds a Wi-Fi join QR code to the TV screen |
| `defaultSettings` | Starting values for settings. Changes made in the app take precedence. |
| `channelParserRules` | Per-folder filename parsing rules (see below) |

### Filename parsing rules

If a folder names its files differently from `Artist - Title`, add a rule keyed by the
folder's exact name:

```json
"channelParserRules": {
  "Some Provider Folder": { "order": "title-artist" }
}
```

Folders without a rule are parsed as usual. Changes apply on the next start without a rescan.
The older `channelFilenameOrder` key still works.

| Rule | Effect |
|---|---|
| `order` | `"title-artist"` or `"artist-title"` for the whole folder |
| `orderExceptions` | `{ "<filename prefix>": "artist-title" }` for single files that break the folder's order |
| `compilationThresholdMinutes` | Files longer than this become `Channel: <folder>` / `Compilation: <name>` |
| `compilationsIncluded` | `false` leaves those compilations out of the library |
| `splitOutsideBrackets` | Ignore a ` - ` inside `(...)` or `[...]` when splitting artist and title |
| `stripTrailingNoise` | Phrases to cut from the end of the filename, e.g. `["HIQH QUALITY", "plus Lirik"]` |
| `artistSuffixesToStrip` | Phrases to cut from the end of the artist, e.g. `["Acoustic Piano", "Piano"]` |
| `normalizeFullwidth` | Turn Windows-safe full-width characters (`＂`, `＊`) back into `"` and `*` |
| `ignoreProbedArtist` | Never fall back to the file's `ARTIST` tag |

## Admin controls and security

There are no user accounts. A random 4-digit PIN is generated at every start. You can read it
from the tray menu or the console. The join QR dialog can show it too, if you turn that on in the
settings. The control center on the host computer is signed in automatically.

> **Important:** The PIN is a courtesy gate for people already in the room, not real access
> control. The app uses plain HTTP and is designed for a private network or hotspot. Do not
> expose it to the internet.

## Troubleshooting

**Phones can't connect (Linux).** Open the port in the firewall. On your own hotspot, Fedora
blocks it by default:

```sh
sudo firewall-cmd --zone=nm-shared --add-port=3000/tcp
```

On an ordinary network, leave out `--zone=nm-shared`. To keep the rule after a restart, also
run the command with `--permanent`.

**No hotspot (Linux).** The app only detects a hotspot. Turn it on under
**Settings > Wi-Fi > Turn On Wi-Fi Hotspot**, or put the host and phones on the same network.

**Server log (Linux).** See `~/.local/state/karaoke-app/server.log`.

**Key changes do nothing.** Check that your mpv build includes `librubberband`:
`mpv --af=help` should list `rubberband`.

## Development

Run the server directly:

```sh
npm install
MEDIA_DIR="/path/to/songs" npm start   # PowerShell: $env:MEDIA_DIR="D:/Karaoke"; npm start
```

Then open `http://localhost:3000/`. This also starts a fullscreen mpv window. Without
`MEDIA_DIR`, the library is empty.

Run the tests:

```sh
npm test
python3 -m unittest discover -s scripts/linux   # Linux tray host
```

Further reading:

- [`docs/product-spec.md`](docs/product-spec.md): what the app does and for whom
- [`docs/`](docs/): detailed notes on playback, the launchers, the frontend and testing

## License

Released under the [MIT License](LICENSE). The bundled fonts are licensed under the SIL Open Font License 1.1 ([Manrope](assets/fonts/OFL-Manrope.txt), [Space Mono](assets/fonts/OFL-SpaceMono.txt), [Unbounded](assets/fonts/OFL-Unbounded.txt)). Third-party libraries keep their own licenses.
