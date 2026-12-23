'use strict';

const { localDay, addDays } = require('./time');

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_RANGE_DAYS = 120;

const sentAt = (j) => j.metrics?.postedAt || j.updatedAt;
const score = (m = {}) => (m.likes || 0) + 2 * (m.replies || 0) + 3 * (m.reposts || 0);

function dayRange(from, to) {
  if (!DAY_RE.test(String(from))) throw new Error('from must be YYYY-MM-DD');
  if (!DAY_RE.test(String(to))) throw new Error('to must be YYYY-MM-DD');
  if (to < from) throw new Error('to is before from');
  const days = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    days.push(d);
    if (days.length > MAX_RANGE_DAYS) throw new Error(`range too large (max ${MAX_RANGE_DAYS} days)`);
  }
  return days;
}

// Scheduled (queued/sending) and sent posts grouped by local day.
function buildCalendar(jobs, { from, to, projectOf = () => null }) {
  const days = dayRange(from, to).map((date) => ({ date, items: [] }));
  const byDate = new Map(days.map((d) => [d.date, d]));
  let total = 0;
  for (const j of jobs) {
    if (j.type !== 'post' || !['queued', 'sending', 'done'].includes(j.status)) continue;
    const when = j.status === 'done' ? sentAt(j) : j.scheduledFor;
    if (!when) continue;
    const slot = byDate.get(localDay(when));
    if (!slot) continue;
    slot.items.push({
      id: j.id, text: j.text, status: j.status, kind: j.status === 'done' ? 'sent' : 'scheduled',
      at: new Date(when).toISOString(), project: projectOf(j.id), url: j.publishedUrl || null,
      mediaUrls: j.mediaUrls || [], metrics: j.metrics || null,
      ...(j.communityId ? { communityId: j.communityId } : {}),
    });
    total += 1;
  }
  for (const d of days) d.items.sort((a, b) => a.at.localeCompare(b.at));
  return { from, to, days, total };
}

// Graph data: sent posts per day, per project, engagement per sent post, best hours.
function buildStats(jobs, { days = 30, now = new Date(), projectOf = () => null, hourly = [] } = {}) {
  const today = localDay(now);
  const start = addDays(today, -(days - 1));
  const perDay = dayRange(start, today).map((date) => ({ date, count: 0 }));
  const idx = new Map(perDay.map((d) => [d.date, d]));
  const perProject = {};
  const engagement = [];
  for (const j of jobs) {
    if (j.type !== 'post' || j.status !== 'done') continue;
    const when = sentAt(j);
    if (!when) continue;
    const slot = idx.get(localDay(when));
    if (!slot) continue;
    slot.count += 1;
    const proj = projectOf(j.id) || '(none)';
    perProject[proj] = (perProject[proj] || 0) + 1;
    if (j.metrics) {
      const m = j.metrics;
      engagement.push({
        id: j.id, text: j.text, url: j.publishedUrl || null, project: projectOf(j.id), at: new Date(when).toISOString(),
        likes: m.likes || 0, replies: m.replies || 0, reposts: m.reposts || 0, views: m.views || 0, score: score(m),
      });
    }
  }
  engagement.sort((a, b) => a.at.localeCompare(b.at));
  const bestHours = hourly
    .map((h) => ({ hour: h.hour, count: (h.posts || 0) + (h.replies || 0) }))
    .filter((h) => h.count > 0)
    .sort((a, b) => b.count - a.count || a.hour - b.hour)
    .slice(0, 3);
  return { days: perDay, perProject, engagement, bestHours, hourly };
}

module.exports = { buildCalendar, buildStats, dayRange, score };
