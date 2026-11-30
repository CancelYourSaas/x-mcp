'use strict';
// Sources = accounts the owner takes inspiration from. No harvest-and-spin: add/remove the
// handle, and read their latest posts live (cached like any other scrape).
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./helpers/env');

const SEED = { communities: [], sources: [{ handle: '@karanC_12', copyContent: true, copyRt: false }] };
const puts = (t) => t.fake.requests.filter((r) => r.method === 'PUT');
const post = (n) => ({ url: `https://x.com/karanC_12/status/10${n}`, author: '@karanC_12', text: `idea ${n}`, metrics: { likes: n, postedAt: '2026-10-01T09:00:00.000Z' } });

test('sources lists handles only', async () => {
  const t = await setup({ settings: SEED });
  assert.deepEqual((await t.core.sources()).sources, ['@karanC_12']);
  assert.equal(t.fake.mutating().length, 0);
  await t.close();
});

test('add_source appends a normalised handle, keeps the others, refuses duplicates and bad handles', async () => {
  const t = await setup({ settings: SEED });
  const r = await t.core.addSource({ handle: 'levelsio' });
  assert.deepEqual(r.sources, ['@karanC_12', '@levelsio']);
  assert.deepEqual(puts(t)[0].body.sources.map((s) => s.handle), ['@karanC_12', '@levelsio']);
  assert.equal(puts(t)[0].body.sources[0].copyContent, true, 'existing entries untouched');
  await assert.rejects(t.core.addSource({ handle: '@KaranC_12' }), /already/i);
  await assert.rejects(t.core.addSource({ handle: 'not a handle!' }), /handle/i);
  assert.equal(puts(t).length, 1);
  await t.close();
});

test('remove_source previews without confirm, then removes only that handle', async () => {
  const t = await setup({ settings: { ...SEED, sources: [...SEED.sources, { handle: '@robj3d3' }] } });
  const p = await t.core.removeSource({ handle: 'karanc_12' });
  assert.equal(p.status, 'preview');
  assert.equal(puts(t).length, 0);
  const r = await t.core.removeSource({ handle: 'karanc_12', confirm: true });
  assert.equal(r.status, 'removed');
  assert.deepEqual(puts(t)[0].body.sources.map((s) => s.handle), ['@robj3d3']);
  await assert.rejects(t.core.removeSource({ handle: 'nobody', confirm: true }), /not a source/i);
  await t.close();
});

test('source_posts reads a source live, then answers from the cache inside the TTL', async () => {
  const t = await setup({ settings: SEED, live: { source: { karanc_12: [post(1), post(2)] } }, cache: { ttlMinutes: 15 } });
  const a = await t.core.sourcePosts({ handle: '@karanC_12' });
  assert.equal(a.source, 'live');
  assert.deepEqual(a.posts.map((p) => p.text), ['idea 2', 'idea 1']);
  const b = await t.core.sourcePosts({ handle: 'karanC_12' });
  assert.equal(b.source, 'cache');
  assert.equal(t.fake.requests.filter((r) => r.path === '/api/scrape/live').length, 1);
  await assert.rejects(t.core.sourcePosts({ handle: 'stranger' }), /not a source/i);
  await t.close();
});
