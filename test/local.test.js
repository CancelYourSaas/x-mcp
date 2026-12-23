'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { LocalBackend, createDoc } = require('../src/local');
const { createStore } = require('../src/store');
const { createCore } = require('../src/core');
const { createCache } = require('../src/cache');

const NOW = new Date(2026, 9, 1, 10, 0); // 2026-10-01 10:00 local
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

// A fake extension: records every instruction and answers like the real one.
function fakeExtension(answers = {}) {
  const sent = [];
  let n = 100;
  return {
    sent,
    connected: async () => true,
    async dispatch(instr) {
      sent.push(instr);
      if (answers[instr.type]) return answers[instr.type](instr);
      if (['post', 'reply', 'quote'].includes(instr.type)) return { tweetUrl: `https://x.com/me/status/${n++}` };
      if (instr.type === 'profile_stats') return { handle: 'me', followers: 3, following: 2 };
      return {};
    },
  };
}

function setup(answers) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xmcp-local-'));
  const clock = { now: NOW };
  const extension = fakeExtension(answers);
  const client = new LocalBackend({
    doc: createDoc(path.join(dir, 'local.json')), extension, mediaDir: path.join(dir, 'media'), now: () => clock.now,
    lookupRetryMs: 0,
    generate: async ({ user }) => ({ text: `Nice point about ${user.split('\n')[1]}` }),
  });
  const cache = createCache({ file: path.join(dir, 'cache.json'), ttlMinutes: 1440, now: () => clock.now });
  const core = createCore({ client, store: createStore(path.join(dir, 'data')), cache, extension, now: () => clock.now, env: {} });
  const img = path.join(dir, 'a.png');
  fs.writeFileSync(img, PNG);
  return { dir, clock, extension, client, core, img };
}

test('post: preview sends nothing; confirm sends through the extension and lands in the calendar', async () => {
  const t = setup();
  const pre = await t.core.post({ text: 'Shipped the calendar today', images: [t.img] });
  assert.equal(pre.status, 'preview');
  assert.equal(t.extension.sent.length, 0);
  const r = await t.core.post({ text: 'Shipped the calendar today', images: [t.img], confirm: true });
  assert.equal(r.status, 'sent');
  assert.equal(r.url, 'https://x.com/me/status/100');
  const [p] = t.extension.sent;
  assert.equal(p.type, 'post');
  assert.match(p.mediaUrls[0], /^data:image\/png;base64,/);
  const cal = await t.core.calendar({ from: '2026-10-01', to: '2026-10-01' });
  assert.equal(cal.total, 1);
  assert.equal(cal.days[0].items[0].url, 'https://x.com/me/status/100');
});

test('one video, never mixed with images', async () => {
  const t = setup();
  const vid = path.join(t.dir, 'v.mp4');
  fs.writeFileSync(vid, Buffer.alloc(10));
  const r = await t.core.post({ text: 'Demo of the new flow', images: [vid] });
  assert.deepEqual(r.images, [vid]);
  await assert.rejects(t.core.post({ text: 'Demo', images: [vid, t.img] }), /one video/);
});

test('thread: first part posted, each next part replies to the previous one', async () => {
  const t = setup();
  await t.core.postThread({ parts: ['one thing I learned', 'two', 'three'], confirm: true });
  assert.deepEqual(t.extension.sent.map((i) => [i.type, i.tweetUrl || null, i.text]), [
    ['post', null, 'one thing I learned'],
    ['reply', 'https://x.com/me/status/100', 'two'],
    ['reply', 'https://x.com/me/status/101', 'three'],
  ]);
});

