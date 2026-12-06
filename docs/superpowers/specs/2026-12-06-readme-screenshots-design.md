# README screenshots (design, approved 2026-12-06)

**Why:** someone landing on the repo should see what the app looks like.

**Goals:** a "Screenshots" section under the README intro, images in `docs/screenshots/`:
phone-sized search, queue with a song playing, admin settings; desktop control center.
English, dark theme.

**Constraints:** made-up artists and songs with generated videos (no third-party artwork).
Temporary library, settings and stats; real `data/` untouched. No real PIN, Wi-Fi details
or LAN address visible.

**Approaches:** (1) scripted capture with the installed Chromium: repeatable, picked.
(2) By hand on a phone: more authentic, more work, hard to redo consistently.

**TV screen:** first left out; the owner then allowed a temporary real session, so it may be
added if mpv can capture it over its single IPC connection.

**Non-goals:** committing the capture script, pushing the branch, any app code change.
