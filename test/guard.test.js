'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { checkText, MAX_LEN } = require('../src/guard');

test('plain post passes', () => {
  assert.equal(checkText('Shipped the calendar view today.').ok, true);
});
test('words like "tested" stay allowed', () => {
  assert.equal(checkText('We tested three layouts and kept one.').ok, true);
});
test('test markers are rejected with a clear message', () => {
  for (const bad of ['this is a test post', 'Testing 123', 'please ignore', 'dry run', 'e2e check', 'lorem ipsum', 'run xg-ab12', 'stamp 202610011230']) {
    const r = checkText(bad);
    assert.equal(r.ok, false, bad);
    assert.match(r.error, /not publishable/);
  }
});
test('empty text rejected', () => {
  assert.equal(checkText('   ').ok, false);
});
test('280 limit unless longForm', () => {
  const long = 'a'.repeat(MAX_LEN + 1);
  assert.equal(MAX_LEN, 280);
  const r = checkText(long);
  assert.equal(r.ok, false);
  assert.match(r.error, /281 characters/);
  assert.equal(checkText(long, { longForm: true }).ok, true);
  assert.equal(checkText('a'.repeat(280)).ok, true);
});
