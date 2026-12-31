'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { parseArgs, diagnoseVerdict } = require('../scripts/quick-send-test');

test('سكربت اختبار الإرسال السريع يتحقق من المدخلات', () => {
  assert.throws(() => parseArgs([]), /--phone أو --name/);
  assert.throws(() => parseArgs(['--phone=777255617']), /--device مطلوب/);
  assert.throws(() => parseArgs(['--channel=email', '--name=x']), /--channel/);
  assert.throws(() => parseArgs(['--device=8', '--phone=777255617', '--mode=bad']), /--mode/);
  assert.throws(() => parseArgs(['--nope=1']), /خيار غير معروف/);
  const options = parseArgs(['--device=8', '--phone=777255617', '--message=مرحبا', '--password=x']);
  assert.equal(options.device, 8);
  assert.equal(options.phone, '777255617');
  assert.equal(options.message, 'مرحبا');
  assert.equal(options.mode, 'live');
  assert.equal(options.channel, 'sms');
  const push = parseArgs(['--channel=firebase', '--name=salah ssq', '--title=عرض', '--message=مرحبا']);
  assert.equal(push.channel, 'firebase');
  assert.equal(push.name, 'salah ssq');
  assert.equal(push.title, 'عرض');
  const both = parseArgs(['--channel=firebase', '--name=salah ssq', '--whatsapp-to=777255617', '--whatsapp-device=8']);
  assert.equal(both.whatsappTo, '777255617');
  assert.equal(both.whatsappDevice, 8);
  assert.throws(() => parseArgs(['--channel=firebase', '--name=x', '--whatsapp-to=777255617']), /--whatsapp-device/);
  const dry = parseArgs(['--channel=firebase', '--name=x', '--dry-run']);
  assert.equal(dry.mode, 'dry_run', '--dry-run لا يرسل شيئًا');
  const follow = parseArgs(['--channel=firebase', '--name=x', '--follow-timeout=30', '--no-follow']);
  assert.equal(follow.followSeconds, 30);
  assert.equal(follow.noFollow, true);
  const diagnose = parseArgs(['--diagnose']);
  assert.equal(diagnose.diagnose, true, 'الفحص لا يحتاج مستلمًا');
  // لا يوجد خيار لتفعيل Firebase live من السكربت: التفعيل قرار بشري من اللوحة.
  assert.throws(() => parseArgs(['--channel=firebase', '--name=x', '--enable-fcm-live']), /خيار غير معروف/);
});

test('حكم التشخيص لا يدّعي التوافق عند تعذّر فحص الأجهزة', () => {
  // خادم قديم بلا فحص إصدار
  assert.match(diagnoseVerdict({ serverFeatures: [], serverHasVersionGate: false, whatsappDeviceChannel: true, fcmSettingsRoute: true }), /الخادم المشغّل قديم/);
  // تعذّر قراءة الأجهزة
  assert.match(diagnoseVerdict({ serverFeatures: ['app-version-gate'], serverHasVersionGate: true, whatsappDeviceChannel: true, fcmSettingsRoute: true, devicesError: 'المسار غير موجود' }), /تعذّر فحص الأجهزة/);
  // جهاز قديم
  assert.match(diagnoseVerdict({ serverFeatures: ['app-version-gate'], serverHasVersionGate: true, whatsappDeviceChannel: true, fcmSettingsRoute: true, devices: [{ id: 8 }], outdatedDevices: [{ id: 8, whatsappSend: { supported: false, minAppVersion: '1.3.0' } }] }), /#8/);
  // لا جهاز مسجّل
  assert.match(diagnoseVerdict({ serverFeatures: ['app-version-gate'], serverHasVersionGate: true, whatsappDeviceChannel: true, fcmSettingsRoute: true, devices: [] }), /لا يوجد جهاز/);
  // إصدار غير مُبلَّغ
  assert.match(diagnoseVerdict({ serverFeatures: ['app-version-gate'], serverHasVersionGate: true, whatsappDeviceChannel: true, fcmSettingsRoute: true, devices: [{ id: 8, whatsappSend: { supported: 'unknown' } }], outdatedDevices: [] }), /غير مُبلَّغ/);
  // كل شيء سليم
  assert.match(diagnoseVerdict({ serverFeatures: ['app-version-gate'], serverHasVersionGate: true, whatsappDeviceChannel: true, fcmSettingsRoute: true, devices: [{ id: 8, whatsappSend: { supported: true } }], outdatedDevices: [] }), /محدّثة والأجهزة متوافقة/);
});