test('schedule_posts without a time takes the next free slot in the window; the scheduler sends it when due', async () => {
  const t = setup();
  await t.client.putSettings({ postsPerDay: 2, postWindowStart: '09:00', postWindowEnd: '21:00' });
  const r = await t.core.schedulePosts({ posts: [{ text: 'first' }, { text: 'second' }, { text: 'third' }], confirm: true });
  const at = r.scheduled.map((s) => new Date(s.scheduledFor));
  // 10:00 now: today 15:00 is the only slot left, then tomorrow 09:00 and 15:00
  assert.deepEqual(at.map((d) => [d.getDate(), d.getHours()]), [[1, 15], [2, 9], [2, 15]]);
  await t.client.tick();
  assert.equal(t.extension.sent.length, 0, 'nothing is due yet');
  t.clock.now = new Date(2026, 9, 1, 15, 1);
  await t.client.tick();
  assert.deepEqual(t.extension.sent.map((i) => i.text), ['first']);
  assert.equal((await t.core.queue()).count, 2);
  await t.client.putSettings({ enabled: false });
  t.clock.now = new Date(2026, 9, 3, 0, 0);
  await t.client.tick();
  assert.equal(t.extension.sent.length, 1, 'automation off: queued posts wait');
});

test('queue: remove_from_queue makes a draft, reschedule moves a queued job, edit_draft edits it', async () => {
  const t = setup();
  const { scheduled: [s] } = await t.core.schedulePosts({ posts: [{ text: 'hello there', at: '2026-10-05 09:00' }], confirm: true });
  const moved = await t.core.reschedule({ jobId: s.jobId, at: '2026-10-06 10:30' });
  assert.equal(new Date(moved.scheduledFor).getDate(), 6);
  await t.core.removeFromQueue({ jobId: s.jobId });
  await t.core.editDraft({ jobId: s.jobId, text: 'hello again' });
  assert.equal((await t.client.jobs()).items[0].text, 'hello again');
  assert.equal((await t.core.queue()).count, 0);
});

test('community scrape: tracked ones by id, untracked ones by hashtag search; cached for a day', async () => {
  const posted = new Date(NOW.getTime() - 2 * 3600e3).toISOString();
  const t = setup({
    scrape_feed: () => ({ candidates: [{ tweetUrl: 'https://x.com/a/status/1', author: '@a', text: 'shipping a thing', metrics: { likes: 5, replies: 1, reposts: 0, postedAt: posted } }] }),
    scrape_search: () => ({ candidates: [{ tweetUrl: 'https://x.com/b/status/2', author: '@b', text: 'day 3 of building', metrics: { likes: 1, replies: 0, reposts: 0, postedAt: posted } }] }),
  });
  await t.core.addCommunity({ url: 'https://x.com/i/communities/4444444444444444444', label: 'Build in Public' });
  const top = await t.core.topPosts({ group: 'buildinpublic' });
  assert.equal(t.extension.sent[0].searchUrl, 'https://x.com/i/communities/4444444444444444444/latest');
  assert.equal(top.posts[0].url, 'https://x.com/a/status/1');
  await t.core.topPosts({ group: 'buildinpublic' });
  assert.equal(t.extension.sent.length, 1, 'second call within the TTL uses the cache');
  const indie = await t.core.replyOpportunities({ group: 'indiehackers' });
  assert.match(t.extension.sent[1].searchUrl, /search\?q=%23indiehackers/);
  assert.equal(indie.opportunities[0].url, 'https://x.com/b/status/2');
  // the harvested posts stay in the local store: draft a reply to one
  const d = await t.core.draftReply({ candidateId: '2' });
  assert.match(d.text, /day 3 of building/);
  const sent = await t.core.sendReply({ jobId: d.jobId, confirm: true });
  assert.equal(sent.status, 'sent');
  assert.equal((await t.core.replyOpportunities({ group: 'indiehackers', fresh: false })).opportunities.length, 0, 'replied posts drop out');
  await assert.rejects(t.core.reply({ tweetUrl: 'https://x.com/b/status/2', text: 'again', confirm: true }), /already replied/);
});

test('my_following is cached; refresh rescrapes; search filters', async () => {
  const t = setup({ following_list: () => ({ following: [{ handle: '@bob_builds', name: 'Bob' }, { handle: '@carol', name: 'Carol' }] }) });
  const a = await t.core.myFollowing({});
  assert.equal(a.count, 2);
  assert.equal(t.extension.sent.filter((i) => i.type === 'following_list')[0].handle, 'me');
  const b = await t.core.myFollowing({ search: 'carol' });
  assert.equal(b.source, 'cache');
  assert.deepEqual(b.following.map((f) => f.handle), ['@carol']);
  t.clock.now = new Date(NOW.getTime() + 25 * 3600e3);
  assert.equal((await t.core.myFollowing({})).source, 'live', 'older than a day: rescraped');
});

