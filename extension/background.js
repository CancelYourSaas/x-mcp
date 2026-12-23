/* global chrome */
'use strict';

// Inlined (no ES modules): Chrome SW registration fails with status 15 when
// module evaluation throws, which is hard to inspect on chrome://extensions.
const DEFAULT_WS_URL = 'ws://127.0.0.1:3961';
const DEFAULT_COMPOSE_URL = 'https://x.com/compose/post';
const INSTRUCTION_TIMEOUT_MS = 75_000;
const RECONNECT_BASE_MS = 1500;
const RECONNECT_MAX_MS = 30000;
const HEARTBEAT_INTERVAL_MS = 20000;
const KEEP_ALIVE_ALARM = 'xmcp-keep-alive';
const LIMITS = {
  maxPostsPerDay: 500,
  maxRepliesPerDay: 500,
};

const STORAGE_KEYS = {
  enabled: 'xmcp_enabled',
  wsUrl: 'xmcp_ws_url',
  pairingCode: 'xmcp_pairing_code',
  actionLog: 'xmcp_action_log',
  dailyCounts: 'xmcp_daily_counts',
  composeUrl: 'xmcp_compose_url',
};
// chrome.storage.session survives service-worker sleep but not a browser restart:
// exactly the lifetime of a worker window we may still have to reap.
const SESSION_WORKER_KEY = 'xmcp_active_worker';
const DAILY_COUNT_DAYS = 7;

let ws = null;
let reconnectAttempt = 0;
let heartbeatTimer = null;
let reconnectTimer = null;
let connectGeneration = 0;
let connectLock = null;
let activeWorker = { windowId: null, tabId: null, generation: 0 };
let instructionGeneration = 0;
let keepalivePorts = 0;
const logQueue = [];
let logFlushTimer = null;

function vlog(msg, data) {
  const row = { msg: String(msg || ''), data, t: Date.now() };
  try {
    console.log('[xmcp]', msg, data !== undefined ? data : '');
  } catch {
    /* ignore */
  }
  logQueue.push(row);
  if (logQueue.length > 200) logQueue.splice(0, logQueue.length - 200);
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify({ type: 'client_log', msg: row.msg, data: row.data }));
      return;
    } catch {
      /* fall through to HTTP */
    }
  }
  if (!logFlushTimer) {
    logFlushTimer = setTimeout(flushLogsHttp, 400);
  }
}

async function flushLogsHttp() {
  logFlushTimer = null;
  logQueue.length = 0;
}
let status = {
  connected: false,
  paired: false,
  reconnecting: false,
  pairingCode: '',
  account: null,
  jobs: [],
  lastError: null,
  lastInstruction: null,
};

async function pushProfileToServer(profile) {
  if (!profile || typeof profile !== 'object') return false;
  // The socket already carries the pairing identity; only fall back to HTTP when it is down.
  if (ws && ws.readyState === WebSocket.OPEN) {
    sendWs({ type: 'profile_update', profile });
    return true;
  }
  const { [STORAGE_KEYS.pairingCode]: pairingCode = '' } = await getStorage([STORAGE_KEYS.pairingCode]);
  const code = String(pairingCode || status.pairingCode || '').trim().toUpperCase();
  if (!code) return false;
  try {
    const res = await fetch('http://127.0.0.1:3920/api/extension/profile', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Pairing-Code': code,
      },
      body: JSON.stringify(profile),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function syncProfileFromTab() {
  // X is a SPA: a tab loaded before a handle/name change keeps showing the old one. Ask every
  // X tab and trust the most recently loaded page.
  const tabs = await chrome.tabs.query({ url: ['https://x.com/*', 'https://twitter.com/*'] });
  let best = null;
  for (const tab of tabs || []) {
    if (!tab?.id) continue;
    try {
      await ensureContentScript(tab.id, { force: true });
      const res = await chrome.tabs.sendMessage(tab.id, { type: 'scrape_profile' });
      if (res?.profile && (!best || (res.loadedAt || 0) > (best.loadedAt || 0))) best = res;
    } catch {
      /* tab not ready */
    }
  }
  if (!best) return null;
  await pushProfileToServer(best.profile);
  return best.profile;
}

async function getStorage(keys) {
  return chrome.storage.local.get(keys);
}

async function setStorage(obj) {
  return chrome.storage.local.set(obj);
}

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

async function getDailyCounts() {
  const { [STORAGE_KEYS.dailyCounts]: counts = {} } = await getStorage([STORAGE_KEYS.dailyCounts]);
  const day = todayKey();
  return counts[day] || { posts: 0, replies: 0 };
}

async function bumpDailyCount(kind) {
  const { [STORAGE_KEYS.dailyCounts]: counts = {} } = await getStorage([STORAGE_KEYS.dailyCounts]);
  const day = todayKey();
  const entry = counts[day] || { posts: 0, replies: 0 };
  entry[kind] = (entry[kind] || 0) + 1;
  counts[day] = entry;
  const kept = {};
  for (const key of Object.keys(counts).sort().slice(-DAILY_COUNT_DAYS)) kept[key] = counts[key];
  await setStorage({ [STORAGE_KEYS.dailyCounts]: kept });
  return entry;
}

/** Action log rows go to chrome.storage.local: scalars only, never base64 media. */
function slimForLog(value) {
  if (!value || typeof value !== 'object') return value ?? null;
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (key === 'mediaFiles') continue;
    if (key === 'candidates') {
      out.candidates = Array.isArray(val) ? val.length : 0;
      continue;
    }
    if (val === null || typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
      out[key] = val;
    }
  }
  return out;
}

async function logAction({ instruction, result, error } = {}) {
  try {
    const { [STORAGE_KEYS.actionLog]: log = [] } = await getStorage([STORAGE_KEYS.actionLog]);
    const row = { instruction: slimForLog(instruction), ts: Date.now() };
    if (result !== undefined) row.result = slimForLog(result);
    if (error !== undefined) row.error = error;
    log.unshift(row);
    await setStorage({ [STORAGE_KEYS.actionLog]: log.slice(0, 50) });
  } catch (err) {
    // A log write must never fail the instruction it is describing.
    vlog('log_action_failed', { error: String(err?.message || err) });
  }
}

// Toolbar badge: green "X" while the bridge socket is open, red when offline. Click the icon to reconnect.
function paintBadge() {
  const on = !!status.connected;
  chrome.action.setBadgeText({ text: 'X' }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: on ? '#16a34a' : '#dc2626' }).catch(() => {});
  chrome.action.setTitle({ title: on ? 'x-mcp: listening (connected)' : 'x-mcp: offline. Click to reconnect' }).catch(() => {});
}

function broadcastStatus() {
  paintBadge();
  chrome.runtime.sendMessage({ type: 'status', status }).catch(() => {});
}

chrome.action.onClicked.addListener(() => {
  reconnectAttempt = 0;
  connectWebSocket({ force: true }).catch(() => {});
});

// The logged-in X account's numeric user id, from the twid cookie ("u=123"). x-mcp keeps its data per id.
async function xUserId() {
  try {
    const c = await chrome.cookies.get({ url: 'https://x.com', name: 'twid' });
    return decodeURIComponent(c?.value || '').match(/u=(\d+)/)?.[1] || null;
  } catch {
    return null;
  }
}

// Account switch (log in as someone else): tell x-mcp so it uses that account's data.
chrome.cookies.onChanged.addListener(({ cookie, removed }) => {
  if (removed || cookie.name !== 'twid' || !/(^|\.)x\.com$/.test(cookie.domain.replace(/^\./, ''))) return;
  const id = decodeURIComponent(cookie.value).match(/u=(\d+)/)?.[1];
  if (id) sendWs({ type: 'account', xUserId: id });
});

function sendWs(payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function isUsableAutomationTab(url) {
  if (!url) return false;
  if (url.startsWith('chrome-extension://') || url.startsWith('chrome://')) return false;
  if (url.includes('x.com') || url.includes('twitter.com')) return true;
  if (url.includes('timeline-mock.html') || url.includes('search-mock.html') || url.includes('compose-mock.html')) {
    return true;
  }
  return false;
}

async function findXTab() {
  // Include local fixtures (127.0.0.1) for credential-free Playwright dry-run.
  // Never pick the dashboard root or extension popup as the automation tab.
  const tabs = await chrome.tabs.query({
    url: ['https://x.com/*', 'https://twitter.com/*', 'http://127.0.0.1/*', 'http://localhost/*'],
  });
  const usable = tabs.filter((t) => isUsableAutomationTab(t.url));
  return (
    usable.find((t) => t.url?.includes('x.com') || t.url?.includes('twitter.com')) ||
    usable.find((t) => t.url?.includes('search-mock.html')) ||
    usable.find((t) => t.url?.includes('timeline-mock.html')) ||
    usable.find((t) => t.url?.includes('compose-mock.html')) ||
    usable[0] ||
    null
  );
}

async function ensureContentScript(tabId, { force = false } = {}) {
  // Localhost fixtures are not in manifest content_scripts matches, so we inject.
  // Force-reinject refreshes __xmcpExecuteInstruction (content.js is an IIFE).
  // Prefer ping when possible so we do not spam inject on every compose.
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'ping' });
    if (!force) return;
  } catch {
    /* inject below */
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content.js'],
    });
  } catch (err) {
    const msg = String(err?.message || err);
    // Stale tab after extension reload: caller should navigate/refresh.
    if (/extension context invalidated|frame.*removed|cannot access/i.test(msg)) {
      throw err;
    }
    vlog('ensure_content_inject_error', { tabId, force, error: msg });
    throw err;
  }
}

function tabOnTweet(tab, tweetUrl) {
  if (!tab?.url || !tweetUrl) return false;
  const id = String(tweetUrl).split('/').filter(Boolean).pop();
  return id && tab.url.includes(id);
}

async function waitTabComplete(tabId, timeoutMs = 45000) {
  // Poll: onUpdated can miss 'complete' if the tab finishes between get() and addListener.
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error('Timed out waiting for tab');
    if (tab.status === 'complete') return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Timed out waiting for tab');
}

// Chrome (not the page) shows "Leave site?" when beforeunload fires.
// Page clicks cannot dismiss it. CDP Page.handleJavaScriptDialog can.
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (method !== 'Page.javascriptDialogOpening') return;
  const accept = params?.type !== 'prompt';
  chrome.debugger
    .sendCommand(source, 'Page.handleJavaScriptDialog', { accept })
    .catch(() => {});
  vlog('browser_dialog_auto', { type: params?.type || null, accept, tabId: source.tabId });
});

async function suppressLeaveSitePrompt(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      files: ['no-leave-prompt.js'],
    });
  } catch {
    /* chrome:// or gone tab; caller still navigates */
  }
}

async function armLeaveSiteSuppressOnXTabs() {
  const tabs = await chrome.tabs.query({ url: ['https://x.com/*', 'https://twitter.com/*'] });
  for (const t of tabs) {
    if (t.id) await suppressLeaveSitePrompt(t.id);
  }
}

// Tabs we hold a debugger on for focus emulation. Nested attach/detach on them are no-ops.
const heldDebuggerTabs = new Set();
chrome.debugger.onDetach.addListener((src) => heldDebuggerTabs.delete(src.tabId));

async function dbgAttach(debuggee) {
  if (heldDebuggerTabs.has(debuggee.tabId)) return;
  await chrome.debugger.attach(debuggee, '1.3');
}

async function dbgDetach(debuggee) {
  if (heldDebuggerTabs.has(debuggee.tabId)) return;
  await chrome.debugger.detach(debuggee).catch(() => {});
}

/**
 * Make an unfocused or hidden tab behave as focused+visible (rAF and timers run, X renders
 * the composer and accepts input). Measured 2026-09-29: without it a background tab never
 * shows the Post button.
 */
async function holdFocusEmulation(tabId) {
  const debuggee = { tabId };
  await chrome.debugger.attach(debuggee, '1.3');
  heldDebuggerTabs.add(tabId);
  await chrome.debugger.sendCommand(debuggee, 'Emulation.setFocusEmulationEnabled', { enabled: true });
  vlog('focus_emulation_on', { tabId });
}

async function releaseFocusEmulation(tabId) {
  if (!heldDebuggerTabs.delete(tabId)) return;
  await chrome.debugger.detach({ tabId }).catch(() => {});
}

async function openWorkerTab(targetUrl, settleMs = 2800, generation = instructionGeneration) {
  const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
  setActiveWorker({ windowId: null, tabId: tab.id, generation });
  // Before navigating, so X loads as if focused.
  await holdFocusEmulation(tab.id);
  await chrome.tabs.update(tab.id, { url: targetUrl });
  await waitTabComplete(tab.id);
  await new Promise((r) => setTimeout(r, settleMs));
  const ready = await chrome.tabs.get(tab.id);
  vlog('worker_tab_ready', { tabId: tab.id, url: ready?.url || null });
  if (settleMs < 2000) await new Promise((r) => setTimeout(r, 2000 - settleMs)); // a challenge needs time to render
  await assertNoChallenge(tab.id);
  return { tab: ready };
}

async function withBrowserDialogsAccepted(tabId, fn) {
  const debuggee = { tabId };
  try {
    await dbgAttach(debuggee);
  } catch {
    // Someone else owns this debuggee (Playwright, DevTools): run without CDP help.
    return fn();
  }
  try {
    await chrome.debugger.sendCommand(debuggee, 'Page.enable').catch(() => {});
    await chrome.debugger
      .sendCommand(debuggee, 'Page.handleJavaScriptDialog', { accept: true })
      .catch(() => {});
    return await fn();
  } finally {
    await dbgDetach(debuggee);
  }
}

async function navigateTabToTweet(tabId, tweetUrl) {
  await suppressLeaveSitePrompt(tabId);
  await withBrowserDialogsAccepted(tabId, async () => {
    await chrome.tabs.update(tabId, { url: tweetUrl, active: false });
    await waitTabComplete(tabId);
    await new Promise((r) => setTimeout(r, 2500));
  });
  await assertNoChallenge(tabId);
}

async function navigateTab(tabId, targetUrl, settleMs = 2000) {
  await suppressLeaveSitePrompt(tabId);
  await withBrowserDialogsAccepted(tabId, async () => {
    await chrome.tabs.update(tabId, { url: targetUrl, active: false });
    await waitTabComplete(tabId);
    await new Promise((r) => setTimeout(r, settleMs));
  });
  await assertNoChallenge(tabId);
}

