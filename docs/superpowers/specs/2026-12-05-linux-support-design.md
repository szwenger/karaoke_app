# Linux support: short design

## Intent
Run the Windows-finished app on Linux (Fedora 44, GNOME Wayland) with a comparable
double-click experience, including a tray icon. Windows behaviour must not change.

## Goals
- Implement `platform/linux.js`.
- `launch.sh`: ask for the song folder once, seed `config.local.json`, start the tray.
- Tray icon with the Windows menu: Open control center, Show admin PIN, Rescan library,
  Optimize library, Open config file, Quit. Quit stops the server and mpv.
- Full test suite passes on Linux.
- CI runs the tests on Windows and Linux.

## Non-goals
- Starting or stopping the hotspot (detect only).
- A port of the splash window. The tray shows notifications instead.
- macOS.

## Constraints
- No `process.platform` branches outside `platform/index.js`.
- `platform/windows.js`, `launch.bat` and `scripts/*.ps1` / `*.vbs` stay untouched.
- Shared-code fixes are made only where Linux needs them and must be no-ops on Windows.
- No new npm dependencies.
- Nothing is pushed until the owner says so.

## Approaches (tray)
1. **Python 3 + GTK3 AppIndicator script (chosen).** Mirrors `tray.ps1` as a separate
   host process; libraries ship with Fedora. Needs the GNOME AppIndicator extension.
2. Node tray package: adds native or prebuilt-binary dependencies that Windows would
   also install.
3. Electron wrapper: far too heavy for one menu.

The owner asked for a tray icon "if possible" and left the method to the builder.

## Builder's calls
- Linux-only scripts live in `scripts/linux/`.
- The song folder is saved in `~/.config/karaoke-app/media-dir`; `MEDIA_DIR` overrides it.
- If the tray libraries are missing, `launch.sh` runs the server in the foreground.
- Windows tray, TV and hotspot behaviour needs one manual run on Windows before merging.
