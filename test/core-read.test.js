'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup, cand, hoursAgo } = require('./helpers/env');

test('top_posts ranks harvested posts, excludes the owner (handle from /api/voice)', async () => {
  const t = await setup({ candidates: [
    cand('1', { metrics: { likes: 40, postedAt: hoursAgo(2) } }),
    cand('2', { author: '@owner', metrics: { likes: 999, postedAt: hoursAgo(1) } }),
    cand('3', { metrics: { likes: 10, postedAt: hoursAgo(2) } }),
    cand('4', { source: 'source', metrics: { likes: 100, postedAt: hoursAgo(2) } }),
  ] });
  const r = await t.core.topPosts({ period: 'today', limit: 10 });
  assert.deepEqual(r.posts.map((p) => p.id), ['4', '1', '3']);
  assert.ok(t.fake.requests.some((q) => q.path === '/api/voice'));
  assert.equal(t.fake.mutating().length, 0);
  await t.close();
});

test('top_posts still works when the owner handle is unknown', async () => {
  const t = await setup({ voice: null, candidates: [cand('1')] });
  assert.equal((await t.core.topPosts({ period: 'week' })).posts.length, 1);
  await t.close();
});

test('reply_opportunities asks for community candidates and filters by topic and group', async () => {
  const t = await setup({ candidates: [
    cand('1', { text: 'How do you set pricing?' }),
    cand('2', { text: 'pricing in other group', group: 'other' }),
    cand('3', { text: 'something else' }),
    cand('4', { text: 'Pricing is hard', status: 'ignored' }),
  ] });
  const r = await t.core.replyOpportunities({ topic: 'pricing', group: 'buildinpublic', limit: 5 });
  assert.deepEqual(r.opportunities.map((p) => p.id), ['1']);
  const q = t.fake.requests.find((x) => x.path === '/api/candidates');
  assert.equal(q.query.for, 'replies');
  assert.equal(q.query.group, undefined, 'group is matched locally (normalised), not by the server');
  await t.close();
});

test('queue returns scheduled and sending jobs only', async () => {
  const t = await setup({ jobs: [
    { id: 'a', type: 'post', status: 'queued', text: 'q', scheduledFor: '2026-10-02T09:00:00.000Z' },
    { id: 'b', type: 'post', status: 'sending', text: 's' },
    { id: 'c', type: 'post', status: 'draft', text: 'd' },
    { id: 'd', type: 'post', status: 'done', text: 'x' },
  ] });
  t.store.tagJob('a', 'x-mcp');
  const r = await t.core.queue();
  assert.deepEqual(r.items.map((i) => i.id), ['a', 'b']);
  assert.equal(r.items[0].project, 'x-mcp');
  assert.equal(r.count, 2);
  await t.close();
});

test('calendar groups jobs by day and tags projects', async () => {
  const at = (d) => new Date(2026, 9, d, 12).toISOString();
  const t = await setup({ jobs: [
    { id: 'a', type: 'post', status: 'queued', text: 'q', scheduledFor: at(5) },
    { id: 'b', type: 'post', status: 'done', text: 'sent', updatedAt: at(1), metrics: { likes: 2, postedAt: at(1) } },
  ] });
  t.store.tagJob('a', 'leadreplies');
  const r = await t.core.calendar({ from: '2026-10-01', to: '2026-10-07' });
  assert.equal(r.total, 2);
  assert.equal(r.days.find((d) => d.date === '2026-10-05').items[0].project, 'leadreplies');
  await t.close();
});

test('stats combines /api/jobs with /api/stats hourly', async () => {
  const hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, posts: hour === 9 ? 3 : 0, replies: 0 }));
  const t = await setup({ stats: { day: '2026-10-01', hourly }, jobs: [
    { id: 'a', type: 'post', status: 'done', text: 'sent', updatedAt: new Date(2026, 9, 1, 8).toISOString(), metrics: { likes: 3, postedAt: new Date(2026, 9, 1, 8).toISOString() } },
  ] });
  const r = await t.core.stats({ days: 7 });
  assert.equal(r.days.length, 7);
  assert.equal(r.days.at(-1).count, 1);
  assert.deepEqual(r.bestHours, [{ hour: 9, count: 3 }]);
  assert.equal(r.engagement.length, 1);
  await t.close();
});

test('projects lists the store with post counts', async () => {
  const t = await setup({ jobs: [{ id: 'a', type: 'post', status: 'queued', text: 'q' }] });
  t.store.tagJob('a', 'x-mcp');
  const r = await t.core.projects();
  assert.equal(r.projects.length, 3);
  assert.equal(r.projects.find((p) => p.name === 'x-mcp').posts, 1);
  await t.close();
});

test('harvest_status passes xgorithm status through', async () => {
  const t = await setup();
  assert.equal((await t.core.harvestStatus()).extensionConnected, true);
  await t.close();
});
