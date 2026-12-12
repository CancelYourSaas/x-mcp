'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { setup } = require('./helpers/env');

const HINT = /call again with confirm:true/;
const COMM = '4444444444444444444';
const URL1 = 'https://x.com/someone/status/123456';
const calls = (t, suffix) => t.fake.requests.filter((r) => r.method === 'POST' && r.path.endsWith(suffix));
const jobPosts = (t) => t.fake.requests.filter((r) => r.method === 'POST' && r.path === '/api/jobs');

// every action tool, with valid args: none may make a mutating call without confirm:true
const ACTIONS = (t) => [
  ['post', { text: 'Shipped the calendar view today.' }],
  ['post', { text: 'Community post here.', community: 'buildinpublic' }],
  ['post', { text: 'Scheduled one.', at: '2026-10-05T14:30:00Z', images: [t.imgPath] }],
  ['reply', { tweetUrl: URL1, text: 'Good point, same here.', images: [t.imgPath] }],
  ['quote', { tweetUrl: URL1, text: 'This is the key insight.' }],
  ['postThread', { parts: ['Part one of the thread.', 'Part two follows.'], images: [t.imgPath] }],
  ['follow', { handle: '@someone' }],
  ['unfollow', { handle: 'someone' }],
  ['deletePost', { tweetUrl: URL1 }],
  ['updateBio', { bio: 'Building dashboard.' }],
  ['updateAvatar', { image: t.imgPath }],
  ['joinCommunity', { community: COMM }],
];

test('no action makes a mutating call (or upload) without confirm:true, and previews say how to proceed', async () => {
  const t = await setup();
  for (const [name, args] of ACTIONS(t)) {
    const r = await t.core[name](args);
    assert.equal(r.status, 'preview', name);
    assert.match(r.instruction, HINT, name);
  }
  assert.equal(t.fake.mutating().length, 0);
  await t.close();
});

test('post: confirm creates a post job and sends it now', async () => {
  const t = await setup();
  const r = await t.core.post({ text: 'Shipped the calendar view today.', confirm: true });
  assert.equal(r.status, 'sending');
  assert.equal(jobPosts(t)[0].body.type, 'post');
  assert.equal(t.fake.mutating().map((q) => q.path.replace(/[0-9a-f-]{36}/, ':id')).join(), '/api/jobs,/api/jobs/:id/send-now');
  await t.close();
});

test('post with images uploads up to 4 and attaches them', async () => {
  const t = await setup();
  const r = await t.core.post({ text: 'With pictures.', images: [t.imgPath, t.imgPath], confirm: true });
  assert.equal(calls(t, '/api/media').length, 2);
  assert.equal(jobPosts(t)[0].body.mediaUrls.length, 2);
  assert.ok(r.images.length === 2);
  await assert.rejects(t.core.post({ text: 'Too many.', images: Array(5).fill(t.imgPath) }), /at most 4/);
  await assert.rejects(t.core.post({ text: 'Missing.', images: [path.join(t.dir, 'nope.png')] }), /image/);
  await t.close();
});

test('post in a community resolves the label and sends via send-to', async () => {
  const t = await setup();
  const p = await t.core.post({ text: 'Community post here.', community: 'buildinpublic' });
  assert.equal(p.community.id, COMM);
  assert.equal(p.community.label, 'Build in public');
  const r = await t.core.post({ text: 'Community post here.', community: 'build in PUBLIC', confirm: true });
  assert.equal(r.status, 'sending');
  assert.deepEqual(calls(t, '/send-to')[0].body, { communityId: COMM, sendNow: true });
  assert.equal(calls(t, '/send-now').length, 0);
  await assert.rejects(t.core.post({ text: 'Nowhere.', community: 'unknown group' }), /unknown community.*Build in public/i);
  await assert.rejects(t.core.post({ text: 'Both.', community: 'buildinpublic', at: '2026-10-05T14:30:00Z' }), /community.*at/i);
  await t.close();
});

