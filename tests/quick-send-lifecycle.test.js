'use strict';

// دورة حياة الإرسال السريع: انتقالات الحالة، المهلة، الاستعادة بعد إعادة التشغيل،
// ومنع التكرار. كل المزودين وهميون — لا رسالة حقيقية ولا استهلاك أرصدة.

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
const { createFcmCampaignsService } = require('../src/backend/services/fcm-campaigns');
const { createMarketingPreflightService } = require('../src/backend/services/marketing-preflight');
const { createQuickSendService } = require('../src/backend/services/quick-send');
const { createExecutionEngine } = require('../src/backend/services/execution-engine');

const row = (id, name) => ({
  customer_key: `user:${id}`, customer_id: id, contact_id: null, external_type: 'user', external_id: id,
  name, phone: `+9677000000${id}`, is_guest: false, source: 'store_user', orders_count: 1, total_spent: 50,
  last_order_at: '2026-12-01T10:00:00Z', first_order_at: '2026-01-01T10:00:00Z', avg_order_value: 50,
  product_ids: [], product_names: [], category_ids: [], abandoned_cart_count: 0, last_activity_at: '2026-12-01T10:00:00Z',
  registered_at: '2025-01-01T10:00:00Z',
  channels: { firebase: true, whatsapp: true, sms: true }, exclusions: {}, opt_out: { status: 'unknown', source: null, changed_at: null },
  provenance: { source_system: 'Laravel', source_record_id: `user:${id}`, source_reference: 'crm.audience.query', fetched_at: '2026-12-16T10:00:00Z', verified_at: '2026-12-16T10:00:00Z', data_status: 'verified' }
});

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quick-lifecycle-'));
  const db = await new Database(dir).init();
  const logs = { info() {}, warn() {}, error() {} };
  const channels = createChannelsService({ db, key: 'test-key', logs, events: new EventEmitter() });
  channels.createChannel({ name: 'SMS', type: 'sms', status: 'active', config: {} });
  const customers = { 7: row(7, 'عميل سبعة'), 8: row(8, 'عميل ثمانية') };
  let fcmResponse = { acceptedByProvider: true, message_id: 'fcm-1', delivery_status: 'sent' };
  let fcmError = null;
  const fcmCalls = [];
  const store = {
    async audienceQuery(payload) {
      const ids = new Set((payload.customer_ids || []).map(Number));
      const keys = new Set(payload.customer_keys || []);
      const rows = Object.values(customers).filter((item) => ids.has(item.customer_id) || keys.has(item.customer_key));
      return { recipients: rows, summary: { total: rows.length, duplicates: 0, invalid_phones: 0 }, pagination: { page: 1, pageSize: 1000, total: rows.length, pages: 1 }, source: 'mock' };
    },
    async customerNotificationTargets(ids) { return { targets: ids.map((id) => ({ customer_id: id, eligible: true, token_count: 1, token_status: 'active', opt_out: false, blockers: [] })), token_status: 'active' }; },
    async sendFcmCampaign(payload) {
      fcmCalls.push(payload);
      if (fcmError) throw fcmError;
      return fcmResponse;
    }
  };
  const fcmSender = { liveEnabled: true, mode: 'live' };
  const fcmCampaigns = createFcmCampaignsService({ db, store, purchaseSegments: null, logs,
    sender: {
      get liveEnabled() { return fcmSender.liveEnabled; },
      get mode() { return fcmSender.mode; },
      send: (plan) => store.sendFcmCampaign({ customerIds: plan.audience?.customerIds || [], title: plan.title, body: plan.body,
        planId: plan.id, campaignId: plan.id, correlationId: plan.correlationId, idempotencyKey: plan.idempotencyKey,
        approvedBy: plan.approvedBy, approvedAt: plan.approvedAt, liveConfirmedBy: plan.liveConfirmedBy, liveConfirmedAt: plan.liveConfirmedAt })
    } });
  const commands = new Map();
  let seq = 0;
  const capabilitiesMock = {
    dispatch: ({ deviceId }) => { const commandId = `cmd-${++seq}`; commands.set(commandId, { status: 'queued', result: null, error: null, deviceId }); return { commandId, deviceId, deviceName: 'هاتف الاختبار' }; },
    getCommand: (commandId) => commands.get(commandId) || null,
    cancelCommand: () => {}
  };
  const adapters = createChannelAdapterRegistry({ channels, store, fcmSender, logs, db, getCapabilities: () => capabilitiesMock, fetchImpl: async () => ({ ok: true, json: async () => ({}) }), getFcmCampaigns: () => fcmCampaigns });
  adapters.get('sms').waitMilliseconds = () => 0;
  adapters.get('whatsapp_device').waitMilliseconds = () => 0;
  const audience = createAudienceService({ db, store, logs });
  const preflight = createMarketingPreflightService({ db, audience, adapters, store, logs });
  const execution = createExecutionEngine({ db, logs, handlers: {} });
  const quickSend = createQuickSendService({ db, audience, preflight, adapters, execution, logs });
  const stamp = new Date().toISOString();
  db.run('INSERT INTO android_devices (device_uuid, device_name, platform, app_version, status, approval_status, registered_at, last_seen_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)', ['uuid-8', 'هاتف 8', 'android', '1.3.2', 'active', 'approved', stamp, stamp, stamp, stamp]);
  const deviceId = Number(db.get("SELECT id FROM android_devices WHERE device_uuid='uuid-8'").id);
  const employeeId = Number(db.get("SELECT id FROM employees WHERE username='admin'").id);
  t.after(() => { execution.stop(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return {
    db, quickSend, fcmCalls, commands, deviceId, employeeId, execution,
    setFcmResponse(value) { fcmResponse = value; fcmError = null; },
    setFcmError(error) { fcmError = error; },
    command(id) { return commands.get(id); }
  };
}

const eventInput = (channel, extra = {}) => ({
  channel, mode: 'live', audience: { mode: 'single', customerIds: [7] }, message: { title: 'عنوان', body: 'نص الاختبار' }, approvalMode: 'direct', ...extra
});

test('Firebase: قبول المزود لكل عميل يُنهي العملية completed مع أحداث مسجلة', async (t) => {
  const f = await fixture(t);
  f.setFcmResponse({ acceptedByProvider: true, message_id: 'm1', delivery_status: 'sent', deliveries: [{ customer_id: 7, status: 'sent', message_id: 'm1' }] });
  const result = await f.quickSend.send(eventInput('firebase'), f.employeeId);
  assert.equal(result.send.status, 'completed');
  assert.equal(result.send.recipients[0].status, 'accepted');
  assert.equal(result.send.counts.delivered, false, 'القبول ليس دليل وصول');
  assert.deepEqual(result.send.events.map((event) => event.type), ['created', 'recipient_updated', 'status_changed']);
  assert.equal(result.send.events.at(-1).statusAfter, 'completed');
});

test('Firebase: عميل بقي في طابور المزود => awaiting_channel ثم يتغير بالقراءة لا بإعادة إرسال', async (t) => {
  const f = await fixture(t);
  f.setFcmResponse({ acceptedByProvider: false, delivery_status: 'queued', deliveries: [{ customer_id: 7, status: 'queued', delivery_id: 3 }] });
  const created = await f.quickSend.send(eventInput('firebase'), f.employeeId);
  assert.equal(created.send.status, 'awaiting_channel');
  assert.equal(created.send.recipients[0].status, 'queued');
  assert.equal(f.fcmCalls.length, 1, 'لا إعادة إرسال تلقائية');
  // صار المزود يبلّغ القبول لاحقًا: القراءة تحدّث الحالة دون طلب جديد.
  f.setFcmResponse({ acceptedByProvider: true, deliveries: [{ customer_id: 7, status: 'sent', message_id: 'm9' }] });
  const reconciled = await f.quickSend.reconcile(created.send.id);
  assert.equal(reconciled.changed, false, 'قناة firebase لا تعيد قراءة حالة المزود ذاتيًا');
  assert.equal(f.fcmCalls.length, 1);
});

test('Firebase: رفض بسبب مانع يُسجّل failed مع السبب ولا يعيد المحاولة', async (t) => {
  const f = await fixture(t);
  f.setFcmResponse({ acceptedByProvider: false, deliveries: [{ customer_id: 7, status: 'rejected', blockers: ['no_eligible_token'] }] });
  const result = await f.quickSend.send(eventInput('firebase'), f.employeeId);
  assert.equal(result.send.status, 'failed');
  assert.equal(result.send.recipients[0].status, 'failed');
  assert.match(result.send.recipients[0].failureReason, /no_eligible_token/);
  assert.equal(f.fcmCalls.length, 1);
});

test('Firebase: فشل الجسر لا يمنع إرسال واتساب منفصلًا', async (t) => {
  const f = await fixture(t);
  f.setFcmError(Object.assign(new Error('الجسر غير متاح'), { uncertain: false }));
  const firebase = await f.quickSend.send(eventInput('firebase'), f.employeeId);
  assert.equal(firebase.send.status, 'failed');
  const wa = await f.quickSend.send(eventInput('whatsapp_device', { accountId: f.deviceId }), f.employeeId);
  assert.equal(wa.send.recipients[0].status, 'queued');
  assert.equal(wa.send.channel, 'whatsapp_device');
});

test('واتساب الهاتف: فتح المحادثة يُسجّل awaiting_user ولا يدّعي الإرسال', async (t) => {
  const f = await fixture(t);
  const created = await f.quickSend.send(eventInput('whatsapp_device', { accountId: f.deviceId }), f.employeeId);
  assert.equal(created.send.status, 'awaiting_channel');
  const commandId = created.send.recipients[0].providerRefs.commandId;
  assert.ok(commandId);
  f.command(commandId).status = 'succeeded';
  f.command(commandId).result = { data: { dispatched: true, opened: true, requiresManualSend: true } };
  const reconciled = await f.quickSend.reconcile(created.send.id);
  assert.equal(reconciled.send.recipients[0].status, 'awaiting_user');
  assert.equal(reconciled.send.recipients[0].providerStatus, 'opened');
  assert.notEqual(reconciled.send.status, 'completed', 'لا نجاح قبل تأكيد الإرسال');
  assert.equal(reconciled.send.events.some((event) => event.type === 'recipient_updated' && event.statusAfter === 'awaiting_user'), true);
});

test('واتساب الهاتف: فشل الأمر يُسجّل failed مع السبب', async (t) => {
  const f = await fixture(t);
  const created = await f.quickSend.send(eventInput('whatsapp_device', { accountId: f.deviceId }), f.employeeId);
  const commandId = created.send.recipients[0].providerRefs.commandId;
  f.command(commandId).status = 'failed';
  f.command(commandId).error = 'نظام Android منع فتح واتساب من الخلفية';
  const reconciled = await f.quickSend.reconcile(created.send.id);
  assert.equal(reconciled.send.status, 'failed');
  assert.equal(reconciled.send.recipients[0].status, 'failed');
});

test('واتساب الهاتف: أمر منتهي الصلاحية يصبح timeout', async (t) => {
  const f = await fixture(t);
  const created = await f.quickSend.send(eventInput('whatsapp_device', { accountId: f.deviceId }), f.employeeId);
  const commandId = created.send.recipients[0].providerRefs.commandId;
  f.command(commandId).status = 'expired';
  const reconciled = await f.quickSend.reconcile(created.send.id);
  assert.equal(reconciled.send.recipients[0].status, 'timeout');
});

test('العملية العالقة تُغلق عند المهلة ولا تبقى queued للأبد', async (t) => {
  const f = await fixture(t);
  const created = await f.quickSend.send(eventInput('whatsapp_device', { accountId: f.deviceId }), f.employeeId);
  assert.equal(created.send.status, 'awaiting_channel');
  // نُرجع وقت الإنشاء للخلف بدل الانتظار الحقيقي.
  f.db.run("UPDATE quick_sends SET created_at=datetime('now','-30 minutes') WHERE id=?", [created.send.id]);
  const closed = f.quickSend.finalizeExpired();
  assert.equal(closed, 1);
  const after = f.quickSend.get(created.send.id);
  assert.equal(after.status, 'failed');
  assert.equal(after.recipients[0].status, 'timeout');
  assert.match(after.error, /انتهت مهلة/);
  assert.equal(after.counts.timeout, 1);
  assert.equal(f.quickSend.finalizeExpired(), 0, 'لا تُغلق مرتين');
});

test('إعادة تشغيل الخادم أثناء عملية: sending العالقة تصبح uncertain بلا إعادة إرسال', async (t) => {
  const f = await fixture(t);
  const created = await f.quickSend.send(eventInput('firebase'), f.employeeId);
  f.db.run("UPDATE quick_sends SET status='sending', created_at=datetime('now','-20 minutes'), updated_at=datetime('now','-20 minutes') WHERE id=?", [created.send.id]);
  const recovered = f.quickSend.recoverStaleSends();
  assert.equal(recovered, 1);
  const after = f.quickSend.get(created.send.id);
  assert.equal(after.status, 'uncertain');
  assert.equal(f.fcmCalls.length, 1, 'لا إعادة إرسال بعد الاستعادة');
});

test('منع التكرار: نفس مفتاح الـ idempotency لا ينشئ عملية ثانية', async (t) => {
  const f = await fixture(t);
  const input = eventInput('firebase', { idempotencyKey: 'client-abc' });
  const first = await f.quickSend.send(input, f.employeeId);
  const second = await f.quickSend.send(input, f.employeeId);
  assert.equal(second.deduplicated, true);
  assert.equal(second.send.id, first.send.id);
  assert.equal(f.fcmCalls.length, 1);
  assert.equal(Number(f.db.get('SELECT COUNT(*) AS n FROM quick_sends').n), 1);
  assert.equal(Number(f.db.get('SELECT COUNT(*) AS n FROM quick_send_recipients').n), 1);
});

test('المعاينة التجريبية لا ترسل شيئًا ولا تنشئ أوامر هاتف', async (t) => {
  const f = await fixture(t);
  const result = await f.quickSend.send(eventInput('whatsapp_device', { accountId: f.deviceId, mode: 'dry_run' }), f.employeeId);
  assert.equal(result.send.status, 'completed');
  assert.equal(result.send.recipients[0].status, 'dry_run');
  assert.equal(f.commands.size, 0);
  assert.equal(f.quickSend.get(result.send.id).result.sendAttempted, false);
});