/** Stop before touching a page where X is testing for a bot. The tab is left open for the owner to look at.
 *  Only page chrome is read (URL, captcha frames, headings, dialogs), never posts, which can say anything. */
async function assertNoChallenge(tabId) {
  let found = null;
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId }, func: () => {
      if (location.pathname.startsWith('/account/access')) return 'account/access page';
      if (document.querySelector('iframe[src*="arkoselabs"], iframe[src*="funcaptcha"], iframe[src*="recaptcha/api2/bframe"]')) return 'captcha frame';
      const re = /verify (that )?you.{0,3}re (a )?human|are you a robot|unusual activity|verify your identity|account has been locked/i;
      // Text anyone can write (posts, composer text, profile and community names) must not trip this: only X's own
      // dialogs and toasts, plus headings on a page without the app's Home link (an interstitial).
      const sel = `[role="dialog"], [role="alertdialog"], [data-testid="toast"]${document.querySelector('a[href="/home"]') ? '' : ', h1, h2'}`;
      const hit = [...document.querySelectorAll(sel)].some((el) => !el.closest('article') && !el.querySelector('article, textarea, [contenteditable="true"]') && re.test(el.innerText || ''));
      return hit ? 'verification text' : null;
    } });
    found = res?.result || null;
  } catch { /* not a scriptable page */ }
  if (found) throw new Error(`BOT CHALLENGE: ${found}`);
}

async function openTab(targetUrl, settleMs = 2000) {
  const tab = await chrome.tabs.create({ url: targetUrl, active: false });
  await waitTabComplete(tab.id);
  await new Promise((r) => setTimeout(r, settleMs));
  await assertNoChallenge(tab.id);
  return tab;
}

/** Remember the background worker tab so a restarted service worker can reap it. */
function setActiveWorker(worker) {
  activeWorker = worker || { windowId: null, tabId: null, generation: 0 };
  chrome.storage.session?.set({ [SESSION_WORKER_KEY]: activeWorker })?.catch(() => {});
}

/** Service worker restarted mid-compose: close the window nobody owns any more. */
async function reapLeftoverWorker() {
  let prev = null;
  try {
    const stored = await chrome.storage.session.get(SESSION_WORKER_KEY);
    prev = stored?.[SESSION_WORKER_KEY] || null;
    await chrome.storage.session.remove(SESSION_WORKER_KEY);
  } catch {
    return;
  }
  if (!prev) return;
  if (prev.windowId != null) await chrome.windows.remove(prev.windowId).catch(() => {});
  else if (prev.tabId != null) await chrome.tabs.remove(prev.tabId).catch(() => {});
  vlog('worker_window_reaped', { windowId: prev.windowId ?? null, tabId: prev.tabId ?? null });
}

/** Detach only succeeds on debuggees we own, so a blanket attempt is safe. */
async function detachStaleDebuggers() {
  let targets = [];
  try {
    targets = (await chrome.debugger.getTargets()) || [];
  } catch {
    return;
  }
  for (const target of targets) {
    if (!target.attached || target.tabId == null) continue;
    await chrome.debugger.detach({ tabId: target.tabId }).catch(() => {});
  }
}

async function forceCloseWorker(generation) {
  // Never close a worker a newer instruction opened.
  if (activeWorker.generation !== generation) return;
  const windowId = activeWorker.windowId;
  const tabId = activeWorker.tabId;
  setActiveWorker(null);
  if (tabId != null) {
    await suppressLeaveSitePrompt(tabId);
    await withBrowserDialogsAccepted(tabId, async () => {
      if (windowId != null) await chrome.windows.remove(windowId).catch(() => {});
      else await chrome.tabs.remove(tabId).catch(() => {});
    });
    return;
  }
  if (windowId != null) await chrome.windows.remove(windowId).catch(() => {});
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function resolveComposeUrl(instruction) {
  if ((instruction.type === 'reply' || instruction.type === 'quote') && instruction.tweetUrl) {
    return instruction.tweetUrl;
  }
  const stored = await getStorage([STORAGE_KEYS.composeUrl]);
  const custom = String(stored[STORAGE_KEYS.composeUrl] || '').trim();
  if (custom) {
    // Mock compose: stamp community_id so e2e can assert destination.
    if (instruction.communityId && /compose-mock\.html/i.test(custom)) {
      try {
        const u = new URL(custom);
        u.searchParams.set('community_id', String(instruction.communityId));
        return u.toString();
      } catch {
        return custom;
      }
    }
    return custom;
  }
  if (instruction.communityId) {
    return instruction.communityUrl
      || `https://x.com/i/communities/${instruction.communityId}`;
  }
  return DEFAULT_COMPOSE_URL;
}

async function tryComposeViaDebugger(tabId, instruction, { isCurrent = () => true, mediaFiles = null } = {}) {
  const debuggee = { tabId };
  let attached = false;
  let clicked = false; // a Post click or Ctrl+Enter was sent: the post may be live from here on
  const ensureCurrent = () => {
    if (!isCurrent()) throw new Error('Superseded');
  };
  const keyCodeFor = (ch) => {
    if (!ch) return 0;
    if (ch === '\n' || ch === '\r') return 13;
    const cp = ch.codePointAt(0);
    return Number.isFinite(cp) && cp <= 0xffff ? cp : 0;
  };
  const sendKey = async (type, key, extra = {}) => {
    const code = keyCodeFor(key);
    ensureCurrent();
    await chrome.debugger.sendCommand(debuggee, 'Input.dispatchKeyEvent', {
      type,
      key,
      text: type === 'keyDown' ? key : undefined,
      unmodifiedText: type === 'keyDown' ? key : undefined,
      windowsVirtualKeyCode: code,
      nativeVirtualKeyCode: code,
      ...extra,
    });
  };
  const sendControlCombo = async (key, codeName, keyCode) => {
    ensureCurrent();
    await chrome.debugger.sendCommand(debuggee, 'Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'Control',
      code: 'ControlLeft',
      windowsVirtualKeyCode: 17,
      nativeVirtualKeyCode: 17,
    });
    await chrome.debugger.sendCommand(debuggee, 'Input.dispatchKeyEvent', {
      type: 'keyDown',
      key,
      code: codeName,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
      modifiers: 2,
    });
    await chrome.debugger.sendCommand(debuggee, 'Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code: codeName,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
      modifiers: 2,
    });
    await chrome.debugger.sendCommand(debuggee, 'Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Control',
      code: 'ControlLeft',
      windowsVirtualKeyCode: 17,
      nativeVirtualKeyCode: 17,
    });
  };
  const evalJson = async (expression, awaitPromise = false) => {
    ensureCurrent();
    const out = await chrome.debugger.sendCommand(debuggee, 'Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise,
    });
    return out?.result?.value || null;
  };
  const selectorCode = `[
    '[role="dialog"] div[data-testid="tweetTextarea_0"][contenteditable="true"]',
    '[role="dialog"] [data-testid="tweetTextarea_0"] div[contenteditable="true"]',
    'div[data-testid="tweetTextarea_0"][contenteditable="true"]',
    '[data-testid="tweetTextarea_0"] div[contenteditable="true"]',
    'div.public-DraftEditor-content[contenteditable="true"]',
    'div[contenteditable="true"][data-testid="tweetTextarea_0"]',
    'div[role="textbox"][data-testid="tweetTextarea_0"]',
    'div[role="textbox"][contenteditable="true"]',
  ]`;
  const stateExpr = `(() => {
    const editableSel = ${selectorCode};
    const visible = (el) => {
      if (!el) return false;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const findEditable = () => {
      for (const sel of editableSel) {
        const nodes = document.querySelectorAll(sel);
        for (const el of nodes) {
          if (visible(el)) return el;
        }
      }
      return null;
    };
    const findButton = () => {
      const buttonSel = [
        '[role="dialog"] [data-testid="tweetButton"]',
        '[data-testid="tweetButtonInline"]',
        '[data-testid="tweetButton"]',
      ];
      for (const sel of buttonSel) {
        const nodes = document.querySelectorAll(sel);
        for (const btn of nodes) {
          if (!visible(btn)) continue;
          const aria = btn.getAttribute('aria-disabled');
          const disabled = !!btn.disabled;
          const enabled = !disabled && aria !== 'true';
          return {
            enabled,
            disabled,
            ariaDisabled: aria || null,
            testId: btn.getAttribute('data-testid') || null,
          };
        }
      }
      return null;
    };
    const el = findEditable();
    const txt = (el?.innerText || el?.textContent || '').replace(/\\u200b/g, '').trim();
    // Whitespace collapsed (not removed: a lost space must show), emoji ignored (X may draw them as <img>).
    const norm = (v) => String(v || '').replace(/[\\u200b\\uFE0F\\u200D]/g, '').replace(/\\p{Extended_Pictographic}/gu, '').replace(/\\s+/g, ' ').trim();
    const btn = findButton();
    const statusNodes = [...document.querySelectorAll('[data-testid="toast"], [role="status"], [role="alert"]')];
    const statusText = statusNodes.map((n) => String(n.textContent || '').trim()).filter(Boolean).join(' | ');
    const toast = /post was sent|your post was sent|skickat|inlägg/i.test(statusText);
    const failureToast = /something went wrong|unable to post|can.?t post|couldn.?t send|failed/i.test(statusText.toLowerCase());
    const dialogButtonPresent = !!document.querySelector('[role="dialog"] [data-testid="tweetButton"]');
    const toastHref = statusNodes
      .flatMap((n) => [...n.querySelectorAll('a[href*="/status/"]')])
      .map((a) => a.getAttribute('href') || '')
      .find((h) => /\\/status\\/\\d+/.test(h)) || null;
    return {
      toastHref,
      hasEditable: !!el,
      textLen: txt.length,
      textNorm: norm(el?.innerText || el?.textContent).slice(0, 1200),
      textPreview: txt.slice(0, 80),
      buttonEnabled: !!btn?.enabled,
      buttonDisabled: btn?.disabled ?? null,
      buttonAria: btn?.ariaDisabled ?? null,
      buttonTestId: btn?.testId ?? null,
      toast,
      failureToast,
      statusText: statusText.slice(0, 220),
      dialogButtonPresent,
      docFocused: document.hasFocus(),
    };
  })();`;
  const prepExpr = `(() => {
    const editableSel = ${selectorCode};
    const visible = (el) => {
      if (!el) return false;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const findEditable = () => {
      for (const sel of editableSel) {
        const nodes = document.querySelectorAll(sel);
        for (const el of nodes) {
          if (visible(el)) return el;
        }
      }
      return null;
    };
    const el = findEditable();
    if (!el) return { ok: false, error: 'Compose textarea not found in debugger path' };
    el.focus();
    try {
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    } catch {
      /* ignore */
    }
    return { ok: true, docFocused: document.hasFocus() };
  })();`;
  const clickExpr = `(() => {
    const visible = (el) => {
      if (!el) return false;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const buttonSel = [
      '[role="dialog"] [data-testid="tweetButton"]',
      '[data-testid="tweetButtonInline"]',
      '[data-testid="tweetButton"]',
    ];
    for (const sel of buttonSel) {
      const nodes = document.querySelectorAll(sel);
      for (const btn of nodes) {
        if (!visible(btn)) continue;
        if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') continue;
        btn.click();
        return { clicked: true, testId: btn.getAttribute('data-testid') || null };
      }
    }
    // X often leaves aria-disabled=true with real text; force-click the dialog Post anyway.
    for (const sel of buttonSel) {
      const nodes = document.querySelectorAll(sel);
      for (const btn of nodes) {
        if (!visible(btn)) continue;
        btn.click();
        btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
        return { clicked: true, forced: true, testId: btn.getAttribute('data-testid') || null };
      }
    }
    return { clicked: false };
  })();`;
  // The page's own file input is the only attach path CDP can drive without a real file on disk.
  const attachMediaExpr = (files) => `(async () => {
    const files = ${JSON.stringify(files.slice(0, 4))};
    const input =
      // The modal composer sits after the inline one in the DOM: querySelector picked the inline input,
      // so the image went into the wrong composer and the tweet was posted text-only.
      document.querySelector('[role="dialog"] [data-testid="fileInput"]') ||
      document.querySelector('[data-testid="fileInput"]') ||
      document.querySelector('input[type="file"][accept*="image"]') ||
      document.querySelector('input[type="file"]');
    if (!input) return { attached: 0, error: 'file input not found' };
    const dt = new DataTransfer();
    let count = 0;
    for (const mf of files) {
      try {
        // fetch('data:...') is blocked by x.com's CSP (connect-src): decode the base64 by hand.
        const bin = atob(String(mf.dataUrl || '').split(',')[1] || '');
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
        const type = mf.type || 'image/jpeg';
        const blob = new Blob([bytes], { type });
        const ext = type.includes('video') ? 'mp4' : 'jpg';
        dt.items.add(new File([blob], 'xmcp-' + count + '.' + ext, { type }));
        count += 1;
      } catch {
        /* skip */
      }
    }
    if (!count) return { attached: 0 };
    input.files = dt.files;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    // X uploads the file before Post enables: wait for the preview (up to 10 s), not a fixed sleep.
    for (let t = 0; t < 25; t += 1) {
      await new Promise((r) => setTimeout(r, 400));
      if (document.querySelector('[data-testid="attachments"] img, [data-testid="attachments"] video')) break;
    }
    await new Promise((r) => setTimeout(r, 600));
    return { attached: count };
  })();`;

  try {
    ensureCurrent();
    await dbgAttach(debuggee);
    attached = true;
    await chrome.debugger.sendCommand(debuggee, 'Page.enable').catch(() => {});
    vlog('compose_debugger_attach_ok', { id: instruction.id, tabId });

    const prep = await evalJson(prepExpr);
    if (!prep?.ok) {
      return { submitted: false, error: prep?.error || 'Debugger prep failed', fillMethod: 'debugger' };
    }

    if (mediaFiles?.length) {
      const attachRes = await evalJson(attachMediaExpr(mediaFiles), true);
      vlog('compose_debugger_media', { id: instruction.id, attached: attachRes?.attached || 0, error: attachRes?.error || null });
      // Same rule as the MAIN-world path: never publish text-only when an image was requested.
      if (!attachRes?.attached) {
        return { submitted: false, error: `media attach failed: ${attachRes?.error || 'no file input or decode error'}`, fillMethod: 'debugger' };
      }
    }

    ensureCurrent();
    await chrome.debugger.sendCommand(debuggee, 'Input.insertText', { text: String(instruction.text || '') });

    // X's Draft.js can keep only the first character of an insertText and still enable Post, which
    // once published a lone "x". The button being enabled is not proof: the whole text has to match,
    // and hold steady while Draft.js commits it.
    const normText = (v) => String(v || '').replace(/[\u200b\uFE0F\u200D]/g, '').replace(/\p{Extended_Pictographic}/gu, '').replace(/\s+/g, ' ').trim();
    const wantNorm = normText(instruction.text);
    const composeMatches = (st) => !!st && st.textNorm === wantNorm
      && (wantNorm !== '' || !String(instruction.text || '').trim() || st.textLen > 0);
    const settleCompose = async (ms) => {
      let stable = 0;
      let st = null;
      for (let t = 0; t < ms; t += 100) {
        await new Promise((r) => setTimeout(r, 100));
        st = await evalJson(stateExpr);
        stable = composeMatches(st) && st.buttonEnabled ? stable + 1 : 0;
        if (stable >= 5) return st;
      }
      return st;
    };

    let state = await settleCompose(3000);
    if (!state?.buttonEnabled || !composeMatches(state)) {
      await evalJson(prepExpr);
      // Clear via trusted Ctrl+A, then Backspace.
      await sendControlCombo('a', 'KeyA', 65);
      ensureCurrent();
      await chrome.debugger.sendCommand(debuggee, 'Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Backspace',
        code: 'Backspace',
        windowsVirtualKeyCode: 8,
        nativeVirtualKeyCode: 8,
      });
      ensureCurrent();
      await chrome.debugger.sendCommand(debuggee, 'Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Backspace',
        code: 'Backspace',
        windowsVirtualKeyCode: 8,
        nativeVirtualKeyCode: 8,
      });
      for (const ch of String(instruction.text || '')) {
        await sendKey('keyDown', ch);
        await sendKey('keyUp', ch);
        await new Promise((r) => setTimeout(r, 25)); // unpaced keys outran Draft.js
      }
      state = await settleCompose(3000);
    }

    // Also when the editor is empty: Post is enabled for a bare quote or a media-only post.
    if (!composeMatches(state)) {
      return {
        submitted: false,
        error: `Compose text does not match the instruction (got ${state?.textNorm?.length ?? 0} of ${wantNorm.length} chars); not posting`,
        fillMethod: 'debugger',
        docFocused: prep.docFocused,
        debugState: state || null,
      };
    }

    if (state?.buttonEnabled) {
      clicked = true;
      const clickRes = await evalJson(clickExpr);
      clicked = !!clickRes?.clicked;
    } else if ((state?.textLen || 0) > 0) {
      clicked = true;
      await sendControlCombo('Enter', 'Enter', 13);
      await evalJson(clickExpr);
    }
    if (!clicked) {
      return {
        submitted: false,
        error: 'Post button stayed disabled after debugger input',
        fillMethod: 'debugger',
        docFocused: prep.docFocused,
        debugState: state || null,
      };
    }

    const needle = String(instruction.text || '').replace(/\s+/g, ' ').trim().slice(0, 32).toLowerCase();
    let verifyState = null;
    let submitted = false;
    for (let i = 0; i < 14; i++) {
      verifyState = await evalJson(stateExpr);
      if (verifyState?.failureToast) {
        return {
          submitted: false,
          error: `Debugger publish toast reported failure: ${verifyState.statusText || 'unknown'}`,
          fillMethod: 'debugger',
          docFocused: verifyState?.docFocused ?? prep.docFocused,
          debugState: verifyState || null,
        };
      }
      const preview = String(verifyState?.textPreview || '').replace(/\s+/g, ' ').trim().toLowerCase();
      const cleared = !verifyState?.textLen || /^what'?s happening/i.test(String(verifyState?.textPreview || ''));
      const keepsNeedle = needle && preview.includes(needle.slice(0, Math.min(needle.length, 24)));
      submitted = Boolean(verifyState?.toast || (cleared && !keepsNeedle));
      if (submitted) break;
      await new Promise((r) => setTimeout(r, 600));
    }

    return {
      filled: true,
      submitted,
      attemptedClick: true,
      fillMethod: 'debugger',
      docFocused: verifyState?.docFocused ?? prep.docFocused,
      tweetUrl: absoluteStatusUrl(verifyState?.toastHref),
      via: verifyState?.toast
        ? 'toast'
        : submitted
          ? 'compose-cleared'
          : 'unconfirmed',
      remainingText: verifyState?.textPreview || '',
    };
  } catch (err) {
    return {
      submitted: clicked ? null : false,
      attemptedClick: clicked,
      error: `Debugger path failed: ${String(err?.message || err)}`,
      fillMethod: 'debugger',
    };
  } finally {
    if (attached) {
      await dbgDetach(debuggee);
      vlog('compose_debugger_detach', { id: instruction.id, tabId });
    }
  }
}

