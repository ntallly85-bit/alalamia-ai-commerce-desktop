'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { Database } = require('../src/backend/db');
const security = require('../src/backend/security');
const { createLogService } = require('../src/backend/services/logs');
const { createAdminService } = require('../src/backend/services/admin');
const { createMessagingService } = require('../src/backend/services/messaging');
const { createCapabilitiesService } = require('../src/backend/services/capabilities');
const { createCommandCenter } = require('../src/backend/services/command-center');
const { createAutomationCenter } = require('../src/backend/services/automation-center');
const { createAdminDialogue } = require('../src/backend/services/admin-dialogue');
const { createExecutionEngine } = require('../src/backend/services/execution-engine');
const { createScheduler } = require('../src/backend/services/scheduler');
const { createDialogueStore } = require('../src/ai-engine/dialogue');

async function setup(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-admin-dialogue-'));
  const db = await new Database(dir).init();
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const key = Buffer.alloc(32, 23);
  const logs = createLogService({ db });
  const events = new EventEmitter();
  const admin = createAdminService({ db, config: {}, key, logs, events });
  const messaging = createMessagingService({ db, logs, events, sync: null });
  const calls = { sales: [], lowStock: [], updates: [], searches: [] };
  // Only the external store bridge is mocked. All database, approval and capability code is real.
  const channelGateway = overrides.channels || {};
  const store = {
    salesSummary: async ({ days }) => { calls.sales.push(days); return { daily: [{ day: '2026-12-15', orders: 2, revenue: 120 }], totals: { orders: 2, revenue: 120 }, days, currency: 'SAR', source: 'test-store' }; },
    lowStock: async (params) => { calls.lowStock.push(params); return { items: [{ id: 3, name: 'عسل', stock: 1 }], source: 'test-store', coverage: 'full' }; },
    listOrders: async ({ days }) => ({ orders: [{ id: 7, status: 'processing' }], days, source: 'test-store' }),
    searchProducts: async (params) => { calls.searches.push(params); return { products: [{ id: 12, name: 'عسل', price: 60, stock: 4 }], total: 1 }; },
    getProduct: async (id) => ({ product: { id, name: 'عسل', price: 60, stock: 4 } }),
    updateProduct: async (params) => { calls.updates.push(params); return { updated: true, product: { ...params }, changed: Object.keys(params) }; },
    archiveProduct: async (id) => ({ archived: true, id }),
    updateOrderStatus: async ({ orderId, status }) => ({ updated: true, order_id: orderId, status }),
    getOrderStatus: async ({ orderId, phone }) => ({ order: { id: orderId, phone, status: 'processing' } }),
    listOffers: async () => ({ products: [{ id: 12, name: 'عسل', price: 60 }] }),
    health: async () => ({ ok: true, laravel: 'test' }),
    ...overrides
  };
  db.run('INSERT INTO employees (name, username, password_hash, role, status, created_at) VALUES (?,?,?,?,?,?)',
    ['مدير ثان', 'admin-two', security.hashPassword('temporary-test-only'), 'admin', 'active', new Date().toISOString()]);
  const secret = security.newToken();
  const at = new Date().toISOString();
  db.run('INSERT INTO android_devices (device_uuid, device_name, status, approval_status, command_secret, registered_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
    ['dialogue-test-phone', 'هاتف الاختبار', 'active', 'approved', security.encryptSecret(secret, key), at, at, at]);
  const deviceId = db.lastId();
  const capabilities = createCapabilitiesService({ db, key, logs, events, store, messaging, channels: channelGateway });
  const commandCenter = createCommandCenter({ db, logs, admin, messaging, store, capabilities });
  const automation = createAutomationCenter({ db, logs, commandCenter });
  commandCenter.attachAutomation(automation);
  const execution = overrides.scheduler ? createExecutionEngine({ db, handlers: {} }) : null;
  const scheduler = overrides.scheduler ? createScheduler({ db, execution, clock: () => new Date('2026-12-16T10:00:00.000Z'), workerId: 'dialogue-test-worker' }) : null;
  const dialogueStore = createDialogueStore({ db });
  const options = { db, commandCenter, capabilities, admin, store, messaging, dialogueStore, scheduler };
  const dialogue = createAdminDialogue(options);
  const send = (text, more = {}) => dialogue.send({ text, employeeId: 1, ...more });
  return { db, dir, calls, options, dialogue, dialogueStore, send, commandCenter, capabilities, deviceId, automation, scheduler };
}

function assertPending(response) {
  assert.equal(response.status, 'needs_clarification');
  assert.notEqual(response.state, 'completed_verified');
  assert.ok(response.reply.endsWith('؟') || response.reply.includes('؟'));
}

function planOf(response) {
  const plan = response.dialogue.plan;
  assert.ok(plan?.id);
  assert.ok(plan.tasks.every((item) => item.id && item.title && item.text && item.capability && item.params && item.expectedResult));
  return plan;
}

test('complete Arabic command preserves existing command response and adds dialogue/reply', async (t) => {
  const f = await setup(t);
  const response = await f.send('اعرض طلبات اليوم');
  const current = f.commandCenter.get(response.id);
  for (const key of ['id', 'status', 'state', 'result', 'plan', 'agent']) assert.deepEqual(response[key], current[key]);
  assert.equal(response.state, 'completed_verified');
  assert.equal(response.result.data.orders[0].id, 7);
  assert.equal(response.dialogue.scope, 'admin');
  assert.equal(response.dialogue.owner, '1');
  assert.equal(response.dialogue.history.length, 2);
});

test('Arabic dialect and Arabic digits use a real registered capability', async (t) => {
  const f = await setup(t);
  const response = await f.send('وريني تفاصيل المنتج ١٢');
  assert.equal(response.state, 'completed_verified');
  assert.equal(response.result.capability, 'store.products.get');
  assert.equal(response.result.data.product.id, 12);
  const sms = await f.send('ابعت SMS إلى ٠٥٠١٢٣٤٥٦٧ النص: أهلا وسهلا');
  assert.equal(sms.status, 'awaiting_approval');
  assert.equal(sms.result.params.to, '0501234567');
  assert.equal(sms.result.params.text, 'أهلا وسهلا');
});

