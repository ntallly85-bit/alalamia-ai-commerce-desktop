'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFcmCampaignsService } = require('../src/backend/services/fcm-campaigns');

function fakeDb() {
  const rows = new Map();
  let id = 0;
  return {
    lastId() { return id; },
    run(sql, params) {
      if (/INSERT INTO notification_campaign_plans/i.test(sql)) {
        id += 1;
        rows.set(id, { id, preview_id: params[0], title: params[1], body: params[2], image_url: params[3], deep_link: params[4], data_json: params[5], audience_json: params[6], customer_count: params[7], token_count: params[8], scheduled_at: params[9], status: params[10], approval_status: params[11], approved_by: null, approved_at: null, provider_mode: params[12], result_json: params[13], created_at: params[14], updated_at: params[15] });
      } else if (/SET status='approved'/i.test(sql)) {
        const row = rows.get(Number(params[3])); row.status = 'approved'; row.approval_status = 'approved'; row.approved_by = params[0]; row.approved_at = params[1]; row.updated_at = params[2];
      } else if (/SET status='simulated'/i.test(sql)) {
        const row = rows.get(Number(params[2])); row.status = 'simulated'; row.result_json = params[0]; row.updated_at = params[1];
      }
    },
    get(sql, params) { return rows.get(Number(params[0])) || null; },
    all() { return [...rows.values()]; }
  };
}

test('FCM preview counts registered targets without sending', async () => {
  const db = fakeDb();
  const service = createFcmCampaignsService({
    db,
    purchaseSegments: { refresh: async () => ({ count: 2 }), preview: () => ({ conditions: {}, items: [{ customerId: 1 }, { customerId: 2 }], source: 'fixture' }) },
    store: { customerNotificationTargets: async () => ({ eligible_customer_count: 1, token_count: 2, token_status: 'registered_unverified', registry_enabled: true, source: 'fixture' }) }
  });
  const preview = await service.preview({ title: 'عرض', body: 'خصم اليوم', segment: 'all' });
  assert.equal(preview.localOnly, true);
  assert.equal(preview.sendAttempted, false);
  assert.equal(preview.audience.customerCount, 2);
  assert.equal(preview.audience.tokenCount, 2);
});

test('FCM plan requires approval and simulation never calls Firebase', async () => {
  const db = fakeDb();
  const service = createFcmCampaignsService({
    db,
    purchaseSegments: { refresh: async () => ({}), preview: () => ({ conditions: {}, items: [{ customerId: 1 }], source: 'fixture' }) },
    store: { customerNotificationTargets: async () => ({ eligible_customer_count: 1, token_count: 1, token_status: 'registered_unverified', source: 'fixture' }) }
  });
  const plan = await service.plan({ title: 'عنوان', body: 'نص', segment: 'all' }, 7);
  assert.equal(plan.status, 'awaiting_approval');
  assert.throws(() => service.simulate(plan.id), /موافقة/);
  const approved = service.approve(plan.id, 7);
  assert.equal(approved.approvalStatus, 'approved');
  const simulated = service.simulate(plan.id);
  assert.equal(simulated.status, 'simulated');
  assert.equal(simulated.result.sendAttempted, false);
});

test('approved FCM plan schedules one central dry-run task and deduplicates it', async () => {
  const db = fakeDb();
  const scheduled = [];
  const scheduler = {
    list: () => scheduled,
    save: (input, employeeId) => {
      const task = { id: scheduled.length + 1, ...input, createdBy: employeeId };
      scheduled.push(task);
      return task;
    }
  };
  const service = createFcmCampaignsService({
    db,
    scheduler,
    purchaseSegments: { refresh: async () => ({}), preview: () => ({ conditions: {}, items: [{ customerId: 1 }], source: 'fixture' }) },
    store: { customerNotificationTargets: async () => ({ eligible_customer_count: 1, token_count: 1, token_status: 'registered_unverified', source: 'fixture' }) }
  });
  const plan = await service.plan({ title: 'عنوان', body: 'نص', scheduledAt: '2026-12-20T10:00:00.000Z', segment: 'all' }, 7);
  service.approve(plan.id, 7);
  const first = service.schedule(plan.id, {}, 7);
  const second = service.schedule(plan.id, {}, 7);
  assert.equal(first.task.jobType, 'notifications.fcm.send');
  assert.equal(first.mode, 'dry_run');
  assert.equal(second.deduplicated, true);
  assert.equal(scheduled.length, 1);
});
