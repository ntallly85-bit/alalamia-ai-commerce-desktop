'use strict';
process.env.ALALAMIA_DISABLE_AUTO_BOOT = '1'; // supervisor boot timer must not fire after test DB close

// إعدادات إشعارات Firebase من لوحة التحكم: حفظ فوري، بلا إعادة تشغيل، مع عدّاد توكنات الأجهزة.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { start } = require('../src/backend');

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fcm-settings-'));
  process.env.ALALAMIA_HOST = '127.0.0.1';
  process.env.ALALAMIA_ADMIN_PASSWORD = 'FcmSettings1!';
  const app = await start({ dataDir: dir, port: 0, backgroundEnabled: false });
  t.after(() => { app.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const login = await app.services.auth.login('admin', 'FcmSettings1!');
  const base = `http://127.0.0.1:${app.address.port}`;
  const call = async (method, route, body) => {
    const response = await fetch(base + route, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` },
      body: body ? JSON.stringify(body) : undefined
    });
    return { status: response.status, body: await response.json() };
  };
  return { app, dir, call };
}

test('إعدادات FCM: قراءة الوضع الافتراضي ثم تفعيل live وحفظه في ملف الإعدادات', async (t) => {
  const { app, dir, call } = await setup(t);
  const initial = await call('GET', '/api/notifications/fcm/settings');
  assert.equal(initial.status, 200);
  assert.equal(initial.body.data.mode, 'mock');
  assert.equal(initial.body.data.liveActive, false);
  assert.equal(initial.body.data.bridgeReady, true);
  assert.deepEqual(initial.body.data.modes, ['mock', 'dry_run', 'live']);

  const live = await call('PUT', '/api/notifications/fcm/settings', { mode: 'live', allowLive: true });
  assert.equal(live.status, 200, JSON.stringify(live.body));
  assert.equal(live.body.data.mode, 'live');
  assert.equal(live.body.data.liveEnabled, true);
  assert.equal(live.body.data.liveActive, true);
  // التطبيق فوري دون إعادة تشغيل
  assert.equal(app.services.fcmSender.mode, 'live');
  assert.equal(app.services.fcmSender.liveEnabled, true);
  // محفوظ في config.json المحلي
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  assert.deepEqual(saved.notifications.fcm, { mode: 'live', allowLive: true });
});

test('إعدادات FCM: live بلا allowLive يبقى تجربة، والوضع غير الصالح يُرفض', async (t) => {
  const { app, call } = await setup(t);
  const dry = await call('PUT', '/api/notifications/fcm/settings', { mode: 'live', allowLive: false });
  assert.equal(dry.status, 200);
  assert.equal(dry.body.data.mode, 'live');
  assert.equal(dry.body.data.liveEnabled, false);
  assert.equal(dry.body.data.liveActive, false);
  assert.equal(app.services.fcmSender.liveEnabled, false);

  const invalid = await call('PUT', '/api/notifications/fcm/settings', { mode: 'turbo' });
  assert.equal(invalid.status, 400);
  assert.equal(app.services.fcmSender.mode, 'live', 'الوضع لا يتغير عند خطأ التحقق');

  const wrongType = await call('PUT', '/api/notifications/fcm/settings', { allowLive: 'yes' });
  assert.equal(wrongType.status, 400);
});

test('إعدادات FCM: فحص توكنات عملاء المتجر عبر الجسر', async (t) => {
  const { app, call } = await setup(t);
  app.services.storeCustomers.list = async () => ({
    items: [
      { id: 101, name: 'عميل أول', phone: '+967777255617' },
      { id: 102, name: 'عميل ثانٍ', phone: '+967700000002' },
      { id: 103, name: 'عميل ثالث', phone: '+967700000003' }
    ]
  });
  app.services.store.customerNotificationTargets = async (ids) => ({
    targets: ids.map((id) => ({ customer_id: id, token_count: id === 101 ? 2 : 0, eligible: id === 101, token_status: id === 101 ? 'active' : 'missing' }))
  });
  const probe = await call('POST', '/api/notifications/fcm/probe', { limit: 25 });
  assert.equal(probe.status, 200, JSON.stringify(probe.body));
  assert.equal(probe.body.data.checked, 3);
  assert.equal(probe.body.data.withTokens, 1);
  assert.equal(probe.body.data.eligible, 1);
  assert.equal(probe.body.data.customers[0].tokenCount, 2);
  assert.equal(probe.body.data.customers[1].tokenStatus, 'missing');
});
