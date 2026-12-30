'use strict';

// يستخدم قاعدة SQLite الحقيقية (Database) لاختبار حذف التكرار لا نسخة وهمية.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database, now } = require('../src/backend/db');
const { createAndroidDataService } = require('../src/backend/services/android-data');

let db;
let service;
let deviceId;

test.before(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-dedupe-'));
  db = new Database(dataDir);
  await db.init();
  service = createAndroidDataService({ db, logs: { info() {} }, events: { emit() {} } });
  const ts = now();
  db.run('INSERT INTO android_devices (device_uuid, device_name, status, approval_status, registered_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?)', ['uuid-1', 'هاتف الموظف', 'active', 'approved', ts, ts, ts]);
  deviceId = db.get('SELECT id FROM android_devices WHERE device_uuid = ?', ['uuid-1']).id;
  const insertContact = (sourceId, phone, normalized, updatedAt) => db.run(
    'INSERT INTO android_contacts (device_id, source_id, display_name, phone_number, normalized_phone, contact_updated_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
    [deviceId, sourceId, `اسم ${sourceId}`, phone, normalized, updatedAt, updatedAt, updatedAt]
  );
  insertContact('c1', '+967711111111', '967711111111', '2026-12-01 10:00:00');
  insertContact('c2', '00967 711 111 111', '967711111111', '2026-12-05 10:00:00');
  insertContact('c3', '+967733333333', '967733333333', '2026-12-02 10:00:00');
  insertContact('c4', '', '', '2026-12-03 10:00:00');
  const insertNotification = (sourceId, fingerprint) => db.run(
    'INSERT INTO android_notifications (device_id, source_id, package_name, app_name, title, text, notification_timestamp, fingerprint, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [deviceId, sourceId, 'com.whatsapp', 'WhatsApp', 'رسالة', 'مرحبا', '2026-12-10 09:00:00', fingerprint, now(), now()]
  );
  insertNotification('n1', 'fp-1');
  insertNotification('n2', 'fp-2');
});

test.after(() => { db?.close?.(); });

test('المعاينة تحسب المكرر دون حذف', () => {
  const preview = service.dedupe({ kind: 'all', scope: 'all', dryRun: true });
  assert.equal(preview.kinds.contacts.removed, 1, 'رقم مكرر واحد');
  assert.equal(preview.kinds.notifications.removed, 1, 'إشعار مكرر واحد');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM android_contacts').n, 4, 'لم يُحذف شيء في المعاينة');
});

test('الحذف الفعلي يُبقي الأحدث ويحذف الباقي', () => {
  const result = service.dedupe({ kind: 'contacts', scope: 'all' });
  assert.equal(result.kinds.contacts.removed, 1);
  const rows = db.all('SELECT source_id, phone_number FROM android_contacts ORDER BY source_id');
  assert.deepEqual(rows.map((row) => row.source_id), ['c2', 'c3', 'c4'], 'بقي الأحدث للرقم المكرر والصفوف الأخرى بلا تغيير');
  const kept = rows.find((row) => row.source_id === 'c2');
  assert.equal(kept.phone_number, '00967 711 111 111');
});

test('نطاق الجهاز لا يحذف أرقامًا مشتركة بين جهازين', () => {
  const ts = now();
  db.run('INSERT INTO android_devices (device_uuid, device_name, status, approval_status, registered_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?)', ['uuid-2', 'هاتف ثانٍ', 'active', 'approved', ts, ts, ts]);
  const second = db.get('SELECT id FROM android_devices WHERE device_uuid = ?', ['uuid-2']).id;
  db.run('INSERT INTO android_contacts (device_id, source_id, display_name, phone_number, normalized_phone, contact_updated_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
    [second, 'c9', 'اسم c9', '+967733333333', '967733333333', ts, ts, ts]);
  const perDevice = service.dedupe({ kind: 'contacts', scope: 'device', dryRun: true });
  assert.equal(perDevice.kinds.contacts.removed, 0, 'لكل جهاز نسخته');
  const global = service.dedupe({ kind: 'contacts', scope: 'all', dryRun: true });
  assert.equal(global.kinds.contacts.removed, 1, 'على مستوى الجميع الرقم مكرر');
});