test('my_communities lists joined ones and track:true tracks the new ones', async () => {
  const t = setup({ discover_communities: () => ({ communities: [{ id: '111', label: 'Build in Public', url: 'https://x.com/i/communities/111' }] }) });
  const r = await t.core.myCommunities({ track: true });
  assert.deepEqual(r.nowTracking, ['Build in Public']);
  assert.equal((await t.core.communities()).communities[0].id, '111');
  assert.match(t.extension.sent.at(-1).searchUrl, /x\.com\/me\/communities$/);
});

test('repost and like: preview, then the toggle goes to the extension', async () => {
  const t = setup({ repost: (i) => ({ reposted: i.on, changed: true }), like: (i) => ({ liked: i.on, changed: true }) });
  const url = 'https://x.com/a/status/1';
  assert.equal((await t.core.repost({ tweetUrl: url })).status, 'preview');
  assert.equal(t.extension.sent.length, 0);
  assert.equal((await t.core.repost({ tweetUrl: url, confirm: true })).reposted, true);
  assert.equal((await t.core.like({ tweetUrl: url, undo: true, confirm: true })).liked, false);
  await assert.rejects(t.core.like({ tweetUrl: 'not a url', confirm: true }), /status URL/);
});

test('x_status reports the local backend', async () => {
  const t = setup();
  await t.core.followers();
  const s = await t.core.xStatus();
  assert.equal(s.xHandle, '@me');
  assert.equal(s.directExtension, 'connected');
  assert.match(s.backend, /local/);
});

test('a click that X did not confirm marks the job unconfirmed and blocks a blind resend', async () => {
  const t = setup({ post: () => { throw Object.assign(new Error('composer still open 20s after clicking; not confirmed'), { result: { attemptedClick: true } }); } });
  await assert.rejects(t.core.post({ text: 'Shipped it', confirm: true }), /unconfirmed/);
  const [job] = (await t.client.jobs()).items;
  assert.equal(job.status, 'unconfirmed');
  await assert.rejects(t.core.sendNow({ jobId: job.id, confirm: true }), /unconfirmed/);
  // a failure the extension reports as before any click is a plain error and may be retried
  const t2 = setup({ post: () => { throw Object.assign(new Error('New X composer did not open'), { result: { attemptedClick: false } }); } });
  await assert.rejects(t2.core.post({ text: 'Shipped it', confirm: true }), /did not open/);
  assert.equal((await t2.client.jobs()).items[0].status, 'error');
  // no word on the click (bridge timeout): unconfirmed, and the post counts as replied-to
  const t3 = setup({ reply: () => { throw new Error('extension timed out on reply'); } });
  await assert.rejects(t3.core.reply({ tweetUrl: 'https://x.com/a/status/1', text: 'Nice one', confirm: true }), /unconfirmed/);
  await assert.rejects(t3.core.reply({ tweetUrl: 'https://x.com/a/status/1', text: 'Nice one', confirm: true }), /already replied/);
  // success without a url that cannot be found on the profile is unconfirmed too
  const t4 = setup({ post: () => ({}), scrape_feed: () => ({ candidates: [] }) });
  await assert.rejects(t4.core.post({ text: 'Shipped it', confirm: true }), /unconfirmed/);
});

test('thread: when X shows no link, each part is found on your replies tab before the next one', async () => {
  const snow = (ms) => String(BigInt(ms - 1288834974657) << 22n); // a status id posted at ms
  let n = NOW.getTime();
  const posted = [];
  const t = setup({
    post: (i) => { posted.push({ id: snow(n += 1000), text: i.text }); return {}; },
    reply: (i) => { posted.push({ id: snow(n += 1000), text: i.text, to: i.tweetUrl }); return {}; },
    // an older post with the same text must not be picked
    scrape_feed: (i) => ({ candidates: [...posted.slice().reverse(), { id: snow(NOW.getTime() - 86400e3), text: 'first part here' }].map((p) => ({ tweetUrl: `https://x.com/me/status/${p.id}`, text: p.text })), url: i.searchUrl }),
  });
  const r = await t.core.postThread({ parts: ['first part here', 'second part', 'third part'], confirm: true });
  const url = (k) => `https://x.com/me/status/${posted[k].id}`;
  assert.equal(r.url, url(0));
  assert.deepEqual(posted.map((p) => p.to || null), [null, url(0), url(1)]);
  assert.ok(t.extension.sent.some((i) => i.searchUrl === 'https://x.com/me'));
});

