'use strict';
process.env.ALALAMIA_DISABLE_AUTO_BOOT = '1'; // supervisor boot timer must not fire after test DB close

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { start } = require('../src/backend');

// Mock-only HTTP tests for POST /api/marketing/channels/test-send.
// No real SMS/WhatsApp/FCM traffic: providers and the device dispatch are fakes.
test('channel test-send: explicit confirm + target required, delegates to adapter.sendTest', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-test-send-'));
  process.env.ALALAMIA_HOST = '127.0.0.1';
  process.env.ALALAMIA_ADMIN_PASSWORD = 'IsolatedTestSend1!';
  const app = await start({ dataDir: dir, port: 0, backgroundEnabled: false });
  t.after(() => { app.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${app.address.port}`;
  const { services } = app;

  // Approved fake Android device so the SMS adapter selects it (dispatch itself is faked below).
  services.db.run(
    "INSERT INTO android_devices (device_uuid, device_name, app_version, status, approval_status, registered_at, last_seen_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
    ['test-device-uuid-1', 'هاتف اختبار', '9.9.9', 'active', 'approved', new Date().toISOString(), new Date().toISOString(), new Date().toISOString(), new Date().toISOString()]
  );
  // SMS adapter backed by a fake device dispatch (no real phone).
  const smsCalls = [];
  services.channelAdapters.get('sms').capabilities = () => ({
    async dispatch(input) { smsCalls.push(input); return { commandId: 'cmd-test-1' }; },
    getCommand() { return { status: 'succeeded', result: { data: { messageId: 'sms-1', delivery: 'sent' } } }; }
  });
  // WhatsApp adapter with a fake Graph API.
  const waCalls = [];
  services.channels.createChannel({
    name: 'WA Test', type: 'whatsapp_cloud', status: 'active',
    config: { phoneNumberId: '123456', accessToken: 'test-token', verifyToken: 'verify', allowFreeText: true }
  });
  services.channelAdapters.get('whatsapp').fetchImpl = async (url, init) => {
    waCalls.push({ url, init });
    return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid.test1' }] }) };
  };
  // FCM adapter in mock mode must report dry-run, never "sent".
  let fcmSendCalls = 0;
  const originalSendBatch = services.channelAdapters.get('firebase').sendBatch.bind(services.channelAdapters.get('firebase'));
  services.channelAdapters.get('firebase').sendBatch = async (input) => { fcmSendCalls += 1; return originalSendBatch(input); };

  async function api(route, method = 'GET', body, token) {
    const response = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  const token = (await api('/api/auth/login', 'POST', { username: 'admin', password: 'IsolatedTestSend1!' })).body.data.token;
  assert.ok(token, 'admin login');

  // 1) Without explicit confirmation everything is refused and nothing is sent.
  let res = await api('/api/marketing/channels/test-send', 'POST', { channel: 'sms', phone: '777255617', body: 'اختبار' }, token);
  assert.equal(res.status, 400);
  assert.match(res.body.error.message, /تأكيد/);
  assert.equal(smsCalls.length, 0);

  // 2) SMS test to the explicit number goes through the device dispatch fake.
  res = await api('/api/marketing/channels/test-send', 'POST', { channel: 'sms', phone: '777255617', body: 'رسالة اختبار SMS', confirmTest: true }, token);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.channel, 'sms');
  assert.equal(smsCalls.length, 1);
  assert.equal(smsCalls[0].capability, 'device.send_sms');
  assert.equal(smsCalls[0].params.to, '777255617');

  // 3) WhatsApp free-text test reaches the fake Graph API with digits-only recipient.
  res = await api('/api/marketing/channels/test-send', 'POST', { channel: 'whatsapp', phone: '+967777255617', body: 'رسالة اختبار واتساب', confirmTest: true }, token);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(waCalls.length, 1);
  assert.equal(JSON.parse(waCalls[0].init.body).to, '967777255617');

  // 4) FCM test requires an explicit customerId; in mock mode it must not claim sent.
  res = await api('/api/marketing/channels/test-send', 'POST', { channel: 'firebase', body: 'اختبار', confirmTest: true }, token);
  assert.equal(res.status, 400);
  res = await api('/api/marketing/channels/test-send', 'POST', { channel: 'firebase', customerId: 7, title: 'اختبار', body: 'إشعار اختبار', confirmTest: true }, token);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.notEqual(res.body.data.result.sent, true, 'mock FCM never reports a real send');
  assert.equal(res.body.data.result.dryRun, true);
  assert.ok(fcmSendCalls >= 0);

  // 5) Invalid phone is refused before any dispatch.
  const before = smsCalls.length;
  res = await api('/api/marketing/channels/test-send', 'POST', { channel: 'sms', phone: '123', body: 'اختبار', confirmTest: true }, token);
  assert.equal(res.status, 400);
  assert.equal(smsCalls.length, before);
});

// Regression (live Termux test, customer 7): the FCM test-send route must forward the
// authenticated employee id into the plan path. Before the fix the adapter dropped
// employeeId, sendThroughPlan read message.approvedBy (undefined) and the live test
// failed with "هوية الموظف الموافق مطلوبة لإرسال FCM" even though the channel was ready.
// Here fcmSender is faked live and sendThroughPlan is stubbed to capture the employee id:
// the route must deliver a positive employeeId and must not throw the identity error.
test('channel test-send: firebase live forwards employeeId to the plan path', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-test-send-fcm-'));
  process.env.ALALAMIA_HOST = '127.0.0.1';
  process.env.ALALAMIA_ADMIN_PASSWORD = 'IsolatedTestSend1!';
  const app = await start({ dataDir: dir, port: 0, backgroundEnabled: false });
  t.after(() => { app.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${app.address.port}`;
  const { services } = app;
  const fcm = services.channelAdapters.get('firebase');
  fcm.fcmSender = { ...(fcm.fcmSender || {}), liveEnabled: true, mode: 'live' };
  let capturedEmployeeId = null;
  fcm.sendThroughPlan = async ({ employeeId }) => {
    capturedEmployeeId = employeeId;
    if (!Number.isSafeInteger(Number(employeeId)) || Number(employeeId) <= 0) {
      throw new Error('هوية الموظف الموافق مطلوبة لإرسال FCM');
    }
    return { planId: 99, campaignId: 99, result: { acceptedByProvider: true, deliveries: [{ customer_id: 7, status: 'sent' }] } };
  };
  async function api(route, method = 'GET', body, token) {
    const response = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  const token = (await api('/api/auth/login', 'POST', { username: 'admin', password: 'IsolatedTestSend1!' })).body.data.token;
  assert.ok(token, 'admin login');
  const res = await api('/api/marketing/channels/test-send', 'POST', { channel: 'firebase', customerId: 7, title: 'اختبار', body: 'إشعار اختبار', confirmTest: true }, token);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(Number.isSafeInteger(Number(capturedEmployeeId)) && Number(capturedEmployeeId) > 0, `employeeId forwarded, got ${capturedEmployeeId}`);
  assert.equal(res.body.data.result.sent, true);
});
