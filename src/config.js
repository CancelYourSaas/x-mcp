'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

function parseEnvFile(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

function loadConfig({ root = ROOT, env = process.env } = {}) {
  let fileEnv = {};
  try { fileEnv = parseEnvFile(fs.readFileSync(path.join(root, '.env'), 'utf8')); } catch { /* no .env */ }
  const get = (k, d = '') => env[k] ?? fileEnv[k] ?? d;
  const port = Number(get('X_MCP_PORT', '3960'));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`X_MCP_PORT must be a port number, got ${JSON.stringify(get('X_MCP_PORT'))}`);
  if (port >= 3920 && port <= 3951) throw new Error('X_MCP_PORT must not be in 3920-3951 (reserved for xgorithm and its test servers)');
  const num = (k, d) => {
    const raw = get(k, String(d));
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${k} must be a positive number, got ${JSON.stringify(raw)}`);
    return n;
  };
  const cacheMode = String(get('X_MCP_CACHE', 'on')).toLowerCase();
  if (!['on', 'off'].includes(cacheMode)) throw new Error(`X_MCP_CACHE must be on or off, got ${JSON.stringify(get('X_MCP_CACHE'))}`);
  const dataDir = path.resolve(root, get('X_MCP_DATA_DIR', 'data'));
  return {
    cache: {
      enabled: cacheMode === 'on',
      ttlMinutes: num('X_MCP_CACHE_TTL_MINUTES', 1440), // scrapes are reused for a day; refresh:true rescrapes
      maxPosts: num('X_MCP_CACHE_MAX_POSTS', 5000),
      maxAgeDays: num('X_MCP_CACHE_MAX_AGE_DAYS', 30),
      file: path.resolve(root, get('X_MCP_CACHE_FILE', path.join(path.relative(root, dataDir) || '.', 'cache.json'))),
    },
    // local (default): x-mcp keeps its own data; xgorithm: the old dashboard server at XGORITHM_URL
    backend: String(get('X_MCP_BACKEND', 'local')).toLowerCase(),
    url: get('XGORITHM_URL', 'http://127.0.0.1:3920'),
    email: get('XGORITHM_EMAIL'),
    password: get('XGORITHM_PASSWORD'),
    pairingCode: get('XGORITHM_PAIRING_CODE'),
    port,
    dataDir,
    // generation settings are read from this merged view so .env can set X_MCP_MODEL etc.
    env: { ...fileEnv, ...env },
  };
}

module.exports = { parseEnvFile, loadConfig, ROOT };
