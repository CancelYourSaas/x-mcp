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
