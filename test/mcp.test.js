'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { createMcpServer } = require('../src/mcp');
const { setup, cand, hoursAgo } = require('./helpers/env');

async function connect(seed, env, mcpOpts) {
  const t = await setup(seed, env);
  const server = createMcpServer(t.core, mcpOpts);
  const client = new Client({ name: 'test', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = res.content[0].text;
    let data = text;
    try { data = JSON.parse(text); } catch { /* error text */ }
    return { isError: !!res.isError, data, text };
  };
  return { ...t, client, call, close: async () => { await client.close(); await t.close(); } };
}

const EXPECTED = [
  'top_posts', 'reply_opportunities', 'queue', 'calendar', 'stats', 'projects', 'harvest_status',
  'harvest_communities', 'harvest_sources', 'draft_reply', 'create_drafts', 'generate_batch', 'edit_draft', 'ignore_candidate', 'upsert_project',
  'send_reply', 'schedule_replies', 'schedule_posts', 'post_all_queued', 'send_now', 'reschedule', 'remove_from_queue',
  'my_latest_posts', 'post', 'reply', 'quote', 'post_thread', 'follow', 'unfollow', 'delete_post', 'update_bio', 'update_avatar', 'join_community', 'followers', 'reload_extension',
  'sources', 'source_posts', 'add_source', 'remove_source', 'settings', 'update_settings',
  'writing_rules', 'communities', 'add_community', 'remove_community', 'discover_communities', 'cache_stats', 'clear_cache', 'search_posts', 'my_mentions', 'my_replies',
  'x_status', 'repost', 'like', 'my_following', 'my_communities',
].sort();

test('exposes exactly the documented tools with descriptions', async () => {
  const m = await connect();
  const { tools } = await m.client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), EXPECTED);
  for (const t of tools) assert.ok(t.description.length > 20, t.name);
  const reads = tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name).sort();
  assert.deepEqual(reads, ['cache_stats', 'calendar', 'communities', 'followers', 'harvest_status', 'my_following', 'my_latest_posts', 'my_mentions', 'my_replies', 'projects', 'queue', 'reply_opportunities', 'search_posts', 'settings', 'source_posts', 'sources', 'stats', 'top_posts', 'writing_rules', 'x_status']);
  await m.close();
});

test('read tools return JSON and make no mutating calls', async () => {
  const m = await connect({ candidates: [cand('1', { text: 'pricing question', metrics: { likes: 9, postedAt: hoursAgo(2) } })] });
  const top = await m.call('top_posts', { period: 'today', limit: 5 });
  assert.equal(top.data.posts[0].id, '1');
  const opp = await m.call('reply_opportunities', { topic: 'pricing', group: 'buildinpublic' });
  assert.equal(opp.data.opportunities.length, 1);
  for (const [n, a] of [['queue', {}], ['projects', {}], ['harvest_status', {}], ['stats', { days: 7 }], ['calendar', { from: '2026-10-01', to: '2026-10-07' }]]) {
    const r = await m.call(n, a);
    assert.equal(r.isError, false, n);
  }
  assert.equal(m.fake.mutating().length, 0);
  await m.close();
});

test('schema validation rejects bad input', async () => {
  const m = await connect();
  assert.equal((await m.call('top_posts', { period: 'year' })).isError, true);
  assert.equal((await m.call('stats', { days: 1000 })).isError, true);
  assert.equal((await m.call('schedule_posts', { posts: 'nope' })).isError, true);
  await m.close();
});

test('tool errors come back as isError with the message', async () => {
  const m = await connect();
  const r = await m.call('schedule_posts', { posts: [{ text: 'this is a test post' }], confirm: true });
  assert.equal(r.isError, true);
  assert.match(r.text, /not publishable/);
  assert.equal(m.fake.requests.length, 0);
  await m.close();
});

test('NO-CONFIRM: every publishing tool performs zero mutating calls and says how to confirm', async () => {
  const m = await connect({ candidates: [cand('7')], jobs: [
    { id: 'q1', type: 'post', status: 'queued', text: 'Queued post one', scheduledFor: '2030-10-05T09:00:00.000Z' },
    { id: 'd1', type: 'post', status: 'draft', text: 'Draft to send now' },
  ] });
  const draft = await m.call('draft_reply', { candidateId: '7' });
  m.fake.reset();
  const calls = [
    ['send_reply', { jobId: draft.data.jobId }],
    ['schedule_posts', { posts: [{ text: 'Brand new post', at: '2030-10-05 09:00' }, { text: 'Another one' }] }],
    ['post_all_queued', {}],
    ['send_now', { jobId: 'd1' }],
    ['send_reply', { jobId: draft.data.jobId, confirm: false }],
    ['schedule_posts', { posts: [{ text: 'Brand new post' }], confirm: false }],
  ];
  for (const [name, args] of calls) {
    const r = await m.call(name, args);
    assert.equal(r.isError, false, name);
    assert.equal(r.data.status, 'preview', name);
    assert.match(r.data.instruction, /call again with confirm:true/, name);
  }
  assert.deepEqual(m.fake.mutating(), [], 'zero mutating HTTP calls across all no-confirm calls');
  assert.equal(m.fake.requests.filter((r) => r.path === '/api/media').length, 0);
  await m.close();
});

