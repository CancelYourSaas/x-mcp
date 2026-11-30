'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { createWebServer } = require('../src/web');
const { setup, cand, hoursAgo } = require('./helpers/env');

async function boot(seed, env) {
  const t = await setup(seed, env);
  const server = createWebServer(t.core);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const api = async (method, path, body, headers = {}) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
  };
  return { ...t, base, api, port: server.address().port, close: async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); await t.close(); } };
}

test('serves the single-page UI with all five modes', async () => {
  const w = await boot();
  const res = await fetch(`${w.base}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const html = await res.text();
  for (const label of ['Calendar', 'Schedule', 'Generate', 'Graphs', 'Projects']) assert.match(html, new RegExp(label));
  assert.doesNotMatch(html, /<script[^>]+src=/, 'no external scripts or chart libraries');
  await w.close();
});

test('the page script is valid JavaScript', async () => {
  const w = await boot();
  const html = await (await fetch(`${w.base}/`)).text();
  const m = html.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(m, 'inline script present');
  assert.doesNotThrow(() => new Function(m[1]));
  await w.close();
});

test('GET /api/calendar groups by day; /api/queue and /api/stats work', async () => {
  const at = (d) => new Date(2026, 9, d, 12).toISOString();
  const w = await boot({ jobs: [
    { id: 'a', type: 'post', status: 'queued', text: 'queued one', scheduledFor: at(5) },
    { id: 'b', type: 'post', status: 'done', text: 'sent', updatedAt: at(1), metrics: { likes: 3, postedAt: at(1) } },
  ] });
  w.store.tagJob('a', 'x-mcp');
  const cal = await w.api('GET', '/api/calendar?from=2026-10-01&to=2026-10-31');
  assert.equal(cal.status, 200);
  assert.equal(cal.data.total, 2);
  assert.equal(cal.data.days.find((d) => d.date === '2026-10-05').items[0].project, 'x-mcp');
  assert.equal((await w.api('GET', '/api/queue')).data.count, 1);
  assert.equal((await w.api('GET', '/api/stats?days=14')).data.days.length, 14);
  assert.equal((await w.api('GET', '/api/calendar?from=bad&to=2026-10-31')).status, 400);
  await w.close();
});

test('projects: list and edit', async () => {
  const w = await boot();
  assert.equal((await w.api('GET', '/api/projects')).data.projects.length, 3);
  const r = await w.api('PUT', '/api/projects', { name: 'leadreplies', brief: 'edited', url: 'https://lr.example', waitlistUrl: 'https://lr.example/w', launchStatus: 'waitlist' });
  assert.equal(r.status, 200);
  const list = (await w.api('GET', '/api/projects')).data.projects;
  assert.equal(list.find((p) => p.name === 'leadreplies').launchStatus, 'waitlist');
  assert.equal((await w.api('PUT', '/api/projects', { brief: 'no name' })).status, 400);
  await w.close();
});

test('POST /api/generate returns drafts only; empty brief gives a helpful 400', async () => {
  const reply = JSON.stringify([{ day: 1, text: 'Wired up the poller today.', imageIdea: 'diagram' }]);
  const w = await boot({}, { X_MCP_FAKE_REPLY: reply });
  const r = await w.api('POST', '/api/generate', { project: 'x-mcp', days: 1, perDay: 1, startDate: '2030-10-05' });
  assert.equal(r.status, 200);
  assert.equal(r.data.drafts[0].text, 'Wired up the poller today.');
  assert.equal(w.fake.mutating().length, 0);
  w.store.upsertProject({ name: 'blank', brief: '' });
  const bad = await w.api('POST', '/api/generate', { project: 'blank', days: 1, perDay: 1 });
  assert.equal(bad.status, 400);
  assert.match(bad.data.error, /brief is empty/);
  await w.close();
});

test('POST /api/schedule: no confirm previews with zero mutating calls; confirm schedules (with image data URL)', async () => {
  const w = await boot();
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  const body = { posts: [{ text: 'Web scheduled post', at: '2030-10-05 09:00', project: 'x-mcp', imageDataUrl: png }, { text: 'Second web post' }] };
  const p = await w.api('POST', '/api/schedule', body);
  assert.equal(p.status, 200);
  assert.equal(p.data.status, 'preview');
  assert.equal(w.fake.requests.length, 0);
  const s = await w.api('POST', '/api/schedule', { ...body, confirm: true });
  assert.equal(s.data.status, 'scheduled');
  assert.equal(w.fake.requests.filter((r) => r.path === '/api/media')[0].body.dataUrl, png);
  assert.equal(w.fake.state.jobs.filter((j) => j.status === 'queued').length, 2);
  const bad = await w.api('POST', '/api/schedule', { posts: [{ text: 'this is a test post' }], confirm: true });
  assert.equal(bad.status, 400);
  assert.match(bad.data.error, /not publishable/);
  await w.close();
});

test('reschedule and unschedule routes', async () => {
  const w = await boot({ jobs: [{ id: 'a', type: 'post', status: 'queued', text: 'Move me', scheduledFor: '2030-10-05T09:00:00.000Z' }] });
  const r = await w.api('POST', '/api/reschedule', { jobId: 'a', at: '2030-10-08 14:00' });
  assert.equal(r.status, 200);
  assert.equal(w.fake.state.jobs[0].scheduledFor, new Date(2030, 9, 8, 14, 0).toISOString());
  assert.equal((await w.api('POST', '/api/unschedule', { jobId: 'a' })).status, 200);
  assert.equal(w.fake.state.jobs[0].status, 'draft');
  await w.close();
});

test('xgorithm failures surface as 502 with the message', async () => {
  const w = await boot();
  w.fake.state.failPath = '/api/scheduled';
  const r = await w.api('GET', '/api/queue');
  assert.equal(r.status, 502);
  assert.match(r.data.error, /boom/);
  await w.close();
});

test('rejects foreign Host headers (DNS rebinding) and cross-origin writes', async () => {
  const w = await boot();
  const raw = (headers, method = 'GET', path = '/api/projects', body) => new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: w.port, path, method, headers }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    if (body) req.write(body);
    req.end();
  });
  assert.equal(await raw({ host: 'evil.example' }), 403);
  assert.equal(await raw({ host: `localhost:${w.port}` }), 200);
  const body = JSON.stringify({ posts: [{ text: 'hi there' }], confirm: true });
  assert.equal(await raw({ host: `127.0.0.1:${w.port}`, origin: 'http://evil.example', 'content-type': 'application/json' }, 'POST', '/api/schedule', body), 403);
  assert.equal(await raw({ host: `127.0.0.1:${w.port}`, 'content-type': 'text/plain' }, 'POST', '/api/schedule', body), 415);
  assert.equal(w.fake.mutating().length, 0);
  await w.close();
});

test('refuses to listen on 3920-3951', async () => {
  const { startWeb } = require('../src/web');
  await assert.rejects(startWeb({ core: {}, port: 3930 }), /3920-3951/);
});

test('unknown routes 404, oversize bodies 413', async () => {
  const w = await boot();
  assert.equal((await w.api('GET', '/api/nope')).status, 404);
  const big = await w.api('POST', '/api/schedule', { posts: [{ text: 'x', imageDataUrl: `data:image/png;base64,${'A'.repeat(11 * 1024 * 1024)}` }] });
  assert.equal(big.status, 413);
  await w.close();
});