test('a reply X did not confirm is found in the thread it answers (X leaves community replies off with_replies)', async () => {
  const snow = (ms) => String(BigInt(ms - 1288834974657) << 22n);
  const mine = { tweetUrl: `https://x.com/me/status/${snow(NOW.getTime() + 1000)}`, author: '@me', text: 'That’s a solid deadline 🎄 go get it' };
  const target = 'https://x.com/a/status/1';
  const t = setup({ reply: () => ({}), scrape_feed: (i) => ({ candidates: i.searchUrl === target ? [mine] : [] }) });
  const r = await t.core.reply({ tweetUrl: target, text: "That's a solid deadline 🎄 go get it", confirm: true });
  assert.equal(r.url, mine.tweetUrl, 'curly vs straight apostrophe still matches');
  const scrapes = t.extension.sent.filter((i) => i.type === 'scrape_feed');
  assert.equal(scrapes[0].searchUrl, target, 'the replied-to thread is read first');
  assert.equal(scrapes[0].profileHandle, 'me', 'only your own cards are kept');

  // the thread failing to load falls through to the with_replies tab
  const t2 = setup({ reply: () => ({}), scrape_feed: (i) => { if (i.searchUrl === target) throw new Error('timeout'); return { candidates: [mine] }; } });
  const r2 = await t2.core.reply({ tweetUrl: target, text: "That's a solid deadline 🎄 go get it", confirm: true });
  assert.equal(r2.url, mine.tweetUrl);
});

test('reply lookup never takes the replied-to post, picks the newest match, and matches short and emoji-only text exactly', async () => {
  const snow = (ms) => String(BigInt(ms - 1288834974657) << 22n);
  const url = (ms) => `https://x.com/me/status/${snow(ms)}`;
  const T = NOW.getTime();
  // own thread: the parent (part 1) starts with the same 40 letters as the reply and is newer than `since`
  const parent = { tweetUrl: url(T + 500), author: '@me', text: 'The thing most people miss about pricing is anchoring' };
  const t = setup({ reply: () => ({}), scrape_feed: () => ({ candidates: [parent, { tweetUrl: url(T + 2000), author: '@me', text: 'The thing most people miss about pricing is churn' }, { tweetUrl: url(T + 1000), author: '@me', text: 'The thing most people miss about pricing is churn' }] }) });
  const r = await t.core.reply({ tweetUrl: parent.tweetUrl, text: 'The thing most people miss about pricing is churn', confirm: true });
  assert.equal(r.url, url(T + 2000), 'not the parent, and the newest of two matches');

  // short text: "Yes" must not match "Yesterday…"; emoji-only text still matches
  const t2 = setup({ reply: () => ({}), scrape_feed: () => ({ candidates: [{ tweetUrl: url(T + 1000), author: '@me', text: 'Yesterday I shipped' }] }) });
  await assert.rejects(t2.core.reply({ tweetUrl: 'https://x.com/a/status/1', text: 'Yes', confirm: true }), /unconfirmed/);
  const t3 = setup({ reply: () => ({}), scrape_feed: () => ({ candidates: [{ tweetUrl: url(T + 1000), author: '@me', text: '🎉' }] }) });
  const r3 = await t3.core.reply({ tweetUrl: 'https://x.com/a/status/1', text: '🎉', confirm: true });
  assert.equal(r3.url, url(T + 1000));
});