// X's late-2026 layout ("xds" components) has no data-testid at all. Seen 2026-12-01.
async function isNewXUi(tabId) {
  const [r] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: async () => {
      for (let t = 0; t < 12000; t += 250) {
        if (document.querySelector('[data-testid="primaryColumn"], [data-testid="tweetTextarea_0"]')) return false;
        if (document.querySelector('[data-slot^="xds-"]')) return true;
        await new Promise((res) => setTimeout(res, 250));
      }
      return false;
    },
  });
  return !!r?.result;
}

// Compose on the new layout: a dialog with a plain <textarea> and a button labelled Post or Reply.
// post: /compose/post. reply: /compose/post?in_reply_to=<id>. quote: the post's repost menu, item Quote.
// Text goes in as trusted input (CDP insertText) and must match exactly before Post is clicked.
async function composeNewUi(tabId, instruction, mediaFiles, track, ensureCurrent) {
  const run = async (func, ...args) => (await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', args, func }))?.[0]?.result;
  const id = (String(instruction.tweetUrl || '').match(/status\/(\d+)/) || [])[1];
  if (instruction.communityId) {
    // We start on https://x.com/i/communities/<id>. Clicking its Post link opens /compose/post
    // with the community preselected (shown as an audience chip with a "Clear audience" button).
    // Refuse to post unless that chip is present and matches the community name (never "Everyone").
    const opened = await run(async () => {
      const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
      const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
      const titleName = document.title.replace(/^\(\d+\)\s*/, '').replace(/\s*Community\s*\/\s*X\s*$/i, '').replace(/\s*\/\s*X\s*$/i, '').trim();
      const headingNames = [...document.querySelectorAll('h1, h2')].map((el) => (el.innerText || '').trim()).filter((t) => t && !/timeline|keyboard shortcuts|what.?s happening|trending|who to follow/i.test(t));
      const expected = [...new Set([titleName, ...headingNames].filter(Boolean))];
      const postLink = document.querySelector('a[href="/compose/post"]');
      if (!postLink) return { ok: false, error: 'community page has no /compose/post link' };
      postLink.click();
      let dlg = null;
      for (let t = 0; t < 15000; t += 250) {
        dlg = document.querySelector('[role="dialog"]');
        if (dlg && dlg.querySelector('textarea')) break;
        await sleep(250);
      }
      if (!dlg?.querySelector('textarea')) return { ok: false, error: 'community composer did not open' };
      // Walk up from the "Clear audience" button until we find its label container (still inside dialog).
      let clearBtn = null;
      for (let t = 0; t < 4000; t += 200) {
        clearBtn = dlg.querySelector('button[aria-label="Clear audience"], button[aria-label*="clear audience" i]');
        if (clearBtn) break;
        await sleep(200);
      }
      if (!clearBtn) return { ok: false, error: 'Community post refused: composer has no preselected community audience chip ("Clear audience" missing)' };
      let chipText = '';
      let matched = false;
      let node = clearBtn.parentElement;
      const samples = [];
      for (let depth = 0; depth < 5 && node && node !== dlg; depth += 1) {
        const txt = (node.innerText || '').replace(/\s+/g, ' ').trim();
        if (txt && txt.length <= 160) {
          samples.push(txt);
          if (!chipText) chipText = txt;
          const nTxt = norm(txt);
          if (expected.some((name) => { const n = norm(name); return n && nTxt.includes(n); })) {
            chipText = txt;
            matched = true;
            break;
          }
        }
        node = node.parentElement;
      }
      const normChip = norm(chipText);
      if (!normChip || /\b(everyone|alla)\b/i.test(chipText)) {
        return { ok: false, error: `Community post refused: composer audience is "${chipText || 'unknown'}", not the community` };
      }
      // On X's late-2026 UI the community chip reads "Posting to Community" alongside the Clear audience button;
      // also accept a direct match with the community name if present on an ancestor container.
      const isPostingToCommunity = /^posting to community\b/i.test(chipText);
      if (!matched && expected.length > 0 && !isPostingToCommunity) {
        return { ok: false, error: `Community post refused: composer audience "${chipText}" did not match community (${expected.slice(0, 3).join(', ')})` };
      }
      return { ok: true, audience: chipText };
    });
    if (!opened?.ok) throw new Error(opened?.error || 'Community composer did not open safely');
  }
  if (instruction.type === 'reply') {
    await chrome.tabs.update(tabId, { url: `https://x.com/compose/post?in_reply_to=${id}` });
    await waitTabComplete(tabId);
    await assertNoChallenge(tabId);
  } else if (instruction.type === 'quote') {
    const opened = await run(async (sid) => {
      const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
      for (let t = 0; t < 15000; t += 250) {
        const art = [...document.querySelectorAll(`a[href$="/status/${sid}"]`)].filter((a) => !a.closest('[data-slot="embedded-tweet-frame"]'))
          .map((a) => a.closest('article')).find((a) => a && !a.parentElement?.closest('article'));
        const btn = art && [...art.querySelectorAll('[data-engagement-action="retweet"] button')].find((b) => b.closest('article') === art);
        if (btn) {
          btn.click();
          for (let u = 0; u < 5000; u += 200) {
            const item = [...document.querySelectorAll('[role="menuitem"]')].find((m) => /^quote$/i.test((m.innerText || '').trim()));
            if (item) { item.click(); return { ok: true }; }
            await sleep(200);
          }
          return { ok: false, menu: [...document.querySelectorAll('[role="menuitem"]')].map((m) => (m.innerText || '').trim()) };
        }
        await sleep(250);
      }
      return { ok: false };
    }, id);
    if (!opened?.ok) throw new Error(`Quote composer did not open${opened?.menu ? ` (menu: ${JSON.stringify(opened.menu)})` : ''}`);
  }
  ensureCurrent();
  const ready = await run(async () => {
    for (let t = 0; t < 15000; t += 250) {
      if (document.querySelector('[role="dialog"] textarea')) return true;
      await new Promise((res) => setTimeout(res, 250));
    }
    return false;
  });
  if (!ready) throw new Error(`New X composer did not open (no dialog textarea for ${instruction.type})`);
  // The button names the action: a reply composer that says Post means X dropped in_reply_to.
  const buttonRe = instruction.type === 'reply' ? '^reply$' : '^post$';
  if (instruction.type === 'quote') {
    // X no longer puts a link to the quoted post in the composer: accept the link, or the quote_tweet_id in the URL plus a quoted card that shows the author's handle.
    const handle = (String(instruction.tweetUrl || '').match(/(?:x|twitter)\.com\/([^/]+)\/status/) || [])[1] || '';
    const card = await run((sid, h) => !!document.querySelector(`[role="dialog"] a[href*="/status/${sid}"], [role="dialog"] [data-href*="/status/${sid}"]`)
      || (location.href.includes(`quote_tweet_id=${sid}`) && !!h && [...document.querySelectorAll('[role="dialog"] article')].some((a) => (a.innerText || '').toLowerCase().includes(`@${h.toLowerCase()}`))), id, handle);
    if (!card) throw new Error('Quote composer opened without the quoted post; not posting');
  }
  if (instruction.mediaUrls?.length && (mediaFiles?.length || 0) !== Math.min(4, instruction.mediaUrls.length)) {
    throw new Error(`only ${mediaFiles?.length || 0} of ${instruction.mediaUrls.length} media files could be loaded; not posting`);
  }

  if (mediaFiles?.length) {
    const att = await run(async (files) => {
      const dlg = document.querySelector('[role="dialog"]');
      const input = dlg?.querySelector('input[type="file"]');
      if (!input) return { error: 'no file input in the composer' };
      const shown = () => dlg.querySelectorAll('img, video').length;
      const previews = () => dlg.querySelectorAll('img[src^="blob:"], video').length;
      const before = shown();
      const dt = new DataTransfer();
      files.forEach((mf, i) => {
        // fetch('data:...') is blocked by x.com's CSP: decode by hand.
        const bin = atob(String(mf.dataUrl || '').split(',')[1] || '');
        const bytes = new Uint8Array(bin.length);
        for (let k = 0; k < bin.length; k += 1) bytes[k] = bin.charCodeAt(k);
        const type = mf.type || 'image/jpeg';
        dt.items.add(new File([bytes], `media-${i}.${type.includes('video') ? 'mp4' : type.split('/')[1] || 'jpg'}`, { type }));
      });
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      for (let t = 0; t < 60000; t += 500) {
        // X's composer empties the input once it has taken the files, so only the previews tell.
        if (previews() >= files.length || shown() >= before + files.length) return { attached: files.length };
        await new Promise((res) => setTimeout(res, 500));
      }
      return { error: `media preview did not appear (${shown() - before} of ${files.length})` };
    }, mediaFiles.slice(0, 4));
    // never publish text-only when media was asked for
    if (!att?.attached) throw new Error(`media attach failed: ${att?.error || 'unknown'}`);
  }

  ensureCurrent();
  await run(() => { const ta = document.querySelector('[role="dialog"] textarea'); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); });
  const text = String(instruction.text || '');
  await chrome.debugger.sendCommand({ tabId }, 'Input.insertText', { text });
  const state = (want, re) => run((w, r) => {
    const ta = document.querySelector('[role="dialog"] textarea');
    const norm = (v) => String(v || '').replace(/\r\n/g, '\n').trim();
    const btn = [...document.querySelectorAll('[role="dialog"] button')].find((b) => new RegExp(r, 'i').test((b.innerText || '').trim()));
    return { open: !!ta, matches: !!ta && norm(ta.value) === norm(w), value: ta ? ta.value.slice(0, 80) : null, enabled: !!btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true', button: btn ? btn.innerText.trim() : null };
  }, want, re);
  // Video uploads keep Post disabled until processed: wait up to 2 minutes for a steady match + enabled.
  let st = null;
  for (let t = 0, stable = 0; t < 120000 && stable < 3; t += 300) {
    await new Promise((res) => setTimeout(res, 300));
    st = await state(text, buttonRe);
    stable = st?.matches && st.enabled ? stable + 1 : 0;
    if (!st?.matches && t > 4000) break;
  }
  if (!st?.matches) throw new Error(`Compose text does not match the instruction (composer has ${JSON.stringify(st?.value)}); not posting`);
  if (!st.button) throw new Error(`no ${instruction.type === 'reply' ? 'Reply' : 'Post'} button in the composer; not posting`);
  if (!st.enabled) throw new Error(`${st.button} button stayed disabled; not posting`);

  await assertNoChallenge(tabId);
  ensureCurrent();
  track.attemptedClick = true;
  const sent = await run(async (skipId, re) => {
    const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
    const alertsText = () => [...document.querySelectorAll('[role="status"], [role="alert"]')].map((n) => (n.innerText || '').trim()).join(' | ');
    const before = alertsText();
    const btn = [...document.querySelectorAll('[role="dialog"] button')].find((b) => new RegExp(re, 'i').test((b.innerText || '').trim()));
    btn.click();
    const statusLink = () => [...document.querySelectorAll('[role="status"] a[href*="/status/"], [role="alert"] a[href*="/status/"]')]
      .map((a) => (a.getAttribute('href') || '').split('?')[0]).find((h) => /\/status\/\d+$/.test(h) && !h.endsWith(`/status/${skipId}`));
    for (let t = 0; t < 20000; t += 250) {
      const alerts = alertsText();
      // only text that appeared after the click; X refused it, so nothing was posted
      if (alerts !== before && /something went wrong|try again|couldn.?t|unable to|already said that/i.test(alerts.replace(before, ''))) return { submitted: false, error: `X said: ${alerts.slice(0, 200)}` };
      if (!document.querySelector('[role="dialog"] textarea')) {
        for (let u = 0; u < 5000 && !statusLink(); u += 250) await sleep(250);
        const href = statusLink();
        return { submitted: true, tweetUrl: href ? (href.startsWith('http') ? href : `https://x.com${href}`) : null };
      }
      await sleep(250);
    }
    return { submitted: null, error: 'composer still open 20s after clicking; not confirmed' };
  }, id || '', buttonRe);
  track.submitted = sent?.submitted === true;
  if (!sent?.submitted) throw new Error(sent?.error || 'publish not confirmed');
  return { submitted: true, attemptedClick: true, tweetUrl: sent.tweetUrl, via: 'new-layout' };
}

function absoluteStatusUrl(href) {
  const raw = String(href || '').split('?')[0];
  if (!/\/status\/\d+/.test(raw)) return null;
  return raw.startsWith('http') ? raw : `https://x.com${raw}`;
}

async function fetchMediaFiles(urls = []) {
  const files = [];
  for (const raw of (urls || []).slice(0, 4)) {
    const url = String(raw || '').trim();
    if (!url) continue;
    try {
      const res = await fetch(url, { credentials: 'omit' });
      if (!res.ok) continue;
      const blob = await res.blob();
      const maxBytes = blob.type.includes('video') ? 15 * 1024 * 1024 : 5 * 1024 * 1024;
      if (blob.size > maxBytes) continue;
      const buf = await blob.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let binary = '';
      for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
      const type = blob.type || (url.includes('video') ? 'video/mp4' : 'image/jpeg');
      files.push({ type, dataUrl: `data:${type};base64,${btoa(binary)}` });
    } catch {
      /* skip unreachable media */
    }
  }
  return files;
}

// Click Post on the current x.com page and wait for the modal composer. For a community post,
// refuse unless the composer's audience is the community.
async function openModalComposer(tabId, instruction, ensureCurrent) {
  await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    args: [!!instruction.communityId],
    func: (forCommunity) => {
      const pick = (...sels) => {
        for (const s of sels) {
          const el = document.querySelector(s);
          if (el) return el;
        }
        return null;
      };
      // Community pages: prefer in-page Post CTA so the composer binds community_id.
      const btn = forCommunity
        ? pick(
          '[data-testid="communityAppBarCreateTweet"]',
          '[data-testid="community-create-tweet"]',
          'a[href="/compose/post"]',
          '[data-testid="SideNav_NewTweet_Button"]',
        )
        : pick(
          '[data-testid="SideNav_NewTweet_Button"]',
          'a[href="/compose/post"]',
          'a[href="/compose/tweet"]',
        );
      btn?.click();
    },
  });
  // Wait for the modal composer (not the home inline box).
  const opened = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      for (let i = 0; i < 40; i++) {
        const el = document.querySelector(
          '[role="dialog"] [data-testid="tweetTextarea_0"], [role="dialog"] div[contenteditable="true"]',
        );
        if (el) return true;
        await sleep(200);
      }
      return false;
    },
  });
  if (!opened?.[0]?.result) {
    await new Promise((r) => setTimeout(r, 800));
  }
  if (instruction.communityId) {
    // X preselects the community when Post is clicked on its page. If that ever stops
    // working the composer says "Everyone" and the post would go to the main timeline.
    ensureCurrent();
    const audience = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => {
        const pill = document.querySelector(
          '[role="dialog"] [aria-label="Choose audience"], [role="dialog"] button[aria-label*="audience" i]',
        );
        return pill ? (pill.innerText || '').trim() : null;
      },
    });
    const label = audience?.[0]?.result;
    if (!label || /^(everyone|alla)$/i.test(label)) {
      throw new Error(`Community post refused: composer audience is "${label || 'unknown'}", not the community`);
    }
  }
}

