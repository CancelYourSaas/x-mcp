'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStore } = require('../src/store');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'xmcp-store-'));

test('a first load starts with no projects', () => {
  const dir = tmp();
  const store = createStore(dir);
  assert.deepEqual(store.projects(), []);
  assert.ok(fs.existsSync(path.join(dir, 'store.json')));
});

test('upsert is case-insensitive on name and persists', () => {
  const dir = tmp();
  const store = createStore(dir);
  store.upsertProject({ name: 'acme', brief: 'old brief', launchStatus: 'pre-launch' });
  store.upsertProject({ name: 'ACME', brief: 'new brief', launchStatus: 'beta' });
  const again = createStore(dir);
  const p = again.getProject('acme');
  assert.equal(p.brief, 'new brief');
  assert.equal(p.launchStatus, 'beta');
  assert.equal(p.name, 'acme', 'keeps the original name casing');
  assert.equal(again.projects().length, 1);
});

test('upsert creates new projects and requires a name', () => {
  const store = createStore(tmp());
  store.upsertProject({ name: 'Foo', brief: 'b', url: 'https://foo.dev', waitlistUrl: 'https://foo.dev/w' });
  assert.equal(store.getProject('foo').url, 'https://foo.dev');
  assert.throws(() => store.upsertProject({ brief: 'x' }), /name/);
});

test('job to project tags persist', () => {
  const dir = tmp();
  const store = createStore(dir);
  store.tagJob('job-1', 'x-mcp');
  assert.equal(createStore(dir).projectOf('job-1'), 'x-mcp');
  assert.equal(store.projectOf('nope'), null);
});

test('corrupt store file is not silently overwritten', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'store.json'), '{not json');
  assert.throws(() => createStore(dir), /store\.json/);
});
