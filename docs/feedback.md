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

### 1.2 Add queue fairness

A shared FIFO queue can easily be dominated by one enthusiastic guest.

Consider queue modes:

- FIFO
- Round-robin by singer
- Maximum N queued songs per singer
- One active song per singer

Round-robin should probably be the default once singer identities exist.

The goal is to prevent "whoever taps fastest controls the night".

### 1.3 Show queue position and ETA

Guests should be able to see:

- Their position in the queue.
- Approximate time until their song.
- Number of songs ahead of them.

Example:

> You're #4 in the queue  
> Approximately 12 minutes until your turn.

This can be based on known media durations and does not need to be perfectly accurate.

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

### 4.4 Consider a random/surprise mode

A "Surprise me" action could pick a random suitable song from the library.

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

The library should also prevent the same downloaded track from being imported multiple times.

### 5.4 Make imported metadata editable

After a YouTube download, allow users to correct:

- Title
- Artist
- Artwork, if supported

The automatic MusicBrainz/Yandex metadata lookup is useful, but automated metadata will not always be correct.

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

### 6.1 Persist admin state per device

The host laptop should automatically be an admin.

A trusted admin phone could enter the PIN once and remain admin until the session ends.

> **Confirmed by the project owner, not just a reviewer guess:** specifically, the
> control-center browser tab that `launch.bat` opens on the host machine itself should
> open already in admin mode, with no PIN step — that machine running the server is
> inherently trusted. (2026-09-09)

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

A full Windows service is probably unnecessary initially.

A system tray application would provide a good middle ground:

- Open Control Center
- Show QR
- Open karaoke folder
- Settings
- Restart server
- Exit

The console can remain available for diagnostics.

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

### P0 — Before release to strangers

1. Real party-scale hardware test with ~10 phones.
2. Connection loss/reconnection handling.
3. Singer identity.
4. Queue fairness.
5. Duplicate detection.
6. Clear error states.
7. Host tray application.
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

### P2 — Expansion

19. Duets.
20. Song requests/moderation.
21. Multiple rooms.
22. Linux support.
23. macOS support.
24. More sophisticated admin roles.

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