test('scheduler: one post per tick, and posts more than 6h late are flagged missed instead of sent', async () => {
  const t = setup();
  await t.core.schedulePosts({ posts: [{ text: 'morning one', at: '2026-10-01 11:00' }, { text: 'noon one', at: '2026-10-01 12:00' }, { text: 'evening one', at: '2026-10-01 20:00' }], confirm: true });
  t.clock.now = new Date(2026, 9, 1, 17, 30); // x-mcp was off from 10:00 to 17:30
  await t.client.tick();
  await t.client.tick();
  assert.deepEqual(t.extension.sent.map((i) => i.text), ['noon one'], '11:00 is 6.5h late (missed), 12:00 is sent, 20:00 is not due');
  const q = await t.core.queue();
  assert.match(q.items.find((j) => j.text === 'morning one').missed, /reschedule/);
  // rescheduling clears the flag
  const morning = q.items.find((j) => j.text === 'morning one');
  await t.core.reschedule({ jobId: morning.id, at: '2026-10-01 18:00' });
  t.clock.now = new Date(2026, 9, 1, 18, 1);
  await t.client.tick();
  assert.deepEqual(t.extension.sent.map((i) => i.text), ['noon one', 'morning one']);
});

test('unschedule refuses sent and sending jobs, and takes unconfirmed ones back to draft', async () => {
  const t = setup();
  const put = (id, status) => t.client.doc.update((d) => { d.jobs.push({ id, type: 'post', status, text: id, updatedAt: NOW.toISOString() }); });
  put('d', 'done'); put('s', 'sending'); put('u', 'unconfirmed'); put('q', 'queued');
  await assert.rejects(t.core.removeFromQueue({ jobId: 'd' }), /already sent/);
  await assert.rejects(t.core.removeFromQueue({ jobId: 's' }), /sending/);
  assert.equal((await t.core.removeFromQueue({ jobId: 'u' })).status, 'draft');
  assert.equal((await t.core.removeFromQueue({ jobId: 'q' })).status, 'draft');
  const status = Object.fromEntries((await t.client.jobs()).items.map((j) => [j.id, j.status]));
  assert.deepEqual(status, { d: 'done', s: 'sending', u: 'draft', q: 'draft' });
});

test('tick marks a stale sending job unconfirmed, but not one this process is still sending', async () => {
  const t = setup();
  const old = new Date(NOW.getTime() - 3600e3).toISOString();
  t.client.doc.update((d) => {
    d.jobs.push({ id: 'dead', type: 'post', status: 'sending', text: 'a', updatedAt: old });
    d.jobs.push({ id: 'live', type: 'post', status: 'sending', text: 'b', updatedAt: old });
  });
  t.client.inflight.add('live');
  await t.client.tick();
  const status = Object.fromEntries((await t.client.jobs()).items.map((j) => [j.id, j.status]));
  assert.deepEqual(status, { dead: 'unconfirmed', live: 'sending' });
});

test('candidate ids from tool input never reach Object.prototype', async () => {
  const t = setup();
  for (const id of ['__proto__', 'constructor', 'toString']) {
    await assert.rejects(t.client.ignore(id), /not found/);
    await assert.rejects(t.client.replyDraft(id), /not found/);
  }
  assert.equal(Object.prototype.status, undefined);
});

test('harvest skips candidate keys that are not status ids', async () => {
  const t = setup({ scrape_feed: () => ({ candidates: [{ tweetUrl: '__proto__', author: '@a', text: 'x' }, { tweetUrl: 'https://x.com/a/status/9', author: '@a', text: 'ok' }] }) });
  await t.core.addCommunity({ url: 'https://x.com/i/communities/4444444444444444444', label: 'Build in Public' });
  await t.core.topPosts({ group: 'buildinpublic' });
  assert.deepEqual(Object.keys(t.client.doc.read().candidates), ['9']);
});

test('my_following rejects a malformed handle; no handle means your own account', async () => {
  const t = setup({ following_list: () => ({ following: [] }), profile_stats: () => ({ handle: 'me' }) });
  await assert.rejects(t.core.myFollowing({ handle: '../evil' }), /handle must be an X username/);
  await assert.rejects(t.core.myFollowing({ handle: 'a'.repeat(16) }), /handle must be an X username/);
  assert.equal(t.extension.sent.length, 0);
  await t.core.myFollowing({});
  await t.core.myFollowing({ handle: '@bob', refresh: true });
  assert.equal(t.extension.sent.at(-1).handle, 'bob');
  await t.core.myFollowing({ handle: '  @bob  ', refresh: true });
  assert.equal(t.extension.sent.at(-1).handle, 'bob');
  await t.core.myFollowing({ handle: '   ', refresh: true });
  assert.equal(t.extension.sent.at(-1).handle, 'me', 'whitespace-only = own account');
});

