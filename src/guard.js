'use strict';

// Copied from xgorithm server/content-guard.js: nothing that reads like a test may be
// published on a real account. Words like "tested" stay allowed.
const TEST_MARKERS = /\b(test|testing|please ignore|automated (check|test)|dry run|e2e|lorem)\b|xg-[a-z]|\d{12,}/i;
const MAX_LEN = 280;

function checkText(text, { longForm = false } = {}) {
  const t = String(text || '').trim();
  if (!t) return { ok: false, error: 'not publishable: text is empty' };
  if (TEST_MARKERS.test(t)) return { ok: false, error: `not publishable on a real account (looks like a test): ${JSON.stringify(t.slice(0, 80))}` };
  if (!longForm && t.length > MAX_LEN) {
    return { ok: false, error: `too long: ${t.length} characters (max ${MAX_LEN}; pass longForm:true for long posts): ${JSON.stringify(t.slice(0, 60))}...` };
  }
  return { ok: true };
}

function assertPublishable(text, opts) {
  const r = checkText(text, opts);
  if (!r.ok) throw new Error(r.error);
  return text;
}

module.exports = { TEST_MARKERS, MAX_LEN, checkText, assertPublishable };
