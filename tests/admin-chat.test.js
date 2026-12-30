'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('../src/backend/db');
const security = require('../src/backend/security');
const { createLogService } = require('../src/backend/services/logs');
const { createMessagingService } = require('../src/backend/services/messaging');
const { createCapabilitiesService } = require('../src/backend/services/capabilities');
const { createCommandCenter } = require('../src/backend/services/command-center');
const { createAutomationCenter } = require('../src/backend/services/automation-center');

const key = Buffer.alloc(32, 7);

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-admin-chat-'));
  const db = await new Database(dir).init();
  db.run(
    'INSERT INTO employees (name, username, password_hash, role, status, created_at) VALUES (?,?,?,?,?,?)',
    ['Approver', 'approver', security.hashPassword('ApproverTestPass1!'), 'admin', 'active', new Date().toISOString()]
  );
  const approverId = db.lastId();
  const logs = createLogService({ db });
  const events = { emit: () => {} };
  const messaging = createMessagingService({ db, logs, events, channels: {}, sync: null });
  const store = {
    listOrders: async () => ({ orders: [{ id: 7, status: 'processing', amount: 50 }], total: 1, days: 1, source: 'test' }),
    salesSummary: async () => ({ daily: [{ day: '2026-12-15', orders: 1, revenue: 50 }], totals: { orders: 1, revenue: 50 }, currency: 'USD', source: 'test' }),
    lowStock: async () => ({ items: [{ id: 3, name: 'منتج', stock: 1 }], total: 1, source: 'test' }),
    searchProducts: async () => ({ products: [{ id: 1, name: 'هاتف', price: 100 }], total: 1 }),
    getProduct: async () => ({ product: { id: 1, name: 'هاتف', price: 100 } }),
    updateProduct: async (params) => ({ updated: true, product: { id: params.id, ...params }, changed: Object.keys(params) }),
    archiveProduct: async (id) => ({ archived: true, id, product: { id } }),
    updateOrderStatus: async ({ orderId, status }) => ({ updated: true, order_id: orderId, status }),
    getOrderStatus: async ({ orderId }) => ({ order: { id: orderId, status: 'processing' }, status: 'processing' }),
    health: async () => ({ ok: true })
  };
  const secret = security.newToken();
  db.run(
    `INSERT INTO android_devices (device_uuid, device_name, status, approval_status, command_secret, registered_at, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?)`,
    ['device-1', 'هاتف الاختبار', 'active', 'approved', security.encryptSecret(secret, key), new Date().toISOString(), new Date().toISOString(), new Date().toISOString()]
  );
  const device = db.get("SELECT * FROM android_devices WHERE device_uuid = 'device-1'");
  const capabilities = createCapabilitiesService({ db, key, logs, events, store, messaging, channels: {} });
  const commandCenter = createCommandCenter({
    db,
    logs,
    admin: { getAiPersona: () => ({}), getActiveAiPrompt: () => '', saveAiPrompt: () => {}, saveAiPersona: () => {}, listAiProviders: () => [], reportSummary: () => ({ daily: [] }) },
    messaging,
    store,
    capabilities
  });
  const automation = createAutomationCenter({ db, logs, commandCenter });
  commandCenter.attachAutomation(automation);
  return { db, logs, messaging, device, capabilities, commandCenter, automation, approverId };
}

test('admin chat creates, pauses, resumes and lists real tasks', async () => {
  const { db, commandCenter, automation } = await setup();
  const created = await commandCenter.submit({ text: 'أنشئ مهمة لمراجعة الطلبات كل يوم', employeeId: 1 });
  assert.equal(created.status, 'completed');
  assert.equal(created.state, 'completed_verified');
  assert.ok(created.result.data.task.id);
  assert.equal(created.result.data.task.scheduleKind, 'daily');
  assert.equal(created.result.data.task.status, 'active');

  const paused = await commandCenter.submit({ text: 'أوقف المهمة السابقة', employeeId: 1 });
  assert.equal(paused.status, 'completed');
  assert.equal(automation.get(created.result.data.task.id).status, 'paused');

  const resumed = await commandCenter.submit({ text: 'استأنف المهمة السابقة', employeeId: 1 });
  assert.equal(resumed.status, 'completed');
  assert.equal(automation.get(created.result.data.task.id).status, 'active');

  const listed = await commandCenter.submit({ text: 'اعرض المهام', employeeId: 1 });
  assert.equal(listed.status, 'completed');
  assert.ok(listed.result.summary.includes('مراجعة الطلبات'));
  db.close();
});

test('sensitive SMS command exposes an approval card and cannot run before approval', async () => {
  const { db, commandCenter, capabilities, device, approverId } = await setup();
  const pending = await commandCenter.submitCapability({
    capability: 'device.send_sms',
    params: { to: '0501234567', text: 'مرحبًا من الاختبار' },
    deviceId: device.id,
    employeeId: 1
  });
  assert.equal(pending.status, 'awaiting_approval');
  assert.equal(pending.state, 'awaiting_approval');
  assert.equal(pending.result.recipient, '0501234567');
  assert.equal(pending.result.messageText, 'مرحبًا من الاختبار');
  assert.equal(pending.result.risk, 'high');
  assert.equal(capabilities.listCommands({ deviceId: device.id }).items.length, 0);

  const approved = await commandCenter.approve(pending.id, approverId);
  assert.equal(approved.status, 'queued');
  assert.equal(approved.state, 'approved');
  assert.equal(capabilities.listCommands({ deviceId: device.id }).items.length, 1);
  db.close();
});

