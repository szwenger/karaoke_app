const os = require('node:os');
const QRCode = require('qrcode');

// Best-effort LAN URL for phones to reach this server, so the host-display
// page (public/host.html) can show a scannable QR code alongside the admin
// PIN. Tries the platform adapter's hotspot detection first (the IP it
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
const VIRTUAL_ADAPTER_NAME_PATTERN = /virtual|vEthernet|Hyper-V|WSL|Loopback|Tailscale|VPN|Docker|VMware|VirtualBox/i;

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

// Computed once at boot, not per-request — matches "PIN generated at boot"
// in plan.md, and the IP isn't expected to change mid-session. Restarting
// the server (which also regenerates the PIN) is how you refresh this.
async function buildHostInfo(platform, port, adminAuth, opts = {}) {
  const url = await resolveDisplayUrl(platform, port, opts);
  const qrDataUrl = url ? await QRCode.toDataURL(url) : null;
  return { pin: adminAuth.getPin(), url, qrDataUrl };
}

module.exports = { resolveDisplayUrl, buildHostInfo };
