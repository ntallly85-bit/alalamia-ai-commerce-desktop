'use strict';
process.env.ALALAMIA_DISABLE_AUTO_BOOT = '1'; // supervisor boot timer must not fire after test DB close

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { start } = require('../src/backend');

let app;
let base;
let token;

test.before(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-chat-http-'));
  process.env.ALALAMIA_ADMIN_PASSWORD = 'ChatHttpPass1!';
  app = await start({ dataDir, port: 0 });
  base = `http://127.0.0.1:${app.address.port}`;
  const login = await call('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'ChatHttpPass1!' } });
  token = login.json.data.token;
});

test.after(() => app?.stop());

async function call(route, { method = 'GET', body } = {}) {
  const response = await fetch(base + route, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const payload = await response.json().catch(() => ({}));
  return { status: response.status, json: payload };
}

test('customer chat simulator sends a message and receives a real assistant reply', async () => {
  const session = await call('/api/customer-chat/sessions', { method: 'POST', body: { name: 'عميل HTTP' } });
  assert.equal(session.status, 200);
  assert.ok(session.json.data.id);

  const sent = await call(`/api/customer-chat/sessions/${session.json.data.id}/messages`, {
    method: 'POST',
    body: { text: 'مرحبًا، هل عندكم منتجات؟' }
  });
  assert.equal(sent.status, 200);
  const messages = sent.json.data.messages;
  assert.ok(messages.some((message) => message.role === 'user' && message.content.includes('منتجات')));
  assert.ok(messages.some((message) => message.role === 'assistant' && message.content.length > 0));
});

test('admin chat creates tasks through natural language and exposes approval cards', async () => {
  const created = await call('/api/ai/chat', { method: 'POST', body: { text: 'أنشئ مهمة لمراجعة الطلبات كل يوم' } });
  assert.equal(created.status, 200);
  assert.equal(created.json.data.state, 'completed_verified');
  const task = created.json.data.result.data.task;
  assert.ok(task.id);
  assert.equal(task.scheduleKind, 'daily');

  const tasks = await call('/api/ai/tasks');
  assert.ok(tasks.json.data.items.some((item) => item.id === task.id));

  const paused = await call(`/api/ai/tasks/${task.id}/pause`, { method: 'POST' });
  assert.equal(paused.status, 200);
  assert.equal(paused.json.data.status, 'paused');

  const resumed = await call(`/api/ai/tasks/${task.id}/resume`, { method: 'POST' });
  assert.equal(resumed.json.data.status, 'active');

  const timestamp = new Date().toISOString();
  app.services.db.run(
    `INSERT INTO android_devices (device_uuid, device_name, status, approval_status, registered_at, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?)`,
    ['chat-http-device', 'هاتف الاختبار', 'active', 'approved', timestamp, timestamp, timestamp]
  );
  const device = app.services.db.get("SELECT * FROM android_devices WHERE device_uuid = 'chat-http-device'");
  app.services.capabilities.rotateCommandKey(device.id);

  const sms = await call('/api/ai/chat', { method: 'POST', body: { text: 'أرسل رسالة SMS إلى 0501234567 النص: مرحبًا' } });
  assert.equal(sms.status, 200);
  assert.equal(sms.json.data.state, 'awaiting_approval');
  assert.equal(sms.json.data.result.risk, 'high');
  assert.equal(sms.json.data.result.recipient, '0501234567');

  const cancelled = await call(`/api/ai/commands/${sms.json.data.id}/cancel`, { method: 'POST' });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.json.data.state, 'cancelled');
});
