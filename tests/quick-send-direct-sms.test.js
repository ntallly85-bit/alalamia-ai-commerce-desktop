'use strict';
process.env.ALALAMIA_DISABLE_AUTO_BOOT = '1'; // supervisor boot timer must not fire after test DB close

// إرسال سريع مباشر: بدون موافقة، ويُدرج أمر SMS على جهاز أندرويد محدد (مثل الجهاز #8).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { start } = require('../src/backend');

function storeRow({ key = 'guest:+967777255617', phone = '+967777255617' } = {}) {
  return {
    customer_key: key, customer_id: null, contact_id: null, external_type: 'guest', external_id: null, name: 'عميل اختبار', phone, is_guest: true,
    source: 'store_guest_order', orders_count: 1, total_spent: 13500, last_order_at: '2026-12-30T16:15:33Z', first_order_at: '2026-12-30T16:15:33Z',
    avg_order_value: 13500, product_ids: [], product_names: [], category_ids: [], abandoned_cart_count: 0, last_activity_at: '2026-12-30T16:15:33Z',
    registered_at: null, channels: { firebase: false, whatsapp: true, sms: true }, exclusions: {}, opt_out: { status: 'unknown', source: null, changed_at: null },
    source_record_id: '990', source_reference: 'orders/990', data_status: 'verified', provenance: { source_system: 'Laravel', data_status: 'verified' }
  };
}

test('quick send direct: SMS queued on the selected android device without approval', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-direct-sms-'));
  process.env.ALALAMIA_HOST = '127.0.0.1';
  process.env.ALALAMIA_ADMIN_PASSWORD = 'DirectQuickSend1!';
  const app = await start({ dataDir: dir, port: 0, backgroundEnabled: false });
  t.after(() => { app.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const { services } = app;
  const base = `http://127.0.0.1:${app.address.port}`;
  const login = await services.auth.login('admin', 'DirectQuickSend1!');
  const token = login.token;

  const uuid = crypto.randomUUID();
  const registered = services.devices.register({ deviceUuid: uuid, deviceName: 'samsung SM-G998U', appVersion: '1.3.2', platform: 'android' });
  const approved = services.devices.approve(registered.device.id, { id: 1, type: 'test' });
  services.devices.pair(uuid, approved.pairingCode);
  services.capabilities.rotateCommandKey(registered.device.id);
  const deviceId = registered.device.id;

  services.channels.createChannel({ name: 'SMS Android', type: 'sms', status: 'active', config: { waitSeconds: 3 } });
  services.store.audienceQuery = async () => ({
    recipients: [storeRow()],
    summary: { total: 1, duplicates: 0 },
    pagination: { page: 1, pageSize: 1000, total: 1, pages: 1 },
    source: 'mock:Laravel'
  });

  const payload = {
    mode: 'live',
    channel: 'sms',
    accountId: deviceId,
    audience: { mode: 'single', customerKeys: ['guest:+967777255617'] },
    message: { body: 'رسالة اختبار من العالمية' },
    confirm: true,
    approvalMode: 'direct'
  };
  const response = await fetch(`${base}/api/marketing/quick-send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload)
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  const send = body.data.send;
  assert.equal(send.mode, 'live');
  assert.equal(send.channel, 'sms');
  assert.ok(send.counts.eligible >= 1, 'مستلم مؤهل واحد على الأقل');

  const command = services.db.get("SELECT device_id, capability, params, status FROM android_commands WHERE capability='device.send_sms' ORDER BY created_at DESC LIMIT 1");
  assert.ok(command, 'أُدرج أمر SMS في طابور الجهاز');
  assert.equal(command.device_id, deviceId, 'الأمر موجّه للجهاز المحدد');
  const params = JSON.parse(command.params);
  assert.equal(params.to, '+967777255617');
  assert.match(params.text, /رسالة اختبار/);

  // لا تُقبل موافقة مفقودة في الوضع الافتراضي (توافق خلفي)
  const legacy = await fetch(`${base}/api/marketing/quick-send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ ...payload, approvalMode: undefined, confirm: false })
  });
  assert.equal(legacy.status, 400, 'الوضع الافتراضي ما زال يتطلب تأكيدًا صريحًا');
});
