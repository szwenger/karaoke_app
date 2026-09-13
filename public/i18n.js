(function () {
  'use strict';

  const SUPPORTED_LOCALES = ['en', 'de', 'ru'];
  const DEFAULT_LOCALE = 'en';
  const STORAGE_KEY = 'karaoke.locale';

  // Only static UI chrome is translated. Dynamic error text from the server
  // (validation messages, "mpv is not connected", etc.) stays in English —
  // translating arbitrary server-generated strings would need the API to
  // return error codes instead of messages, which is a bigger change than
  // this pass. Known limitation, documented in CLAUDE.md.
  const TRANSLATIONS = {
    en: {
      'app.title': 'Karaoke Queue',
      'tab.search': 'Search',
      'tab.queue': 'Queue',
      'search.placeholder': 'Search songs or artists...',
      'search.empty.initial': 'Start typing to search the song library.',
      'search.empty.noResults': 'No songs found.',
      'queue.empty': 'Queue is empty — add a song from Search.',
      'playback.speed': 'Speed',
      'playback.key': 'Key',
      'connection.connected': 'Connected',
      'connection.disconnected': 'Disconnected — retrying...',
      'action.addToQueue': 'Add to queue',
      'action.removeFromQueue': 'Remove from queue',
      'toast.addedToQueue': 'Added to queue',
      'toast.queueChangedRefreshing': 'Queue changed — refreshing',
      'lang.label': 'Language',
      'host.adminPin': 'Admin PIN',
      'host.noNetwork':
        "Could not detect a network address. Connect phones to this host's network, then open this server's address manually.",
      'admin.unlock': 'Admin',
      'admin.logout': 'Admin ✓ (tap to log out)',
      'admin.pinPromptTitle': 'Enter Admin PIN',
      'admin.pinHelperText': 'Find it on the TV, under the QR code.',
      'admin.pinPlaceholder': 'PIN',
      'admin.submit': 'Unlock',
      'admin.cancel': 'Cancel',
      'admin.incorrectPin': 'Incorrect PIN',
      'admin.unlockedToast': 'Admin unlocked',
      'admin.loggedOutToast': 'Logged out',
      'admin.onlyHint': 'Admin only',
      'theme.toggle': 'Toggle light/dark theme',
      'qr.show': 'Show join QR code',
      'qr.title': 'Scan to join',
      'settings.toggleAria': 'Open settings',
      'settings.title': 'Settings',
      'settings.close': 'Close settings',
      'settings.thisDevice': 'This device',
      'settings.partyRules': 'Party rules',
      'settings.appearance': 'Appearance',
      'settings.appearanceAuto': 'Auto',
      'settings.appearanceLight': 'Light',
      'settings.appearanceDark': 'Dark',
      'account.toggleAria': 'Edit your name and avatar',
      'account.title': 'Account',
      'account.nameLabel': 'Display name',
      'account.namePlaceholder': 'Your name',
      'account.chooseAvatar': 'Choose an avatar',
      'account.save': 'Save',
      'account.yourQueue': 'Your queue',
      'account.positionLabel': '#{n} in queue',
      'account.waitLabel': '~{time} until you’re up',
      'account.refresh': 'Refresh',
      'settings.restrictQueueControls': 'Restrict queue controls to admins only',
      'settings.autoAdvance': 'Auto-advance to the next song',
      'settings.restrictPlaybackControls': 'Restrict play/pause/skip to admins only',
      'settings.showNowPlayingBar': 'Show the now-playing bar',
      'settings.showThumbnail': 'Show song thumbnail in the now-playing bar',
      'settings.youtubeDownloadsEnabled': 'Enable YouTube download fallback',
      'settings.restrictDownloads': 'Restrict YouTube downloads to admins only',
      'settings.installBannerEnabled': 'Show the "Add to Home Screen" banner',
      'settings.idleOverlayTemplate': 'Idle screen "up next" panel style',
      'settings.idleOverlayTemplateRich': 'Rich',
      'settings.idleOverlayTemplateMinimal': 'Minimal',
      'settings.intermissionSeconds': 'Intermission between songs',
      'settings.singerIdentityDisplay': 'Show who added each song',
      'settings.singerIdentityOff': 'Off',
      'settings.singerIdentityName': 'Name only',
      'settings.singerIdentityAvatar': 'Avatar only',
      'settings.singerIdentityBoth': 'Name + avatar',
      'settings.showQueueEta': 'Show guests their queue position/ETA',
      'settings.intermissionNonStop': 'Non-stop',
      'nowPlaying.label': 'Now Playing',
      'nowPlaying.nothing': 'Nothing playing',
      'nowPlaying.skip': 'Skip',
      'nowPlaying.play': 'Play',
      'nowPlaying.pause': 'Pause',
      'youtube.searchPrompt': 'Search YouTube?',
      'youtube.searching': 'Searching…',
      'youtube.resultsEmpty': 'No YouTube results.',
      'youtube.notAvailable': 'YouTube search isn’t available — yt-dlp isn’t installed on the host.',
      'youtube.confirmTitle': 'Confirm download',
      'youtube.artistLabel': 'Artist',
      'youtube.songnameLabel': 'Song name',
      'youtube.downloadButton': 'Download',
      'youtube.downloading': 'Downloading… this can take a minute.',
      'youtube.fieldsRequired': 'Artist and song name are both required.',
      'toast.downloadSuccess': 'Downloaded and added to queue',
      'install.iosBannerText': 'Tap Share, then “Add to Home Screen” for the full app experience.',
      'install.iosNonSafariBannerText': 'Open this page in Safari for the correct app icon, then tap Share → “Add to Home Screen”.',
      'install.androidBannerText': 'Install this app for the full experience.',
      'install.installButton': 'Install',
      'install.dismiss': 'Dismiss',
    },
    de: {
      'app.title': 'Karaoke-Warteschlange',
      'tab.search': 'Suche',
      'tab.queue': 'Warteschlange',
      'search.placeholder': 'Songs oder Künstler suchen...',
      'search.empty.initial': 'Beginnen Sie zu tippen, um die Songbibliothek zu durchsuchen.',
      'search.empty.noResults': 'Keine Songs gefunden.',
      'queue.empty': 'Die Warteschlange ist leer — fügen Sie einen Song über die Suche hinzu.',
      'playback.speed': 'Geschwindigkeit',
      'playback.key': 'Tonart',
      'connection.connected': 'Verbunden',
      'connection.disconnected': 'Getrennt — erneuter Versuch...',
      'action.addToQueue': 'Zur Warteschlange hinzufügen',
      'action.removeFromQueue': 'Aus der Warteschlange entfernen',
      'toast.addedToQueue': 'Zur Warteschlange hinzugefügt',
      'toast.queueChangedRefreshing': 'Warteschlange geändert — wird aktualisiert',
      'lang.label': 'Sprache',
      'host.adminPin': 'Admin-PIN',
      'host.noNetwork':
        'Netzwerkadresse konnte nicht ermittelt werden. Verbinden Sie Telefone mit dem Netzwerk dieses Hosts und öffnen Sie dann die Adresse dieses Servers manuell.',
      'admin.unlock': 'Admin',
      'admin.logout': 'Admin ✓ (zum Abmelden tippen)',
      'admin.pinPromptTitle': 'Admin-PIN eingeben',
      'admin.pinHelperText': 'Zu finden auf dem Fernseher, unter dem QR-Code.',
      'admin.pinPlaceholder': 'PIN',
      'admin.submit': 'Entsperren',
      'admin.cancel': 'Abbrechen',
      'admin.incorrectPin': 'Falsche PIN',
      'admin.unlockedToast': 'Admin freigeschaltet',
      'admin.loggedOutToast': 'Abgemeldet',
      'admin.onlyHint': 'Nur für Admins',
      'theme.toggle': 'Hell-/Dunkelmodus umschalten',
      'qr.show': 'QR-Code zum Beitreten anzeigen',
      'qr.title': 'Zum Beitreten scannen',
      'settings.toggleAria': 'Einstellungen öffnen',
      'settings.title': 'Einstellungen',
      'settings.close': 'Einstellungen schließen',
      'settings.thisDevice': 'Dieses Gerät',
      'settings.partyRules': 'Party-Regeln',
      'settings.appearance': 'Erscheinungsbild',
      'settings.appearanceAuto': 'Automatisch',
      'settings.appearanceLight': 'Hell',
      'settings.appearanceDark': 'Dunkel',
      'account.toggleAria': 'Namen und Avatar bearbeiten',
      'account.title': 'Konto',
      'account.nameLabel': 'Anzeigename',
      'account.namePlaceholder': 'Dein Name',
      'account.chooseAvatar': 'Avatar wählen',
      'account.save': 'Speichern',
      'account.yourQueue': 'Deine Warteschlange',
      'account.positionLabel': 'Platz {n} in der Warteschlange',
      'account.waitLabel': 'noch ~{time} bis du dran bist',
      'account.refresh': 'Aktualisieren',
      'settings.restrictQueueControls': 'Warteschlangensteuerung auf Admins beschränken',
      'settings.autoAdvance': 'Automatisch zum nächsten Song wechseln',
      'settings.restrictPlaybackControls': 'Wiedergabesteuerung (Play/Pause/Skip) auf Admins beschränken',
      'settings.showNowPlayingBar': 'Leiste "Läuft gerade" anzeigen',
      'settings.showThumbnail': 'Songvorschaubild in der Leiste anzeigen',
      'settings.youtubeDownloadsEnabled': 'YouTube-Download-Fallback aktivieren',
      'settings.restrictDownloads': 'YouTube-Downloads auf Admins beschränken',
      'settings.installBannerEnabled': 'Banner "Zum Home-Bildschirm hinzufügen" anzeigen',
      'settings.idleOverlayTemplate': 'Stil der "Als Nächstes"-Anzeige im Ruhebildschirm',
      'settings.idleOverlayTemplateRich': 'Ausführlich',
      'settings.idleOverlayTemplateMinimal': 'Minimal',
      'settings.intermissionSeconds': 'Pause zwischen den Songs',
      'settings.singerIdentityDisplay': 'Zeigen, wer den Song hinzugefügt hat',
      'settings.singerIdentityOff': 'Aus',
      'settings.singerIdentityName': 'Nur Name',
      'settings.singerIdentityAvatar': 'Nur Avatar',
      'settings.singerIdentityBoth': 'Name + Avatar',
      'settings.showQueueEta': 'Gästen ihre Warteschlangenposition/Wartezeit anzeigen',
      'settings.intermissionNonStop': 'Durchgehend',
      'nowPlaying.label': 'Läuft gerade',
      'nowPlaying.nothing': 'Nichts spielt gerade',
      'nowPlaying.skip': 'Überspringen',
      'nowPlaying.play': 'Abspielen',
      'nowPlaying.pause': 'Pause',
      'youtube.searchPrompt': 'Auf YouTube suchen?',
      'youtube.searching': 'Suche läuft…',
      'youtube.resultsEmpty': 'Keine YouTube-Ergebnisse.',
      'youtube.notAvailable': 'YouTube-Suche nicht verfügbar — yt-dlp ist auf diesem Host nicht installiert.',
      'youtube.confirmTitle': 'Download bestätigen',
      'youtube.artistLabel': 'Künstler',
      'youtube.songnameLabel': 'Songname',
      'youtube.downloadButton': 'Herunterladen',
      'youtube.downloading': 'Wird heruntergeladen… das kann eine Minute dauern.',
      'youtube.fieldsRequired': 'Künstler und Songname sind beide erforderlich.',
      'toast.downloadSuccess': 'Heruntergeladen und zur Warteschlange hinzugefügt',
      'install.iosBannerText': 'Tippe auf „Teilen“ und dann auf „Zum Home-Bildschirm“ für die vollständige App-Erfahrung.',
      'install.iosNonSafariBannerText': 'Öffne diese Seite in Safari für das richtige App-Symbol, tippe dann auf „Teilen“ → „Zum Home-Bildschirm“.',
      'install.androidBannerText': 'Installiere diese App für die vollständige Erfahrung.',
      'install.installButton': 'Installieren',
      'install.dismiss': 'Schließen',
    },
    ru: {
      'app.title': 'Очередь Караоке',
      'tab.search': 'Поиск',
      'tab.queue': 'Очередь',
      'search.placeholder': 'Поиск песен или исполнителей...',
      'search.empty.initial': 'Начните вводить текст для поиска в библиотеке песен.',
      'search.empty.noResults': 'Песни не найдены.',
      'queue.empty': 'Очередь пуста — добавьте песню через поиск.',
      'playback.speed': 'Скорость',
      'playback.key': 'Тональность',
      'connection.connected': 'Подключено',
      'connection.disconnected': 'Отключено — переподключение...',
      'action.addToQueue': 'Добавить в очередь',
      'action.removeFromQueue': 'Удалить из очереди',
      'toast.addedToQueue': 'Добавлено в очередь',
      'toast.queueChangedRefreshing': 'Очередь изменена — обновление',
      'lang.label': 'Язык',
      'host.adminPin': 'PIN администратора',
      'host.noNetwork':
        'Не удалось определить сетевой адрес. Подключите телефоны к сети этого хоста, затем откройте адрес сервера вручную.',
      'admin.unlock': 'Админ',
      'admin.logout': 'Админ ✓ (нажмите для выхода)',
      'admin.pinPromptTitle': 'Введите PIN администратора',
      'admin.pinHelperText': 'Найдите его на экране телевизора, под QR-кодом.',
      'admin.pinPlaceholder': 'PIN',
      'admin.submit': 'Разблокировать',
      'admin.cancel': 'Отмена',
      'admin.incorrectPin': 'Неверный PIN',
      'admin.unlockedToast': 'Админ-доступ разблокирован',
      'admin.loggedOutToast': 'Вы вышли',
      'admin.onlyHint': 'Только для администратора',
      'theme.toggle': 'Переключить светлую/тёмную тему',
      'qr.show': 'Показать QR-код для входа',
      'qr.title': 'Сканируйте, чтобы присоединиться',
      'settings.toggleAria': 'Открыть настройки',
      'settings.title': 'Настройки',
      'settings.close': 'Закрыть настройки',
      'settings.thisDevice': 'Это устройство',
      'settings.partyRules': 'Правила вечеринки',
      'settings.appearance': 'Оформление',
      'settings.appearanceAuto': 'Авто',
      'settings.appearanceLight': 'Светлая',
      'settings.appearanceDark': 'Тёмная',
      'account.toggleAria': 'Изменить имя и аватар',
      'account.title': 'Аккаунт',
      'account.nameLabel': 'Отображаемое имя',
      'account.namePlaceholder': 'Ваше имя',
      'account.chooseAvatar': 'Выберите аватар',
      'account.save': 'Сохранить',
      'account.yourQueue': 'Ваша очередь',
      'account.positionLabel': '№{n} в очереди',
      'account.waitLabel': '~{time} до вашего выхода',
      'account.refresh': 'Обновить',
      'settings.restrictQueueControls': 'Ограничить управление очередью только для администраторов',
      'settings.autoAdvance': 'Автоматически переходить к следующей песне',
      'settings.restrictPlaybackControls': 'Ограничить управление воспроизведением (play/pause/skip) только для администраторов',
      'settings.showNowPlayingBar': 'Показывать панель "Сейчас играет"',
      'settings.showThumbnail': 'Показывать обложку песни на панели',
      'settings.youtubeDownloadsEnabled': 'Включить резервный поиск на YouTube',
      'settings.restrictDownloads': 'Ограничить загрузки с YouTube только для администраторов',
      'settings.installBannerEnabled': 'Показывать баннер "Добавить на главный экран"',
      'settings.idleOverlayTemplate': 'Стиль панели "Далее" на экране ожидания',
      'settings.idleOverlayTemplateRich': 'Подробный',
      'settings.idleOverlayTemplateMinimal': 'Минимальный',
      'settings.intermissionSeconds': 'Пауза между песнями',
      'settings.singerIdentityDisplay': 'Показывать, кто добавил песню',
      'settings.singerIdentityOff': 'Выкл',
      'settings.singerIdentityName': 'Только имя',
      'settings.singerIdentityAvatar': 'Только аватар',
      'settings.singerIdentityBoth': 'Имя + аватар',
      'settings.showQueueEta': 'Показывать гостям их место в очереди и время ожидания',
      'settings.intermissionNonStop': 'Без пауз',
      'nowPlaying.label': 'Сейчас играет',
      'nowPlaying.nothing': 'Ничего не играет',
      'nowPlaying.skip': 'Пропустить',
      'nowPlaying.play': 'Играть',
      'nowPlaying.pause': 'Пауза',
      'youtube.searchPrompt': 'Искать на YouTube?',
      'youtube.searching': 'Идёт поиск…',
      'youtube.resultsEmpty': 'Результатов YouTube не найдено.',
      'youtube.notAvailable': 'Поиск на YouTube недоступен — yt-dlp не установлен на хосте.',
      'youtube.confirmTitle': 'Подтвердите загрузку',
      'youtube.artistLabel': 'Исполнитель',
      'youtube.songnameLabel': 'Название песни',
      'youtube.downloadButton': 'Загрузить',
      'youtube.downloading': 'Загрузка… это может занять минуту.',
      'youtube.fieldsRequired': 'Исполнитель и название песни обязательны.',
      'toast.downloadSuccess': 'Загружено и добавлено в очередь',
      'install.iosBannerText': 'Нажмите «Поделиться», затем «На экран «Домой»» для полного удобства использования приложения.',
      'install.iosNonSafariBannerText': 'Откройте эту страницу в Safari для правильного значка приложения, затем нажмите «Поделиться» → «На экран «Домой»».',
      'install.androidBannerText': 'Установите это приложение для полного удобства использования.',
      'install.installButton': 'Установить',
      'install.dismiss': 'Закрыть',
    },
  };

  function detectDefaultLocale(navigatorLanguage) {
    const lang = (navigatorLanguage || '').slice(0, 2).toLowerCase();
    return SUPPORTED_LOCALES.includes(lang) ? lang : DEFAULT_LOCALE;
  }

  function t(key, locale) {
    return TRANSLATIONS[locale]?.[key] ?? TRANSLATIONS[DEFAULT_LOCALE][key] ?? key;
  }

  // ---- Browser-only code below; skipped entirely under node:test ----

  if (typeof document === 'undefined') {
    module.exports = { SUPPORTED_LOCALES, DEFAULT_LOCALE, TRANSLATIONS, detectDefaultLocale, t };
    return;
  }

  let currentLocale;
  try {
    currentLocale = localStorage.getItem(STORAGE_KEY);
  } catch {
    currentLocale = null; // localStorage can throw (private mode, blocked site data)
  }
  if (!SUPPORTED_LOCALES.includes(currentLocale)) {
    currentLocale = detectDefaultLocale(navigator.language);
  }

  function getLocale() {
    return currentLocale;
  }

  function setLocale(locale) {
    if (!SUPPORTED_LOCALES.includes(locale)) return;
    currentLocale = locale;
    try {
      localStorage.setItem(STORAGE_KEY, locale);
    } catch {
      // per-viewer convenience only; fine if it doesn't persist
    }
    applyTranslations();
  }

  function translate(key) {
    return t(key, currentLocale);
  }

  function applyTranslations() {
    document.documentElement.lang = currentLocale;
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      el.textContent = translate(el.dataset.i18n);
    });
    document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
      el.placeholder = translate(el.dataset.i18nPlaceholder);
    });
    document.querySelectorAll('[data-i18n-aria-label]').forEach((el) => {
      el.setAttribute('aria-label', translate(el.dataset.i18nAriaLabel));
    });
    document.dispatchEvent(new CustomEvent('i18n:applied'));
  }

  window.i18n = { SUPPORTED_LOCALES, getLocale, setLocale, t: translate, applyTranslations };
})();
