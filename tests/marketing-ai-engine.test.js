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
const { createTemplateService } = require('../src/backend/services/templates');
const { createMarketingAiEngine } = require('../src/backend/marketing-ai/engine');

const PRODUCT = {
  id: 101, name: 'عطر العالمية', unit_price: 1000, discounted_price: 800, discount: 20,
  current_stock: 12, currency: 'YER', unit_price_formatted: 'YER 1000', status: 'active'
};

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketing-ai-'));
  const db = await new Database(dir).init();
  const logs = { info() {}, warn() {}, error() {} };
  const events = new EventEmitter();
  const channels = createChannelsService({ db, key: 'test-key', logs, events });
  channels.createChannel({ name: 'SMS', type: 'sms', status: 'active', config: { waitSeconds: 1 } });
  db.run(`INSERT INTO android_devices (device_uuid, device_name, platform, status, approval_status, registered_at, last_seen_at, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?)`, ['device-1', 'هاتف الاختبار', 'android', 'active', 'approved', new Date().toISOString(), new Date().toISOString(), new Date().toISOString(), new Date().toISOString()]);

  const recipients = [
    {
      customer_key: 'user:7', customer_id: 7, external_type: 'user', external_id: 7, name: 'عميل مؤهل',
      phone: '+967700000007', is_guest: false, source: 'store_user', orders_count: 3, total_spent: 350,
      channels: { firebase: true, whatsapp: true, sms: true }, exclusions: {},
      opt_out: { status: 'opted_in', source: 'store', changed_at: '2026-12-01T00:00:00Z' },
      provenance: { source_system: 'Laravel', source_record_id: 'user:7', source_reference: 'users/7', fetched_at: '2026-12-14T10:00:00Z', verified_at: '2026-12-14T10:00:00Z', data_status: 'verified' }
    },
    {
      customer_key: 'user:8', customer_id: 8, external_type: 'user', external_id: 8, name: 'عميل ملغى',
      phone: '+967700000008', is_guest: false, source: 'store_user', orders_count: 1, total_spent: 80,
      channels: { firebase: true, whatsapp: true, sms: true }, exclusions: {},
      opt_out: { status: 'opted_out', source: 'store', changed_at: '2026-12-02T00:00:00Z' },
      provenance: { source_system: 'Laravel', source_record_id: 'user:8', source_reference: 'users/8', fetched_at: '2026-12-14T10:00:00Z', verified_at: '2026-12-14T10:00:00Z', data_status: 'verified' }
    }
  ];
  const product = { ...PRODUCT };
  const store = {
    product,
    audienceQuery: async () => ({ recipients, summary: { total: 2, registered: 2, guests: 0, per_channel: { sms: 2 } }, source: 'fixture:Laravel audience' }),
    searchProducts: async ({ query }) => ({ products: query.includes('عطر') ? [store.product] : [], total: query.includes('عطر') ? 1 : 0, source: 'fixture:Laravel products' }),
    getProduct: async (id) => {
      if (Number(id) !== Number(store.product.id)) throw new Error('product_not_found');
      return store.product;
    },
    salesSummary: async () => ({
      totals: { orders: 20, revenue: 5000 }, daily: [{ day: '2026-12-13', orders: 8, revenue: 2100 }, { day: '2026-12-14', orders: 12, revenue: 2900 }],
      currency: 'YER', source: 'fixture:Laravel orders', period: { from: '2026-12-08', to: '2026-12-14' }
    }),
    lowStock: async () => ({ products: [store.product], total: 1, source: 'fixture:Laravel inventory' }),
    listOffers: async () => ({ offers: [], source: 'fixture:Laravel offers' }),
    customerNotificationTargets: async () => ({ targets: [{ customer_id: 7, eligible: true, opt_out: false }], source: 'fixture:FCM' }),
    sendFcmCampaign: async () => { throw new Error('live FCM is disabled in this fixture'); }
  };
  const fcmSender = { liveEnabled: false, mode: 'mock' };
  let commandSeq = 0;
  const commands = new Map();
  const capabilitiesMock = {
    dispatch: ({ deviceId }) => {
      const commandId = `cmd-${++commandSeq}`;
      commands.set(commandId, { status: 'queued', result: null, error: null, deviceId });
      return { commandId, deviceId, deviceName: 'هاتف الاختبار' };
    },
    getCommand: (id) => commands.get(id) || null,
    cancelCommand: (id) => { commands.set(id, { status: 'cancelled', result: null, error: 'cancelled' }); }
  };
  const adapters = createChannelAdapterRegistry({ channels, store, fcmSender, logs, db, getCapabilities: () => capabilitiesMock });
  const audience = createAudienceService({ db, store, logs });
  const preflight = createMarketingPreflightService({ db, audience, adapters, store, logs });
  let marketingTasks;
  const execution = createExecutionEngine({ db, logs, events, handlers: { 'marketing.send': (payload) => marketingTasks.execute(Number(payload.taskId)) } });
  const scheduler = createScheduler({ db, execution, logs });
  marketingTasks = createMarketingTasksService({ db, execution, scheduler, audience, preflight, adapters, logs });
  const templates = createTemplateService({ db });
  const employeeId = Number(db.get("SELECT id FROM employees WHERE username='admin'").id);
  const engine = createMarketingAiEngine({ db, audience, preflight, marketingTasks, adapters, store, templates, logs, config: { marketingAi: { approvalTtlMinutes: 60 } } });
  t.after(() => { execution.stop(); scheduler.stop(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { db, logs, store, channels, adapters, audience, preflight, marketingTasks, execution, scheduler, templates, engine, employeeId };
}

async function createReadyPlan(f, overrides = {}) {
  return f.engine.createPlan({
    text: 'جهز حملة تسويق SMS للعملاء المسجلين لزيادة المبيعات على منتج عطر',
    sessionId: 's1',
    employeeId: f.employeeId,
    overrides: { mode: 'dry_run', ...overrides }
  });
}

test('phase 1: Arabic intent, context follow-up and Laravel-grounded planner', async (t) => {
  const f = await fixture(t);
  const created = await createReadyPlan(f);
  assert.equal(created.kind, 'campaign');
  assert.equal(created.plan.intent.channel, 'sms');
  assert.equal(created.plan.intent.goal, 'sales');
  assert.equal(created.plan.intent.audience.mode, 'customers');
  assert.equal(created.plan.product.product.name, 'عطر العالمية');
  assert.equal(created.plan.product.product.price, 800);
  assert.equal(created.plan.product.product.stock, 12);
  assert.equal(created.plan.state, 'ready_for_review');
  assert.equal(created.plan.content.sendAttempted, false);
  assert.equal(created.plan.plan.aiApproved, false);

  const understood = f.engine.understand({ text: 'نعم', sessionId: 's1' });
  assert.equal(understood.kind, 'follow_up');
  assert.equal(understood.action, 'approve');
  assert.equal(understood.planId, created.plan.id);
  const context = f.engine.context('s1');
  assert.equal(context.planId, created.plan.id);
});

test('phase 1: missing audience, channel or goal asks for clarification', async (t) => {
  const f = await fixture(t);
  const result = await f.engine.createPlan({ text: 'جهز حملة تسويق', sessionId: 's2', employeeId: f.employeeId });
  assert.equal(result.kind, 'campaign');
  assert.equal(result.plan.state, 'needs_clarification');
  assert.ok(result.plan.missing.includes('audience'));
  assert.ok(result.plan.missing.includes('channel'));
  assert.ok(result.plan.missing.includes('goal'));
});

test('phase 2: opt-out is excluded and never eligible', async (t) => {
  const f = await fixture(t);
  const created = await createReadyPlan(f);
  assert.equal(created.plan.audience.eligibleCount, 1);
  assert.equal(created.plan.audience.excludedCount, 1);
  assert.equal(created.plan.audience.excluded.opted_out, 1);
  assert.deepEqual(created.plan.audience.eligible.map((item) => item.customerKey), ['user:7']);
  assert.ok(!created.plan.audience.eligible.some((item) => item.customerKey === 'user:8'));
});

test('phase 2/3: WhatsApp marketing requires an approved template and executes through the campaign system', async (t) => {
  const f = await fixture(t);
  f.channels.createChannel({ name: 'WhatsApp Business', type: 'whatsapp_cloud', status: 'active', config: { phoneNumberId: 'pn-1', accessToken: 'test-token', allowFreeText: false } });
  const template = f.templates.save({ templateKey: 'promo_ar', name: 'عرض واتساب', channel: 'whatsapp', body: 'مرحبًا {{name}}، لدينا عرض مؤكد من العالمية.' }, f.employeeId);
  const created = await f.engine.createPlan({
    text: 'جهز حملة تسويق واتساب للعملاء المسجلين لزيادة المبيعات على منتج عطر',
    sessionId: 'wa1', employeeId: f.employeeId,
    overrides: { channel: 'whatsapp', templateId: template.id, mode: 'dry_run' }
  });
  assert.equal(created.plan.channel.code, 'whatsapp');
  assert.equal(created.plan.state, 'ready_for_review');
  assert.equal(created.plan.audience.eligibleCount, 1);
  assert.equal(created.plan.content.template.id, template.id);
  assert.equal(created.plan.content.content.templateName, 'promo_ar');

  const withoutTemplate = await f.engine.createPlan({
    text: 'جهز حملة تسويق واتساب للعملاء المسجلين لزيادة المبيعات على منتج عطر',
    sessionId: 'wa2', employeeId: f.employeeId,
    overrides: { channel: 'whatsapp', mode: 'dry_run' }
  });
  assert.equal(withoutTemplate.plan.state, 'needs_clarification');
  assert.ok(withoutTemplate.plan.missing.includes('preflight:whatsapp_template_required'));

  f.engine.submit(created.plan.id, f.employeeId);
  f.engine.approvePlan(created.plan.id, f.employeeId);
  f.engine.approveContent(created.plan.id, f.employeeId);
  const executed = await f.engine.execute(created.plan.id, f.employeeId);
  assert.equal(executed.result.mode, 'dry_run');
  assert.equal(executed.result.sendAttempted, false);
  assert.equal(executed.task.channel, 'whatsapp');
});

test('phase 2/3: Firebase dry-run uses title and body without sending', async (t) => {
  const f = await fixture(t);
  const created = await f.engine.createPlan({
    text: 'جهز حملة تسويق FCM للعملاء المسجلين لزيادة المبيعات على منتج عطر',
    sessionId: 'fb1', employeeId: f.employeeId,
    overrides: { channel: 'firebase', mode: 'dry_run' }
  });
  assert.equal(created.plan.channel.code, 'firebase');
  assert.equal(created.plan.state, 'ready_for_review');
  assert.ok(created.plan.content.content.title);
  assert.ok(created.plan.content.content.body);
  assert.equal(created.plan.content.sendAttempted, false);
});

test('phase 2/3: content uses only real product price and stock; fake numbers are rejected', async (t) => {
  const f = await fixture(t);
  const created = await createReadyPlan(f);
  const body = created.plan.content.content.body;
  assert.match(body, /عطر العالمية/);
  assert.match(body, /800/);
  assert.match(body, /12/);

  await assert.rejects(
    () => f.engine.updatePlan(created.plan.id, { content: { body: 'عرض خاص بسعر 99999 وكمية 777' } }, f.employeeId),
    /أرقامًا تجارية غير مؤكدة/
  );
});

test('phase 3: template studio reuses message_templates and keeps channel', async (t) => {
  const f = await fixture(t);
  const template = f.templates.save({ templateKey: 'sms_offer', name: 'عرض SMS', channel: 'sms', body: 'مرحبًا {{name}}، لدينا عرض مؤكد.' }, f.employeeId);
  const draft = f.engine.contentStudio.draft({ channel: 'sms', product: null, audience: { label: 'عملاء' }, goal: 'sales', templateId: template.id });
  assert.equal(draft.content.body, template.body);
  assert.equal(draft.template.id, template.id);
  assert.equal(draft.sendAttempted, false);
});

test('phase 4/5: performance distinguishes accepted from delivered and optimizer never auto-applies', async (t) => {
  const f = await fixture(t);
  const report = await f.engine.performance.report({ days: 7 });
  assert.equal(report.available, true);
  assert.equal(report.orders, 20);
  assert.equal(report.revenue, 5000);
  assert.equal(report.source, 'fixture:Laravel orders');

  const created = await createReadyPlan(f);
  const task = await f.marketingTasks.create({
    preflightId: created.plan.audience.preflightId,
    message: created.plan.content.content,
    channel: 'sms',
    mode: 'dry_run',
    serviceType: 'campaign'
  }, f.employeeId);
  f.db.run("UPDATE marketing_recipients SET status='sent', delivered_at=NULL WHERE task_id=?", [task.id]);
  const taskReport = f.engine.performance.task(task.id);
  assert.equal(taskReport.accepted, 1);
  assert.equal(taskReport.delivered, 0);
  assert.equal(taskReport.acceptedIsNotDelivered, true);

  const optimized = f.engine.optimizer.recommend({ performance: taskReport, plan: created.plan });
  assert.equal(optimized.requiresApproval, true);
  assert.equal(optimized.sendAttempted, false);
  assert.ok(optimized.experiments.every((item) => item.status === 'proposed' && item.requiresApproval === true && item.applyAutomatically === false));
});

test('approval: plan + content + independent live confirmation, fingerprint invalidation and idempotency', async (t) => {
  const f = await fixture(t);
  const created = await createReadyPlan(f, { mode: 'live' });
  assert.equal(created.plan.state, 'ready_for_review');
  assert.equal(created.plan.mode, 'live');

  const submitted = f.engine.submit(created.plan.id, f.employeeId);
  assert.equal(submitted.state, 'awaiting_approval');

  const planApproved = f.engine.approvePlan(created.plan.id, f.employeeId);
  assert.equal(planApproved.state, 'awaiting_approval');
  assert.ok(planApproved.approvedBy);

  const contentApproved = f.engine.approveContent(created.plan.id, f.employeeId);
  assert.equal(contentApproved.state, 'approved');
  assert.ok(contentApproved.approvalFingerprint);
  assert.ok(contentApproved.approvalExpiresAt);

  await assert.rejects(() => f.engine.execute(created.plan.id, f.employeeId), /تأكيد الإرسال الحي/);

  const confirmation = f.engine.confirmation(created.plan.id);
  assert.equal(confirmation.aiApproved, false);
  assert.throws(
    () => f.engine.confirmLive(created.plan.id, { confirmLive: true, approvalFingerprint: 'wrong' }, f.employeeId),
    /البصمة الحالية/
  );
  const confirmed = f.engine.confirmLive(created.plan.id, { confirmLive: true, approvalFingerprint: confirmation.approvalFingerprint }, f.employeeId);
  assert.ok(confirmed.liveConfirmedBy);

  const first = await f.engine.execute(created.plan.id, f.employeeId);
  assert.equal(first.deduplicated, false);
  assert.equal(first.plan.state, 'executing');
  assert.ok(first.task.id);
  assert.ok(first.job.id);

  const second = await f.engine.execute(created.plan.id, f.employeeId);
  assert.equal(second.deduplicated, true);
  assert.equal(second.taskId, first.task.id);
  assert.equal(f.db.get("SELECT COUNT(*) AS n FROM execution_jobs WHERE type='marketing.send'").n, 1);

  const before = f.engine.currentFingerprint(f.engine.get(created.plan.id));
  const updated = await f.engine.updatePlan(created.plan.id, { content: { body: 'رسالة محدثة بدون أرقام تجارية.' } }, f.employeeId);
  assert.notEqual(updated.state, 'approved');
  assert.equal(updated.approvalFingerprint, null);
  assert.notEqual(f.engine.currentFingerprint(updated), before);
});

test('dry-run execution uses the existing campaign system and syncs completion', async (t) => {
  const f = await fixture(t);
  const created = await createReadyPlan(f);
  f.engine.submit(created.plan.id, f.employeeId);
  f.engine.approvePlan(created.plan.id, f.employeeId);
  f.engine.approveContent(created.plan.id, f.employeeId);

  const executed = await f.engine.execute(created.plan.id, f.employeeId);
  assert.equal(executed.plan.state, 'executing');
  assert.equal(executed.result.sendAttempted, false);
  assert.equal(f.marketingTasks.get(executed.task.id).mode, 'dry_run');

  await f.marketingTasks.execute(executed.task.id);
  const synced = f.engine.syncExecution(created.plan.id, f.employeeId);
  assert.equal(synced.state, 'completed');
  assert.equal(synced.result.taskStatus, 'completed');
  assert.equal(synced.result.taskResult.sendAttempted, false);
});

test('execution invalidates approval when Laravel price or stock changes', async (t) => {
  const f = await fixture(t);
  const created = await createReadyPlan(f, { mode: 'live' });
  f.engine.submit(created.plan.id, f.employeeId);
  f.engine.approvePlan(created.plan.id, f.employeeId);
  const approved = f.engine.approveContent(created.plan.id, f.employeeId);
  f.engine.confirmLive(created.plan.id, { confirmLive: true, approvalFingerprint: f.engine.confirmation(created.plan.id).approvalFingerprint }, f.employeeId);

  f.store.product.unit_price = 1200;
  f.store.product.discounted_price = 900;
  f.store.product.current_stock = 3;

  await assert.rejects(() => f.engine.execute(created.plan.id, f.employeeId), /تغيرت بيانات الجمهور أو المنتج/);
  const after = f.engine.get(created.plan.id);
  assert.equal(after.state, 'draft');
  assert.equal(after.approvalFingerprint, null);
  assert.equal(after.approvedBy, null);
  assert.equal(after.liveConfirmedBy, null);
  assert.notEqual(approved.approvalFingerprint, null);
});

test('live execution cannot be reached from draft without approvals', async (t) => {
  const f = await fixture(t);
  const created = await createReadyPlan(f, { mode: 'live' });
  await assert.rejects(() => f.engine.execute(created.plan.id, f.employeeId), /غير معتمدة/);
  assert.throws(() => f.engine.confirmLive(created.plan.id, { confirmLive: true, approvalFingerprint: f.engine.confirmation(created.plan.id).approvalFingerprint }, f.employeeId), /اعتمد/);
});
