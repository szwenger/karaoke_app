# Release packaging

## Intent

Publish versions of Karaoke Queue on GitHub Releases as installable packages, so a host can
install it without cloning the repo. Windows and Linux; macOS only if it can be done without
a Mac to test on.

Assumed audience (not confirmed by the owner): someone who can install an app but is not a
developer.

## Approaches

1. **Thin native installer per platform around the current app (chosen).** Small packages,
   little code change. Each platform needs its own packaging files.
2. **Electron around the server.** More uniform packages and could replace the separate
   Chromium download, but a much bigger change and much larger packages.
3. **Archive plus manual dependency install.** Least work, but not a real installer.

## Stages

Each stage gets its own plan and produces something usable.

| Stage | Result |
|---|---|
| 1. Linux | Per-user data folders, `.rpm` and `.deb`, draft GitHub release from a version tag |
| 2. Windows | Setup `.exe` bundling Node, reusing `scripts/tray.ps1`; mpv, ffmpeg and yt-dlp fetched at install time |
| 3. macOS | `platform/mac.js`, a launcher and an app bundle built on CI, labelled experimental |

Stage 1 is done (`v0.1.0`). Stages 2 and 3 continue on Windows:
[`2026-12-06-windows-and-mac-installers-handover.md`](2026-12-06-windows-and-mac-installers-handover.md).

## Decisions

- Packages bundle the official Node runtime. Playwright needs Node 20 or later, newer than
  some distributions ship.
- mpv, ffmpeg and yt-dlp are not bundled. Linux packages declare them as dependencies.
- Chromium is downloaded on first start into the user's cache. The app runs without it.
- A source checkout behaves as before: data stays in the repo folder. Only installed packages
  use per-user folders, so nothing needs migrating. An installed copy starts with fresh data.
- Releases are created as drafts. A person publishes them.
- x86_64 only.

## Non-goals

Code signing, notarization, auto-update, Flatpak or AppImage, arm64, and changing the
repository's visibility. While the repo is private, only collaborators can download releases.
