'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');
const { createAccounts } = require('../src/accounts');
const { createExtensionBridge } = require('../src/bridge');
const { createCache } = require('../src/cache');
const { createStore } = require('../src/store');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'xmcp-acct-'));
const post = (id) => ({ url: `https://x.com/a/status/${id}`, author: '@a', text: `p${id}` });
const reply = (id) => ({ tweetId: id, tweetUrl: `https://x.com/a/status/${id}`, text: 'r', jobId: null, at: 'now' });

test('data is kept per X account; the first account adopts the old data/ files', () => {
  const dataDir = tmp();
  createStore(dataDir).addReply(reply('1')); // written before per-account storage
  const a = createAccounts({ dataDir, cache: { enabled: true } });
  assert.equal(a.current(), null);
  assert.equal(a.store.replies().length, 1);

  a.setCurrent('111');
  assert.equal(a.current(), '111');
  assert.ok(fs.existsSync(path.join(dataDir, 'accounts', '111', 'store.json')));
  assert.ok(!fs.existsSync(path.join(dataDir, 'store.json')));
  assert.equal(a.store.replies().length, 1, 'old replies moved to the first account');
  a.cache.save('profile', { label: 'me', items: [post('5')] });

  a.setCurrent('222');
  assert.equal(a.store.replies().length, 0, 'second account starts empty');
  assert.equal(a.cache.posts('profile').length, 0);
  a.store.addReply(reply('2'));

  a.setCurrent('111');
  assert.deepEqual(a.store.replies().map((r) => r.tweetId), ['1']);
  assert.deepEqual(a.cache.posts('profile').map((p) => p.id), ['5']);

  a.setCurrent('../evil');
  assert.equal(a.current(), '111', 'non-numeric ids are ignored');
});

test('two x-mcp processes see each other\'s writes instead of overwriting them', () => {
  const dir = tmp();
  const file = path.join(dir, 'cache.json');
  const one = createCache({ file });
  const two = createCache({ file });
  assert.equal(two.fresh('profile'), null);
  one.save('profile', { label: 'me', items: [post('7')] });
  assert.ok(two.fresh('profile'), 'second session reuses the first session\'s scrape');

  const s1 = createStore(dir);
  const s2 = createStore(dir);
  s1.addReply(reply('8'));
  s2.addReply(reply('9'));
  assert.deepEqual(createStore(dir).replies().map((r) => r.tweetId), ['8', '9']);
});

test('the bridge reports the account the extension says is logged in', async () => {
  const seen = [];
  const bridge = await createExtensionBridge({ port: 0, onAccount: (id) => seen.push(id) });
  const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}`);
  await new Promise((r) => ws.once('open', r));
  ws.send(JSON.stringify({ type: 'hello', xUserId: '123' }));
  ws.send(JSON.stringify({ type: 'account', xUserId: '456' }));
  ws.send(JSON.stringify({ type: 'hello' }));
  for (let i = 0; i < 50 && seen.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(seen, ['123', '456']);
  ws.close();
  bridge.close();
});

test('the handle the extension reads off x.com is saved on the current account', async () => {
  const a = createAccounts({ dataDir: tmp(), cache: { enabled: true } });
  const bridge = await createExtensionBridge({ port: 0, onAccount: a.setCurrent, onProfile: a.setHandle });
  const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}`);
  await new Promise((r) => ws.once('open', r));
  ws.send(JSON.stringify({ type: 'hello', xUserId: '123' }));
  ws.send(JSON.stringify({ type: 'profile_update', profile: { handle: '@Real_Name' } }));
  ws.send(JSON.stringify({ type: 'profile_update', profile: { handle: '../evil' } }));
  for (let i = 0; i < 50 && !a.local.read().profile.handle; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(a.local.read().profile.handle, 'Real_Name');
  ws.close();
  bridge.close();
});
