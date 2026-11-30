'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { createMcpServer } = require('../src/mcp');
const { setup } = require('./helpers/env');

const SEED = {
  postsPerDay: 5, repliesPerDay: 10, postModes: ['insight'], postWindowStart: '08:00', postWindowEnd: '22:00', enabled: false,
  replyStyleTone: 'friendly', harvestEnabled: true,
  imageApiKey: 'sk-secret', imageApiUrl: 'https://img.example/v1', someToken: 'tok', password: 'pw',
  communities: [{ id: '1493446837214187523', label: 'Build in public', url: 'https://x.com/i/communities/1493446837214187523' }],
};
const puts = (t) => t.fake.requests.filter((r) => r.method === 'PUT');

test('settings returns only whitelisted keys and never secrets', async () => {
  const t = await setup({ settings: SEED });
  const s = await t.core.settings();
  assert.equal(s.postsPerDay, 5);
  assert.equal(s.enabled, false);
  assert.equal(s.communities.length, 1);
  assert.deepEqual(s.discoveredCommunities, []);
  assert.doesNotMatch(JSON.stringify(s), /imageApi|secret|someToken|password|sk-/i);
  assert.equal(t.fake.mutating().length, 0);
  await t.close();
});

test('update_settings rejects unknown keys listing the allowed ones, and bad values, without writing', async () => {
  const t = await setup({ settings: SEED });
  await assert.rejects(t.core.updateSettings({ patch: { imageApiKey: 'x' } }), /imageApiKey.*allowed.*postsPerDay/is);
  await assert.rejects(t.core.updateSettings({ patch: { discoveredCommunities: [] } }), /allowed/i);
  for (const bad of [{ postsPerDay: 0 }, { postsPerDay: 51 }, { repliesPerDay: 'x' }, { postWindowStart: '8am' }, { postWindowEnd: '25:00' }, { postModes: [''] }, { postModes: 'a' }, { enabled: 'yes' }, { generalTone: 5 }]) {
    await assert.rejects(t.core.updateSettings({ patch: bad, confirm: true }), /invalid/i, JSON.stringify(bad));
  }
  assert.equal(puts(t).length, 0);
  await t.close();
});

test('update_settings previews risky keys (old -> new) and changes nothing without confirm', async () => {
  const t = await setup({ settings: SEED });
  const p = await t.core.updateSettings({ patch: { postsPerDay: 8, enabled: true, generalTone: 'new' } });
  assert.equal(p.status, 'preview');
  assert.deepEqual(p.changes.postsPerDay, { from: 5, to: 8 });
  assert.deepEqual(p.changes.enabled, { from: false, to: true });
  assert.match(p.instruction, /confirm:true/);
  assert.equal(puts(t).length, 0);
  const r = await t.core.updateSettings({ patch: { postsPerDay: 8, enabled: true, generalTone: 'new' }, confirm: true });
  assert.equal(r.status, 'updated');
  assert.deepEqual(puts(t)[0].body, { postsPerDay: 8, enabled: true, generalTone: 'new' });
  assert.equal(t.fake.state.settings.imageApiKey, 'sk-secret');
  assert.equal(r.settings.postsPerDay, 8);
  assert.doesNotMatch(JSON.stringify(r), /sk-secret/);
  await t.close();
});

test('update_settings applies harmless keys without confirm', async () => {
  const t = await setup({ settings: SEED });
  const r = await t.core.updateSettings({ patch: { replyStyleTone: 'witty', postModes: ['insight', 'story'], harvestPages: 3 } });
  assert.equal(r.status, 'updated');
  assert.deepEqual(puts(t)[0].body, { replyStyleTone: 'witty', postModes: ['insight', 'story'], harvestPages: 3 });
  await t.close();
});

test('update_settings with an unchanged risky value needs no confirm', async () => {
  const t = await setup({ settings: SEED });
  assert.equal((await t.core.updateSettings({ patch: { postsPerDay: 5 } })).status, 'updated');
  await t.close();
});

// Communities are managed by communities/add_community/remove_community/discover_communities (test/communities.test.js).

test('settings tools over MCP', async () => {
  const t = await setup({ settings: SEED });
  const client = new Client({ name: 'test', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([createMcpServer(t.core).connect(a), client.connect(b)]);
  const { tools } = await client.listTools();
  assert.equal(tools.find((x) => x.name === 'settings').annotations.readOnlyHint, true);
  assert.ok(tools.find((x) => x.name === 'update_settings'));
  const r = await client.callTool({ name: 'update_settings', arguments: { patch: { postsPerDay: 9 } } });
  assert.equal(JSON.parse(r.content[0].text).status, 'preview');
  const bad = await client.callTool({ name: 'update_settings', arguments: { patch: { imageApiKey: 'x' } } });
  assert.equal(bad.isError, true);
  await client.close(); await t.close();
});
