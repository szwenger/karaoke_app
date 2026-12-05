const os = require('node:os');
const QRCode = require('qrcode');

// Best-effort LAN URL for phones to reach this server, so a scannable QR
// code can be shown alongside the admin PIN — on mpv's own generated idle
// screen (src/idleScreen.js) and in the control center's in-app QR modal.
// Tries the platform adapter's hotspot detection first (the IP it
// already knows how to find, see platform/windows.js), then falls back to
// scanning network interfaces directly for any non-internal IPv4 address —
// useful when phones join an existing LAN/WiFi network rather than a
// device-hosted hotspot.
// APIPA/link-local (RFC 3927) — assigned automatically when DHCP fails, only
// ever reachable from the exact same link. Found via real testing: on a
// machine with a VPN adapter (Tailscale) that had no real LAN connection
// active, the naive "first non-internal IPv4" scan picked a 169.254.x.x
// address, which no phone could ever actually reach. Must be excluded, not
// just deprioritized.
function isLinkLocal(address) {
  return address.startsWith('169.254.');
}

// Also found via real testing: excluding link-local wasn't enough on its
// own — this dev machine has a WSL/Hyper-V vEthernet adapter (172.30.80.1)
// that's just as unreachable from a phone as the Tailscale address was, and
// object key order put it ahead of the real Wi-Fi adapter. Interface name
// is a much stronger signal than address-range guessing here, so: collect
// every non-internal, non-link-local IPv4 candidate, prefer ones whose
// interface name doesn't look virtual, and only fall back to a
// virtual-looking one if that's genuinely all there is.
const VIRTUAL_ADAPTER_NAME_PATTERN = /virtual|vEthernet|Hyper-V|WSL|Loopback|Tailscale|VPN|Docker|VMware|VirtualBox|^virbr\d|^br-[0-9a-f]|^veth|^tun\d/i;

function collectCandidateAddresses(networkInterfaces) {
  const candidates = [];
  for (const [name, iface] of Object.entries(networkInterfaces())) {
    for (const addr of iface || []) {
      if (addr.family === 'IPv4' && !addr.internal && !isLinkLocal(addr.address)) {
        candidates.push({ name, address: addr.address });
      }
    }
  }
  return candidates;
}

async function resolveDisplayUrl(platform, port, { networkInterfaces = os.networkInterfaces } = {}) {
  try {
    const info = await platform.startHotspotOrGetNetworkInfo();
    if (info?.ip) return `http://${info.ip}:${port}`;
  } catch {
    // fall through to interface scan
  }
  const candidates = collectCandidateAddresses(networkInterfaces);
  const preferred = candidates.find((c) => !VIRTUAL_ADAPTER_NAME_PATTERN.test(c.name));
  const chosen = preferred || candidates[0];
  return chosen ? `http://${chosen.address}:${port}` : null;
}

// Escapes the characters the WIFI: QR payload format treats as delimiters
// (backslash itself, plus ; , " :) per the de-facto spec, so a real-world
// SSID/password containing any of them doesn't corrupt the payload.
function escapeWifiField(value) {
  return String(value).replace(/([\\;,":])/g, '\\$1');
}

// A WiFi-join QR only ever joins the network — there's no way to chain it
// into also opening a URL afterward, confirmed not just assumed (no scanner
// behavior does that for a WIFI: payload). This is why the app-join QR
// above and this one are shown side by side on the idle display rather than
// combined into one code.
function buildWifiQrPayload(ssid, password) {
  return `WIFI:T:WPA;S:${escapeWifiField(ssid)};P:${escapeWifiField(password)};;`;
}

// Computed once at boot, not per-request — matches "PIN generated at boot"
// in plan.md, and the IP isn't expected to change mid-session. Restarting
// the server (which also regenerates the PIN) is how you refresh this.
//
// ssid/password come from launch.bat's one-time WIFI_SSID/WIFI_PASSWORD
// prompt (see CLAUDE.md) — there's no clean scriptable way to read Windows
// Mobile Hotspot's actual credentials back out, so this is manual input
// rather than autodetected the way the IP above is.
async function buildHostInfo(platform, port, adminAuth, { ssid, password, ...opts } = {}) {
  const url = await resolveDisplayUrl(platform, port, opts);
  const qrDataUrl = url ? await QRCode.toDataURL(url) : null;
  const wifiQrDataUrl = ssid && password ? await QRCode.toDataURL(buildWifiQrPayload(ssid, password)) : null;
  return { pin: adminAuth.getPin(), url, qrDataUrl, wifiQrDataUrl, ssid: wifiQrDataUrl ? ssid : null };
}

module.exports = { resolveDisplayUrl, buildHostInfo, buildWifiQrPayload, escapeWifiField };
