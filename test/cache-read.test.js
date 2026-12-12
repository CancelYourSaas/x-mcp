'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { setup, cand, hoursAgo } = require('./helpers/env');

const COMM = '4444444444444444444';
const live = (id, o = {}) => ({ url: `https://x.com/u${id}/status/${id}`, author: `@u${id}`, text: `fresh ${id}`, metrics: { likes: 5, replies: 0, reposts: 0, postedAt: hoursAgo(1) }, ...o });
const scrapes = (t) => t.fake.requests.filter((r) => r.path === '/api/scrape/live');
const ON = { cache: { ttlMinutes: 15 } };

test('first read scrapes live and caches; a second within the TTL reuses the cache', async () => {
  const t = await setup({ live: { community: { [COMM]: [live('900', { metrics: { likes: 90, postedAt: hoursAgo(1) } })] } } }, {}, ON);
  const a = await t.core.topPosts({ period: 'today', group: 'buildinpublic' });
  assert.equal(a.source, 'live');
  assert.ok(a.scrapedAt);
  t.clock.now = new Date(t.NOW.getTime() + 10 * 60e3);
  const b = await t.core.topPosts({ period: 'today', group: 'Build in public' });
  assert.equal(b.source, 'cache');
  assert.equal(b.scrapedAt, a.scrapedAt);
  assert.deepEqual(b.posts.map((p) => p.id), ['900']);
  assert.equal(scrapes(t).length, 1);
  t.clock.now = new Date(t.NOW.getTime() + 16 * 60e3);
  assert.equal((await t.core.topPosts({ period: 'today', group: 'buildinpublic' })).source, 'live');
  assert.equal(scrapes(t).length, 2);
  await t.close();
});

test('refresh:true forces a live scrape even inside the TTL', async () => {
  const t = await setup({ live: { community: { [COMM]: [live('1')] } } }, {}, ON);
  await t.core.replyOpportunities({ group: 'buildinpublic' });
  const r = await t.core.replyOpportunities({ group: 'buildinpublic', refresh: true });
  assert.equal(r.source, 'live');
  assert.equal(scrapes(t).length, 2);
  await t.close();
});

test('cached posts from earlier scrapes stay available after a newer scrape', async () => {
  const t = await setup({ live: { community: { [COMM]: [live('1')] } } }, {}, ON);
  await t.core.topPosts({ period: 'today', group: 'buildinpublic' });
  t.fake.state.live.community[COMM] = [live('2')];
  const r = await t.core.topPosts({ period: 'today', group: 'buildinpublic', refresh: true });
  assert.deepEqual(r.posts.map((p) => p.id).sort(), ['1', '2']);
  await t.close();
});

test('fresh:false never scrapes: DB plus cache, source db', async () => {
  const t = await setup({ live: { community: { [COMM]: [live('7')] } }, candidates: [cand('1')] }, {}, ON);
  await t.core.topPosts({ period: 'today', group: 'buildinpublic' });
  const r = await t.core.topPosts({ period: 'today', group: 'buildinpublic', fresh: false });
  assert.equal(r.source, 'db');
  assert.deepEqual(r.posts.map((p) => p.id).sort(), ['1', '7']);
  assert.equal(scrapes(t).length, 1);
  await t.close();
});

test('a failed live scrape still answers from cache + DB as stale, source db', async () => {
  const t = await setup({ live: { community: { [COMM]: [live('7')] } }, candidates: [cand('1')] }, {}, ON);
  await t.core.topPosts({ period: 'today', group: 'buildinpublic' });
  t.fake.state.liveError = { status: 409, error: 'extension offline' };
  const r = await t.core.topPosts({ period: 'today', group: 'buildinpublic', refresh: true });
  assert.equal(r.stale, true);
  assert.equal(r.source, 'db');
  assert.deepEqual(r.posts.map((p) => p.id).sort(), ['1', '7']);
  await t.close();
});

