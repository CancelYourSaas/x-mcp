'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseAt, localDay } = require('../src/time');

test('ISO with offset is kept as an instant', () => {
  assert.equal(parseAt('2026-10-05T14:30:00Z'), '2026-10-05T14:30:00.000Z');
  assert.equal(parseAt('2026-10-05T16:30:00+02:00'), '2026-10-05T14:30:00.000Z');
});
test('"YYYY-MM-DD HH:mm" is local time', () => {
  assert.equal(parseAt('2026-10-05 14:30'), new Date(2026, 9, 5, 14, 30).toISOString());
});
test('ISO without zone is also local', () => {
  assert.equal(parseAt('2026-10-05T09:05'), new Date(2026, 9, 5, 9, 5).toISOString());
});
test('garbage and impossible dates are rejected', () => {
  for (const bad of ['tomorrow', '', '2026-13-40 10:00', '2026-02-30 10:00', '2026-10-05 25:00']) {
    assert.throws(() => parseAt(bad), /Invalid time/, bad);
  }
});
test('localDay groups by local calendar day', () => {
  assert.equal(localDay(new Date(2026, 9, 5, 23, 59).toISOString()), '2026-10-05');
  assert.equal(localDay(new Date(2026, 9, 6, 0, 1).toISOString()), '2026-10-06');
});
