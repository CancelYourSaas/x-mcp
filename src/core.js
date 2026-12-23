'use strict';

// Shared operations behind both the MCP server and the web page.
// Publishing operations (schedulePosts, sendReply, sendNow, postAllQueued) do NOTHING without
// confirm:true: they validate, then return a preview. Validation always runs first.
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const { checkText } = require('./guard');
const { parseAt, localDay } = require('./time');
const { topPosts, replyOpportunities, searchPosts, gnorm, sameGroup, tweetKey, authorOf, OWN_SOURCES } = require('./rank');
const { createCache } = require('./cache');
const { buildCalendar, buildStats } = require('./calendar');
const { generateBatch } = require('./generate');
const { notConnected, rejectedHint } = require('./bridge');

const CONFIRM = 'Nothing was sent. To proceed, call again with confirm:true.';
const MAX_POSTS_PER_CALL = 50;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_VIDEO_BYTES = 15 * 1024 * 1024; // the extension's cap per file
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm' };
const BEST_SLOT = 'best-hour slot (next free slot in your post window)';

// Images up to 5 MB; videos (mp4/mov/webm) up to 15 MB unless images only.
function readImage(imagePath, { video = false } = {}) {
  const mime = MIME[path.extname(imagePath).toLowerCase()];
  if (!mime || (!video && mime.startsWith('video/'))) throw new Error(`image ${imagePath}: must be a png, jpg, gif or webp file${video ? ' (or an mp4, mov or webm video)' : ''}`);
  let bytes;
  try {
    bytes = fs.readFileSync(imagePath);
  } catch {
    throw new Error(`image not found or unreadable: ${imagePath}`);
  }
  const isVideo = mime.startsWith('video/');
  if (bytes.length > (isVideo ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES)) throw new Error(`${isVideo ? 'video' : 'image'} ${imagePath} is over ${isVideo ? 15 : 5} MB`);
  return `data:${mime};base64,${bytes.toString('base64')}`;
}

