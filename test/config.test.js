'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseEnvFile, loadConfig } = require('../src/config');

test('parseEnvFile handles comments, quotes and blanks', () => {
  const out = parseEnvFile('# c\nA=1\n\nB="two words"\nC=\'x\'\nexport D=4\nE=a=b\n');
  assert.deepEqual(out, { A: '1', B: 'two words', C: 'x', D: '4', E: 'a=b' });
});

test('loadConfig reads .env, real env wins, defaults apply', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xmcp-cfg-'));
  fs.writeFileSync(path.join(dir, '.env'), 'X_MCP_DASHBOARD_EMAIL=file@example.com\nX_MCP_DASHBOARD_PASSWORD=secret\n');
  const c = loadConfig({ root: dir, home: path.join(dir, 'home'), env: { X_MCP_DASHBOARD_EMAIL: 'env@example.com' } });
  assert.equal(c.email, 'env@example.com');
  assert.equal(c.password, 'secret');
  assert.equal(c.url, 'http://127.0.0.1:3920');
  assert.equal(c.port, 3960);
  assert.equal(c.dataDir, path.join(dir, 'home', '.x-mcp'));
});

test('data dir: X_MCP_DATA_DIR, else ~/.x-mcp, never inside the package; <data dir>/.env is read too', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xmcp-cfg-'));
  const home = path.join(dir, 'home');
  assert.equal(loadConfig({ root: dir, home, env: {} }).dataDir, path.join(home, '.x-mcp'));
  assert.equal(loadConfig({ root: dir, home, env: {} }).cache.file, path.join(home, '.x-mcp', 'cache.json'));
  const custom = path.join(dir, 'custom');
  assert.equal(loadConfig({ root: dir, home, env: { X_MCP_DATA_DIR: custom } }).dataDir, custom);
  fs.mkdirSync(custom);
  fs.writeFileSync(path.join(custom, '.env'), 'X_MCP_MODEL=haiku\nX_MCP_PORT=4001\n');
  fs.writeFileSync(path.join(dir, '.env'), 'X_MCP_PORT=4002\n');
  const c = loadConfig({ root: dir, home, env: { X_MCP_DATA_DIR: custom } });
  assert.equal(c.env.X_MCP_MODEL, 'haiku');
  assert.equal(c.port, 4002, 'the .env next to the package wins over the data dir one');
});

test('web port must be a port number', () => {
  assert.throws(() => loadConfig({ root: os.tmpdir(), env: { X_MCP_PORT: 'abc' } }), /X_MCP_PORT/);
});