test('post with at queues for that time instead of sending now', async () => {
  const t = await setup();
  const r = await t.core.post({ text: 'Scheduled one.', at: '2026-10-05T14:30:00Z', confirm: true });
  assert.equal(r.status, 'scheduled');
  assert.equal(calls(t, '/queue')[0].body.scheduledFor, '2026-10-05T14:30:00.000Z');
  assert.equal(calls(t, '/send-now').length, 0);
  await assert.rejects(t.core.post({ text: 'Past one.', at: '2026-09-01T10:00:00Z' }), /past/);
  await t.close();
});

test('content guard and length apply to every published text; longForm opts in for post', async () => {
  const t = await setup();
  await assert.rejects(t.core.post({ text: 'this is a test post' }), /looks like a test/);
  await assert.rejects(t.core.post({ text: 'x'.repeat(281) }), /too long/);
  await assert.rejects(t.core.reply({ tweetUrl: URL1, text: 'x'.repeat(281) }), /too long/);
  await assert.rejects(t.core.quote({ tweetUrl: URL1, text: 'lorem ipsum' }), /looks like a test/);
  await assert.rejects(t.core.postThread({ parts: ['Fine part.', 'z'.repeat(281)] }), /part 2.*too long/);
  await assert.rejects(t.core.postThread({ parts: ['Fine part.', 'e2e check'] }), /part 2.*looks like a test/);
  await assert.rejects(t.core.post({ text: '   ' }), /empty/);
  assert.equal((await t.core.post({ text: 'x'.repeat(400), longForm: true })).status, 'preview');
  assert.equal(t.fake.requests.length, 0 + t.fake.requests.filter((r) => r.path === '/api/settings').length);
  await t.close();
});

test('reply: validates the status URL, creates a reply job, sends now', async () => {
  const t = await setup();
  for (const bad of ['https://example.com/a/status/1', 'https://x.com/someone', 'not a url', 'https://x.com.evil.io/a/status/1', '']) {
    await assert.rejects(t.core.reply({ tweetUrl: bad, text: 'Hello there.' }), /status URL/i, bad);
  }
  assert.equal(t.fake.requests.length, 0);
  const p = await t.core.reply({ tweetUrl: URL1, text: 'Good point, same here.' });
  assert.equal(p.target, URL1);
  const r = await t.core.reply({ tweetUrl: 'https://twitter.com/a/status/9', text: 'Good point, same here.', images: [t.imgPath], confirm: true });
  assert.equal(r.status, 'sending');
  const job = jobPosts(t)[0].body;
  assert.equal(job.type, 'reply');
  assert.equal(job.tweetUrl, 'https://twitter.com/a/status/9');
  assert.equal(job.mediaUrls.length, 1);
  assert.equal(calls(t, '/send-now').length, 1);
  await t.close();
});

test('quote: creates a quote job with the target and sends now', async () => {
  const t = await setup();
  await assert.rejects(t.core.quote({ tweetUrl: 'https://x.com/a', text: 'Nice.' }), /status URL/i);
  const r = await t.core.quote({ tweetUrl: URL1, text: 'This is the key insight.', confirm: true });
  assert.equal(r.status, 'sending');
  assert.equal(jobPosts(t)[0].body.type, 'quote');
  assert.equal(jobPosts(t)[0].body.tweetUrl, URL1);
  assert.equal(calls(t, '/send-now').length, 1);
  await t.close();
});

test('post_thread: preview numbers every part; confirm creates one thread job', async () => {
  const t = await setup();
  const parts = ['First part of the thread.', 'Second part.', 'Third part.'];
  const p = await t.core.postThread({ parts });
  assert.deepEqual(p.parts.map((x) => [x.n, x.text]), [[1, parts[0]], [2, parts[1]], [3, parts[2]]]);
  assert.match(p.instruction, /3-part thread/);
  const r = await t.core.postThread({ parts, images: [t.imgPath], confirm: true });
  assert.equal(r.status, 'sending');
  const job = jobPosts(t)[0].body;
  assert.equal(job.type, 'thread');
  assert.deepEqual(job.texts, parts);
  assert.equal(job.text, parts[0]);
  assert.equal(job.mediaUrls.length, 1);
  assert.equal(calls(t, '/send-now').length, 1);
  await assert.rejects(t.core.postThread({ parts: ['only one'] }), /2 to 25/);
  await assert.rejects(t.core.postThread({ parts: Array(26).fill('A part.') }), /2 to 25/);
  await t.close();
});