test('vague request asks one focused question without fake completion or invented plan', async (t) => {
  const f = await setup(t);
  const response = await f.send('ساعدني في الشغل');
  assertPending(response);
  assert.equal(response.dialogue.plan, null);
  assert.equal((response.reply.match(/؟/g) || []).length, 1);
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM ai_commands').n, 0);
});

test('goal discussion reads actual store facts and collects the period before proposing actions', async (t) => {
  const f = await setup(t);
  const first = await f.send('عايز ازود المبيعات');
  assertPending(first);
  assert.deepEqual(f.calls.sales, [7]);
  assert.match(first.reply, /120/);
  const next = await f.send('الأسبوع');
  const plan = planOf(next);
  assert.equal(next.status, 'planned');
  assert.deepEqual(plan.tasks.map((item) => item.capability), ['store.sales.summary', 'store.products.low_stock']);
  assert.equal(plan.tasks[0].params.days, 7);
  assert.deepEqual(plan.tasks[1].dependsOn, [plan.tasks[0].id]);
  assert.deepEqual(f.calls.lowStock, []);
});

test('period clarification recovers across a new service instance', async (t) => {
  const f = await setup(t);
  assertPending(await f.send('حلل المبيعات', { sessionId: 'recover' }));
  const another = createAdminDialogue({ ...f.options, dialogueStore: createDialogueStore({ db: f.db }) });
  const response = await another.send({ text: 'الأسبوع', employeeId: 1, sessionId: 'recover' });
  assert.equal(response.state, 'completed_verified');
  assert.equal(response.result.data.days, 7);
  assert.deepEqual(f.calls.sales, [7]);
  assert.equal(another.getHistory(1, 'recover').history.length, 4);
});

test('admin employee, session and customer contexts are strictly isolated', async (t) => {
  const f = await setup(t);
  const customer = f.dialogueStore.load('customer', 1, 'same');
  customer.goal = 'customer-only-secret'; customer.slots.productId = 99;
  f.dialogueStore.save('customer', 1, 'same', customer);
  await f.send('حلل المبيعات', { sessionId: 'same' });
  const otherEmployee = await f.send('الأسبوع', { employeeId: 2, sessionId: 'same' });
  assertPending(otherEmployee);
  const otherSession = await f.send('الأسبوع', { sessionId: 'other' });
  assertPending(otherSession);
  assert.equal(f.dialogueStore.load('customer', 1, 'same').goal, 'customer-only-secret');
  assert.ok(!JSON.stringify(f.dialogue.getHistory(1, 'same')).includes('customer-only-secret'));
  await assert.rejects(() => f.dialogue.executePlan({ employeeId: 2, sessionId: 'same', planId: 'not-owned' }));
});

test('SMS follows up with number then body, requires Desktop approval and is idempotent', async (t) => {
  const f = await setup(t);
  assertPending(await f.send('أرسل SMS'));
  const number = await f.send('٠٥٠١٢٣٤٥٦٧');
  assertPending(number);
  assert.match(number.reply, /نص الرسالة/);
  const pending = await f.send('النص: أهلا وسهلا');
  assert.equal(pending.status, 'awaiting_approval');
  assert.equal(pending.result.params.to, '0501234567');
  assert.equal(pending.result.params.text, 'أهلا وسهلا');
  assert.equal(f.capabilities.listCommands().items.length, 0);
  const confirmation = await f.send('موافق');
  assert.equal(confirmation.id, pending.id);
  assert.equal(confirmation.status, 'awaiting_approval');
  const duplicate = await f.send('ابعت SMS إلى 0501234567 النص: أهلا وسهلا');
  assert.equal(duplicate.id, pending.id);
  assert.equal(f.commandCenter.approvals().length, 1);
  const queued = await f.commandCenter.approve(pending.id, 2);
  assert.equal(queued.status, 'queued');
  assert.equal(f.capabilities.listCommands().items.length, 1);
});

test('product ID and value are collected including an ID equal to its new value', async (t) => {
  const f = await setup(t, { searchProducts: async () => ({ products: [] }) });
  assertPending(await f.send('عدل سعر المنتج'));
  const id = await f.send('المنتج 12');
  assertPending(id);
  assert.match(id.reply, /السعر الجديد/);
  const pending = await f.send('12');
  assert.equal(pending.status, 'awaiting_approval');
  assert.equal(pending.result.params.id, 12);
  assert.equal(pending.result.params.unitPrice, 12);
  assert.deepEqual(f.calls.updates, []);
});

test('named product resolves from actual store facts without asking for an available ID', async (t) => {
  const f = await setup(t);
  const pending = await f.send('غير سعر العسل إلى 50');
  assert.equal(pending.status, 'awaiting_approval');
  assert.equal(pending.result.params.id, 12);
  assert.equal(pending.result.params.unitPrice, 50);
  assert.equal(f.calls.searches.length, 1);
  assert.deepEqual(f.calls.updates, []);
});

test('correction cancels stale sensitive approval and never executes either version', async (t) => {
  const f = await setup(t);
  const first = await f.send('عدل سعر المنتج 12 إلى 50');
  assert.equal(first.status, 'awaiting_approval');
  const second = await f.send('لا، أقصد 75');
  assert.equal(second.status, 'awaiting_approval');
  assert.notEqual(first.id, second.id);
  assert.equal(second.result.params.unitPrice, 75);
  assert.equal(f.commandCenter.get(first.id).status, 'cancelled');
  assert.equal(f.commandCenter.approvals().find((row) => row.command_id === first.id).status, 'rejected');
  await assert.rejects(async () => f.commandCenter.approve(first.id, 2));
  assert.deepEqual(f.calls.updates, []);
});

