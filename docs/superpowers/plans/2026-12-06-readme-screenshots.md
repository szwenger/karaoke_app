# README Screenshots Implementation Plan

**Goal:** show what the app looks like in the README.
**Spec:** docs/superpowers/specs/2026-12-06-readme-screenshots-design.md
**Global constraints:** invented songs only; temporary library/state; fake join address;
capture script stays out of the repo; no app code changes; no push.
**Review focus:** real PIN/Wi-Fi/LAN address visible in an image; broken image links; mpv left running.

### Task 1: Capture and document
- [ ] Generate placeholder videos in a temp folder.
- [ ] Capture `docs/screenshots/{search,queue,admin-settings,control-center,tv-idle}.png`
      from a throwaway server (temporary real mpv, one IPC connection, muted).
- [ ] Look at every image.
- [ ] Add a "Screenshots" section to README.md below the intro.
- [ ] Check links resolve, no mpv is left running, commit.