test('schedule_replies: preview queues nothing; due replies go out one per gap, even after a pause', async () => {
  const t = setup();
  const replies = [1, 2, 3].map((n) => ({ tweetUrl: `https://x.com/a${n}/status/${n}`, text: `reply number ${n}` }));
  assert.equal((await t.core.scheduleReplies({ replies })).status, 'preview');
  assert.equal((await t.core.queue()).count, 0);
  await assert.rejects(t.core.scheduleReplies({ replies: [replies[0], replies[0]] }), /twice/);
  await t.core.scheduleReplies({ replies, everyMinutes: 5, confirm: true });
  await assert.rejects(t.core.scheduleReplies({ replies }), /already replied/);
  const sentAt = async (minute) => { t.clock.now = new Date(NOW.getTime() + minute * 60e3); await t.client.tick(); return t.extension.sent.length; };
  assert.equal(await sentAt(30), 1, 'all three are overdue, only one goes');
  assert.equal(await sentAt(31), 1);
  assert.equal(await sentAt(35), 2);
  assert.equal(await sentAt(40), 3);
});

test('schedule_replies: failed sends show in the queue and stop the batch; bulk send skips spaced replies', async () => {
  const t = setup({ reply: () => { throw Object.assign(new Error('blocked'), { notSent: true }); } });
  const replies = [1, 2, 3, 4, 5].map((n) => ({ tweetUrl: `https://x.com/a${n}/status/${n}`, text: `reply number ${n}` }));
  await t.core.scheduleReplies({ replies, everyMinutes: 5, confirm: true });
  assert.equal((await t.core.postAllQueued({ confirm: false })).status, 'nothing');
  for (let m = 1; m <= 40; m += 5) { t.clock.now = new Date(NOW.getTime() + m * 60e3); await t.client.tick(); }
  assert.equal(t.extension.sent.length, 3);
  const q = await t.core.queue();
  assert.equal(q.count, 0);
  assert.equal(q.failed.length, 5);
});

test('schedule_replies: a second batch starts after the first', async () => {
  const t = setup();
  const one = (n) => ({ replies: [{ tweetUrl: `https://x.com/a/status/${n}`, text: `reply number ${n}` }], everyMinutes: 5, confirm: true });
  const a = await t.core.scheduleReplies(one(1));
  const b = await t.core.scheduleReplies(one(2));
  assert.equal(Date.parse(b.scheduled[0].at) - Date.parse(a.scheduled[0].at), 5 * 60e3);
});

test('schedule_replies: per-author daily limit counts within the batch and against queued replies; 0 turns it off', async () => {
  const t = setup();
  const same = (ids) => ids.map((n) => ({ tweetUrl: `https://x.com/busy/status/${n}`, text: `reply number ${n}` }));
  await assert.rejects(t.core.scheduleReplies({ replies: same([1, 2, 3]) }), /reply 3: already 2 replies to @busy.*limit 2/);
  await t.core.scheduleReplies({ replies: same([1, 2]), confirm: true });
  await assert.rejects(t.core.scheduleReplies({ replies: same([3]) }), /reply 1: already 2 replies to @busy/);
  await t.core.updateSettings({ patch: { maxRepliesPerAuthorPerDay: 0 }, confirm: true });
  assert.equal((await t.core.scheduleReplies({ replies: same([3]) })).status, 'preview');
});

