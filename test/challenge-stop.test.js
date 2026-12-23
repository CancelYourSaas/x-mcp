'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { stopOnChallenge } = require('../src/bridge');

const stopIn = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xstop-')), 'STOP');

test('a bot challenge stops every later X action until the STOP file is deleted', async () => {
  const stopFile = stopIn();
  let calls = 0;
  let fail = true;
  const dispatch = stopOnChallenge(async () => { calls++; if (fail) throw new Error('BOT CHALLENGE: captcha frame'); return {}; }, stopFile);
  await assert.rejects(dispatch({ type: 'scrape_feed' }), /BOT CHALLENGE/);
  for (const type of ['follow', 'like', 'delete_post', 'post']) await assert.rejects(dispatch({ type }), /STOPPED/);
  assert.equal(calls, 1);
  fail = false;
  await dispatch({ type: 'reload_extension' }); // still allowed, to load a fixed extension
  fs.rmSync(stopFile);
  await dispatch({ type: 'post' });
  assert.equal(calls, 3);
});

test('the composer blocker message stops everything too', async () => {
  const stopFile = stopIn();
  const dispatch = stopOnChallenge(async () => { throw new Error('Unusual activity warning detected'); }, stopFile);
  await assert.rejects(dispatch({ type: 'reply' }), /Unusual activity/);
  assert.equal(fs.existsSync(stopFile), true);
});

test('a multi-line warning from X stops too', async () => {
  const stopFile = stopIn();
  const dispatch = stopOnChallenge(async () => { throw new Error('X said: Something happened\nWe noticed unusual activity'); }, stopFile);
  await assert.rejects(dispatch({ type: 'post' }));
  assert.equal(fs.existsSync(stopFile), true);
});

test('user-written text quoted in an error does not stop anything', async () => {
  const stopFile = stopIn();
  const dispatch = stopOnChallenge(async () => { throw new Error('Compose text does not match (composer has "captcha, unusual activity"); not posting'); }, stopFile);
  await assert.rejects(dispatch({ type: 'post' }), /does not match/);
  assert.equal(fs.existsSync(stopFile), false);
});
