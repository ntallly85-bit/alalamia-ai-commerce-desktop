'use strict';
process.env.ALALAMIA_DISABLE_AUTO_BOOT = '1'; // supervisor boot timer must not fire after test DB close

// توافق قدرات الهاتف: لا يُدرج الخادم أمرًا لا يدعمه إصدار التطبيق،
// ورسالة الرفض القديمة UNSUPPORTED_CAPABILITY تُترجم إلى إجراء واضح.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Database } = require('../src/backend/db');
const security = require('../src/backend/security');
const appVersion = require('../src/backend/services/app-version');
const { createCapabilitiesService } = require('../src/backend/services/capabilities');
const { WhatsAppDeviceAdapter } = require('../src/backend/services/channel-adapters');
const crypto = require('node:crypto');
const { start } = require('../src/backend');

const key = Buffer.alloc(32, 7);

async function capabilityFixture(t, deviceVersion) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-compat-'));
  const db = await new Database(dir).init();
  const stamp = new Date().toISOString();
  db.run(
    `INSERT INTO android_devices (device_uuid, device_name, platform, app_version, status, approval_status, command_secret, registered_at, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ['device-8', 'هاتف 8', 'android', deviceVersion, 'active', 'approved', security.encryptSecret(security.newToken(), key), stamp, stamp, stamp]
  );
  const device = db.get("SELECT * FROM android_devices WHERE device_uuid='device-8'");
  const logs = { info() {}, warn() {}, error() {} };
  const capabilities = createCapabilitiesService({ db, key, logs, events: { emit() {} }, store: {}, messaging: {}, channels: {} });
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { db, device, capabilities, logs };
}

test('مقارنة إصدارات التطبيق دقيقة ولا تتأثر بالفواصل أو اللاحقات', () => {
  assert.equal(appVersion.compare('1.3.0', '1.2.9'), 1);
  assert.equal(appVersion.compare('1.10.0', '1.9.9'), 1);
  assert.equal(appVersion.compare('1.3.0-vc7', '1.3.0'), 0);
  assert.equal(appVersion.compare('v1.2', '1.2.0'), 0);
  assert.equal(appVersion.compare('termux-worker/1.0', '1.0.0'), null);
  assert.equal(appVersion.supports('1.2.0'), false);
  assert.equal(appVersion.supports('1.3.1'), false, '1.3.1 يحمل الأمر لكنه يرفضه في التحقق الموقّع');
  assert.equal(appVersion.supports('1.3.2'), true);
  assert.equal(appVersion.supports(null), 'unknown');
  assert.equal(appVersion.minVersionFor('device.send_whatsapp'), '1.3.2');
  assert.equal(appVersion.minVersionFor('device.send_sms'), null, 'القدرات القديمة بلا حد إصدار');
});

test('الخادم يرفض إدراج device.send_whatsapp لجهاز بإصدار أقدم مع رمز تشخيصي', async (t) => {
  const f = await capabilityFixture(t, '1.2.0');
  let error = null;
  try {
    await f.capabilities.dispatch({ capability: 'device.send_whatsapp', params: { to: '967777255617', text: 'مرحبا', mode: 'intent' }, deviceId: f.device.id, employeeId: 1 });
  } catch (thrown) {
    error = thrown;
  }
  assert.ok(error, 'يجب أن يرفض الإرسال قبل إدراج الأمر');
  assert.equal(error.status, 409);
  assert.equal(error.details.code, 'APP_VERSION_TOO_OLD');
  assert.equal(error.details.appVersion, '1.2.0');
  assert.equal(error.details.minAppVersion, '1.3.2');
  assert.match(error.message, /1\.3\.2/);
  assert.equal(Number(f.db.get('SELECT COUNT(*) AS n FROM android_commands').n), 0, 'لا يُدرج أمر سيفشل على الهاتف');
});

test('الخادم يدرج الأمر لجهاز مطابق ويعلّم الإصدار متحققًا', async (t) => {
  const f = await capabilityFixture(t, '1.3.2');
  const queued = await f.capabilities.dispatch({ capability: 'device.send_whatsapp', params: { to: '967777255617', text: 'مرحبا', mode: 'intent' }, deviceId: f.device.id, employeeId: 1 });
  assert.equal(queued.status, 'queued');
  assert.equal(queued.versionVerified, true);
  assert.equal(queued.appVersion, '1.3.2');
  assert.equal(Number(f.db.get('SELECT COUNT(*) AS n FROM android_commands').n), 1);
});

test('جهاز لم يبلّغ عن إصداره لا يُحجب لكن يُسجّل أن الإصدار غير متحقق', async (t) => {
  const f = await capabilityFixture(t, null);
  const queued = await f.capabilities.dispatch({ capability: 'device.send_whatsapp', params: { to: '967777255617', text: 'مرحبا', mode: 'intent' }, deviceId: f.device.id, employeeId: 1 });
  assert.equal(queued.status, 'queued');
  assert.equal(queued.versionVerified, false);
});

test('قناة واتساب الهاتف تُعلن عدم التوافق وتشرح المطلوب', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-status-'));
  const db = await new Database(dir).init();
  const stamp = new Date().toISOString();
  db.run("INSERT INTO android_devices (device_uuid, device_name, platform, app_version, status, approval_status, registered_at, last_seen_at, created_at, updated_at) VALUES ('d8','هاتف 8','android','1.2.0','active','approved',?,?,?,?)", [stamp, stamp, stamp, stamp]);
  const adapter = new WhatsAppDeviceAdapter({ channels: { listChannels: () => [] }, db, logs: { info() {}, warn() {}, error() {} }, getCapabilities: () => ({}) });
  const status = adapter.status(1);
  assert.equal(status.status, 'outdated_app');
  assert.equal(status.configured, true, 'المعاينة والتجريبي يبقيان متاحين');
  assert.equal(status.requirements.find((item) => item.code === 'whatsapp_app_version').ok, false);
  assert.match(status.detail, /1\.3\.2/);
  assert.ok(status.errors.includes('android_app_outdated'));
  db.run("UPDATE android_devices SET app_version='1.3.2' WHERE device_uuid='d8'");
  assert.equal(adapter.status(1).status, 'ready', 'بعد التحديث تصبح القناة جاهزة');
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
});

test('رفض الهاتف للقدرة يُترجم إلى إجراء واضح لا إلى نص الخادم الخام', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-map-'));
  const db = await new Database(dir).init();
  const adapter = new WhatsAppDeviceAdapter({
    channels: { listChannels: () => [] }, db, logs: { info() {}, warn() {}, error() {} },
    getCapabilities: () => ({ getCommand: () => ({ status: 'failed', error: 'UNSUPPORTED_CAPABILITY: القدرة غير مدعومة على هذا الإصدار', result: { error: { code: 'UNSUPPORTED_CAPABILITY' } } }) })
  });
  const mapped = adapter.mapCommand({ status: 'failed', error: 'UNSUPPORTED_CAPABILITY: القدرة غير مدعومة على هذا الإصدار', result: { error: { code: 'UNSUPPORTED_CAPABILITY' } } });
  assert.equal(mapped.status, 'failed');
  assert.match(mapped.error, /1\.3\.2/);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('الفحص التجريبي dry_run لا يُنشئ أوامر ولا يتأثر بإصدار قديم', async (t) => {
  const f = await capabilityFixture(t, '1.2.0');
  const status = new WhatsAppDeviceAdapter({ channels: { listChannels: () => [] }, db: f.db, logs: f.logs, getCapabilities: () => ({}) }).status(null);
  assert.equal(status.status, 'outdated_app', 'الإرسال الحي ممنوع على إصدار قديم');
  assert.equal(Number(f.db.get('SELECT COUNT(*) AS n FROM android_commands').n), 0);
  const planned = f.capabilities.plan('device.send_whatsapp', { to: '967777255617', text: 'مرحبا', mode: 'intent' }, f.device.id);
  assert.equal(planned.capability, 'device.send_whatsapp', 'التخطيط والمعاينة متاحان دون إرسال');
});

test('من التطبيق: جهاز قديم يُمنع من الإرسال الحي ويبقى التجريبي متاحًا', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-old-device-'));
  process.env.ALALAMIA_HOST = '127.0.0.1';
  process.env.ALALAMIA_ADMIN_PASSWORD = 'WhatsAppDevice1!';
  const app = await start({ dataDir: dir, port: 0, backgroundEnabled: false });
  t.after(() => { app.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const { services } = app;
  const uuid = crypto.randomUUID();
  const registered = services.devices.register({ deviceUuid: uuid, deviceName: 'هاتف قديم', appVersion: '1.2.0', platform: 'android' });
  const approved = services.devices.approve(registered.device.id, { id: 1, type: 'test' });
  services.devices.pair(uuid, approved.pairingCode);
  services.capabilities.rotateCommandKey(registered.device.id);
  // نفس شكل تكامل المتجر المستخدم في اختبارات القناة: عميل ضيف من Laravel.
  services.store.audienceQuery = async () => ({
    recipients: [{
      customer_key: 'guest:+967777255617', customer_id: null, contact_id: null, external_type: 'guest', external_id: null,
      name: 'عميل سبعة', phone: '+967777255617', is_guest: true, source: 'store_guest_order', orders_count: 1, total_spent: 50,
      last_order_at: '2026-12-30T10:00:00Z', first_order_at: '2026-01-01T10:00:00Z', avg_order_value: 50,
      product_ids: [], product_names: [], category_ids: [], abandoned_cart_count: 0, last_activity_at: '2026-12-30T10:00:00Z',
      registered_at: null, channels: { firebase: false, whatsapp: true, sms: true }, exclusions: {},
      opt_out: { status: 'unknown', source: null, changed_at: null },
      source_record_id: '990', source_reference: 'orders/990', data_status: 'verified',
      provenance: { source_system: 'Laravel', data_status: 'verified' }
    }],
    summary: { total: 1, duplicates: 0 }, pagination: { page: 1, pageSize: 1000, total: 1, pages: 1 }, source: 'mock:Laravel'
  });
  const base = {
    channel: 'whatsapp_device', accountId: registered.device.id, approvalMode: 'direct',
    audience: { mode: 'single', customerKeys: ['guest:+967777255617'] }, message: { body: 'رسالة اختبار' }
  };
  await assert.rejects(services.quickSend.send({ ...base, mode: 'live' }, 1), (error) => {
    assert.match(String(error.message), /1\.3\.2|غير مهيأة|channel_outdated_app/);
    return true;
  });
  assert.equal(Number(services.db.get('SELECT COUNT(*) AS n FROM android_commands').n), 0, 'لا أمر مُدرج لجهاز قديم');
  const dry = await services.quickSend.send({ ...base, mode: 'dry_run' }, 1);
  assert.equal(dry.send.status, 'completed');
  assert.equal(dry.send.recipients[0].status, 'dry_run', 'وضع تجريبي لا يمس الهاتف');
  assert.equal(Number(services.db.get('SELECT COUNT(*) AS n FROM android_commands').n), 0, 'التجريبي لا يفتح الهاتف');
  const deviceView = services.devices.get(registered.device.id);
  assert.equal(deviceView.capabilities.whatsappSend.supported, false);
  assert.equal(deviceView.appVersion, '1.2.0');
});

test('/health يعلن علامة فحص إصدار التطبيق ليكشف الخادم القديم', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'health-gate-'));
  process.env.ALALAMIA_HOST = '127.0.0.1';
  process.env.ALALAMIA_ADMIN_PASSWORD = 'HealthGate1!';
  const app = await start({ dataDir: dir, port: 0, backgroundEnabled: false });
  t.after(() => { app.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const payload = await (await fetch(`http://127.0.0.1:${app.address.port}/health`)).json();
  const health = payload.data || payload;
  assert.ok(Array.isArray(health.features), 'features مطلوبة لكشف النسخة');
  assert.ok(health.features.includes('app-version-gate'), 'علامة فحص الإصدار موجودة');
});

test('إصدار 1.3.1 مرفوض: الأمر موجود في التطبيق لكن قائمة التحقق الموقّعة ترفضه', async (t) => {
  const f = await capabilityFixture(t, '1.3.1');
  await assert.rejects(
    () => f.capabilities.dispatch({ deviceId: f.device.id, capability: 'device.send_whatsapp', params: { to: '+967777255617', text: 'اختبار' } }),
    (error) => {
      assert.equal(error.details.code, 'APP_VERSION_TOO_OLD');
      assert.equal(error.details.minAppVersion, '1.3.2');
      return true;
    }
  );
  assert.equal(f.db.get("SELECT COUNT(*) AS n FROM android_commands WHERE capability='device.send_whatsapp'").n, 0);
});