test('schedule_replies: without everyMinutes the batch is spread evenly over the rest of the posting window', async () => {
  const t = setup();
  const mk = (n) => Array.from({ length: n }, (_, i) => ({ tweetUrl: `https://x.com/w${i}/status/${i + 1}`, text: `reply number ${i}` }));
  const gaps = (r) => r.replies.map((x, i, a) => (i ? (Date.parse(x.at) - Date.parse(a[i - 1].at)) / 60e3 : null)).slice(1);
  // 10:01 start, window ends 21:00: 659 minutes / 30 replies = 21 minutes apart, last one before the window closes
  const r = await t.core.scheduleReplies({ replies: mk(30) });
  assert.ok(gaps(r).every((g) => g === 21), `gaps ${gaps(r)}`);
  assert.ok(new Date(r.replies.at(-1).at).getHours() < 21);
  // few replies: capped at 60 minutes apart; explicit everyMinutes still wins
  assert.ok(gaps(await t.core.scheduleReplies({ replies: mk(3) })).every((g) => g === 60));
  assert.ok(gaps(await t.core.scheduleReplies({ replies: mk(3), everyMinutes: 7 })).every((g) => g === 7));
  // after the window: starts at the next opening (09:00 tomorrow)
  t.clock.now = new Date(2026, 9, 1, 22, 30);
  const late = await t.core.scheduleReplies({ replies: mk(12) });
  const first = new Date(late.replies[0].at);
  assert.equal(first.getDate(), 2); assert.equal(first.getHours(), 9);
  assert.ok(gaps(late).every((g) => g === 60));
});

test('a reply with a link is refused when its wording was already used; short chatter may repeat', async () => {
  const t = setup();
  const url = (n) => `https://x.com/u${n}/status/90${n}`;
  await t.core.reply({ tweetUrl: url(1), text: 'Free tools at cancelyoursaas.com', confirm: true });
  await assert.rejects(t.core.reply({ tweetUrl: url(2), text: 'free tools  at CancelYourSaaS.com!', confirm: true }), /word for word/);
  await t.core.reply({ tweetUrl: url(3), text: 'Yours looks neat, mine is at cancelyoursaas.com', confirm: true });
  await t.core.reply({ tweetUrl: url(4), text: 'Thanks for the reminder', confirm: true });
  await t.core.reply({ tweetUrl: url(5), text: 'Thanks for the reminder', confirm: true });
});

test('trend posts: once a day, written from today\'s viral posts, queued; bad drafts dropped; off by default', async () => {
  const t = setup();
  const seen = [];
  t.client.generate = async ({ user }) => {
    seen.push(user);
    return { text: JSON.stringify([{ text: 'Small wins count, keep shipping' }, { text: 'Loud day #buildinpublic' }, { text: 'Go to evil.com now' }, { text: 'Grab it at bad\uFF0Ezip today' }, { text: 'Ask \uFF20someone' }]) };
  };
  t.client.doc.update((d) => { d.candidates.v1 = { id: 'v1', author: '@big', text: 'Ship it then fix it', source: 'sources', metrics: { likes: 500, postedAt: new Date(NOW - 3600e3).toISOString() } }; });
  await t.client.tick();
  assert.equal(seen.length, 0); // off by default
  await t.client.putSettings({ trendPostsPerDay: 2 });
  await t.client.tick();
  await t.client.tick();
  assert.equal(seen.length, 1); // once a day
  assert.match(seen[0], /Ship it then fix it/);
  const queued = (await t.client.scheduled({ type: 'post' })).items;
  assert.deepEqual(queued.map((j) => j.text), ['Small wins count, keep shipping']);
  t.clock.now = new Date(2026, 9, 2, 0, 5);
  await t.client.tick();
  assert.equal(seen.length, 1); // waits for the post window
  t.clock.now = new Date(+NOW + 86400e3);
  await t.client.tick();
  assert.equal(seen.length, 2);
});

