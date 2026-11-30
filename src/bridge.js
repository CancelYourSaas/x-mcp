'use strict';

const http = require('http');
const { WebSocketServer, WebSocket } = require('ws');

const DEFAULT_PORT = 3961;

function isLocal(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function remoteBridge(port) {
  const base = `http://127.0.0.1:${port}`;
  return {
    port,
    remote: true,
    connected: async () => {
      const res = await fetch(`${base}/health`);
      if (!res.ok) return false;
      const data = await res.json();
      return !!data.connected;
    },
    dispatch: async (instruction, timeoutMs = 90000) => {
      const res = await fetch(`${base}/dispatch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ instruction, timeoutMs }),
        signal: AbortSignal.timeout(timeoutMs + 5000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `extension bridge HTTP ${res.status}`);
      return data.result || {};
    },
    close() {},
  };
}

function createExtensionBridge({ port = Number(process.env.X_MCP_EXT_PORT) || DEFAULT_PORT, host = '127.0.0.1' } = {}) {
  const sockets = new Set();
  const pending = new Map();

  function liveSocket() {
    return [...sockets].find((s) => s.readyState === WebSocket.OPEN) || null;
  }

  function connected() {
    return !!liveSocket();
  }

  function dispatch(instruction, timeoutMs = 90000) {
    const socket = liveSocket();
    if (!socket) return Promise.reject(new Error('x-mcp extension is not connected. Load the extension/ folder in Chrome.'));
    const id = instruction.id || `x-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    if (instruction.type === 'reload_extension') {
      socket.send(JSON.stringify({ ...instruction, id, type: 'reload_extension' }));
      return Promise.resolve({ status: 'reloading' });
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`extension timed out on ${instruction.type || 'action'}`));
      }, timeoutMs);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        if (msg.status === 'error') reject(new Error(msg.error || 'extension error'));
        else resolve(msg.result || {});
      });
      socket.send(JSON.stringify({ ...instruction, id, approved: true }));
    });
  }

  const server = http.createServer((req, res) => {
    const remote = req.socket.remoteAddress || '';
    const send = (code, data) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (!isLocal(remote)) return send(403, { error: 'local only' });
    if (req.method === 'GET' && req.url === '/health') return send(200, { ok: true, connected: connected() });
    if (req.method === 'POST' && req.url === '/dispatch') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', async () => {
        try {
          const body = raw ? JSON.parse(raw) : {};
          const result = await dispatch(body.instruction || {}, body.timeoutMs);
          send(200, { ok: true, result });
        } catch (err) {
          send(502, { error: err.message || String(err) });
        }
      });
      return;
    }
    send(404, { error: 'not found' });
  });

  const wss = new WebSocketServer({ server });
  wss.on('connection', (socket, req) => {
    if (!isLocal(req.socket.remoteAddress || '')) {
      socket.close();
      return;
    }
    sockets.add(socket);
    socket.send(JSON.stringify({ id: 'welcome', paired: true }));
    socket.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      const wait = msg.id && pending.get(msg.id);
      if (!wait) return;
      if (msg.status === 'ack') return;
      if (msg.status === 'done' || msg.status === 'error') {
        pending.delete(msg.id);
        wait(msg);
      }
    });
    socket.on('close', () => sockets.delete(socket));
  });

  return new Promise((resolve, reject) => {
    const bridge = { port, connected, dispatch, remote: false };
    bridge.close = () => {
      for (const wait of pending.values()) wait({ status: 'error', error: 'bridge closed' });
      pending.clear();
      wss.close();
      server.close();
    };
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE') resolve(remoteBridge(port));
      else reject(err);
    });
    server.listen(port, host, () => {
      bridge.port = server.address().port;
      resolve(bridge);
    });
  });
}

module.exports = { createExtensionBridge, DEFAULT_PORT };
