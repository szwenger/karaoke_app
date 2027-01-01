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
