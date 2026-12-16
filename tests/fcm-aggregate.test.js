'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { aggregateFcmResult } = require('../src/backend/services/fcm-result');
const { createStoreService } = require('../src/backend/services/store');

function storeWith(data) {
  return createStoreService({ bridge: { request: async () => ({ data, correlationId: 'cor_aggregate' }) } });
}

test('aggregate does not let the first delivery define the campaign', () => {
  const result = aggregateFcmResult({ deliveries: [
    { customer_id: 7, delivery_status: 'blocked', attempt_status: 'blocked', successes: 0, failures: 1, message_id: 1, delivery_id: 2 },
    { customer_id: 8, delivery_status: 'sent', attempt_status: 'sent', successes: 1, failures: 0, message_id: 3, delivery_id: 4 }
  ] });

  assert.equal(result.status, 'partially_succeeded');
  assert.equal(result.attempt_status, 'partial');
  assert.equal(result.blocked_customers, 1);
  assert.equal(result.succeeded_customers, 1);
  assert.equal(result.message_id, 1);
  assert.equal(result.delivery_id, 2);
});

test('aggregate reverses first/second order without changing the outcome', () => {
  const result = aggregateFcmResult({ deliveries: [
    { customer_id: 8, delivery_status: 'sent', attempt_status: 'sent', successes: 1, failures: 0 },
    { customer_id: 7, delivery_status: 'blocked', attempt_status: 'blocked', successes: 0, failures: 1 }
  ] });

  assert.equal(result.status, 'partially_succeeded');
  assert.equal(result.blocked_customers, 1);
  assert.equal(result.succeeded_customers, 1);
});

test('aggregate distinguishes blocked, failed, uncertain and dry-run', () => {
  assert.equal(aggregateFcmResult({ deliveries: [
    { delivery_status: 'blocked', successes: 0, failures: 1 },
    { delivery_status: 'blocked', successes: 0, failures: 1 }
  ] }).status, 'blocked');

  assert.equal(aggregateFcmResult({ deliveries: [
    { delivery_status: 'failed', successes: 0, failures: 1 },
    { delivery_status: 'failed', successes: 0, failures: 1 }
  ] }).status, 'failed');

  const uncertain = aggregateFcmResult({ deliveries: [
    { delivery_status: 'uncertain', successes: 0, failures: 1, uncertain: true }
  ] });
  assert.equal(uncertain.status, 'uncertain');
  assert.equal(uncertain.accepted_by_provider, false);

  const dry = aggregateFcmResult({ dry_run: true, mode: 'dry_run', deliveries: [
    { delivery_status: 'sent', successes: 1, failures: 0 }
  ] });
  assert.equal(dry.status, 'dry_run');
  assert.equal(dry.send_attempted, false);
  assert.equal(dry.accepted_by_provider, false);
  assert.equal(dry.successes, 0);
});

test('store rejects a dry-run envelope as a live success', async () => {
  const store = storeWith({
    provider: 'fcm_v1_http', dry_run: true, mode: 'dry_run',
    deliveries: [{ customer_id: 7, delivery_status: 'sent', successes: 1, failures: 0 }]
  });
  await assert.rejects(store.sendFcmCampaign({ customerIds: [7], title: 'Dry', body: 'Dry' }), (error) => {
    assert.equal(error.code, 'FCM_DRY_RUN_NOT_LIVE');
    assert.equal(error.dryRun, true);
    assert.equal(error.uncertain, false);
    assert.equal(error.sendAttempted, false);
    return true;
  });
});

test('store returns partial success with aggregate fields and no delivery claim', async () => {
  const store = storeWith({
    provider: 'fcm_v1_http',
    deliveries: [
      { customer_id: 7, delivery_status: 'blocked', attempt_status: 'blocked', successes: 0, failures: 1 },
      { customer_id: 8, delivery_status: 'sent', attempt_status: 'sent', successes: 1, failures: 0, message_id: 31, delivery_id: 32 }
    ]
  });
  const result = await store.sendFcmCampaign({ customerIds: [7, 8], title: 'Partial', body: 'Partial' });
  assert.equal(result.status, 'partially_succeeded');
  assert.equal(result.attempt_status, 'partial');
  assert.equal(result.acceptedByProvider, true);
  assert.equal(result.delivered, false);
  assert.equal(result.delivery_status, 'unknown');
  assert.equal(result.blocked_customers, 1);
  assert.equal(result.succeeded_customers, 1);
  assert.equal(result.message_id, 31);
  assert.equal(result.delivery_id, 32);
});

test('store rejects all-blocked and all-failed envelopes', async () => {
  for (const [status, code] of [['blocked', 'FCM_PROVIDER_REJECTED'], ['failed', 'FCM_PROVIDER_REJECTED']]) {
    const store = storeWith({ provider: 'fcm_v1_http', deliveries: [
      { customer_id: 7, delivery_status: status, successes: 0, failures: 1 },
      { customer_id: 8, delivery_status: status, successes: 0, failures: 1 }
    ] });
    await assert.rejects(store.sendFcmCampaign({ customerIds: [7, 8], title: 'Rejected', body: 'Rejected' }), (error) => {
      assert.equal(error.code, code);
      assert.equal(error.uncertain, false);
      return true;
    });
  }
});

test('store keeps a partial envelope with one uncertain customer non-retryable', async () => {
  const store = storeWith({ provider: 'fcm_v1_http', deliveries: [
    { customer_id: 7, delivery_status: 'sent', successes: 1, failures: 0 },
    { customer_id: 8, delivery_status: 'uncertain', successes: 0, failures: 1, uncertain: true }
  ] });
  const result = await store.sendFcmCampaign({ customerIds: [7, 8], title: 'Mixed', body: 'Mixed' });
  assert.equal(result.status, 'partially_succeeded');
  assert.equal(result.uncertain, true);
  assert.equal(result.acceptedByProvider, true);
  assert.equal(result.uncertain_customers, 1);
});
