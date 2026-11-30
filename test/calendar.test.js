'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildCalendar, buildStats } = require('../src/calendar');

const at = (d, h = 12) => new Date(2026, 9, d, h, 0).toISOString(); // Oct d, local
const projects = { j1: 'leadreplies', j2: 'leadreplies', j3: 'x-mcp' };
const projectOf = (id) => projects[id] || null;
const jobs = [
  { id: 'j1', type: 'post', status: 'queued', text: 'one', scheduledFor: at(5) },
  { id: 'j2', type: 'post', status: 'queued', text: 'two', scheduledFor: at(5, 18) },
  { id: 'j3', type: 'post', status: 'done', text: 'sent', updatedAt: at(3), publishedUrl: 'https://x.com/o/status/9', metrics: { likes: 5, replies: 1, reposts: 1, views: 100, postedAt: at(3) } },
  { id: 'j4', type: 'post', status: 'draft', text: 'draft', scheduledFor: null },
  { id: 'j5', type: 'reply', status: 'queued', text: 'reply', scheduledFor: at(5) },
  { id: 'j6', type: 'post', status: 'sending', text: 'now', scheduledFor: at(2) },
  { id: 'j7', type: 'post', status: 'queued', text: 'outside', scheduledFor: at(25) },
];

test('calendar groups scheduled and sent posts by local day, including empty days', () => {
  const cal = buildCalendar(jobs, { from: '2026-10-02', to: '2026-10-06', projectOf });
  assert.deepEqual(cal.days.map((d) => d.date), ['2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06']);
  const byDay = Object.fromEntries(cal.days.map((d) => [d.date, d.items]));
  assert.deepEqual(byDay['2026-10-05'].map((i) => i.id), ['j1', 'j2'], 'time ordered, no drafts or replies');
  assert.equal(byDay['2026-10-03'][0].kind, 'sent');
  assert.equal(byDay['2026-10-03'][0].url, 'https://x.com/o/status/9');
  assert.equal(byDay['2026-10-05'][0].kind, 'scheduled');
  assert.equal(byDay['2026-10-05'][0].project, 'leadreplies');
  assert.equal(byDay['2026-10-02'][0].status, 'sending');
  assert.equal(byDay['2026-10-04'].length, 0);
  assert.equal(cal.total, 4);
});

test('calendar rejects bad ranges', () => {
  assert.throws(() => buildCalendar([], { from: 'x', to: '2026-10-06' }), /from/);
  assert.throws(() => buildCalendar([], { from: '2026-10-06', to: '2026-10-01' }), /before/);
  assert.throws(() => buildCalendar([], { from: '2026-01-01', to: '2027-12-31' }), /range/);
});

test('stats: per day counts, per project, engagement, best hours', () => {
  const now = new Date(2026, 9, 5, 20, 0);
  const sent = [
    { id: 'j1', type: 'post', status: 'done', text: 'a', metrics: { likes: 4, replies: 1, reposts: 0, views: 50, postedAt: at(5, 9) }, publishedUrl: 'u1' },
    { id: 'j2', type: 'post', status: 'done', text: 'b', metrics: { likes: 1, postedAt: at(5, 10) } },
    { id: 'j3', type: 'post', status: 'done', text: 'c', metrics: { likes: 9, postedAt: at(4) } },
    { id: 'old', type: 'post', status: 'done', text: 'd', updatedAt: new Date(2026, 7, 1).toISOString() },
    { id: 'rep', type: 'reply', status: 'done', text: 'r', updatedAt: at(5) },
  ];
  const hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, posts: 0, replies: 0 }));
  hourly[9].posts = 2; hourly[14].posts = 1; hourly[14].replies = 2;
  const s = buildStats(sent, { days: 7, now, projectOf, hourly });
  assert.equal(s.days.length, 7);
  assert.equal(s.days.at(-1).date, '2026-10-05');
  assert.equal(s.days.at(-1).count, 2);
  assert.equal(s.days.find((d) => d.date === '2026-10-04').count, 1);
  assert.deepEqual(s.perProject, { leadreplies: 2, 'x-mcp': 1 });
  assert.equal(s.engagement.length, 3, 'only sent posts with metrics, in window');
  assert.equal(s.engagement[0].likes, 9, 'oldest first');
  assert.equal(s.engagement[1].score, 4 + 2 * 1 + 0, 'likes + 2*replies + 3*reposts');
  assert.deepEqual(s.bestHours.map((h) => h.hour), [14, 9]);
});
