'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup, cand } = require('./helpers/env');
const { createStore } = require('../src/store');
const path = require('path');

const URL1 = 'https://x.com/someone/status/123456';

test('reply ledger: records sent replies, blocks a second reply to the same post, allows other comments', async () => {
  const t = await setup({ candidates: [cand('123456', { tweetUrl: URL1 }), cand('777')] });
  assert.equal((await t.core.reply({ tweetUrl: URL1, text: 'Good point, same here.', confirm: true })).status, 'sending');

  // persisted on disk, survives a restart
  const again = createStore(path.join(t.dir, 'data')).replies();
  assert.equal(again.length, 1);
  assert.equal(again[0].tweetId, '123456');
  assert.equal(again[0].text, 'Good point, same here.');

  const before = t.fake.mutating().length;
  // same post via another URL form: blocked at preview and confirm, nothing sent
  await assert.rejects(t.core.reply({ tweetUrl: 'https://twitter.com/someone/status/123456?s=20', text: 'Another one.' }), /already replied/);
  await assert.rejects(t.core.reply({ tweetUrl: URL1, text: 'Another one.', confirm: true }), /already replied/);
  assert.equal(t.fake.mutating().length, before);

  // a different comment in the thread is fine; explicit allowRepeat is fine
  assert.equal((await t.core.reply({ tweetUrl: 'https://x.com/other/status/999', text: 'Nice comment.', confirm: true })).status, 'sending');
  assert.equal((await t.core.reply({ tweetUrl: URL1, text: 'Follow-up.', allowRepeat: true, confirm: true })).status, 'sending');

  const mine = await t.core.myReplies();
  assert.equal(mine.total, 3);
  assert.equal((await t.core.myReplies({ tweetUrl: URL1 })).total, 2);

  // opportunities hide posts in the ledger
  const ops = await t.core.replyOpportunities({ fresh: false });
  assert.deepEqual(ops.opportunities.map((o) => o.id), ['777']);
  await t.close();
});

test('send_reply refuses a draft whose target was already replied to', async () => {
  const t = await setup({ jobs: [
    { id: 'j1', type: 'reply', status: 'done', text: 'First.', tweetUrl: URL1 },
    { id: 'j2', type: 'reply', status: 'draft', text: 'Second.', tweetUrl: URL1 },
  ] });
  await assert.rejects(t.core.sendReply({ jobId: 'j2', confirm: true }), /already replied/);
  await assert.rejects(t.core.sendNow({ jobId: 'j2', confirm: true }), /already replied/);
  assert.equal(t.fake.mutating().length, 0);
  await t.close();
});
