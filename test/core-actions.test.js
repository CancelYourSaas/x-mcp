'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { setup, cand } = require('./helpers/env');

const CONFIRM_HINT = /call again with confirm:true/;

test('harvest actions call the right endpoints', async () => {
  const t = await setup();
  await t.core.harvestCommunities();
  await t.core.harvestSources();
  assert.deepEqual(t.fake.mutating().map((r) => r.path), ['/api/harvest/communities', '/api/source/harvest-spin']);
  await t.close();
});

test('draft_reply returns job id, draft text and the target tweet; passes tone', async () => {
  const t = await setup({ candidates: [cand('7')] });
  const r = await t.core.draftReply({ candidateId: '7', tone: 'friendly' });
  assert.ok(r.jobId);
  assert.match(r.text, /friendly/);
  assert.equal(r.target.url, 'https://x.com/user7/status/7');
  assert.equal(r.published, false);
  assert.equal(t.fake.requests.find((q) => q.path.endsWith('/reply-draft')).body.replyStyleTone, 'friendly');
  assert.ok(!t.fake.requests.some((q) => q.path.includes('send-now') || q.path.endsWith('/queue')));
  await t.close();
});

test('ignore_candidate and edit_draft', async () => {
  const t = await setup({ candidates: [cand('7')], jobs: [{ id: 'j', type: 'post', status: 'draft', text: 'old' }] });
  await t.core.ignoreCandidate({ id: '7' });
  assert.equal(t.fake.state.candidates[0].status, 'ignored');
  await t.core.editDraft({ jobId: 'j', text: 'new text' });
  assert.equal(t.fake.state.jobs[0].text, 'new text');
  await assert.rejects(t.core.editDraft({ jobId: 'j', text: '  ' }), /text/);
  await t.close();
});

test('create_drafts uploads imagePath as a dataUrl, tags the project, never queues', async () => {
  const t = await setup();
  const r = await t.core.createDrafts({ project: 'x-mcp', posts: [{ text: 'Added a calendar view.', imagePath: t.imgPath }, { text: 'Second draft' }] });
  assert.equal(r.drafts.length, 2);
  const media = t.fake.requests.find((q) => q.path === '/api/media');
  assert.match(media.body.dataUrl, /^data:image\/png;base64,iVBOR/);
  const jobReq = t.fake.requests.filter((q) => q.path === '/api/jobs' && q.method === 'POST');
  assert.deepEqual(jobReq[0].body.mediaUrls, [`http://fake.local/generated/upload-1.png`]);
  assert.equal(t.store.projectOf(r.drafts[0].jobId), 'x-mcp');
  assert.ok(!t.fake.requests.some((q) => q.path.endsWith('/queue')));
  await t.close();
});

test('create_drafts rejects unknown projects, bad image paths and empty text before any call', async () => {
  const t = await setup();
  await assert.rejects(t.core.createDrafts({ project: 'nope', posts: [{ text: 'a' }] }), /unknown project/i);
  await assert.rejects(t.core.createDrafts({ posts: [{ text: 'a', imagePath: path.join(t.dir, 'missing.png') }] }), /image/i);
  const txt = path.join(t.dir, 'x.txt'); fs.writeFileSync(txt, 'hi');
  await assert.rejects(t.core.createDrafts({ posts: [{ text: 'a', imagePath: txt }] }), /png, jpg, gif or webp/i);
  await assert.rejects(t.core.createDrafts({ posts: [{ text: ' ' }] }), /empty/i);
  assert.equal(t.fake.requests.length, 0);
  await t.close();
});

