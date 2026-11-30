'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { velocity, topPosts, replyOpportunities } = require('../src/rank');

const NOW = new Date('2026-10-01T12:00:00Z');
const hoursAgo = (h) => new Date(NOW.getTime() - h * 3600e3).toISOString();
const cand = (id, o = {}) => ({
  id, source: 'community', group: 'buildinpublic', status: 'new', author: `@user${id}`, text: `post ${id}`,
  tweetUrl: `https://x.com/u${id}/status/${id}`, metrics: { likes: 0, replies: 0, reposts: 0, postedAt: hoursAgo(2) }, ...o,
});

test('velocity = (likes + 2*replies + 3*reposts) / hours', () => {
  const v = velocity({ likes: 10, replies: 5, reposts: 2, postedAt: hoursAgo(4) }, NOW);
  assert.equal(v, (10 + 10 + 6) / 4);
});
test('velocity clamps very fresh posts to 0.5h and handles missing data', () => {
  assert.equal(velocity({ likes: 3, postedAt: hoursAgo(0) }, NOW), 6);
  assert.equal(velocity({ likes: 3 }, NOW), null, 'no date => cannot rank');
  assert.equal(velocity(null, NOW), null);
});

test('top_posts ranks by velocity and respects the period', () => {
  const items = [
    cand('slow', { metrics: { likes: 10, postedAt: hoursAgo(10) } }), // 1/h
    cand('fast', { metrics: { likes: 30, replies: 5, postedAt: hoursAgo(3) } }), // 40/3
    cand('old', { metrics: { likes: 9999, postedAt: hoursAgo(30) } }),
    cand('mid', { metrics: { likes: 20, postedAt: hoursAgo(5) } }), // 4/h
  ];
  const today = topPosts(items, { period: 'today', limit: 10, now: NOW });
  assert.deepEqual(today.map((r) => r.id), ['fast', 'mid', 'slow']);
  assert.deepEqual(today.map((r) => r.rank), [1, 2, 3]);
  const week = topPosts(items, { period: 'week', limit: 1, now: NOW });
  assert.deepEqual(week.map((r) => r.id), ['old']);
  assert.ok(today[0].url && today[0].author && today[0].metrics && today[0].velocity > 0 && today[0].ageHours);
});

test('top_posts excludes the owner, own-scrape sources and handle casing variants', () => {
  const items = [
    cand('own', { author: '@Owner', metrics: { likes: 500, postedAt: hoursAgo(1) } }),
    cand('own2', { author: 'owner', metrics: { likes: 500, postedAt: hoursAgo(1) } }),
    cand('voice', { source: 'voice', metrics: { likes: 500, postedAt: hoursAgo(1) } }),
    cand('perf', { source: 'perf', metrics: { likes: 500, postedAt: hoursAgo(1) } }),
    cand('ok', { metrics: { likes: 1, postedAt: hoursAgo(1) } }),
  ];
  const r = topPosts(items, { period: 'today', limit: 10, now: NOW, ownerHandle: '@owner' });
  assert.deepEqual(r.map((x) => x.id), ['ok']);
});

test('top_posts honours limit and group', () => {
  const items = [1, 2, 3].map((i) => cand(String(i), { metrics: { likes: i, postedAt: hoursAgo(1) } }));
  items.push(cand('g2', { group: 'other', metrics: { likes: 99, postedAt: hoursAgo(1) } }));
  assert.equal(topPosts(items, { period: 'today', limit: 2, now: NOW }).length, 2);
  assert.deepEqual(topPosts(items, { period: 'today', group: 'other', now: NOW }).map((r) => r.id), ['g2']);
});

test('reply_opportunities: community, open, recent, topic match', () => {
  const items = [
    cand('a', { text: 'What is a fair PRICING model for a small saas?', metrics: { likes: 4, postedAt: hoursAgo(3) } }),
    cand('b', { text: 'Pricing pages are hard', status: 'ignored' }),
    cand('c', { text: 'Pricing thoughts', status: 'queued' }), // queued = a draft exists, still an opportunity
    cand('d', { text: 'Pricing thoughts', status: 'replied' }),
    cand('e', { text: 'pricing again', metrics: { likes: 50, postedAt: hoursAgo(100) } }),
    cand('f', { text: 'unrelated', metrics: { likes: 50, postedAt: hoursAgo(1) } }),
    cand('g', { text: 'pricing from a source account', source: 'source' }),
    cand('h', { text: 'my own pricing take', author: '@owner' }),
  ];
  const r = replyOpportunities(items, { topic: 'pricing', limit: 10, now: NOW, ownerHandle: '@owner' });
  assert.deepEqual(r.map((x) => x.id), ['a', 'c']);
  assert.ok(r[0].url && r[0].author && r[0].text && r[0].metrics && typeof r[0].ageHours === 'number');
});

test('reply_opportunities: no topic returns all open recent, best first; multiword phrase match', () => {
  const items = [
    cand('lo', { metrics: { likes: 1, postedAt: hoursAgo(2) } }),
    cand('hi', { metrics: { likes: 40, postedAt: hoursAgo(2) } }),
    cand('p', { text: 'How do you handle Customer Churn?', metrics: { likes: 0, postedAt: hoursAgo(2) } }),
  ];
  assert.deepEqual(replyOpportunities(items, { limit: 2, now: NOW }).map((x) => x.id), ['hi', 'lo']);
  assert.deepEqual(replyOpportunities(items, { topic: 'customer churn', now: NOW }).map((x) => x.id), ['p']);
});
