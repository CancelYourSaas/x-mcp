'use strict';

const fs = require('fs');
const http = require('http');
const { WebSocketServer, WebSocket } = require('ws');

const DEFAULT_PORT = 3961;
// The folder Chrome must "Load unpacked". Under WSL, Windows Chrome needs the \\wsl.localhost\<distro>\... form (wslpath -w).
const EXT_DIR = require('path').join(__dirname, '..', 'extension');
let EXT_PATH = EXT_DIR;
try { EXT_PATH = require('child_process').execFileSync('wslpath', ['-w', EXT_DIR], { encoding: 'utf8' }).trim(); } catch { /* not WSL */ }
let helped = false;
// The first time per process, on WSL: open chrome://extensions in Windows Chrome and copy the folder path to the clipboard.
// ponytail: WSL only; on native Mac/Linux you get the message alone. Chrome allows no automatic install (except the Web Store).
// help:false = just the message (status reads must not touch the clipboard or open windows).
function notConnected({ help = true } = {}) {
  const steps = `turn on Developer mode, click Load unpacked, paste the folder path ${EXT_PATH} and stay logged in on x.com.`;
  if (help && !helped && EXT_PATH !== EXT_DIR && !process.env.NODE_TEST_CONTEXT) {
    helped = true;
    try {
      const { execFileSync } = require('child_process');
      const opts = { cwd: '/mnt/c', timeout: 5000, stdio: ['pipe', 'ignore', 'ignore'] };
      execFileSync('clip.exe', { ...opts, input: EXT_PATH });
      execFileSync('cmd.exe', ['/c', 'start', '', 'chrome', 'chrome://extensions'], opts);
      return `x-mcp extension is not connected. I opened chrome://extensions in Chrome and copied the folder path to your clipboard: ${steps}`;
    } catch { /* fall through to the plain steps */ }
  }
  return `x-mcp extension is not connected. In Chrome go to chrome://extensions, ${steps}`;
}

// The extension's id, fixed by the public "key" in its manifest: Chrome's id is the first 32 hex digits of
// sha256(key), written with the letters a-p.
function extensionIdFromKey(key) {
  const hex = require('crypto').createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}
const EXTENSION_ID = extensionIdFromKey(JSON.parse(require('fs').readFileSync(require('path').join(EXT_DIR, 'manifest.json'), 'utf8')).key);
const EXTENSION_ORIGIN = `chrome-extension://${EXTENSION_ID}`;

// Web pages and other extensions in your browser can reach 127.0.0.1 too, and the browser stamps their
// Origin; they cannot forge it. Only this extension and local processes (no Origin, e.g. a second x-mcp)
// may talk to the bridge.
function trustedOrigin(origin) {
  return !origin || origin === EXTENSION_ORIGIN;
}

// Said when an extension with another id knocked: an x-mcp copy loaded before the id was pinned.
function rejectedHint(r) {
  if (!r) return '';
  const id = String(r.origin).replace('chrome-extension://', '');
  return ` An extension with id ${id} tried to connect, but only x-mcp's own extension (id ${EXTENSION_ID}) is allowed. If that is an older x-mcp copy: in chrome://extensions remove it, then Load unpacked ${EXT_PATH} again.`;
}

