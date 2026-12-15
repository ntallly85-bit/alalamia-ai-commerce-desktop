'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('../src/backend/db');
const security = require('../src/backend/security');
const { createLogService } = require('../src/backend/services/logs');
const { createCapabilitiesService } = require('../src/backend/services/capabilities');
const { createCommandCenter } = require('../src/backend/services/command-center');

const key = Buffer.alloc(32, 7);

async function setup({ store = {}, messaging = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-cap-'));
  const db = await new Database(dir).init();
  const logs = createLogService({ db });
  const events = { emit: () => {} };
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
    admin: { getAiPersona: () => ({}), getActiveAiPrompt: () => '', saveAiPrompt: () => {}, saveAiPersona: () => {} },
    messaging,
    store,
    capabilities
  });
  return { db, logs, events, secret, device, capabilities, commandCenter };
}

function verifySignature(secret, item) {
  const canonical = ['ALAMIA-CMD1', item.id, String(item.deviceId), item.capability, item.paramsHash, item.expiresAt, item.nonce].join('\n');
  return crypto.createHmac('sha256', secret).update(canonical).digest('hex');
}

test('capability registry exposes validated Android and desktop capabilities', async () => {
  const { db, capabilities } = await setup();
  const items = capabilities.list();
  assert.ok(items.some((item) => item.id === 'device.status'));
  assert.ok(items.some((item) => item.id === 'device.send_sms' && item.approval === true && item.risk === 'high'));
  assert.throws(() => capabilities.plan('device.send_sms', { to: 'abc', text: 'x' }, 1), /رقم الهاتف/);
  db.close();
});

test('approved Android command is queued, signed, delivered and completed idempotently', async () => {
  const { db, secret, device, capabilities, commandCenter } = await setup();
  const planned = await commandCenter.submitCapability({ capability: 'device.status', params: {}, deviceId: device.id, employeeId: 1 });
  assert.equal(planned.status, 'queued');
  assert.ok(planned.result.commandId);

  const pulled = capabilities.pullForDevice(device.id);
  assert.equal(pulled.items.length, 1);
  const item = pulled.items[0];
  assert.equal(item.deviceId, device.id);
  assert.equal(item.signature, verifySignature(secret, item));
  assert.equal(item.capability, 'device.status');

  capabilities.acknowledge(device.id, item.id);
  const result = capabilities.reportResult(device.id, item.id, {
    status: 'succeeded',
    result: { ok: true, data: { model: 'Pixel', battery: { level: 80, charging: true }, network: { type: 'wifi' }, storage: { freeMb: 1024 } } }
  });
  assert.equal(result.accepted, true);
  assert.equal(result.duplicate, false);

  const command = db.get('SELECT * FROM android_commands WHERE id = ?', [item.id]);
  assert.equal(command.status, 'succeeded');
  const ai = db.get('SELECT * FROM ai_commands WHERE id = ?', [command.ai_command_id]);
  assert.equal(ai.status, 'completed');

  const duplicate = capabilities.reportResult(device.id, item.id, { status: 'succeeded', result: { ok: true } });
  assert.equal(duplicate.duplicate, true);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM android_commands').n, 1);
  db.close();
});

test('SMS command stays awaiting approval and is only queued after approval', async () => {
  const { db, device, capabilities, commandCenter } = await setup();
  const pending = await commandCenter.submitCapability({
    capability: 'device.send_sms',
    params: { to: '+966500000000', text: 'رسالة اختبار' },
    deviceId: device.id,
    employeeId: 1
  });
  assert.equal(pending.status, 'awaiting_approval');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM android_commands').n, 0);

  const approved = await commandCenter.approve(pending.id, 1);
  assert.equal(approved.status, 'queued');
  const row = db.get('SELECT * FROM android_commands');
  assert.equal(row.capability, 'device.send_sms');
  assert.equal(JSON.parse(row.params).to, '+966500000000');

  const items = capabilities.pullForDevice(device.id).items;
  capabilities.reportResult(device.id, items[0].id, {
    status: 'succeeded',
    result: { ok: true, data: { dispatched: true, messageId: 'sms-1', delivery: 'dispatched' } }
  });
  assert.equal(db.get('SELECT status FROM android_commands').status, 'succeeded');
  db.close();
});

test('a command is scoped to its own device and cannot be read or completed by another', async () => {
  const { db, device, capabilities } = await setup();
  db.run(
    `INSERT INTO android_devices (device_uuid, device_name, status, approval_status, command_secret, registered_at, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?)`,
    ['device-2', 'هاتف آخر', 'active', 'approved', security.encryptSecret('other-secret', key), new Date().toISOString(), new Date().toISOString(), new Date().toISOString()]
  );
  const other = db.get("SELECT * FROM android_devices WHERE device_uuid = 'device-2'");
  await capabilities.dispatch({ capability: 'device.status', params: {}, deviceId: device.id });
  assert.equal(capabilities.pullForDevice(other.id).items.length, 0);
  const item = capabilities.pullForDevice(device.id).items[0];
  assert.throws(() => capabilities.acknowledge(other.id, item.id), /غير موجود/);
  assert.throws(() => capabilities.reportResult(other.id, item.id, { status: 'succeeded', result: { ok: true, data: { battery: { level: 1 } } } }), /غير موجود/);
  db.close();
});