test('post_thread supports community and at', async () => {
  const t = await setup();
  const parts = ['First part of the thread.', 'Second part.'];
  await t.core.postThread({ parts, community: 'buildinpublic', confirm: true });
  assert.equal(calls(t, '/send-to').length, 1);
  await t.core.postThread({ parts, at: '2026-10-05T14:30:00Z', confirm: true });
  assert.equal(calls(t, '/queue').length, 1);
  await t.close();
});

test('follow / unfollow: preview names the handle, confirm calls the action and reports the outcome', async () => {
  const t = await setup();
  const p = await t.core.follow({ handle: '@Someone' });
  assert.match(p.instruction, /follow @Someone/);
  const r = await t.core.follow({ handle: '@Someone', confirm: true });
  assert.deepEqual(calls(t, '/api/actions/follow')[0].body, { handle: 'Someone', follow: true });
  assert.equal(r.following, true);
  assert.equal(r.changed, true);
  const again = await t.core.follow({ handle: 'Someone', confirm: true });
  assert.equal(again.changed, false);
  const u = await t.core.unfollow({ handle: 'Someone', confirm: true });
  assert.equal(u.following, false);
  assert.equal(calls(t, '/api/actions/follow')[2].body.follow, false);
  for (const bad of ['', 'a b', 'x'.repeat(16), '@@', 'https://x.com/a']) await assert.rejects(t.core.follow({ handle: bad }), /handle/i, bad);
  await t.close();
});

