const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveDisplayUrl, buildHostInfo, buildWifiQrPayload, escapeWifiField } = require('../src/hostInfo');
const { AdminAuth } = require('../src/auth');

test('resolveDisplayUrl prefers the platform adapter\'s hotspot IP when available', async () => {
  const platform = { startHotspotOrGetNetworkInfo: async () => ({ ip: '192.168.137.1' }) };
  const url = await resolveDisplayUrl(platform, 3000, { networkInterfaces: () => ({}) });
  assert.equal(url, 'http://192.168.137.1:3000');
});

test('resolveDisplayUrl falls back to scanning network interfaces when the adapter has no IP', async () => {
  const platform = { startHotspotOrGetNetworkInfo: async () => ({ ip: null, instructions: 'enable manually' }) };
  const networkInterfaces = () => ({
    'Loopback': [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
    'Wi-Fi': [{ family: 'IPv4', address: '192.168.0.5', internal: false }],
  });
  const url = await resolveDisplayUrl(platform, 3000, { networkInterfaces });
  assert.equal(url, 'http://192.168.0.5:3000');
});

test('resolveDisplayUrl skips link-local (169.254.x.x) addresses and keeps looking', async () => {
  // Regression: found via real testing on a machine with a VPN adapter
  // (Tailscale) and no active LAN connection — the naive "first
  // non-internal IPv4" scan picked a 169.254.x.x address, unreachable from
  // any other device.
  const platform = { startHotspotOrGetNetworkInfo: async () => ({ ip: null }) };
  const networkInterfaces = () => ({
    Tailscale: [{ family: 'IPv4', address: '169.254.83.107', internal: false }],
    'Wi-Fi': [{ family: 'IPv4', address: '192.168.0.5', internal: false }],
  });
  const url = await resolveDisplayUrl(platform, 3000, { networkInterfaces });
  assert.equal(url, 'http://192.168.0.5:3000');
});

test('resolveDisplayUrl returns null if every candidate is link-local', async () => {
  const platform = { startHotspotOrGetNetworkInfo: async () => ({ ip: null }) };
  const networkInterfaces = () => ({ Tailscale: [{ family: 'IPv4', address: '169.254.1.1', internal: false }] });
  const url = await resolveDisplayUrl(platform, 3000, { networkInterfaces });
  assert.equal(url, null);
});

test('resolveDisplayUrl prefers a real-looking adapter over a virtual one, regardless of scan order', async () => {
  // Regression: excluding link-local wasn't enough — this exact shape
  // (WSL/Hyper-V vEthernet ahead of the real Wi-Fi adapter in object key
  // order) picked an address no phone could reach.
  const platform = { startHotspotOrGetNetworkInfo: async () => ({ ip: null }) };
  const networkInterfaces = () => ({
    'vEthernet (WSL (Hyper-V firewall))': [{ family: 'IPv4', address: '172.30.80.1', internal: false }],
    'Wi-Fi': [{ family: 'IPv4', address: '192.168.0.5', internal: false }],
  });
  const url = await resolveDisplayUrl(platform, 3000, { networkInterfaces });
  assert.equal(url, 'http://192.168.0.5:3000');
});

test('resolveDisplayUrl falls back to a virtual-looking adapter if that is genuinely all there is', async () => {
  const platform = { startHotspotOrGetNetworkInfo: async () => ({ ip: null }) };
  const networkInterfaces = () => ({
    'vEthernet (WSL (Hyper-V firewall))': [{ family: 'IPv4', address: '172.30.80.1', internal: false }],
  });
  const url = await resolveDisplayUrl(platform, 3000, { networkInterfaces });
  assert.equal(url, 'http://172.30.80.1:3000');
});

test('resolveDisplayUrl falls back to interface scan if the adapter throws', async () => {
  const platform = { startHotspotOrGetNetworkInfo: async () => { throw new Error('no adapter support'); } };
  const networkInterfaces = () => ({ eth0: [{ family: 'IPv4', address: '10.0.0.7', internal: false }] });
  const url = await resolveDisplayUrl(platform, 3000, { networkInterfaces });
  assert.equal(url, 'http://10.0.0.7:3000');
});

test('resolveDisplayUrl returns null when nothing usable is found', async () => {
  const platform = { startHotspotOrGetNetworkInfo: async () => ({ ip: null }) };
  const url = await resolveDisplayUrl(platform, 3000, { networkInterfaces: () => ({}) });
  assert.equal(url, null);
});

test('buildHostInfo includes the current PIN and a QR data URL when a URL is found', async () => {
  const platform = { startHotspotOrGetNetworkInfo: async () => ({ ip: '192.168.137.1' }) };
  const adminAuth = new AdminAuth('4242');
  const info = await buildHostInfo(platform, 3000, adminAuth);
  assert.equal(info.pin, '4242');
  assert.equal(info.url, 'http://192.168.137.1:3000');
  assert.match(info.qrDataUrl, /^data:image\/png;base64,/);
});

test('buildHostInfo has no QR code when no URL is found', async () => {
  const platform = { startHotspotOrGetNetworkInfo: async () => ({ ip: null }) };
  const adminAuth = new AdminAuth('4242');
  const info = await buildHostInfo(platform, 3000, adminAuth, { networkInterfaces: () => ({}) });
  assert.equal(info.url, null);
  assert.equal(info.qrDataUrl, null);
});

test('escapeWifiField escapes backslash, semicolon, comma, quote, and colon', () => {
  assert.equal(escapeWifiField('back\\slash'), 'back\\\\slash');
  assert.equal(escapeWifiField('a;b,c"d:e'), 'a\\;b\\,c\\"d\\:e');
  assert.equal(escapeWifiField('PlainSSID'), 'PlainSSID');
});

test('buildWifiQrPayload builds a WIFI: QR payload with escaped fields', () => {
  assert.equal(buildWifiQrPayload('MyHotspot', 'hunter2'), 'WIFI:T:WPA;S:MyHotspot;P:hunter2;;');
  assert.equal(buildWifiQrPayload('Weird;SSID', 'pa"ss'), 'WIFI:T:WPA;S:Weird\\;SSID;P:pa\\"ss;;');
});

test('buildHostInfo includes a WiFi QR and ssid when both ssid and password are given', async () => {
  const platform = { startHotspotOrGetNetworkInfo: async () => ({ ip: '192.168.137.1' }) };
  const adminAuth = new AdminAuth('4242');
  const info = await buildHostInfo(platform, 3000, adminAuth, { ssid: 'MyHotspot', password: 'hunter2' });
  assert.equal(info.ssid, 'MyHotspot');
  assert.match(info.wifiQrDataUrl, /^data:image\/png;base64,/);
});

test('buildHostInfo omits the WiFi QR when ssid or password is missing', async () => {
  const platform = { startHotspotOrGetNetworkInfo: async () => ({ ip: '192.168.137.1' }) };
  const adminAuth = new AdminAuth('4242');
  const withoutPassword = await buildHostInfo(platform, 3000, adminAuth, { ssid: 'MyHotspot' });
  assert.equal(withoutPassword.wifiQrDataUrl, null);
  assert.equal(withoutPassword.ssid, null);

  const withNeither = await buildHostInfo(platform, 3000, adminAuth, {});
  assert.equal(withNeither.wifiQrDataUrl, null);
});

test('resolveDisplayUrl skips libvirt, container and tunnel interfaces when a real one exists', async () => {
  const platform = { startHotspotOrGetNetworkInfo: async () => ({ ip: null }) };
  const entry = (address) => [{ family: 'IPv4', address, internal: false }];
  const networkInterfaces = () => ({
    virbr0: entry('192.168.122.1'),
    'br-1a2b3c': entry('172.18.0.1'),
    veth9f3: entry('172.17.0.9'),
    tun0: entry('10.8.0.2'),
    wlp2s0: entry('192.168.0.20'),
  });
  assert.equal(await resolveDisplayUrl(platform, 3000, { networkInterfaces }), 'http://192.168.0.20:3000');
});
