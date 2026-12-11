'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCache } = require('../src/cache');
const { loadConfig } = require('../src/config');

const DAY = 86400e3;
const mk = (o = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xmcp-cache-'));
  const clock = { now: new Date('2026-10-01T10:00:00Z') };
  const file = path.join(dir, 'cache.json');
  return { dir, file, clock, cache: createCache({ file, now: () => clock.now, ...o }) };
};
const item = (id, o = {}) => ({ url: `https://x.com/u/status/${id}`, author: '@u', text: `post ${id}`, metrics: { likes: 1 }, ...o });

test('save dedupes by status id: latest text/metrics win, firstSeen kept, targets accumulate', () => {
  const { cache, clock } = mk();
  cache.save('c1', { label: 'One', items: [item('1', { text: 'old', metrics: { likes: 1 } })] });
  clock.now = new Date('2026-10-01T11:00:00Z');
  cache.save('c2', { label: 'Two', items: [item('1', { text: 'new', metrics: { likes: 9 } }), item('2')] });
  const p = cache.posts().find((x) => x.id === '1');
  assert.equal(p.text, 'new');
  assert.equal(p.metrics.likes, 9);
  assert.equal(p.firstSeen, '2026-10-01T10:00:00.000Z');
  assert.equal(p.lastSeen, '2026-10-01T11:00:00.000Z');
  assert.deepEqual(p.targets.sort(), ['c1', 'c2']);
  assert.equal(cache.posts().length, 2);
  assert.deepEqual(cache.posts('c2').map((x) => x.id).sort(), ['1', '2']);
  assert.deepEqual(cache.posts('c1').map((x) => x.id), ['1']);
});

test('fresh() returns a snapshot only while younger than the TTL', () => {
  const { cache, clock } = mk({ ttlMinutes: 15 });
  assert.equal(cache.fresh('c1'), null);
  cache.save('c1', { label: 'One', items: [item('1')], scrapedAt: '2026-10-01T09:59:00Z' });
  clock.now = new Date('2026-10-01T10:14:00Z');
  assert.equal(cache.fresh('c1').scrapedAt, '2026-10-01T09:59:00Z');
  assert.deepEqual(cache.fresh('c1').ids, ['1']);
  clock.now = new Date('2026-10-01T10:16:00Z');
  assert.equal(cache.fresh('c1'), null);
});

test('writes are atomic (temp file + rename) and reloadable', () => {
  const { cache, file, dir } = mk();
  cache.save('c1', { label: 'One', items: [item('1')] });
  assert.deepEqual(fs.readdirSync(dir), ['cache.json']);
  JSON.parse(fs.readFileSync(file, 'utf8'));
  const again = createCache({ file });
  assert.equal(again.posts().length, 1);
});

test('prune: older than max age by lastSeen first, then oldest-first down to max posts', () => {
  const { cache, clock } = mk({ maxPosts: 3, maxAgeDays: 30 });
  cache.save('c1', { label: 'One', items: [item('1')] });
  clock.now = new Date(clock.now.getTime() + 31 * DAY);
  cache.save('c1', { label: 'One', items: [item('2')] });
  assert.deepEqual(cache.posts().map((p) => p.id), ['2'], 'post 1 expired');
  for (const [i, id] of ['3', '4', '5'].entries()) {
    clock.now = new Date(clock.now.getTime() + (i + 1) * 3600e3);
    cache.save('c1', { label: 'One', items: [item(id)] });
  }
  assert.deepEqual(cache.posts().map((p) => p.id).sort(), ['3', '4', '5'], 'oldest evicted at the cap');
  assert.deepEqual(cache.fresh('c1').ids.sort(), ['5'], 'snapshot ids only point at items just saved');
});

test('stats and clear (by target or all) with preview counts', () => {
  const { cache, clock } = mk();
  cache.save('c1', { label: 'One', items: [item('1'), item('2')] });
  cache.save('c2', { label: 'Two', items: [item('2'), item('3')] });
  clock.now = new Date('2026-10-01T10:30:00Z');
  const s = cache.stats();
  assert.equal(s.posts, 3);
  assert.deepEqual(s.targets.map((t) => [t.key, t.label, t.posts, t.ageMinutes]), [['c1', 'One', 2, 30], ['c2', 'Two', 2, 30]]);
  assert.ok(s.fileBytes > 0);
  assert.deepEqual(cache.clearPreview('c1'), { targets: 1, posts: 1 }, 'post 2 also belongs to c2 so it stays');
  assert.deepEqual(cache.clear('c1'), { targets: 1, posts: 1 });
  assert.deepEqual(cache.posts().map((p) => p.id).sort(), ['2', '3']);
  assert.deepEqual(cache.clear(), { targets: 1, posts: 2 });
  assert.equal(cache.posts().length, 0);
});

test('disabled cache is a no-op and writes no file', () => {
  const { cache, file } = mk({ enabled: false });
  cache.save('c1', { label: 'One', items: [item('1')] });
  assert.equal(cache.fresh('c1'), null);
  assert.deepEqual(cache.posts(), []);
  assert.equal(fs.existsSync(file), false);
  assert.equal(cache.stats().enabled, false);
});

test('a corrupt cache file is an error that names the file', () => {
  const { file } = mk();
  fs.writeFileSync(file, '{nope');
  assert.throws(() => createCache({ file }).posts(), /cache\.json.*not valid JSON/);
});

test('config: cache settings, defaults and validation', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xmcp-cfg-'));
  const home = path.join(root, 'home');
  const d = loadConfig({ root, home, env: {} }).cache;
  assert.deepEqual({ ...d, file: path.relative(home, d.file) }, { enabled: true, ttlMinutes: 1440, maxPosts: 5000, maxAgeDays: 30, file: path.join('.x-mcp', 'cache.json') });
  const c = loadConfig({ root, env: { X_MCP_CACHE: 'off', X_MCP_CACHE_TTL_MINUTES: '5', X_MCP_CACHE_MAX_POSTS: '10', X_MCP_CACHE_MAX_AGE_DAYS: '2', X_MCP_CACHE_FILE: 'c.json' } }).cache;
  assert.deepEqual({ ...c, file: path.basename(c.file) }, { enabled: false, ttlMinutes: 5, maxPosts: 10, maxAgeDays: 2, file: 'c.json' });
  assert.throws(() => loadConfig({ root, env: { X_MCP_CACHE: 'maybe' } }), /X_MCP_CACHE/);
  assert.throws(() => loadConfig({ root, env: { X_MCP_CACHE_TTL_MINUTES: '-1' } }), /X_MCP_CACHE_TTL_MINUTES/);
});
