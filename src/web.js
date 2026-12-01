#!/usr/bin/env node
'use strict';

// Local web page: static HTML plus a small JSON API over the same core as the MCP server.
const http = require('http');
const fs = require('fs');
const path = require('path');

const MAX_BODY = 10 * 1024 * 1024;
const PAGE = path.join(__dirname, 'public', 'index.html');

function readBody(req) {
  return new Promise((resolve) => {
    let size = 0;
    let raw = '';
    let tooBig = false;
    req.setEncoding('utf8');
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { tooBig = true; return; } // keep draining so the client gets a clean 413
      raw += c;
    });
    req.on('end', () => {
      if (tooBig) return resolve({ tooBig: true });
      try { resolve({ body: raw ? JSON.parse(raw) : {} }); } catch { resolve({ invalid: true }); }
    });
  });
}

function createWebServer(core) {
  const routes = {
    'GET /api/health': () => ({ ok: true }),
    'GET /api/projects': () => core.projects(),
    'PUT /api/projects': ({ body }) => core.upsertProject(body),
    'GET /api/calendar': ({ q }) => core.calendar({ from: q.get('from'), to: q.get('to') }),
    'GET /api/queue': () => core.queue(),
    'GET /api/stats': ({ q }) => core.stats({ days: Number(q.get('days')) || 30 }),
    'POST /api/generate': ({ body }) => core.generateBatch({ project: body.project, days: Number(body.days), perDay: Number(body.perDay) || 1, startDate: body.startDate || undefined }),
    'POST /api/schedule': ({ body }) => core.schedulePosts({ posts: body.posts, confirm: body.confirm === true, longForm: body.longForm === true }),
    'POST /api/reschedule': ({ body }) => core.reschedule({ jobId: body.jobId, at: body.at }),
    'POST /api/unschedule': ({ body }) => core.removeFromQueue({ jobId: body.jobId }),
  };

  return http.createServer(async (req, res) => {
    const send = (code, data, type = 'application/json') => {
      res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      res.end(type === 'application/json' ? JSON.stringify(data) : data);
    };
    try {
      const port = req.socket.localPort;
      const host = String(req.headers.host || '');
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(403, { error: 'forbidden host' });
      const url = new URL(req.url, `http://${host}`);

      if (req.method === 'GET' && url.pathname === '/') return send(200, fs.readFileSync(PAGE, 'utf8'), 'text/html; charset=utf-8');

      const key = `${req.method} ${url.pathname}`;
      const handler = routes[key];
      if (!handler) return send(404, { error: 'not found' });

      let body = {};
      if (req.method !== 'GET') {
        const origin = req.headers.origin;
        if (origin && origin !== `http://${host}`) return send(403, { error: 'cross-origin request refused' });
        if (!String(req.headers['content-type'] || '').startsWith('application/json')) return send(415, { error: 'content-type must be application/json' });
        const r = await readBody(req);
        if (r.tooBig) return send(413, { error: 'request body too large (max 10 MB)' });
        if (r.invalid) return send(400, { error: 'invalid JSON' });
        body = r.body;
      }
      try {
        return send(200, await handler({ body, q: url.searchParams }));
      } catch (err) {
        return send(err.status ? 502 : 400, { error: err.message || String(err) });
      }
    } catch (err) {
      return send(500, { error: err.message || String(err) });
    }
  });
}

async function startWeb({ core, port }) {
  if (port >= 3920 && port <= 3951) throw new Error('web port must not be in 3920-3951');
  const server = createWebServer(core);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  return server;
}

module.exports = { createWebServer, startWeb };

if (require.main === module) {
  (async () => {
    const { loadConfig } = require('./config');
    const { createCore } = require('./core');
    const { createExtensionBridge } = require('./bridge');
    const cfg = loadConfig();
    const accounts = require('./accounts').createAccounts(cfg);
    const extension = await createExtensionBridge({ onAccount: accounts.setCurrent }).catch((err) => {
      console.error(`x-mcp extension bridge did not start: ${err.message}`);
      return null;
    });
    const core = createCore({ client: require('./local').createBackend(cfg, { accounts, extension }), store: accounts.store, cache: accounts.cache, extension, env: cfg.env });
    await startWeb({ core, port: cfg.port });
    console.log(`x-mcp web UI: http://127.0.0.1:${cfg.port}  (backend: ${cfg.backend})`);
  })().catch((err) => { console.error(err.message); process.exit(1); });
}
