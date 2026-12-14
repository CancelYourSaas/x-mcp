'use strict';

const HOUR = 3600e3;
const OWN_SOURCES = new Set(['voice', 'perf']); // the owner's own scraped posts
// Candidate status 'queued' in the dashboard backend means "a reply DRAFT exists", not "replied", so it stays open;
// whether a reply is really in flight or sent is decided from the reply jobs.
const CLOSED = new Set(['ignored', 'replied', 'done', 'sent']);

const norm = (h) => String(h || '').trim().replace(/^@+/, '').toLowerCase();
// "buildinpublic" must match "Build in public": compare lowercase alphanumerics only.
const gnorm = (g) => String(g || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const sameGroup = (a, b) => gnorm(a) === gnorm(b);
// group may be one name or a list of aliases (label, id, "Community <id>") from core's resolveTarget.
const inGroup = (c, group) => [].concat(group).some((g) => sameGroup(c.group, g));
const tweetKey = (url) => {
  const m = String(url || '').match(/status\/(\d+)/);
  return m ? m[1] : String(url || '').trim().toLowerCase();
};

function ageHours(m, now) {
  const at = m?.postedAt ? new Date(m.postedAt).getTime() : NaN;
  return Number.isNaN(at) ? null : Math.max(0, (now.getTime() - at) / HOUR);
}

// Engagement velocity = (likes + 2*replies + 3*reposts) per hour since posting (min 0.5h so a
// seconds-old post with one like does not dominate).
function velocity(m, now = new Date()) {
  const age = ageHours(m, now);
  if (age === null) return null;
  return ((m.likes || 0) + 2 * (m.replies || 0) + 3 * (m.reposts || 0)) / Math.max(age, 0.5);
}

function shape(c, now) {
  const age = ageHours(c.metrics, now);
  return {
    id: c.id, author: c.author, text: c.text, url: c.tweetUrl, group: c.group || null, status: c.status,
    metrics: c.metrics, ageHours: Math.round(age * 10) / 10, velocity: Math.round(velocity(c.metrics, now) * 100) / 100,
  };
}

function rank(items, now) {
  return items.sort((a, b) => velocity(b.metrics, now) - velocity(a.metrics, now));
}

function topPosts(candidates, { period = 'today', group, limit = 10, ownerHandle, now = new Date() } = {}) {
  const maxAge = period === 'week' ? 7 * 24 : 24;
  const owner = norm(ownerHandle);
  const pool = candidates.filter((c) => {
    if (OWN_SOURCES.has(c.source)) return false;
    if (owner && norm(c.author) === owner) return false;
    if (group && !inGroup(c, group)) return false;
    const age = ageHours(c.metrics, now);
    return age !== null && age <= maxAge;
  });
  return rank(pool, now).slice(0, limit).map((c, i) => ({ rank: i + 1, ...shape(c, now) }));
}

// Lower-case handle from a status url (x.com/<handle>/status/<id>), or ''.
const authorOf = (url) => (String(url || '').match(/(?:x|twitter)\.com\/([^/?#]+)\/status\//i) || [])[1]?.toLowerCase() || '';

function replyOpportunities(candidates, { topic, group, limit = 10, ownerHandle, now = new Date(), maxAgeHours = 48, sources = ['community'], jobs = [], perAuthor = null } = {}) {
  const owner = norm(ownerHandle);
  const needle = String(topic || '').trim().toLowerCase();
  // reply jobs by target tweet: queued/sending/done close the opportunity, a draft is surfaced
  const inFlight = new Set();
  const drafts = new Map();
  for (const j of jobs) {
    if (j.type !== 'reply') continue;
    const key = tweetKey(j.tweetUrl || j.targetMeta?.tweetUrl || j.targetMeta?.url);
    if (['queued', 'sending', 'done', 'unconfirmed'].includes(j.status)) inFlight.add(key);
    else if (j.status === 'draft') drafts.set(key, j);
  }
  const pool = candidates.filter((c) => {
    if (!sources.includes(c.source) || CLOSED.has(c.status)) return false;
    if (inFlight.has(tweetKey(c.tweetUrl))) return false;
    if (owner && norm(c.author) === owner) return false;
    if (group && !inGroup(c, group)) return false;
    if (needle && !String(c.text || '').toLowerCase().includes(needle)) return false;
    const age = ageHours(c.metrics, now);
    return age !== null && age <= maxAgeHours;
  });
  // 'suggested' = kept by the dashboard's AI filter: best first, then velocity
  pool.sort((a, b) => (b.status === 'suggested') - (a.status === 'suggested') || velocity(b.metrics, now) - velocity(a.metrics, now));
  // soft per-author daily limit: perAuthor = { cap, used: Map(handle -> replies already today) }
  let list = pool;
  if (perAuthor && perAuthor.cap > 0) {
    const taken = new Map();
    list = pool.filter((c) => {
      const a = authorOf(c.tweetUrl) || norm(c.author);
      const n = (perAuthor.used.get(a) || 0) + (taken.get(a) || 0);
      if (n >= perAuthor.cap) return false;
      taken.set(a, (taken.get(a) || 0) + 1);
      return true;
    });
  }
  return list.slice(0, limit).map((c, i) => {
    const d = drafts.get(tweetKey(c.tweetUrl));
    return { rank: i + 1, ...shape(c, now), ...(d ? { draftJobId: d.id, draftText: d.text } : {}) };
  });
}

// Phrase/keyword search over stored posts (harvested + cached), best engagement velocity first.
function searchPosts(candidates, { query, group, days = 30, limit = 10, ownerHandle, now = new Date() } = {}) {
  const needle = String(query || '').trim().toLowerCase();
  const owner = norm(ownerHandle);
  const pool = candidates.filter((c) => {
    if (OWN_SOURCES.has(c.source)) return false;
    if (owner && norm(c.author) === owner) return false;
    if (group && !inGroup(c, group)) return false;
    if (!String(c.text || '').toLowerCase().includes(needle)) return false;
    const age = ageHours(c.metrics, now);
    return age !== null && age <= days * 24;
  });
  return rank(pool, now).slice(0, limit).map((c, i) => ({ rank: i + 1, ...shape(c, now) }));
}

module.exports = { authorOf, tweetKey, searchPosts, OWN_SOURCES, velocity, topPosts, replyOpportunities, ageHours, norm, gnorm, sameGroup };
