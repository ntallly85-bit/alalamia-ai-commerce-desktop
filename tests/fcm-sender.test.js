'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFcmSender } = require('../src/backend/services/fcm-sender');

test('FCM Sender mock mode never contacts Firebase and reports dry run', () => {
  const sender = createFcmSender({ mode: 'mock' });
  const result = sender.send({ id: 4, approvalStatus: 'approved', tokenCount: 3 }, { dryRun: true });
  assert.equal(result.provider, 'mock-fcm');
  assert.equal(result.mode, 'dry_run');
  assert.equal(result.sendAttempted, false);
  assert.equal(result.acceptedByProvider, false);
  assert.equal(result.delivered, false);
  assert.equal(result.wouldTarget, 3);
});

test('FCM Sender requires approval and rejects unapproved live mode', () => {
  const sender = createFcmSender({ mode: 'mock' });
  assert.throws(() => sender.send({ approvalStatus: 'pending', tokenCount: 1 }), /موافقة/);
  assert.throws(() => createFcmSender({ mode: 'live', allowLive: true }), /غير مسموح/);
});
