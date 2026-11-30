'use strict';

// Post generation through the Claude Code CLI, invoked like xgorithm/server/claude-cli.js:
// prompt on stdin, system prompt attached with '=', no tools/settings/MCP/session, empty temp cwd.
const { execFile, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { checkText } = require('./guard');
const { addDays, localDay } = require('./time');

const MAX_DAYS = 30;
const MAX_PER_DAY = 5;

// The child gets only what it needs to run and authenticate; never XGORITHM_* credentials.
const CHILD_ENV = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_.*|TMPDIR|TERM|XDG_.*|SSL_CERT_.*|NODE_EXTRA_CA_CERTS|HTTPS?_PROXY|NO_PROXY|CLAUDE.*|ANTHROPIC.*|X_MCP_.*)$/i;
function childEnv(env) {
  const merged = { ...process.env, ...env };
  return Object.fromEntries(Object.entries(merged).filter(([k]) => CHILD_ENV.test(k)));
}

const model = (env) => env.X_MCP_MODEL || env.XGORITHM_CLAUDE_MODEL || 'opus';

function resolveBin(env) {
  const bin = env.X_MCP_CLAUDE_BIN || 'claude';
  try {
    if (path.isAbsolute(bin)) return fs.existsSync(bin) ? bin : null;
    return execFileSync('which', [bin], { encoding: 'utf8' }).trim() || null;
  } catch {
    return null;
  }
}

async function runClaude({ system = '', user = '', env = process.env } = {}) {
  const bin = resolveBin(env);
  if (!bin) throw new Error('claude CLI not found. Install Claude Code or set X_MCP_CLAUDE_BIN.');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'x-mcp-claude-'));
  const timeout = Number(env.X_MCP_CLAUDE_TIMEOUT_MS || 300_000);
  let out;
  try {
    out = await new Promise((resolve, reject) => {
      const child = execFile(bin, [
        '-p',
        '--model', model(env),
        `--system-prompt=${String(system).trim()}`,
        '--tools', '',
        '--setting-sources', '',
        '--strict-mcp-config',
        '--disable-slash-commands',
        '--no-session-persistence',
        '--output-format', 'json',
      ], { cwd, encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024, env: childEnv(env) }, (err, stdout, stderr) => {
        if (err) reject(Object.assign(err, { stdout, stderr }));
        else resolve(stdout);
      });
      child.stdin.end(String(user).trim());
    });
  } catch (err) {
    const detail = String(err.stdout || err.stderr || err.message || err).trim().slice(0, 300);
    throw new Error(`claude failed (model ${model(env)}): ${detail}`);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
  let data;
  try { data = JSON.parse(out); } catch { throw new Error(`claude returned non-JSON: ${String(out).slice(0, 200)}`); }
  const text = String(data.result || '').trim();
  if (data.is_error || !text) throw new Error(`claude error: ${String(data.result || 'empty').slice(0, 200)}`);
  return { text, model: Object.keys(data.modelUsage || {})[0] || model(env) };
}

function buildPrompt({ project, days, perDay, startDate, recent = [], style = {} }) {
  const total = days * perDay;
  const system = [
    'You write posts for X (Twitter) as a solo founder building in public. Reply with ONLY a JSON array, no prose.',
    'Rules:',
    '- Honest. If the product is pre-launch or waitlist, never claim users, revenue, a launch, or results.',
    '- No invented numbers, quotes, customers, or testimonials. Only use facts from the project brief.',
    '- No hashtags. No em dashes. Human, plain tone, first person, concrete (what was built, learned, or decided).',
    '- Each post under 280 characters. Do not repeat or closely paraphrase the recent posts.',
    '- Do not mention that you are an AI.',
    style.voice ? `Write in this account's voice (from its xgorithm settings; the examples are the ground truth for tone):\n${style.voice}` : '',
    style.tone ? `Tone: ${style.tone}` : '',
    style.postModes?.length ? `Vary the posts across these post modes: ${style.postModes.join(', ')}.` : '',
    `Output format: a JSON array of exactly ${total} objects {"day": <1..${days}>, "text": "<post>", "imageIdea": "<short idea for an attached image, or empty>"}, ${perDay} per day.`,
  ].filter(Boolean).join('\n');
  const user = [
    `Project: ${project.name}`,
    `Brief: ${project.brief}`,
    `Launch status: ${project.launchStatus || 'pre-launch'}`,
    project.url ? `URL: ${project.url}` : '',
    project.waitlistUrl ? `Waitlist: ${project.waitlistUrl}` : '',
    `Write ${perDay} build-in-public post(s) per day for ${days} day(s), starting ${startDate}.`,
    recent.length ? `Recent posts for this project (avoid repeats):\n${recent.map((t) => `- ${String(t).replace(/\s+/g, ' ').slice(0, 280)}`).join('\n')}` : 'No recent posts for this project yet.',
  ].filter(Boolean).join('\n');
  return { system, user };
}

function extractArray(raw) {
  const s = String(raw || '').trim();
  const candidates = [s];
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) candidates.push(fence[1]);
  const a = s.indexOf('['); const b = s.lastIndexOf(']');
  if (a !== -1 && b > a) candidates.push(s.slice(a, b + 1));
  for (const c of candidates) {
    try {
      const v = JSON.parse(c);
      if (Array.isArray(v)) return v;
    } catch { /* try next */ }
  }
  return null;
}

const stripDashes = (t) => t.replace(/\s*[—–]\s*/g, ', ');

function parseDrafts(raw, { days, perDay, startDate }) {
  const arr = extractArray(raw);
  if (!arr) throw new Error(`model did not return a JSON array: ${String(raw).slice(0, 120)}`);
  const drafts = [];
  arr.forEach((it, i) => {
    const text = stripDashes(String(it?.text || '').trim());
    if (!text) return;
    const day = Math.min(Math.max(Number(it.day) || Math.floor(i / perDay) + 1, 1), days);
    const problems = [];
    const g = checkText(text);
    if (!g.ok) problems.push(g.error);
    if (/(^|\s)#\w/.test(text)) problems.push('contains a hashtag');
    drafts.push({ day, date: addDays(startDate, day - 1), text, imageIdea: String(it.imageIdea || '').trim(), problems });
  });
  if (!drafts.length) throw new Error('model returned no posts');
  return drafts.slice(0, days * perDay);
}

async function generateBatch({ project, days, perDay = 1, startDate, recent = [], style, env = process.env, now = new Date() }) {
  if (!project || !String(project.brief || '').trim()) {
    throw new Error(`project "${project?.name || '?'}" brief is empty: add a brief first (upsert_project or the Projects tab) so posts are grounded in real facts`);
  }
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw new Error(`days must be an integer 1-${MAX_DAYS}`);
  if (!Number.isInteger(perDay) || perDay < 1 || perDay > MAX_PER_DAY) throw new Error(`perDay must be an integer 1-${MAX_PER_DAY}`);
  const start = startDate || addDays(localDay(now), 1);
  const { system, user } = buildPrompt({ project, days, perDay, startDate: start, recent, style });
  const { text, model: used } = await runClaude({ system, user, env });
  return { project: project.name, startDate: start, model: used, drafts: parseDrafts(text, { days, perDay, startDate: start }) };
}

module.exports = { runClaude, buildPrompt, parseDrafts, generateBatch, MAX_DAYS, MAX_PER_DAY };
