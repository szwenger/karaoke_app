# TV player

`KARAOKE_PLAYER=tv` makes the server play on a TV app instead of mpv. Default is mpv. The TV app is in `tv/`. Build it with JDK 17 and the Android SDK: `gradle assembleDebug` in that folder.

The app finds the server by asking every address in the home network for `/tv/info` on port 3000, and remembers it. Another address or port can be typed in on the TV.

The queue is kept in `data/queue.json` (`src/queuePersistence.js`), so it is still there after a server restart. The song that was playing starts again from the beginning. With mpv nothing is saved.

- **`src/tvPlayer.js`** offers the part of `MpvClient` that `PlaybackOrchestrator` and `PlaybackController` use. It remembers what the TV should show, so a TV that reconnects is simply told again. The messages are listed at the top of the file.
- **`src/tvMedia.js`** checks a song's formats and converts only the track the TV has no decoder for. Converted copies go to `tv/` in the cache folder, up to `KARAOKE_TV_CACHE_GB` (default 10), the ones used longest ago are deleted first. The next two songs in the queue are prepared ahead.
- **Screens**: the server builds them with `src/idleOverlayTemplates.js`, and the app shows `/tv/screen` in a transparent web view over the video. No Chromium is needed on the server. The idle video with its QR codes is played like a song.

## Behaviour
- No TV connected: songs stay in the queue. The first one starts when the app is opened.
- The TV disappears during a song: the song waits and continues at the same place. After 30 minutes it is given up, and the next song starts when the TV returns.
- A song fails: it is converted completely and continues at the same place. If that fails too, the "can't be played" screen shows for 4 seconds and the next song starts.
- Two TVs: the one opened last plays. One that only reconnects by itself doesn't take over.
- Anyone on the home network can connect as a TV, as with everything a guest can reach.

## Building the app

`gradle assembleDebug` in `tv/` (Gradle 8.9, Java 17, Android SDK). The release workflow builds `karaoke-tv.apk` and signs it with the key in the secrets `TV_KEYSTORE_BASE64` and `TV_KEYSTORE_PASSWORD`. Android only installs an update that is signed with the same key, so the key must never be replaced. A tag without the key fails; a run by hand builds an unsigned app.

## On a NAS

`Dockerfile` builds the server with Node, ffmpeg and yt-dlp, without mpv. `docker-compose.yml` is the install file. `scripts/packaging/test-container.sh <image>` checks an image, and the release workflow runs it.

- The song folder is read-only. Settings, queue, statistics, cache and YouTube downloads go into the data folder.
- `KARAOKE_ADMIN_PIN` (exactly 4 digits) sets the admin PIN. With it, nobody is admin without the PIN, not even on the NAS itself. The server doesn't start if it is empty or has another length.
- The song folder is set in the install file. Guest Wi-Fi can't be set.
- New songs: "Rescan library" in the admin settings on a phone, or a restart. A first scan that gets interrupted continues where it stopped.
- It uses the network of the NAS directly, so the QR code shows the right address. Port 3000, or set `PORT`. The app only finds port 3000 by itself.
