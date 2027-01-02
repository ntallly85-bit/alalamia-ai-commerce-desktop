'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('../src/backend/db');
const { createFcmCampaignsService } = require('../src/backend/services/fcm-campaigns');
const { createScheduler } = require('../src/backend/services/scheduler');
const { createExecutionEngine } = require('../src/backend/services/execution-engine');

async function fixture(t, { sender, targets } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fcm-safety-'));
  const db = await new Database(dir).init();
  const logEntries = [];
  const logs = { info: (...args) => logEntries.push(args), warn() {}, error() {} };
  const store = { customerNotificationTargets: async (ids) => targets || ({
    targets: ids.map((id) => ({ customer_id: id, token_count: 1, eligible: true, opt_out: false })),
    token_count: ids.length, eligible_customer_count: ids.length, token_status: 'active', source: 'isolated-mock'
  }) };
  const purchaseSegments = { refresh: async () => ({}), preview: () => ({ conditions: {}, items: [{ customerId: 7 }], source: 'fixture' }) };
  let service;
  const execution = createExecutionEngine({ db, logs, handlers: {
    'notifications.fcm.simulate': (payload) => service.simulate(payload.planId, { mode: payload.mode }),
    'notifications.fcm.send': (payload) => service.send(payload.planId)
  } });
  const scheduler = createScheduler({ db, execution, logs });
  service = createFcmCampaignsService({ db, store, purchaseSegments, logs, sender, scheduler });
  t.after(() => { execution.stop(); scheduler.stop(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { db, dir, service, store, logs, logEntries, scheduler, execution, purchaseSegments };
}
async function approved(f, input = {}) {
  const plan = await f.service.plan({ title: 'اختبار الحساب 7', body: 'رسالة اختبار معزولة', customerIds: [7], ...input }, 1);
  return f.service.approve(plan.id, 1);
}
function liveConfirmed(f, id) {
  return f.service.confirmLive(id, { confirmLive: true, approvalFingerprint: f.service.confirmation(id).approvalFingerprint }, 1);
}

test('FCM preview is read-only and counts targets without exposing tokens', async (t) => {
  const f = await fixture(t);
  const preview = await f.service.preview({ title: 'عرض', body: 'خصم', customerIds: [7] });
  assert.equal(preview.sendAttempted, false);
  assert.deepEqual(preview.customerIds, [7]);
  assert.equal(preview.audience.tokenCount, 1);
  assert.equal(JSON.stringify(preview).includes('fcm_token'), false);
});

test('client preview counts are recomputed; plan approval is not independent live confirmation', async (t) => {
  let calls = 0;
  const f = await fixture(t, { sender: { liveEnabled: true, send: async () => { calls++; } } });
  const p = await f.service.plan({ preview: { content: { title: 'عنوان', body: 'نص' }, customerIds: [7], audience: { tokenCount: 9999, customerCount: 100 } } });
  assert.equal(p.tokenCount, 1);
  assert.equal(p.customerCount, 1);
  assert.throws(() => f.service.simulate(p.id), /موافقة/);
  f.service.approve(p.id, 1);
  await assert.rejects(f.service.send(p.id), /تأكيدًا صريحًا مستقلًا/);
  assert.equal(calls, 0);
  assert.throws(() => f.service.confirmLive(p.id, { confirmLive: 'true' }, 1), /تأكيد صريح/);
});

test('approval snapshot changes invalidate live consent; actor and time are audited', async (t) => {
  const f = await fixture(t, { sender: { liveEnabled: true } });
  const p = await approved(f);
  const confirmed = liveConfirmed(f, p.id);
  assert.equal(confirmed.liveConfirmedBy, 1);
  assert.ok(confirmed.liveConfirmedAt);
  assert.ok(f.logEntries.some((entry) => entry[0] === 'fcm_approval' && entry[2].approvalFingerprint));
  f.db.run('UPDATE notification_campaign_plans SET body=? WHERE id=?', ['نص مختلف', p.id]);
  await assert.rejects(f.service.send(p.id), /تغير محتوى/);
  const newApproval = f.service.approve(p.id, 1);
  assert.equal(newApproval.liveConfirmedAt, null);
  assert.throws(() => f.service.confirmLive(p.id, { confirmLive: true, approvalFingerprint: confirmed.liveFingerprint }, 1), /البصمة الحالية/);
});

test('mock, dry run and live tasks are independent and named by actual mode', async (t) => {
  const f = await fixture(t, { sender: { liveEnabled: true } });
  const dry = await approved(f);
  const scheduled = f.service.schedule(dry.id, { runAt: '2026-12-20T10:00:00Z' }, 1);
  assert.equal(scheduled.task.jobType, 'notifications.fcm.simulate');
  assert.equal(scheduled.mode, 'dry_run');
  assert.match(scheduled.task.name, /FCM Dry Run/);
  assert.equal(f.service.schedule(dry.id, { runAt: '2026-12-20T10:00:00Z' }, 1).deduplicated, true);
  assert.throws(() => f.service.schedule(dry.id, { runAt: '2026-12-20T10:00:00Z', mode: 'live' }, 1), /تأكيد/);
  const live = await approved(f, { title: 'حملة ثانية' });
  liveConfirmed(f, live.id);
  const task = f.service.schedule(live.id, { runAt: '2026-12-20T10:00:00Z', mode: 'live' }, 1).task;
  assert.match(task.name, /FCM Live Campaign/);
  assert.equal(task.jobType, 'notifications.fcm.send');
  assert.equal(task.payload.mode, 'live');
  const mock = await approved(f, { title: 'حملة محاكاة' });
  const simulated = f.service.simulate(mock.id, { mode: 'mock' });
  assert.equal(simulated.result.mode, 'mock');
  assert.equal(simulated.result.sendAttempted, false);
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM notification_campaign_attempts').n, 0);
});

test('central live job records dry-run without claiming provider success', async (t) => {
  const sender = { liveEnabled: true, send: async () => {
    const error = new Error('bridge dry run');
    error.dryRun = true;
    error.uncertain = false;
    error.retryable = false;
    error.fcmResult = { dry_run: true, status: 'dry_run', successes: 0, failures: 0 };
    throw error;
  } };
  const f = await fixture(t, { sender });
  const plan = await approved(f);
  liveConfirmed(f, plan.id);
  const job = f.execution.enqueue('notifications.fcm.send', { planId: plan.id }, { idempotencyKey: 'fcm-central-dry-run' });
  const outcome = await f.execution.runOne(job);

  assert.equal(outcome.status, 'failed');
  assert.equal(f.service.get(plan.id).status, 'dry_run');
  assert.equal(f.db.get('SELECT status FROM notification_campaign_attempts WHERE plan_id=?', [plan.id]).status, 'dry_run');
});

test('a plan can be sent only once under concurrent requests and after database restart', async (t) => {
  let calls = 0;
  const sender = { liveEnabled: true, send: async () => { calls++; return { provider: 'mock-provider', successes: 1, failures: 0, message_id: 'fixture-message', delivery_id: 'fixture-delivery' }; } };
  const f = await fixture(t, { sender });
  const p = await approved(f);
  liveConfirmed(f, p.id);
  const outcomes = await Promise.allSettled([f.service.send(p.id), f.service.send(p.id)]);
  assert.ok(outcomes.some((item) => item.status === 'fulfilled'));
  assert.equal(calls, 1);
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM notification_campaign_attempts').n, 1);
  const previous = await f.service.send(p.id);
  assert.equal(previous.deduplicated, true);
  assert.equal(previous.result.message_id, 'fixture-message');
  assert.equal(previous.result.delivery_status, 'unknown');
  assert.equal(previous.result.delivered, false);
  const firstJob = f.execution.enqueue('notifications.fcm.send', { planId: p.id }, { idempotencyKey: `fcm-plan:${p.id}:live` });
  const secondJob = f.execution.enqueue('notifications.fcm.send', { planId: p.id }, { idempotencyKey: `fcm-plan:${p.id}:live` });
  assert.equal(firstJob.id, secondJob.id);
  f.db.close();
  await f.db.init();
  const restarted = createFcmCampaignsService({ db: f.db, store: f.store, purchaseSegments: f.purchaseSegments, sender, logs: f.logs, scheduler: f.scheduler });
  const result = await restarted.send(p.id);
  assert.equal(result.deduplicated, true);
  assert.equal(calls, 1);
});

test('nested production delivery receipt fields are persisted without claiming delivery', async (t) => {
  const sender = { liveEnabled: true, send: async () => ({ provider: 'fcm_v1_http', successes: 1, failures: 0,
    deliveries: [{ customer_id: 7, message_id: 9001, delivery_id: 8001, attempt_status: 'sent',
      delivery_status: 'sent', delivered_at_present: false, read_at_present: false }] }) };
  const f = await fixture(t, { sender });
  const p = await approved(f);
  liveConfirmed(f, p.id);
  const sent = await f.service.send(p.id);
  assert.equal(sent.result.message_id, 9001);
  assert.equal(sent.result.delivery_id, 8001);
  assert.equal(sent.result.attempt_status, 'accepted');
  assert.equal(sent.result.provider_attempt_status, 'sent');
  assert.equal(sent.result.provider_delivery_status, 'sent');
  assert.equal(sent.result.delivery_status, 'unknown');
  assert.equal(sent.result.delivered, false);
  assert.equal(sent.result.delivery_count, 1);
  assert.equal(sent.result.delivered_at_present, false);
  assert.equal(sent.result.read_at_present, false);
});

test('distinct campaigns have distinct ids; repeated creation key returns prior plan', async (t) => {
  const f = await fixture(t);
  const input = { title: 'عنوان', body: 'نص', customerIds: [7] };
  const first = await f.service.plan({ ...input, idempotencyKey: 'campaign-a' });
  const repeat = await f.service.plan({ ...input, idempotencyKey: 'campaign-a' });
  const second = await f.service.plan({ ...input, idempotencyKey: 'campaign-b' });
  assert.equal(repeat.id, first.id);
  assert.notEqual(second.id, first.id);
  await assert.rejects(f.service.plan({ ...input, title: 'مختلف', idempotencyKey: 'campaign-a' }), /محتوى أو جمهور مختلف/);
});

test('timeout is uncertain, persisted and never automatically resent', async (t) => {
  let calls = 0;
  const f = await fixture(t, { sender: { liveEnabled: true, send: async () => { calls++; throw Object.assign(new Error('fixture timeout'), { uncertain: true, code: 'UPSTREAM_TIMEOUT' }); } } });
  const p = await approved(f);
  liveConfirmed(f, p.id);
  await assert.rejects(f.service.send(p.id), /timeout/);
  assert.equal(f.service.get(p.id).status, 'uncertain');
  await assert.rejects(f.service.send(p.id), /غير مؤكدة/);
  assert.equal(calls, 1);
  assert.equal(f.db.get('SELECT status FROM notification_campaign_attempts WHERE plan_id=?', [p.id]).status, 'uncertain');
});

for (const [name, target] of [
  ['no token', { token_count: 0, eligible: false, opt_out: false }],
  ['opt out', { token_count: 1, eligible: true, opt_out: true }],
  ['unknown opt out', { token_count: 1, eligible: true }]
]) {
  test(`preflight blocks ${name} without provider invocation`, async (t) => {
    let calls = 0;
    const f = await fixture(t, { targets: { targets: [{ customer_id: 7, ...target }], token_count: target.token_count, eligible_customer_count: 1 }, sender: { liveEnabled: true, send: async () => { calls++; } } });
    const p = await approved(f);
    liveConfirmed(f, p.id);
    const check = await f.service.preflight(p.id);
    assert.equal(check.onlyAccount7, true);
    assert.equal(check.ready, false);
    await assert.rejects(f.service.send(p.id), /فحص الجمهور/);
    assert.equal(calls, 0);
  });
}

test('provider rejection is not sent, and successful legacy plans cannot be rearmed', async (t) => {
  let calls = 0;
  const f = await fixture(t, { sender: { liveEnabled: true, send: async () => { calls++; return { provider: 'fixture', successes: 0, failures: 1 }; } } });
  const p = await approved(f);
  liveConfirmed(f, p.id);
  assert.equal((await f.service.send(p.id)).status, 'failed');
  assert.equal((await f.service.send(p.id)).deduplicated, true);
  assert.equal(calls, 1);
  const legacy = await approved(f, { title: 'حملة قديمة' });
  f.db.run("UPDATE notification_campaign_plans SET status='sent' WHERE id=?", [legacy.id]);
  await assert.rejects(f.service.send(legacy.id), /نُفذت سابقًا/);
});

test('crash after durable claim is uncertain and never sends on restart', async (t) => {
  const f = await fixture(t);
  const p = await approved(f);
  f.db.run("INSERT INTO notification_campaign_attempts (plan_id,idempotency_key,correlation_id,status,started_at) VALUES (?,?,?,'sending',?)", [p.id, `fcm-plan:${p.id}:live`, 'crash-fixture', new Date().toISOString()]);
  await assert.rejects(f.service.send(p.id), (error) => error.uncertain === true);
});

test('registered unverified token is not active-token proof for live sends', async (t) => {
  let sends = 0;
  const f = await fixture(t, { targets: { targets: [{ customer_id: 7, token_count: 1, eligible: true, opt_out: false }], token_count: 1, token_status: 'registered_unverified' }, sender: { liveEnabled: true, send: async () => { sends++; } } });
  const p = await approved(f);
  liveConfirmed(f, p.id);
  const check = await f.service.preflight(p.id);
  assert.equal(check.checks[0].tokenPresent, true);
  assert.equal(check.checks[0].tokenActiveVerified, false);
  assert.equal(check.ready, false);
  await assert.rejects(f.service.send(p.id), /فحص الجمهور/);
  assert.equal(sends, 0);
});

test('migration from schema 21 preserves legacy plan/task states and does not authorize old sends', async (t) => {
  const f = await fixture(t);
  const p = await approved(f);
  f.db.run("UPDATE notification_campaign_plans SET status='sent' WHERE id=?", [p.id]);
  const task = f.scheduler.save({ name: `FCM Dry Run #${p.id}`, jobType: 'notifications.fcm.send', payload: { planId: p.id }, scheduleKind: 'once', runAt: '2026-12-20T10:00:00Z' }, 1);
  f.db.run("UPDATE scheduler_tasks SET status='completed', next_run_at=NULL, run_count=1 WHERE id=?", [task.id]);
  f.db.exec('DROP TABLE notification_campaign_attempts; DROP INDEX idx_notification_campaign_creation_key;');
  for (const column of ['approved_fingerprint', 'live_fingerprint', 'live_confirmed_by', 'live_confirmed_at', 'creation_key']) f.db.exec(`ALTER TABLE notification_campaign_plans DROP COLUMN ${column}`);
  f.db.exec('DROP INDEX idx_notification_campaign_plans_preview; CREATE UNIQUE INDEX idx_notification_campaign_plans_preview ON notification_campaign_plans(preview_id); DELETE FROM schema_migrations WHERE version=22;');
  const before = f.db.get('SELECT status,next_run_at,run_count FROM scheduler_tasks WHERE id=?', [task.id]);
  f.db.close();
  await f.db.init();
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM schema_migrations').n, 35);
  assert.ok(f.db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='store_orders'"));
  assert.deepEqual(f.db.get('SELECT status,next_run_at,run_count FROM scheduler_tasks WHERE id=?', [task.id]), before);
  assert.equal(f.service.get(p.id).status, 'sent');
  assert.equal(f.service.get(p.id).liveConfirmedAt, null);
  assert.equal(f.scheduler.get(task.id).name, `FCM Dry Run #${p.id}`);
  assert.equal(f.scheduler.get(task.id).mode, 'unknown');
  await assert.rejects(f.service.send(p.id), /نُفذت سابقًا/);
});

test('legacy pending FCM task gets honest display label without any persisted rearming', async (t) => {
  const f = await fixture(t);
  const p = await approved(f);
  const task = f.scheduler.save({ name: `FCM Dry Run #${p.id}`, jobType: 'notifications.fcm.send', payload: { planId: p.id }, scheduleKind: 'once', runAt: '2026-12-20T10:00:00Z' }, 1);
  const before = f.db.get('SELECT * FROM scheduler_tasks WHERE id=?', [task.id]);
  const view = f.scheduler.get(task.id);
  assert.match(view.name, /FCM Live Campaign/);
  assert.equal(view.mode, 'live');
  assert.deepEqual(f.db.get('SELECT * FROM scheduler_tasks WHERE id=?', [task.id]), before);
  await assert.rejects(f.service.send(p.id), /تأكيدًا صريحًا مستقلًا/);
});

test('approved plan can be cancelled and clears live fingerprint', async (t) => {
  const f = await fixture(t, { sender: { liveEnabled: true } });
  const p = await approved(f);
  liveConfirmed(f, p.id);
  assert.ok(f.service.get(p.id).liveFingerprint);
  const cancelled = f.service.cancel(p.id, 1);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.approvalStatus, 'cancelled');
  assert.equal(cancelled.liveFingerprint, null);
  assert.equal(cancelled.liveConfirmedAt, null);
  assert.throws(() => f.service.cancel(p.id, 1), /ليست قابلة للإلغاء/);
});

test('plan with a recorded attempt cannot be cancelled', async (t) => {
  const f = await fixture(t, { sender: { liveEnabled: true, send: async () => ({ provider: 'fixture', successes: 1, failures: 0 }) } });
  const p = await approved(f);
  liveConfirmed(f, p.id);
  await f.service.send(p.id);
  assert.throws(() => f.service.cancel(p.id, 1), /ليست قابلة للإلغاء|محاولة إرسال/);
});

test('awaiting-approval plan can be cancelled before approval', async (t) => {
  const f = await fixture(t);
  const p = await f.service.plan({ title: 'خطة انتظار', body: 'نص', customerIds: [7] }, 1);
  assert.equal(p.status, 'awaiting_approval');
  const cancelled = f.service.cancel(p.id, 1);
  assert.equal(cancelled.status, 'cancelled');
});
