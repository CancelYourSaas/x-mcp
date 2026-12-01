'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { WebSocket } = require('ws');
const { createExtensionBridge } = require('../src/bridge');

function waitFor(read, ms = 2000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      const value = read();
      if (value) return resolve(value);
      if (Date.now() - start > ms) return reject(new Error('timed out'));
      setTimeout(tick, 10);
    };
    tick();
  });
}

test('extension bridge delivers an action and returns the result', async () => {
  const bridge = await createExtensionBridge({ port: 0 });
  const port = bridge.port;
  assert.equal(bridge.connected(), false);

  const socket = new WebSocket(`ws://127.0.0.1:${port}`);
  const messages = [];
  socket.on('message', (raw) => messages.push(JSON.parse(String(raw))));
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  const welcome = await waitFor(() => messages.find((m) => m.id === 'welcome'));
  assert.equal(welcome.paired, true);
  assert.equal(await bridge.connected(), true);

  socket.on('message', (raw) => {
    const msg = JSON.parse(String(raw));
    if (msg.type !== 'ping') return;
    socket.send(JSON.stringify({ id: msg.id, status: 'done', result: { pong: true } }));
  });

  const result = await bridge.dispatch({ type: 'ping' });
  assert.deepEqual(result, { pong: true });
  socket.close();
  bridge.close();
});

test('a second x-mcp on a taken port shares the running bridge instead of crashing', async () => {
  const first = await createExtensionBridge({ port: 0 });
  const second = await createExtensionBridge({ port: first.port });
  assert.equal(second.remote, true);
  assert.equal(await second.connected(), false);
  first.close();
});

test('web pages (any Origin but the extension) cannot dispatch or connect', async () => {
  const { WebSocket } = require('ws');
  const bridge = await require('../src/bridge').createExtensionBridge({ port: 0 });
  const base = `http://127.0.0.1:${bridge.port}`;
  const res = await fetch(`${base}/dispatch`, { method: 'POST', headers: { origin: 'https://evil.example' }, body: JSON.stringify({ instruction: { type: 'post', text: 'hi' } }) });
  assert.equal(res.status, 403);
  const closed = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}`, { origin: 'https://evil.example' });
    ws.on('error', () => resolve(true));
    ws.on('close', () => resolve(true));
    ws.on('open', () => setTimeout(() => resolve(ws.readyState !== WebSocket.OPEN), 200));
  });
  assert.ok(closed);
  assert.equal(bridge.connected(), false);
  const ok = new WebSocket(`ws://127.0.0.1:${bridge.port}`, { origin: 'chrome-extension://abc' });
  await new Promise((r) => ok.on('open', r));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(bridge.connected(), true);
  ok.close();
  bridge.close();
});