test('my_latest_posts uses the profile snapshot within the TTL, refresh forces live', async () => {
  const t = await setup({ live: { profile: [live('1', { text: 'mine' })] } }, {}, ON);
  assert.equal((await t.core.myLatestPosts({})).source, 'live');
  const b = await t.core.myLatestPosts({});
  assert.equal(b.source, 'cache');
  assert.equal(b.posts[0].text, 'mine');
  assert.equal((await t.core.myLatestPosts({ refresh: true })).source, 'live');
  assert.equal(scrapes(t).length, 2);
  const db = await t.core.myLatestPosts({ fresh: false });
  assert.equal(db.source, 'db');
  assert.equal(db.posts[0].text, 'mine', 'cached profile posts answer without scraping');
  await t.close();
});

test('profile posts never leak into community rankings', async () => {
  const t = await setup({ live: { profile: [live('1', { text: 'mine' })] } }, {}, ON);
  await t.core.myLatestPosts({});
  const r = await t.core.topPosts({ period: 'today', fresh: false });
  assert.equal(r.posts.length, 0);
  await t.close();
});

test('cache off: behaves as before, always live, no file written, source reported', async () => {
  const t = await setup({ live: { community: { [COMM]: [live('1')] } } });
  const a = await t.core.topPosts({ period: 'today', group: 'buildinpublic' });
  const b = await t.core.topPosts({ period: 'today', group: 'buildinpublic' });
  assert.equal(a.source, 'live');
  assert.equal(b.source, 'live');
  assert.equal(scrapes(t).length, 2);
  assert.equal(fs.existsSync(t.cacheFile), false);
  await t.close();
});

test('cache_stats and clear_cache (preview first)', async () => {
  const t = await setup({ live: { community: { [COMM]: [live('1'), live('2')] }, profile: [live('3')] } }, {}, ON);
  await t.core.topPosts({ period: 'today', group: 'buildinpublic' });
  await t.core.myLatestPosts({});
  const s = await t.core.cacheStats();
  assert.equal(s.enabled, true);
  assert.equal(s.posts, 3);
  assert.deepEqual(s.targets.map((x) => x.label).sort(), ['Build in public', 'profile']);
  assert.equal(s.settings.ttlMinutes, 15);
  const p = await t.core.clearCache({ target: 'buildinpublic' });
  assert.equal(p.status, 'preview');
  assert.equal(p.posts, 2);
  assert.match(p.instruction, /call again with confirm:true/);
  assert.equal((await t.core.cacheStats()).posts, 3);
  const r = await t.core.clearCache({ target: 'buildinpublic', confirm: true });
  assert.equal(r.status, 'cleared');
  assert.equal((await t.core.cacheStats()).posts, 1);
  await assert.rejects(t.core.clearCache({ target: 'nope' }), /unknown cache target/i);
  assert.equal((await t.core.clearCache({ confirm: true })).status, 'cleared');
  assert.equal((await t.core.cacheStats()).posts, 0);
  await t.close();
});

test('search_posts matches case-insensitively over cache + DB, ranks by velocity, never scrapes', async () => {
  const t = await setup({
    live: { community: { [COMM]: [live('10', { text: 'How we handle PRICING tiers', metrics: { likes: 50, postedAt: hoursAgo(2) } }), live('11', { text: 'unrelated' })] } },
    candidates: [cand('1', { text: 'pricing page teardown', metrics: { likes: 5, postedAt: hoursAgo(2) } }), cand('2', { text: 'pricing old', metrics: { likes: 99, postedAt: hoursAgo(24 * 20) } }), cand('3', { text: 'pricing elsewhere', group: 'other' })],
  }, {}, ON);
  await t.core.topPosts({ period: 'today', group: 'buildinpublic' });
  const before = scrapes(t).length;
  const r = await t.core.searchPosts({ query: 'pricing', days: 7 });
  assert.deepEqual(r.posts.map((p) => p.id), ['10', '1', '3']);
  const g = await t.core.searchPosts({ query: 'PRICING', group: 'buildinpublic', days: 30, limit: 5 });
  assert.deepEqual(g.posts.map((p) => p.id), ['10', '1', '2']);
  assert.ok(g.posts.every((p) => /pricing/i.test(p.text)));
  assert.equal(g.posts.length, 3);
  assert.equal(scrapes(t).length, before);
  await assert.rejects(t.core.searchPosts({ query: '  ' }), /query/);
  await t.close();
});
