#!/usr/bin/env bash
# Adds "Karaoke" to the app grid, pointing at this checkout. Re-run after
# moving the folder.
set -euo pipefail

repo="$(cd "$(dirname "$(readlink -f "$0")")/../.." && pwd -P)"
apps_dir="${XDG_DATA_HOME:-$HOME/.local/share}/applications"

# Quoting per the Desktop Entry spec: Exec is double-quoted, its reserved
# characters need a backslash (itself doubled in the file), and % is %%.
exec_path="$(printf '%s' "$repo/launch.sh" | sed -e 's/[\\"`$]/\\\\&/g' -e 's/%/%%/g')"

mkdir -p "$apps_dir"
cat >"$apps_dir/karaoke-app.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Karaoke
Comment=Start the karaoke server and its tray icon
Exec="$exec_path" --desktop
Icon=$repo/public/icons/icon-512.png
Terminal=false
Categories=AudioVideo;
EOF
echo "Installed $apps_dir/karaoke-app.desktop"
