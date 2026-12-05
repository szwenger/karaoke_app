const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const linux = require('../platform/linux');

// Every external lookup (fc-match, nmcli, the filesystem) is injected, so
// these run identically on any OS in CI.

test('getMpvIpcPath puts the socket in XDG_RUNTIME_DIR', () => {
  assert.equal(
    linux.getMpvIpcPath({ XDG_RUNTIME_DIR: '/run/user/1000' }),
    path.join('/run/user/1000', 'karaoke-mpv.sock'),
  );
});

test('getMpvIpcPath falls back to a per-user socket in the temp dir', () => {
  const result = linux.getMpvIpcPath({});
  assert.equal(path.dirname(result), path.resolve(os.tmpdir()));
  assert.match(path.basename(result), /^karaoke-mpv-\w+\.sock$/);
});

test('getSystemFontPath returns the fc-match result when it exists', () => {
  const font = '/usr/share/fonts/x/Sans.ttf';
  assert.equal(linux.getSystemFontPath(() => true, () => `${font}\n`), font);
});

test('getSystemFontPath falls back to a known candidate when fc-match fails', () => {
  const wanted = linux.SYSTEM_FONT_CANDIDATES[1];
  const result = linux.getSystemFontPath(
    (candidate) => candidate === wanted,
    () => {
      throw new Error('fc-match missing');
    },
  );
  assert.equal(result, wanted);
});

test('getSystemFontPath returns null when nothing exists', () => {
  assert.equal(linux.getSystemFontPath(() => false, () => '/nope.ttf'), null);
});

test('getMpvBinaryPath explains how to install mpv when it is missing', { skip: path.sep === '\\' }, () => {
  const original = process.env.PATH;
  process.env.PATH = '/nonexistent';
  try {
    assert.throws(() => linux.getMpvBinaryPath(), /dnf install mpv/);
  } finally {
    process.env.PATH = original;
  }
});

function fakeNmcli({ devices, addresses = {}, modes = {} }) {
  return async (cmd, args) => {
    assert.equal(cmd, 'nmcli');
    const line = args.join(' ');
    if (line === '-t -f DEVICE,TYPE,STATE,CONNECTION device') return `${devices.join('\n')}\n`;
    if (line.startsWith('-g IP4.ADDRESS device show ')) return `${addresses[args.at(-1)] || ''}\n`;
    if (line.startsWith('-g 802-11-wireless.mode connection show ')) return `${modes[args.at(-1)] || 'infrastructure'}\n`;
    throw new Error(`unexpected nmcli call: ${line}`);
  };
}

test('network info prefers a hotspot (AP mode) over ethernet and strips the prefix length', async () => {
  const info = await linux.startHotspotOrGetNetworkInfo(
    fakeNmcli({
      devices: ['enp1s0:ethernet:connected:Wired', 'wlp2s0:wifi:connected (local only):Hotspot'],
      addresses: { enp1s0: '192.168.1.5/24', wlp2s0: '10.42.0.1/24' },
      modes: { Hotspot: 'ap' },
    }),
  );
  assert.deepEqual(info, { ip: '10.42.0.1', ssid: null, instructions: null });
});

test('network info ignores virtual bridges, tunnels, external and disconnected devices', async () => {
  const info = await linux.startHotspotOrGetNetworkInfo(
    fakeNmcli({
      devices: [
        'virbr0:bridge:connected (externally):virbr0',
        'tun0:tun:connected (externally):tun0',
        'veth12:ethernet:connected (externally):veth12',
        'wlx0:wifi:disconnected:',
        'wlp2s0:wifi:connected:Home\\: 5G',
      ],
      addresses: {
        virbr0: '192.168.122.1/24',
        tun0: '10.8.0.2/24',
        veth12: '172.17.0.9/16',
        wlp2s0: '192.168.0.20/24 | 192.168.0.21/24',
      },
    }),
  );
  assert.equal(info.ip, '192.168.0.20');
});

test('network info unescapes a colon in the connection name when asking for its mode', async () => {
  const info = await linux.startHotspotOrGetNetworkInfo(
    fakeNmcli({
      devices: ['enp1s0:ethernet:connected:Wired', 'wlp2s0:wifi:connected:Party\\: Room'],
      addresses: { enp1s0: '192.168.1.5/24', wlp2s0: '10.42.0.1/24' },
      modes: { 'Party: Room': 'ap' },
    }),
  );
  assert.equal(info.ip, '10.42.0.1');
});

test('network info reports manual hotspot instructions instead of failing', async () => {
  const info = await linux.startHotspotOrGetNetworkInfo(async () => {
    throw new Error('nmcli missing');
  });
  assert.equal(info.ip, null);
  assert.match(info.instructions, /Hotspot/);
});

test('checkRubberbandSupport finds the filter in the installed mpv', { skip: path.sep === '\\' }, async (t) => {
  try {
    linux.getMpvBinaryPath();
  } catch {
    t.skip('mpv not installed');
    return;
  }
  assert.equal(await linux.checkRubberbandSupport(), true);
});

test('stopHotspot is a no-op and mpv needs no environment overrides', async () => {
  await linux.stopHotspot();
  assert.deepEqual(linux.getMpvEnvOverrides(), {});
});