/**
 * `track` is owned by the caller so it survives a timeout/throw: it records whether a Post click may
 * have been sent (attemptedClick) and whether publish was confirmed, for the error ack.
 */
async function runOnXContent(instruction, generation = instructionGeneration, track = {}) {
  const isCurrent = () => generation === instructionGeneration;
  const ensureCurrent = () => {
    if (!isCurrent()) throw new Error('Superseded');
  };
  let tab = await findXTab();
  let ownedTabId = null;
  let workerUrl = null;
  let newUi = false;
  const isScrape =
    instruction.type === 'scrape_search' || instruction.type === 'scrape_feed' || instruction.type === 'discover_communities';
  const isCompose = instruction.type === 'post' || instruction.type === 'reply' || instruction.type === 'quote';
  const wantsMedia = instruction.type === 'post' || instruction.type === 'reply';

  // Keep base64 off the instruction: it is logged and echoed back to the server.
  const mediaFiles = isCompose && wantsMedia && instruction.mediaUrls?.length
    ? await fetchMediaFiles(instruction.mediaUrls)
    : null;

  try {
    ensureCurrent();
    if (instruction.type === 'scrape_search' && instruction.searchUrl) {
      const local = /127\.0\.0\.1|localhost/.test(instruction.searchUrl);
      if (local && tab?.id && !tab.url?.includes('compose-mock.html')) {
        await navigateTab(tab.id, instruction.searchUrl, 1500);
        tab = (await chrome.tabs.get(tab.id)) || tab;
      } else {
        tab = await openTab(instruction.searchUrl, 1500);
        ownedTabId = tab.id;
      }
    } else if ((instruction.type === 'scrape_feed' || instruction.type === 'discover_communities') && instruction.searchUrl) {
      const local = /127\.0\.0\.1|localhost/.test(instruction.searchUrl);
      if (local && tab?.id && !tab.url?.includes('compose-mock.html')) {
        await navigateTab(tab.id, instruction.searchUrl, 1500);
        tab = (await chrome.tabs.get(tab.id)) || tab;
      } else {
        tab = await openTab(instruction.searchUrl, 1500);
        ownedTabId = tab.id;
        // A hidden tab never loads more timeline on scroll: deep scrapes stop at the first screen.
        await holdFocusEmulation(tab.id).catch(() => {});
      }
    } else if (isCompose) {
      // Without a target, every compose path below ends up on the home composer.
      if (instruction.type !== 'post' && !instruction.tweetUrl) {
        throw new Error(`${instruction.type} instruction has no tweetUrl`);
      }
      workerUrl = await resolveComposeUrl(instruction);
      const isMock = /compose-mock\.html|127\.0\.0\.1|localhost/.test(workerUrl);
      // One path for live X and the mock fixture: a background tab with focus emulation, so the
      // user's tab and focus are untouched and e2e exercises what production runs.
      ensureCurrent();
      tab = (await openWorkerTab(workerUrl, isMock ? 1500 : 2800, generation)).tab;
      ownedTabId = tab.id;
      newUi = !isMock && await isNewXUi(tab.id);
      if (instruction.type === 'post' && instruction.communityId && !newUi) {
        // The community page has no inline composer: open it (and check its audience) here too.
        await openModalComposer(tab.id, instruction, ensureCurrent);
      }
    } else if (!tab?.id) {
      throw new Error('No X tab open: open x.com in a tab first');
    }

    if (!tab?.id) throw new Error('No X tab available for instruction');

    const needsForce = isScrape || isCompose;
    ensureCurrent();
    await ensureContentScript(tab.id, { force: needsForce });

    if (isCompose && newUi) {
      track.composeStarted = true;
      track.clickKnown = true;
      const result = await composeNewUi(tab.id, instruction, mediaFiles, track, ensureCurrent);
      return { ok: true, result: { ...result, workerUrl } };
    }

    // Post/reply compose must run in the page MAIN world so Draft.js enables Post.
    if (isCompose) {
      // From here a click may be sent at any moment; until the page reports back it is unknown.
      track.composeStarted = true;
      track.clickKnown = false;
      vlog('compose_main_inject_start', {
        id: instruction.id,
        tabId: tab.id,
        workerUrl,
        textLen: String(instruction.text || '').length,
      });
      const injResults = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: 'MAIN',
        args: [{
          type: instruction.type,
          text: instruction.text || '',
          mediaFiles,
        }],
        func: async (instr) => {
          // A throw here surfaces as an opaque injection error, so every failure returns instead.
          const run = async () => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          // Ported from content.js detectBlocker: never type into a challenged session.
          const blockerRe = /unusual activity|verify your identity|account.*locked|try again later/i;
          const detectBlocker = () => {
            for (const sel of ['[data-testid="ocfErrorText"]', '[data-testid="errorDetail"]']) {
              const el = document.querySelector(sel);
              if (el && (el.innerText || el.textContent || '').trim()) {
                return 'Unusual activity warning detected';
              }
            }
            const roots = document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="alert"], [data-testid="toast"]');
            for (const el of roots) {
              if (el.closest('article') || el.querySelector('article, textarea, [contenteditable="true"]')) continue; // user-written text
              const text = (el.innerText || el.textContent || '').trim();
              if (text && text.length < 800 && blockerRe.test(text)) {
                return 'Unusual activity warning detected';
              }
            }
            return null;
          };
          // X's success toast carries a "View" link to the tweet we just published.
          const publishedTweetUrl = async (attempts = 1) => {
            for (let i = 0; i < attempts; i++) {
              if (i) await sleep(400);
              const href = [...document.querySelectorAll('[data-testid="toast"], [role="status"], [role="alert"]')]
                .flatMap((n) => [...n.querySelectorAll('a[href*="/status/"]')])
                .map((a) => a.getAttribute('href') || '')
                .find((h) => /\/status\/\d+/.test(h));
              if (href) {
                const clean = href.split('?')[0];
                return clean.startsWith('http') ? clean : `https://x.com${clean}`;
              }
            }
            return null;
          };
          const attachMedia = async (mediaFiles) => {
            if (!mediaFiles?.length) return 0;
            const input =
              // The modal composer sits after the inline one in the DOM: querySelector picked the inline input,
              // so the image went into the wrong composer and the tweet was posted text-only.
              document.querySelector('[role="dialog"] [data-testid="fileInput"]') ||
              document.querySelector('[data-testid="fileInput"]') ||
              document.querySelector('input[type="file"][accept*="image"]') ||
              document.querySelector('input[type="file"]');
            if (!input) return 0;
            const dt = new DataTransfer();
            let count = 0;
            for (const mf of mediaFiles.slice(0, 4)) {
              try {
                // fetch('data:...') is blocked by x.com's CSP (connect-src): decode the base64 by hand.
                const bin = atob(String(mf.dataUrl || '').split(',')[1] || '');
                const bytes = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
                const type = mf.type || 'image/jpeg';
                const blob = new Blob([bytes], { type });
                const ext = type.includes('video') ? 'mp4' : 'jpg';
                dt.items.add(new File([blob], `xmcp-${count}.${ext}`, { type }));
                count += 1;
              } catch {
                /* skip */
              }
            }
            if (!count) return 0;
            input.files = dt.files;
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
            // X uploads the file before Post enables: wait for the preview (up to 10 s), not a fixed sleep.
            for (let t = 0; t < 25; t += 1) {
              await sleep(400);
              if (document.querySelector('[data-testid="attachments"] img, [data-testid="attachments"] video')) break;
            }
            await sleep(600);
            return count;
          };
          const dialogEditableSel = [
            '[role="dialog"] div[data-testid="tweetTextarea_0"][contenteditable="true"]',
            '[role="dialog"] [data-testid="tweetTextarea_0"] div[contenteditable="true"]',
            '[role="dialog"] div.public-DraftEditor-content[contenteditable="true"]',
            '[role="dialog"] div[role="textbox"][contenteditable="true"]',
          ];
          const anyEditableSel = [
            ...dialogEditableSel,
            'div[data-testid="tweetTextarea_0"][contenteditable="true"]',
            '[data-testid="tweetTextarea_0"] div[contenteditable="true"]',
            'div.public-DraftEditor-content[contenteditable="true"]',
            'div[contenteditable="true"][data-testid="tweetTextarea_0"]',
            'div[role="textbox"][data-testid="tweetTextarea_0"]',
            'div[role="textbox"][contenteditable="true"]',
          ];
          const findEditable = (preferDialog = instr.type === 'post') => {
            const list = preferDialog ? [...dialogEditableSel, ...anyEditableSel] : anyEditableSel;
            for (const sel of list) {
              const el = document.querySelector(sel);
              if (el) return el;
            }
            return null;
          };
          // Quote composes only in the (visible) dialog: a tweet page's inline reply box is
          // also an editable, and typing a quote there publishes it as a reply.
          const quoteEditable = () =>
            dialogEditableSel.map((sel) => document.querySelector(sel))
              .find((el) => el && el.getClientRects().length > 0) || null;
          const anyPostButton = () =>
            document.querySelector('[role="dialog"] [data-testid="tweetButton"]') ||
            document.querySelector('[data-testid="tweetButtonInline"]') ||
            document.querySelector('[data-testid="tweetButton"]');
          const enabledBtn = () =>
            document.querySelector('[role="dialog"] [data-testid="tweetButton"]:not([aria-disabled="true"])') ||
            document.querySelector('[data-testid="tweetButtonInline"]:not([aria-disabled="true"])') ||
            document.querySelector('[data-testid="tweetButton"]:not([aria-disabled="true"])');
          const placeCaret = (el) => {
            el.focus();
            try {
              const range = document.createRange();
              range.selectNodeContents(el);
              range.collapse(false);
              const sel = window.getSelection();
              sel.removeAllRanges();
              sel.addRange(range);
            } catch {
              /* ignore */
            }
          };
          const clearEditor = (el) => {
            placeCaret(el);
            document.execCommand('selectAll', false, null);
            el.dispatchEvent(new InputEvent('beforeinput', {
              bubbles: true,
              cancelable: true,
              composed: true,
              inputType: 'deleteByCut',
              data: null,
            }));
            document.execCommand('delete', false, null);
          };
          // Prefer paste (Draft.js listens for paste). Fall back to char typing.
          const pasteText = (el, text) => {
            placeCaret(el);
            const dt = new DataTransfer();
            dt.setData('text/plain', text);
            el.dispatchEvent(new ClipboardEvent('paste', {
              bubbles: true,
              cancelable: true,
              clipboardData: dt,
            }));
          };
          const typeText = async (el, text) => {
            placeCaret(el);
            for (const ch of text) {
              el.dispatchEvent(new InputEvent('beforeinput', {
                bubbles: true,
                cancelable: true,
                composed: true,
                inputType: 'insertText',
                data: ch,
              }));
              document.execCommand('insertText', false, ch);
              await sleep(18 + Math.floor(Math.random() * 18)); // 4-12 ms outran Draft.js and X published a truncated tweet
            }
          };
          // Whole text, not a prefix: a half-applied paste used to pass a 24-char check and get published.
          // Whitespace collapsed (not removed: a lost space must show), emoji ignored (X may draw them as <img>).
          const squash = (v) => String(v || '').replace(/[\u200b\uFE0F\u200D]/g, '').replace(/\p{Extended_Pictographic}/gu, '').replace(/\s+/g, ' ').trim();
          const editorHasText = (el, text) => {
            if (!String(text || '').trim()) return false;
            const want = squash(text);
            return want ? squash(el.innerText || el.textContent) === want : (el.innerText || '').trim().length > 0;
          };
          // Draft.js applies a paste asynchronously. Poll until it settles instead of a fixed sleep, so a late
          // paste can never land on top of the fallback typing (that interleaved characters).
          // Must match on 8 polls in a row: Draft.js may still be committing (or rewriting) its own state after the DOM looks right.
          const settled = async (el, text, ms, extra = () => true) => {
            let stable = 0;
            for (let t = 0; t < ms; t += 100) {
              await sleep(100);
              stable = editorHasText(el, text) && extra() ? stable + 1 : 0;
              if (stable >= 8) return true;
            }
            return false;
          };
          // X often paints text while leaving aria-disabled=true. Trust editor content.
          const fillEditor = async (el, text) => {
            clearEditor(el);
            await sleep(80);
            pasteText(el, text);
            if (await settled(el, text, 2600)) return 'paste';
            clearEditor(el);
            await sleep(80);
            await typeText(el, text);
            if (await settled(el, text, 3600)) return 'type';
            return null;
          };

          const blocker = detectBlocker();
          if (blocker) return { submitted: false, blocked: true, error: blocker };

          if (instr.type === 'reply' && !findEditable(false)) {
            const replyBtn =
              document.querySelector('[data-testid="reply"]') ||
              document.querySelector('[aria-label^="Reply"]');
            if (replyBtn) replyBtn.click();
            for (let i = 0; i < 40 && !findEditable(false); i++) await sleep(250);
          }
          if (instr.type === 'quote' && !quoteEditable()) {
            const retweetBtn =
              document.querySelector('[data-testid="retweet"]') ||
              document.querySelector('[data-testid="unretweet"]') ||
              document.querySelector('[aria-label*="Repost"]');
            if (retweetBtn) retweetBtn.click();
            await sleep(500);
            const quoteBtn =
              document.querySelector('[data-testid="quoteTweet"]') ||
              [...document.querySelectorAll('[role="menuitem"], a, button, div[role="button"]')]
                .find((el) => /quote/i.test(`${el.getAttribute('aria-label') || ''} ${el.textContent || ''}`));
            if (quoteBtn) quoteBtn.click();
            for (let i = 0; i < 40 && !quoteEditable(); i++) await sleep(250);
          }
          if (instr.type === 'post') {
            for (let i = 0; i < 25 && !findEditable(true); i++) await sleep(200);
          }
          let el = instr.type === 'quote' ? quoteEditable() : findEditable(instr.type === 'post');
          if (!el) {
            return {
              submitted: false,
              error: instr.type === 'quote' ? 'Quote composer did not open' : 'Compose textarea not found in MAIN world',
            };
          }

          let mediaAttached = 0;

          if (instr.mediaFiles?.length) {

            mediaAttached = await attachMedia(instr.mediaFiles);

            if (!mediaAttached) return { submitted: false, error: 'media attach failed: no file input or decode error' };

          }

          const docFocused = document.hasFocus();
          let fillMethod = await fillEditor(el, instr.text);
          if (!fillMethod) {
            el = (instr.type === 'quote' ? quoteEditable() : findEditable(instr.type === 'post')) || el;
            fillMethod = await fillEditor(el, instr.text);
          }
          if (!fillMethod) {
            return {
              filled: false,
              submitted: false,
              needsFocus: !docFocused,
              docFocused,
              fillMethod,
              error: 'Post stayed disabled after fill (Draft.js did not accept text)',
            };
          }

          placeCaret(el);
          el.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Enter',
            code: 'Enter',
            keyCode: 13,
            which: 13,
            ctrlKey: true,
            metaKey: true,
            bubbles: true,
            cancelable: true,
          }));
          await sleep(350);
          let button = enabledBtn() || anyPostButton();
          if (button) {
            button.focus?.();
            button.click();
            if (button.getAttribute('aria-disabled') === 'true') {
              button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
            }
          }

          const needle = String(instr.text || '').slice(0, Math.min(28, instr.text.length));
          let text = '';
          let dialogGone = false;
          let toast = false;
          let cleared = false;
          let stillHasOurs = false;
          for (let i = 0; i < 12; i++) {
            await sleep(400);
            const still = findEditable(instr.type === 'post');
            text = (still?.innerText || still?.textContent || '').replace(/\u200b/g, '').trim();
            dialogGone = !document.querySelector('[role="dialog"] [data-testid="tweetButton"]');
            toast = [...document.querySelectorAll('[data-testid="toast"], [role="status"]')]
              .some((n) => /post was sent|your post was sent|skickat|inlägg/i.test(n.textContent || ''));
            cleared = !text || /^what'?s happening/i.test(text);
            stillHasOurs = needle && text.includes(needle);
            if (toast || dialogGone || (cleared && !stillHasOurs)) break;
          }
          const mockCleared = cleared && !stillHasOurs;
          if (!toast && !dialogGone && !mockCleared && stillHasOurs) {
            const norm = (v) => String(v || '').replace(/[\u200b\uFE0F\u200D]/g, '').replace(/\s+/g, ' ').trim();
            return {
              filled: true,
              submitted: false,
              attemptedClick: true,
              // Evidence for the caller: may a second submit path run, or is the post possibly live?
              composeHasFullText: norm(text) === norm(instr.text),
              toast,
              postEnabled: !!enabledBtn(),
              fillMethod,
              docFocused,
              error: 'Post click did not clear compose — tweet may not have published',
            };
          }
          return {
            filled: true,
            submitted: true,
            attemptedClick: true,
            mediaAttached,
            fillMethod,
            docFocused,
            tweetUrl: await publishedTweetUrl(toast ? 5 : /x\.com|twitter\.com/.test(location.hostname) ? 20 : 1),
            via: toast ? 'toast' : dialogGone ? 'compose-cleared' : cleared ? 'placeholder' : 'clicked',
            remainingText: text.slice(0, 80),
          };
          };
          try {
            return await run();
          } catch (err) {
            return { submitted: false, error: String(err?.message || err) };
          }
        },
      });
      if (!Array.isArray(injResults) || !injResults[0]) {
        throw new Error('Compose frame navigated before publish confirmation');
      }
      let inj = injResults[0];
      if (inj?.error) throw new Error(inj.error.message || String(inj.error));
      let result = inj?.result;
      track.clickKnown = true;
      track.attemptedClick = !!result?.attemptedClick;
      track.submitted = result?.submitted === true;

      if (result?.blocked) {
        throw new Error(result.error || 'Unusual activity warning detected');
      }
      // No quote dialog: the fallbacks below would type into the inline reply box instead.
      if (instruction.type === 'quote' && result?.error === 'Quote composer did not open') {
        throw new Error(result.error);
      }

      // Paste/type failed (or empty result): trusted debugger input. If a Post click was already
      // attempted, a second submit may only run when the compose proves the text is still unsent
      // (full text present, no success toast, Post still enabled); otherwise the first click may
      // have published and a retry would double-post.
      if (!result?.submitted) {
        const unsentProven = !result?.attemptedClick
          || (result.composeHasFullText && !result.toast && result.postEnabled);
        if (!unsentProven) {
          vlog('compose_retry_blocked_double_post', {
            id: instruction.id,
            composeHasFullText: !!result.composeHasFullText,
            toast: !!result.toast,
            postEnabled: !!result.postEnabled,
          });
          result = { ...result, submitted: null };
          track.submitted = null;
        } else {
          ensureCurrent();
          track.clickKnown = false;
          const dbg = await tryComposeViaDebugger(tab.id, instruction, { isCurrent, mediaFiles });
          track.clickKnown = true;
          track.attemptedClick = track.attemptedClick || !!dbg?.attemptedClick;
          track.submitted = dbg?.submitted === true;
          if (dbg?.submitted) {
            result = { ...dbg, debuggerUsed: true, attemptedClick: true };
          } else {
            vlog('compose_debugger_retry_failed', {
              id: instruction.id,
              error: dbg?.error || null,
              fillMethod: dbg?.fillMethod || null,
              priorError: result?.error || null,
              docFocused: result?.docFocused ?? null,
              debugState: dbg?.debugState || null,
            });
            if (!result) result = dbg || { submitted: false, error: 'MAIN inject returned empty' };
            else if (dbg?.attemptedClick) result = { ...result, attemptedClick: true, submitted: null, error: dbg.error || result.error };
          }
        }
      }

      vlog('compose_main_inject_result', {
        id: instruction.id,
        submitted: result?.submitted,
        filled: result?.filled,
        fillMethod: result?.fillMethod || null,
        debuggerUsed: !!result?.debuggerUsed,
        docFocused: result?.docFocused,
        focusStolen: !!result?.focusStolen,
        blocked: !!result?.blocked,
        error: result?.error || null,
        tweetUrl: result?.tweetUrl || null,
        remainingText: result?.remainingText || null,
        mediaUrls: instruction.mediaUrls?.length || 0,
        mediaFiles: mediaFiles?.length || 0,
        mediaAttached: result?.mediaAttached ?? null,
      });
      if (!result?.submitted) {
        throw new Error(result?.error || 'Publish not confirmed (no submitted result)');
      }
      return { ok: true, result: { tweetUrl: null, ...result, workerUrl } };
    }

    let response;
    ensureCurrent();
    try {
      response = await chrome.tabs.sendMessage(tab.id, {
        type: 'execute',
        instruction,
      });
    } catch (err) {
      const msg = String(err?.message || err);
      if (!/message channel closed|Receiving end does not exist/i.test(msg)) throw err;
      await new Promise((r) => setTimeout(r, 1200));
      await ensureContentScript(tab.id, { force: true });
      response = await chrome.tabs.sendMessage(tab.id, {
        type: 'execute',
        instruction,
      });
    }
    if (!response?.ok) {
      throw new Error(response?.error || 'Content script failed');
    }
    if (isCompose && workerUrl) {
      return { ...response, result: { ...(response.result || response), workerUrl } };
    }
    return response;
  } finally {
    if (tab?.id != null) await releaseFocusEmulation(tab.id);
    if (ownedTabId) await releaseFocusEmulation(ownedTabId);
    if (ownedTabId) await chrome.tabs.remove(ownedTabId).catch(() => {});
  }
}

