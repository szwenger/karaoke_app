const test = require('node:test');
const assert = require('node:assert/strict');
const { cyrillicToLatin } = require('../src/transliterate');

test('cyrillicToLatin transliterates a Cyrillic name to its practical Latin spelling', () => {
  assert.equal(cyrillicToLatin('Лазарев'), 'Lazarev');
});

test('cyrillicToLatin leaves non-Cyrillic text unchanged', () => {
  assert.equal(cyrillicToLatin('Bohemian Rhapsody'), 'Bohemian Rhapsody');
});

test('cyrillicToLatin handles multi-letter mappings (ч/й/щ) and preserves case', () => {
  assert.equal(cyrillicToLatin('Чайковский'), 'Chaykovskiy');
  assert.equal(cyrillicToLatin('Щукин'), 'Shchukin');
});

test('cyrillicToLatin drops the hard/soft signs', () => {
  assert.equal(cyrillicToLatin('подъезд'), 'podezd');
});
