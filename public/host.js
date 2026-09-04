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
    if (info.pin) {
      document.getElementById('host-pin').textContent = info.pin;
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