test('compound requests draft ordered editable tasks rather than immediately executing', async (t) => {
  const f = await setup(t);
  const response = await f.send('اعرض مبيعات الأسبوع ثم اعرض المنتجات منخفضة المخزون');
  const plan = planOf(response);
  assert.equal(response.status, 'planned');
  assert.deepEqual(f.calls.sales, []);
  assert.deepEqual(f.calls.lowStock, []);
  assert.equal(plan.revision, 1);
  assert.ok(plan.tasks.every((item) => item.commandId === null && item.status === 'planned'));
  assert.deepEqual(plan.tasks[1].dependsOn, [plan.tasks[0].id]);
});

test('compound missing detail keeps other tasks across contextual clarification', async (t) => {
  const f = await setup(t);
  assertPending(await f.send('حلل المبيعات ثم اعرض طلبات اليوم'));
  const response = await f.send('الأسبوع');
  const plan = planOf(response);
  assert.equal(plan.tasks.length, 2);
  assert.equal(plan.tasks[0].params.days, 7);
  assert.equal(plan.tasks[1].capability, 'store.orders.today');
  assert.deepEqual(f.calls.sales, []);
});

test('unknown or absent executor does not fabricate a campaign plan or run the valid half', async (t) => {
  const f = await setup(t);
  const response = await f.send('اعرض مبيعات الأسبوع ثم جهز حملة تسويقية');
  assertPending(response);
  assert.match(response.reply, /غير مربوط/);
  assert.equal(response.dialogue.plan, null);
  assert.deepEqual(f.calls.sales, []);
  assert.equal(f.commandCenter.approvals().length, 0);
});

test('remove, add and replace tasks reindex dependencies and increment revision', async (t) => {
  const f = await setup(t);
  const first = planOf(await f.send('اعرض مبيعات الأسبوع ثم اعرض المنتجات منخفضة المخزون ثم اعرض طلبات اليوم'));
  const removed = await f.dialogue.editPlan({ employeeId: 1, planId: first.id, action: 'remove', taskId: first.tasks[1].id });
  const second = planOf(removed);
  assert.equal(second.tasks.length, 2);
  assert.equal(second.revision, 2);
  assert.equal(second.tasks[1].order, 2);
  assert.deepEqual(second.tasks[1].dependsOn, [second.tasks[0].id]);
  const added = planOf(await f.dialogue.editPlan({ employeeId: 1, planId: first.id, action: 'add', text: 'اعرض تفاصيل المنتج 12' }));
  assert.equal(added.revision, 3);
  assert.equal(added.tasks[2].capability, 'store.products.get');
  const replaced = planOf(await f.dialogue.editPlan({ employeeId: 1, planId: first.id, action: 'replace', taskId: added.tasks[1].id, text: 'اعرض مبيعات الشهر' }));
  assert.equal(replaced.revision, 4);
  assert.equal(replaced.tasks[1].params.days, 30);
  assert.deepEqual(replaced.tasks[2].dependsOn, [replaced.tasks[1].id]);
});

test('execution halts on approval, refreshes after approval, resumes dependents and does not replay', async (t) => {
  const f = await setup(t);
  const plan = planOf(await f.send('عدل سعر المنتج 12 إلى 50 ثم اعرض المنتجات منخفضة المخزون'));
  const waiting = await f.send('نفذ الخطة');
  assert.equal(waiting.status, 'awaiting_approval');
  const commandId = waiting.dialogue.plan.tasks[0].commandId;
  assert.equal(waiting.dialogue.plan.tasks[1].status, 'blocked');
  assert.deepEqual(f.calls.updates, []);
  assert.deepEqual(f.calls.lowStock, []);
  const again = await f.send('نفذ الخطة');
  assert.equal(again.dialogue.plan.tasks[0].commandId, commandId);
  assert.equal(f.commandCenter.approvals().length, 1);
  await f.commandCenter.approve(commandId, 2);
  const history = f.dialogue.getHistory(1);
  assert.equal(history.plan.tasks[0].status, 'completed_verified');
  assert.equal(history.plan.tasks[0].result.data.product.unitPrice, 50);
  const completed = await f.dialogue.executePlan({ employeeId: 1, planId: plan.id });
  assert.equal(completed.state, 'completed_verified');
  assert.equal(completed.dialogue.plan.status, 'completed_verified');
  assert.equal(f.calls.updates.length, 1);
  assert.equal(f.calls.lowStock.length, 1);
  await f.dialogue.executePlan({ employeeId: 1, planId: plan.id });
  assert.equal(f.calls.updates.length, 1);
  assert.equal(f.calls.lowStock.length, 1);
});

test('editing a waiting plan invalidates all unexecuted approvals', async (t) => {
  const f = await setup(t);
  const plan = planOf(await f.send('عدل سعر المنتج 12 إلى 50 ثم اعرض طلبات اليوم'));
  const waiting = await f.dialogue.executePlan({ employeeId: 1, planId: plan.id });
  const oldCommand = waiting.dialogue.plan.tasks[0].commandId;
  const edited = await f.dialogue.editPlan({ employeeId: 1, planId: plan.id, action: 'replace', taskId: plan.tasks[0].id, text: 'عدل سعر المنتج 12 إلى 75' });
  assert.equal(edited.dialogue.plan.revision, 2);
  assert.equal(edited.dialogue.plan.tasks[0].commandId, null);
  assert.equal(f.commandCenter.get(oldCommand).status, 'cancelled');
  await assert.rejects(async () => f.commandCenter.approve(oldCommand, 2));
  const next = await f.dialogue.executePlan({ employeeId: 1, planId: plan.id });
  assert.equal(next.status, 'awaiting_approval');
  assert.notEqual(next.dialogue.plan.tasks[0].commandId, oldCommand);
  assert.deepEqual(f.calls.updates, []);
});

