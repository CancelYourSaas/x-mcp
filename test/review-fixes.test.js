'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { setup, cand, hoursAgo } = require('./helpers/env');
const { runClaude } = require('../src/generate');
const { topPosts, replyOpportunities } = require('../src/rank');

// 1. reschedule only moves queued jobs
test('reschedule refuses drafts and points at schedule_posts (also via web core)', async () => {
  const t = await setup({ jobs: [{ id: 'd', type: 'post', status: 'draft', text: 'A draft post' }] });
  await assert.rejects(t.core.reschedule({ jobId: 'd', at: '2030-10-06 11:30' }), /schedule_posts/);
  assert.equal(t.fake.mutating().length, 0);
  await t.close();
});

// 2. edit_draft
test('edit_draft: drafts only, guard and length enforced', async () => {
  const t = await setup({ jobs: [
    { id: 'd', type: 'post', status: 'draft', text: 'old' },
    { id: 'q', type: 'post', status: 'queued', text: 'queued', scheduledFor: '2030-10-05T09:00:00.000Z' },
  ] });
  await assert.rejects(t.core.editDraft({ jobId: 'q', text: 'new text' }), /remove_from_queue/);
  await assert.rejects(t.core.editDraft({ jobId: 'd', text: 'this is a test post' }), /not publishable/);
  await assert.rejects(t.core.editDraft({ jobId: 'd', text: 'a'.repeat(281) }), /too long/);
  assert.equal(t.fake.mutating().length, 0);
  assert.equal((await t.core.editDraft({ jobId: 'd', text: 'a'.repeat(300), longForm: true })).text.length, 300);
  await t.close();
});

// 3. post_all_queued pins the previewed ids and sends one by one
test('post_all_queued: confirm requires the previewed ids; any change refuses with a fresh preview', async () => {
  const t = await setup({ jobs: [
    { id: 'a', type: 'post', status: 'queued', text: 'First queued post' },
    { id: 'b', type: 'post', status: 'queued', text: 'Second queued post' },
  ] });
  const p = await t.core.postAllQueued({});
  assert.deepEqual(p.ids, ['a', 'b']);
  const noIds = await t.core.postAllQueued({ confirm: true });
  assert.equal(noIds.status, 'preview');
  assert.match(noIds.reason, /ids/);
  t.fake.state.jobs.push({ id: 'c', type: 'post', status: 'queued', text: 'Added after the preview' });
  const changed = await t.core.postAllQueued({ confirm: true, ids: p.ids });
  assert.equal(changed.status, 'preview');
  assert.deepEqual(changed.ids, ['a', 'b', 'c']);
  assert.match(changed.reason, /changed/);
  assert.equal(t.fake.mutating().length, 0);
  const ok = await t.core.postAllQueued({ confirm: true, ids: changed.ids, previewToken: changed.previewToken });
  assert.equal(ok.status, 'sending');
  assert.deepEqual(t.fake.mutating().map((q) => q.path), ['/api/jobs/a/send-now', '/api/jobs/b/send-now', '/api/jobs/c/send-now']);
  assert.ok(!t.fake.requests.some((q) => q.path === '/api/jobs/send-all'));
  await t.close();
});

// 4. send_now / send_reply status and target checks
test('send_now only for draft|queued|error; replies need a target', async () => {
  const t = await setup({ jobs: [
    { id: 'done', type: 'post', status: 'done', text: 'Already sent' },
    { id: 'go', type: 'post', status: 'sending', text: 'Going out' },
    { id: 'err', type: 'post', status: 'error', text: 'Retry me' },
    { id: 'rep', type: 'reply', status: 'draft', text: 'Reply with no target' },
  ] });
  await assert.rejects(t.core.sendNow({ jobId: 'done', confirm: true }), /done/);
  await assert.rejects(t.core.sendNow({ jobId: 'go' }), /sending/);
  await assert.rejects(t.core.sendNow({ jobId: 'rep', confirm: true }), /target/);
  await assert.rejects(t.core.sendReply({ jobId: 'rep', confirm: true }), /target/);
  assert.equal(t.fake.mutating().length, 0);
  assert.equal((await t.core.sendNow({ jobId: 'err' })).status, 'preview');
  await t.close();
});

// 5. minimal child env
test('claude child does not receive dashboard credentials', async () => {
  const rec = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xmcp-env-')), 'r.json');
  const saved = { ...process.env };
  process.env.X_MCP_DASHBOARD_PASSWORD = 'secret'; process.env.X_MCP_DASHBOARD_EMAIL = 'me@example.com'; process.env.ANTHROPIC_API_KEY = 'sk-keep';
  try {
    await runClaude({ system: 's', user: 'u', env: { X_MCP_CLAUDE_BIN: path.join(__dirname, 'helpers', 'fake-claude.js'), X_MCP_FAKE_RECORD: rec, X_MCP_DASHBOARD_PASSWORD: 'secret2' } });
  } finally { process.env = saved; }
  const keys = JSON.parse(fs.readFileSync(rec, 'utf8')).envKeys;
  assert.ok(!keys.some((k) => k.startsWith('X_MCP_DASHBOARD_')), 'no X_MCP_DASHBOARD_* vars');
  assert.ok(keys.includes('PATH') && keys.includes('HOME'));
  assert.ok(keys.includes('ANTHROPIC_API_KEY'), 'claude auth vars pass through');
});

