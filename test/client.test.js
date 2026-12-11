'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startFake, EMAIL, PASSWORD } = require('./helpers/fake-dashboard');
const { DashboardClient } = require('../src/client');

async function setup(seed) {
  const fake = await startFake(seed);
  const client = new DashboardClient({ url: fake.url, email: EMAIL, password: PASSWORD });
  return { fake, client };
}

test('logs in lazily and sends the bearer token', async () => {
  const { fake, client } = await setup();
  const stats = await client.stats();
  assert.equal(stats.day, '2026-10-01');
  assert.equal(fake.requests[0].path, '/api/auth/login');
  assert.equal(fake.requests[1].auth, 'Bearer tok-1');
  await fake.close();
});

test('re-logs in once when the token expires', async () => {
  const { fake, client } = await setup();
  await client.stats();
  fake.state.token = 'tok-2';
  await client.stats();
  assert.equal(fake.requests.filter((r) => r.path === '/api/auth/login').length, 2);
  assert.equal(fake.requests.at(-1).auth, 'Bearer tok-2');
  await fake.close();
});

test('bad credentials give a clear error', async () => {
  const fake = await startFake();
  const client = new DashboardClient({ url: fake.url, email: EMAIL, password: 'nope' });
  await assert.rejects(client.stats(), /login failed/i);
  await fake.close();
});

test('missing credentials fail before any request', async () => {
  const fake = await startFake();
  const client = new DashboardClient({ url: fake.url, email: '', password: '' });
  await assert.rejects(client.stats(), /X_MCP_DASHBOARD_EMAIL/);
  assert.equal(fake.requests.length, 0);
  await fake.close();
});

test('HTTP errors carry status and server message', async () => {
  const { fake, client } = await setup();
  await assert.rejects(client.patchJob('nope', 'x'), (e) => e.status === 404 && /Draft not found/.test(e.message));
  await fake.close();
});

test('unreachable server explains itself', async () => {
  const client = new DashboardClient({ url: 'http://127.0.0.1:1', email: EMAIL, password: PASSWORD });
  await assert.rejects(client.stats(), /cannot reach dashboard/i);
});

test('endpoint wrappers hit the right routes', async () => {
  const { fake, client } = await setup({ candidates: [{ id: 'c1', source: 'community', group: 'g', status: 'new', author: '@a', text: 't', tweetUrl: 'https://x.com/a/status/1' }] });
  await client.candidates({ forReplies: true, group: 'g', limit: 20 });
  await client.createJob({ text: 'hello', mediaUrls: ['u'] });
  const job = fake.state.jobs[0];
  await client.queueJob(job.id, { scheduledFor: '2026-10-05T10:00:00.000Z' });
  await client.queueJob(job.id, {});
  await client.unschedule(job.id);
  await client.sendNow(job.id);
  await client.sendAll({ type: 'post' });
  await client.ignore('c1');
  const byPath = (p) => fake.requests.find((r) => r.path === p);
  assert.deepEqual(byPath('/api/candidates').query, { for: 'replies', group: 'g', limit: '20' });
  assert.deepEqual(byPath('/api/jobs').body, { text: 'hello', mediaUrls: ['u'], mode: 'external', group: null });
  const queues = fake.requests.filter((r) => r.path.endsWith('/queue'));
  assert.deepEqual(queues[0].body, { scheduledFor: '2026-10-05T10:00:00.000Z' });
  assert.deepEqual(queues[1].body, {}, 'no scheduledFor => dashboard picks the best-hour slot');
  assert.deepEqual(byPath('/api/jobs/send-all').body, { type: 'post' });
  await fake.close();
});

test('uploadImage posts a dataUrl to /api/media', async () => {
  const { fake, client } = await setup();
  const out = await client.uploadMedia('data:image/png;base64,iVBORw0KGgo=');
  assert.match(out.url, /generated/);
  await fake.close();
});