test('queued Android command blocks dependent work until a verified phone result', async (t) => {
  const f = await setup(t);
  assertPending(await f.send('أرسل SMS ثم اعرض طلبات اليوم'));
  assertPending(await f.send('0501234567'));
  const plan = planOf(await f.send('النص: أهلا'));
  const waiting = await f.dialogue.executePlan({ employeeId: 1, planId: plan.id });
  const commandId = waiting.dialogue.plan.tasks[0].commandId;
  await f.commandCenter.approve(commandId, 2);
  const queued = await f.dialogue.executePlan({ employeeId: 1, planId: plan.id });
  assert.notEqual(queued.state, 'completed_verified');
  assert.equal(queued.dialogue.plan.tasks[0].status, 'queued');
  assert.equal(queued.dialogue.plan.tasks[1].commandId, null);
  await assert.rejects(() => f.dialogue.editPlan({ employeeId: 1, planId: plan.id, action: 'remove', taskId: 1 }));
  const phoneCommand = f.capabilities.listCommands().items[0];
  f.capabilities.reportResult(f.deviceId, phoneCommand.id, { status: 'succeeded', result: { ok: true, data: { dispatched: true } } });
  const done = await f.dialogue.executePlan({ employeeId: 1, planId: plan.id });
  assert.equal(done.state, 'completed_verified');
  assert.equal(f.capabilities.listCommands().items.length, 1);
});

test('failed capability blocks all dependent tasks and never claims verified completion', async (t) => {
  const f = await setup(t, { salesSummary: async () => { throw new Error('test bridge unavailable'); } });
  const plan = planOf(await f.send('اعرض مبيعات الأسبوع ثم اعرض المنتجات منخفضة المخزون'));
  const result = await f.dialogue.executePlan({ employeeId: 1, planId: plan.id });
  assert.equal(result.status, 'failed');
  assert.notEqual(result.state, 'completed_verified');
  assert.equal(result.dialogue.plan.tasks[1].status, 'blocked');
  assert.deepEqual(f.calls.lowStock, []);
});

test('chat can remove a task naturally and unsupported additions leave the draft unchanged', async (t) => {
  const f = await setup(t);
  const first = planOf(await f.send('اعرض مبيعات الأسبوع ثم اعرض طلبات اليوم'));
  const removed = await f.send('احذف المهمة الثانية');
  assert.equal(removed.dialogue.plan.tasks.length, 1);
  const invalid = await f.dialogue.editPlan({ employeeId: 1, planId: first.id, action: 'add', text: 'جهز حملة تسويقية' });
  assertPending(invalid);
  assert.equal(invalid.dialogue.plan.tasks.length, 1);
  assert.equal(invalid.dialogue.plan.revision, 2);
});

test('execute=false never runs reads, sensitive operations or scheduled task creation', async (t) => {
  const f = await setup(t);
  const read = await f.send('اعرض طلبات اليوم', { execute: false });
  assert.equal(read.status, 'planned');
  const mutation = await f.send('عدل سعر المنتج 12 إلى 50', { execute: false });
  assert.equal(mutation.status, 'planned');
  assert.equal(f.commandCenter.approvals().length, 0);
  await f.send('أنشئ مهمة لمراجعة الطلبات كل يوم', { execute: false });
  assert.equal(f.automation.list().length, 0);
  assert.deepEqual(f.calls.updates, []);
  assert.deepEqual(f.calls.sales, []);
});

test('reset clears only selected admin session and cancels its pending command', async (t) => {
  const f = await setup(t);
  const pending = await f.send('عدل سعر المنتج 12 إلى 50', { sessionId: 'reset-me' });
  await f.send('حلل المبيعات', { sessionId: 'keep-me' });
  const reset = await f.dialogue.reset(1, 'reset-me');
  assert.equal(reset.history.length, 0);
  assert.equal(reset.plan, null);
  assert.equal(f.commandCenter.get(pending.id).status, 'cancelled');
  assert.equal(f.dialogue.getHistory(1, 'keep-me').pending.field, 'days');
});

test('expired and corrupted contexts recover safely and history remains bounded', async (t) => {
  const f = await setup(t);
  const old = f.dialogueStore.load('admin', 1);
  old.updatedAt = '2000-01-01T00:00:00.000Z'; old.goal = 'expired-secret';
  f.db.setSetting('dialogue.v1:admin:1:default', JSON.stringify(old));
  const expired = await f.send('الأسبوع');
  assertPending(expired);
  assert.match(expired.reply, /انتهى السياق/);
  assert.notEqual(expired.dialogue.goal, 'expired-secret');
  f.db.setSetting('dialogue.v1:admin:1:broken', 'not-json');
  const fresh = await f.send('هلا', { sessionId: 'broken' });
  assert.equal(fresh.status, 'planned');
  for (let i = 0; i < 25; i += 1) await f.send('هلا', { sessionId: 'bounded' });
  assert.equal(f.dialogue.getHistory(1, 'bounded').history.length, 40);
});

test('per-session concurrent execution is serialized and submits each task once', async (t) => {
  const f = await setup(t);
  const plan = planOf(await f.send('اعرض مبيعات الأسبوع ثم اعرض المنتجات منخفضة المخزون'));
  const results = await Promise.all(Array.from({ length: 3 }, () => f.dialogue.executePlan({ employeeId: 1, planId: plan.id })));
  assert.ok(results.every((result) => result.state === 'completed_verified'));
  assert.equal(f.calls.sales.length, 1);
  assert.equal(f.calls.lowStock.length, 1);
});

test('an incomplete plan edit collects details and changes the draft without executing', async (t) => {
  const f = await setup(t);
  const plan = planOf(await f.send('اعرض مبيعات الأسبوع ثم اعرض طلبات اليوم'));
  const pending = await f.dialogue.editPlan({ employeeId: 1, planId: plan.id, action: 'add', text: 'عدل سعر المنتج 12' });
  assertPending(pending);
  assert.equal(pending.dialogue.plan.tasks.length, 2);
  const corrected = await f.send('75');
  assert.equal(corrected.status, 'planned');
  assert.equal(corrected.dialogue.plan.tasks.length, 3);
  assert.equal(corrected.dialogue.plan.tasks[2].params.unitPrice, 75);
  assert.equal(corrected.dialogue.plan.tasks[2].commandId, null);
  assert.equal(f.commandCenter.approvals().length, 0);
  assert.deepEqual(f.calls.updates, []);
});