test('scheduled community posts: schedule_posts, post and post_thread queue communityId and tick dispatches it', async () => {
  const t = setup();
  const comm = { id: '1493446837214187523', label: 'Build in Public', url: 'https://x.com/i/communities/1493446837214187523' };
  await t.client.putSettings({ communities: [comm] });
  const at1 = new Date(+NOW + 10 * 60e3).toISOString();
  const at2 = new Date(+NOW + 20 * 60e3).toISOString();
  const at3 = new Date(+NOW + 30 * 60e3).toISOString();

  // Unknown community rejected in schedule_posts
  await assert.rejects(t.core.schedulePosts({ posts: [{ text: 'hello builders', at: at1, community: 'nope' }] }), /unknown community.*Build in Public/i);

  // schedule_posts preview + confirm
  const prev = await t.core.schedulePosts({ posts: [{ text: 'what are you shipping today', at: at1, community: 'build in public' }] });
  assert.equal(prev.status, 'preview');
  assert.deepEqual(prev.posts[0].community, { id: comm.id, label: comm.label });
  assert.equal(t.extension.sent.length, 0);

  const sched = await t.core.schedulePosts({ posts: [{ text: 'what are you shipping today', at: at1, community: 'build in public' }], confirm: true });
  assert.equal(sched.status, 'scheduled');
  assert.deepEqual(sched.scheduled[0].community, { id: comm.id, label: comm.label });
  assert.equal(t.extension.sent.length, 0); // queued, not sent immediately

  // post with both community and at queues instead of sending immediately
  const pPrev = await t.core.post({ text: 'second community check-in', community: 'buildinpublic', at: at2 });
  assert.equal(pPrev.status, 'preview');
  assert.match(pPrev.instruction, /in the community Build in Public at/);
  const pRes = await t.core.post({ text: 'second community check-in', community: 'buildinpublic', at: at2, confirm: true });
  assert.equal(pRes.status, 'scheduled');
  assert.equal(t.extension.sent.length, 0);

  // post_thread with both community and at queues instead of sending immediately
  const thRes = await t.core.postThread({ parts: ['part one of community thread', 'part two'], community: 'buildinpublic', at: at3, confirm: true });
  assert.equal(thRes.status, 'scheduled');
  assert.equal(t.extension.sent.length, 0);

  // queue() and calendar() expose communityId
  const q = await t.core.queue();
  assert.equal(q.items.length, 3);
  assert.ok(q.items.every((j) => j.communityId === comm.id));
  const day = '2026-10-01';
  const cal = await t.core.calendar({ from: day, to: day });
  assert.ok(cal.days[0].items.every((j) => j.communityId === comm.id));

  // tick sends each due job with communityId (thread sends communityId on part 0 only)
  t.clock.now = new Date(Date.parse(at1) + 1000);
  await t.client.tick();
  t.clock.now = new Date(Date.parse(at2) + 1000);
  await t.client.tick();
  t.clock.now = new Date(Date.parse(at3) + 1000);
  await t.client.tick();

  const writes = t.extension.sent.filter((i) => i.type === 'post' || i.type === 'reply');
  assert.equal(writes[0].type, 'post');
  assert.equal(writes[0].text, 'what are you shipping today');
  assert.equal(writes[0].communityId, comm.id);
  assert.equal(writes[1].type, 'post');
  assert.equal(writes[1].text, 'second community check-in');
  assert.equal(writes[1].communityId, comm.id);
  assert.equal(writes[2].type, 'post');
  assert.equal(writes[2].text, 'part one of community thread');
  assert.equal(writes[2].communityId, comm.id);
  assert.equal(writes[3].type, 'reply');
  assert.equal(writes[3].communityId, undefined);
});

test('a community post X did not confirm is looked up on the community page before the profile', async () => {
  const freshId = String((BigInt(NOW.getTime() - 1288834974657) + 1n) << 22n);
  const looked = [];
  const t = setup({
    post: () => ({}),
    scrape_feed: (instr) => {
      looked.push(instr.searchUrl);
      if (instr.searchUrl === 'https://x.com/i/communities/1493446837214187523') {
        return { candidates: [{ tweetUrl: `https://x.com/me/status/${freshId}`, text: 'hello community builders' }] };
      }
      return { candidates: [] };
    },
  });
  await t.client.putSettings({ communities: [{ id: '1493446837214187523', label: 'Build in Public' }] });
  const r = await t.core.post({ text: 'hello community builders', community: 'build in public', confirm: true });
  assert.equal(r.status, 'sent');
  assert.equal(r.url, `https://x.com/me/status/${freshId}`);
  assert.equal(looked[0], 'https://x.com/i/communities/1493446837214187523');
});
