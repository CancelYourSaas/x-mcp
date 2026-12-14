'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup, cand } = require('./helpers/env');

const u = (h, id) => `https://x.com/${h}/status/${id}`;

test('per-author daily limit: default 2, third reply to the same author is refused, allowRepeat overrides', async () => {
  const t = await setup({ candidates: [cand('1', { tweetUrl: u('busy', 1) })] });
  assert.equal((await t.core.reply({ tweetUrl: u('busy', 11), text: 'First one.', confirm: true })).status, 'sending');
  assert.equal((await t.core.reply({ tweetUrl: u('busy', 12), text: 'Second one.', confirm: true })).status, 'sending');
  const before = t.fake.mutating().length;
  await assert.rejects(t.core.reply({ tweetUrl: u('Busy', 13), text: 'Third one.', confirm: true }), /already 2 replies to @busy.*limit 2/);
  assert.equal(t.fake.mutating().length, before);
  // another author is fine, and so is an explicit override
  assert.equal((await t.core.reply({ tweetUrl: u('calm', 14), text: 'Other author.', confirm: true })).status, 'sending');
  assert.equal((await t.core.reply({ tweetUrl: u('busy', 15), text: 'Override.', allowRepeat: true, confirm: true })).status, 'sending');
  await t.close();
});

test('per-author daily limit is a setting: 0 turns it off, 1 tightens it', async () => {
  const t = await setup({});
  await t.core.updateSettings({ patch: { maxRepliesPerAuthorPerDay: 1 }, confirm: true });
  assert.equal((await t.core.reply({ tweetUrl: u('solo', 1), text: 'One.', confirm: true })).status, 'sending');
  await assert.rejects(t.core.reply({ tweetUrl: u('solo', 2), text: 'Two.', confirm: true }), /limit 1/);
  await t.core.updateSettings({ patch: { maxRepliesPerAuthorPerDay: 0 }, confirm: true });
  assert.equal((await t.core.reply({ tweetUrl: u('solo', 3), text: 'Three.', confirm: true })).status, 'sending');
  await assert.rejects(t.core.updateSettings({ patch: { maxRepliesPerAuthorPerDay: 'x' }, confirm: true }), /maxRepliesPerAuthorPerDay/);
  await t.close();
});

test('reply_opportunities leaves out authors already at the limit and caps one author within the list', async () => {
  const t = await setup({ candidates: [
    cand('1', { tweetUrl: u('capped', 1), author: '@capped' }), cand('2', { tweetUrl: u('fresh', 2), author: '@fresh' }),
    cand('3', { tweetUrl: u('fresh', 3), author: '@fresh' }), cand('4', { tweetUrl: u('fresh', 4), author: '@fresh' }),
  ] });
  await t.core.reply({ tweetUrl: u('capped', 90), text: 'a', confirm: true });
  await t.core.reply({ tweetUrl: u('capped', 91), text: 'b', confirm: true });
  const ops = (await t.core.replyOpportunities({ fresh: false })).opportunities;
  assert.deepEqual(ops.map((o) => o.id).sort(), ['2', '3']); // capped author gone, @fresh limited to 2 of 3
  await t.close();
});
