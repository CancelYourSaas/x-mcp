'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup, cand, hoursAgo } = require('./helpers/env');

const COMM = '1493446837214187523';
const live = (id, o = {}) => ({ url: `https://x.com/u${id}/status/${id}`, author: `@u${id}`, text: `fresh ${id}`, metrics: { likes: 5, replies: 0, reposts: 0, views: 100, postedAt: hoursAgo(1) }, ...o });
const scrapes = (t) => t.fake.requests.filter((r) => r.path === '/api/scrape/live');

test('top_posts defaults to a fresh scrape of the community and ranks fresh items', async () => {
  const t = await setup({ live: { community: { [COMM]: [live('900', { metrics: { likes: 90, postedAt: hoursAgo(1) } })] } }, candidates: [cand('1', { metrics: { likes: 10, postedAt: hoursAgo(2) } })] });
  const r = await t.core.topPosts({ period: 'today', group: 'buildinpublic', limit: 10 });
  assert.deepEqual(r.posts.map((p) => p.id), ['900', '1']);
  assert.equal(r.fresh, true);
  assert.equal(r.stale, undefined);
  assert.equal(scrapes(t).length, 1);
  assert.deepEqual(scrapes(t)[0].body.kind, 'community');
  assert.equal(scrapes(t)[0].body.community, 'Build in public', 'normalised group resolved to the configured label');
  assert.equal(t.fake.mutating().length, 0);
  await t.close();
});

test('fresh:false and no group never scrape', async () => {
  const t = await setup({ candidates: [cand('1')] });
  const a = await t.core.topPosts({ period: 'week', group: 'buildinpublic', fresh: false });
  const b = await t.core.topPosts({ period: 'week' });
  assert.equal(scrapes(t).length, 0);
  assert.equal(a.fresh, false);
  assert.equal(b.fresh, false);
  await t.close();
});

test('merge dedupes by status id, keeps DB fields (draftJobId) but takes fresh metrics', async () => {
  const t = await setup({
    live: { community: { [COMM]: [live('5', { metrics: { likes: 77, postedAt: hoursAgo(1) } })] } },
    candidates: [cand('5', { status: 'suggested', metrics: { likes: 1, postedAt: hoursAgo(3) } })],
    jobs: [{ id: 'dj', type: 'reply', status: 'draft', text: 'my draft', tweetUrl: 'https://x.com/user5/status/5' }],
  });
  const r = await t.core.replyOpportunities({ group: 'Build in public', limit: 10 });
  assert.equal(r.opportunities.length, 1);
  assert.equal(r.opportunities[0].draftJobId, 'dj');
  assert.equal(r.opportunities[0].metrics.likes, 77);
  assert.equal(r.opportunities[0].status, 'suggested');
  await t.close();
});

test('reply_opportunities drops fresh posts by the owner and ones with a reply in flight', async () => {
  const t = await setup({
    live: { community: { [COMM]: [live('1', { author: '@owner' }), live('2'), live('3')] } },
    jobs: [{ id: 'q', type: 'reply', status: 'queued', text: 'x', tweetUrl: 'https://x.com/u3/status/3' }],
  });
  const r = await t.core.replyOpportunities({ group: 'buildinpublic' });
  assert.deepEqual(r.opportunities.map((o) => o.id), ['2']);
  await t.close();
});

test('live scrape failure falls back to DB with stale:true and a reason', async () => {
  for (const status of [409, 504, 502]) {
    const t = await setup({ liveError: { status, error: 'extension offline' }, candidates: [cand('1')] });
    const r = await t.core.topPosts({ period: 'today', group: 'buildinpublic' });
    assert.equal(r.stale, true, String(status));
    assert.match(r.reason, /extension offline/);
    assert.deepEqual(r.posts.map((p) => p.id), ['1']);
    const o = await t.core.replyOpportunities({ group: 'buildinpublic' });
    assert.equal(o.stale, true);
    assert.equal(o.opportunities.length, 1);
    await t.close();
  }
});

test('my_latest_posts scrapes the profile, newest first', async () => {
  const t = await setup({ live: { profile: [live('1', { text: 'old', metrics: { likes: 1, postedAt: hoursAgo(30) } }), live('2', { text: 'new', metrics: { likes: 9, postedAt: hoursAgo(1) } })] } });
  const r = await t.core.myLatestPosts({ limit: 1 });
  assert.equal(scrapes(t)[0].body.kind, 'profile');
  assert.equal(r.fresh, true);
  assert.equal(r.posts.length, 1);
  assert.deepEqual(Object.keys(r.posts[0]).sort(), ['metrics', 'postedAt', 'text', 'url']);
  assert.equal(r.posts[0].text, 'new');
  assert.equal(r.posts[0].url, 'https://x.com/u2/status/2');
  assert.equal(r.posts[0].postedAt, hoursAgo(1));
  assert.equal(t.fake.mutating().length, 0);
  await t.close();
});

test('my_latest_posts fresh:false and failures use the DB (own scraped posts) with stale', async () => {
  const seed = { candidates: [cand('8', { source: 'voice', text: 'db own', metrics: { likes: 2, postedAt: hoursAgo(5) } }), cand('9', { source: 'community' })] };
  const a = await setup(seed);
  const r1 = await a.core.myLatestPosts({ fresh: false });
  assert.equal(scrapes(a).length, 0);
  assert.deepEqual(r1.posts.map((p) => p.text), ['db own']);
  await a.close();
  const b = await setup({ ...seed, liveError: { status: 504, error: 'timed out' } });
  const r2 = await b.core.myLatestPosts({});
  assert.equal(r2.stale, true);
  assert.match(r2.reason, /timed out/);
  assert.deepEqual(r2.posts.map((p) => p.text), ['db own']);
  await b.close();
});

test('client uses a long timeout for the live scrape', async () => {
  const t = await setup();
  const seen = [];
  const orig = global.fetch;
  global.fetch = (u, o) => { if (String(u).endsWith('/api/scrape/live')) seen.push(o.signal); return orig(u, o); };
  try { await t.client.scrapeLive({ kind: 'profile' }); } finally { global.fetch = orig; }
  assert.ok(seen[0] instanceof AbortSignal);
  await t.close();
});
