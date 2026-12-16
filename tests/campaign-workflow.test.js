'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildCampaignPreview } = require('../src/backend/services/campaign-preview');
const { createCampaignPlan, approveCampaignPlan, isPlanCurrent } = require('../src/backend/services/campaign-workflow');

function preview(id = 'preview-1') {
  return { previewId: id, sendAttempted: false, audience: { total: 1 }, content: { template: 'نص' }, localOnly: true };
}

test('campaign plan requires a valid preview and supports once or interval schedules', () => {
  const once = createCampaignPlan(preview(), { scheduleKind: 'once', runAt: '2026-12-20T10:00:00Z' });
  assert.equal(once.status, 'planned');
  assert.equal(once.requiresApproval, true);
  assert.equal(once.approval.status, 'pending');
  const interval = createCampaignPlan(preview(), { scheduleKind: 'interval', intervalMinutes: 15 });
  assert.equal(interval.intervalMinutes, 15);
  assert.throws(() => createCampaignPlan(preview(), { scheduleKind: 'interval', intervalMinutes: 2 }), /5 دقائق/);
});

test('campaign approval is explicit and does not send anything', () => {
  const plan = createCampaignPlan(preview(), { runAt: '2026-12-20T10:00:00Z' });
  const approved = approveCampaignPlan(plan, { employeeId: 7, approvedAt: '2026-12-16T20:00:00.000Z' });
  assert.equal(approved.approval.status, 'approved');
  assert.equal(approved.approval.approvedBy, 7);
  assert.equal(approved.sendAttempted, false);
});

test('campaign plan becomes stale when preview fingerprint changes', () => {
  const first = buildCampaignPreview({ audience: { segment: 'active', days: 7, source: 'local', items: [{ id: 1, name: 'أ' }] }, message: 'الأول', channel: 'local', scheduledAt: '2026-12-20T10:00:00Z' });
  const changed = buildCampaignPreview({ audience: { segment: 'active', days: 7, source: 'local', items: [{ id: 1, name: 'أ' }] }, message: 'الثاني', channel: 'local', scheduledAt: '2026-12-20T10:00:00Z' });
  const plan = createCampaignPlan(first, { runAt: '2026-12-20T10:00:00Z' });
  assert.equal(isPlanCurrent(plan, first), true);
  assert.equal(isPlanCurrent(plan, changed), false);
});
