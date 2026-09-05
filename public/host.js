(function () {
  'use strict';

  async function init() {
    window.i18n.applyTranslations();

    let info;
    try {
      const res = await fetch('/api/admin/display-info');
      info = await res.json();
    } catch {
      info = { pin: null, url: null, qrDataUrl: null };
    }

    if (info.qrDataUrl) {
      document.getElementById('host-qr').src = info.qrDataUrl;
      document.getElementById('host-content').hidden = false;
    } else {
      document.getElementById('host-no-network').hidden = false;
    }
    // WiFi-join QR is only ever present once WIFI_SSID/WIFI_PASSWORD have been
    // set (see launch.bat's one-time prompt) — no credentials, no code, same
    // graceful-degradation pattern as everything else in this app.
    if (info.wifiQrDataUrl) {
      document.getElementById('host-wifi-qr').src = info.wifiQrDataUrl;
      document.getElementById('host-wifi-hint').textContent = `${window.i18n.t('host.scanToJoinWifi')} "${info.ssid}"`;
      document.getElementById('host-wifi-qr-block').hidden = false;
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