test('a conversational correction changes a matching draft task rather than executing', async (t) => {
  const f = await setup(t);
  const plan = planOf(await f.send('اعرض مبيعات الأسبوع ثم اعرض طلبات اليوم'));
  const changed = await f.send('لا، أقصد مبيعات الشهر');
  assert.equal(changed.status, 'planned');
  assert.equal(changed.dialogue.plan.revision, 2);
  assert.equal(changed.dialogue.plan.id, plan.id);
  assert.equal(changed.dialogue.plan.tasks[0].params.days, 30);
  assert.deepEqual(f.calls.sales, []);
  const display = await f.send('اعرض الخطة');
  assert.equal(display.status, 'planned');
  assert.equal(display.dialogue.plan.id, plan.id);
  assert.equal(display.dialogue.plan.revision, 2);
});

test('correcting an SMS number while awaiting body does not turn the correction into message text', async (t) => {
  const f = await setup(t);
  assertPending(await f.send('أرسل SMS إلى 0501234567'));
  const correction = await f.send('لا، أقصد الرقم 0509999999');
  assertPending(correction);
  assert.equal(correction.dialogue.pending.action.params.to, '0509999999');
  assert.equal(correction.dialogue.pending.action.params.text, undefined);
  const pending = await f.send('النص: مرحبا');
  assert.equal(pending.status, 'awaiting_approval');
  assert.equal(pending.result.params.to, '0509999999');
});

test('history refreshes a direct command after external approval without running anything', async (t) => {
  const f = await setup(t);
  const pending = await f.send('عدل سعر المنتج 12 إلى 50');
  await f.commandCenter.approve(pending.id, 2);
  const state = f.dialogue.getHistory(1);
  assert.equal(state.lastAction.status, 'completed');
  assert.equal(state.lastAction.state, 'completed_verified');
  assert.equal(state.lastAction.result.data.product.unitPrice, 50);
  assert.equal(f.calls.updates.length, 1);
});

test('existing phone app/status and customer read capabilities remain available', async (t) => {
  const f = await setup(t);
  const status = await f.send('اعرض حالة الهاتف');
  assert.equal(status.status, 'queued');
  assert.notEqual(status.state, 'completed_verified');
  const app = await f.send('افتح واتساب على الهاتف', { sessionId: 'app' });
  assert.equal(app.status, 'queued');
  assert.equal(app.result.capability, 'device.open_app');
  const at = new Date().toISOString();
  f.db.run('INSERT INTO customers (name, phone, created_at, updated_at) VALUES (?,?,?,?)', ['أحمد', '0500000000', at, at]);
  const customerId = f.db.lastId();
  const detail = await f.send(`تفاصيل العميل ${customerId}`, { sessionId: 'customer' });
  assert.equal(detail.state, 'completed_verified');
  assert.equal(detail.result.data.customer.id, customerId);
  const search = await f.send('ابحث عن عميل أحمد', { sessionId: 'search-customer' });
  assert.equal(search.state, 'completed_verified');
  assert.equal(search.result.data.items[0].id, customerId);
});

test('an unavailable Android executor is clarified, not placed into an executable plan', async (t) => {
  const f = await setup(t);
  f.db.run("UPDATE android_devices SET approval_status='pending'");
  const response = await f.send('اعرض حالة الهاتف ثم اعرض طلبات اليوم');
  assertPending(response);
  assert.equal(response.dialogue.plan, null);
  assert.equal(f.capabilities.listCommands().items.length, 0);
});

test('natural addition edits a plan and cannot accidentally create scheduled automation', async (t) => {
  const f = await setup(t);
  const plan = planOf(await f.send('اعرض مبيعات الأسبوع ثم اعرض طلبات اليوم'));
  const added = await f.send('أضف مهمة اعرض تفاصيل المنتج 12');
  assert.equal(added.status, 'planned');
  assert.equal(added.dialogue.plan.id, plan.id);
  assert.equal(added.dialogue.plan.tasks.length, 3);
  assert.equal(added.dialogue.plan.tasks[2].capability, 'store.products.get');
  assert.equal(f.automation.list().length, 0);
});

test('SMS body is literal, preserves Arabic digits and never starts a scheduled campaign task', async (t) => {
  const f = await setup(t);
  const response = await f.send('أرسل SMS إلى 0501234567 النص: حملة جديدة كل يوم الساعة ٣');
  assert.equal(response.status, 'awaiting_approval');
  assert.equal(response.result.params.text, 'حملة جديدة كل يوم الساعة ٣');
  assert.equal(f.automation.list().length, 0);
  assert.equal(f.capabilities.listCommands().items.length, 0);
});

test('acceptance: direct order-count question reads the real store orders capability', async (t) => {
  const f = await setup(t);
  const response = await f.send('كم طلبًا لدينا اليوم؟');
  assert.equal(response.state, 'completed_verified');
  assert.equal(response.result.capability, 'store.orders.today');
  assert.equal(response.result.data.orders[0].id, 7);
  assert.deepEqual(response.result.data.source, 'test-store');
});

test('acceptance: sales goal starts clarification, reads real facts, then drafts a task plan', async (t) => {
  const f = await setup(t);
  const first = await f.send('أريد زيادة المبيعات');
  assertPending(first);
  assert.match(first.reply, /120/);
  assert.deepEqual(f.calls.sales, [7]);
  const next = await f.send('الأسبوع');
  const plan = planOf(next);
  assert.equal(next.status, 'planned');
  assert.deepEqual(plan.tasks.map((item) => item.capability), ['store.sales.summary', 'store.products.low_stock']);
  assert.equal(plan.tasks[0].params.days, 7);
});