// Trusted click through the debugger the worker tab holds: X's new engagement buttons ignore element.click().
async function cdpClick(tabId, { x, y }) {
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 });
  }
}

// In-page (serialized, no outer scope): the like/repost button of the post itself, scrolled into view.
function locateEngagement(sid, type) {
  const own = (a) => !a.closest('[data-slot="embedded-tweet-frame"]');
  const art = [...document.querySelectorAll('article[data-testid="tweet"]')].find((a) => a.querySelector(`a[href$="/status/${sid}"] time`))
    || [...document.querySelectorAll(`a[href$="/status/${sid}"]`)].filter(own).map((a) => a.closest('article')).find((a) => a && !a.parentElement?.closest('article'));
  if (!art) return null;
  const [onId, offId, act] = type === 'repost' ? ['retweet', 'unretweet', 'retweet'] : ['like', 'unlike', 'like'];
  const b = art.querySelector(`[data-testid="${onId}"], [data-testid="${offId}"]`)
    || [...art.querySelectorAll(`[data-engagement-action="${act}"] button`)].find((x) => x.closest('article') === art);
  if (!b) return null;
  b.scrollIntoView({ block: 'center', behavior: 'instant' });
  const r = b.getBoundingClientRect();
  const x = r.x + r.width / 2;
  const y = r.y + r.height / 2;
  // only click when the button itself is what sits under the point (not a header, overlay or mid-scroll)
  const top = document.elementFromPoint(x, y);
  return { x, y, hit: !!top && (b === top || b.contains(top)), on: b.getAttribute('data-testid') === offId || b.getAttribute('aria-pressed') === 'true', label: b.getAttribute('aria-label'), vw: innerWidth, vh: innerHeight, topTag: top ? `${top.tagName}.${top.getAttribute('data-slot') || ''}` : null };
}

