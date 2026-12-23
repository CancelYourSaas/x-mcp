'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { LocalBackend } = require('../src/local');

test('a bot challenge stops every later X action until the STOP file is deleted', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xstop-'));
  let calls = 0;
  let fail = true;
  const fake = { mediaDir: path.join(dir, 'media'), now: () => new Date(), connected: async () => true, extension: { dispatch: async () => { calls++; if (fail) throw new Error('BOT CHALLENGE: captcha frame'); return {}; } } };
  const run = () => LocalBackend.prototype.dispatch.call(fake, { type: 'scrape_feed' }, 1);
  await assert.rejects(run, /BOT CHALLENGE/);
  await assert.rejects(run, /STOPPED/);
  assert.equal(calls, 1);
  fail = false;
  fs.rmSync(path.join(dir, 'STOP'));
  await run();
  assert.equal(calls, 2);
});
