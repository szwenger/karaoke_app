#!/usr/bin/env bash
# Installs a built package in a throwaway container, starts the server as an
# ordinary user and checks that nothing gets written into the install folder.
#
#   CI=true scripts/packaging/smoke-test.sh dist/<package>.rpm|.deb   (as root)
set -euo pipefail

if [ "${CI:-}" != true ]; then
  echo 'smoke-test.sh installs a package and starts the real server; run it only in a throwaway CI container (CI=true).' >&2
  exit 1
fi

pkg="$(readlink -f "$1")"
app=/usr/lib/karaoke-queue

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

runuser -u smoke -- env HOME=/home/smoke KARAOKE_DRY_RUN=1 karaoke-queue --desktop

runuser -u smoke -- env HOME=/home/smoke PORT=3999 bash -euo pipefail -s <<'SERVER'
cd /usr/lib/karaoke-queue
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
    await sleep(1000);
  }
  main().catch((err) => { console.error(err.message); process.exit(1); });
'
SERVER

if [ "$(listing)" != "$before" ]; then
  echo "The install folder $app changed while the app ran." >&2
  exit 1
fi
test -s /home/smoke/.local/share/karaoke-app/settings.json
echo 'Smoke test passed.'
