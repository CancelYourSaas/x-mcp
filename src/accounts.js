'use strict';

// Local data per X account: data/accounts/<X user id>/{store.json,cache.json}.
// The extension reports the logged-in user id (twid cookie); the process that owns the bridge writes it to
// data/current-account and every x-mcp process (other Claude sessions, the web UI) reads it from there.
// Until an account is seen, data/ itself is used; the first account adopts those files.
const fs = require('fs');
const path = require('path');
const { createStore } = require('./store');
const { createCache } = require('./cache');
const { createDoc } = require('./local');

const FILES = ['store.json', 'cache.json', 'local.json'];

function createAccounts({ dataDir, cache: cacheCfg = {} }) {
  const pointer = path.join(dataDir, 'current-account');
  const root = path.join(dataDir, 'accounts');
  const open = new Map();

  const current = () => {
    try { return fs.readFileSync(pointer, 'utf8').trim() || null; } catch { return null; }
  };
  const dirOf = (id) => (id ? path.join(root, id) : dataDir);
  const get = (id) => {
    if (!open.has(id)) {
      const dir = dirOf(id);
      open.set(id, { store: createStore(dir), cache: createCache({ ...cacheCfg, file: path.join(dir, 'cache.json') }), local: createDoc(path.join(dir, 'local.json')) });
    }
    return open.get(id);
  };

  function setCurrent(id) {
    id = String(id || '');
    if (!/^\d{1,25}$/.test(id) || current() === id) return; // digits only: it becomes a folder name
    const dir = dirOf(id);
    if (!fs.existsSync(dir)) {
      const first = !fs.existsSync(root) || !fs.readdirSync(root).length;
      fs.mkdirSync(dir, { recursive: true });
      if (first) for (const f of FILES) if (fs.existsSync(path.join(dataDir, f))) fs.renameSync(path.join(dataDir, f), path.join(dir, f));
    }
    fs.writeFileSync(pointer, `${id}\n`);
  }

  // The handle the extension read off x.com, saved on the current account.
  function setHandle(h) {
    const handle = String(h || '').trim().replace(/^@+/, '');
    if (!/^\w{1,15}$/.test(handle)) return;
    const { local } = get(current());
    if (local.read().profile?.handle !== handle) local.update((d) => { d.profile = { ...d.profile, handle }; });
  }

  // Stand-ins that always act on the current account's store/cache, so core needs no changes.
  const live = (kind) => new Proxy({}, {
    get(_, prop) {
      const target = get(current())[kind];
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });

  return { current, setCurrent, setHandle, store: live('store'), cache: live('cache'), local: live('local') };
}

module.exports = { createAccounts };
