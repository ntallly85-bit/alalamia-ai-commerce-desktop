'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFcmSender } = require('../src/backend/services/fcm-sender');

const approved = { id: 4, approvalStatus: 'approved', tokenCount: 3 };

test('FCM Sender mock mode never contacts Firebase and reports explicit dry run', () => {
  const sender = createFcmSender({ mode: 'mock' });
  const result = sender.send(approved, { dryRun: true });
  assert.equal(result.provider, 'mock-fcm');
  assert.equal(result.mode, 'dry_run');
  assert.equal(result.sendAttempted, false);
  assert.equal(result.acceptedByProvider, false);
  assert.equal(result.delivered, false);
  assert.equal(result.wouldTarget, 3);
});

test('FCM Sender defaults to mock and keeps mock distinct from dry_run', () => {
  let calls = 0;
  const store = { sendFcmCampaign: () => { calls += 1; throw new Error('must not call'); } };
  for (const mode of ['mock', 'dry_run']) {
    const sender = createFcmSender({ mode, allowLive: true, store });
    assert.equal(sender.send(approved).mode, mode);
    assert.equal(sender.send(approved, { dryRun: false }).mode, mode);
    assert.equal(sender.liveEnabled, false);
  }
  assert.equal(createFcmSender().send(approved).mode, 'mock');
  assert.equal(calls, 0);
});

test('FCM Sender requires approval and classifies local rejection as definite', () => {
  const sender = createFcmSender({ mode: 'mock' });
  assert.throws(() => sender.send({ approvalStatus: 'pending', tokenCount: 1 }), (error) => {
    assert.match(error.message, /موافقة/);
    assert.equal(error.uncertain, false);
    assert.equal(error.sendAttempted, false);
    return true;
  });
  const live = createFcmSender({ mode: 'live', allowLive: true });
  assert.equal(live.liveEnabled, true);
  assert.throws(() => live.send(approved, { dryRun: false }), /مسار الإرسال الحقيقي/);
});

test('FCM Sender live mode requires strict allowLive === true', () => {
  let calls = 0;
  const store = { sendFcmCampaign: () => { calls += 1; } };
  for (const allowLive of [undefined, false, 'true', 1, {}, null]) {
    const sender = createFcmSender({ mode: 'live', allowLive, store });
    assert.equal(sender.liveEnabled, false);
    assert.equal(sender.send(approved).mode, 'dry_run');
    assert.throws(() => sender.send(approved, { dryRun: false }), /allowLive=true/);
  }
  assert.equal(calls, 0);
  assert.throws(() => createFcmSender({ mode: 'production' }), /وضع FCM/);
});

test('FCM Sender awaits provider before logging and preserves parent trace fields', async () => {
  const messages = [];
  let resolveProvider;
  let payload;
  const provider = new Promise((resolve) => { resolveProvider = resolve; });
  const sender = createFcmSender({ mode: 'live', allowLive: true,
    logs: { info: (...args) => messages.push(args) },
    store: { sendFcmCampaign: (input) => { payload = input; return provider; } }
  });
  const at = '2026-12-17T00:00:00.000Z';
  const pending = sender.send({ ...approved, title: 'Test', body: 'Test body', audience: { customerIds: [7] },
    correlationId: 'cor_plan_4', idempotencyKey: 'plan_4_once', approvedBy: 7, approvedAt: at,
    liveConfirmedBy: 8, liveConfirmedAt: at }, { dryRun: false });
  assert.equal(messages.length, 0);
  assert.equal(payload.planId, 4);
  assert.equal(payload.campaignId, 4);
  assert.equal(payload.correlationId, 'cor_plan_4');
  assert.equal(payload.idempotencyKey, 'plan_4_once');
  assert.equal(payload.approvedBy, 7);
  assert.equal(payload.approvedAt, at);
  assert.equal(payload.liveConfirmedBy, 8);
  assert.equal(payload.liveConfirmedAt, at);
  resolveProvider({ provider: 'isolated-provider', successes: 1, failures: 0, correlationId: 'cor_plan_4' });
  const result = await pending;
  assert.equal(result.successes, 1);
  assert.equal(messages.length, 1);
  assert.equal(messages[0][2].provider, 'isolated-provider');
  assert.equal(messages[0][2].successes, 1);
  assert.equal(messages[0][2].correlationId, 'cor_plan_4');
});

test('FCM Sender does not log a provider rejection as success', async () => {
  const messages = [];
  const failure = Object.assign(new Error('isolated rejection'), { uncertain: false, retryable: false });
  const sender = createFcmSender({ mode: 'live', allowLive: true, logs: { info: (...args) => messages.push(args) },
    store: { sendFcmCampaign: async () => { throw failure; } } });
  await assert.rejects(sender.send(approved, { dryRun: false }), (error) => error === failure);
  assert.equal(messages.length, 0);
});