test('generate_batch returns drafts only and feeds recent project posts to the model', async () => {
  const reply = JSON.stringify([{ day: 1, text: 'Wired up lead scoring today.', imageIdea: 'score table' }, { day: 2, text: 'Fixed a flaky scraper.', imageIdea: '' }]);
  const rec = path.join(require('os').tmpdir(), `xmcp-rec-${process.pid}.json`);
  const t = await setup({ jobs: [{ id: 'old', type: 'post', status: 'done', text: 'Earlier leadreplies post about keywords' }] }, { X_MCP_FAKE_REPLY: reply, X_MCP_FAKE_RECORD: rec });
  t.store.tagJob('old', 'leadreplies');
  const r = await t.core.generateBatch({ project: 'leadreplies', days: 2, perDay: 1, startDate: '2026-10-05' });
  assert.equal(r.drafts.length, 2);
  assert.deepEqual(r.drafts.map((d) => d.date), ['2026-10-05', '2026-10-06']);
  assert.match(JSON.parse(fs.readFileSync(rec, 'utf8')).stdin, /Earlier leadreplies post about keywords/);
  assert.equal(t.fake.mutating().length, 0);
  await assert.rejects(t.core.generateBatch({ project: 'nope', days: 1, perDay: 1 }), /unknown project/i);
  t.store.upsertProject({ name: 'blank', brief: '' });
  await assert.rejects(t.core.generateBatch({ project: 'blank', days: 1, perDay: 1 }), /brief is empty/);
  await t.close();
});

test('generate_batch tone is generalTone + postTone, not the reply tone', async () => {
  const rec = path.join(require('os').tmpdir(), `xmcp-tone-${process.pid}.json`);
  const reply = JSON.stringify([{ day: 1, text: 'Wired up lead scoring today.', imageIdea: '' }]);
  const t = await setup({ settings: { communities: [], generalTone: 'GENTONE', replyStyleTone: 'REPLYTONE', postTone: 'POSTTONE' } }, { X_MCP_FAKE_REPLY: reply, X_MCP_FAKE_RECORD: rec });
  await t.core.generateBatch({ project: 'leadreplies', days: 1, perDay: 1, startDate: '2026-10-05' });
  const sys = JSON.parse(fs.readFileSync(rec, 'utf8')).argv.join('\n');
  assert.match(sys, /Tone: GENTONE POSTTONE/);
  assert.ok(!/REPLYTONE/.test(sys));
  await t.close();
});

test('upsert_project writes the store only', async () => {
  const t = await setup();
  const r = await t.core.upsertProject({ name: 'New', brief: 'b', launchStatus: 'beta' });
  assert.equal(r.project.launchStatus, 'beta');
  assert.equal(t.fake.requests.length, 0);
  await t.close();
});

// ---------- publishing tools: confirm flow ----------

test('schedule_posts without confirm: preview only, ZERO http calls', async () => {
  const t = await setup();
  const r = await t.core.schedulePosts({ posts: [
    { text: 'Post one about the build.', at: '2030-10-05 09:00', project: 'x-mcp', imagePath: t.imgPath },
    { text: 'Post two, best slot.' },
  ] });
  assert.equal(r.status, 'preview');
  assert.equal(r.count, 2);
  assert.equal(r.posts[0].text, 'Post one about the build.');
  assert.equal(r.posts[0].at, new Date(2030, 9, 5, 9, 0).toISOString());
  assert.match(r.posts[1].at, /best-hour/i);
  assert.equal(r.posts[0].image, t.imgPath);
  assert.match(r.instruction, CONFIRM_HINT);
  assert.equal(t.fake.requests.length, 0, 'not even a login');
  await t.close();
});

test('schedule_posts with confirm: uploads, creates, queues (exact time or best slot), tags project', async () => {
  const t = await setup();
  const r = await t.core.schedulePosts({ confirm: true, posts: [
    { text: 'Post one about the build.', at: '2030-10-05 09:00', project: 'x-mcp', imagePath: t.imgPath },
    { text: 'Post two, best slot.' },
  ] });
  assert.equal(r.status, 'scheduled');
  assert.equal(r.scheduled.length, 2);
  const queues = t.fake.requests.filter((q) => q.path.endsWith('/queue'));
  assert.deepEqual(queues[0].body, { scheduledFor: new Date(2030, 9, 5, 9, 0).toISOString() });
  assert.deepEqual(queues[1].body, {});
  assert.equal(t.store.projectOf(r.scheduled[0].jobId), 'x-mcp');
  assert.ok(t.fake.requests.some((q) => q.path === '/api/media'));
  assert.equal(t.fake.state.jobs[0].status, 'queued');
  await t.close();
});

