'use strict';

const SCRAPE_TIMEOUT_MS = 150e3;

// Thin authenticated client for the dashboard HTTP API.
class DashboardClient {
  constructor({ url, email, password, pairingCode }) {
    this.url = String(url || 'http://127.0.0.1:3920').replace(/\/+$/, '');
    this.email = email;
    this.password = password;
    this.pairingCode = pairingCode || '';
    this.token = null;
  }

  async raw(method, path, body, headers = {}, timeoutMs) {
    let res;
    try {
      res = await fetch(this.url + path, {
        method,
        headers: { 'content-type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
      });
    } catch (err) {
      throw new Error(`cannot reach dashboard at ${this.url} (${err.cause?.code || err.message}). Is the server running?`);
    }
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    return { status: res.status, ok: res.ok, data };
  }

  async login() {
    // A pairing code (set by /x-login) wins over email + password.
    if (this.pairingCode) {
      const r = await this.raw('POST', '/api/auth/pair-login', { pairingCode: this.pairingCode });
      if (!r.ok || !r.data.access_token) throw new Error(`dashboard login with pairing code ${this.pairingCode} failed (${r.status}): ${r.data.error || 'no token'}. Run /x-login with the code from the dashboard.`);
      this.token = r.data.access_token;
      return;
    }
    if (!this.email || !this.password) throw new Error('X_MCP_DASHBOARD_EMAIL and X_MCP_DASHBOARD_PASSWORD are not set (see .env.example)');
    const r = await this.raw('POST', '/api/auth/login', { email: this.email, password: this.password });
    if (!r.ok || !r.data.access_token) throw new Error(`dashboard login failed (${r.status}): ${r.data.error || 'no token'}`);
    this.token = r.data.access_token;
  }

  async request(method, path, body, timeoutMs) {
    if (!this.token) await this.login();
    let r = await this.raw(method, path, body, { authorization: `Bearer ${this.token}` }, timeoutMs);
    if (r.status === 401) {
      await this.login();
      r = await this.raw(method, path, body, { authorization: `Bearer ${this.token}` }, timeoutMs);
    }
    if (!r.ok) {
      throw Object.assign(new Error(`dashboard ${method} ${path} failed (${r.status}): ${r.data.error || JSON.stringify(r.data).slice(0, 200)}`), { status: r.status, data: r.data });
    }
    return r.data;
  }

  // reads
  stats() { return this.request('GET', '/api/stats'); }
  voice() { return this.request('GET', '/api/voice'); }
  jobs() { return this.request('GET', '/api/jobs'); }
  scheduled({ status = 'active', type } = {}) {
    const q = new URLSearchParams({ status });
    if (type) q.set('type', type);
    return this.request('GET', `/api/scheduled?${q}`);
  }
  candidates({ forReplies = false, group, source, status, limit } = {}) {
    const q = new URLSearchParams();
    if (forReplies) q.set('for', 'replies');
    if (group) q.set('group', group);
    if (source) q.set('source', source);
    if (status) q.set('status', status);
    if (limit) q.set('limit', String(limit));
    const qs = q.toString();
    return this.request('GET', `/api/candidates${qs ? `?${qs}` : ''}`);
  }
  settings() { return this.request('GET', '/api/settings'); }
  me() { return this.request('GET', '/api/me'); }
  putSettings(patch) { return this.request('PUT', '/api/settings', patch); } // the server merges patches
  discoveredCommunities() { return this.request('GET', '/api/communities/discovered'); }
  discoverCommunities(category) { return this.request('POST', '/api/communities/discover', category ? { category } : {}); }
  // makes the extension open the page and read it: takes 20-90s
  scrapeLive(body) { return this.request('POST', '/api/scrape/live', body, SCRAPE_TIMEOUT_MS); }
  harvestStatus() { return this.request('GET', '/api/harvest/communities/status'); }

  // drafts and replies
  createJob({ text, mediaUrls, mode = 'external', group = null, type, texts, tweetUrl }) {
    const body = { text, mode, group };
    if (type) body.type = type;
    if (texts) body.texts = texts;
    if (tweetUrl) body.tweetUrl = tweetUrl;
    if (mediaUrls?.length) body.mediaUrls = mediaUrls;
    return this.request('POST', '/api/jobs', body);
  }
  patchJob(id, text) { return this.request('PATCH', `/api/jobs/${encodeURIComponent(id)}`, { text }); }
  replyDraft(candidateId, tone) {
    return this.request('POST', `/api/candidates/${encodeURIComponent(candidateId)}/reply-draft`, tone ? { replyStyleTone: tone } : {});
  }
  ignore(candidateId) { return this.request('POST', `/api/candidates/ignore/${encodeURIComponent(candidateId)}`, {}); }
  uploadMedia(dataUrl) { return this.request('POST', '/api/media', { dataUrl }); }

  // harvesting
  harvestCommunities() { return this.request('POST', '/api/harvest/communities', {}); }
  harvestSources() { return this.request('POST', '/api/source/harvest-spin', {}); }

  // publishing (callers must have confirmed)
  queueJob(id, { scheduledFor, sendNow } = {}) {
    const body = {};
    if (scheduledFor) body.scheduledFor = scheduledFor;
    if (sendNow) body.sendNow = true;
    return this.request('POST', `/api/jobs/${encodeURIComponent(id)}/queue`, body);
  }
  sendNow(id) { return this.request('POST', `/api/jobs/${encodeURIComponent(id)}/send-now`, {}); }
  sendToCommunity(id, communityId) { return this.request('POST', `/api/jobs/${encodeURIComponent(id)}/send-to`, { communityId, sendNow: true }); }
  action(type, body) { return this.request('POST', `/api/actions/${type}`, body); }
  follow(handle, follow) { return this.request('POST', '/api/actions/follow', { handle, follow }); }
  skip(id) { return this.request('POST', `/api/jobs/${encodeURIComponent(id)}/skip`, {}); }
  unschedule(id) { return this.request('POST', `/api/jobs/${encodeURIComponent(id)}/unschedule`, {}); }
  sendAll({ type } = {}) { return this.request('POST', '/api/jobs/send-all', type ? { type } : {}); }
}

module.exports = { DashboardClient };