test('expired commands are never delivered to the phone', async () => {
  const { db, device, capabilities } = await setup();
  const dispatched = await capabilities.dispatch({ capability: 'device.status', params: {}, deviceId: device.id });
  db.run('UPDATE android_commands SET expires_at = ? WHERE id = ?', [new Date(Date.now() - 1000).toISOString(), dispatched.commandId]);
  assert.equal(capabilities.pullForDevice(device.id).items.length, 0);
  assert.equal(db.get('SELECT status FROM android_commands WHERE id = ?', [dispatched.commandId]).status, 'expired');
  db.close();
});

test('desktop low-stock capability uses real store data and reports coverage', async () => {
  const store = {
    lowStock: async ({ threshold }) => ({
      items: [{ id: 7, name: 'منتج قليل', stock: 2 }].filter((item) => item.stock <= threshold),
      total: 1,
      threshold,
      source: 'جسر المتجر',
      coverage: 'كامل (مصدر المخزون)'
    })
  };
  const { db, capabilities } = await setup({ store });
  const result = await capabilities.dispatch({ capability: 'store.products.low_stock', params: { threshold: 5 } });
  assert.equal(result.status, 'succeeded');
  assert.equal(result.result.items[0].name, 'منتج قليل');
  assert.match(result.result.source, /جسر المتجر/);
  db.close();
});

test('composite capability stops on a failed step and reports partial completion', async () => {
  const store = { lowStock: async () => { throw new Error('الجسر غير متاح'); } };
  const { db, capabilities } = await setup({ store });
  const result = await capabilities.dispatch({ capability: 'composite.low_stock_report', params: { threshold: 3 } });
  assert.equal(result.status, 'failed');
  assert.equal(result.result.partial, true);
  assert.equal(result.result.steps[0].ok, false);
  db.close();
});

test('natural language maps to the real device and store capabilities', async () => {
  const store = {
    lowStock: async ({ threshold }) => ({ items: [{ id: 9, name: 'منتج نادر', stock: 1 }], total: 1, threshold, source: 'جسر المتجر', coverage: 'كامل' })
  };
  const { db, device, capabilities, commandCenter } = await setup({ store });

  const status = await commandCenter.submit({ text: 'اعرض حالة الهاتف المتصل', employeeId: 1 });
  assert.equal(status.intent, 'capability:device.status');
  assert.equal(status.status, 'queued');
  assert.equal(capabilities.pullForDevice(device.id).items[0].capability, 'device.status');

  const open = await commandCenter.submit({ text: 'افتح تطبيق واتساب على الهاتف', employeeId: 1 });
  assert.equal(open.intent, 'capability:device.open_app');
  const openCommand = db.get("SELECT * FROM android_commands WHERE capability = 'device.open_app' ORDER BY created_at DESC LIMIT 1");
  assert.equal(JSON.parse(openCommand.params).app, 'whatsapp');

  const sms = await commandCenter.submit({ text: 'أرسل رسالة SMS إلى 0500000000 النص: مرحبا بك', employeeId: 1 });
  assert.equal(sms.intent, 'capability:device.send_sms');
  assert.equal(sms.status, 'awaiting_approval');
  const smsRow = db.get("SELECT * FROM ai_commands WHERE id = ?", [sms.id]);
  assert.equal(JSON.parse(smsRow.plan).params.to, '0500000000');
  assert.equal(JSON.parse(smsRow.plan).params.text, 'مرحبا بك');
  assert.equal(db.get("SELECT COUNT(*) AS n FROM android_commands WHERE capability = 'device.send_sms'").n, 0);

  const approved = await commandCenter.approve(sms.id, 1);
  assert.equal(approved.status, 'queued');
  assert.equal(db.get("SELECT COUNT(*) AS n FROM android_commands WHERE capability = 'device.send_sms'").n, 1);

  const low = await commandCenter.submit({ text: 'ما المنتجات التي أوشكت على النفاد؟', employeeId: 1 });
  assert.equal(low.intent, 'capability:store.products.low_stock');
  assert.equal(low.status, 'completed');
  assert.equal(low.result.data.items[0].name, 'منتج نادر');
  db.close();
});

test('multiple devices require an explicit device id instead of guessing', async () => {
  const { db, commandCenter } = await setup();
  db.run(
    `INSERT INTO android_devices (device_uuid, device_name, status, approval_status, command_secret, registered_at, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?)`,
    ['device-2', 'هاتف ثان', 'active', 'approved', security.encryptSecret('secret-2', key), new Date().toISOString(), new Date().toISOString(), new Date().toISOString()]
  );
  const result = await commandCenter.submit({ text: 'اعرض حالة الهاتف', employeeId: 1 });
  assert.equal(result.status, 'needs_clarification');
  assert.match(result.result.message, /أكثر من جهاز/);
  db.close();
});
