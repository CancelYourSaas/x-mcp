'use strict';

const LOCAL = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/;
const ZONED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

// Accepts ISO with a zone, or "YYYY-MM-DD HH:mm" / "YYYY-MM-DDTHH:mm" (local time). Returns an ISO string.
function parseAt(input) {
  const s = String(input || '').trim();
  const bad = () => new Error(`Invalid time ${JSON.stringify(s)}: use ISO (2026-10-05T14:30:00Z) or local "YYYY-MM-DD HH:mm"`);
  if (ZONED.test(s)) {
    const d = new Date(s);
    if (Number.isNaN(d.getTime())) throw bad();
    return d.toISOString();
  }
  const m = s.match(LOCAL);
  if (!m) throw bad();
  const [y, mo, d, h, mi, sec] = m.slice(1).map((v) => (v === undefined ? 0 : Number(v)));
  const date = new Date(y, mo - 1, d, h, mi, sec);
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d || date.getHours() !== h) throw bad();
  return date.toISOString();
}

const pad = (n) => String(n).padStart(2, '0');

// Local calendar day (YYYY-MM-DD) of an instant.
function localDay(value) {
  const d = new Date(value);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function addDays(day, n) {
  const [y, m, d] = day.split('-').map(Number);
  return localDay(new Date(y, m - 1, d + n, 12));
}

module.exports = { parseAt, localDay, addDays };