test('schedule_posts: guard, length, time and project errors block everything, even with confirm', async () => {
  const t = await setup();
  const ok = { text: 'A perfectly fine post.' };
  await assert.rejects(t.core.schedulePosts({ confirm: true, posts: [ok, { text: 'this is a test post' }] }), /post 2.*not publishable/);
  await assert.rejects(t.core.schedulePosts({ confirm: true, posts: [{ text: 'a'.repeat(281) }] }), /post 1.*too long/);
  await assert.rejects(t.core.schedulePosts({ confirm: true, posts: [{ text: ok.text, at: 'someday' }] }), /Invalid time/);
  await assert.rejects(t.core.schedulePosts({ confirm: true, posts: [{ text: ok.text, at: '2020-01-01 10:00' }] }), /in the past/);
  await assert.rejects(t.core.schedulePosts({ confirm: true, posts: [{ text: ok.text, project: 'nope' }] }), /unknown project/i);
  await assert.rejects(t.core.schedulePosts({ confirm: true, posts: [] }), /no posts/i);
  await assert.rejects(t.core.schedulePosts({ posts: [{ text: 'this is a test post' }] }), /not publishable/, 'guard runs in preview too');
  assert.equal(t.fake.requests.length, 0);
  const long = 'a'.repeat(300);
  const r = await t.core.schedulePosts({ posts: [{ text: long }], longForm: true });
  assert.equal(r.status, 'preview');
  await t.close();
});

test('send_reply: preview shows target and text, confirm sends', async () => {
  const t = await setup({ candidates: [cand('7')] });
  const d = await t.core.draftReply({ candidateId: '7' });
  t.fake.reset();
  const p = await t.core.sendReply({ jobId: d.jobId });
  assert.equal(p.status, 'preview');
  assert.equal(p.reply.text, d.text);
  assert.equal(p.reply.targetUrl, 'https://x.com/user7/status/7');
  assert.match(p.instruction, CONFIRM_HINT);
  assert.equal(t.fake.mutating().length, 0);
  const s = await t.core.sendReply({ jobId: d.jobId, confirm: true });
  assert.equal(s.status, 'sending');
  assert.deepEqual(t.fake.mutating().map((q) => q.path), [`/api/jobs/${d.jobId}/send-now`]);
  await t.close();
});

test('send_reply refuses non-replies, unknown jobs and guard violations', async () => {
  const t = await setup({ jobs: [
    { id: 'p', type: 'post', status: 'draft', text: 'a post' },
    { id: 'bad', type: 'reply', status: 'draft', text: 'this is a test reply', tweetUrl: 'https://x.com/a/status/1' },
  ] });
  await assert.rejects(t.core.sendReply({ jobId: 'p', confirm: true }), /not a reply/);
  await assert.rejects(t.core.sendReply({ jobId: 'zzz', confirm: true }), /not found/);
  await assert.rejects(t.core.sendReply({ jobId: 'bad', confirm: true }), /not publishable/);
  assert.equal(t.fake.mutating().length, 0);
  await t.close();
});

test('send_now: preview then confirm; guard applies', async () => {
  const t = await setup({ jobs: [
    { id: 'p', type: 'post', status: 'draft', text: 'Ship it today.' },
    { id: 'bad', type: 'post', status: 'draft', text: 'lorem ipsum' },
  ] });
  const p = await t.core.sendNow({ jobId: 'p' });
  assert.equal(p.status, 'preview');
  assert.equal(p.post.text, 'Ship it today.');
  assert.equal(t.fake.mutating().length, 0);
  await assert.rejects(t.core.sendNow({ jobId: 'bad', confirm: true }), /not publishable/);
  assert.equal(t.fake.mutating().length, 0);
  const s = await t.core.sendNow({ jobId: 'p', confirm: true });
  assert.equal(s.status, 'sending');
  assert.deepEqual(t.fake.mutating().map((q) => q.path), ['/api/jobs/p/send-now']);
  await t.close();
});

