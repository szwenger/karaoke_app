#!/usr/bin/env bash
# Installs a built package in a throwaway container, starts the server and
# checks that nothing gets written into the install folder.
#
#   CI=true scripts/packaging/smoke-test.sh dist/<package>.rpm|.deb   (as root)
set -euo pipefail

if [ "${CI:-}" != true ]; then
  echo 'smoke-test.sh installs a package and starts the real server; run it only in a throwaway CI container (CI=true).' >&2
  exit 1
fi

pkg="$(readlink -f "$1")"
# Both overridable so test/smokeTest.test.js can run this against a fake install.
app="${KARAOKE_APP_DIR:-/usr/lib/karaoke-queue}"
user_home="${KARAOKE_SMOKE_HOME:-/home/smoke}"

# util-linux is only for runuser below; the minimal Fedora image lacks it.
case "$pkg" in
  *.rpm) dnf install -y "$pkg" util-linux ;;
  *.deb)
    apt-get update
    DEBIAN_FRONTEND=noninteractive apt-get install -y "$pkg"
    ;;
  *)
    echo "Not an .rpm or .deb: $pkg" >&2
    exit 1
    ;;
esac

command -v karaoke-queue
python3 -c 'import gi; gi.require_version("Gtk", "3.0"); from gi.repository import Gtk'

id smoke >/dev/null 2>&1 || useradd --create-home smoke
listing() { find "$app" -printf '%p %y %s %T@\n' | sort; }
before="$(listing)"

runuser -u smoke -- env HOME="$user_home" KARAOKE_DRY_RUN=1 karaoke-queue --desktop

# boot <home> [command that switches user...]: start the server the way the
# installed launcher sets it up, change a setting, stop it.
boot() {
  local home="$1"
  shift
  "$@" env HOME="$home" PORT=3999 KARAOKE_APP_DIR="$app" bash -euo pipefail -s <<'SERVER'
cd "$KARAOKE_APP_DIR"
export KARAOKE_CONFIG_PATH="$HOME/.config/karaoke-app/config.local.json"
export KARAOKE_DATA_DIR="$HOME/.local/share/karaoke-app"
export KARAOKE_CACHE_DIR="$HOME/.cache/karaoke-app"
export KARAOKE_LOG_DIR="$HOME/.local/state/karaoke-app/logs"
runtime/bin/node src/server.js </dev/null >"$HOME/server.log" 2>&1 &
server=$!
trap 'kill "$server" 2>/dev/null || true; wait "$server" 2>/dev/null || true; echo "--- server log"; cat "$HOME/server.log"' EXIT
runtime/bin/node -e '
  const base = `http://localhost:${process.env.PORT}`;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function main() {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const res = await fetch(`${base}/api/queue`).catch(() => null);
      if (res?.status === 200) break;
      if (Date.now() > deadline) throw new Error("server did not answer within 60 s");
      await sleep(500);
    }
    // Loopback is already admin (see src/auth.js).
    const res = await fetch(`${base}/api/settings`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ catalogueEnabled: true }),
    });
    if (res.status !== 200) throw new Error(`POST /api/settings answered ${res.status}`);
    if (process.env.KARAOKE_PLAYER === "tv") await checkTv();
    await sleep(1000);
  }
  // Connects like the TV app does and expects the idle video with its screen.
  async function checkTv() {
    const ws = new (require("ws"))(`${base.replace("http", "ws")}/tv`);
    const urls = {};
    ws.on("message", (data) => { const m = JSON.parse(data); if (m.url) urls[m.type] = m.url; });
    await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    ws.send(JSON.stringify({ type: "hello", id: "smoke" }));
    for (let i = 0; i < 40 && !(urls.load && urls.screen); i += 1) await sleep(250);
    for (const type of ["load", "screen"]) {
      if (!urls[type]) throw new Error(`the TV got no ${type} message`);
      const res = await fetch(base + urls[type]);
      if (res.status !== 200 || (await res.arrayBuffer()).byteLength < 1000) throw new Error(`${type} answered ${res.status}`);
    }
    ws.close();
    console.log("TV player works.");
  }
  main().catch((err) => { console.error(err.message); process.exit(1); });
'
SERVER
  test -s "$home/.local/share/karaoke-app/settings.json"
}

boot "$user_home" runuser -u smoke --
# Again as root. The ordinary user can't write to the install folder anyway (and
# the app only logs a failed write), so a stray write only shows when it succeeds.
boot "$(mktemp -d)"
# Once more with the TV app as the player instead of mpv.
boot "$(mktemp -d)" env KARAOKE_PLAYER=tv

if [ "$(listing)" != "$before" ]; then
  echo "The install folder $app changed while the app ran." >&2
  exit 1
fi
echo 'Smoke test passed.'
