const test = require('node:test');
const assert = require('node:assert/strict');
// public/app.js detects `typeof document === 'undefined'` and exports its
// pure helpers via module.exports in that case (no DOM/browser needed) —
// this is the one part of the frontend testable without a real browser.
const { escapeHtml, formatSpeed, formatKey, formatIntermission, songLabel } = require('../public/app.js');

test('escapeHtml neutralizes HTML-significant characters', () => {
  assert.equal(escapeHtml(`<script>alert("hi")</script>`), '&lt;script&gt;alert(&quot;hi&quot;)&lt;/script&gt;');
  assert.equal(escapeHtml("O'Brien & Sons"), 'O&#39;Brien &amp; Sons');
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(undefined), '');
});

test('escapeHtml leaves real-world unicode song titles untouched', () => {
  assert.equal(escapeHtml('Алексей Глызин - Зимний сад'), 'Алексей Глызин - Зимний сад');
  assert.equal(escapeHtml('1 HOUR KARAOKE SONGS 🎤'), '1 HOUR KARAOKE SONGS 🎤');
});

test('formatSpeed renders a fixed 2-decimal multiplier', () => {
  assert.equal(formatSpeed(1), '1.00x');
  assert.equal(formatSpeed(1.5), '1.50x');
  assert.equal(formatSpeed(0.5), '0.50x');
});

test('formatKey signs positive values, leaves negative/zero as-is', () => {
  assert.equal(formatKey(0), '0');
  assert.equal(formatKey(3), '+3');
  assert.equal(formatKey(-3), '-3');
});

test('formatIntermission spells out the non-stop case at 0, otherwise a plain seconds label', () => {
  assert.equal(formatIntermission(0), 'Non-stop');
  assert.equal(formatIntermission(0, 'Durchgehend'), 'Durchgehend', 'accepts a translated label rather than hardcoding English');
  assert.equal(formatIntermission(5), '5s');
  assert.equal(formatIntermission(30), '30s');
});

test('songLabel combines artist and title, or falls back to title alone', () => {
  assert.equal(songLabel({ title: 'Take On Me', artist: 'a-ha' }), 'a-ha — Take On Me');
  assert.equal(songLabel({ title: 'Some Compilation', artist: null }), 'Some Compilation');
});
