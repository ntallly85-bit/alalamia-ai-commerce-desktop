'use strict';
process.env.ALALAMIA_DISABLE_AUTO_BOOT = '1'; // supervisor boot timer must not fire after test DB close

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { start } = require('../src/backend');
const security = require('../src/backend/security');

async function setup(t, sessionId = 'android-protocol') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-android-protocol-'));
  process.env.ALALAMIA_ADMIN_PASSWORD = 'AndroidProtocolTest1!';
  process.env.ALALAMIA_HOST = '127.0.0.1';
  const app = await start({ dataDir: dir, port: 0, backgroundEnabled: false });
  t.after(() => { app.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const login = await app.services.auth.login('admin', 'AndroidProtocolTest1!');
  const token = login.token;
  const base = `http://127.0.0.1:${app.address.port}`;
  async function request(route, body) {
    const response = await fetch(base + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
  }
  const uuid = crypto.randomUUID();
  const registered = app.services.devices.register({ deviceUuid: uuid, deviceName: 'Android protocol simulator', appVersion: '0.1.0', platform: 'android' });
  const approved = app.services.devices.approve(registered.device.id, { id: 1, type: 'test' });
  app.services.devices.pair(uuid, approved.pairingCode);
  const key = app.services.capabilities.rotateCommandKey(registered.device.id).commandSecret;
  return { ...app, token, sessionId, deviceId: registered.device.id, key, request, send: async (text) => {
    const result = await request('/api/ai/chat', { text, sessionId });
    assert.equal(result.status, 200, JSON.stringify(result));
    return result.body.data;
  } };
}

function canonical(item) {
  return ['ALAMIA-CMD1', item.id, String(item.deviceId), item.capability, item.paramsHash, item.expiresAt, item.nonce].join('\n');
}

function verifyAndroidEnvelope(item, key) {
  assert.equal(item.paramsHash, security.sha256(item.paramsCanonical));
  const expected = crypto.createHmac('sha256', key).update(canonical(item)).digest('hex');
  assert.equal(item.signature, expected);
  assert.ok(new Date(item.expiresAt).getTime() > Date.now());
  return true;
}

test('Android protocol E2E: admin request -> capability -> approval -> signed delivery -> result -> chat log', async (t) => {
  const app = await setup(t);
  const proposed = await app.send('أرسل رسالة SMS إلى 0500000000 النص: رسالة محاكاة آمنة');
  assert.equal(proposed.intent, 'capability:device.send_sms');
  assert.equal(proposed.status, 'awaiting_approval');
  assert.equal(app.services.capabilities.listCommands({ deviceId: app.deviceId }).items.length, 0);

  const approval = await app.request(`/api/ai/commands/${proposed.id}/approve`, {});
  assert.equal(approval.status, 200, JSON.stringify(approval));
  assert.equal(approval.body.data.state, 'approved');

  const pulled = app.services.capabilities.pullForDevice(app.deviceId).items;
  assert.equal(pulled.length, 1);
  const envelope = pulled[0];
  assert.equal(envelope.capability, 'device.send_sms');
  verifyAndroidEnvelope(envelope, app.key);

  app.services.capabilities.acknowledge(app.deviceId, envelope.id);
  const result = app.services.capabilities.reportResult(app.deviceId, envelope.id, {
    status: 'succeeded',
    result: { ok: true, data: { dispatched: true, sent: true, delivery: 'dispatched', messageId: 'simulated-sms-1' } }
  });
  assert.deepEqual(result, { accepted: true, duplicate: false, status: 'succeeded', commandId: envelope.id });
  assert.equal(app.services.commandCenter.get(proposed.id).state, 'completed_verified');
  const log = app.services.logs.chat(1, app.sessionId).items;
  assert.ok(log.some((row) => row.source === 'android_command' && row.meta?.status === 'succeeded' && row.meta?.output?.providerAccepted === true));
});

test('Android protocol rejects a tampered signature before simulated execution', async (t) => {
  const app = await setup(t);
  const proposed = await app.send('أرسل رسالة SMS إلى 0500000000 النص: توقيع محرف');
  const approval = await app.request(`/api/ai/commands/${proposed.id}/approve`, {});
  assert.equal(approval.status, 200);
  const envelope = app.services.capabilities.pullForDevice(app.deviceId).items[0];
  assert.throws(() => verifyAndroidEnvelope({ ...envelope, signature: '0'.repeat(64) }, app.key), /strictEqual|Expected values/);
  assert.equal(app.services.commandCenter.get(proposed.id).state, 'approved');
  assert.equal(app.services.capabilities.reportResult(app.deviceId, envelope.id, { status: 'failed', error: 'signature rejected by Android simulator' }).status, 'failed');
});

test('Android protocol reports missing phone permission honestly and never marks the command successful', async (t) => {
  const app = await setup(t);
  const proposed = await app.send('أرسل رسالة SMS إلى 0500000000 النص: بلا صلاحية');
  const approval = await app.request(`/api/ai/commands/${proposed.id}/approve`, {});
  assert.equal(approval.status, 200);
  const envelope = app.services.capabilities.pullForDevice(app.deviceId).items[0];
  verifyAndroidEnvelope(envelope, app.key);
  const result = app.services.capabilities.reportResult(app.deviceId, envelope.id, { status: 'failed', error: 'PERMISSION_DENIED: صلاحية SMS غير ممنوحة' });
  assert.equal(result.status, 'failed');
  assert.equal(app.services.commandCenter.get(proposed.id).state, 'failed');
  assert.ok(app.services.logs.chat(1, app.sessionId).items.some((row) => row.source === 'android_command' && row.meta?.status === 'failed'));
});

test('Android protocol expires a delivered command after simulated device interruption without replay', async (t) => {
  const app = await setup(t);
  const proposed = await app.send('أرسل رسالة SMS إلى 0500000000 النص: انقطاع محاكى');
  const approval = await app.request(`/api/ai/commands/${proposed.id}/approve`, {});
  assert.equal(approval.status, 200);
  const envelope = app.services.capabilities.pullForDevice(app.deviceId).items[0];
  verifyAndroidEnvelope(envelope, app.key);
  app.db.run('UPDATE android_commands SET expires_at=? WHERE id=?', ['2000-01-01T00:00:00Z', envelope.id]);
  assert.equal(app.services.capabilities.pullForDevice(app.deviceId).items.length, 0);
  assert.equal(app.db.get('SELECT status FROM android_commands WHERE id=?', [envelope.id]).status, 'expired');
  assert.equal(app.services.commandCenter.get(proposed.id).state, 'failed');
  assert.equal(app.services.capabilities.reportResult(app.deviceId, envelope.id, { status: 'succeeded', result: { ok: true, data: { dispatched: true } } }).duplicate, true);
});
