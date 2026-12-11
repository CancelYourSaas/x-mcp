'use strict';

const fs = require('fs');
const os = require('os');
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

const readEnvFile = (file) => { try { return parseEnvFile(fs.readFileSync(file, 'utf8')); } catch { return {}; } };

// State lives outside the package (it may run from an npx cache): X_MCP_DATA_DIR, else ~/.x-mcp.
// Settings come from the environment, then a .env next to the package (dev checkout), then <data dir>/.env.
function loadConfig({ root = ROOT, env = process.env, home = os.homedir() } = {}) {
  const rootEnv = readEnvFile(path.join(root, '.env'));
  const dataDir = path.resolve(env.X_MCP_DATA_DIR ?? rootEnv.X_MCP_DATA_DIR ?? path.join(home, '.x-mcp'));
  const fileEnv = { ...readEnvFile(path.join(dataDir, '.env')), ...rootEnv };
  const get = (k, d = '') => env[k] ?? fileEnv[k] ?? d;
  const port = Number(get('X_MCP_PORT', '3960'));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`X_MCP_PORT must be a port number, got ${JSON.stringify(get('X_MCP_PORT'))}`);
  const num = (k, d) => {
    const raw = get(k, String(d));
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${k} must be a positive number, got ${JSON.stringify(raw)}`);
    return n;
  };
  const cacheMode = String(get('X_MCP_CACHE', 'on')).toLowerCase();
  if (!['on', 'off'].includes(cacheMode)) throw new Error(`X_MCP_CACHE must be on or off, got ${JSON.stringify(get('X_MCP_CACHE'))}`);
  return {
    cache: {
      enabled: cacheMode === 'on',
      ttlMinutes: num('X_MCP_CACHE_TTL_MINUTES', 1440), // scrapes are reused for a day; refresh:true rescrapes
      maxPosts: num('X_MCP_CACHE_MAX_POSTS', 5000),
      maxAgeDays: num('X_MCP_CACHE_MAX_AGE_DAYS', 30),
      file: path.resolve(dataDir, get('X_MCP_CACHE_FILE', 'cache.json')),
    },
    // local (default): x-mcp keeps its own data; dashboard: the old dashboard server at X_MCP_DASHBOARD_URL
    backend: String(get('X_MCP_BACKEND', 'local')).toLowerCase(),
    url: get('X_MCP_DASHBOARD_URL', 'http://127.0.0.1:3920'),
    email: get('X_MCP_DASHBOARD_EMAIL'),
    password: get('X_MCP_DASHBOARD_PASSWORD'),
    pairingCode: get('X_MCP_DASHBOARD_PAIRING_CODE'),
    port,
    dataDir,
    // generation settings are read from this merged view so .env can set X_MCP_MODEL etc.
    env: { ...fileEnv, ...env },
  };
}

module.exports = { parseEnvFile, loadConfig, ROOT };
