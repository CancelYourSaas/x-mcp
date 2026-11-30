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
  fs.writeFileSync(path.join(dir, '.env'), 'XGORITHM_EMAIL=file@example.com\nXGORITHM_PASSWORD=secret\n');
  const c = loadConfig({ root: dir, env: { XGORITHM_EMAIL: 'env@example.com' } });
  assert.equal(c.email, 'env@example.com');
  assert.equal(c.password, 'secret');
  assert.equal(c.url, 'http://127.0.0.1:3920');
  assert.equal(c.port, 3960);
  assert.equal(c.dataDir, path.join(dir, 'data'));
});

test('web port must stay out of 3920-3951', () => {
  for (const port of ['3920', '3935', '3951']) assert.throws(() => loadConfig({ root: os.tmpdir(), env: { X_MCP_PORT: port } }), /3920-3951/);
  assert.equal(loadConfig({ root: os.tmpdir(), env: { X_MCP_PORT: '3952' } }).port, 3952);
  assert.throws(() => loadConfig({ root: os.tmpdir(), env: { X_MCP_PORT: 'abc' } }), /X_MCP_PORT/);
});
