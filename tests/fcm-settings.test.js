'use strict';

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
  assert.equal(initial.body.data.pushTokens, 0);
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

test('إعدادات FCM: عدّاد توكنات الأجهزة المعتمدة', async (t) => {
  const { app, call } = await setup(t);
  const uuid = crypto.randomUUID();
  const registered = app.services.devices.register({ deviceUuid: uuid, deviceName: 'phone-fcm', appVersion: '1.3.0', platform: 'android' });
  const approved = app.services.devices.approve(registered.device.id, { id: 1, type: 'test' });
  app.services.devices.pair(uuid, approved.pairingCode);
  app.services.pushTokens.register(registered.device.id, 'fcm-token-' + 'a'.repeat(140));
  const settings = await call('GET', '/api/notifications/fcm/settings');
  assert.equal(settings.body.data.pushTokens, 1);
  assert.equal(settings.body.data.bridgeReady, true, 'مسار Laravel متاح عبر الجسر');
});