function createCore({ client, store, cache = createCache({ enabled: false }), extension = null, env = process.env, now = () => new Date() }) {
  async function direct() {
    if (!extension?.connected) return false;
    return !!(await extension.connected());
  }
  const projectOf = (id) => store.projectOf(id);

  async function ownerHandle() {
    try {
      return (await client.voice())?.voice?.profile?.handle || null;
    } catch {
      return null;
    }
  }

  async function findJob(jobId) {
    const job = (await client.jobs()).items.find((j) => j.id === jobId);
    if (!job) throw new Error(`job ${jobId} not found`);
    return job;
  }

  // Jobs that may be sent now; replies also need a target tweet.
  function assertSendable(job) {
    if (!['draft', 'queued', 'error'].includes(job.status)) throw new Error(`job ${job.id} is ${job.status}; only draft, queued or error jobs can be sent`);
    if (job.type === 'reply' && !job.tweetUrl) throw new Error(`reply ${job.id} has no target tweet`);
  }

  // Everything we already replied to: the local ledger plus reply jobs the dashboard has queued, sending or done.
  async function sentReplies() {
    const ledger = store.replies();
    const known = new Set(ledger.map((r) => r.jobId).filter(Boolean));
    const { items } = await client.jobs();
    const fromJobs = items
      .filter((j) => j.type === 'reply' && ['queued', 'sending', 'done', 'unconfirmed'].includes(j.status) && !known.has(j.id))
      .map((j) => ({ tweetId: tweetKey(j.tweetUrl), tweetUrl: j.tweetUrl, text: j.text, jobId: j.id, at: j.sentAt || j.updatedAt || null, when: j.status === 'queued' ? (j.scheduledFor || j.sentAt || j.updatedAt || null) : (j.sentAt || j.updatedAt || null), status: j.status }));
    return [...ledger, ...fromJobs];
  }

  const hasLink = (t) => /https?:|www\.|\b[\w-]+\.(com|io|ai|app|dev|net|org|co)\b/i.test(t);
  const wording = (t) => String(t || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

  // Refuses a second reply to the same post (by status id) unless allowRepeat. Replying to a
  // different comment in the same thread is fine: each comment has its own status id.
  async function assertNotReplied(tweetUrl, { allowRepeat = false, exceptJobId, text } = {}) {
    const id = tweetKey(tweetUrl);
    const sent = (await sentReplies()).filter((r) => r.jobId !== exceptJobId);
    // The same pitch under post after post gets accounts flagged: every reply with a link must be worded anew.
    if (text && hasLink(text) && sent.some((r) => wording(r.text) === wording(text))) {
      throw new Error(`this reply with a link was already sent word for word: ${JSON.stringify(text.slice(0, 80))}. Nothing was sent. Write it differently for this post.`);
    }
    const prior = sent.filter((r) => r.tweetId === id);
    if (prior.length && !allowRepeat) {
      throw new Error(`already replied to ${tweetUrl} (${prior.length}x, last: ${JSON.stringify(prior[prior.length - 1].text)}). Nothing was sent. Pass allowRepeat:true only if a second reply is really wanted.`);
    }
    return prior;
  }

  // Soft per-author limit (setting maxRepliesPerAuthorPerDay, default 2, 0 = off): replies sent or queued for one
  // calendar day to the same author. allowRepeat overrides it, like it does for a second reply to the same post.
  const authorCap = async () => {
    const v = (await client.settings().catch(() => ({})))?.maxRepliesPerAuthorPerDay;
    return Number.isInteger(v) && v >= 0 ? v : 2;
  };
  async function authorCounts(exceptJobId) {
    const counts = new Map();
    for (const r of await sentReplies()) {
      const when = r.when || r.at;
      const a = authorOf(r.tweetUrl);
      if ((exceptJobId && r.jobId === exceptJobId) || !when || !a) continue;
      const k = `${localDay(when)}|${a}`;
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    return counts;
  }
  async function assertAuthorCap(tweetUrl, { allowRepeat = false, exceptJobId, at, extra } = {}) {
    const cap = await authorCap();
    const a = authorOf(tweetUrl);
    if (!cap || !a || allowRepeat) return;
    const k = `${localDay(at && !Number.isNaN(Date.parse(at)) ? at : now())}|${a}`;
    const n = ((await authorCounts(exceptJobId)).get(k) || 0) + (extra?.get(k) || 0);
    if (n >= cap) throw new Error(`already ${n} repl${n === 1 ? 'y' : 'ies'} to @${a} for ${k.split('|')[0]} (limit ${cap}, setting maxRepliesPerAuthorPerDay). Nothing was sent. Pass allowRepeat:true to override, or change the setting.`);
  }

  function recordReply(tweetUrl, text, jobId) {
    store.addReply({ tweetId: tweetKey(tweetUrl), tweetUrl, text, jobId, at: now().toISOString() });
  }

  function requireProject(name) {
    if (!name) return null;
    const p = store.getProject(name);
    if (!p) throw new Error(`unknown project "${name}" (known: ${store.projects().map((x) => x.name).join(', ')})`);
    return p.name;
  }

  // Validates everything that will be published; throws on the first problem. No network.
  function validatePosts(posts, { longForm = false, requireFuture = true } = {}) {
    if (!Array.isArray(posts) || !posts.length) throw new Error('no posts given');
    if (posts.length > MAX_POSTS_PER_CALL) throw new Error(`too many posts (max ${MAX_POSTS_PER_CALL} per call)`);
    return posts.map((p, i) => {
      const label = `post ${i + 1}`;
      const text = String(p.text || '').trim();
      const g = checkText(text, { longForm });
      if (!g.ok) throw new Error(`${label}: ${g.error}`);
      let at = null;
      if (p.at) {
        try { at = parseAt(p.at); } catch (e) { throw new Error(`${label}: ${e.message}`); }
        if (requireFuture && new Date(at) <= now()) throw new Error(`${label}: time ${p.at} is in the past`);
      }
      const project = requireProject(p.project);
      const community = p.community ? String(p.community).trim() : null;
      let dataUrl = null;
      let image = null;
      if (p.imageDataUrl) {
        if (!/^data:image\/(png|jpeg|jpg|gif|webp);base64,/.test(p.imageDataUrl)) throw new Error(`${label}: image must be a png, jpg, gif or webp data URL`);
        dataUrl = p.imageDataUrl;
        image = 'attached image';
      } else if (p.imagePath) {
        try { dataUrl = readImage(p.imagePath); } catch (e) { throw new Error(`${label}: ${e.message}`); }
        image = p.imagePath;
      }
      return { text, at, project, community, dataUrl, image };
    });
  }

  async function uploadAll(dataUrl) {
    if (!dataUrl) return undefined;
    return [(await client.uploadMedia(dataUrl)).url];
  }

  // The local backend sends synchronously (done + url); the dashboard backend only accepts the job (sending).
  const sentStatus = (r, fallback = 'sending') => (r?.item?.status === 'done' ? { status: 'sent', url: r.item.publishedUrl || null } : { status: fallback });
  const statusId = (url) => String(url || '').match(/status\/(\d+)/)?.[1] || null;
  const whyFailed = (err) => String(err.message || err).replace(/^dashboard \w+ \S+ failed \(\d+\): /, '');

  const communityList = (cfg) => (cfg.communities || []).map((c) => ({ label: c.label, id: c.id, url: c.url, active: true }));
  const failure = (err) => `live scrape failed (${err.status || 'error'}): ${whyFailed(err)}`;

  // The cache key of a community: its id when it is configured in the dashboard, else the normalised name.
  // `aliases` are every name stored posts of this community may carry: posts are tagged with the label at
  // scrape time, so filtering must accept the label, the id and the default "Community <id>" label (posts
  // harvested before the community got a real label still match).
  async function resolveTarget(group) {
    const name = String(group).trim();
    const id = name.match(/communities\/(\d+)/)?.[1] || name; // an id, a community url or a name
    try { // "buildinpublic" -> the configured label "Build in public"
      const hit = ((await client.settings()).communities || []).find((c) => c.id === id || (gnorm(name) && gnorm(c.label) === gnorm(name)));
      if (hit) return { key: hit.id, label: hit.label || hit.id, arg: hit.label || hit.id, aliases: [hit.label || hit.id, hit.id, `Community ${hit.id}`] };
    } catch { /* keep the name as given */ }
    // not configured (or settings unreachable): a numeric id or community url still matches its default label
    if (/^\d{10,25}$/.test(id)) return { key: `community:${id}`, label: `Community ${id}`, arg: id, aliases: [name, id, `Community ${id}`] };
    return { key: `community:${gnorm(name)}`, label: name, arg: name, aliases: [name] };
  }

  // Newest data for one target: a cache snapshot younger than the TTL, else a live scrape (saved to
  // the cache). refresh forces the scrape. Never throws: a failure returns the reason (stale).
  async function loadTarget(target, { kind, refresh }) {
    const snap = refresh ? null : cache.fresh(target.key);
    if (snap) return { source: 'cache', scrapedAt: snap.scrapedAt, snapshotIds: snap.ids };
    try {
      const r = await client.scrapeLive(kind === 'profile' ? { kind: 'profile' } : kind === 'source' ? { kind: 'source', handle: target.arg } : { kind: 'community', community: target.arg });
      const items = r.items || [];
      cache.save(target.key, { label: target.label, items, scrapedAt: r.scrapedAt });
      return { source: 'live', scrapedAt: r.scrapedAt || null, items };
    } catch (err) {
      return { error: failure(err) };
    }
  }

  // Posts merged into DB candidates, deduped by status id. The DB row keeps its fields
  // (id, status, group); the newer text and metrics win.
  function mergeFresh(dbItems, extra, group) {
    const byId = new Map(dbItems.map((c) => [statusId(c.tweetUrl) || c.id, c]));
    for (const l of extra) {
      const sid = statusId(l.url);
      if (!sid) continue;
      const db = byId.get(sid);
      byId.set(sid, db
        ? { ...db, text: l.text || db.text, metrics: { ...db.metrics, ...l.metrics } }
        : { id: sid, source: 'community', group: l.group || group, status: 'new', author: l.author, text: l.text, tweetUrl: l.url, metrics: l.metrics });
    }
    return [...byId.values()];
  }

  // DB candidates + cached posts (+ a cache hit or live scrape of the group when fresh).
  // `group` in the result is what to filter on: the resolved aliases, never the raw argument (an id
  // like "1493…" never equals the stored label "Community 1493…").
  async function withFresh(items, { group, fresh, refresh }) {
    const target = group ? await resolveTarget(group) : null;
    const groups = target?.aliases;
    const base = mergeFresh(items, cache.posts(target?.key), target?.label);
    if (!fresh || !group) return { items: base, group: groups, meta: { fresh: false, source: 'db' } };
    const r = await loadTarget(target, { kind: 'community', refresh });
    if (r.error) return { items: base, group: groups, meta: { fresh: false, stale: true, reason: r.error, source: 'db' } };
    return { items: r.items ? mergeFresh(base, r.items, target.label) : base, group: groups, meta: { fresh: true, source: r.source, scrapedAt: r.scrapedAt } };
  }

  // ---------- acting like a user: post, reply, quote, thread, follow ----------
  const STATUS_URL = /^https?:\/\/(www\.|mobile\.)?(x|twitter)\.com\/[A-Za-z0-9_]+\/status\/\d+([/?#].*)?$/i;
  const HANDLE = /^[A-Za-z0-9_]{1,15}$/;
  const MAX_IMAGES = 4;
  const MAX_THREAD = 25;

  function statusUrl(u) {
    const url = String(u || '').trim();
    if (!STATUS_URL.test(url)) throw new Error(`tweetUrl must be an x.com or twitter.com status URL (https://x.com/<user>/status/<id>), got ${JSON.stringify(url.slice(0, 80))}`);
    return url;
  }

  // Up to 4 images, or exactly one video (X does not mix them).
  function loadImages(images) {
    const list = images || [];
    if (list.length > MAX_IMAGES) throw new Error(`at most ${MAX_IMAGES} images per post (got ${list.length})`);
    const out = list.map((p) => ({ path: p, dataUrl: readImage(p, { video: true }) }));
    if (out.some((m) => m.dataUrl.startsWith('data:video/')) && out.length > 1) throw new Error('a post takes one video, or up to 4 images, not both');
    return out;
  }

  // Creates a draft and checks the server stored exactly what was asked (an old server ignored
  // `type` and made a standalone post out of a reply). On any difference the draft is skipped and
  // nothing is sent, queued or posted to a community.
  async function createVerified({ type = 'post', text, texts, tweetUrl, mediaUrls, communityId }) {
    const { item } = await client.createJob({ type, text, texts, tweetUrl, mediaUrls, communityId });
    const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    // how the dashboard stores each kind: a thread is a post with texts, a quote a post with mode source-quote
    const storedType = type === 'reply' ? 'reply' : 'post';
    const problems = [];
    if (item?.type !== storedType) problems.push(`type ${item?.type} instead of ${storedType}`);
    if (String(item?.text || '').trim() !== String(text).trim()) problems.push('text does not match');
    if ((type === 'reply' || type === 'quote') && item?.tweetUrl !== tweetUrl) problems.push('tweetUrl does not match');
    if (type === 'quote' && item?.mode !== 'source-quote') problems.push(`mode ${item?.mode} instead of source-quote`);
    if (type === 'thread' && !same(item?.texts, texts)) problems.push('texts do not match');
    if (type === 'post' && (item?.texts?.length || item?.mode === 'source-quote')) problems.push('stored as a thread or quote');
    if (communityId && item?.communityId !== communityId) problems.push('communityId does not match');
    if (problems.length) {
      let skipped = 'skipped';
      try { await client.skip(item.id); } catch (err) { skipped = `COULD NOT BE SKIPPED (${err.message}); delete or skip it by hand`; }
      throw new Error(`the dashboard created draft ${item?.id} that does not match the request (${problems.join('; ')}), so it was ${skipped} and nothing was sent. The server does not support ${type} jobs yet (or changed the content): update the dashboard.`);
    }
    return item;
  }

  async function resolveCommunity(name) {
    const list = (await client.settings()).communities || [];
    const hit = list.find((c) => c.id === name || gnorm(c.label) === gnorm(name));
    if (!hit) throw new Error(`unknown community "${name}" (known: ${list.map((c) => c.label || c.id).join(', ') || 'none'})`);
    return { id: hit.id, label: hit.label || hit.id };
  }

  function parseWhen(at) {
    if (!at) return null;
    const when = parseAt(at);
    if (new Date(when) <= now()) throw new Error(`time ${at} is in the past`);
    return when;
  }

  // Shared by post, reply, quote and post_thread. Validation and the preview happen first with no
  // mutating call; only confirm:true uploads images, creates the job and sends/queues it.
  async function publish({ kind, text, texts, tweetUrl, images, community, at, confirm, longForm, allowRepeat, draft }) {
    const parts = texts || [text];
    parts.forEach((t, i) => {
      const g = checkText(t, { longForm: longForm && kind === 'post' });
      if (!g.ok) throw new Error(texts ? `part ${i + 1}: ${g.error}` : g.error);
    });
    const imgs = loadImages(images);
    if (community && at && !client.local) throw new Error('scheduled community posts need the local backend: cannot combine community with at on the remote dashboard backend');
    const when = parseWhen(at);
    const comm = community ? await resolveCommunity(community) : null;
    if (kind === 'reply') { await assertNotReplied(tweetUrl, { allowRepeat, text: parts[0] }); await assertAuthorCap(tweetUrl, { allowRepeat, at }); }
    const where = comm && when ? `in the community ${comm.label} at ${when}` : comm ? `in the community ${comm.label}` : when ? `on your timeline at ${when}` : 'on your timeline right now';
    const what = { post: 'post', reply: `reply to ${tweetUrl}`, quote: `quote of ${tweetUrl}`, thread: `${parts.length}-part thread` }[kind];
    const summary = {
      kind, ...(texts ? { parts: parts.map((t, i) => ({ n: i + 1, text: t })) } : { text: parts[0] }),
      ...(tweetUrl ? { target: tweetUrl } : {}), community: comm, at: when || 'now', images: imgs.map((i) => i.path),
    };
    if (draft) { // a suggestion: a draft job for the dashboard, nothing queued or sent
      if (at) throw new Error('draft:true only creates a suggestion: drop at, or drop draft to schedule it');
      const item = await createVerified({ type: kind, text: parts[0], tweetUrl });
      return { ...summary, at: null, status: 'draft', published: false, jobId: item.id, next: 'Review it in the dashboard (Sources tab) and approve it there, or call send_now {jobId} to publish it now.' };
    }
    if (!confirm) return { status: 'preview', ...summary, instruction: `${CONFIRM} This will publish the ${what} ${where} on X.` };
    if (!client.local && (await direct()) && !comm && !when && kind !== 'thread') {
      const result = await extension.dispatch({ type: kind, text: parts[0], tweetUrl, mediaUrls: imgs.map((i) => i.dataUrl) });
      if (kind === 'reply') recordReply(tweetUrl, parts[0], null);
      return { ...summary, status: 'sent', via: 'x-mcp-extension', result };
    }
    const mediaUrls = [];
    for (const i of imgs) mediaUrls.push((await client.uploadMedia(i.dataUrl)).url);
    const item = await createVerified({ type: kind, text: parts[0], texts, tweetUrl, mediaUrls, communityId: when && comm ? comm.id : undefined });
    let sent;
    try {
      if (when) await client.queueJob(item.id, { scheduledFor: when, ...(comm ? { communityId: comm.id } : {}) });
      else if (comm) sent = await client.sendToCommunity(item.id, comm.id);
      else sent = await client.sendNow(item.id);
    } catch (err) {
      if (/unconfirmed/.test(err.message)) throw err; // may be live: never suggest a resend
      throw new Error(`draft ${item.id} was created but not sent: ${err.message}. Retry with send_now {jobId} instead of repeating this call.`);
    }
    if (kind === 'reply') recordReply(tweetUrl, parts[0], item.id);
    return { ...summary, ...sentStatus(sent, when ? 'scheduled' : 'sending'), jobId: item.id };
  }

  async function followAction(handle, follow, confirm) {
    const h = String(handle || '').trim().replace(/^@/, '');
    if (!HANDLE.test(h)) throw new Error(`handle must be an X username like @name (1-15 letters, digits, underscore), got ${JSON.stringify(String(handle).slice(0, 40))}`);
    const verb = follow ? 'follow' : 'unfollow';
    if (!confirm) return { status: 'preview', handle: `@${h}`, action: verb, instruction: `${CONFIRM} This will ${verb} @${h} on your real X account.` };
    const r = (await direct())
      ? await extension.dispatch({ type: 'follow', handle: h, follow })
      : await client.follow(h, follow);
    return { status: 'done', handle: `@${r.handle || h}`, following: r.following, changed: r.changed };
  }

  async function toggleAction(type, tweetUrl, on, confirm) {
    const url = statusUrl(tweetUrl);
    const verb = { repost: on ? 'repost' : 'undo the repost of', like: on ? 'like' : 'unlike' }[type];
    if (!confirm) return { status: 'preview', tweetUrl: url, action: verb, instruction: `${CONFIRM} This will ${verb} ${url} on your real X account.` };
    if (!(await direct())) throw new Error(notConnected());
    const r = await extension.dispatch({ type, tweetUrl: url, on });
    return { status: 'done', ...r };
  }

  // The account's tone settings, voice summary and samples, plus fixed writing rules, for text Claude writes itself.
  async function writingRules({ kind } = {}) {
    if (kind !== 'reply' && kind !== 'post') throw new Error('kind must be "reply" or "post"');
    const [cfg, voice] = await Promise.all([client.settings().catch(() => ({})), client.voice().catch(() => ({}))]);
    const v = voice?.voice || {};
    const str = (x, n) => String(x || '').trim().slice(0, n);
    return {
      kind,
      generalTone: str(cfg?.generalTone, 600),
      tone: str(kind === 'reply' ? cfg?.replyStyleTone : cfg?.postTone, 600),
      about: str(v.about, 600),
      voiceSummary: str(v.brief, 400),
      samples: (Array.isArray(v.samples) ? v.samples : []).filter(Boolean).slice(0, 8).map((x) => str(x, 280)),
      rules: [
        'Follow generalTone and tone; the samples are the ground truth for rhythm and vocabulary, never copy their content.',
        'Plain, human, first person. No hashtags. No em dashes.',
        'Max 280 characters unless longForm was asked for.',
        'No invented numbers, users, revenue or quotes.',
        ...(kind === 'reply' ? ['React to the specific post; at most one question.'] : []),
      ],
      howToUse: `Write the ${kind} text following these rules, then pass it to the tool.`,
    };
  }

  // ---------- sources and settings ----------
  const sourceRows = (cfg) => (Array.isArray(cfg.sources) && cfg.sources.length ? cfg.sources : cfg.sourceAccounts || []);
  const sourceHandle = (row) => `@${String(typeof row === 'string' ? row : row?.handle || '').trim().replace(/^@+/, '')}`;
  const sameHandle = (a, b) => sourceHandle(a).toLowerCase() === sourceHandle(b).toLowerCase();
  const cleanHandle = (handle) => {
    const h = String(handle || '').trim().replace(/^@+/, '');
    if (!HANDLE.test(h)) throw new Error(`handle must be an X username like @name (1-15 letters, digits, underscore), got ${JSON.stringify(String(handle).slice(0, 40))}`);
    return `@${h}`;
  };

  const isInt = (min, max) => (v) => Number.isInteger(v) && v >= min && v <= max;
  const isBool = (v) => typeof v === 'boolean';
  const isTone = (v) => typeof v === 'string' && v.length <= 600;
  const isTime = (v) => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
  // writable dashboard settings: check, and whether changing it affects what gets published (needs confirm)
  const SETTING_RULES = {
    postsPerDay: { ok: isInt(1, 50), risky: true, hint: 'an integer 1-50' },
    repliesPerDay: { ok: isInt(1, 100), risky: true, hint: 'an integer 1-100' },
    maxRepliesPerAuthorPerDay: { ok: isInt(0, 50), risky: true, hint: 'an integer 0-50: soft limit of replies to one author per day (default 2, 0 = no limit)' },
    enabled: { ok: isBool, risky: true, hint: 'true or false' },
    postWindowStart: { ok: isTime, risky: true, hint: 'HH:mm' },
    postWindowEnd: { ok: isTime, risky: true, hint: 'HH:mm' },
    postModes: { ok: (v) => Array.isArray(v) && v.length > 0 && v.every((m) => typeof m === 'string' && m.trim()), hint: 'a list of non-empty strings' },
    generalTone: { ok: isTone, hint: 'text up to 600 characters' },
    replyStyleTone: { ok: isTone, hint: 'text up to 600 characters' },
    postTone: { ok: isTone, hint: 'text up to 600 characters' },
    harvestEnabled: { ok: isBool, hint: 'true or false' },
    harvestPages: { ok: isInt(1, 30), hint: 'an integer 1-30' },
    communityHarvestEnabled: { ok: isBool, hint: 'true or false' },
    communityHarvestTimesPerDay: { ok: isInt(1, 2), hint: '1 or 2' },
    communityHarvestPages: { ok: isInt(1, 30), hint: 'an integer 1-30' },
    autoSuggestReplies: { ok: isBool, hint: 'true or false' },
    trendPostsPerDay: { ok: isInt(0, 3), risky: true, hint: 'an integer 0-3: posts written and queued once a day from what went viral (or motivational); 0 = off' },
    about: { ok: isTone, hint: 'text up to 600 characters (who you are, for writing_rules and drafts)' },
    voiceBrief: { ok: isTone, hint: 'text up to 600 characters (how you write)' },
    samples: { ok: (v) => Array.isArray(v) && v.length <= 12 && v.every((x) => typeof x === 'string' && x.length <= 600), hint: 'up to 12 example posts (strings); empty = your latest scraped posts' },
  };
  const SETTING_KEYS = Object.keys(SETTING_RULES);

  async function readSettings() {
    const [cfg, disc] = await Promise.all([client.settings(), client.discoveredCommunities().catch(() => ({}))]);
    const out = {};
    for (const k of SETTING_KEYS) if (cfg[k] !== undefined) out[k] = cfg[k];
    return { ...out, communities: communityList(cfg), discoveredCommunities: (disc.items || []).map(({ label, id, url }) => ({ label, id, url })) };
  }

  // ---------- account: which dashboard account x-mcp acts as ----------
  async function xStatus() {
    const directExtension = (await direct()) ? 'connected' : notConnected({ help: false }) + rejectedHint(await extension?.rejected?.());
    if (client.local) {
      const [me, cfg, q] = await Promise.all([client.me(), client.settings(), client.scheduled({ status: 'active' })]);
      return {
        backend: 'local (x-mcp stores drafts, queue, calendar and scrapes itself; X actions run through the extension)',
        xHandle: me.profile?.handle || null,
        directExtension,
        automation: cfg.enabled ? 'on: due queued posts are sent while x-mcp runs' : 'off: queued posts wait',
        today: { posts: `${me.postsSentToday}/${cfg.postsPerDay}`, replies: `${me.repliesSentToday}/${cfg.repliesPerDay}` },
        queue: { count: q.items.length, next: q.items.map((j) => j.scheduledFor).filter(Boolean).sort()[0] || null },
        harvest: client.harvestStatusNow(),
      };
    }
    let me;
    try { me = await client.me(); } catch (err) {
      // ponytail: dashboard down should not hide whether the extension is connected
      return { directExtension, dashboard: `not running (optional, only the dashboard tools need it): ${err.message}`, server: client.url };
    }
    const [cfg, q] = await Promise.all([client.settings().catch(() => ({})), client.scheduled({ status: 'active' }).catch(() => ({ items: [] }))]);
    const c = cfg.settings || cfg;
    const items = q.items || [];
    return {
      account: me.email,
      pairingCode: me.pairingCode,
      authVia: client.pairingCode ? 'pairing code (/x-login)' : 'email + password (.env)',
      xHandle: me.profile?.handle || null,
      extension: me.extensionConnected ? 'connected' : 'NOT connected: open Chrome with the Dashboard extension and pair it with this code',
      directExtension,
      automation: c.enabled ? 'on' : 'off',
      today: { posts: `${me.postsSentToday ?? 0}/${c.postsPerDay ?? '?'}`, replies: `${me.repliesSentToday ?? 0}/${c.repliesPerDay ?? '?'}` },
      queue: { count: items.length, next: items.map((j) => j.scheduledFor).filter(Boolean).sort()[0] || null },
      server: client.url,
    };
  }

  return {
    writingRules,
    xStatus,
    extensionConnected: direct,
    // ---------- acting like a user (confirm required) ----------
    post: (a) => publish({ kind: 'post', ...a }),
    reply: async (a) => publish({ kind: 'reply', ...a, tweetUrl: statusUrl(a.tweetUrl) }),
    quote: async (a) => publish({ kind: 'quote', ...a, tweetUrl: statusUrl(a.tweetUrl) }), // draft:true = suggestion only
    async postThread(a) {
      const parts = Array.isArray(a.parts) ? a.parts : [];
      if (parts.length < 2 || parts.length > MAX_THREAD) throw new Error(`a thread needs 2 to ${MAX_THREAD} parts (got ${parts.length}); use post for a single post`);
      return publish({ kind: 'thread', ...a, texts: parts.map((t) => String(t || '').trim()) });
    },
    follow: ({ handle, confirm = false }) => followAction(handle, true, confirm),
    repost: ({ tweetUrl, undo = false, confirm = false }) => toggleAction('repost', tweetUrl, !undo, confirm),
    like: ({ tweetUrl, undo = false, confirm = false }) => toggleAction('like', tweetUrl, !undo, confirm),
    // Accounts you (or handle) follow, cached for the scrape TTL; refresh rescrapes.
    async myFollowing({ handle, refresh = false, max = 1000, search } = {}) {
      if (!client.local) throw new Error('my_following needs the local backend');
      const who = String(handle || '').trim().replace(/^@/, ''); // whitespace-only = your own account
      if (who && !HANDLE.test(who)) throw new Error(`handle must be an X username like @name (1-15 letters, digits, underscore), got ${JSON.stringify(String(handle).slice(0, 40))}`);
      const r = await client.following({ handle: who || undefined, refresh, max });
      const needle = String(search || '').trim().toLowerCase();
      const rows = needle ? r.following.filter((f) => `${f.handle} ${f.name}`.toLowerCase().includes(needle)) : r.following;
      return { handle: r.handle, source: r.source, scrapedAt: r.scrapedAt, count: r.following.length, ...(needle ? { matches: rows.length } : {}), following: rows };
    },
    // Communities you are a member of; track:true also tracks the untracked ones (for top_posts, harvests).
    async myCommunities({ refresh = false, track = false } = {}) {
      if (!client.local) throw new Error('my_communities needs the local backend');
      const r = await client.joinedCommunities({ refresh });
      const cfg = await client.settings();
      const tracked = new Set((cfg.communities || []).map((c) => c.id));
      const added = track ? r.communities.filter((c) => !tracked.has(c.id)) : [];
      if (added.length) await client.putSettings({ communities: [...(cfg.communities || []), ...added.map(({ id, label, url }) => ({ id, label, url }))] });
      return { source: r.source, scrapedAt: r.scrapedAt, count: r.communities.length, communities: r.communities.map((c) => ({ ...c, tracked: tracked.has(c.id) || added.includes(c) })), ...(added.length ? { nowTracking: added.map((c) => c.label) } : {}) };
    },
    unfollow: ({ handle, confirm = false }) => followAction(handle, false, confirm),
    // Reads the live follower count off the profile (through the extension), logs it, and reports change since the first and the previous reading.
    async followers() {
      const r = (await direct())
        ? await extension.dispatch({ type: 'profile_stats' })
        : await client.action('profile_stats', {});
      const log = store.followerLog();
      const first = log[0];
      const prev = log[log.length - 1];
      const row = { at: now().toISOString(), handle: r.handle || null, followers: r.followers, following: r.following };
      if (client.local && r.handle) client.rememberHandle(r.handle);
      if (Number.isFinite(row.followers)) store.addFollowers(row);
      return {
        ...row,
        sinceLast: prev && Number.isFinite(row.followers) ? { followers: row.followers - prev.followers, hours: Math.round((Date.parse(row.at) - Date.parse(prev.at)) / 36e5 * 10) / 10 } : null,
        sinceFirst: first && Number.isFinite(row.followers) ? { followers: row.followers - first.followers, since: first.at } : null,
        readings: log.length + 1,
      };
    },
    async joinCommunity({ community, confirm = false }) {
      const id = String(community || '').match(/(\d{10,25})/)?.[1];
      if (!id) throw new Error(`community must be a community id or https://x.com/i/communities/<id>, got ${JSON.stringify(String(community).slice(0, 80))}`);
      const url = `https://x.com/i/communities/${id}`;
      if (!confirm) return { status: 'preview', community: url, instruction: `${CONFIRM} This joins the community on your real X account.` };
      const r = (await direct())
        ? await extension.dispatch({ type: 'join_community', communityId: id })
        : await client.action('join_community', { communityId: id });
      // X shows a change before it is saved: check your communities list (local backend).
      let verified;
      if (client.local && r.joined) {
        verified = (await client.joinedCommunities({ refresh: true }).catch(() => ({ communities: [] }))).communities.some((c) => c.id === id);
      }
      return { status: 'done', community: url, joined: r.joined, pending: r.pending, changed: r.changed, ...(verified === undefined ? {} : { verified, ...(verified ? {} : { note: 'X showed you as a member, but your communities list does not include it yet. Check the community page.' }) }) };
    },
    async deletePost({ tweetUrl, tweetUrls, confirm = false }) {
      const urls = [...new Set([...(tweetUrl ? [tweetUrl] : []), ...(tweetUrls || [])].map(statusUrl))];
      if (!urls.length || urls.length > 50) throw new Error(`give tweetUrl or 1-50 tweetUrls (got ${urls.length})`);
      if (!confirm) return { status: 'preview', tweetUrls: urls, instruction: `${CONFIRM} This permanently deletes ${urls.length} post(s) from your real X account.` };
      const owner = urls[0].match(/\.com\/([^/]+)\/status/)[1];
      const r = (await direct())
        ? await extension.dispatch({
          type: 'delete_post',
          statusIds: urls.map((u) => u.match(/status\/(\d+)/)[1]),
          tweetUrl: urls[0],
          profileUrl: `https://x.com/${owner}`,
        })
        : await client.action('delete_post', { tweetUrls: urls });
      const id = (u) => u.match(/status\/(\d+)/)[1];
      const done = new Set(r.deleted || []);
      return { status: 'done', deleted: urls.filter((u) => done.has(id(u))), failed: (r.failed || []).map((f) => ({ tweetUrl: urls.find((u) => id(u) === f.id), error: f.error })) };
    },
    async reloadExtension() {
      if (await direct()) return extension.dispatch({ type: 'reload_extension' });
      await client.request('POST', '/api/extension/reload', {});
      return { status: 'reloaded' };
    },
    async updateBio({ bio, name, confirm = false }) {
      // Either field may be omitted to leave it as is on X.
      const body = {};
      if (bio !== undefined) body.bio = String(bio).trim();
      if (name !== undefined) body.name = String(name).trim();
      if (!('bio' in body) && !body.name) throw new Error('give bio and/or a non-empty name');
      // X answers 403 "invalid characters" for these.
      if (/[<>]/.test(`${body.bio || ''}${body.name || ''}`)) throw new Error('X rejects < and > in the bio and name');
      if (body.bio?.length > 160) throw new Error(`bio must be 160 characters or fewer (got ${body.bio.length})`);
      if (body.name?.length > 50) throw new Error(`name must be 50 characters or fewer (got ${body.name.length})`);
      if (!confirm) return { status: 'preview', ...body, instruction: `${CONFIRM} This replaces the ${Object.keys(body).join(' and ')} on your real X profile.` };
      if (await direct()) await extension.dispatch({ type: 'update_bio', ...body });
      else await client.action('update_bio', body);
      return { status: 'done', ...body };
    },
    async updateAvatar({ image, confirm = false }) {
      const dataUrl = readImage(String(image || ''));
      if (!confirm) return { status: 'preview', image, instruction: `${CONFIRM} This replaces the profile picture on your real X account.` };
      if (await direct()) await extension.dispatch({ type: 'update_avatar', mediaUrls: [dataUrl] });
      else {
        const { url } = await client.uploadMedia(dataUrl);
        await client.action('update_avatar', { imageUrl: url });
      }
      return { status: 'done', image };
    },

    // ---------- read-only ----------
    async topPosts({ period = 'today', group, limit = 10, fresh = true, refresh = false } = {}) {
      const [{ items }, owner] = await Promise.all([client.candidates({ limit: 5000 }), ownerHandle()]); // group is matched locally (normalised)
      const m = await withFresh(items, { group, fresh, refresh });
      return { period, ...m.meta, posts: topPosts(m.items, { period, group: m.group, limit, ownerHandle: owner, now: now() }) };
    },

    async replyOpportunities({ topic, group, limit = 10, fresh = true, refresh = false } = {}) {
      const [{ items }, { items: jobs }, owner] = await Promise.all([client.candidates({ forReplies: true, limit: 5000 }), client.jobs(), ownerHandle()]);
      const m = await withFresh(items, { group, fresh, refresh });
      const ledger = store.replies().map((r) => ({ type: 'reply', status: 'done', tweetUrl: r.tweetUrl }));
      const rules = await writingRules({ kind: 'reply' }).catch(() => undefined);
      const cap = await authorCap();
      const today = localDay(now());
      const used = new Map();
      for (const [k, n] of await authorCounts()) if (k.startsWith(`${today}|`)) used.set(k.slice(today.length + 1), n);
      return { topic: topic || null, ...m.meta, ...(rules ? { writingRules: rules } : {}), opportunities: replyOpportunities(m.items, { topic, group: m.group, limit, ownerHandle: owner, now: now(), jobs: [...jobs, ...ledger], perAuthor: { cap, used } }) };
    },

    // Replies already sent, newest first: read this before replying so the same post is never hit twice.
    async myReplies({ limit = 50, tweetUrl } = {}) {
      let rows = await sentReplies();
      if (tweetUrl) rows = rows.filter((r) => r.tweetId === tweetKey(tweetUrl));
      rows.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
      return { total: rows.length, replies: rows.slice(0, limit) };
    },

    async myLatestPosts({ limit = 10, fresh = true, refresh = false } = {}) {
      const at = (p) => new Date(p.postedAt || 0).getTime() || 0;
      const shape = (p) => ({ text: p.text, url: p.url, metrics: p.metrics, postedAt: p.metrics?.postedAt || null });
      let meta = { fresh: false, source: 'db' };
      let rows = null;
      if (fresh) {
        const r = await loadTarget({ key: 'profile', label: 'profile' }, { kind: 'profile', refresh });
        if (r.error) meta = { fresh: false, stale: true, reason: r.error, source: 'db' };
        else {
          meta = { fresh: true, source: r.source, scrapedAt: r.scrapedAt };
          const mine = new Map(cache.posts('profile').map((p) => [p.id, p]));
          rows = (r.items ? r.items.map((i) => ({ url: i.url, text: i.text, metrics: i.metrics })) : r.snapshotIds.map((id) => mine.get(id)).filter(Boolean)).map(shape);
        }
      }
      if (!rows) { // own posts harvested earlier plus cached profile scrapes
        const { items } = await client.candidates({ limit: 5000 });
        const byId = new Map();
        for (const c of items.filter((x) => OWN_SOURCES.has(x.source))) byId.set(statusId(c.tweetUrl) || c.id, shape({ text: c.text, url: c.tweetUrl, metrics: c.metrics }));
        for (const p of cache.posts('profile')) byId.set(p.id, shape(p));
        rows = [...byId.values()];
      }
      rows.sort((a, b) => at(b) - at(a));
      return { ...meta, count: Math.min(rows.length, limit), posts: rows.slice(0, limit) };
    },

    async myMentions({ limit = 30 } = {}) {
      const [r, owner] = await Promise.all([client.scrapeLive({ kind: 'mentions' }), ownerHandle()]);
      const me = String(owner || '').toLowerCase().replace('@', '');
      const posts = r.items.filter((i) => !i.url.toLowerCase().includes(`x.com/${me}/`))
        .map((i) => ({ url: i.url, author: i.author, text: i.text, metrics: i.metrics }));
      return { scrapedAt: r.scrapedAt, count: Math.min(posts.length, limit), posts: posts.slice(0, limit) };
    },

    async searchPosts({ query, group, days = 30, limit = 10 } = {}) {
      if (!String(query || '').trim()) throw new Error('query is required');
      const [{ items }, owner] = await Promise.all([client.candidates({ limit: 5000 }), ownerHandle()]);
      const all = mergeFresh(items, cache.posts(), null);
      const groups = group ? (await resolveTarget(group)).aliases : undefined;
      return { query, source: 'db', posts: searchPosts(all, { query, group: groups, days, limit, ownerHandle: owner, now: now() }) };
    },

    // ---------- local cache ----------
    async cacheStats() { return cache.stats(); },

    async clearCache({ target, confirm = false } = {}) {
      let key;
      if (target) {
        const hit = cache.targets().find((t) => t.key === target || gnorm(t.label) === gnorm(target) || t.key === `community:${gnorm(target)}`);
        if (!hit) throw new Error(`unknown cache target "${target}" (cached: ${cache.targets().map((t) => t.label).join(', ') || 'nothing'})`);
        key = hit.key;
      }
      const p = cache.clearPreview(key);
      if (!confirm) return { status: 'preview', target: target || 'everything', ...p, instruction: `Nothing was deleted. To proceed, call again with confirm:true. This drops ${p.posts} cached post(s) from ${p.targets} target(s); the dashboard is not touched.` };
      return { status: 'cleared', target: target || 'everything', ...cache.clear(key) };
    },

    // ---------- sources: accounts the owner takes inspiration from ----------
    async sources() {
      return { sources: sourceRows(await client.settings()).map(sourceHandle) };
    },

    async addSource({ handle } = {}) {
      const h = cleanHandle(handle);
      const cfg = await client.settings();
      const rows = sourceRows(cfg);
      if (rows.some((r) => sameHandle(r, h))) throw new Error(`${h} is already a source`);
      await client.putSettings({ sources: [...rows, { handle: h }] });
      return { added: true, source: h, sources: [...rows, h].map(sourceHandle) };
    },

    async removeSource({ handle, confirm = false } = {}) {
      const h = cleanHandle(handle);
      const rows = sourceRows(await client.settings());
      const hit = rows.find((r) => sameHandle(r, h));
      if (!hit) throw new Error(`${h} is not a source (sources: ${rows.map(sourceHandle).join(', ') || 'none'})`);
      if (!confirm) return { status: 'preview', source: sourceHandle(hit), instruction: `${CONFIRM} This stops harvesting ${sourceHandle(hit)}; posts already harvested are kept.` };
      const next = rows.filter((r) => r !== hit);
      await client.putSettings({ sources: next });
      return { status: 'removed', source: sourceHandle(hit), sources: next.map(sourceHandle) };
    },

    // Recent posts of one configured source, live through the extension (cached like the other scrapes).
    async sourcePosts({ handle, limit = 10, fresh = true, refresh = false } = {}) {
      const h = cleanHandle(handle);
      const rows = sourceRows(await client.settings());
      const hit = rows.find((r) => sameHandle(r, h));
      if (!hit) throw new Error(`${h} is not a source (sources: ${rows.map(sourceHandle).join(', ') || 'none'}); add_source first`);
      const name = sourceHandle(hit);
      const target = { key: `source:${name.slice(1).toLowerCase()}`, label: name, arg: name };
      const shape = (p) => ({ text: p.text, url: p.url, author: p.author || name, metrics: p.metrics, postedAt: p.metrics?.postedAt || null });
      const at = (p) => new Date(p.postedAt || 0).getTime() || 0;
      const id = (p) => { try { return BigInt(statusId(p.url) || 0); } catch { return 0n; } };
      let meta = { fresh: false, source: 'db' };
      let rowsOut = null;
      if (fresh) {
        const r = await loadTarget(target, { kind: 'source', refresh });
        if (r.error) meta = { fresh: false, stale: true, reason: r.error, source: 'db' };
        else {
          meta = { fresh: true, source: r.source, scrapedAt: r.scrapedAt };
          const cached = new Map(cache.posts(target.key).map((p) => [p.id, p]));
          rowsOut = (r.items || r.snapshotIds.map((sid) => cached.get(sid)).filter(Boolean)).map(shape);
        }
      }
      if (!rowsOut) { // harvested earlier plus cached scrapes
        const { items } = await client.candidates({ source: 'source', limit: 5000 });
        const byId = new Map();
        for (const c of items.filter((x) => x.source === 'source' && sameHandle(x.group || x.author, name))) byId.set(statusId(c.tweetUrl) || c.id, shape({ text: c.text, url: c.tweetUrl, author: c.author, metrics: c.metrics }));
        for (const p of cache.posts(target.key)) byId.set(p.id, shape(p));
        rowsOut = [...byId.values()];
      }
      rowsOut.sort((a, b) => at(b) - at(a) || (id(b) > id(a) ? 1 : id(b) < id(a) ? -1 : 0)); // newest first; status ids grow with time
      return { handle: name, ...meta, count: Math.min(rowsOut.length, limit), posts: rowsOut.slice(0, limit), next: 'To quote one, call quote {tweetUrl: <url>, text} (draft:true leaves it as a suggestion for the dashboard).' };
    },

    // ---------- settings ----------
    settings: () => readSettings(),

    async updateSettings({ patch, confirm = false } = {}) {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length) throw new Error('patch must be an object with at least one setting');
      for (const [k, v] of Object.entries(patch)) {
        const rule = SETTING_RULES[k];
        if (!rule) throw new Error(`setting "${k}" cannot be changed here. Allowed: ${SETTING_KEYS.join(', ')}`);
        if (!rule.ok(v)) throw new Error(`invalid value for ${k}: expected ${rule.hint}, got ${JSON.stringify(v)?.slice(0, 60)}`);
      }
      const cfg = await client.settings();
      const changes = {};
      for (const [k, v] of Object.entries(patch)) if (JSON.stringify(cfg[k] ?? null) !== JSON.stringify(v)) changes[k] = { from: cfg[k] ?? null, to: v };
      const risky = Object.keys(changes).filter((k) => SETTING_RULES[k].risky);
      if (risky.length && !confirm) return { status: 'preview', changes, instruction: `${CONFIRM} This changes what the dashboard publishes (${risky.join(', ')}).` };
      await client.putSettings(patch);
      return { status: 'updated', changes, settings: await readSettings() };
    },

    // ---------- communities ----------
    async communities() {
      const [cfg, disc] = await Promise.all([client.settings(), client.discoveredCommunities()]);
      return { communities: communityList(cfg), discovered: (disc.items || []).map(({ label, id, url }) => ({ label, id, url })) };
    },

    async addCommunity({ url, id, label } = {}) {
      const raw = String(url || id || '').trim();
      const m = raw.match(/^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/i\/communities\/(\d+)\/?(?:[?#].*)?$/i) || raw.match(/^(\d{10,25})$/);
      if (!m) throw new Error(`not a community: give https://x.com/i/communities/<id> or the numeric id, got ${JSON.stringify(raw.slice(0, 80))}`);
      const cid = m[1];
      const cfg = await client.settings();
      const existing = cfg.communities || [];
      if (existing.some((c) => c.id === cid)) return { added: false, message: 'already configured', communities: communityList(cfg) };
      let name = String(label || '').trim();
      if (name) {
        const dup = existing.find((c) => gnorm(c.label) === gnorm(name));
        if (dup) throw new Error(`that label is already used by the community "${dup.label}" (id ${dup.id}); pick another label`);
      } else {
        name = ((await client.discoveredCommunities().catch(() => ({}))).items || []).find((c) => c.id === cid)?.label || `Community ${cid}`;
      }
      const next = [...existing, { url: `https://x.com/i/communities/${cid}`, id: cid, label: name }];
      const saved = await client.putSettings({ communities: next });
      return { added: true, community: { label: name, id: cid }, communities: communityList(saved?.communities ? saved : { communities: next }) };
    },

    async removeCommunity({ community, confirm = false } = {}) {
      const cfg = await client.settings();
      const existing = cfg.communities || [];
      const hit = existing.find((c) => c.id === String(community).trim() || gnorm(c.label) === gnorm(community));
      if (!hit) throw new Error(`unknown community "${community}" (configured: ${existing.map((c) => c.label).join(', ') || 'none'})`);
      const { items } = await client.candidates({ limit: 5000 });
      const info = {
        community: { label: hit.label, id: hit.id },
        candidates: items.filter((c) => sameGroup(c.group, hit.label)).length,
        cachedPosts: cache.posts(hit.id).length,
      };
      if (!confirm) return { status: 'preview', ...info, instruction: `${CONFIRM} This stops harvesting "${hit.label}" (${info.candidates} stored candidates and ${info.cachedPosts} cached posts are kept). Other communities are untouched.` };
      const next = existing.filter((c) => c.id !== hit.id);
      const saved = await client.putSettings({ communities: next });
      return { status: 'removed', ...info, communities: communityList(saved?.communities ? saved : { communities: next }) };
    },

    async discoverCommunities({ category } = {}) {
      if (client.local) {
        const r = await client.discoverCommunities(category);
        return { found: r.found, discovered: r.items.map(({ label, id, url, category: c }) => ({ label, id, url, category: c })), ...(r.found ? { next: 'join_community to join one, add_community to track it.' } : { note: 'No communities found on the page', debugUrl: r.debugUrl, debugTitle: r.debugTitle }) };
      }
      const before = new Set(((await client.discoveredCommunities()).items || []).map((c) => c.id));
      await client.discoverCommunities(category);
      const waitMs = Number(env.X_MCP_DISCOVER_WAIT_MS ?? 20000);
      const deadline = Date.now() + waitMs;
      let items;
      for (;;) { // the extension scans in the background; poll for the suggestions to change
        items = (await client.discoveredCommunities()).items || [];
        if (items.some((c) => !before.has(c.id)) || Date.now() >= deadline) break;
        await new Promise((r) => setTimeout(r, Math.min(2000, Math.max(0, deadline - Date.now()))));
      }
      const found = items.some((c) => !before.has(c.id));
      return { started: true, found, discovered: items.map(({ label, id, url }) => ({ label, id, url })), ...(found ? {} : { note: 'No new communities appeared yet; call communities in a minute to see the scan result.' }) };
    },

    async queue() {
      const { items } = await client.scheduled({ status: 'active' });
      const failed = (await client.jobs()).items
        .filter((j) => ['error', 'unconfirmed'].includes(j.status) && now() - new Date(j.updatedAt) < 86400e3)
        .map((j) => ({ id: j.id, type: j.type, status: j.status, targetUrl: j.tweetUrl || null, error: j.error || null }));
      const out = items.map((j) => ({
        id: j.id, type: j.type, status: j.status, text: j.text, scheduledFor: j.scheduledFor || null,
        targetUrl: j.tweetUrl || null, project: projectOf(j.id),
        ...(j.communityId ? { communityId: j.communityId } : {}),
        ...(j.missed ? { missed: 'x-mcp was not running at this time: reschedule or send_now it' } : {}), ...(j.error ? { error: j.error } : {}),
      }));
      return { count: out.length, items: out, ...(failed.length ? { failed } : {}) };
    },

    async calendar({ from, to }) {
      const { items } = await client.jobs(); // /api/scheduled?status=all is capped at 80 rows
      return buildCalendar(items, { from, to, projectOf });
    },

    async stats({ days = 30 } = {}) {
      const [{ items }, s] = await Promise.all([client.jobs(), client.stats()]);
      return { today: { day: s.day, posts: s.posts, replies: s.replies }, ...buildStats(items, { days, now: now(), projectOf, hourly: s.hourly || [] }) };
    },

    async projects() {
      return { projects: store.projects().map((p) => ({ ...p, posts: store.jobIdsFor(p.name).length })) };
    },

    harvestStatus: () => client.harvestStatus(),

    // ---------- actions that never publish ----------
    harvestCommunities: () => client.harvestCommunities(),
    harvestSources: () => client.harvestSources(),

    async draftReply({ candidateId, tone }) {
      const { item, candidate } = await client.replyDraft(candidateId, tone);
      return {
        jobId: item.id, text: item.text, published: false,
        target: { url: item.tweetUrl || candidate?.tweetUrl, author: candidate?.author, text: candidate?.text },
        next: 'Review the text, edit_draft if needed, then send_reply (needs confirm:true).',
      };
    },

    async ignoreCandidate({ id }) {
      await client.ignore(id);
      return { ok: true, id };
    },

    async editDraft({ jobId, text, longForm = false }) {
      const t = String(text || '').trim();
      const g = checkText(t, { longForm });
      if (!g.ok) throw new Error(g.error);
      const job = await findJob(jobId);
      if (job.status === 'queued') throw new Error(`job ${jobId} is queued: remove_from_queue first, edit, then schedule it again`);
      if (job.status !== 'draft') throw new Error(`job ${jobId} is ${job.status}; only drafts can be edited`);
      const { item } = await client.patchJob(jobId, t);
      return { jobId: item.id, text: item.text };
    },

    async upsertProject(input) {
      return { project: store.upsertProject(input) };
    },

    async createDrafts({ project, posts }) {
      const checked = validatePosts(posts, { longForm: true, requireFuture: false });
      const proj = requireProject(project);
      const drafts = [];
      for (const p of checked) {
        const mediaUrls = await uploadAll(p.dataUrl);
        const item = await createVerified({ text: p.text, mediaUrls });
        if (proj) store.tagJob(item.id, proj);
        const g = checkText(p.text);
        drafts.push({ jobId: item.id, text: item.text, project: proj, image: p.image, warning: g.ok ? null : g.error });
      }
      return { count: drafts.length, drafts, published: false };
    },

    async generateBatch({ project, days, perDay = 1, startDate }) {
      const proj = store.getProject(project);
      if (!proj) throw new Error(`unknown project "${project}" (known: ${store.projects().map((x) => x.name).join(', ')})`);
      let recent = [];
      if (String(proj.brief || '').trim()) {
        const ids = new Set(store.jobIdsFor(proj.name));
        recent = (await client.jobs()).items.filter((j) => ids.has(j.id)).slice(-15).map((j) => j.text);
      }
      // The account's voice brief, post modes and reply tone live in the dashboard settings; best effort, never blocks generation.
      const [cfg, voice] = await Promise.all([client.settings().catch(() => ({})), client.voice().catch(() => ({}))]);
      const v = voice?.voice || {};
      const style = {
        voice: [v.about && `About the writer: ${String(v.about).slice(0, 600)}`, v.brief && `Voice summary: ${String(v.brief).slice(0, 400)}`,
          ...(Array.isArray(v.samples) && v.samples.length ? [`Examples of the writer's own posts (imitate rhythm and vocabulary, never copy content):\n${v.samples.slice(0, 8).map((x, i) => `${i + 1}. "${String(x).slice(0, 280)}"`).join('\n')}`] : [])].filter(Boolean).join('\n'),
        postModes: (cfg.postModes || []).filter((m) => m && m !== 'promo'),
        tone: [cfg.generalTone, cfg.postTone].map((x) => String(x || '').trim()).filter(Boolean).join(' '),
      };
      const out = await generateBatch({ project: proj, days, perDay, startDate, recent, style, env, now: now() });
      return { ...out, published: false };
    },

    // ---------- publishing (confirm required) ----------
    async schedulePosts({ posts, confirm = false, longForm = false }) {
      const checked = validatePosts(posts, { longForm });
      if (checked.some((p) => p.community) && !client.local) {
        throw new Error('scheduled community posts need the local backend: cannot schedule community posts on the remote dashboard backend');
      }
      const resolved = [];
      for (const p of checked) resolved.push({ ...p, comm: p.community ? await resolveCommunity(p.community) : null });
      const preview = resolved.map((p) => ({
        text: p.text, at: p.at || BEST_SLOT, project: p.project, image: p.image,
        ...(p.comm ? { community: p.comm } : {}),
      }));
      if (!confirm) {
        return { status: 'preview', count: preview.length, posts: preview, instruction: `${CONFIRM} This will queue ${preview.length} post(s) for publishing on X.` };
      }
      const scheduled = [];
      try {
        for (const p of resolved) {
          const mediaUrls = await uploadAll(p.dataUrl);
          const item = await createVerified({ text: p.text, mediaUrls, communityId: p.comm?.id });
          if (p.project) store.tagJob(item.id, p.project);
          const q = await client.queueJob(item.id, { scheduledFor: p.at || undefined, ...(p.comm ? { communityId: p.comm.id } : {}) });
          scheduled.push({
            jobId: item.id, text: p.text, scheduledFor: q.item?.scheduledFor || p.at, project: p.project,
            ...(p.comm ? { community: p.comm } : {}),
          });
        }
      } catch (err) {
        throw new Error(`scheduled ${scheduled.length} of ${checked.length} before failing: ${err.message}`);
      }
      return { status: 'scheduled', count: scheduled.length, scheduled };
    },

    // Queues replies `everyMinutes` apart; the scheduler sends them while any x-mcp process runs.
    async scheduleReplies({ replies, everyMinutes, startAt, confirm = false }) {
      if (!client.local) throw new Error('schedule_replies needs the local backend');
      // No spacing given: spread the batch evenly over what is left of the posting window (2 to 60 minutes apart),
      // starting at the next window opening if it is outside the window. Say everyMinutes to override.
      let from = startAt;
      if (!Number.isInteger(everyMinutes)) {
        const cfg = await client.settings().catch(() => ({}));
        const hm = (v, d) => { const m = /^(\d\d):(\d\d)$/.exec(String(v || d)); return Number(m[1]) * 60 + Number(m[2]); };
        const open = hm(cfg.postWindowStart, '09:00');
        const close = hm(cfg.postWindowEnd, '21:00');
        const at0 = startAt ? new Date(parseWhen(startAt)) : new Date(now().getTime() + 60e3);
        let minute = at0.getHours() * 60 + at0.getMinutes();
        let left = close - minute;
        if (minute < open || left <= 0) {
          const day = new Date(at0); if (minute >= open) day.setDate(day.getDate() + 1);
          day.setHours(Math.floor(open / 60), open % 60, 0, 0);
          at0.setTime(day.getTime()); minute = open; left = close - open;
        }
        if (!startAt || at0.getTime() !== new Date(parseWhen(startAt)).getTime()) from = at0.toISOString();
        everyMinutes = Math.min(60, Math.max(2, Math.floor(left / Math.max(1, replies.length))));
      }
      startAt = from;
      const queuedEnd = Math.max(0, ...(await client.scheduled({ type: 'reply' })).items.filter((j) => j.gapMinutes).map((j) => Date.parse(j.scheduledFor) + everyMinutes * 60e3));
      const start = Math.max(Date.parse(parseWhen(startAt) || new Date(now().getTime() + 60e3).toISOString()), queuedEnd);
      const seen = new Set();
      const items = [];
      const planned = new Map();
      for (const [i, r] of replies.entries()) {
        const url = statusUrl(r.tweetUrl);
        const g = checkText(r.text);
        if (!g.ok) throw new Error(`reply ${i + 1}: ${g.error}`);
        if (seen.has(tweetKey(url))) throw new Error(`reply ${i + 1}: ${url} is in this list twice`);
        seen.add(tweetKey(url));
        await assertNotReplied(url, { text: r.text });
        if (hasLink(r.text) && items.some((x) => wording(x.text) === wording(r.text))) throw new Error(`reply ${i + 1}: same wording with a link as another reply in this list`);
        const at = new Date(start + i * everyMinutes * 60e3).toISOString();
        try { await assertAuthorCap(url, { at, extra: planned }); } catch (err) { throw new Error(`reply ${i + 1}: ${err.message}`); }
        const pk = `${localDay(at)}|${authorOf(url)}`;
        planned.set(pk, (planned.get(pk) || 0) + 1);
        items.push({ tweetUrl: url, text: r.text, at });
      }
      if (!confirm) {
        return { status: 'preview', count: items.length, replies: items, instruction: `${CONFIRM} This will queue ${items.length} replies on X, ${everyMinutes} minutes apart.` };
      }
      const scheduled = [];
      try {
        for (const it of items) {
          const item = await createVerified({ type: 'reply', text: it.text, tweetUrl: it.tweetUrl });
          await client.queueJob(item.id, { scheduledFor: it.at, gapMinutes: everyMinutes });
          scheduled.push({ jobId: item.id, ...it });
        }
      } catch (err) {
        throw new Error(`scheduled ${scheduled.length} of ${items.length} before failing: ${err.message}`);
      }
      const off = (await client.settings()).enabled === false;
      return { status: 'scheduled', count: scheduled.length, scheduled, note: `${off ? 'Automation is OFF: nothing is sent until you set enabled:true. ' : ''}Sent while x-mcp runs and Chrome is open with the computer awake.` };
    },

    async sendReply({ jobId, confirm = false, longForm = false, allowRepeat = false }) {
      const job = await findJob(jobId);
      if (job.type !== 'reply') throw new Error(`job ${jobId} is not a reply (type ${job.type}); use send_now for posts`);
      assertSendable(job);
      await assertNotReplied(job.tweetUrl, { allowRepeat, exceptJobId: jobId, text: job.text });
      await assertAuthorCap(job.tweetUrl, { allowRepeat, exceptJobId: jobId });
      const g = checkText(job.text, { longForm });
      if (!g.ok) throw new Error(g.error);
      const reply = { text: job.text, targetUrl: job.tweetUrl || null };
      if (!confirm) return { status: 'preview', jobId, reply, instruction: `${CONFIRM} This will publish the reply above to ${reply.targetUrl || 'the target tweet'} right now.` };
      const r = await client.sendNow(jobId);
      recordReply(job.tweetUrl, job.text, jobId);
      return { ...sentStatus(r), jobId, reply };
    },

    async sendNow({ jobId, confirm = false, longForm = false, allowRepeat = false }) {
      const job = await findJob(jobId);
      assertSendable(job);
      if (job.type === 'reply') { await assertNotReplied(job.tweetUrl, { allowRepeat, exceptJobId: jobId, text: job.text }); await assertAuthorCap(job.tweetUrl, { allowRepeat, exceptJobId: jobId }); }
      const g = checkText(job.text, { longForm });
      if (!g.ok) throw new Error(g.error);
      const post = { type: job.type, text: job.text, targetUrl: job.tweetUrl || null };
      if (!confirm) return { status: 'preview', jobId, post, instruction: `${CONFIRM} This will publish the ${job.type} above right now.` };
      const r = await client.sendNow(jobId);
      if (job.type === 'reply') recordReply(job.tweetUrl, job.text, jobId);
      return { ...sentStatus(r), jobId, post };
    },

    async postAllQueued({ confirm = false, longForm = false, type, ids, previewToken: given } = {}) {
      const { items } = await client.scheduled({ status: 'active' });
      const queued = items.filter((j) => j.status === 'queued' && !j.gapMinutes && (!type || j.type === type)); // spaced replies keep their schedule
      if (!queued.length) return { status: 'nothing', count: 0, message: 'The queue is empty: nothing to post.' };
      for (const j of queued) {
        const g = checkText(j.text, { longForm });
        if (!g.ok) throw new Error(`queued job ${j.id} blocked the whole batch: ${g.error}`);
      }
      const list = queued.map((j) => ({ id: j.id, type: j.type, text: j.text, scheduledFor: j.scheduledFor || null, targetUrl: j.tweetUrl || null, project: projectOf(j.id) }));
      const current = list.map((j) => j.id);
      // hash of the exact id+text pairs: any text edit after the preview changes it
      const tokenOf = (rows) => crypto.createHash('sha256').update(JSON.stringify(rows.map((j) => [j.id, j.text]).sort((a, b) => (a[0] < b[0] ? -1 : 1)))).digest('hex');
      const previewToken = tokenOf(list);
      const preview = (reason) => ({
        status: 'preview', count: list.length, ids: current, previewToken, items: list, ...(reason ? { reason } : {}),
        instruction: `${CONFIRM} This will send all ${list.length} queued item(s) now, ahead of their scheduled times. Pass the ids and previewToken above back with confirm:true.`,
      });
      if (!confirm) return preview();
      if (!Array.isArray(ids)) return preview('confirm needs the previewed ids; none were given');
      if (ids.length !== current.length || ids.some((id) => !current.includes(id))) return preview('the queue changed since the preview; review this fresh preview');
      if (typeof given !== 'string') return preview('confirm needs the previewToken from the preview; none was given');
      if (given !== tokenOf(list)) return preview('queue text changed since preview');
      const sent = [];
      try {
        for (const id of current) { await client.sendNow(id); sent.push(id); }
      } catch (err) {
        throw new Error(`sent ${sent.length} of ${current.length} before failing on ${current[sent.length]}: ${err.message}`);
      }
      return { status: 'sending', count: sent.length, ids: sent, items: list };
    },

    async reschedule({ jobId, at, longForm = false }) {
      const job = await findJob(jobId);
      const [checked] = validatePosts([{ text: job.text, at: at || '' }], { longForm });
      if (!checked.at) throw new Error('at is required');
      if (job.status === 'draft') throw new Error(`job ${jobId} is a draft: reschedule only moves queued jobs. Use schedule_posts (it has the confirm flow) to schedule it`);
      if (job.status !== 'queued') throw new Error(`job ${jobId} is ${job.status}; only queued jobs can be rescheduled`);
      await client.unschedule(jobId);
      try {
        const q = await client.queueJob(jobId, { scheduledFor: checked.at });
        return { jobId, scheduledFor: q.item?.scheduledFor || checked.at };
      } catch (err) {
        throw new Error(`job ${jobId} was unscheduled but could not be re-queued (it is now a draft): ${err.message}`);
      }
    },

    async removeFromQueue({ jobId }) {
      const { item } = await client.unschedule(jobId);
      return { jobId, status: item?.status || 'draft', message: 'Removed from the queue; it is now a draft.' };
    },
  };
}

module.exports = { createCore, readImage, CONFIRM, BEST_SLOT, MAX_IMAGE_BYTES };