function locateMenuItem(pattern) {
  const re = new RegExp(pattern, 'i');
  const m = [...document.querySelectorAll('[role="menuitem"], [data-testid="retweetConfirm"], [data-testid="unretweetConfirm"]')].find((x) => re.test((x.innerText || '').trim()));
  if (!m) {
    const trigger = document.querySelector('[data-engagement-action="retweet"] button[aria-expanded="true"]');
    const menus = [...document.querySelectorAll('[role="menu"], [data-slot*="menu-popup"], [data-slot*="menu-content"], [data-open]')];
    return { items: [...document.querySelectorAll('[role="menuitem"]')].map((x) => (x.innerText || '').trim().slice(0, 30)), expanded: !!trigger, menus: menus.map((x) => `${x.tagName}|${x.getAttribute('role')}|${x.getAttribute('data-slot')}|${(x.innerText || '').trim().slice(0, 80)}`).slice(0, 5) };
  }
  const r = m.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
}

// Like/unlike or repost/undo on the post's own page, with trusted clicks; verified by the button state.
async function toggleEngagement(tabId, instr) {
  const sid = (String(instr.tweetUrl).match(/status\/(\d+)/) || [])[1];
  const run = async (func, ...args) => (await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', args, func }))?.[0]?.result;
  const poll = async (fn, ms) => { for (let t = 0; t < ms; t += 300) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 300)); } return null; };
  const key = instr.type === 'repost' ? 'reposted' : 'liked';
  let seen = null;
  // The button renders before X wires it up: a click in the first second after load is ignored.
  await poll(() => run(locateEngagement, sid, instr.type), 25000);
  await new Promise((r) => setTimeout(r, 2500));
  const b = await poll(async () => { seen = await run(locateEngagement, sid, instr.type); return seen?.hit ? seen : null; }, 10000);
  if (!b) throw new Error(seen ? `the ${instr.type} button is covered or off screen (${JSON.stringify(seen)})` : `No ${instr.type} button on ${instr.tweetUrl} (deleted, protected or not loaded?)`);
  if (b.on === instr.on) return { tweetUrl: instr.tweetUrl, [key]: instr.on, changed: false };
  await cdpClick(tabId, b);
  if (instr.type === 'repost') {
    let last = null;
    const item = await poll(async () => { last = await run(locateMenuItem, instr.on ? '^repost$' : '^undo repost$'); return last?.x != null ? last : null; }, 5000);
    if (!item) throw new Error(`${instr.on ? 'Repost' : 'Undo repost'} menu item did not appear (${JSON.stringify(last || {})})`);
    await cdpClick(tabId, item);
  }
  const done = await poll(async () => { const s = await run(locateEngagement, sid, instr.type); return s && s.on === instr.on ? s : null; }, 10000);
  if (!done) throw new Error(`${instr.type} did not take effect (clicked ${JSON.stringify(b)})`);
  // X flips the button before its request lands: keep the tab open until it has (closing it cancels the request).
  // A reload right after reads X's stale cache, so it is no check. Measured 2026-12-01.
  await new Promise((r) => setTimeout(r, 4000));
  return { tweetUrl: instr.tweetUrl, [key]: instr.on, changed: true };
}

// In-page (serialized): a visible button whose text or aria-label matches, scrolled into view, with its center.
function locateByText(pattern, scopeSel) {
  const re = new RegExp(pattern, 'i');
  const roots = scopeSel ? [...document.querySelectorAll(scopeSel)] : [document];
  const label = (b) => (b.innerText || '').trim() || b.getAttribute('aria-label') || '';
  for (const root of roots) {
    const b = [...root.querySelectorAll('button, [role="button"]')].find((x) => re.test(label(x)) && x.getClientRects().length);
    if (!b) continue;
    b.scrollIntoView({ block: 'center', behavior: 'instant' });
    const r = b.getBoundingClientRect();
    const x = r.x + r.width / 2;
    const y = r.y + r.height / 2;
    const top = document.elementFromPoint(x, y);
    return { x, y, hit: !!top && (b === top || b.contains(top)), text: label(b) };
  }
  return null;
}

// In-page: the membership state the community page shows.
function communityState() {
  const label = (b) => (b.innerText || '').trim() || b.getAttribute('aria-label') || '';
  const texts = [...document.querySelectorAll('button, [role="button"]')].map(label);
  const has = (re) => texts.some((t) => re.test(t));
  return {
    join: has(/^(join|ask to join|gå med|be om att gå med)$/i),
    member: has(/^(joined|member|leave community|medlem|gått med|lämna)$/i),
    pending: has(/^(pending|requested|cancel request|väntar|begärt)$/i),
  };
}

// Join a community with trusted clicks; accept its rules if asked. Success = the page shows member or pending.
async function joinCommunity(tabId) {
  const run = async (func, ...args) => (await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', args, func }))?.[0]?.result;
  const poll = async (fn, ms) => { for (let t = 0; t < ms; t += 300) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 300)); } return null; };
  const JOIN = '^(join|ask to join|gå med|be om att gå med)$';
  const first = await poll(async () => { const st = await run(communityState); return st && (st.join || st.member || st.pending) ? st : null; }, 20000);
  if (!first) throw new Error('No Join button on the community page (not loaded, or X changed the page)');
  if (!first.join) return { joined: first.member, pending: first.pending, changed: false };
  await new Promise((r) => setTimeout(r, 2500)); // the button renders before X wires it up
  const btn = await poll(async () => { const b = await run(locateByText, JOIN); return b?.hit ? b : null; }, 8000);
  if (!btn) throw new Error('Join button is covered or off screen');
  await cdpClick(tabId, btn);
  // Communities with rules ask to agree first.
  const agree = await poll(async () => { const b = await run(locateByText, '^(agree|accept|agree and join|join|i agree|godkänn|gå med)$', '[role="dialog"], [role="alertdialog"]'); return b?.hit ? b : null; }, 4000);
  if (agree) await cdpClick(tabId, agree);
  const after = await poll(async () => { const st = await run(communityState); return st && (st.member || st.pending) ? st : null; }, 12000);
  if (!after) throw new Error(`Join did not take effect (page shows ${JSON.stringify(await run(communityState))})`);
  await new Promise((r) => setTimeout(r, 4000)); // keep the tab open until X's request has landed
  return { joined: after.member && !after.pending, pending: after.pending, changed: true };
}

const ACCOUNT_ACTIONS = ['delete_post', 'update_bio', 'update_avatar', 'follow', 'join_community', 'profile_stats', 'repost', 'like', 'following_list'];