// 6 + 7. real-data shaped fixtures
const GROUP = 'Build in public';
const realCands = () => [
  cand('1', { group: GROUP, status: 'queued', text: 'How are you pricing your first SaaS?', tweetUrl: 'https://x.com/a/status/101', metrics: { likes: 3, postedAt: hoursAgo(3) } }), // draft exists
  cand('2', { group: GROUP, status: 'suggested', text: 'Pricing is the hardest part', tweetUrl: 'https://x.com/b/status/102', metrics: { likes: 1, postedAt: hoursAgo(3) } }), // AI kept
  cand('3', { group: GROUP, status: 'queued', text: 'Pricing page teardown', tweetUrl: 'https://x.com/c/status/103', metrics: { likes: 50, postedAt: hoursAgo(3) } }), // reply already done
  cand('4', { group: GROUP, status: 'new', text: 'pricing and churn', tweetUrl: 'https://x.com/d/status/104', metrics: { likes: 20, postedAt: hoursAgo(3) } }),
  cand('5', { group: GROUP, status: 'ignored', text: 'pricing ignored', tweetUrl: 'https://x.com/e/status/105' }),
  cand('6', { group: 'Other', status: 'new', text: 'pricing elsewhere', tweetUrl: 'https://x.com/f/status/106' }),
  cand('7', { group: GROUP, status: 'queued', text: 'pricing, reply sending', tweetUrl: 'https://x.com/g/status/107' }),
];
const realJobs = () => [
  { id: 'j1', type: 'reply', status: 'draft', text: 'Draft reply about pricing', tweetUrl: 'https://x.com/a/status/101' },
  { id: 'j3', type: 'reply', status: 'done', text: 'Sent reply', tweetUrl: 'https://twitter.com/c/status/103' },
  { id: 'j7', type: 'reply', status: 'sending', text: 'Going out', tweetUrl: 'https://x.com/g/status/107' },
  { id: 'jx', type: 'reply', status: 'error', text: 'Failed earlier', tweetUrl: 'https://x.com/d/status/104' },
];

test('reply_opportunities: queued candidates with only a draft are kept, drafts surfaced, suggested first', async () => {
  const t = await setup({ candidates: realCands(), jobs: realJobs() });
  const r = await t.core.replyOpportunities({ topic: 'pricing', group: 'buildinpublic', limit: 10 });
  assert.deepEqual(r.opportunities.map((o) => o.id), ['2', '4', '1'], 'suggested first, then velocity; done/sending/ignored excluded');
  const one = r.opportunities.find((o) => o.id === '1');
  assert.equal(one.draftJobId, 'j1');
  assert.equal(one.draftText, 'Draft reply about pricing');
  assert.equal(r.opportunities.find((o) => o.id === '4').draftJobId, undefined, 'an errored reply job is not a draft');
  await t.close();
});

test('group matching ignores case, spaces and punctuation', () => {
  const items = [cand('1', { group: 'Build in public' }), cand('2', { group: 'other' })];
  const now = new Date();
  const mk = (id, g) => cand(id, { group: g, metrics: { likes: 1, postedAt: new Date(now - 3600e3).toISOString() } });
  const list = [mk('a', 'Build in public'), mk('b', 'Build-in-Public!'), mk('c', 'Indie hackers')];
  for (const g of ['buildinpublic', 'BUILD IN PUBLIC', 'build in public']) {
    assert.deepEqual(topPosts(list, { period: 'today', group: g, now }).map((r) => r.id).sort(), ['a', 'b'], g);
    assert.deepEqual(replyOpportunities(list, { group: g, now }).map((r) => r.id).sort(), ['a', 'b'], g);
  }
  assert.equal(items.length, 2);
});

test('top_posts through core matches "buildinpublic" to "Build in public"', async () => {
  const t = await setup({ candidates: realCands() });
  const r = await t.core.topPosts({ period: 'today', group: 'buildinpublic', limit: 20 });
  assert.ok(r.posts.length >= 5 && r.posts.every((p) => p.group === GROUP));
  await t.close();
});

test('post_all_queued: text edited between preview and confirm sends nothing', async () => {
  const t = await setup({ jobs: [
    { id: 'a', type: 'post', status: 'queued', text: 'First queued post' },
    { id: 'b', type: 'post', status: 'queued', text: 'Second queued post' },
  ] });
  const p = await t.core.postAllQueued({});
  assert.match(p.previewToken, /^[0-9a-f]{64}$/);
  const noToken = await t.core.postAllQueued({ confirm: true, ids: p.ids });
  assert.equal(noToken.status, 'preview');
  assert.match(noToken.reason, /previewToken/);
  t.fake.state.jobs[1].text = 'Second queued post, edited after preview';
  const r = await t.core.postAllQueued({ confirm: true, ids: p.ids, previewToken: p.previewToken });
  assert.equal(r.status, 'preview');
  assert.equal(r.reason, 'queue text changed since preview');
  assert.notEqual(r.previewToken, p.previewToken);
  assert.equal(t.fake.mutating().length, 0, 'zero send-now calls');
  const ok = await t.core.postAllQueued({ confirm: true, ids: r.ids, previewToken: r.previewToken });
  assert.equal(ok.status, 'sending');
  await t.close();
});