test('delete_post / update_bio / update_avatar: confirm calls the extension action', async () => {
  const t = await setup();
  const d = await t.core.deletePost({ tweetUrl: URL1, confirm: true });
  assert.deepEqual(calls(t, '/api/actions/delete_post')[0].body, { tweetUrls: [URL1] });
  assert.deepEqual(d.deleted, [URL1]);
  const URL2 = 'https://x.com/someone/status/789';
  const b = await t.core.deletePost({ tweetUrls: [URL1, URL2, URL1], confirm: true });
  assert.deepEqual(calls(t, '/api/actions/delete_post')[1].body, { tweetUrls: [URL1, URL2] });
  assert.deepEqual(b.deleted, [URL1, URL2]);
  await assert.rejects(t.core.deletePost({}), /1-50/);
  await assert.rejects(t.core.deletePost({ tweetUrl: 'https://example.com/x' }), /tweetUrl/);
  await t.core.updateBio({ bio: '  Building dashboard.  ', confirm: true });
  assert.deepEqual(calls(t, '/api/actions/update_bio')[0].body, { bio: 'Building dashboard.' });
  await assert.rejects(t.core.updateBio({ bio: 'x'.repeat(161) }), /160/);
  await t.core.updateBio({ name: ' Jill Builds ', confirm: true });
  assert.deepEqual(calls(t, '/api/actions/update_bio')[1].body, { name: 'Jill Builds' });
  await assert.rejects(t.core.updateBio({ name: '' }), /bio and\/or/);
  await assert.rejects(t.core.updateBio({ bio: 'shipping > perfect' }), /< and >/);
  await t.core.updateAvatar({ image: t.imgPath, confirm: true });
  assert.equal(calls(t, '/api/media').length, 1);
  assert.match(calls(t, '/api/actions/update_avatar')[0].body.imageUrl, /^https?:\/\//);
  await assert.rejects(t.core.updateAvatar({ image: '/nope.txt' }), /png, jpg/);
  await t.close();
});

test('follow reports the extension being offline', async () => {
  const t = await setup({ followError: { status: 409, error: 'extension offline' } });
  await assert.rejects(t.core.follow({ handle: 'someone', confirm: true }), /extension offline/);
  await t.close();
});

test('a failed send after the draft was created names the job so nothing is duplicated', async () => {
  const t = await setup();
  t.fake.state.failPath = null;
  const orig = t.client.sendNow.bind(t.client);
  t.client.sendNow = async () => { throw new Error('extension offline'); };
  await assert.rejects(t.core.post({ text: 'Will not send.', confirm: true }), /draft [0-9a-f-]{36} was created.*not sent.*extension offline/);
  t.client.sendNow = orig;
  await t.close();
});

// An old server ignored `type` and created a plain post: x-mcp must never send what it did not ask for.
const sendish = (t) => t.fake.requests.filter((r) => /\/(send-now|queue|send-to)$/.test(r.path));
const skips = (t) => t.fake.requests.filter((r) => r.path.endsWith('/skip'));

test('reply: a server that creates a plain post instead is caught, skipped and never sent', async () => {
  const t = await setup({ createAs: { type: 'post' } });
  await assert.rejects(t.core.reply({ tweetUrl: URL1, text: 'Good point, same here.', confirm: true }), /does not support.*reply/i);
  assert.equal(sendish(t).length, 0);
  assert.equal(skips(t).length, 1);
  assert.equal(t.fake.state.jobs[0].status, 'skipped');
  await t.close();
});

test('quote, thread and community/scheduled variants are verified too', async () => {
  const t = await setup({ createAs: { type: 'post' } });
  await assert.rejects(t.core.quote({ tweetUrl: URL1, text: 'This is the key insight.', confirm: true }), /does not support.*quote/i);
  await assert.rejects(t.core.postThread({ parts: ['First part.', 'Second part.'], community: 'buildinpublic', confirm: true }), /does not support.*thread/i);
  await assert.rejects(t.core.postThread({ parts: ['First part.', 'Second part.'], at: '2026-10-05T14:30:00Z', confirm: true }), /does not support.*thread/i);
  assert.equal(sendish(t).length, 0);
  assert.equal(skips(t).length, 3);
  await t.close();
});

test('post: a changed text is caught; a faithful server still works', async () => {
  const bad = await setup({ createAs: { type: 'post', text: 'something else' } });
  await assert.rejects(bad.core.post({ text: 'Shipped the calendar view today.', confirm: true }), /does not match/i);
  assert.equal(sendish(bad).length, 0);
  assert.equal(skips(bad).length, 1);
  await bad.close();
  const ok = await setup();
  assert.equal((await ok.core.reply({ tweetUrl: URL1, text: 'Good point, same here.', confirm: true })).status, 'sending');
  assert.equal(skips(ok).length, 0);
  await ok.close();
});

test('create_drafts and schedule_posts verify the created draft before queueing', async () => {
  const t = await setup({ createAs: { type: 'post', text: 'tampered' } });
  await assert.rejects(t.core.schedulePosts({ posts: [{ text: 'Real text of the post.', at: '2026-10-05T14:30:00Z' }], confirm: true }), /does not match/i);
  await assert.rejects(t.core.createDrafts({ posts: [{ text: 'Real text of the post.' }] }), /does not match/i);
  assert.equal(sendish(t).length, 0);
  assert.equal(skips(t).length, 2);
  await t.close();
});

test('a thread whose texts the server dropped is rejected', async () => {
  const t = await setup({ createAs: { type: 'thread' } });
  await assert.rejects(t.core.postThread({ parts: ['First part.', 'Second part.'], confirm: true }), /does not match/i);
  assert.equal(sendish(t).length, 0);
  await t.close();
});

test('faithful real-server storage sends: thread and quote are stored as type post', async () => {
  const t = await setup();
  const th = await t.core.postThread({ parts: ['First part.', 'Second part.'], confirm: true });
  const q = await t.core.quote({ tweetUrl: URL1, text: 'This is the key insight.', confirm: true });
  assert.equal(th.status, 'sending');
  assert.equal(q.status, 'sending');
  assert.equal(t.fake.state.jobs[0].type, 'post');
  assert.deepEqual(t.fake.state.jobs[0].texts, ['First part.', 'Second part.']);
  assert.equal(t.fake.state.jobs[1].mode, 'source-quote');
  assert.equal(sendish(t).length, 2);
  assert.equal(skips(t).length, 0);
  await t.close();
});

test('wrong storage is still caught per type', async () => {
  const cases = [
    ['thread without texts', { drop: ['texts'] }, (c) => c.postThread({ parts: ['First part.', 'Second part.'], confirm: true })],
    ['thread with other texts', { set: { texts: ['First part.', 'Other.'] } }, (c) => c.postThread({ parts: ['First part.', 'Second part.'], confirm: true })],
    ['quote without source-quote mode', { set: { mode: 'external' } }, (c) => c.quote({ tweetUrl: URL1, text: 'This is the key insight.', confirm: true })],
    ['quote without tweetUrl', { drop: ['tweetUrl'] }, (c) => c.quote({ tweetUrl: URL1, text: 'This is the key insight.', confirm: true })],
    ['quote stored as reply', { set: { type: 'reply' } }, (c) => c.quote({ tweetUrl: URL1, text: 'This is the key insight.', confirm: true })],
    ['reply stored as post', { set: { type: 'post' } }, (c) => c.reply({ tweetUrl: URL1, text: 'Good point, same here.', confirm: true })],
    ['reply with other tweetUrl', { set: { tweetUrl: 'https://x.com/z/status/9' } }, (c) => c.reply({ tweetUrl: URL1, text: 'Good point, same here.', confirm: true })],
    ['post with source-quote mode', { set: { mode: 'source-quote' } }, (c) => c.post({ text: 'Shipped the calendar view today.', confirm: true })],
    ['post with texts', { set: { texts: ['a', 'b'] } }, (c) => c.post({ text: 'Shipped the calendar view today.', confirm: true })],
  ];
  for (const [name, createAs, run] of cases) {
    const t = await setup({ createAs });
    await assert.rejects(run(t.core), /does not match the request/, name);
    assert.equal(sendish(t).length, 0, name);
    assert.equal(skips(t).length, 1, name);
    await t.close();
  }
});

test('quote with at queues the quote for that time', async () => {
  const t = await setup();
  const pre = await t.core.quote({ tweetUrl: URL1, text: 'This is the key insight.', at: '2026-10-05 14:30' });
  assert.equal(pre.status, 'preview');
  assert.equal(t.fake.mutating().length, 0);
  const r = await t.core.quote({ tweetUrl: URL1, text: 'This is the key insight.', at: '2026-10-05 14:30', confirm: true });
  assert.equal(r.status, 'scheduled');
  assert.equal(t.fake.state.jobs[0].mode, 'source-quote');
  assert.equal(calls(t, '/queue').length, 1);
  assert.equal(calls(t, '/send-now').length, 0);
  await t.close();
});

test('quote with draft:true only creates a suggestion: no confirm, nothing queued or sent', async () => {
  const t = await setup();
  const r = await t.core.quote({ tweetUrl: URL1, text: 'This is the key insight.', draft: true });
  assert.equal(r.status, 'draft');
  assert.equal(r.published, false);
  assert.ok(r.jobId);
  assert.match(r.next, /dashboard/);
  assert.equal(t.fake.state.jobs[0].mode, 'source-quote');
  assert.equal(t.fake.state.jobs[0].status, 'draft');
  assert.equal(t.fake.mutating().length, 1);
  assert.equal(calls(t, '/queue').length, 0);
  assert.equal(sendish(t).length, 0);
  await assert.rejects(t.core.quote({ tweetUrl: URL1, text: 'This is the key insight.', draft: true, at: '2026-10-05 14:30' }), /draft/);
  await assert.rejects(t.core.quote({ tweetUrl: 'https://x.com/a', text: 'Nice.', draft: true }), /status URL/i);
  await t.close();
});

test('followers: reads the live count, logs it, and reports growth since the previous and first reading', async () => {
  const t = await setup();
  const a = await t.core.followers();
  assert.equal(a.followers, 5);
  assert.equal(a.sinceLast, null);
  const b = await t.core.followers();
  assert.equal(b.followers, 12);
  assert.equal(b.sinceLast.followers, 7);
  assert.equal(b.sinceFirst.followers, 7);
  assert.equal(b.readings, 2);
  await t.close();
});