test('post_all_queued: preview lists everything, confirm sends all', async () => {
  const t = await setup({ jobs: [
    { id: 'a', type: 'post', status: 'queued', text: 'First queued post', scheduledFor: '2030-10-05T09:00:00.000Z' },
    { id: 'b', type: 'reply', status: 'queued', text: 'Queued reply', tweetUrl: 'https://x.com/z/status/5' },
    { id: 'c', type: 'post', status: 'sending', text: 'already going' },
    { id: 'd', type: 'post', status: 'draft', text: 'draft' },
  ] });
  const p = await t.core.postAllQueued({});
  assert.equal(p.status, 'preview');
  assert.equal(p.count, 2);
  assert.deepEqual(p.items.map((i) => i.id), ['a', 'b']);
  assert.equal(p.items[1].targetUrl, 'https://x.com/z/status/5');
  assert.match(p.instruction, CONFIRM_HINT);
  assert.equal(t.fake.mutating().length, 0);
  const s = await t.core.postAllQueued({ confirm: true, ids: p.ids, previewToken: p.previewToken });
  assert.equal(s.status, 'sending');
  assert.equal(s.count, 2);
  assert.deepEqual(t.fake.mutating().map((q) => q.path), ['/api/jobs/a/send-now', '/api/jobs/b/send-now']);
  await t.close();
});

test('post_all_queued: one violating text blocks the whole batch; empty queue is a no-op', async () => {
  const t = await setup({ jobs: [
    { id: 'a', type: 'post', status: 'queued', text: 'Fine post' },
    { id: 'b', type: 'post', status: 'queued', text: 'xg-ab12 leftover' },
  ] });
  await assert.rejects(t.core.postAllQueued({ confirm: true, ids: ['a', 'b'] }), /b.*not publishable|not publishable.*xg-ab12/s);
  assert.equal(t.fake.mutating().length, 0);
  const e = await setup();
  const r = await e.core.postAllQueued({ confirm: true });
  assert.equal(r.status, 'nothing');
  assert.equal(e.fake.mutating().length, 0);
  await t.close(); await e.close();
});

test('reschedule moves a queued job to the given time; remove_from_queue unschedules', async () => {
  const t = await setup({ jobs: [{ id: 'a', type: 'post', status: 'queued', text: 'Move me', scheduledFor: '2030-10-05T09:00:00.000Z' }] });
  const r = await t.core.reschedule({ jobId: 'a', at: '2030-10-06 11:30' });
  assert.equal(r.scheduledFor, new Date(2030, 9, 6, 11, 30).toISOString());
  assert.deepEqual(t.fake.mutating().map((q) => q.path), ['/api/jobs/a/unschedule', '/api/jobs/a/queue']);
  assert.equal(t.fake.state.jobs[0].status, 'queued');
  assert.equal(t.fake.state.jobs[0].scheduledFor, new Date(2030, 9, 6, 11, 30).toISOString());
  t.fake.reset();
  await t.core.removeFromQueue({ jobId: 'a' });
  assert.equal(t.fake.state.jobs[0].status, 'draft');
  await assert.rejects(t.core.reschedule({ jobId: 'a', at: '2020-01-01 10:00' }), /in the past/);
  await t.close();
});

test('x_status still reports the extension when xgorithm is down', async () => {
  const { createCore } = require('../src/core');
  const client = { url: 'http://127.0.0.1:1', me: async () => { throw new Error('cannot reach xgorithm'); } };
  const core = createCore({ client, store: {}, extension: { connected: async () => true } });
  assert.deepEqual(await core.xStatus(), { directExtension: 'connected', xgorithm: 'not running (optional, only the dashboard tools need it): cannot reach xgorithm', server: 'http://127.0.0.1:1' });
  const off = createCore({ client, store: {}, extension: { connected: async () => false } });
  assert.match((await off.xStatus()).directExtension, /Load unpacked, paste the folder path .*extension/);
});