test('acceptance: incomplete customer message asks for channel, recipient and body without executing', async (t) => {
  const f = await setup(t);
  const response = await f.send('أرسل رسالة إلى العميل');
  assertPending(response);
  assert.match(response.reply, /القناة/);
  assert.match(response.reply, /المستلم/);
  assert.match(response.reply, /نص الرسالة/);
  assert.equal(f.capabilities.listCommands().items.length, 0);
});

test('acceptance: connected-devices request reads all registered device statuses without device selection', async (t) => {
  const f = await setup(t);
  const response = await f.send('افحص الأجهزة المتصلة');
  assert.equal(response.state, 'completed_verified');
  assert.equal(response.result.capability, 'device.status.all');
  assert.equal(response.result.data.total, 1);
  assert.equal(response.result.data.devices[0].name, 'هاتف الاختبار');
  assert.equal(response.result.data.devices[0].connected, true);
});

test('acceptance: a non-destructive task plan executes and records verified results', async (t) => {
  const f = await setup(t);
  const draft = planOf(await f.send('اعرض مبيعات الأسبوع ثم اعرض طلبات اليوم'));
  assert.equal(draft.tasks[0].status, 'planned');
  const completed = await f.send('نفذ الخطة');
  assert.equal(completed.state, 'completed_verified');
  assert.equal(completed.dialogue.plan.status, 'completed_verified');
  assert.ok(completed.dialogue.plan.tasks.every((item) => item.status === 'completed_verified'));
  assert.equal(f.calls.sales.length, 1);
});

test('generic customer message collects channel, recipient and text before approval', async (t) => {
  const f = await setup(t);
  const first = await f.send('أرسل رسالة إلى العميل', { sessionId: 'message-flow' });
  assertPending(first);
  const channel = await f.send('SMS', { sessionId: 'message-flow' });
  assertPending(channel);
  assert.match(channel.reply, /رقم الهاتف/);
  const recipient = await f.send('0501234567', { sessionId: 'message-flow' });
  assertPending(recipient);
  assert.match(recipient.reply, /نص الرسالة/);
  const pending = await f.send('النص: مرحبًا بك', { sessionId: 'message-flow' });
  assert.equal(pending.status, 'awaiting_approval');
  assert.equal(pending.result.params.to, '0501234567');
  assert.equal(pending.result.params.text, 'مرحبًا بك');
  assert.equal(f.capabilities.listCommands().items.length, 0);
});

test('generic customer message supports WhatsApp conversation IDs and previews without provider execution', async (t) => {
  let sends = 0;
  const f = await setup(t, {
    channels: {
      getChannel: (id) => ({ id, type: 'whatsapp', status: 'active' }),
      sendText: async () => { sends += 1; return { sent: true, provider: 'test-whatsapp', messageId: 'not-used' }; }
    }
  });
  const now = new Date().toISOString();
  f.db.run('INSERT INTO channels (name, type, status, created_at) VALUES (?,?,?,?)', ['WhatsApp اختبار', 'whatsapp', 'active', now]);
  const channelId = f.db.lastId();
  f.db.run('INSERT INTO customers (name, phone, channel_id, created_at, updated_at) VALUES (?,?,?,?,?)', ['عميل واتساب', '966500000001', channelId, now, now]);
  const customerId = f.db.lastId();
  f.db.run('INSERT INTO conversations (customer_id, channel_id, status, last_message_at, created_at) VALUES (?,?,?,?,?)', [customerId, channelId, 'open', now, now]);
  const conversationId = f.db.lastId();

  const sessionId = 'whatsapp-message-flow';
  assertPending(await f.send('أرسل رسالة إلى العميل', { sessionId }));
  assertPending(await f.send('واتساب', { sessionId }));
  const recipient = await f.send(`المحادثة ${conversationId}`, { sessionId });
  assertPending(recipient);
  assert.match(recipient.reply, /نص الرسالة/);
  const pending = await f.send('النص: عرض خاص', { sessionId });
  assert.equal(pending.status, 'awaiting_approval');
  assert.equal(pending.result.capability, 'messaging.send_whatsapp');
  assert.equal(pending.result.params.conversationId, conversationId);
  assert.equal(pending.result.params.text, 'عرض خاص');
  assert.equal(sends, 0);
  assert.equal(f.capabilities.listCommands().items.length, 0);
});

test('device status reports presence freshness when a heartbeat exists', async (t) => {
  const f = await setup(t);
  f.db.run('UPDATE android_devices SET last_seen_at = ? WHERE id = ?', [new Date().toISOString(), f.deviceId]);
  const response = await f.send('افحص الأجهزة المتصلة');
  assert.equal(response.state, 'completed_verified');
  assert.equal(response.result.data.devices[0].presence, 'fresh');
});

function addSecondPhone(f) {
  const at = new Date().toISOString();
  f.db.run('INSERT INTO android_devices (device_uuid, device_name, status, approval_status, command_secret, registered_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
    ['second-dialogue-phone', 'هاتف ثان', 'active', 'approved', security.encryptSecret(security.newToken(), Buffer.alloc(32, 23)), at, at, at]);
  return f.db.lastId();
}

test('device selection clarification retains a direct phone action and rejects unavailable choices', async (t) => {
  const f = await setup(t);
  const secondId = addSecondPhone(f);
  const first = await f.send('افتح واتساب على الهاتف');
  assertPending(first);
  assert.equal(first.dialogue.pending.field, 'deviceId');
  assert.match(first.reply, /هاتف الاختبار/);
  assert.match(first.reply, /هاتف ثان/);
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM ai_commands').n, 0);
  const invalid = await f.send('الجهاز 999');
  assertPending(invalid);
  assert.equal(invalid.dialogue.pending.action.capability, 'device.open_app');
  const selected = await f.send(`الجهاز ${secondId}`);
  assert.equal(selected.status, 'queued');
  assert.equal(f.capabilities.listCommands().items[0].deviceId, secondId);
  assert.equal(f.capabilities.listCommands().items.length, 1);
});

