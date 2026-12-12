'use strict';
// Sources = accounts the owner takes inspiration from. No harvest-and-spin: add/remove the
// handle, and read their latest posts live (cached like any other scrape).
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./helpers/env');

const SEED = { communities: [], sources: [{ handle: '@alice_dev', copyContent: true, copyRt: false }] };
const puts = (t) => t.fake.requests.filter((r) => r.method === 'PUT');
const post = (n) => ({ url: `https://x.com/alice_dev/status/10${n}`, author: '@alice_dev', text: `idea ${n}`, metrics: { likes: n, postedAt: '2026-10-01T09:00:00.000Z' } });

test('sources lists handles only', async () => {
  const t = await setup({ settings: SEED });
  assert.deepEqual((await t.core.sources()).sources, ['@alice_dev']);
  assert.equal(t.fake.mutating().length, 0);
  await t.close();
});

test('add_source appends a normalised handle, keeps the others, refuses duplicates and bad handles', async () => {
  const t = await setup({ settings: SEED });
  const r = await t.core.addSource({ handle: 'bob_builds' });
  assert.deepEqual(r.sources, ['@alice_dev', '@bob_builds']);
  assert.deepEqual(puts(t)[0].body.sources.map((s) => s.handle), ['@alice_dev', '@bob_builds']);
  assert.equal(puts(t)[0].body.sources[0].copyContent, true, 'existing entries untouched');
  await assert.rejects(t.core.addSource({ handle: '@Alice_Dev' }), /already/i);
  await assert.rejects(t.core.addSource({ handle: 'not a handle!' }), /handle/i);
  assert.equal(puts(t).length, 1);
  await t.close();
});

test('remove_source previews without confirm, then removes only that handle', async () => {
  const t = await setup({ settings: { ...SEED, sources: [...SEED.sources, { handle: '@dana_x' }] } });
  const p = await t.core.removeSource({ handle: 'alice_dev' });
  assert.equal(p.status, 'preview');
  assert.equal(puts(t).length, 0);
  const r = await t.core.removeSource({ handle: 'alice_dev', confirm: true });
  assert.equal(r.status, 'removed');
  assert.deepEqual(puts(t)[0].body.sources.map((s) => s.handle), ['@dana_x']);
  await assert.rejects(t.core.removeSource({ handle: 'nobody', confirm: true }), /not a source/i);
  await t.close();
});

test('source_posts reads a source live, then answers from the cache inside the TTL', async () => {
  const t = await setup({ settings: SEED, live: { source: { alice_dev: [post(1), post(2)] } }, cache: { ttlMinutes: 15 } });
  const a = await t.core.sourcePosts({ handle: '@alice_dev' });
  assert.equal(a.source, 'live');
  assert.deepEqual(a.posts.map((p) => p.text), ['idea 2', 'idea 1']);
  const b = await t.core.sourcePosts({ handle: 'alice_dev' });
  assert.equal(b.source, 'cache');
  assert.equal(t.fake.requests.filter((r) => r.path === '/api/scrape/live').length, 1);
  await assert.rejects(t.core.sourcePosts({ handle: 'stranger' }), /not a source/i);
  await t.close();
});
