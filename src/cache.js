'use strict';

// Local cache of live scrapes so the same community or profile is not rescraped within the TTL.
// Per-target snapshots {label, scrapedAt, fetchedAt, ids} plus one posts table keyed by status id.
// Off (enabled:false) = every method is a no-op and no file is ever written.
const fs = require('fs');
const path = require('path');

const DAY = 86400e3;
const statusId = (url) => String(url || '').match(/status\/(\d+)/)?.[1] || null;

function createCache({ file, enabled = true, ttlMinutes = 15, maxPosts = 5000, maxAgeDays = 30, now = () => new Date() } = {}) {
  let data = null;
  let seen = null;
  // ponytail: change check by inode+mtime+size, no lock; a same-size rewrite in the same few ms can be missed. Use SQLite if that ever bites.
  const stamp = () => { try { const st = fs.statSync(file); return `${st.ino}:${st.mtimeMs}:${st.size}`; } catch { return 'none'; } };
  // Re-read when another x-mcp process saved a scrape, so a second Claude session reuses it instead of rescraping.
  const load = () => {
    if (data && (!enabled || !file || stamp() === seen)) return data;
    data = { snapshots: {}, posts: {} };
    if (enabled && file && fs.existsSync(file)) {
      try {
        data = { snapshots: {}, posts: {}, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
      } catch (err) {
        data = null;
        throw new Error(`${file} is not valid JSON (${err.message}); fix or delete it`);
      }
    }
    seen = file ? stamp() : null;
    return data;
  };
  const write = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, file);
    seen = stamp();
  };
  const prune = () => {
    const d = data;
    const cutoff = now().getTime() - maxAgeDays * DAY;
    for (const [id, p] of Object.entries(d.posts)) if (new Date(p.lastSeen).getTime() < cutoff) delete d.posts[id];
    const ids = Object.keys(d.posts);
    if (ids.length > maxPosts) {
      ids.sort((a, b) => new Date(d.posts[a].lastSeen) - new Date(d.posts[b].lastSeen));
      for (const id of ids.slice(0, ids.length - maxPosts)) delete d.posts[id];
    }
    for (const s of Object.values(d.snapshots)) s.ids = s.ids.filter((id) => d.posts[id]);
  };

  return {
    enabled,
    ttlMinutes,
    maxPosts,
    maxAgeDays,
    file,

    fresh(key) {
      if (!enabled) return null;
      const s = load().snapshots[key];
      return s && now().getTime() - new Date(s.fetchedAt).getTime() < ttlMinutes * 60e3 ? s : null;
    },

    save(key, { label, items = [], scrapedAt }) {
      if (!enabled) return;
      const d = load();
      const stamp = now().toISOString();
      const ids = [];
      for (const it of items) {
        const id = statusId(it.url);
        if (!id) continue;
        const old = d.posts[id];
        d.posts[id] = {
          id, url: it.url, author: it.author, text: it.text, metrics: it.metrics || {}, group: key === 'profile' ? null : label,
          firstSeen: old?.firstSeen || stamp, lastSeen: stamp, targets: [...new Set([...(old?.targets || []), key])],
        };
        ids.push(id);
      }
      d.snapshots[key] = { label, scrapedAt: scrapedAt || stamp, fetchedAt: stamp, ids };
      prune();
      write();
    },

    // posts seen under one target, or (no key) all community posts
    posts(key) {
      if (!enabled) return [];
      return Object.values(load().posts).filter((p) => (key ? p.targets.includes(key) : p.targets.some((t) => t !== 'profile')));
    },

    // key or label (matched by the caller's normaliser) of a known target
    targets: () => (enabled ? Object.entries(load().snapshots).map(([key, s]) => ({ key, label: s.label })) : []),

    stats() {
      const out = { enabled, file, fileBytes: 0, posts: 0, targets: [], settings: { ttlMinutes, maxPosts, maxAgeDays } };
      if (!enabled) return out;
      const d = load();
      try { out.fileBytes = fs.statSync(file).size; } catch { /* nothing cached yet */ }
      out.posts = Object.keys(d.posts).length;
      out.targets = Object.entries(d.snapshots).map(([key, s]) => ({
        key, label: s.label, scrapedAt: s.scrapedAt, ageMinutes: Math.floor((now().getTime() - new Date(s.fetchedAt).getTime()) / 60e3), posts: s.ids.length,
      }));
      return out;
    },

    // what clear(key) would drop: posts that belong to no other target stay out of the count only if shared
    clearPreview(key) {
      if (!enabled) return { targets: 0, posts: 0 };
      const d = load();
      if (!key) return { targets: Object.keys(d.snapshots).length, posts: Object.keys(d.posts).length };
      return { targets: d.snapshots[key] ? 1 : 0, posts: Object.values(d.posts).filter((p) => p.targets.length === 1 && p.targets[0] === key).length };
    },

    clear(key) {
      if (!enabled) return { targets: 0, posts: 0 };
      const d = load();
      const r = this.clearPreview(key);
      if (!key) { d.snapshots = {}; d.posts = {}; } else {
        delete d.snapshots[key];
        for (const [id, p] of Object.entries(d.posts)) {
          p.targets = p.targets.filter((t) => t !== key);
          if (!p.targets.length) delete d.posts[id];
        }
      }
      write();
      return r;
    },
  };
}

module.exports = { createCache, statusId };