// Delete own post / set bio / set avatar, in a background worker tab like compose.
// ponytail: matches X's English and Swedish menu text for "Delete"; add locales if the UI language changes.
async function runAccountAction(instruction, generation) {
  const needsOwnProfile = (instruction.type === 'profile_stats' && !instruction.profileUrl) || (instruction.type === 'following_list' && !instruction.handle);
  if (needsOwnProfile) {
    // Hidden worker tabs often never render X's sidebar (Comet, throttled background tabs), so ask a tab you already have open first.
    const findProfileUrl = async (tabId, waitMs) => {
      const [got] = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        args: [waitMs],
        func: async (ms) => {
          const sel = 'a[data-testid="AppTabBar_Profile_Link"], a[data-testid="DashButton_ProfileIcon_Link"], a[aria-label="Profile"], a[aria-label="Profil"]';
          for (let t = 0; t <= ms; t += 250) {
            const href = document.querySelector(sel)?.getAttribute('href') || '';
            if (/^\/[A-Za-z0-9_]{1,15}$/.test(href)) return `https://x.com${href}`;
            const m = (document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]')?.innerText || '').match(/@([A-Za-z0-9_]{1,15})/);
            if (m) return `https://x.com/${m[1]}`;
            await new Promise((r) => setTimeout(r, 250));
          }
          return null;
        },
      });
      return got?.result || null;
    };
    const open = await findXTab();
    let url = open && /^https:\/\/(x|twitter)\.com\//.test(open.url || '') ? await findProfileUrl(open.id, 3000).catch(() => null) : null;
    if (!url) {
      const { tab: home } = await openWorkerTab('https://x.com/home', 0, generation);
      url = await findProfileUrl(home.id, 15000).catch(() => null);
      const title = url ? '' : (await chrome.tabs.get(home.id).catch(() => null))?.url || '';
      await chrome.tabs.remove(home.id).catch(() => {});
      if (!url) throw new Error(`Could not find your profile link (worker tab ended on ${title || 'unknown page'}). Open x.com in a normal tab, logged in, and retry.`);
    }
    instruction.profileUrl = url;
    if (instruction.type === 'following_list') instruction.handle = url.split('/').pop();
  }
  if ((instruction.type === 'following_list' || instruction.type === 'follow') && !/^[A-Za-z0-9_]{1,15}$/.test(String(instruction.handle))) throw new Error('Invalid X handle');
  const mediaFiles = instruction.type === 'update_avatar' ? await fetchMediaFiles(instruction.mediaUrls) : null;
  if (instruction.type === 'update_avatar' && !mediaFiles?.length) throw new Error('Could not load the avatar image');
  // One post: its status page. Several: the profile once, deleting in place (no page load per post).
  const url = instruction.type === 'profile_stats' ? instruction.profileUrl
    : instruction.type === 'repost' || instruction.type === 'like' ? instruction.tweetUrl
    : instruction.type === 'following_list' ? `https://x.com/${instruction.handle}/following`
    : instruction.type === 'follow' ? `https://x.com/${instruction.handle}`
    : instruction.type === 'join_community' ? `https://x.com/i/communities/${instruction.communityId}`
    : instruction.type !== 'delete_post' ? 'https://x.com/settings/profile'
    : instruction.statusIds.length === 1 ? instruction.tweetUrl : instruction.profileUrl;
  const { tab } = await openWorkerTab(url, 0, generation);
  try {
    if (generation !== instructionGeneration) throw new Error('Superseded');
    if (instruction.type === 'repost' || instruction.type === 'like') return await toggleEngagement(tab.id, instruction);
    if (instruction.type === 'join_community') return await joinCommunity(tab.id);
    // X ignores values set from page JS (Save posts the old ones), so type like a user over CDP,
    // on the debugger openWorkerTab already holds for focus emulation.
    if (instruction.type === 'update_bio') {
      const fields = [['textarea[name="description"]', instruction.bio], ['input[name="displayName"]', instruction.name || undefined]];
      for (const [sel, text] of fields) {
        if (text === undefined) continue;
        const [sel_] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: 'MAIN',
          args: [sel],
          func: async (q) => {
            for (let t = 0; t < 15000; t += 250) {
              const el = document.querySelector(q);
              if (el) { el.focus(); el.select(); return true; }
              await new Promise((r) => setTimeout(r, 250));
            }
            return false;
          },
        });
        if (!sel_?.result) throw new Error(`Edit profile field not found: ${sel}`);
        const debuggee = { tabId: tab.id };
        if (text) await chrome.debugger.sendCommand(debuggee, 'Input.insertText', { text });
        else for (const type of ['rawKeyDown', 'keyUp']) await chrome.debugger.sendCommand(debuggee, 'Input.dispatchKeyEvent', { type, key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 });
        await new Promise((r) => setTimeout(r, 400));
      }
    }
    const [inj] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      args: [{ type: instruction.type, statusIds: instruction.statusIds, bio: instruction.bio, name: instruction.name, handle: instruction.handle, follow: instruction.follow, communityId: instruction.communityId, tweetUrl: instruction.tweetUrl, on: instruction.on, max: instruction.max }, mediaFiles?.[0] || null],
      func: async (instr, media) => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const waitFor = async (fn, ms = 10000) => {
          for (let t = 0; t < ms; t += 250) {
            const v = fn();
            if (v) return v;
            await sleep(250);
          }
          return null;
        };
        const target = (id) => [...document.querySelectorAll('article[data-testid="tweet"]')]
          .find((a) => a.querySelector(`a[href$="/status/${id}"] time`))
          // X's late-2026 layout (no test ids, no <time>): the outer article whose own timestamp links to the post.
          || [...document.querySelectorAll(`a[href$="/status/${id}"]`)]
            .filter((a) => !a.closest('[data-slot="embedded-tweet-frame"]')) // a quoted card links to the post it quotes
            .map((a) => a.closest('article')).find((a) => a && !a.parentElement?.closest('article'));
        // A button of the post itself, not of a post it quotes.
        const ownButton = (art, sel) => [...(art?.querySelectorAll(sel) || [])].find((b) => b.closest('article') === art);
        const dialogButton = (re) => [...document.querySelectorAll('[role="dialog"] button, [role="alertdialog"] button')].find((b) => re.test((b.innerText || '').trim()));
        // Profile timeline is virtualized: scroll down to find the post, then once more from the top.
        // ponytail: up to 60 screens per pass; a post deeper than that is reported not found.
        const find = async (id) => {
          for (let pass = 0; pass < 2; pass += 1) {
            // Stop at the bottom: 3 scrolls in a row that do not move (X had time to load more).
            for (let step = 0, stuck = 0; step < 60 && stuck < 3; step += 1) {
              const art = target(id);
              if (art) return art;
              const y = window.scrollY;
              window.scrollBy(0, window.innerHeight * 0.8);
              await sleep(500);
              stuck = window.scrollY === y ? stuck + 1 : 0;
              if (stuck) await sleep(800);
            }
            if (target(id)) return target(id);
            window.scrollTo(0, 0);
            await sleep(1000);
          }
          return null;
        };
        const deleteOne = async (id) => {
          const art = await find(id);
          if (!art) throw new Error('not found (already deleted?)');
          art.scrollIntoView({ block: 'center' });
          (art.querySelector('[data-testid="caret"]') || ownButton(art, 'button[aria-label="More"]'))?.click();
          const del = await waitFor(() => [...document.querySelectorAll('[role="menu"] [role="menuitem"]')]
            .find((m) => /^(delete|radera)$/i.test(m.textContent.trim())), 5000);
          if (!del) {
            const items = [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map((m) => m.textContent.trim().slice(0, 30));
            document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            throw new Error(`no Delete in the post menu (not your post?) menu: ${JSON.stringify(items)}`);
          }
          del.click();
          const ok = await waitFor(() => document.querySelector('[data-testid="confirmationSheetConfirm"]') || dialogButton(/^(delete|radera)$/i), 5000);
          if (!ok) throw new Error('delete confirmation did not open');
          ok.click();
          if (!await waitFor(() => !target(id), 10000)) throw new Error('still visible after delete');
        };

        if (instr.type === 'profile_stats') {
          // Count links read "1,234 Followers", "1.2K Followers", "5 Following" (profile header, any UI language via the href).
          const num = (t) => {
            const m = String(t || '').replace(/\u00a0/g, ' ').match(/([\d][\d.,\s]*)([KkMm])?/);
            if (!m) return null;
            const n = parseFloat(m[1].replace(/\s/g, '').replace(/,(?=\d{3}\b)/g, '').replace(',', '.'));
            return Math.round(n * ({ k: 1e3, m: 1e6 }[(m[2] || '').toLowerCase()] || 1));
          };
          const link = (suffix) => document.querySelector(`a[href$="/${suffix}"]`);
          const f = await waitFor(() => link('verified_followers') || link('followers'), 15000);
          if (!f) throw new Error('No followers link on the profile (logged out, or the profile did not load)');
          return { followers: num(f.innerText), following: num(link('following')?.innerText), handle: location.pathname.split('/')[1] };
        }

        if (instr.type === 'following_list') {
          // Accounts on /<handle>/following, collected while scrolling (the list is virtualized).
          const max = Math.min(5000, Math.max(1, Number(instr.max) || 1000));
          await waitFor(() => document.querySelector('main button[aria-label^="Follow"]'), 15000);
          const seen = new Map();
          let stuck = 0;
          for (let i = 0; i < 400 && seen.size < max; i++) {
            // Each row has one follow button labelled "Follow @x" / "Following @x" (old and new X UI; no test ids needed).
            for (const b of (document.querySelector('main') || document).querySelectorAll('button[aria-label]')) {
              const m = (b.getAttribute('aria-label') || '').match(/@([A-Za-z0-9_]{1,15})\s*$/);
              if (!m || m[1].toLowerCase() === String(instr.handle).toLowerCase() || seen.has(m[1].toLowerCase())) continue;
              let row = b.parentElement;
              while (row && row !== document.body && !row.querySelector(`a[href="/${m[1]}" i]`)) row = row.parentElement;
              const name = (row?.innerText || '').split('\n').map((x) => x.trim()).find(Boolean) || '';
              seen.set(m[1].toLowerCase(), { handle: `@${m[1]}`, name: name.slice(0, 80) });
            }
            const y = window.scrollY;
            window.scrollBy(0, Math.floor(window.innerHeight * 0.9));
            await sleep(1200);
            if (window.scrollY === y) { if (++stuck >= 3) break; await sleep(1200); } else stuck = 0;
          }
          const out = { handle: `@${instr.handle}`, following: [...seen.values()].slice(0, max) };
          // Empty: say what rendered, so a login wall or a layout change is visible instead of "follows nobody".
          if (!out.following.length) out.debug = { url: location.href, title: document.title, text: (document.querySelector('main') || document.body).innerText.slice(0, 300) };
          return out;
        }

        if (instr.type === 'follow') {
          // The profile header's own button names the handle in its aria-label (any UI language); sidebar suggestions and other accounts' buttons do not match.
          const h = instr.handle.toLowerCase();
          const labelHandle = (b) => (b.getAttribute('aria-label') || '').toLowerCase().match(/@(\w+)/)?.[1];
          const header = () => document.querySelector('main [data-testid="primaryColumn"]') || document.querySelector('main') || document.createElement('div');
          const btn = () => [...header().querySelectorAll('[data-testid$="-follow"], [data-testid$="-unfollow"]')]
            .find((b) => labelHandle(b) === h)
            // new layout: aria-label "Follow @x" / "Following @x"
            || [...header().querySelectorAll('button[aria-label]')].find((b) => /^(follow|following|unfollow|follow back) @/i.test(b.getAttribute('aria-label') || '') && labelHandle(b) === h);
          const isFollowing = (b) => (b.getAttribute('data-testid') || '').endsWith('-unfollow') || /^(following|unfollow) /i.test(b.getAttribute('aria-label') || '');
          if (!await waitFor(btn, 15000)) return { __error: `No follow button for @${instr.handle} (account missing, suspended or blocked?)` };
          await sleep(2000); // the button renders before X wires it up; an early click is ignored
          const b = btn();
          if (isFollowing(b) === instr.follow) return { handle: instr.handle, following: instr.follow, changed: false };
          b.click();
          if (!instr.follow) {
            const ok = await waitFor(() => document.querySelector('[data-testid="confirmationSheetConfirm"]') || dialogButton(/^unfollow$/i)
              || [...document.querySelectorAll('[role="menuitem"]')].find((m) => /^unfollow\b/i.test((m.innerText || '').trim())), 5000);
            // The new layout may unfollow on the first click; the state check below decides.
            ok?.click();
            if (!ok) await sleep(1500);
          }
          if (!await waitFor(() => btn() && isFollowing(btn()) === instr.follow, 10000)) {
            const now = btn();
            const popups = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="menu"]')].map((x) => (x.innerText || '').trim().slice(0, 120));
            return { __error: `${instr.follow ? 'Follow' : 'Unfollow'} did not take effect (button now ${JSON.stringify(now?.getAttribute('aria-label'))}, popups ${JSON.stringify(popups)})` };
          }
          await sleep(2500); // X flips the button before its request lands; closing the tab early cancels it
          return { handle: instr.handle, following: instr.follow, changed: true };
        }

        if (instr.type === 'delete_post') {
          await waitFor(() => document.querySelector('article[data-testid="tweet"]'), 15000);
          const deleted = [];
          const failed = [];
          for (const id of instr.statusIds) {
            try {
              await deleteOne(id);
              deleted.push(id);
            } catch (err) {
              failed.push({ id, error: String(err?.message || err) });
            }
          }
          return { deleted, failed };
        }

        // Progress breadcrumb: window.name survives the navigation Save causes; read back below.
        const stage = (s) => { window.name = `xmcp:${s}@${location.pathname}`; };
        stage('start');
        const dialog = await waitFor(() => document.querySelector('textarea[name="description"]')?.closest('[role="dialog"]'), 15000);
        stage('dialog');
        if (!dialog) throw new Error('Edit profile dialog did not open');
        if (instr.type === 'update_bio') {
          // Fields were typed over CDP before this script ran (see runAccountAction); only verify.
          const ta = dialog.querySelector('textarea[name="description"]');
          const ni = dialog.querySelector('input[name="displayName"]');
          if (instr.bio !== undefined && ta.value !== instr.bio) throw new Error(`bio did not take: ${JSON.stringify(ta.value.slice(0, 60))}`);
          if (instr.name && ni?.value !== instr.name) throw new Error(`name did not take: ${JSON.stringify(ni?.value)}`);
          stage('filled');
        } else {
          // Banner input comes first, avatar last.
          const inputs = dialog.querySelectorAll('input[type="file"]');
          const input = inputs[inputs.length - 1];
          if (!input) throw new Error('Avatar file input not found');
          // fetch('data:...') is blocked by x.com's CSP: decode by hand.
          const bin = atob(String(media.dataUrl).split(',')[1] || '');
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
          const dt = new DataTransfer();
          dt.items.add(new File([bytes], 'avatar.jpg', { type: media.type || 'image/jpeg' }));
          input.files = dt.files;
          input.dispatchEvent(new Event('change', { bubbles: true }));
          const apply = await waitFor(() => document.querySelector('[data-testid="applyButton"]'), 10000);
          if (!apply) throw new Error('Avatar crop dialog did not open');
          apply.click();
          await waitFor(() => !document.querySelector('[data-testid="applyButton"]'), 10000);
        }
        const save = await waitFor(() => {
          const b = document.querySelector('[data-testid="Profile_Save_Button"]');
          return b && b.getAttribute('aria-disabled') !== 'true' && !b.disabled ? b : null;
        }, 10000);
        if (!save) throw new Error('Save button not enabled (nothing changed?)');
        stage('save');
        // Record X's profile-save response so a rejection (e.g. invalid characters) shows in the error.
        const origOpen = XMLHttpRequest.prototype.open;
        XMLHttpRequest.prototype.open = function (m, u, ...rest) {
          if (/update_profile|UpdateProfile/i.test(String(u))) {
            window.name += ` req:${String(u).split('?')[0].slice(-40)}`;
            this.addEventListener('loadend', () => { window.name += ` status:${this.status} ${String(this.responseText || '').slice(0, 200)}`; });
          }
          return origOpen.call(this, m, u, ...rest);
        };
        window.addEventListener('beforeunload', () => { window.name += ' unload'; });
        save.click();
        if (!await waitFor(() => !document.querySelector('textarea[name="description"]'), 15000)) {
          throw new Error('Edit profile dialog did not close after Save');
        }
        return instr.type === 'update_bio' ? { bio: instr.bio, name: instr.name } : { avatarUpdated: true };
      },
    });
    if (inj?.error) throw new Error(inj.error.message || String(inj.error));
    // Some Chromium builds drop exceptions from injected functions: branches report errors as values.
    if (inj?.result?.__error) throw new Error(inj.result.__error);
    if (inj?.result) return inj.result;
    // Save on X's profile dialog navigates the tab, killing the script mid-wait. Reload the
    // editor and read the bio back to tell a real save from a lost one.
    if (instruction.type === 'update_bio') {
      await chrome.tabs.update(tab.id, { url: 'https://x.com/settings/profile' });
      await new Promise((r) => setTimeout(r, 4000));
      const [check] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: 'MAIN',
        func: async () => {
          for (let t = 0; t < 15000; t += 250) {
            const ta = document.querySelector('textarea[name="description"]');
            if (ta) return { bio: ta.value, name: document.querySelector('input[name="displayName"]')?.value, stage: window.name };
            await new Promise((r) => setTimeout(r, 250));
          }
          return null;
        },
      });
      const got = check?.result;
      if (got && (instruction.bio === undefined || got.bio === instruction.bio)
        && (!instruction.name || got.name === instruction.name)) return { bio: instruction.bio, name: instruction.name };
      throw new Error(`update_bio: X shows name=${JSON.stringify(got?.name)} bio=${JSON.stringify(got?.bio)}, last step ${got?.stage}`);
    }
    throw new Error(`${instruction.type}: page navigated before finishing`);
  } finally {
    await releaseFocusEmulation(tab.id);
    await chrome.tabs.remove(tab.id).catch(() => {});
  }
}

let instructionQueue = Promise.resolve();
// A challenge cancels whatever was already waiting in the queue; the bridge's STOP file refuses everything after.
let challengedAt = 0;

async function handleInstruction(msg) {
  const actionable =
    msg.type === 'post' ||
    msg.type === 'reply' ||
    msg.type === 'quote' ||
    msg.type === 'ping' ||
    msg.type === 'noop' ||
    msg.type === 'scroll' ||
    msg.type === 'scrape_feed' ||
    msg.type === 'scrape_search' ||
    msg.type === 'discover_communities' ||
    ACCOUNT_ACTIONS.includes(msg.type);
  if (!actionable) return;

  // Serialize so harvest bursts do not race tab navigation
  const received = Date.now();
  instructionQueue = instructionQueue.then(() => {
    if (received > challengedAt) return runInstruction(msg);
    sendWs({ id: msg.id, status: 'error', error: 'Stopped: X showed a bot challenge', result: { attemptedClick: false, submitted: false } });
  }).catch(() => {});
  return instructionQueue;
}

