'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startFake, EMAIL, PASSWORD } = require('./fake-dashboard');
const { DashboardClient } = require('../../src/client');
const { createStore } = require('../../src/store');
const { createCore } = require('../../src/core');
const { createCache } = require('../../src/cache');

const FAKE_CLAUDE = path.join(__dirname, 'fake-claude.js');
const NOW = new Date(2026, 9, 1, 10, 0); // 2026-10-01 10:00 local
const hoursAgo = (h) => new Date(NOW.getTime() - h * 3600e3).toISOString();

// 1x1 transparent PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

// opts.cache: cache settings (omitted = cache off, as before); clock.now moves time for TTL tests
async function setup(seed = {}, extraEnv = {}, opts = {}) {
  const fake = await startFake(seed);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xmcp-core-'));
  const imgPath = path.join(dir, 'shot.png');
  fs.writeFileSync(imgPath, PNG);
  const client = new DashboardClient({ url: fake.url, email: EMAIL, password: PASSWORD });
  const store = createStore(path.join(dir, 'data'));
  store.upsertProject({ name: 'acme', brief: 'Reddit lead generation for small SaaS founders.', launchStatus: 'pre-launch' });
  store.upsertProject({ name: 'Widgets', brief: 'A widget shop.', launchStatus: 'pre-launch' });
  store.upsertProject({ name: 'x-mcp', brief: 'An MCP server for X.', launchStatus: 'pre-launch' });
  const env = { X_MCP_CLAUDE_BIN: FAKE_CLAUDE, ...extraEnv };
  const clock = { now: NOW };
  const cacheFile = path.join(dir, 'cache.json');
  const cacheOpts = opts.cache || seed.cache; // the cache settings may come with the seed or as opts
  const cache = createCache({ file: cacheFile, enabled: !!cacheOpts, now: () => clock.now, ...(cacheOpts || {}) });
  const core = createCore({ client, store, cache, env: { X_MCP_DISCOVER_WAIT_MS: '0', ...env }, now: () => clock.now });
  return { fake, client, store, core, cache, cacheFile, clock, dir, imgPath, env, NOW, close: () => fake.close() };
}

const cand = (id, o = {}) => ({
  id, source: 'community', group: 'buildinpublic', status: 'new', author: `@user${id}`, text: `post ${id}`,
  tweetUrl: `https://x.com/user${id}/status/${id}`, metrics: { likes: 1, replies: 0, reposts: 0, postedAt: hoursAgo(2) }, ...o,
});

module.exports = { setup, cand, hoursAgo, NOW, PNG, FAKE_CLAUDE };
