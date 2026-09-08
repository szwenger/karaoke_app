// Not implemented — Linux is Phase 6 (see plan.md Build Phases). Intended
// approach per the plan: nmcli for hotspot control, unix socket for mpv IPC.
function notImplemented(method) {
  throw new Error(`platform/linux.js: ${method} is not implemented yet (Phase 6, see plan.md)`);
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
};