function isLocal(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function remoteBridge(port) {
  const base = `http://127.0.0.1:${port}`;
  return {
    port,
    remote: true,
    connected: async () => {
      try {
        const res = await fetch(`${base}/health`);
        if (!res.ok) return false;
        const data = await res.json();
        return !!data.connected;
      } catch { return false; } // the owning process is gone
    },
    rejected: async () => {
      const res = await fetch(`${base}/health`).catch(() => null);
      return res?.ok ? (await res.json()).rejected || null : null;
    },
    dispatch: async (instruction, timeoutMs = 90000) => {
      const res = await fetch(`${base}/dispatch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ instruction, timeoutMs }),
        signal: AbortSignal.timeout(timeoutMs + 5000),
      }).catch((err) => {
        // Connection refused: the owner is gone and nothing was sent. Any other failure may be mid-send: leave it unmarked.
        if (err.cause?.code === 'ECONNREFUSED') throw Object.assign(new Error(notConnected()), { notSent: true });
        throw err;
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw Object.assign(new Error(data.error || `extension bridge HTTP ${res.status}`), { result: data.result || null, notSent: !!data.notSent });
      return data.result || {};
    },
    close() {},
  };
}

// Errors the extension writes itself; anchored, so post or composer text quoted in an error cannot trip it.
const CHALLENGE = /^(BOT CHALLENGE|Unusual activity warning detected|X said: .*(unusual activity|captcha|verify your identity|account.{0,20}locked))/is;

// Bot challenge: everything stops until the owner has looked at X and deleted the STOP file. It wraps the bridge's
// one dispatch, so direct tool calls and other processes (POST /dispatch) are stopped too.
function stopOnChallenge(dispatch, stopFile) {
  return async (instruction, timeoutMs) => {
    if (instruction.type === 'reload_extension') return dispatch(instruction, timeoutMs);
    if (fs.existsSync(stopFile)) throw Object.assign(new Error(`STOPPED: X showed a bot challenge. Check x.com by hand, then delete ${stopFile}. (${fs.readFileSync(stopFile, 'utf8').trim()})`), { notSent: true });
    const halt = (why) => {
      fs.mkdirSync(require('path').dirname(stopFile), { recursive: true });
      fs.writeFileSync(stopFile, `${new Date().toISOString()} ${instruction.type}: ${String(why).slice(0, 300)}\n`);
    };
    let r;
    try {
      r = await dispatch(instruction, timeoutMs);
    } catch (e) {
      if (CHALLENGE.test(e.message)) halt(e.message);
      throw e;
    }
    if (r?.blocked || CHALLENGE.test(r?.error || '')) halt(r.error || 'blocked');
    return r;
  };
}

function createExtensionBridge({ stopFile = require('path').join(require('./config').loadConfig().dataDir, 'STOP'), port = Number(process.env.X_MCP_EXT_PORT) || DEFAULT_PORT, host = '127.0.0.1', onAccount = () => {}, onProfile = () => {}, retryMs = 5000 } = {}) {
  const sockets = new Set();
  const pending = new Map();
  let rejected = null; // last extension origin turned away, so status can say why nothing connects

  function liveSocket() {
    return [...sockets].find((s) => s.readyState === WebSocket.OPEN) || null;
  }

  function connected() {
    return !!liveSocket();
  }

  function sendToExtension(instruction, timeoutMs = 90000) {
    const socket = liveSocket();
    if (!socket) return Promise.reject(Object.assign(new Error(notConnected() + rejectedHint(rejected)), { notSent: true }));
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
        // result says whether a Post click may have gone out (attemptedClick), so callers never resend blindly
        if (msg.status === 'error') reject(Object.assign(new Error(msg.error || 'extension error'), { result: msg.result || null }));
        else resolve(msg.result || {});
      });
      socket.send(JSON.stringify({ ...instruction, id, approved: true }));
    });
  }

  const dispatch = stopOnChallenge(sendToExtension, stopFile);

  const server = http.createServer((req, res) => {
    const remote = req.socket.remoteAddress || '';
    const send = (code, data) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (!isLocal(remote)) return send(403, { error: 'local only' });
    if (!trustedOrigin(req.headers.origin)) return send(403, { error: 'origin not allowed' });
    if (req.method === 'GET' && req.url === '/health') return send(200, { ok: true, connected: connected(), rejected });
    if (req.method === 'POST' && req.url === '/dispatch') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', async () => {
        try {
          const body = raw ? JSON.parse(raw) : {};
          const result = await dispatch(body.instruction || {}, body.timeoutMs);
          send(200, { ok: true, result });
        } catch (err) {
          send(502, { error: err.message || String(err), result: err.result || null, notSent: !!err.notSent });
        }
      });
      return;
    }
    send(404, { error: 'not found' });
  });

  // Rejected upgrades never become sockets. The Origin is stamped by the browser; remember another extension's so status can say why.
  const verifyClient = ({ req }) => {
    if (isLocal(req.socket.remoteAddress || '') && trustedOrigin(req.headers.origin)) return true;
    const origin = String(req.headers.origin || '');
    if (origin.startsWith('chrome-extension://')) rejected = { origin, at: new Date().toISOString() };
    return false;
  };
  const wss = new WebSocketServer({ server, verifyClient });
  wss.on('error', () => {}); // ws re-emits the server's listen error; server.once('error') below handles it (EADDRINUSE: share the running bridge)
  wss.on('connection', (socket) => {
    socket.on('error', () => socket.terminate()); // a malformed frame must not crash the process; ws has already closed it
    sockets.add(socket);
    socket.send(JSON.stringify({ id: 'welcome', paired: true }));
    socket.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      // The extension names the logged-in X user id on connect and when you switch accounts.
      if ((msg.type === 'hello' || msg.type === 'account') && msg.xUserId) {
        try { onAccount(String(msg.xUserId)); } catch (err) { console.error(`x-mcp account switch failed: ${err.message}`); }
      }
      // The extension reads your handle off x.com and pushes it; remember it so x_status and own-profile reads need no extra scrape.
      if (msg.type === 'profile_update' && msg.profile?.handle) {
        try { onProfile(String(msg.profile.handle)); } catch (err) { console.error(`x-mcp profile update failed: ${err.message}`); }
      }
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
    const bridge = { port, connected, dispatch, remote: false, rejected: () => rejected };
    bridge.close = () => {
      for (const wait of pending.values()) wait({ status: 'error', error: 'bridge closed' });
      pending.clear();
      wss.close();
      server.close();
    };
    let remote = null;
    let retry = null;
    server.on('error', (err) => {
      if (err.code !== 'EADDRINUSE') {
        if (!remote) return reject(err);
        return console.error(`x-mcp bridge: ${err.message}`); // stdout is the MCP channel
      }
      if (remote) return;
      // Another process owns the port: share its bridge, and take over (onOwner) if it goes away.
      remote = remoteBridge(port);
      remote.close = () => clearInterval(retry);
      retry = setInterval(() => server.listen(port, host), retryMs);
      retry.unref();
      resolve(remote);
    });
    server.on('listening', () => {
      clearInterval(retry);
      bridge.port = server.address().port;
      if (!remote) return resolve(bridge);
      Object.assign(remote, bridge, { remote: false });
      remote.onOwner?.();
    });
    server.listen(port, host);
  });
}

module.exports = { stopOnChallenge, createExtensionBridge, DEFAULT_PORT, EXT_DIR, EXT_PATH, EXTENSION_ID, extensionIdFromKey, notConnected, rejectedHint };
