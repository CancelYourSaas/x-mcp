'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { generateBatch, parseDrafts, runClaude } = require('../src/generate');

const FAKE = path.join(__dirname, 'helpers', 'fake-claude.js');
const project = { name: 'leadreplies', brief: 'Reddit lead generation for small SaaS founders.', url: 'https://lr.example', waitlistUrl: '', launchStatus: 'pre-launch' };

function env(extra = {}) {
  const rec = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xmcp-gen-')), 'rec.json');
  return { env: { X_MCP_CLAUDE_BIN: FAKE, X_MCP_FAKE_RECORD: rec, ...extra }, read: () => JSON.parse(fs.readFileSync(rec, 'utf8')) };
}
const reply = (arr) => JSON.stringify(arr);

test('calls the claude CLI with the isolated flag set, prompt on stdin, opus by default', async () => {
  const e = env({ X_MCP_FAKE_REPLY: reply([{ day: 1, text: 'Spent today on lead scoring.', imageIdea: 'screenshot' }]) });
  await generateBatch({ project, days: 1, perDay: 1, startDate: '2026-10-05', recent: ['Old post about scoring'], env: e.env });
  const rec = e.read();
  const a = rec.argv;
  assert.equal(a[0], '-p');
  assert.equal(a[a.indexOf('--model') + 1], 'opus');
  assert.ok(a.some((x) => x.startsWith('--system-prompt=') && x.length > 40));
  assert.equal(a[a.indexOf('--tools') + 1], '');
  assert.equal(a[a.indexOf('--setting-sources') + 1], '');
  for (const f of ['--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence']) assert.ok(a.includes(f), f);
  assert.equal(a[a.indexOf('--output-format') + 1], 'json');
  assert.ok(!a.some((x) => x.includes('Reddit lead generation')), 'brief goes on stdin, not argv');
  assert.match(rec.stdin, /Reddit lead generation/);
  assert.match(rec.stdin, /pre-launch/);
  assert.match(rec.stdin, /Old post about scoring/);
  assert.match(rec.stdin, /2026-10-05/);
});

test('model comes from X_MCP_MODEL, then XGORITHM_CLAUDE_MODEL', async () => {
  let e = env({ X_MCP_MODEL: 'haiku', XGORITHM_CLAUDE_MODEL: 'sonnet' });
  await runClaude({ system: 's', user: 'u', env: e.env });
  assert.equal(e.read().argv[e.read().argv.indexOf('--model') + 1], 'haiku');
  e = env({ XGORITHM_CLAUDE_MODEL: 'sonnet' });
  await runClaude({ system: 's', user: 'u', env: e.env });
  assert.equal(e.read().argv[e.read().argv.indexOf('--model') + 1], 'sonnet');
});

test('runs in an empty temp cwd outside the project', async () => {
  const e = env();
  await runClaude({ system: 's', user: 'u', env: e.env });
  const rec = e.read();
  assert.deepEqual(rec.entries, []);
  assert.ok(rec.cwd.startsWith(fs.realpathSync(os.tmpdir())));
  assert.ok(!fs.existsSync(rec.cwd), 'temp cwd cleaned up');
});

test('system prompt carries the honesty rules', async () => {
  const e = env();
  await runClaude({ system: 'ignored', user: 'u', env: e.env });
  const { buildPrompt } = require('../src/generate');
  const { system } = buildPrompt({ project, days: 2, perDay: 1, startDate: '2026-10-05', recent: [] });
  for (const re of [/never claim users, revenue, a launch/i, /no invented numbers/i, /no hashtags/i, /no em dashes/i, /JSON array/i]) assert.match(system, re);
});

test('system prompt follows the account voice and post modes from xgorithm settings', () => {
  const { buildPrompt } = require('../src/generate');
  const style = { voice: 'About the writer: warm, wry indie founder.', postModes: ['builder-log', 'question'], tone: 'Friendly builder, no hype.' };
  const { system } = buildPrompt({ project, days: 1, perDay: 1, startDate: '2026-10-05', recent: [], style });
  assert.match(system, /warm, wry indie founder/);
  assert.match(system, /builder-log, question/);
  assert.match(system, /Friendly builder, no hype/);
  assert.doesNotMatch(buildPrompt({ project, days: 1, perDay: 1, startDate: '2026-10-05' }).system, /voice|post modes/i);
});

test('refuses to generate when the brief is empty', async () => {
  await assert.rejects(generateBatch({ project: { ...project, brief: '  ' }, days: 1, perDay: 1, env: env().env }), /brief is empty.*upsert_project|add a brief/i);
});

test('validates days and perDay', async () => {
  await assert.rejects(generateBatch({ project, days: 0, perDay: 1, env: env().env }), /days/);
  await assert.rejects(generateBatch({ project, days: 31, perDay: 1, env: env().env }), /days/);
  await assert.rejects(generateBatch({ project, days: 3, perDay: 9, env: env().env }), /perDay/);
});

test('parses fenced JSON, maps day index to dates, strips em dashes', () => {
  const raw = 'Here you go:\n```json\n' + reply([
    { day: 1, text: 'First post — about scoring', imageIdea: 'chart' },
    { day: 1, text: 'Second post same day', imageIdea: '' },
    { day: 2, text: 'Third post', imageIdea: 'photo' },
  ]) + '\n```';
  const d = parseDrafts(raw, { days: 2, perDay: 2, startDate: '2026-10-05' });
  assert.deepEqual(d.map((x) => x.date), ['2026-10-05', '2026-10-05', '2026-10-06']);
  assert.equal(d[0].text, 'First post, about scoring');
  assert.equal(d[0].imageIdea, 'chart');
  assert.equal(d[0].day, 1);
});

test('flags problems instead of hiding them', () => {
  const d = parseDrafts(reply([
    { day: 1, text: 'Great day #buildinpublic', imageIdea: '' },
    { day: 1, text: 'x'.repeat(300), imageIdea: '' },
    { day: 1, text: 'this is a test post', imageIdea: '' },
  ]), { days: 1, perDay: 3, startDate: '2026-10-05' });
  assert.match(d[0].problems.join(' '), /hashtag/);
  assert.match(d[1].problems.join(' '), /too long/);
  assert.match(d[2].problems.join(' '), /not publishable/);
});

test('rejects non-JSON model output with a clear error', () => {
  assert.throws(() => parseDrafts('sorry I cannot', { days: 1, perDay: 1, startDate: '2026-10-05' }), /did not return a JSON array/);
  assert.throws(() => parseDrafts('[]', { days: 1, perDay: 1, startDate: '2026-10-05' }), /no posts/);
});

test('CLI failure is reported with the model name', async () => {
  const e = env({ X_MCP_FAKE_FAIL: 'rate limited' });
  await assert.rejects(runClaude({ system: 's', user: 'u', env: e.env }), /claude failed \(model opus\).*rate limited/);
});

test('missing CLI binary has an actionable error', async () => {
  await assert.rejects(runClaude({ system: 's', user: 'u', env: { X_MCP_CLAUDE_BIN: '/nonexistent/claude' } }), /claude CLI not found/);
});

test('default start date is tomorrow (local)', async () => {
  const e = env({ X_MCP_FAKE_REPLY: reply([{ day: 1, text: 'Hello builders', imageIdea: '' }]) });
  const out = await generateBatch({ project, days: 1, perDay: 1, env: e.env, now: new Date(2026, 9, 1, 10, 0) });
  assert.equal(out.drafts[0].date, '2026-10-02');
});
