const test = require('node:test');
const assert = require('node:assert/strict');
const { SUPPORTED_LOCALES, DEFAULT_LOCALE, TRANSLATIONS, detectDefaultLocale, t } = require('../public/i18n.js');

test('every supported locale has exactly the same set of translation keys', () => {
  // Catches the actual failure mode of hand-maintained translation tables:
  // a key added to English and silently forgotten in the others.
  const keySets = SUPPORTED_LOCALES.map((locale) => new Set(Object.keys(TRANSLATIONS[locale])));
  const [first, ...rest] = keySets;
  rest.forEach((keys, i) => {
    assert.deepEqual([...keys].sort(), [...first].sort(), `locale "${SUPPORTED_LOCALES[i + 1]}" key set mismatch`);
  });
});

test('no translation value is empty', () => {
  for (const locale of SUPPORTED_LOCALES) {
    for (const [key, value] of Object.entries(TRANSLATIONS[locale])) {
      assert.ok(value && value.trim(), `${locale}.${key} is empty`);
    }
  }
});

test('t() returns the requested locale value', () => {
  assert.equal(t('tab.search', 'de'), 'Suche');
  assert.equal(t('tab.search', 'ru'), 'Поиск');
});

test('t() falls back to English for an unsupported locale or unknown key', () => {
  assert.equal(t('tab.search', 'fr'), TRANSLATIONS[DEFAULT_LOCALE]['tab.search']);
  assert.equal(t('nonexistent.key', 'en'), 'nonexistent.key');
});

test('detectDefaultLocale matches supported languages and falls back to English', () => {
  assert.equal(detectDefaultLocale('de'), 'de');
  assert.equal(detectDefaultLocale('de-DE'), 'de');
  assert.equal(detectDefaultLocale('ru-RU'), 'ru');
  assert.equal(detectDefaultLocale('fr-FR'), 'en');
  assert.equal(detectDefaultLocale(''), 'en');
  assert.equal(detectDefaultLocale(undefined), 'en');
});
