'use strict';

// In-memory stand-in for the dashboard API. Records every request so tests can prove
// what was (and was not) called. Never talks to the real server.
const http = require('http');
const { randomUUID } = require('crypto');

const EMAIL = 'owner@example.com';
const PASSWORD = 'pw-for-tests';

async function startFake(seed = {}) {
  const state = {
    token: 'tok-1',
    jobs: seed.jobs || [],
    candidates: seed.candidates || [],
    voice: seed.voice === undefined ? { profile: { handle: '@owner' } } : seed.voice,
    stats: seed.stats || { day: '2026-10-01', hourly: Array.from({ length: 24 }, (_, hour) => ({ hour, posts: 0, replies: 0 })) },
    harvestStatus: seed.harvestStatus || { enabled: true, busy: false, extensionConnected: true },
    autoSlot: seed.autoSlot || '2026-10-02T09:00:00.000Z',
    media: [],
    failPath: null,
    // live scrape: seed.live = { community: { '<id or label>': items }, profile: items }; seed.liveError = { status, error }
    live: seed.live || { community: {}, profile: [] },
    liveError: seed.liveError || null,
    settings: seed.settings || { communities: [{ id: '4444444444444444444', label: 'Build in public', url: 'https://x.com/i/communities/4444444444444444444' }] },
    // seed.createAs: simulate an old server that ignores type/tweetUrl/texts and rewrites the item
    createAs: seed.createAs || null,
    discovered: seed.discovered || [],
    discoverFound: seed.discoverFound || [],
    discoverOffline: !!seed.discoverOffline,
    following: seed.following || [],
    followError: seed.followError || null,
  };
  const requests = [];

  const send = (res, code, body) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const readJson = (req) => new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); } });
  });
  const find = (id) => state.jobs.find((j) => j.id === id);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const body = req.method === 'GET' ? {} : await readJson(req);
    const rec = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, auth: req.headers.authorization || null };
    requests.push(rec);
    const p = url.pathname;
    if (state.failPath && p === state.failPath) return send(res, 500, { error: 'boom' });

    if (req.method === 'POST' && p === '/api/auth/login') {
      if (body.email !== EMAIL || body.password !== PASSWORD) return send(res, 401, { error: 'Invalid email or password' });
      return send(res, 200, { access_token: state.token });
    }
    if (req.headers.authorization !== `Bearer ${state.token}`) return send(res, 401, { error: 'Sign in required' });

    if (req.method === 'GET' && p === '/api/settings') return send(res, 200, state.settings);
    if (req.method === 'PUT' && p === '/api/settings') { state.settings = { ...state.settings, ...body }; return send(res, 200, state.settings); } // the server merges patches
    if (req.method === 'GET' && p === '/api/communities/discovered') return send(res, 200, { items: state.discovered.filter((d) => !state.settings.communities.some((c) => c.id === d.id)) });
    if (req.method === 'POST' && p === '/api/communities/discover') {
      if (state.discoverOffline) return send(res, 409, { error: 'Your extension is offline.' });
      state.discovered = state.discoverFound;
      return send(res, 200, { ok: true, instructionId: 'ins-d' });
    }
    if (req.method === 'POST' && p === '/api/scrape/live') {
      if (state.liveError) return send(res, state.liveError.status, { error: state.liveError.error || 'live scrape failed' });
      const scrapedAt = '2026-10-01T09:59:00.000Z';
      if (body.kind === 'profile') return send(res, 200, { items: state.live.profile || [], target: 'profile', instructionId: 'ins-1', scrapedAt });
      if (body.kind === 'community') {
        const c = state.settings.communities.find((x) => x.id === body.community || x.label === body.community);
        if (!c) return send(res, 404, { error: `unknown community ${body.community}` });
        const items = state.live.community[c.id] || state.live.community[c.label] || [];
        return send(res, 200, { items, target: c.label, instructionId: 'ins-2', scrapedAt });
      }
      if (body.kind === 'source') {
        const h = String(body.handle || '').replace(/^@/, '').toLowerCase();
        return send(res, 200, { items: (state.live.source || {})[h] || [], target: `@${h}`, instructionId: 'ins-3', scrapedAt });
      }
      return send(res, 400, { error: 'kind must be community or profile' });
    }
    if (req.method === 'POST' && /^\/api\/actions\/(delete_post|update_bio|update_avatar)$/.test(p)) {
      return send(res, 200, { ok: true, deleted: (body.tweetUrls || []).map((u) => u.match(/status\/(\d+)/)[1]), failed: [] });
    }
    if (req.method === 'POST' && p === '/api/actions/profile_stats') {
      state.statsCalls = (state.statsCalls || 0) + 1;
      return send(res, 200, { ok: true, handle: 'me', followers: 5 + 7 * (state.statsCalls - 1), following: 20 });
    }
    if (req.method === 'POST' && p === '/api/actions/follow') {
      if (state.followError) return send(res, state.followError.status, { error: state.followError.error || 'follow failed' });
      const h = String(body.handle || '').replace(/^@/, '');
      if (!h || typeof body.follow !== 'boolean') return send(res, 400, { error: 'handle and follow required' });
      const was = state.following.includes(h);
      if (body.follow && !was) state.following.push(h);
      if (!body.follow && was) state.following = state.following.filter((x) => x !== h);
      return send(res, 200, { handle: h, following: body.follow, changed: was !== body.follow });
    }
    if (req.method === 'GET' && p === '/api/voice') return send(res, 200, { voice: state.voice });
    if (req.method === 'GET' && p === '/api/stats') return send(res, 200, state.stats);
    if (req.method === 'GET' && p === '/api/jobs') return send(res, 200, { items: state.jobs });
    if (req.method === 'GET' && p === '/api/scheduled') {
      const status = rec.query.status || 'active';
      let items = state.jobs;
      if (status === 'active') items = items.filter((j) => ['queued', 'sending'].includes(j.status));
      else if (status === 'done') items = items.filter((j) => j.status === 'done');
      else if (status === 'error') items = items.filter((j) => j.status === 'error');
      else items = items.filter((j) => j.status !== 'draft');
      if (rec.query.type) items = items.filter((j) => j.type === rec.query.type);
      return send(res, 200, { items, summary: {}, status });
    }
    if (req.method === 'GET' && p === '/api/candidates') {
      let items = state.candidates;
      if (rec.query.for === 'replies') items = items.filter((c) => c.source === 'community' && c.status !== 'ignored');
      else if (rec.query.source) items = items.filter((c) => c.source === rec.query.source);
      if (rec.query.group) items = items.filter((c) => c.group === rec.query.group);
      if (rec.query.status) items = items.filter((c) => c.status === rec.query.status);
      return send(res, 200, { items: items.slice(0, Number(rec.query.limit) || 50) });
    }
    if (req.method === 'GET' && p === '/api/harvest/communities/status') return send(res, 200, state.harvestStatus);
    if (req.method === 'POST' && p === '/api/harvest/communities') return send(res, 200, { ok: true, harvested: 3 });
    if (req.method === 'POST' && p === '/api/source/harvest-spin') return send(res, 200, { ok: true });
    if (req.method === 'POST' && p === '/api/media') {
      if (!/^data:image\/(png|jpeg|jpg|gif|webp);base64,/.test(String(body.dataUrl || ''))) return send(res, 400, { error: 'dataUrl must be a base64 png, jpeg, gif or webp image' });
      state.media.push(body.dataUrl);
      return send(res, 200, { url: `http://fake.local/generated/upload-${state.media.length}.png` });
    }
    if (req.method === 'POST' && p === '/api/jobs') {
      if (!body.text) return send(res, 400, { error: 'text required' });
      const type = body.type || 'post';
      if (!['post', 'reply', 'quote', 'thread'].includes(type)) return send(res, 400, { error: 'bad type' });
      if ((type === 'reply' || type === 'quote') && !body.tweetUrl) return send(res, 400, { error: 'tweetUrl required' });
      if (type === 'thread' && !(Array.isArray(body.texts) && body.texts.length >= 2 && body.texts.length <= 25)) return send(res, 400, { error: 'thread needs 2..25 texts' });
      const item = {
        id: randomUUID(), type, status: 'draft', text: body.text, mode: body.mode || 'external',
        ...(body.tweetUrl ? { tweetUrl: body.tweetUrl } : {}), ...(type === 'thread' ? { texts: body.texts } : {}),
        group: body.group || null, mediaUrls: body.mediaUrls || null, scheduledFor: null, publishedUrl: null, metrics: null,
        createdAt: '2026-10-01T08:00:00.000Z', updatedAt: '2026-10-01T08:00:00.000Z',
      };
      // stores like the real server: a thread and a quote are both type 'post'; a quote has mode 'source-quote'
      if (type === 'thread') item.type = 'post';
      if (type === 'quote') { item.type = 'post'; item.mode = 'source-quote'; }
      if (state.createAs?.set) Object.assign(item, state.createAs.set);
      for (const k of state.createAs?.drop || []) delete item[k];
      if (state.createAs && !state.createAs.set && !state.createAs.drop) { item.type = state.createAs.type || 'post'; delete item.tweetUrl; delete item.texts; if (state.createAs.text) item.text = state.createAs.text; }
      state.jobs.push(item);
      return send(res, 200, { item });
    }
    if (req.method === 'POST' && p === '/api/jobs/send-all') {
      const queued = state.jobs.filter((j) => j.status === 'queued' && (!body.type || j.type === body.type));
      queued.forEach((j) => { j.status = 'sending'; });
      return send(res, 200, { count: queued.length, summary: {} });
    }
    let m;
    if (req.method === 'POST' && (m = p.match(/^\/api\/jobs\/([^/]+)\/send-to$/))) {
      const job = find(m[1]);
      if (!job) return send(res, 404, { error: 'Job not found' });
      const c = state.settings.communities.find((x) => x.id === body.communityId);
      if (!c) return send(res, 404, { error: 'Job not found, not a post, or unknown community' });
      job.communityId = c.id;
      job.status = body.sendNow === false ? 'queued' : 'sending';
      return send(res, 200, { item: job });
    }
    if (req.method === 'POST' && (m = p.match(/^\/api\/jobs\/([^/]+)\/(queue|send-now|unschedule|skip)$/))) {
      const job = find(m[1]);
      if (!job) return send(res, 404, { error: 'Job not found' });
      if (m[2] === 'queue') { job.status = body.sendNow ? 'sending' : 'queued'; job.scheduledFor = body.scheduledFor || state.autoSlot; }
      if (m[2] === 'send-now') job.status = 'sending';
      if (m[2] === 'unschedule') { job.status = 'draft'; job.scheduledFor = null; }
      if (m[2] === 'skip') job.status = 'skipped';
      return send(res, 200, { item: job });
    }
    if (req.method === 'PATCH' && (m = p.match(/^\/api\/jobs\/([^/]+)$/))) {
      const job = find(m[1]);
      if (!job) return send(res, 404, { error: 'Draft not found' });
      job.text = body.text;
      return send(res, 200, { item: job });
    }
    if (req.method === 'POST' && (m = p.match(/^\/api\/candidates\/ignore\/([^/]+)$/))) {
      const c = state.candidates.find((x) => x.id === m[1]);
      if (!c) return send(res, 404, { error: 'Candidate not found' });
      c.status = 'ignored';
      return send(res, 200, { item: c });
    }
    if (req.method === 'POST' && (m = p.match(/^\/api\/candidates\/([^/]+)\/reply-draft$/))) {
      const c = state.candidates.find((x) => x.id === m[1]);
      if (!c) return send(res, 404, { error: 'Candidate not found' });
      const item = {
        id: randomUUID(), type: 'reply', status: 'draft', text: `Nice point, ${c.author}. Pricing tone: ${body.replyStyleTone || 'default'}`,
        tweetUrl: c.tweetUrl, group: c.group, scheduledFor: null, createdAt: '2026-10-01T08:00:00.000Z', updatedAt: '2026-10-01T08:00:00.000Z',
      };
      state.jobs.push(item);
      c.status = 'queued';
      return send(res, 200, { item, candidate: c });
    }
    return send(res, 404, { error: `fake: no route ${req.method} ${p}` });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    state,
    requests,
    // the live scrape is a POST but only reads (it makes the extension open a page); it is not a mutation
    mutating: () => requests.filter((r) => r.method !== 'GET' && r.path !== '/api/auth/login' && r.path !== '/api/scrape/live'),
    reset: () => { requests.length = 0; },
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
    EMAIL,
    PASSWORD,
  };
}

module.exports = { startFake, EMAIL, PASSWORD };
