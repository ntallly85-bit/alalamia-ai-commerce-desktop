'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { Database } = require('../src/backend/db');
const { createChannelsService } = require('../src/backend/services/channels');
const { createAudienceService } = require('../src/backend/services/audience');
const { createChannelAdapterRegistry } = require('../src/backend/services/channel-adapters');
const { createMarketingPreflightService } = require('../src/backend/services/marketing-preflight');
const { createMarketingTasksService } = require('../src/backend/services/marketing-tasks');
const { createExecutionEngine } = require('../src/backend/services/execution-engine');
const { createScheduler } = require('../src/backend/services/scheduler');

async function fixture(t, { fetchImpl } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketing-unified-'));
  const db = await new Database(dir).init();
  const logs = { info() {}, warn() {}, error() {} };
  const events = new EventEmitter();
  const channels = createChannelsService({ db, key: 'test-key', logs, events });
  const whatsapp = channels.createChannel({
    name: 'WhatsApp Marketing',
    type: 'whatsapp_cloud',
    status: 'active',
    config: { phoneNumberId: '123456', accessToken: 'test-token', verifyToken: 'verify', allowFreeText: false }
  });
  channels.createChannel({ name: 'SMS غير مهيأ', type: 'sms', status: 'active', config: {} });
  const requests = [];
  const store = {
    audienceQuery: async (payload) => {
      requests.push(payload);
      return {
        recipients: [
          {
            customer_key: 'user:7', customer_id: 7, external_type: 'user', external_id: 7, name: 'عميل سبعة',
            phone: '+967700000007', is_guest: false, source: 'store_user', orders_count: 3, total_spent: 350,
            last_order_at: '2026-12-01T10:00:00Z', first_order_at: '2026-01-01T10:00:00Z', avg_order_value: 116.67,
            product_ids: [101], product_names: ['منتج'], category_ids: [5], abandoned_cart_count: 0,
            last_activity_at: '2026-12-01T10:00:00Z', registered_at: '2025-01-01T10:00:00Z',
            channels: { firebase: true, whatsapp: true, sms: true }, exclusions: {},
            opt_out: { status: 'unknown', source: null, changed_at: null },
            provenance: { source_system: 'Laravel', source_record_id: 'user:7', source_reference: 'users/7', fetched_at: '2026-12-14T10:00:00Z', verified_at: '2026-12-14T10:00:00Z', data_status: 'verified' }
          },
          {
            customer_key: 'guest:+967700000008', customer_id: null, external_type: 'guest', external_id: null,
            name: 'ضيف', phone: '+967700000008', is_guest: true, source: 'store_guest_order',
            orders_count: 1, total_spent: 80, last_order_at: '2026-12-02T10:00:00Z',
            first_order_at: '2026-12-02T10:00:00Z', avg_order_value: 80, product_ids: [101], product_names: ['منتج'],
            category_ids: [5], abandoned_cart_count: 0, last_activity_at: '2026-12-02T10:00:00Z',
            channels: { firebase: false, whatsapp: true, sms: true }, exclusions: { firebase: 'guest_not_fcm' },
            opt_out: { status: 'unknown', source: null, changed_at: null },
            provenance: { source_system: 'Laravel', source_record_id: 'guest:+967700000008', source_reference: 'orders.guest_shipping_address', fetched_at: '2026-12-14T10:00:00Z', verified_at: '2026-12-14T10:00:00Z', data_status: 'verified' }
          },
          {
            customer_key: 'user:8', customer_id: 8, external_type: 'user', external_id: 8, name: 'عميل مكرر',
            phone: '+967700000007', is_guest: false, source: 'store_user', orders_count: 1, total_spent: 50,
            last_activity_at: '2026-12-03T10:00:00Z', channels: { firebase: true, whatsapp: true, sms: true },
            exclusions: {}, opt_out: { status: 'unknown', source: null, changed_at: null },
            provenance: { source_system: 'Laravel', source_record_id: 'user:8', source_reference: 'users/8', fetched_at: '2026-12-14T10:00:00Z', verified_at: '2026-12-14T10:00:00Z', data_status: 'verified' }
          }
        ],
        summary: { total: 3, registered: 2, guests: 1, duplicates: 0, invalid_phones: 0, per_channel: { firebase: 2, whatsapp: 3, sms: 3 }, excluded: { guest_not_fcm: 1 } },
        source: 'fixture:Laravel audience'
      };
    },
    customerNotificationTargets: async (ids) => ({
      targets: ids.map((id) => ({ customer_id: id, eligible: id === 7, token_count: id === 7 ? 1 : 0, opt_out: false, blockers: id === 7 ? [] : ['token_missing'] })),
      token_count: 1, eligible_customer_count: ids.includes(7) ? 1 : 0, token_status: 'active', source: 'fixture:FCM'
    }),
    sendFcmCampaign: async () => ({ acceptedByProvider: true, message_id: 'fcm-message', delivery_status: 'unknown', correlationId: 'corr' })
  };
  const fcmSender = { liveEnabled: false, mode: 'mock' };
  const commands = new Map();
  let commandSeq = 0;
  const capabilitiesMock = {
    dispatch: ({ deviceId }) => {
      const commandId = `cmd-${++commandSeq}`;
      commands.set(commandId, { status: 'queued', result: null, error: null, deviceId });
      return { commandId, deviceId, deviceName: 'هاتف الاختبار' };
    },
    getCommand: (commandId) => commands.get(commandId) || null,
    cancelCommand: (commandId) => { commands.set(commandId, { status: 'cancelled', result: null, error: 'cancelled' }); }
  };
  const adapters = createChannelAdapterRegistry({ channels, store, fcmSender, logs, db, getCapabilities: () => capabilitiesMock, fetchImpl: fetchImpl || (async () => ({ ok: true, json: async () => ({ messages: [{ id: 'wamid.test' }] }) })) });
  const audience = createAudienceService({ db, store, logs });
  const preflight = createMarketingPreflightService({ db, audience, adapters, store, logs });
  let marketingTasks;
  const execution = createExecutionEngine({ db, logs, handlers: { 'marketing.send': (payload) => marketingTasks.execute(Number(payload.taskId)) } });
  const scheduler = createScheduler({ db, execution, logs });
  marketingTasks = createMarketingTasksService({ db, execution, scheduler, audience, preflight, adapters, logs });
  db.run('UPDATE employees SET phone=? WHERE username=?', ['+967700000099', 'admin']);
  const employeeId = Number(db.get("SELECT id FROM employees WHERE username='admin'").id);
  t.after(() => { execution.stop(); scheduler.stop(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { db, dir, logs, channels, whatsapp, store, fcmSender, adapters, audience, preflight, execution, scheduler, marketingTasks, employeeId, requests, capabilitiesMock, commands };
}

test('audience service deduplicates by phone, preserves identity and never sends', async (t) => {
  const f = await fixture(t);
  const result = await f.audience.build({ mode: 'all' });
  assert.equal(result.sendAttempted, false);
  assert.equal(result.items.length, 2);
  assert.equal(result.summary.total, 2);
  assert.equal(result.summary.registered, 1);
  assert.equal(result.summary.guests, 1);
  assert.equal(result.summary.duplicates, 1);
  assert.equal(result.items.find((item) => item.customerId === 7).identitySources.includes('user'), true);
  assert.equal(f.requests[0].mode, 'all');
});

test('preflight reports exclusions and WhatsApp template policy without sending', async (t) => {
  const f = await fixture(t);
  const audienceData = await f.audience.build({ mode: 'all' });
  const blocked = await f.preflight.build({ audience: audienceData, channel: 'whatsapp', accountId: f.whatsapp.id, message: { body: 'مرحبا {{name}}' } });
  assert.equal(blocked.sendAttempted, false);
  assert.equal(blocked.readiness.ready, false);
  assert.ok(blocked.readiness.blockers.includes('whatsapp_template_required'));

  const ready = await f.preflight.build({ audience: audienceData, channel: 'whatsapp', accountId: f.whatsapp.id, message: { templateName: 'promo', languageCode: 'ar', body: 'مرحبا {{name}}' } });
  assert.equal(ready.readiness.ready, true);
  assert.equal(ready.eligibleCount, 2);
  assert.equal(ready.preview.items[0].content, 'مرحبا عميل سبعة');
  assert.equal(ready.channel.status, 'ready');
  assert.equal(ready.channel.adapterStatus.requirements.every((item) => item.ok), true);
});

test('preflight test-send uses the administrator phone, not the audience', async (t) => {
  const f = await fixture(t);
  const audienceData = await f.audience.build({ mode: 'all' });
  const report = await f.preflight.build({ audience: audienceData, channel: 'whatsapp', accountId: f.whatsapp.id, message: { templateName: 'promo', languageCode: 'ar', body: 'اختبار' }, employeeId: f.employeeId });
  const result = await f.preflight.testSend(report.id, { employeeId: f.employeeId, confirmTest: true });
  assert.equal(result.result.provider, 'whatsapp_cloud');
  assert.equal(result.recipient.employeeId, f.employeeId);
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM marketing_recipients').n, 0);
});

test('SMS channel requires an approved Android phone and never invents an HTTP provider', async (t) => {
  const f = await fixture(t);
  const status = f.adapters.get('sms').status();
  assert.equal(status.configured, false);
  assert.equal(status.status, 'not_configured');
  const validation = f.adapters.get('sms').validate({ body: 'اختبار' });
  assert.equal(validation.ok, false);
  assert.deepEqual(validation.errors, ['android_sms_device_not_available']);
});

test('marketing task dry run is approval-gated, scheduled through the central engine and never calls the provider', async (t) => {
  const f = await fixture(t);
  let providerCalls = 0;
  f.adapters.get('whatsapp').fetchImpl = async () => { providerCalls++; return { ok: true, json: async () => ({ messages: [{ id: 'should-not-send' }] }) }; };
  const task = await f.marketingTasks.create({
    serviceType: 'campaign', mode: 'dry_run', channel: 'whatsapp', accountId: f.whatsapp.id,
    audience: { mode: 'all' }, message: { templateName: 'promo', languageCode: 'ar', body: 'مرحبا {{name}}' }
  }, f.employeeId);
  assert.equal(task.approvalStatus, 'pending');
  assert.equal(task.recipients.length, 2);
  const approved = f.marketingTasks.approve(task.id, f.employeeId);
  assert.equal(approved.approvalStatus, 'approved');
  const scheduled = f.marketingTasks.schedule(task.id, { runAt: '2026-12-20T10:00:00Z', timezone: 'UTC' }, f.employeeId);
  assert.equal(scheduled.schedulerTask.jobType, 'marketing.send');
  assert.equal(scheduled.task.status, 'scheduled');
  const queued = f.marketingTasks.enqueue(task.id, f.employeeId);
  const outcome = await f.execution.runOne(queued.job);
  assert.equal(outcome.status, 'succeeded');
  assert.equal(providerCalls, 0);
  const fresh = f.marketingTasks.get(task.id);
  assert.equal(fresh.status, 'completed');
  assert.equal(fresh.result.sendAttempted, false);
  assert.equal(fresh.recipients.every((recipient) => recipient.status === 'dry_run'), true);
});

test('live marketing task requires independent confirmation and sends each recipient once', async (t) => {
  const f = await fixture(t);
  let calls = 0;
  f.adapters.get('whatsapp').fetchImpl = async () => { calls++; return { ok: true, json: async () => ({ messages: [{ id: `wamid.${calls}` }] }) }; };
  const task = await f.marketingTasks.create({
    serviceType: 'quick', mode: 'live', channel: 'whatsapp', accountId: f.whatsapp.id,
    audience: { mode: 'all' }, message: { templateName: 'promo', languageCode: 'ar', body: 'مرحبا {{name}}' }
  }, f.employeeId);
  f.marketingTasks.approve(task.id, f.employeeId);
  assert.throws(() => f.marketingTasks.enqueue(task.id, f.employeeId), /مستقل/);
  const approved = f.marketingTasks.get(task.id);
  f.marketingTasks.confirmLive(task.id, { confirmLive: true, approvalFingerprint: approved.fingerprint }, f.employeeId);
  const first = f.marketingTasks.enqueue(task.id, f.employeeId);
  const second = f.marketingTasks.enqueue(task.id, f.employeeId);
  assert.equal(first.job.id, second.job.id);
  const outcome = await f.execution.runOne(first.job);
  assert.equal(outcome.status, 'succeeded');
  assert.equal(calls, 2);
  const fresh = f.marketingTasks.get(task.id);
  assert.equal(fresh.recipients.filter((recipient) => recipient.status === 'sent').length, 2);
  const again = await f.marketingTasks.execute(task.id);
  assert.equal(again.status, 'succeeded');
  assert.equal(calls, 2);
});

test('cancel prevents execution and audit trail records actions', async (t) => {
  const f = await fixture(t);
  const task = await f.marketingTasks.create({
    serviceType: 'occasion', mode: 'dry_run', channel: 'whatsapp', accountId: f.whatsapp.id,
    audience: { mode: 'all' }, message: { templateName: 'promo', languageCode: 'ar', body: 'مناسبة' }
  }, f.employeeId);
  f.marketingTasks.approve(task.id, f.employeeId);
  const cancelled = f.marketingTasks.cancel(task.id, f.employeeId);
  assert.equal(cancelled.status, 'cancelled');
  const outcome = await f.marketingTasks.execute(task.id);
  assert.equal(outcome.status, 'cancelled');
  const audit = f.marketingTasks.auditList(task.id);
  assert.ok(audit.some((entry) => entry.action === 'task.created'));
  assert.ok(audit.some((entry) => entry.action === 'task.cancelled'));
});


test('Android SMS device dispatches signed commands, queues results and reconciles them once', async (t) => {
  const f = await fixture(t);
  f.db.run(`INSERT INTO android_devices (device_uuid, device_name, platform, status, approval_status, registered_at, last_seen_at, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?)`, ['android-sms-1', 'هاتف المتجر', 'android', 'active', 'approved', new Date().toISOString(), new Date().toISOString(), new Date().toISOString(), new Date().toISOString()]);
  const device = f.db.get("SELECT * FROM android_devices WHERE device_uuid='android-sms-1'");
  const sms = f.adapters.get('sms');
  sms.waitMilliseconds = () => 0;
  assert.equal(sms.status().configured, true);
  assert.equal(sms.status().accounts[0].id, device.id);
  const audienceData = await f.audience.build({ mode: 'all' });
  const task = await f.marketingTasks.create({
    serviceType: 'quick', mode: 'live', channel: 'sms', accountId: device.id,
    audience: audienceData, message: { body: 'رسالة SMS حقيقية عبر الهاتف' }
  }, f.employeeId);
  f.marketingTasks.approve(task.id, f.employeeId);
  f.marketingTasks.confirmLive(task.id, { confirmLive: true, approvalFingerprint: f.marketingTasks.get(task.id).fingerprint }, f.employeeId);
  const queued = f.marketingTasks.enqueue(task.id, f.employeeId);
  await f.execution.runOne(queued.job);
  const running = f.marketingTasks.get(task.id);
  assert.equal(running.status, 'running');
  assert.equal(running.result.provider, 'android_sms');
  assert.equal(running.recipients.filter((recipient) => recipient.status === 'queued').length, 2);
  assert.ok(f.db.get("SELECT id FROM execution_jobs WHERE type='marketing.sms.reconcile' AND payload LIKE ?", [`%${task.id}%`]));
  for (const [commandId] of f.commands) f.commands.set(commandId, { status: 'succeeded', result: { ok: true, data: { messageId: `sms-${commandId}`, delivery: 'dispatched', sent: true } }, error: null });
  const reconciled = await f.marketingTasks.reconcileSms(task.id);
  assert.equal(reconciled.status, 'succeeded');
  const fresh = f.marketingTasks.get(task.id);
  assert.equal(fresh.status, 'completed');
  assert.equal(fresh.recipients.every((recipient) => recipient.status === 'sent'), true);
  assert.equal(fresh.recipients.every((recipient) => recipient.providerMessageId), true);
});