test('CONFIRM: each publishing tool acts when confirm:true', async () => {
  const m = await connect({ candidates: [cand('7')], jobs: [
    { id: 'q1', type: 'post', status: 'queued', text: 'Queued post one', scheduledFor: '2030-10-05T09:00:00.000Z' },
    { id: 'd1', type: 'post', status: 'draft', text: 'Draft to send now' },
  ] });
  const draft = await m.call('draft_reply', { candidateId: '7' });
  assert.equal((await m.call('send_reply', { jobId: draft.data.jobId, confirm: true })).data.status, 'sending');
  assert.equal((await m.call('send_now', { jobId: 'd1', confirm: true })).data.status, 'sending');
  assert.equal((await m.call('schedule_posts', { confirm: true, posts: [{ text: 'Fresh scheduled post', at: '2030-10-06 10:00' }] })).data.status, 'scheduled');
  const pv = await m.call('post_all_queued', {});
  assert.equal((await m.call('post_all_queued', { confirm: true, ids: pv.data.ids, previewToken: pv.data.previewToken })).data.status, 'sending');
  const paths = m.fake.mutating().map((r) => r.path.replace(/[0-9a-f-]{36}/, ':id'));
  assert.ok(paths.includes('/api/jobs/:id/send-now'));
  assert.ok(paths.includes('/api/jobs/d1/send-now'));
  assert.ok(paths.includes('/api/jobs/q1/send-now'));
  assert.ok(paths.includes('/api/jobs/:id/queue'));
  await m.close();
});

test('reschedule and remove_from_queue work through MCP', async () => {
  const m = await connect({ jobs: [{ id: 'q1', type: 'post', status: 'queued', text: 'Queued post one', scheduledFor: '2030-10-05T09:00:00.000Z' }] });
  assert.equal((await m.call('reschedule', { jobId: 'q1', at: '2030-10-07 08:00' })).isError, false);
  assert.equal((await m.call('remove_from_queue', { jobId: 'q1' })).isError, false);
  assert.equal(m.fake.state.jobs[0].status, 'draft');
  await m.close();
});

test('non-publishing actions work: drafts, edit, ignore, upsert, harvest, generate', async () => {
  const reply = JSON.stringify([{ day: 1, text: 'Built the queue view today.', imageIdea: '' }]);
  const m = await connect({ candidates: [cand('7')] }, { X_MCP_FAKE_REPLY: reply });
  const d = await m.call('create_drafts', { project: 'x-mcp', posts: [{ text: 'Draft A', imagePath: m.imgPath }] });
  assert.equal(d.data.drafts.length, 1);
  assert.equal((await m.call('edit_draft', { jobId: d.data.drafts[0].jobId, text: 'Draft A v2' })).data.text, 'Draft A v2');
  assert.equal((await m.call('ignore_candidate', { id: '7' })).isError, false);
  assert.equal((await m.call('upsert_project', { name: 'x-mcp', brief: 'updated brief', launchStatus: 'beta' })).data.project.brief, 'updated brief');
  assert.equal((await m.call('harvest_communities')).isError, false);
  assert.equal((await m.call('harvest_sources')).isError, false);
  const g = await m.call('generate_batch', { project: 'x-mcp', days: 1, perDay: 1, startDate: '2030-10-05' });
  assert.equal(g.data.drafts[0].date, '2030-10-05');
  assert.equal(g.data.published, false);
  assert.ok(!m.fake.requests.some((r) => r.path.endsWith('/queue') || r.path.includes('send')));
  await m.close();
});

