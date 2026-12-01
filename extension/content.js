// IIFE so force-reinject (ensureContentScript) does not throw
// "Identifier 'SELECTORS' has already been declared".
(() => {
// ponytail: inline selectors — MV3 content scripts cannot use static ES imports.
// Compose selectors live in background.js: composing runs in the page MAIN world.
const SELECTORS = {
  unusualActivity: [
    '[data-testid="ocfErrorText"]',
    '[data-testid="errorDetail"]',
    '[role="alert"]',
  ],
};

const BLOCKER_RE = /unusual activity|verify your identity|account.*locked|try again later/i;

function vlog(msg, data) {
  try {
    console.log('[xgorithm:content]', msg, data !== undefined ? data : '');
    chrome.runtime.sendMessage({ type: 'vlog', msg, data }).catch(() => {});
  } catch {
    /* ignore */
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function humanDelay(minMs = 800, maxMs = 2400) {
  const ms = minMs + Math.random() * (maxMs - minMs);
  return sleep(ms);
}

// Source of truth for the blocker check the MAIN-world compose func inlines.
function detectBlocker() {
  for (const sel of SELECTORS.unusualActivity) {
    const el = document.querySelector(sel);
    if (el && (el.innerText || el.textContent || '').trim()) {
      return 'Unusual activity warning detected';
    }
  }
  const roots = document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="alert"], [data-testid]');
  for (const el of roots) {
    const text = (el.innerText || el.textContent || '').trim();
    if (text && text.length < 800 && BLOCKER_RE.test(text)) {
      return 'Unusual activity warning detected';
    }
  }
  return null;
}

function parseCount(label) {
  if (!label) return 0;
  const m = String(label).replace(/,/g, '').match(/([\d.]+)\s*([KkMm])?/);
  if (!m) return 0;
  let n = parseFloat(m[1]);
  const unit = (m[2] || '').toUpperCase();
  if (unit === 'K') n *= 1000;
  if (unit === 'M') n *= 1_000_000;
  return Math.round(n);
}

function parseStatusLink(href) {
  const statusMatch = String(href || '').match(/\/([^/]+)\/status\/(\d+)/);
  if (!statusMatch) return null;
  const author = statusMatch[1];
  const tweetId = statusMatch[2];
  const tweetUrl = href.startsWith('http') ? href.split('?')[0] : `https://x.com${href.split('?')[0]}`;
  return {
    author: author.startsWith('@') ? author : `@${author}`,
    tweetId,
    tweetUrl,
  };
}

const RESERVED_PATHS = new Set([
  'home', 'i', 'search', 'messages', 'notifications', 'explore',
  'compose', 'settings', 'jobs', 'lists', 'communities', 'premium',
]);

function handleFromHref(href) {
  const m = String(href || '').match(/^\/@?([A-Za-z0-9_]{1,15})(?:\/|$|\?)/);
  if (!m) return '';
  if (RESERVED_PATHS.has(m[1].toLowerCase())) return '';
  return `@${m[1]}`;
}

function pickProfileAvatar(root) {
  if (!root) return null;
  const img = root.querySelector('img[src*="profile_images"]');
  if (!img?.src) return null;
  return img.src
    .replace(/_normal(\.\w+)$/, '_bigger$1')
    .replace(/_400x400(\.\w+)$/, '_bigger$1');
}

function handleFromAvatarContainer() {
  for (const el of document.querySelectorAll('[data-testid^="UserAvatar-Container-"]')) {
    const id = el.getAttribute('data-testid') || '';
    const m = id.match(/^UserAvatar-Container-([A-Za-z0-9_]{1,15})$/);
    if (m && !RESERVED_PATHS.has(m[1].toLowerCase())) return `@${m[1]}`;
  }
  return '';
}

function scrapeOwnProfile() {
  const switcher = document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]');
  const profileLink = document.querySelector(
    'a[data-testid="AppTabBar_Profile_Link"], a[data-testid="DashButton_ProfileIcon_Link"], a[aria-label="Profile"]'
  );
  let avatarUrl = pickProfileAvatar(switcher)
    || pickProfileAvatar(profileLink)
    || pickProfileAvatar(document.querySelector('header'))
    || pickProfileAvatar(document.querySelector('nav'))
    || pickProfileAvatar(document.body);
  let displayName = '';
  let handle = handleFromHref(profileLink?.getAttribute('href'))
    || handleFromAvatarContainer();

  if (switcher) {
    const lines = (switcher.innerText || switcher.textContent || '')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    displayName = lines.find((l) => l && !l.startsWith('@') && l.length < 80) || '';
    handle = handle || lines.find((l) => l.startsWith('@')) || '';
  }

  if (!handle) {
    const named = document.querySelector('[data-testid="UserName"] a[href^="/"]');
    handle = handleFromHref(named?.getAttribute('href'));
  }
  if (!handle) {
    for (const a of document.querySelectorAll('nav a[href^="/"], header a[href^="/"]')) {
      handle = handleFromHref(a.getAttribute('href'));
      if (handle) break;
    }
  }

  if (!displayName && handle) displayName = handle.replace(/^@/, '');
  if (!handle && !avatarUrl) return null;

  return {
    handle: handle || null,
    displayName: displayName || null,
    avatarUrl: avatarUrl || null,
  };
}

async function enrichOwnProfile(raw) {
  const profile = raw ? { ...raw } : null;
  if (!profile) return null;
  if (profile.avatarUrl && !profile.avatarB64) {
    const b64 = await fetchAvatarDataUrl(profile.avatarUrl);
    if (b64) profile.avatarB64 = b64;
  }
  return profile;
}

async function reportOwnProfile() {
  const profile = await enrichOwnProfile(scrapeOwnProfile());
  if (!profile) return;
  try {
    chrome.runtime.sendMessage({ type: 'profile_update', profile }).catch(() => {});
  } catch {
    /* extension context */
  }
}

async function fetchAvatarDataUrl(url) {
  const clean = String(url || '').split('?')[0].trim();
  if (!clean || !/^https?:\/\//i.test(clean)) return null;
  try {
    const res = await fetch(clean, { credentials: 'omit', cache: 'force-cache' });
    if (!res.ok) return null;
    const blob = await res.blob();
    if (!blob.size || blob.size > 200000) return null;
    const dataUrl = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => resolve('');
      reader.readAsDataURL(blob);
    });
    return dataUrl && dataUrl.startsWith('data:') ? dataUrl.slice(0, 200000) : null;
  } catch {
    return null;
  }
}

async function enrichCandidateAvatars(items = []) {
  for (const item of items) {
    const metrics = item.metrics || (item.metrics = {});
    if (metrics.authorAvatarB64 || !metrics.authorAvatarUrl) continue;
    const b64 = await fetchAvatarDataUrl(metrics.authorAvatarUrl);
    if (b64) metrics.authorAvatarB64 = b64;
  }
  return items;
}

function scrapeAuthorFromArticle(article, primaryAuthor) {
  const avatarImg =
    article.querySelector('[data-testid="Tweet-User-Avatar"] img') ||
    article.querySelector('[data-testid="UserAvatar-Container"] img') ||
    article.querySelector('img[src*="profile_images"]');
  const avatarUrl = avatarImg?.src
    ? avatarImg.src.replace(/_normal(\.\w+)$/, '_bigger$1')
    : null;
  const nameBlock = article.querySelector('[data-testid="User-Name"]');
  let displayName = '';
  let handle = primaryAuthor || '';
  if (nameBlock) {
    const lines = (nameBlock.innerText || nameBlock.textContent || '')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    displayName = lines.find((l) => !l.startsWith('@')) || lines[0] || '';
    const h = lines.find((l) => l.startsWith('@'));
    if (h) handle = h;
  }
  if (!handle && primaryAuthor) handle = primaryAuthor;
  return { handle, displayName, avatarUrl };
}

function scrapeMediaFromArticle(article, quoteEl = null) {
  const scope = quoteEl || article;
  const urls = [];
  const types = [];
  const seen = new Set();

  const add = (url, type) => {
    const u = String(url || '').split('?')[0].trim();
    if (!u || seen.has(u)) return;
    if (!/^https?:\/\//i.test(u)) return;
    seen.add(u);
    urls.push(u);
    types.push(type || 'image');
  };

  for (const img of scope.querySelectorAll('[data-testid="tweetPhoto"] img, img[src*="pbs.twimg.com/media"]')) {
    const src = img.getAttribute('src') || img.currentSrc;
    if (src && !src.includes('profile_images')) add(src, 'image');
  }
  for (const video of scope.querySelectorAll('video')) {
    const src = video.getAttribute('src') || video.querySelector('source')?.getAttribute('src');
    if (src) add(src, 'video');
  }
  for (const poster of scope.querySelectorAll('[data-testid="videoPlayer"], [data-testid="videoComponent"]')) {
    const vid = poster.querySelector('video');
    const src = vid?.getAttribute('src') || poster.querySelector('source')?.getAttribute('src');
    if (src) add(src, 'video');
    const bg = poster.querySelector('[style*="background"]');
    const style = bg?.getAttribute('style') || '';
    const m = style.match(/url\(["']?(https?:[^"')]+)["']?\)/i);
    if (m) add(m[1], 'video');
  }

  return { mediaUrls: urls.slice(0, 4), mediaTypes: types.slice(0, 4) };
}

function textOf(el) {
  const raw = (el && (el.innerText || el.textContent)) || '';
  return raw.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

function scrapeArticles(maxCards = 30, profileHandle = null) {
  const profile = profileHandle ? String(profileHandle).replace(/^@/, '').toLowerCase() : null;
  // Skip articles nested in another one: in the new layout a quoted post is its own <article>.
  const articles = [...document.querySelectorAll('article[data-testid="tweet"], article')].filter((a) => !a.parentElement?.closest('article')).slice(0, maxCards);
  const out = [];
  for (const article of articles) {
    const socialCtx = article.querySelector('[data-testid="socialContext"]');
    const socialText = (socialCtx?.innerText || socialCtx?.textContent || '').trim();
    const isRepost = /\breposted\b/i.test(socialText);
    const quoteEl = article.querySelector('[data-testid="quoteTweet"]');

    const statusLinks = [...article.querySelectorAll('a[href*="/status/"]')];
    const outerLinks = statusLinks.filter((a) => !quoteEl || !quoteEl.contains(a));
    const primaryLink = outerLinks[0] || statusLinks[0];
    const primary = parseStatusLink(primaryLink?.getAttribute('href') || '');
    if (!primary) continue;

    // New X UI (2026-12): no test ids; the post text is div[dir=auto][lang].
    let textEls = [...article.querySelectorAll('[data-testid="tweetText"]')];
    if (!textEls.length) textEls = [...article.querySelectorAll('div[dir="auto"][lang]')];
    let commentary = '';
    let targetText = '';
    let target = null;
    if (quoteEl) {
      for (const el of textEls) {
        const chunk = textOf(el);
        if (quoteEl.contains(el)) targetText = chunk;
        else if (chunk) commentary = chunk;
      }
      const quoteLink = quoteEl.querySelector('a[href*="/status/"]');
      target = parseStatusLink(quoteLink?.getAttribute('href') || '');
    } else if (isRepost) {
      target = primary;
      targetText = textOf(textEls[0]);
      commentary = '';
    } else {
      commentary = textOf(textEls[0]);
    }

    const authorHandle = primary.author.replace(/^@/, '').toLowerCase();
    const postKind = quoteEl ? 'quote' : isRepost ? 'repost' : 'original';
    const displayText = commentary || targetText || '';
    const { mediaUrls, mediaTypes } = scrapeMediaFromArticle(article, quoteEl);
    if (!displayText && !mediaUrls.length) continue;

    const likeLabel =
      article.querySelector('[data-testid="like"]')?.getAttribute('aria-label') ||
      article.querySelector('[aria-label*="Like"]')?.getAttribute('aria-label') ||
      article.querySelector('[data-engagement-action="like"] [aria-label]')?.getAttribute('aria-label') ||
      '';
    const replyLabel =
      article.querySelector('[data-testid="reply"]')?.getAttribute('aria-label') ||
      article.querySelector('[data-engagement-action="reply"] [aria-label]')?.getAttribute('aria-label') ||
      '';
    const repostLabel =
      article.querySelector('[data-testid="retweet"]')?.getAttribute('aria-label') ||
      article.querySelector('[data-engagement-action="retweet"] [aria-label]')?.getAttribute('aria-label') ||
      '';

    const metrics = {
      likes: parseCount(likeLabel),
      replies: parseCount(replyLabel),
      reposts: parseCount(repostLabel),
      postKind,
      sourceHandle: profile || null,
    };
    const isOutsideQuote = (el) => !quoteEl || !quoteEl.contains(el);
    const showMoreLink = [...article.querySelectorAll('[data-testid="tweet-text-show-more-link"]')].find(isOutsideQuote);
    if (showMoreLink) metrics.truncated = true;
    const timeEl = [...article.querySelectorAll('time[datetime]')].find(isOutsideQuote);
    if (timeEl) metrics.postedAt = timeEl.getAttribute('datetime');
    // No <time> in the new UI: the status id is a snowflake that encodes the post time.
    else { try { metrics.postedAt = new Date(Number((BigInt(primary.tweetId) >> 22n) + 1288834974657n)).toISOString(); } catch { /* not a snowflake */ } }
    const analyticsLink = [...article.querySelectorAll('a[href$="/analytics"]')].find(isOutsideQuote);
    const views = parseCount(analyticsLink?.getAttribute('aria-label') || '');
    if (views > 0) metrics.views = views;
    const bookmarkEl = [...article.querySelectorAll('[data-testid="bookmark"]')].find(isOutsideQuote);
    const bookmarks = parseCount(bookmarkEl?.getAttribute('aria-label') || '');
    if (bookmarks > 0) metrics.bookmarks = bookmarks;
    const rt = (article.innerText || '').slice(0, 300).match(/Replying to (@\w+)/);
    if (rt) { metrics.isReply = true; metrics.replyingTo = rt[1]; }

    if (commentary) metrics.commentary = commentary.slice(0, 2000);
    if (target || (postKind !== 'original' && primary)) {
      const t = target || primary;
      metrics.targetTweetUrl = t.tweetUrl;
      metrics.targetTweetId = t.tweetId;
      metrics.targetAuthor = t.author;
      if (targetText) metrics.targetText = targetText.slice(0, 2000);
    }
    if (mediaUrls.length) {
      metrics.mediaUrls = mediaUrls;
      metrics.mediaTypes = mediaTypes;
    }
    const authorInfo = scrapeAuthorFromArticle(article, primary.author);
    if (authorInfo.displayName) metrics.authorDisplayName = authorInfo.displayName.slice(0, 120);
    if (authorInfo.avatarUrl) metrics.authorAvatarUrl = authorInfo.avatarUrl;

    const isOwnOriginal = postKind === 'original' && profile && authorHandle === profile;
    const isProfileRepost = isRepost && profile && (
      socialText.toLowerCase().includes(profile)
      || socialText.toLowerCase().includes(`@${profile}`)
    );
    const isProfileQuote = Boolean(quoteEl && profile && authorHandle === profile);
    if (profile && !isOwnOriginal && !isProfileRepost && !isProfileQuote) continue;

    out.push({
      tweetUrl: primary.tweetUrl,
      tweetId: primary.tweetId,
      author: primary.author,
      text: (displayText || '[media post]').slice(0, 2000),
      mediaUrls,
      mediaTypes,
      metrics,
      postKind,
      commentary: commentary.slice(0, 2000) || null,
      targetTweetUrl: metrics.targetTweetUrl || null,
      targetTweetId: metrics.targetTweetId || null,
      targetAuthor: metrics.targetAuthor || null,
      targetText: metrics.targetText || null,
      sourceHandle: profile ? `@${profile}` : null,
      isOwnOriginal,
    });
  }
  return out;
}

/** Community links on X always match /i/communities/<id>, whatever the page layout. */
function scrapeJoinedCommunities(maxCards = 50) {
  const seen = new Set();
  const out = [];
  const links = [...document.querySelectorAll('a[href*="/i/communities/"]')];
  for (const link of links) {
    const href = link.getAttribute('href') || '';
    const m = href.match(/\/i\/communities\/(\d+)/);
    if (!m) continue;
    const id = m[1];
    if (seen.has(id)) continue;
    seen.add(id);
    let label = textOf(link);
    if (!label) {
      const card = link.closest('[role="link"], article, li');
      label = card ? textOf(card) : '';
    }
    label = (label.split('\n')[0] || '').trim().slice(0, 80);
    out.push({ id, label: label || `Community ${id}`, url: `https://x.com/i/communities/${id}` });
    if (out.length >= maxCards) break;
  }
  return out;
}

async function waitForArticles(timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (document.querySelectorAll('article').length > 0) return true;
    await sleep(250);
  }
  return document.querySelectorAll('article').length > 0;
}

async function executeInstruction(instruction) {
  vlog('execute_start', { type: instruction?.type, id: instruction?.id });
  if (instruction.type === 'scroll') {
    window.scrollBy(0, instruction.amount || 400);
    await humanDelay();
    return { scrolled: true };
  }

  if (instruction.type === 'discover_communities') {
    // The communities-membership page has no <article> tweet cards, just a plain
    // wait for the SPA to render its list.
    await sleep(instruction.waitMs || 4000);
    // The suggested page is split into category tabs (Technology, Business...); open the asked one.
    if (instruction.category) {
      const tab = [...document.querySelectorAll('span, a, div[role="tab"]')]
        .find((el) => !el.children.length && textOf(el) === instruction.category);
      if (!tab) return { communities: [], debugUrl: location.href, debugTitle: `category not found: ${instruction.category}` };
      tab.scrollIntoView({ block: 'center', inline: 'center' });
      tab.click();
      await sleep(3500);
    }
    // Lists lazy-load: scroll a few times so more than the first screen is read.
    if (!instruction.probe) for (let i = 0; i < 3; i++) { window.scrollBy(0, window.innerHeight); await sleep(1200); }
    const communities = scrapeJoinedCommunities(instruction.maxCards || 50);
    // Debug breadcrumb: the target URL is unverified, so when nothing is found
    // we need to know what page actually rendered rather than guess again blind.
    return { communities, debugUrl: location.href, debugTitle: document.title, ...(instruction.debug ? { pageText: (document.querySelector('main') || document.body).innerText.slice(0, 2500) } : {}), ...(instruction.probe ? { probeHtml: [...document.querySelectorAll(instruction.probe)].slice(0, 3).map((e) => e.outerHTML.replace(/<svg[\s\S]*?<\/svg>/g, '<svg/>').replace(/<img[^>]*>/g, '<img/>').replace(/ (class|style|srcset)="[^"]*"/g, '').replace(/<style[\s\S]*?<\/style>/g, '').slice(0, instruction.probeMax || 15000)) } : {}) };
  }

  if (instruction.type === 'scrape_feed' || instruction.type === 'scrape_search') {
    await waitForArticles(instruction.waitMs || 12000);
    // ponytail: up to 100 scrolls (~1.2s each) for deep profile crawls; stops early at the end of the timeline.
    const pages = Math.min(100, Math.max(1, Number(instruction.maxPages) || 1));
    let collected = [];
    let stuck = 0;
    let reachedEnd = pages === 1;
    for (let i = 0; i < pages; i++) {
      // Only filter by profile handle on source/watched profile scrapes.
      // Community labels must NOT be passed here or every article is skipped.
      const profileFilter = (instruction.source === 'source' || instruction.source === 'watched' || instruction.source === 'voice')
        ? (instruction.profileHandle || instruction.group || null)
        : (instruction.profileHandle || null);
      collected = collected.concat(scrapeArticles(
        instruction.maxCards || 30,
        profileFilter,
      ));
      if (i + 1 < pages) {
        const y = window.scrollY;
        window.scrollBy(0, Math.floor(window.innerHeight * 0.85));
        await sleep(1200);
        // Bottom reached (scroll did not move) twice in a row, with time for X to load more: done.
        if (window.scrollY === y) {
          if (++stuck >= 3) { reachedEnd = true; break; }
          await sleep(1500);
        } else stuck = 0;
      }
    }
    const seen = new Set();
    const candidates = [];
    for (const c of collected) {
      if (seen.has(c.tweetId)) continue;
      seen.add(c.tweetId);
      candidates.push({
        ...c,
        source: instruction.source || (instruction.type === 'scrape_search' ? 'search' : 'timeline'),
        group: instruction.group || null,
      });
    }
    const profile = /x\.com|twitter\.com/i.test(location.hostname)
      ? await enrichOwnProfile(scrapeOwnProfile())
      : null;
    const trimmed = candidates.slice(0, instruction.maxCards || 40);
    await enrichCandidateAvatars(trimmed);
    return {
      candidates: trimmed,
      profile,
      // false = stopped at the maxPages cap with more timeline left; the caller asks before going deeper.
      reachedEnd,
      pageUrl: location.href,
      ...(instruction.debug ? { articleHtml: [...document.querySelectorAll('article')].slice(0, 2).map((a) => a.outerHTML.replace(/<svg[\s\S]*?<\/svg>/g, '<svg/>').replace(/ (class|style)="[^"]*"/g, '').slice(0, 12000)) } : {}),
      scroll: { y: window.scrollY, h: document.documentElement.scrollHeight, vh: window.innerHeight, articles: document.querySelectorAll('article').length, hidden: document.hidden },
    };
  }

  throw new Error(`Unknown instruction type: ${instruction.type}`);
}

// ponytail: expose for goal6 synthetic DOM proof (Playwright inject)
globalThis.__xgorithmTest = {
  detectBlocker,
  executeInstruction,
  scrapeArticles,
  scrapeAuthorFromArticle,
  enrichCandidateAvatars,
  scrapeOwnProfile,
  enrichOwnProfile,
  fetchAvatarDataUrl,
  SELECTORS,
  humanDelay,
};

// Reinject-safe: force-inject updates the executor; only one listener stays registered.
globalThis.__xgorithmExecuteInstruction = executeInstruction;

if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
  if (!globalThis.__xgorithmListenerInstalled) {
    globalThis.__xgorithmListenerInstalled = true;
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message.type === 'ping') {
        sendResponse({ ok: true, pong: true });
        return false;
      }
      if (message.type === 'scrape_profile') {
        enrichOwnProfile(scrapeOwnProfile())
          .then((profile) => sendResponse({ ok: true, profile, loadedAt: performance.timeOrigin }))
          .catch(() => sendResponse({ ok: true, profile: scrapeOwnProfile(), loadedAt: performance.timeOrigin }));
        return true;
      }
      if (message.type === 'inline_draft_result') {
        globalThis.__xgorithmOnInlineDraft?.(message);
        sendResponse({ ok: true });
        return false;
      }
      if (message.type !== 'execute') return false;

      const run = globalThis.__xgorithmExecuteInstruction || executeInstruction;
      run(message.instruction)
        .then((result) => sendResponse({ ok: true, result }))
        .catch((err) => sendResponse({ ok: false, error: String(err) }));

      return true;
    });
  }
}

function currentTweetContext() {
  const m = location.pathname.match(/\/([^/]+)\/status\/(\d+)/);
  if (!m) return null;
  const article = document.querySelector('article');
  const text = textOf(article?.querySelector('[data-testid="tweetText"]') || article);
  return {
    author: `@${m[1]}`,
    tweetUrl: `https://x.com/${m[1]}/status/${m[2]}`,
    tweetText: String(text).slice(0, 1000),
  };
}

function ensureInlineUi() {
  if (document.getElementById('xgorithm-inline-root')) return;
  const root = document.createElement('div');
  root.id = 'xgorithm-inline-root';
  root.innerHTML = `
    <style>
      #xgorithm-inline-root { position: fixed; right: 18px; bottom: 88px; z-index: 2147483646; font-family: system-ui, sans-serif; }
      #xgorithm-inline-root button { cursor: pointer; border: 0; border-radius: 999px; padding: 10px 14px; background: #0f7a5a; color: #fff; font-weight: 600; box-shadow: 0 8px 24px rgba(0,0,0,.18); }
      #xgorithm-inline-panel { display:none; margin-bottom: 10px; width: min(340px, calc(100vw - 36px)); background: #fff; color: #111; border: 1px solid rgba(0,0,0,.12); border-radius: 14px; padding: 12px; box-shadow: 0 12px 40px rgba(0,0,0,.18); }
      #xgorithm-inline-panel.open { display:block; }
      #xgorithm-inline-panel textarea { width: 100%; min-height: 88px; resize: vertical; font: inherit; }
      #xgorithm-inline-panel .row { display:flex; gap:8px; margin-top:8px; }
      #xgorithm-inline-panel .row button { flex:1; }
      #xgorithm-inline-panel .ghost { background:#eef2f5; color:#111; }
      #xgorithm-inline-status { font-size: 12px; color:#5a6570; margin-top:6px; }
    </style>
    <div id="xgorithm-inline-panel">
      <div style="font-weight:700;margin-bottom:6px;">Draft reply</div>
      <textarea id="xgorithm-inline-text" placeholder="AI draft appears here…"></textarea>
      <div class="row">
        <button type="button" class="ghost" id="xgorithm-inline-regen">Regenerate</button>
        <button type="button" id="xgorithm-inline-send">Approve & send</button>
      </div>
      <div id="xgorithm-inline-status"></div>
    </div>
    <button type="button" id="xgorithm-inline-toggle">Draft reply</button>
  `;
  document.documentElement.appendChild(root);

  const panel = root.querySelector('#xgorithm-inline-panel');
  const status = root.querySelector('#xgorithm-inline-status');
  const textEl = root.querySelector('#xgorithm-inline-text');
  const requestId = () => `inline-${Date.now()}`;

  async function requestDraft() {
    const ctx = currentTweetContext();
    if (!ctx) {
      status.textContent = 'Open a single tweet page first.';
      return;
    }
    status.textContent = 'Drafting…';
    const id = requestId();
    globalThis.__xgorithmInlineRequestId = id;
    chrome.runtime.sendMessage({
      type: 'inline_draft_request',
      requestId: id,
      ...ctx,
    }, (res) => {
      if (chrome.runtime.lastError) {
        status.textContent = chrome.runtime.lastError.message;
        return;
      }
      if (!res?.ok) {
        status.textContent = res?.error || 'Draft failed';
        return;
      }
      textEl.value = res.text || '';
      status.textContent = res.voice ? 'Voice-matched draft ready.' : 'Draft ready.';
    });
  }

  root.querySelector('#xgorithm-inline-toggle').onclick = async () => {
    const open = panel.classList.toggle('open');
    if (open) await requestDraft();
  };
  root.querySelector('#xgorithm-inline-regen').onclick = () => requestDraft();
  root.querySelector('#xgorithm-inline-send').onclick = () => {
    const ctx = currentTweetContext();
    const text = textEl.value.trim();
    if (!ctx || !text) {
      status.textContent = 'Need a tweet page and draft text.';
      return;
    }
    status.textContent = 'Sending…';
    chrome.runtime.sendMessage({
      type: 'inline_draft_send',
      text,
      tweetUrl: ctx.tweetUrl,
    }, (res) => {
      if (chrome.runtime.lastError) {
        status.textContent = chrome.runtime.lastError.message;
        return;
      }
      status.textContent = res?.ok ? 'Queued for send.' : (res?.error || 'Send failed');
    });
  };

  globalThis.__xgorithmOnInlineDraft = (message) => {
    if (message.requestId && message.requestId !== globalThis.__xgorithmInlineRequestId) return;
    if (!message.ok) {
      status.textContent = message.error || 'Draft failed';
      return;
    }
    textEl.value = message.text || '';
    status.textContent = 'Draft ready.';
    panel.classList.add('open');
  };
}

// Passive home/search scrape disabled: reply candidates come only from configured communities.
async function maybePassiveScrape() {
  return;
}

// Force-reinject re-runs this file; the timers below must only be armed once.
if (typeof chrome !== 'undefined' && !globalThis.__xgorithmBooted) {
  globalThis.__xgorithmBooted = true;
  let profileOkAt = 0;
  const maybeReportProfile = () => {
    if (!/x\.com|twitter\.com/i.test(location.hostname)) return;
    const now = Date.now();
    if (profileOkAt && now - profileOkAt < 5 * 60 * 1000) return;
    const raw = scrapeOwnProfile();
    if (!raw) return;
    reportOwnProfile().then(() => {
      if (raw.handle) profileOkAt = Date.now();
    }).catch(() => {});
  };
  setTimeout(maybeReportProfile, 800);
  setInterval(maybeReportProfile, 20 * 1000);

  setTimeout(() => { maybePassiveScrape(); }, 8000);
  setInterval(() => { maybePassiveScrape(); }, 10 * 60 * 1000);
  // Draft-reply overlay belongs to the xgorithm dashboard extension, not this executor.
}

console.log('[x-mcp] content script ready on', location.hostname);
})();