test('customer simulator is isolated, resettable and keeps its own context', async () => {
  const { db, messaging } = await setup();
  const first = messaging.createSimulatorConversation({ name: 'عميل المحاكي' });
  const second = messaging.createSimulatorConversation({ name: 'عميل آخر' });
  assert.notEqual(first.id, second.id);
  assert.ok(messaging.isSimulatorConversation(first));
  assert.ok(messaging.isSimulatorConversation(second));

  messaging.addMessage(first.id, 'user', 'هل عندكم عسل؟');
  messaging.addMessage(first.id, 'assistant', 'نعم، لدينا عسل.');
  assert.equal(messaging.simulatorConversation(first.id).messages.length, 2);
  assert.equal(messaging.simulatorConversation(second.id).messages.length, 0);

  messaging.resetSimulatorConversation(first.id);
  const reset = messaging.simulatorConversation(first.id);
  assert.equal(reset.messages.length, 1);
  assert.equal(reset.messages[0].role, 'system');
  db.close();
});

test('product, order and customer changes are approval-gated with parsed details', async () => {
  const { db, commandCenter, capabilities, device } = await setup();
  const product = await commandCenter.submit({ text: 'عدل سعر المنتج 12 إلى 500', employeeId: 1 });
  assert.equal(product.state, 'awaiting_approval');
  assert.equal(product.result.capability, 'store.products.update');
  assert.equal(product.result.params.id, 12);
  assert.equal(product.result.params.unitPrice, 500);
  const executed = await commandCenter.approve(product.id, 2);
  assert.equal(executed.state, 'completed_verified');
  assert.equal(executed.result.data.product.unitPrice, 500);

  const whatsapp = await commandCenter.submit({ text: 'أرسل واتساب إلى المحادثة 5 النص: مرحبًا' , employeeId: 1 });
  assert.equal(whatsapp.state, 'awaiting_approval');
  assert.equal(whatsapp.result.params.conversationId, 5);
  assert.equal(whatsapp.result.params.text, 'مرحبًا');

  const order = await commandCenter.submit({ text: 'غير حالة الطلب 44 إلى مكتمل', employeeId: 1 });
  assert.equal(order.state, 'awaiting_approval');
  assert.equal(order.result.params.orderId, 44);
  assert.equal(order.result.params.status, 'completed');

  const customer = messagingCustomer(db);
  const updated = await commandCenter.submit({ text: `عدل بيانات العميل ${customer.id} الاسم: أحمد`, employeeId: 1 });
  assert.equal(updated.state, 'awaiting_approval');
  assert.equal(updated.result.capability, 'crm.customers.update');
  assert.equal(updated.result.params.name, 'أحمد');

  assert.equal(capabilities.listCommands({ deviceId: device.id }).items.length, 0);
  db.close();
});

function messagingCustomer(db) {
  const now = new Date().toISOString();
  db.run('INSERT INTO customers (name, phone, created_at, updated_at) VALUES (?,?,?,?)', ['عميل', '0500000000', now, now]);
  return db.get('SELECT * FROM customers ORDER BY id DESC LIMIT 1');
}

test('admin chat reads product details and searches products directly', async () => {
  const { db, commandCenter } = await setup();
  const details = await commandCenter.submit({ text: 'اعرض تفاصيل المنتج 5', employeeId: 1 });
  assert.equal(details.state, 'completed_verified');
  assert.equal(details.result.data.product.id, 1);
  assert.equal(details.result.data.product.name, 'هاتف');

  const search = await commandCenter.submit({ text: 'ابحث عن منتج عسل', employeeId: 1 });
  assert.equal(search.state, 'completed_verified');
  assert.equal(search.result.data.products[0].name, 'هاتف');

  const order = await commandCenter.submit({ text: 'حالة الطلب 100466 هاتفي 0501234567', employeeId: 1 });
  assert.equal(order.state, 'completed_verified');
  assert.equal(order.result.data.order.id, 100466);
  db.close();
});

test('task engine runs read-only tasks and records history', async () => {
  const { db, automation } = await setup();
  const task = automation.save({ name: 'طلبات اليوم', commandText: 'اعرض طلبات اليوم', intervalMinutes: 60, enabled: true }, 1);
  const run = await automation.run(task.id, 1);
  assert.equal(run.status, 'completed');
  assert.equal(run.state, 'completed_verified');
  const history = automation.history(task.id);
  assert.equal(history.items[0].status, 'succeeded');
  assert.ok(history.items[0].commandId);
  db.close();
});

test('task preview does not create or pause native tasks', async () => {
  const { db, commandCenter, automation } = await setup();
  try {
    const preview = await commandCenter.submit({ text: 'أنشئ مهمة لمراجعة الطلبات كل يوم الساعة 14:35', employeeId: 1, execute: false });
    assert.equal(preview.status, 'planned');
    assert.equal(automation.list().length, 0);
    const created = await commandCenter.submit({ text: 'أنشئ مهمة لمراجعة الطلبات كل يوم الساعة 14:35', employeeId: 1 });
    assert.equal(created.result.data.task.timeOfDay, '14:35');
    const paused = await commandCenter.submit({ text: 'أوقف المهمة السابقة', employeeId: 1, execute: false });
    assert.equal(paused.status, 'planned');
    assert.equal(automation.get(created.result.data.task.id).status, 'active');
  } finally { db.close(); }
});