async function runInstruction(msg) {
  // Everything downstream bails once a newer instruction owns the tabs/windows.
  const generation = ++instructionGeneration;
  vlog('instruction_start', {
    id: msg.id,
    type: msg.type,
    approved: !!msg.approved,
    textPreview: String(msg.text || '').slice(0, 120),
    tweetUrl: msg.tweetUrl || null,
  });
  const { [STORAGE_KEYS.enabled]: enabled = true } = await getStorage([STORAGE_KEYS.enabled]);
  if (!enabled) {
    await logAction({ instruction: msg, error: 'Kill switch enabled' });
    sendWs({ id: msg.id, status: 'error', error: 'Kill switch enabled', result: { attemptedClick: false, submitted: false } });
    vlog('instruction_blocked', { id: msg.id, error: 'Kill switch enabled' });
    return;
  }

  if (!msg.approved && msg.type !== 'ping' && msg.type !== 'noop') {
    sendWs({ id: msg.id, status: 'error', error: 'Instruction not approved', result: { attemptedClick: false, submitted: false } });
    vlog('instruction_blocked', { id: msg.id, error: 'Instruction not approved' });
    return;
  }

  const counts = await getDailyCounts();
  if ((msg.type === 'post' || msg.type === 'quote') && counts.posts >= LIMITS.maxPostsPerDay) {
    await logAction({ instruction: msg, error: 'Daily post cap reached' });
    sendWs({ id: msg.id, status: 'error', error: 'Daily post cap reached', result: { attemptedClick: false, submitted: false } });
    vlog('instruction_blocked', { id: msg.id, error: 'Daily post cap reached' });
    return;
  }
  if (msg.type === 'reply' && counts.replies >= LIMITS.maxRepliesPerDay) {
    await logAction({ instruction: msg, error: 'Daily reply cap reached' });
    sendWs({ id: msg.id, status: 'error', error: 'Daily reply cap reached', result: { attemptedClick: false, submitted: false } });
    vlog('instruction_blocked', { id: msg.id, error: 'Daily reply cap reached' });
    return;
  }

  status.lastInstruction = slimForLog(msg);
  const track = {};
  sendWs({ id: msg.id, status: 'ack' });
  vlog('instruction_ack_sent', { id: msg.id, type: msg.type });

  try {
    if (msg.type === 'ping') {
      sendWs({ id: msg.id, status: 'done', pong: true });
      return;
    }
    if (msg.type === 'noop') {
      sendWs({ id: msg.id, status: 'done' });
      return;
    }
    if (ACCOUNT_ACTIONS.includes(msg.type)) {
      const ms = msg.type === 'following_list' ? 600_000 : Math.max(INSTRUCTION_TIMEOUT_MS, 30_000 + 15_000 * (msg.statusIds?.length || 0));
      const result = await withTimeout(runAccountAction(msg, generation), ms, msg.type);
      await logAction({ instruction: msg, result });
      sendWs({ id: msg.id, status: 'done', success: true, result });
      vlog('instruction_done', { id: msg.id, type: msg.type, success: true });
      return;
    }

    const label = msg.type === 'reply' ? 'Reply'
      : msg.type === 'quote' ? 'Quote'
        : msg.type === 'scrape_search' || msg.type === 'scrape_feed' ? 'Scrape'
          : msg.type === 'discover_communities' ? 'Discover communities'
            : msg.type === 'scroll' ? 'Scroll'
              : 'Post';
    const response = await withTimeout(
      runOnXContent(msg, generation, track),
      // Deep scrapes scroll up to 100 pages at ~2.7s each; media uploads (video) need up to ~3 minutes.
      Math.max(INSTRUCTION_TIMEOUT_MS, 30_000 + 3_000 * (Number(msg.maxPages) || 0), msg.mediaUrls?.length ? 240_000 : 0),
      label
    );
    const result = response.result || response;
    const published =
      (msg.type === 'post' || msg.type === 'reply' || msg.type === 'quote') &&
      result?.submitted === true;

    vlog('instruction_run_result', {
      id: msg.id,
      type: msg.type,
      submitted: result?.submitted,
      published,
      candidateCount: Array.isArray(result?.candidates) ? result.candidates.length : null,
      keys: result && typeof result === 'object' ? Object.keys(result) : [],
    });

    if (!published && (msg.type === 'post' || msg.type === 'reply' || msg.type === 'quote')) {
      throw new Error('Post/reply/quote did not confirm publish on X');
    }

    if (msg.type === 'post' || msg.type === 'quote') await bumpDailyCount('posts');
    if (msg.type === 'reply') await bumpDailyCount('replies');

    await logAction({ instruction: msg, result });
    sendWs({
      id: msg.id,
      status: 'done',
      success: true,
      result,
    });
    vlog('instruction_done', { id: msg.id, type: msg.type, success: true });
  } catch (err) {
    const challenge = /^(BOT CHALLENGE|Unusual activity warning detected|X said: .*(unusual activity|captcha|verify your identity|account.{0,20}locked))/is.test(String(err?.message || ''));
    const error = String(err?.message || err);
    vlog('instruction_error', { id: msg.id, type: msg.type, error });
    await forceCloseWorker(generation);
    // Tell the server whether the post may be live: it requeues only errors where nothing was clicked.
    const composing = msg.type === 'post' || msg.type === 'reply' || msg.type === 'quote';
    const attemptedClick = composing && Boolean(track.composeStarted) && (track.clickKnown ? !!track.attemptedClick : true);
    const errResult = composing
      ? { submitted: track.submitted === true ? true : attemptedClick ? null : false, attemptedClick }
      : undefined;
    await logAction({ instruction: msg, error, ...(errResult ? { result: errResult } : {}) });
    sendWs({ id: msg.id, status: 'error', error, success: false, ...(errResult ? { result: errResult } : {}) });
    // Set only now, after the cleanup awaits, plus a margin: cancels everything sent before the bridge wrote STOP.
    if (challenge) challengedAt = Date.now() + 5000;
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = Math.min(RECONNECT_BASE_MS * 2 ** reconnectAttempt, RECONNECT_MAX_MS);
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWebSocket({ force: false });
  }, delay);
}

function clearReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function startHeartbeat() {
  clearInterval(heartbeatTimer);
  heartbeatTimer = setInterval(() => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    sendWs({ type: 'ping', id: `hb-${Date.now()}` });
  }, HEARTBEAT_INTERVAL_MS);
}

function isSocketLive() {
  return ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING);
}

async function connectWebSocket({ force = false } = {}) {
  if (connectLock) {
    await connectLock;
    if (!force && isSocketLive()) return;
  }

  let release = () => {};
  connectLock = new Promise((resolve) => {
    release = resolve;
  });

  try {
    if (!force && isSocketLive()) return;

    clearReconnectTimer();
    const generation = ++connectGeneration;

    if (ws) {
      // Tag the socket we are replacing: a global flag would still be set if the
      // replacement socket dies, and its close would then skip the reconnect.
      const prev = ws;
      ws = null;
      prev.xmcpIntentionalClose = true;
      try {
        prev.close();
      } catch {
        /* ignore */
      }
    }

    let wsUrl = DEFAULT_WS_URL;
    try {
      const stored = await getStorage([STORAGE_KEYS.wsUrl]);
      wsUrl = stored[STORAGE_KEYS.wsUrl] || DEFAULT_WS_URL;
    } catch (err) {
      status.lastError = String(err?.message || err);
    }
    if (generation !== connectGeneration) return;

    let socket;
    try {
      socket = new WebSocket(wsUrl);
      ws = socket;
    } catch (err) {
      status.connected = false;
      status.reconnecting = Boolean(status.pairingCode);
      status.lastError = String(err);
      broadcastStatus();
      scheduleReconnect();
      return;
    }

    socket.addEventListener('open', async () => {
      if (generation !== connectGeneration) return;
      reconnectAttempt = 0;
      clearReconnectTimer();
      status.connected = true;
      status.reconnecting = false;
      status.lastError = null;
      try {
        const { [STORAGE_KEYS.pairingCode]: pairingCode = '' } = await getStorage([STORAGE_KEYS.pairingCode]);
        status.pairingCode = pairingCode || '';
      } catch {
        /* keep existing */
      }
      vlog('ws_open', { pairingCode: status.pairingCode || null, generation });
      broadcastStatus();
      startHeartbeat();
      sendWs({
        type: 'hello',
        client: 'x-mcp-extension',
        version: chrome.runtime.getManifest()?.version || '0.0.0',
        pairingCode: status.pairingCode || '',
        xUserId: await xUserId(),
      });
      flushLogsHttp().catch(() => {});
    });

    socket.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.type === 'pong' || (msg.status === 'done' && msg.pong)) {
        return;
      }
      if (msg.id === 'welcome') {
        status.paired = !!msg.paired;
        status.reconnecting = false;
        status.account = msg.account || null;
        status.jobs = Array.isArray(msg.jobs) ? msg.jobs : status.jobs;
        vlog('ws_welcome', {
          paired: status.paired,
          pairingCode: msg.pairingCode || null,
          error: msg.error || null,
          email: msg.account?.email || null,
        });
        if (msg.pairingCode) {
          const canonical = String(msg.pairingCode).trim().toUpperCase();
          if (canonical && canonical !== status.pairingCode) {
            status.pairingCode = canonical;
            setStorage({ [STORAGE_KEYS.pairingCode]: canonical }).catch(() => {});
          }
        }
        if (msg.error && !msg.paired) {
          status.lastError = msg.error;
        } else if (msg.paired) {
          status.lastError = null;
          syncProfileFromTab().catch(() => {});
        }
        broadcastStatus();
        return;
      }
      if (msg.type === 'queue_sync') {
        status.account = msg.account || status.account || null;
        status.jobs = Array.isArray(msg.jobs) ? msg.jobs : [];
        broadcastStatus();
        return;
      }
      if (msg.type === 'inline_draft') {
        chrome.tabs.query({ url: ['https://x.com/*', 'https://twitter.com/*'] }, (tabs) => {
          for (const tab of tabs || []) {
            if (!tab?.id) continue;
            chrome.tabs.sendMessage(tab.id, { type: 'inline_draft_result', ...msg }).catch(() => {});
          }
        });
        return;
      }
      // Unpacked extension: re-reads background.js etc. from disk, so code edits apply without chrome://extensions.
      if (msg.type === 'reload_extension') {
        vlog('reload_extension', {});
        setTimeout(() => chrome.runtime.reload(), 300);
        return;
      }
      if (msg.type === 'request_profile') {
        syncProfileFromTab().catch(() => {});
        return;
      }
      handleInstruction(msg);
    });

    socket.addEventListener('close', (event) => {
      // Stale generation: a newer connect replaced this socket.
      if (generation !== connectGeneration) return;
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
      if (ws && ws.readyState === WebSocket.CLOSED) ws = null;
      const skipReconnect = !!socket.xmcpIntentionalClose;
      vlog('ws_close', {
        skipReconnect,
        generation,
        code: event?.code ?? null,
        pairingCode: status.pairingCode || null,
      });
      if (skipReconnect) return;
      status.connected = false;
      status.reconnecting = Boolean(status.pairingCode || status.paired);
      broadcastStatus();
      scheduleReconnect();
    });

    socket.addEventListener('error', () => {
      if (generation !== connectGeneration) return;
      status.lastError = status.lastError || 'WebSocket error';
      broadcastStatus();
    });
  } finally {
    release();
    connectLock = null;
  }
}

function ensureConnected() {
  if (isSocketLive()) {
    if (ws.readyState === WebSocket.OPEN) {
      sendWs({ type: 'ping', id: `keep-${Date.now()}` });
    }
    return;
  }
  connectWebSocket({ force: false });
}

function armKeepAlive() {
  try {
    if (!chrome?.alarms?.create) return;
    chrome.alarms.create(KEEP_ALIVE_ALARM, { periodInMinutes: 1 });
  } catch (err) {
    console.warn('[xmcp] keep-alive alarm unavailable', err);
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === 'vlog') {
    vlog(message.msg || 'content', { ...(message.data || {}), from: 'content' });
    sendResponse({ ok: true });
    return false;
  }
  if (message.type === 'profile_update') {
    pushProfileToServer(message.profile).then((ok) => {
      sendResponse({ ok });
    });
    return true;
  }
  if (message.type === 'getStatus') {
    getStorage([STORAGE_KEYS.pairingCode, STORAGE_KEYS.enabled]).then((stored) => {
      status.pairingCode = stored[STORAGE_KEYS.pairingCode] || status.pairingCode || '';
      status.enabled = stored[STORAGE_KEYS.enabled] !== false;
      sendResponse({ status });
    });
    return true;
  }
  if (message.type === 'setPairingCode') {
    const pairingCode = String(message.pairingCode || '').trim().toUpperCase();
    setStorage({ [STORAGE_KEYS.pairingCode]: pairingCode }).then(() => {
      status.pairingCode = pairingCode;
      status.reconnecting = true;
      broadcastStatus();
      reconnectAttempt = 0;
      connectWebSocket({ force: true }).finally(() => {
        sendResponse({ ok: true, status });
      });
    }).catch((err) => {
      sendResponse({ ok: false, error: String(err?.message || err) });
    });
    return true;
  }
  if (message.type === 'unpair') {
    setStorage({ [STORAGE_KEYS.pairingCode]: '' }).then(() => {
      status.pairingCode = '';
      status.paired = false;
      status.reconnecting = false;
      status.account = null;
      status.jobs = [];
      status.lastError = null;
      broadcastStatus();
      reconnectAttempt = 0;
      connectWebSocket({ force: true });
      sendResponse({ ok: true });
    });
    return true;
  }
  if (message.type === 'refreshQueue') {
    sendWs({ type: 'queue_refresh', id: `refresh-${Date.now()}` });
    sendResponse({ ok: true });
    return true;
  }
  if (message.type === 'setComposeUrl') {
    const composeUrl = String(message.composeUrl || '').trim();
    setStorage({ [STORAGE_KEYS.composeUrl]: composeUrl }).then(() => {
      sendResponse({ ok: true, composeUrl });
    }).catch((err) => {
      sendResponse({ ok: false, error: String(err?.message || err) });
    });
    return true;
  }
  if (message.type === 'setEnabled') {
    setStorage({ [STORAGE_KEYS.enabled]: message.enabled }).then(() => {
      sendResponse({ ok: true });
    });
    return true;
  }
  if (message.type === 'reconnect') {
    reconnectAttempt = 0;
    connectWebSocket({ force: true });
    sendResponse({ ok: true });
    return true;
  }
  if (message.type === 'testPost' && message.text) {
    handleInstruction({
      id: `manual-${Date.now()}`,
      type: 'post',
      text: message.text,
      approved: true,
    }).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (message.type === 'passive_scrape' && Array.isArray(message.candidates)) {
    sendWs({
      type: 'candidates_batch',
      candidates: message.candidates,
    });
    sendResponse({ ok: true });
    return false;
  }
  if (message.type === 'inline_draft_request') {
    const requestId = message.requestId || `inline-${Date.now()}`;
    (async () => {
      try {
        const { [STORAGE_KEYS.pairingCode]: pairingCode = '' } = await getStorage([STORAGE_KEYS.pairingCode]);
        const res = await fetch('http://127.0.0.1:3920/api/extension/inline-draft', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Pairing-Code': pairingCode || '',
          },
          body: JSON.stringify({
            requestId,
            tweetUrl: message.tweetUrl,
            tweetText: message.tweetText,
            author: message.author,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          sendResponse({ ok: false, requestId, error: data.error || `HTTP ${res.status}` });
          return;
        }
        sendResponse({
          ok: true,
          requestId,
          text: data.text || '',
          voice: !!data.voice,
        });
      } catch (err) {
        sendResponse({ ok: false, requestId, error: String(err?.message || err) });
      }
    })();
    return true;
  }
  if (message.type === 'inline_draft_send') {
    sendWs({
      type: 'inline_draft_send',
      text: message.text,
      tweetUrl: message.tweetUrl,
    });
    sendResponse({ ok: true });
    return false;
  }
  return false;
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'xmcp-keepalive') return;
  keepalivePorts += 1;
  ensureConnected();
  port.onDisconnect.addListener(() => {
    keepalivePorts = Math.max(0, keepalivePorts - 1);
  });
});

chrome.alarms?.onAlarm?.addListener?.((alarm) => {
  if (alarm.name === KEEP_ALIVE_ALARM) {
    ensureConnected();
    syncProfileFromTab().catch(() => {});
  }
});

chrome.runtime.onInstalled.addListener(() => {
  armKeepAlive();
  ensureConnected();
  armLeaveSiteSuppressOnXTabs().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  armKeepAlive();
  ensureConnected();
  armLeaveSiteSuppressOnXTabs().catch(() => {});
});

try {
  paintBadge();
  armKeepAlive();
  connectWebSocket({ force: false });
  // The previous worker generation may have died mid-compose.
  reapLeftoverWorker().catch(() => {});
  detachStaleDebuggers().catch(() => {});
} catch (err) {
  console.error('[xmcp] service worker boot failed', err);
}