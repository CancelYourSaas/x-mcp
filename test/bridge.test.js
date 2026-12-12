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

test('only x-mcp\'s own extension (pinned id) may connect; web pages and other extensions are refused', async () => {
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
  // another extension: refused, and remembered so x_status can explain it
  const other = new WebSocket(`ws://127.0.0.1:${bridge.port}`, { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' });
  await new Promise((r) => { other.on('close', r); other.on('error', r); });
  assert.equal(bridge.connected(), false);
  assert.equal(bridge.rejected().origin, 'chrome-extension://abcdefghijklmnopabcdefghijklmnop');
  assert.match(require('../src/bridge').rejectedHint(bridge.rejected()), /Load unpacked/);
  await assert.rejects(bridge.dispatch({ type: 'post', text: 'hi' }), (err) => err.notSent && /only x-mcp's own extension/.test(err.message));
  const { EXTENSION_ID, extensionIdFromKey } = require('../src/bridge');
  assert.equal(EXTENSION_ID, extensionIdFromKey(require('../extension/manifest.json').key));
  assert.match(EXTENSION_ID, /^[a-p]{32}$/);
  const ok = new WebSocket(`ws://127.0.0.1:${bridge.port}`, { origin: `chrome-extension://${EXTENSION_ID}` });
  await new Promise((r) => ok.on('open', r));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(bridge.connected(), true);
  ok.close();
  bridge.close();
});

test('when the owning process is gone, a remote bridge says not connected and dispatch fails as not sent', async () => {
  const first = await createExtensionBridge({ port: 0 });
  const second = await createExtensionBridge({ port: first.port, retryMs: 60000 });
  first.close();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(await second.connected(), false);
  await assert.rejects(second.dispatch({ type: 'post', text: 'hi' }), (err) => err.notSent === true);
  second.close();
});

test('a remote bridge takes over the port when the owner goes away and then calls onOwner', async () => {
  const first = await createExtensionBridge({ port: 0 });
  const second = await createExtensionBridge({ port: first.port, retryMs: 20 });
  assert.equal(second.remote, true);
  let owned = false;
  second.onOwner = () => { owned = true; };
  first.close();
  await waitFor(() => owned);
  assert.equal(second.remote, false);
  const socket = new WebSocket(`ws://127.0.0.1:${first.port}`);
  await new Promise((r) => socket.once('open', r));
  await waitFor(() => second.connected());
  socket.close();
  second.close();
});

test('a malformed websocket frame does not crash the bridge, and a refused origin is never upgraded', async () => {
  const bridge = await createExtensionBridge({ port: 0 });
  const { EXTENSION_ID } = require('../src/bridge');
  const ok = new WebSocket(`ws://127.0.0.1:${bridge.port}`, { origin: `chrome-extension://${EXTENSION_ID}` });
  await new Promise((r) => ok.once('open', r));
  const closed = new Promise((r) => ok.once('close', r));
  // masked text frame holding one invalid UTF-8 byte (0xff)
  const mask = [1, 2, 3, 4];
  ok._socket.write(Buffer.from([0x81, 0x81, ...mask, 0xff ^ mask[0]]));
  await closed;
  const bad = new WebSocket(`ws://127.0.0.1:${bridge.port}`, { origin: 'https://evil.example' });
  const err = await new Promise((r) => { bad.once('error', r); bad.once('open', () => r(null)); });
  assert.match(err.message, /401/);
  bridge.close();
});