test('device selection clarification preserves SMS fields and requires approval after service recreation', async (t) => {
  const f = await setup(t);
  const secondId = addSecondPhone(f);
  const first = await f.send('أرسل SMS إلى 0501234567 النص: أهلا', { sessionId: 'phone-choice' });
  assertPending(first);
  assert.equal(first.dialogue.pending.field, 'deviceId');
  assert.equal(f.commandCenter.approvals().length, 0);
  const restored = createAdminDialogue({ ...f.options, dialogueStore: createDialogueStore({ db: f.db }) });
  const selected = await restored.send({ text: String(secondId), employeeId: 1, sessionId: 'phone-choice' });
  assert.equal(selected.status, 'awaiting_approval');
  assert.equal(selected.result.deviceId, secondId);
  assert.equal(selected.result.params.to, '0501234567');
  assert.equal(selected.result.params.text, 'أهلا');
  assert.equal(f.capabilities.listCommands().items.length, 0);
});

test('device selection clarification keeps compound tasks as a draft until explicitly executed', async (t) => {
  const f = await setup(t);
  const secondId = addSecondPhone(f);
  const first = await f.send('افتح واتساب على الهاتف ثم اعرض طلبات اليوم');
  assertPending(first);
  assert.equal(first.dialogue.plan, null);
  const selected = await f.send(`الهاتف ${secondId}`);
  const plan = planOf(selected);
  assert.equal(plan.tasks.length, 2);
  assert.equal(plan.tasks[0].deviceId, secondId);
  assert.equal(plan.tasks[1].capability, 'store.orders.today');
  assert.equal(f.capabilities.listCommands().items.length, 0);
});

test('sensitive direct product changes preserve validated inactive status through approval', async (t) => {
  const f = await setup(t);
  const pending = await f.send('غير المنتج 12 إلى غير نشط');
  assert.equal(pending.status, 'awaiting_approval');
  assert.equal(pending.result.params.status, 'inactive');
  assert.deepEqual(f.calls.updates, []);
  await f.commandCenter.approve(pending.id, 2);
  assert.equal(f.calls.updates.length, 1);
  assert.equal(f.calls.updates[0].status, 'inactive');
  const legacy = await f.commandCenter.submit({ text: 'غير المنتج 12 إلى غير نشط', employeeId: 1 });
  assert.equal(legacy.status, 'awaiting_approval');
  assert.equal(legacy.result.params.status, 'inactive');
});

test('sensitive direct product changes preserve a value equal to the product id', async (t) => {
  const f = await setup(t);
  const pending = await f.send('عدل سعر المنتج 12 إلى 12');
  assert.equal(pending.status, 'awaiting_approval');
  assert.equal(pending.result.params.id, 12);
  assert.equal(pending.result.params.unitPrice, 12);
  assert.deepEqual(f.calls.updates, []);
  await f.commandCenter.approve(pending.id, 2);
  assert.equal(f.calls.updates[0].unitPrice, 12);
});

test('repeated read questions refetch current store facts instead of reusing completed results', async (t) => {
  let orderId = 7;
  let reads = 0;
  const f = await setup(t, { listOrders: async () => { reads += 1; return { orders: [{ id: orderId }], source: 'test-store' }; } });
  const first = await f.send('اعرض طلبات اليوم');
  orderId = 8;
  const second = await f.send('اعرض طلبات اليوم');
  assert.notEqual(second.id, first.id);
  assert.equal(second.state, 'completed_verified');
  assert.equal(second.result.data.orders[0].id, 8);
  assert.equal(reads, 2);
});

test('repeated read questions refresh legacy monitoring commands but confirmation does not execute again', async (t) => {
  let checks = 0;
  const f = await setup(t, { health: async () => { checks += 1; return { ok: true, laravel: 'test' }; } });
  const first = await f.send('افحص اتصال المتجر');
  const second = await f.send('افحص اتصال المتجر');
  assert.notEqual(second.id, first.id);
  assert.equal(checks, 2);
  const confirmation = await f.send('موافق');
  assert.equal(confirmation.id, second.id);
  assert.equal(checks, 2);
});

test('expired phone command terminates its administrative plan without replay or dependent execution', async (t) => {
  const f = await setup(t);
  const draft = planOf(await f.send('اعرض حالة الهاتف ثم اعرض المنتجات منخفضة المخزون'));
  const queued = await f.dialogue.executePlan({ employeeId: 1, planId: draft.id });
  const commandId = queued.dialogue.plan.tasks[0].commandId;
  const phoneCommand = f.capabilities.listCommands().items[0];
  f.db.run('UPDATE android_commands SET expires_at = ? WHERE id = ?', ['2000-01-01T00:00:00.000Z', phoneCommand.id]);
  assert.equal(f.capabilities.pullForDevice(f.deviceId).items.length, 0);
  assert.equal(f.commandCenter.get(commandId).status, 'failed');
  const stopped = await f.dialogue.executePlan({ employeeId: 1, planId: draft.id });
  assert.equal(stopped.status, 'failed');
  assert.equal(stopped.dialogue.plan.tasks[0].status, 'failed');
  assert.equal(stopped.dialogue.plan.tasks[1].commandId, null);
  assert.deepEqual(f.calls.lowStock, []);
  const late = f.capabilities.reportResult(f.deviceId, phoneCommand.id, { status: 'succeeded', result: { ok: true, data: { battery: { level: 80 } } } });
  assert.equal(late.duplicate, true);
  assert.equal(f.commandCenter.get(commandId).status, 'failed');
  assert.equal(f.capabilities.listCommands().items.length, 1);
  const audit = f.db.all("SELECT meta FROM logs WHERE source = 'android_command' AND message LIKE '%صلاحية%'");
  assert.equal(audit.length, 1);
});

test('expired phone command is detected when reading admin history without a phone poll', async (t) => {
  const f = await setup(t);
  const queued = await f.send('اعرض حالة الهاتف');
  const phoneCommand = f.capabilities.listCommands().items[0];
  f.db.run('UPDATE android_commands SET expires_at = ? WHERE id = ?', ['2000-01-01T00:00:00.000Z', phoneCommand.id]);
  const state = f.dialogue.getHistory(1);
  assert.equal(state.lastAction.commandId, queued.id);
  assert.equal(state.lastAction.status, 'failed');
  assert.match(state.lastAction.result.message, /صلاحية/);
});