test('user-action tools preview by default over MCP and reject bad input via the schema', async () => {
  const m = await connect();
  const URL1 = 'https://x.com/a/status/1';
  for (const [n, a] of [['post', { text: 'Hello from the owner.' }], ['reply', { tweetUrl: URL1, text: 'Agreed.' }], ['quote', { tweetUrl: URL1, text: 'Agreed.' }],
    ['post_thread', { parts: ['One part.', 'Two parts.'] }], ['follow', { handle: '@a' }], ['unfollow', { handle: 'a' }]]) {
    const r = await m.call(n, a);
    assert.equal(r.isError, false, n);
    assert.equal(r.data.status, 'preview', n);
  }
  assert.equal(m.fake.mutating().length, 0);
  assert.equal((await m.call('post_thread', { parts: ['one'] })).isError, true);
  assert.equal((await m.call('post', { text: 'x', images: Array(5).fill('/a.png') })).isError, true);
  assert.equal((await m.call('follow', { handle: '@a', confirm: 'yes' })).isError, true);
  assert.equal((await m.call('my_latest_posts', { limit: 0 })).isError, true);
  await m.close();
});

test('community and cache tools over MCP: previews change nothing', async () => {
  const m = await connect({ candidates: [cand('1', { text: 'pricing talk' })] });
  assert.equal((await m.call('communities')).data.communities.length, 1);
  const rm = await m.call('remove_community', { community: 'buildinpublic' });
  assert.equal(rm.data.status, 'preview');
  const cl = await m.call('clear_cache', {});
  assert.equal(cl.data.status, 'preview');
  assert.equal((await m.call('cache_stats')).data.enabled, false);
  assert.equal((await m.call('search_posts', { query: 'pricing' })).data.posts.length, 1);
  assert.equal((await m.call('search_posts', { query: ' ' })).isError, true);
  assert.equal(m.fake.mutating().length, 0);
  await m.close();
});

test('writing_rules returns tones, voice and rules per kind; reply_opportunities carries the reply rules', async () => {
  const m = await connect({
    candidates: [cand('1', { metrics: { likes: 9, postedAt: hoursAgo(2) } })],
    settings: { communities: [], generalTone: 'Warm, plain.', replyStyleTone: 'Ask one question.', postTone: 'Builder log.' },
    voice: { about: 'Solo builder.', brief: 'Short.', samples: ['a', 'b'] },
  });
  const r = await m.call('writing_rules', { kind: 'reply' });
  assert.equal(r.data.generalTone, 'Warm, plain.');
  assert.equal(r.data.tone, 'Ask one question.');
  assert.deepEqual(r.data.samples, ['a', 'b']);
  assert.ok(r.data.rules.some((x) => /at most one question/.test(x)));
  const p = await m.call('writing_rules', { kind: 'post' });
  assert.equal(p.data.tone, 'Builder log.');
  assert.ok(!p.data.rules.some((x) => /at most one question/.test(x)));
  const opp = await m.call('reply_opportunities', {});
  assert.equal(opp.data.writingRules.tone, 'Ask one question.');
  assert.equal((await m.call('writing_rules', { kind: 'nope' })).isError, true);
  assert.match(m.client.getInstructions(), /writing_rules/);
  await m.close();
});

test('writing_rules with no settings or voice returns empty strings', async () => {
  const m = await connect({ voice: null });
  const r = await m.call('writing_rules', { kind: 'post' });
  assert.equal(r.data.generalTone, '');
  assert.equal(r.data.tone, '');
  assert.deepEqual(r.data.samples, []);
  await m.close();
});

test('rules are attached to previews and writing_rules, read fresh each call; the data dir rules.md wins over the package one', async () => {
  const fs = require('fs');
  const file = require('path').join(require('os').tmpdir(), `xmcp-rules-${process.pid}.md`);
  const t = await connect(undefined, undefined, { rulesFile: file });
  try {
    const pkg = fs.readFileSync(require('path').join(__dirname, '..', 'rules.md'), 'utf8').trim();
    assert.equal((await t.call('writing_rules', { kind: 'post' })).data.customRules, pkg, 'no user file: the packaged rules');
    fs.writeFileSync(file, 'RULE-ONE');
    const p = await t.call('follow', { handle: 'someone' });
    assert.equal(p.data.status, 'preview');
    assert.equal(p.data.customRules, 'RULE-ONE');
    fs.writeFileSync(file, 'RULE-TWO');
    assert.equal((await t.call('writing_rules', { kind: 'post' })).data.customRules, 'RULE-TWO');
    assert.equal((await t.call('queue')).data.customRules, undefined);
  } finally {
    fs.rmSync(file, { force: true });
    await t.close();
  }
});

test('the MCP server reports the package.json version', async () => {
  const m = await connect();
  assert.equal(m.client.getServerVersion().version, require('../package.json').version);
  await m.close();
});

test('the extension marks early rejections as never clicked, so a never-sent job is not left unconfirmed', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'extension', 'background.js'), 'utf8');
  for (const error of ['Kill switch enabled', 'Instruction not approved', 'Daily post cap reached', 'Daily reply cap reached']) {
    assert.ok(src.includes(`error: '${error}', result: { attemptedClick: false, submitted: false }`), error);
  }
});
