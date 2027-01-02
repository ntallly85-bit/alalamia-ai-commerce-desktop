'use strict';
process.env.ALALAMIA_DISABLE_AUTO_BOOT = '1'; // supervisor boot timer must not fire after test DB close

// تمييز قناتين: WhatsApp Business API (Meta Cloud) مقابل واتساب التطبيق (إرسال من الهاتف).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { start } = require('../src/backend');

function storeRow() {
  return {
    customer_key: 'guest:+967777255617', customer_id: null, contact_id: null, external_type: 'guest', external_id: null,
    name: 'عميل اختبار', phone: '+967777255617', is_guest: true, source: 'store_guest_order', orders_count: 1, total_spent: 13500,
    last_order_at: '2026-12-30T16:15:33Z', first_order_at: '2026-12-30T16:15:33Z', avg_order_value: 13500,
    product_ids: [], product_names: [], category_ids: [], abandoned_cart_count: 0, last_activity_at: '2026-12-30T16:15:33Z',
    registered_at: null, channels: { firebase: false, whatsapp: true, sms: true }, exclusions: {}, opt_out: { status: 'unknown', source: null, changed_at: null },
    source_record_id: '990', source_reference: 'orders/990', data_status: 'verified', provenance: { source_system: 'Laravel', data_status: 'verified' }
  };
}

test('قناتا واتساب منفصلتان، وإرسال التطبيق يُدرج أمر device.send_whatsapp على الهاتف', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-device-'));
  process.env.ALALAMIA_HOST = '127.0.0.1';
  process.env.ALALAMIA_ADMIN_PASSWORD = 'WhatsAppDevice1!';
  const app = await start({ dataDir: dir, port: 0, backgroundEnabled: false });
  t.after(() => { app.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const { services } = app;
  const base = `http://127.0.0.1:${app.address.port}`;
  const login = await services.auth.login('admin', 'WhatsAppDevice1!');
  const token = login.token;

  const channels = services.channelAdapters.list();
  const cloud = channels.find((item) => item.code === 'whatsapp');
  const device = channels.find((item) => item.code === 'whatsapp_device');
  assert.ok(cloud && device, 'كلتا القناتين موجودتان');
  assert.match(cloud.label, /Business API/);
  assert.match(device.label, /التطبيق/);
  assert.notEqual(cloud.code, device.code);

  const uuid = crypto.randomUUID();
  const registered = services.devices.register({ deviceUuid: uuid, deviceName: 'samsung SM-G998U', appVersion: '1.3.2', platform: 'android' });
  const approved = services.devices.approve(registered.device.id, { id: 1, type: 'test' });
  services.devices.pair(uuid, approved.pairingCode);
  services.capabilities.rotateCommandKey(registered.device.id);

  services.store.audienceQuery = async () => ({ recipients: [storeRow()], summary: { total: 1, duplicates: 0 }, pagination: { page: 1, pageSize: 1000, total: 1, pages: 1 }, source: 'mock:Laravel' });

  const payload = {
    mode: 'live', channel: 'whatsapp_device', accountId: registered.device.id,
    audience: { mode: 'single', customerKeys: ['guest:+967777255617'] },
    message: { body: 'رسالة اختبار واتساب من التطبيق' }, confirm: true, approvalMode: 'direct'
  };
  const response = await fetch(`${base}/api/marketing/quick-send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload)
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.data.send.channel, 'whatsapp_device');

  const command = services.db.get("SELECT device_id, capability, params FROM android_commands WHERE capability='device.send_whatsapp' ORDER BY created_at DESC LIMIT 1");
  assert.ok(command, 'أُدرج أمر واتساب في طابور الهاتف');
  assert.equal(command.device_id, registered.device.id);
  const params = JSON.parse(command.params);
  assert.equal(params.to, '+967777255617');
  assert.equal(params.mode, 'intent');
  assert.match(params.text, /اختبار واتساب/);
  assert.equal(services.db.get("SELECT COUNT(*) AS n FROM android_commands WHERE capability='device.send_sms'").n, 0, 'لم يُستخدم مسار SMS');
});

test('حالة إمكانية الوصول تُقبل لواتساب العادي وأعمال معًا', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-access-'));
  process.env.ALALAMIA_HOST = '127.0.0.1';
  process.env.ALALAMIA_ADMIN_PASSWORD = 'WhatsAppAccess1!';
  const app = await start({ dataDir: dir, port: 0, backgroundEnabled: false });
  t.after(() => { app.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const { services } = app;
  const uuid = crypto.randomUUID();
  const registered = services.devices.register({ deviceUuid: uuid, deviceName: 'phone', appVersion: '1.3.2', platform: 'android' });
  const approved = services.devices.approve(registered.device.id, { id: 1, type: 'test' });
  services.devices.pair(uuid, approved.pairingCode);
  const security = require('../src/backend/security');
  const { now } = require('../src/backend/db');
  const token = 'wa-access-token';
  services.db.run('INSERT INTO android_device_sessions (device_id, token_hash, created_at, expires_at, last_seen_at) VALUES (?,?,?,?,?)',
    [registered.device.id, security.sha256(token), now(), new Date(Date.now() + 86400000).toISOString(), now()]);
  // جهاز لكل حزمة، لأن نبضات الحالة محدودة زمنيًا لكل جهاز.
  const rows = [];
  for (const pkg of ['com.whatsapp', 'com.whatsapp.w4b']) {
    const deviceUuid = crypto.randomUUID();
    const device = services.devices.register({ deviceUuid, deviceName: `phone-${pkg}`, appVersion: '1.3.2', platform: 'android' });
    const approvedDevice = services.devices.approve(device.device.id, { id: 1, type: 'test' });
    services.devices.pair(deviceUuid, approvedDevice.pairingCode);
    const sessionToken = `tok-${pkg}`;
    services.db.run('INSERT INTO android_device_sessions (device_id, token_hash, created_at, expires_at, last_seen_at) VALUES (?,?,?,?,?)',
      [device.device.id, security.sha256(sessionToken), now(), new Date(Date.now() + 86400000).toISOString(), now()]);
    services.deviceAuth.heartbeat(sessionToken, { whatsappAccessibilityEnabled: true, whatsappAccessibilityPackage: pkg });
    rows.push(services.db.get('SELECT whatsapp_accessibility_enabled AS enabled, whatsapp_accessibility_package AS pkg FROM android_devices WHERE id = ?', [device.device.id]));
  }
  assert.deepEqual(rows.map((row) => [row.pkg, row.enabled]), [['com.whatsapp', 1], ['com.whatsapp.w4b', 1]]);
});
