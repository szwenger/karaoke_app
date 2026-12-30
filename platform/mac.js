// Not implemented — macOS is Phase 7 (see plan.md Build Phases). macOS has no
// supported programmatic hotspot API, so startHotspotOrGetNetworkInfo is
// expected to end up as "join existing WiFi" mode or documented manual
// Internet Sharing setup, per plan.md's Open Questions / Known Risks.
function notImplemented(method) {
  throw new Error(`platform/mac.js: ${method} is not implemented yet (Phase 7, see plan.md)`);
}

module.exports = {
  startHotspotOrGetNetworkInfo: () => notImplemented('startHotspotOrGetNetworkInfo'),
  stopHotspot: () => notImplemented('stopHotspot'),
  getMpvBinaryPath: () => notImplemented('getMpvBinaryPath'),
  getMpvIpcPath: () => notImplemented('getMpvIpcPath'),
  checkRubberbandSupport: () => notImplemented('checkRubberbandSupport'),
  getSystemFontPath: () => notImplemented('getSystemFontPath'),
  // Not a stub: __COMPAT_LAYER/"Fullscreen Optimizations" is a genuinely
  // Windows-only concept (see platform/windows.js), there's nothing
  // equivalent to override here.
  getMpvEnvOverrides: () => ({}),
  getUpdateAssetSuffix: () => null,
  runInstaller: () => notImplemented('runInstaller'),
  pickFolder: () => notImplemented('pickFolder'),
  saveMediaDir: () => notImplemented('saveMediaDir'),
};
