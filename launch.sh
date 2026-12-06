#!/usr/bin/env bash
# Linux counterpart of launch.bat: find the song folder, seed config.local.json,
# then hand off to the tray host (scripts/linux/tray.py).
set -euo pipefail

cd "$(dirname "$(readlink -f "$0")")"

# --desktop (passed by the app-grid entry): there is no terminal, so anything
# the user has to know must appear as a dialog.
desktop=""
if [ "${1:-}" = --desktop ]; then desktop=1; fi

fail() {
  echo "$1" >&2
  if [ -n "$desktop" ]; then
    zenity --error --no-markup --title=Karaoke --text="$1" 2>/dev/null || notify-send Karaoke "$1" || true
  fi
  exit 1
}

# An installed package: the app folder is read-only, so everything the app
# writes goes to per-user folders, and Node comes with the package.
packaged=""
if [ -f packaged ]; then
  packaged=1
  export KARAOKE_CONFIG_PATH="${KARAOKE_CONFIG_PATH:-${XDG_CONFIG_HOME:-$HOME/.config}/karaoke-app/config.local.json}"
  export KARAOKE_DATA_DIR="${KARAOKE_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/karaoke-app}"
  export KARAOKE_CACHE_DIR="${KARAOKE_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/karaoke-app}"
  export KARAOKE_LOG_DIR="${KARAOKE_LOG_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/karaoke-app/logs}"
  export PATH="$PWD/runtime/bin:$PATH"
fi

export PORT="${PORT:-3000}"
saved_dir_file="${XDG_CONFIG_HOME:-$HOME/.config}/karaoke-app/media-dir"
media_dir="${MEDIA_DIR:-}"

pick_folder() {
  local picked=""
  if [ -n "${WAYLAND_DISPLAY:-}${DISPLAY:-}" ] && command -v zenity >/dev/null; then
    picked="$(zenity --file-selection --directory --title='Select your karaoke song folder' 2>/dev/null)" || picked=""
  fi
  if [ -z "$picked" ] && [ -t 0 ]; then
    read -r -p 'Enter the path to your karaoke song folder: ' picked || picked=""
  fi
  printf '%s' "$picked"
}

if [ -z "$media_dir" ]; then
  if [ -s "$saved_dir_file" ]; then
    media_dir="$(<"$saved_dir_file")"
  else
    media_dir="$(pick_folder)"
    if [ -n "$media_dir" ]; then
      mkdir -p "$(dirname "$saved_dir_file")"
      printf '%s\n' "$media_dir" >"$saved_dir_file"
      echo "Saved as your song folder in $saved_dir_file (edit or delete that file to change it)."
    fi
  fi
fi

# An unplugged drive keeps its saved path: the server starts with what it has,
# and the next launch finds the drive again.
if [ -n "$media_dir" ] && [ ! -d "$media_dir" ]; then
  echo "Warning: the song folder '$media_dir' is not available right now." >&2
fi
export MEDIA_DIR="$media_dir"

config_file="${KARAOKE_CONFIG_PATH:-config.local.json}"
if [ ! -f "$config_file" ]; then
  mkdir -p "$(dirname "$config_file")"
  cp config.example.json "$config_file"
  echo "Created $config_file - edit it to add your hotspot WiFi name/password for a WiFi-join QR code (optional)."
fi

if [ "${KARAOKE_DRY_RUN:-}" = 1 ]; then
  printf 'MEDIA_DIR=%s\n' "$MEDIA_DIR"
  exit 0
fi

command -v node >/dev/null || fail 'Node.js was not found. Install it with: sudo dnf install nodejs'

if [ -n "$packaged" ]; then
  # Chromium isn't in the package. The stamp proves a download ran to the end;
  # the browser itself lives in Playwright's cache, which may be cleared. Either
  # one missing means downloading (again).
  playwright_version="$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' node_modules/playwright/package.json 2>/dev/null | head -n 1)" || playwright_version=""
  stamp="$KARAOKE_DATA_DIR/chromium-$playwright_version"
  browser_present='process.exit(require("node:fs").existsSync(require("playwright").chromium.executablePath()) ? 0 : 1)'
  if [ ! -f "$stamp" ] || ! node -e "$browser_present" 2>/dev/null; then
    if [ -n "$desktop" ]; then notify-send Karaoke 'First start: downloading the TV screen renderer, this takes a few minutes.' || true; fi
    if node node_modules/playwright/cli.js install chromium; then
      mkdir -p "$KARAOKE_DATA_DIR"
      : >"$stamp"
    else
      echo 'Warning: could not download Chromium; the TV screen will have no text overlay.' >&2
    fi
  fi
elif [ ! -d node_modules ]; then
  if [ -n "$desktop" ]; then notify-send Karaoke 'First start: installing, this takes a few minutes.' || true; fi
  npm install || fail "npm install failed. Run ./launch.sh in a terminal in $PWD to see why."
  # The headless browser that draws the TV screen's text; the app runs without it.
  npx playwright install chromium || echo 'Warning: could not download Chromium; the TV screen will have no text overlay.' >&2
fi

# A missing AppIndicator library is fine: tray.py then shows a window instead.
if python3 -c 'import gi; gi.require_version("Gtk", "3.0"); from gi.repository import Gtk' >/dev/null 2>&1; then
  exec python3 scripts/linux/tray.py
fi

if [ -n "$desktop" ]; then
  fail 'The tray needs python3-gobject and gtk3. Install them with: sudo dnf install python3-gobject gtk3'
fi
echo 'GTK for Python not found (python3-gobject, gtk3); running in this terminal instead.' >&2

# A second server would take over the running one's mpv socket. The lock is the
# one tray.py takes, and covers the boot scan, when the port isn't open yet.
if [ -n "${XDG_RUNTIME_DIR:-}" ]; then
  lock_file="$XDG_RUNTIME_DIR/karaoke-app.lock"
else
  lock_file="${TMPDIR:-/tmp}/karaoke-app-$(id -u).lock"
fi
exec 9>>"$lock_file"
if ! flock -n 9 || node -e 'require("node:http").get({ host: "localhost", port: process.argv[1], path: "/api/queue", timeout: 2000 }, () => process.exit(0)).on("error", () => process.exit(1)).on("timeout", () => process.exit(0))' "$PORT"; then
  echo "The karaoke app is already starting or running (port $PORT)."
  xdg-open "http://localhost:$PORT/" || true
  exit 0
fi

exec node src/server.js