test('scheduled task clarification collects action and schedule before creating a native task', async (t) => {
  const f = await setup(t);
  const first = await f.send('أنشئ مهمة', { sessionId: 'task-draft' });
  assertPending(first);
  assert.equal(f.automation.list().length, 0);
  assert.equal(first.dialogue.pending.kind, 'scheduled_task');
  const action = await f.send('لمراجعة الطلبات', { sessionId: 'task-draft' });
  assertPending(action);
  assert.match(action.reply, /موعد|متى/);
  assert.equal(f.automation.list().length, 0);
  const restored = createAdminDialogue({ ...f.options, dialogueStore: createDialogueStore({ db: f.db }) });
  const created = await restored.send({ text: 'كل يوم الساعة ١٤', employeeId: 1, sessionId: 'task-draft' });
  assert.equal(created.state, 'completed_verified');
  const task = f.automation.list()[0];
  assert.equal(task.commandText, 'اعرض طلبات اليوم');
  assert.equal(task.scheduleKind, 'daily');
  assert.equal(task.timeOfDay, '14:00');
  assert.deepEqual(f.calls.sales, []);
});

test('scheduled task clarification keeps unsupported actions and preview from creating tasks', async (t) => {
  const f = await setup(t);
  assertPending(await f.send('أنشئ مهمة لعمل شيء مجهول كل يوم'));
  assert.equal(f.automation.list().length, 0);
  const preview = await f.send('أنشئ مهمة لمراجعة الطلبات كل يوم', { execute: false, sessionId: 'preview-task' });
  assert.equal(preview.status, 'planned');
  assert.equal(f.automation.list().length, 0);
  assert.equal(f.commandCenter.approvals().length, 0);
});

test('scheduled task clarification replaces an unknown action while retaining its schedule', async (t) => {
  const f = await setup(t);
  assertPending(await f.send('أنشئ مهمة لعمل شيء مجهول كل يوم الساعة ١٤:٣٥'));
  const created = await f.send('لمراجعة الطلبات');
  assert.equal(created.state, 'completed_verified');
  assert.equal(f.automation.list()[0].timeOfDay, '14:35');
  assert.equal(f.automation.list()[0].commandText, 'اعرض طلبات اليوم');
});

test('admin dialogue creates a durable Scheduler task when Scheduler is available', async (t) => {
  const f = await setup(t, { scheduler: true });
  const created = await f.send('أنشئ مهمة لمراجعة الطلبات كل يوم الساعة ١٤');
  assert.equal(created.state, 'completed_verified');
  const tasks = f.scheduler.list();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].jobType, 'admin.command');
  assert.equal(tasks[0].scheduleKind, 'daily');
  assert.equal(tasks[0].timeOfDay, '14:00');
  assert.equal(f.automation.list().length, 0);
});

test('goal with an explicit period reads the requested facts and drafts without asking again', async (t) => {
  const f = await setup(t);
  const response = await f.send('أريد زيادة مبيعات المتجر خلال الشهر');
  const plan = planOf(response);
  assert.equal(response.status, 'planned');
  assert.equal(response.dialogue.pending, null);
  assert.equal(plan.tasks[0].params.days, 30);
  assert.deepEqual(f.calls.sales, [30]);
  assert.deepEqual(f.calls.lowStock, []);
  assert.equal(response.dialogue.slots.baseline.status, 'completed');
  assert.equal(f.commandCenter.approvals().length, 0);
});

test('goal with an explicit period in preview drafts without reading or executing', async (t) => {
  const f = await setup(t);
  const response = await f.send('أريد زيادة مبيعات المتجر خلال الشهر', { execute: false });
  assert.equal(planOf(response).tasks[0].params.days, 30);
  assert.deepEqual(f.calls.sales, []);
  assert.deepEqual(f.calls.lowStock, []);
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM ai_commands').n, 0);
});

test('order status clarification persists and never creates an approval with a missing status', async (t) => {
  const updates = [];
  const f = await setup(t, { updateOrderStatus: async (params) => { updates.push(params); return { updated: true, status: params.status }; } });
  const first = await f.send('غير حالة الطلب ٧', { sessionId: 'order-status' });
  assertPending(first);
  assert.equal(first.dialogue.pending.field, 'status');
  assert.equal(f.commandCenter.approvals().length, 0);
  assertPending(await f.send('حالة مجهولة', { sessionId: 'order-status' }));
  const restored = createAdminDialogue({ ...f.options, dialogueStore: createDialogueStore({ db: f.db }) });
  const pending = await restored.send({ text: 'مكتمل', employeeId: 1, sessionId: 'order-status' });
  assert.equal(pending.status, 'awaiting_approval');
  assert.deepEqual(pending.result.params, { orderId: 7, status: 'completed' });
  assert.deepEqual(updates, []);
  const result = await f.commandCenter.approve(pending.id, 2);
  assert.equal(result.state, 'completed_verified');
  assert.deepEqual(updates, [{ orderId: 7, status: 'completed' }]);
});

test('order status clarification keeps dependent plan tasks and capability validation rejects missing status', async (t) => {
  const f = await setup(t);
  assert.throws(() => f.capabilities.plan('store.orders.update_status', { orderId: 7 }), /status/);
  assertPending(await f.send('غير حالة الطلب 7 ثم اعرض طلبات اليوم'));
  const plan = planOf(await f.send('قيد المعالجة'));
  assert.equal(plan.tasks[0].params.status, 'processing');
  assert.equal(plan.tasks[1].capability, 'store.orders.today');
  assert.deepEqual(plan.tasks[1].dependsOn, [plan.tasks[0].id]);
  assert.equal(f.commandCenter.approvals().length, 0);
});
