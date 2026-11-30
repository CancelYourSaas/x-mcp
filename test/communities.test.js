'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup, cand } = require('./helpers/env');

const A = { id: '1493446837214187523', label: 'Build in public', url: 'https://x.com/i/communities/1493446837214187523' };
const B = { id: '1111111111111111111', label: 'Indie Hackers', url: 'https://x.com/i/communities/1111111111111111111' };
const puts = (t) => t.fake.requests.filter((r) => r.method === 'PUT');

test('communities lists configured (active) and discovered suggestions', async () => {
  const t = await setup({ settings: { communities: [A], other: 1 }, discovered: [B, A] });
  const r = await t.core.communities();
  assert.deepEqual(r.communities, [{ label: 'Build in public', id: A.id, url: A.url, active: true }]);
  assert.deepEqual(r.discovered.map((d) => d.id), [B.id], 'already-added ones are not suggestions');
  assert.equal(t.fake.mutating().length, 0);
  await t.close();
});

test('add_community accepts url or id, keeps every other community and setting, returns the list', async () => {
  const t = await setup({ settings: { communities: [A], postsPerDay: 5 } });
  const r = await t.core.addCommunity({ url: 'https://x.com/i/communities/1111111111111111111/', label: 'Indie Hackers' });
  assert.equal(r.added, true);
  assert.deepEqual(puts(t)[0].body, { communities: [A, B] });
  assert.equal(t.fake.state.settings.postsPerDay, 5);
  assert.deepEqual(r.communities.map((c) => c.id), [A.id, B.id]);
  const byId = await setup({ settings: { communities: [A] } });
  await byId.core.addCommunity({ id: '2222222222222222222' });
  assert.equal(byId.fake.state.settings.communities[1].label, 'Community 2222222222222222222');
  assert.equal(byId.fake.state.settings.communities[1].url, 'https://x.com/i/communities/2222222222222222222');
  await t.close(); await byId.close();
});

test('add_community takes the label from a discovered suggestion when none is given', async () => {
  const t = await setup({ settings: { communities: [A] }, discovered: [B] });
  await t.core.addCommunity({ id: B.id });
  assert.equal(t.fake.state.settings.communities[1].label, 'Indie Hackers');
  await t.close();
});

test('add_community rejects bad input and duplicates without writing', async () => {
  const t = await setup({ settings: { communities: [A] } });
  for (const bad of ['https://x.com/someone', '123', 'https://evil.com/i/communities/1493446837214187523', '']) {
    await assert.rejects(t.core.addCommunity({ url: bad }), /community/i, bad);
  }
  await assert.rejects(t.core.addCommunity({ id: '3333333333333333333', label: 'build IN public' }), /already.*Build in public/i);
  const same = await t.core.addCommunity({ id: A.id });
  assert.equal(same.added, false);
  assert.equal(puts(t).length, 0);
  await t.close();
});

test('remove_community previews with counts, confirm removes only that one', async () => {
  const t = await setup({
    settings: { communities: [A, B] },
    candidates: [cand('1'), cand('2'), cand('3', { group: 'Indie Hackers' })],
  }, {}, { cache: {} });
  t.cache.save(A.id, { label: A.label, items: [{ url: 'https://x.com/a/status/50', author: '@a', text: 'cached', metrics: {} }] });
  const p = await t.core.removeCommunity({ community: 'buildinpublic' });
  assert.equal(p.status, 'preview');
  assert.equal(p.community.id, A.id);
  assert.equal(p.candidates, 2);
  assert.equal(p.cachedPosts, 1);
  assert.match(p.instruction, /call again with confirm:true/);
  assert.equal(puts(t).length, 0);
  const r = await t.core.removeCommunity({ community: A.id, confirm: true });
  assert.equal(r.status, 'removed');
  assert.deepEqual(puts(t)[0].body, { communities: [B] });
  assert.deepEqual(r.communities.map((c) => c.id), [B.id]);
  await assert.rejects(t.core.removeCommunity({ community: 'nope' }), /unknown community.*Indie Hackers/i);
  await t.close();
});

test('discover_communities starts the scan and returns what the server then lists', async () => {
  const t = await setup({ settings: { communities: [A] }, discoverFound: [B] });
  const r = await t.core.discoverCommunities();
  assert.equal(t.fake.requests.filter((q) => q.path === '/api/communities/discover').length, 1);
  assert.deepEqual(r.discovered.map((d) => d.id), [B.id]);
  await t.close();
  const off = await setup({ discoverOffline: true });
  await assert.rejects(off.core.discoverCommunities(), /offline/i);
  await off.close();
});
