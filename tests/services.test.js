'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('../src/backend/db');
const security = require('../src/backend/security');
const { createLogService } = require('../src/backend/services/logs');
const { createAuthService } = require('../src/backend/services/auth');
const { createAdminService } = require('../src/backend/services/admin');
const { createMessagingService } = require('../src/backend/services/messaging');
const { createBackupService } = require('../src/backend/services/backup');
const { createStoreService } = require('../src/backend/services/store');
const { createDeviceService } = require('../src/backend/services/devices');
const { createDeviceAuthService } = require('../src/backend/services/device-auth');
const { createSyncService } = require('../src/backend/services/sync');
const { createAndroidMessagesService } = require('../src/backend/services/android-messages');
const { createAndroidDataService } = require('../src/backend/services/android-data');
const { validateAttachment } = require('../src/shared/attachments');

const config = { server: { sessionHours: 12, deviceSessionMinutes: 30 } };

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-svc-'));
  const db = await new Database(dir).init();
  db.run('UPDATE employees SET password_hash = ? WHERE username = ?', [security.hashPassword('AdminPass1!'), 'admin']);
  const logs = createLogService({ db });
  const events = { emit: () => {} };
  return { dir, db, logs, events };
}

test('login, authenticate, wrong password and logout', async () => {
  const { db, logs, events } = await setup();
  const auth = createAuthService({ db, config, logs, events });
  assert.throws(() => auth.login('admin', 'nope'), /غير صحيحة/);
  const session = auth.login('admin', 'AdminPass1!');
  assert.equal(session.user.username, 'admin');
  const employee = auth.authenticate(session.token);
  assert.equal(employee.role, 'admin');
  auth.logout(session.token);
  assert.throws(() => auth.authenticate(session.token), /جلسة غير صالحة/);
  db.close();
});

test('revoking all sessions invalidates every session for the employee', async () => {
  const { db, logs, events } = await setup();
  const auth = createAuthService({ db, config, logs, events });
  const first = auth.login('admin', 'AdminPass1!');
  const second = auth.login('admin', 'AdminPass1!');
  const employee = auth.authenticate(first.token);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM sessions WHERE employee_id = ?', [employee.id]).n, 2);
  assert.deepEqual(auth.revokeAllSessions(employee.id), { revoked: true });
  assert.throws(() => auth.authenticate(first.token), /جلسة غير صالحة/);
  assert.throws(() => auth.authenticate(second.token), /جلسة غير صالحة/);
  db.close();
});

test('Android device registration waits for approval and supports lifecycle actions', async () => {
  const { db, logs, events } = await setup();
  const devices = createDeviceService({ db, logs, events });
  const pending = devices.register({ deviceUuid: 'android-test-001', deviceName: 'هاتف الاختبار', appVersion: '0.1.0', osVersion: '14' });
  assert.equal(pending.requiresApproval, true);
  assert.equal(pending.device.approvalStatus, 'pending');
  assert.equal(pending.credential, null);
  const approval = devices.approve(pending.device.id, { id: 1 });
  assert.match(approval.pairingCode, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  assert.equal(approval.credential, undefined);
  assert.equal(approval.device.status, 'active');
  assert.equal(approval.device.approvalStatus, 'approved');
  assert.equal(approval.device.paired, false);
  const paired = devices.pair(pending.device.deviceUuid, approval.pairingCode);
  assert.match(paired.credential, /^[A-Za-z0-9_-]{30,}$/);
  assert.equal(paired.device.paired, true);
  assert.equal(devices.setStatus(pending.device.id, 'disabled', { id: 1 }).status, 'disabled');
  assert.equal(devices.setStatus(pending.device.id, 'active', { id: 1 }).status, 'active');
  assert.equal(devices.revoke(pending.device.id, { id: 1 }).status, 'revoked');
  assert.throws(() => devices.register({ deviceUuid: 'android-test-001', deviceName: 'هاتف الاختبار' }), /مبطل/);
  db.close();
});

test('Android registration can auto-approve by explicit administrator policy', async () => {
  const { db, logs, events } = await setup();
  const devices = createDeviceService({ db, logs, events, autoApprove: true });
  const registered = devices.register({ deviceUuid: 'android-auto-approve-001', deviceName: 'هاتف تلقائي' });
  assert.equal(registered.device.approvalStatus, 'approved');
  assert.equal(registered.requiresApproval, false);
  assert.ok(registered.credential);
});

test('Android registration reuses one record for repeated and concurrent requests', async () => {
  const { db, logs, events } = await setup();
  const devices = createDeviceService({ db, logs, events });
  const payload = { deviceUuid: 'android-concurrent-001', deviceName: 'هاتف متزامن', appVersion: '0.1.0', osVersion: '14' };
  const results = await Promise.all([
    Promise.resolve().then(() => devices.register(payload)),
    Promise.resolve().then(() => devices.register(payload))
  ]);
  assert.equal(results[0].device.id, results[1].device.id);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM android_devices WHERE device_uuid = ?', [payload.deviceUuid]).n, 1);

  const other = devices.register({ ...payload, deviceUuid: 'android-concurrent-002', deviceName: 'هاتف آخر' });
  assert.notEqual(other.device.id, results[0].device.id);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM android_devices').n, 2);
  db.close();
});

test('Android manual approval issues a one-time, expiring pairing code', async () => {
  const { db, logs, events } = await setup();
  const deviceAuth = createDeviceAuthService({ db, config, logs, events });
  const devices = createDeviceService({ db, logs, events, deviceAuth });
  const pending = devices.register({ deviceUuid: 'android-pair-001', deviceName: 'هاتف الاقتران' });
  const approval = devices.approve(pending.device.id, { id: 1 });
  assert.match(approval.pairingCode, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  assert.equal(approval.device.paired, false);

  // Codes are accepted case- and separator-insensitively.
  const paired = devices.pair('android-pair-001', approval.pairingCode.toLowerCase().replace('-', ' '));
  assert.match(paired.credential, /^[A-Za-z0-9_-]{30,}$/);
  assert.equal(paired.device.paired, true);
  assert.match(deviceAuth.authenticate('android-pair-001', paired.credential).token, /^[A-Za-z0-9_-]{30,}$/);

  // A consumed code cannot be reused.
  assert.throws(() => devices.pair('android-pair-001', approval.pairingCode), /غير صالح/);

  // Wrong codes are rejected; re-approval rotates the code and drops the old credential.
  const reissued = devices.approve(pending.device.id, { id: 1 });
  assert.equal(devices.get(pending.device.id).paired, false);
  assert.throws(() => devices.pair('android-pair-001', 'AAAA-BBBB'), /غير صالح/);

  // Expired codes are rejected and cleared.
  db.run('UPDATE android_devices SET pairing_expires_at = ? WHERE id = ?', ['2000-01-01T00:00:00.000Z', pending.device.id]);
  assert.throws(() => devices.pair('android-pair-001', reissued.pairingCode), /انتهت صلاحية/);
  assert.equal(db.get('SELECT pairing_code_hash FROM android_devices WHERE id = ?', [pending.device.id]).pairing_code_hash, null);

  // A revoked device cannot be approved again.
  devices.revoke(pending.device.id, { id: 1 });
  assert.throws(() => devices.approve(pending.device.id, { id: 1 }), /مبطل/);
  db.close();
});

test('Android data ingest rejects oversized batches and upserts chunked uploads', async () => {
  const { db, logs, events } = await setup();
  const androidData = createAndroidDataService({ db, logs, events });
  const devices = createDeviceService({ db, logs, events, autoApprove: true });
  const registered = devices.register({ deviceUuid: 'android-data-001', deviceName: 'هاتف البيانات' });
  const session = { deviceId: registered.device.id };
  const messages = (n, prefix, offset = 0) => Array.from({ length: n }, (_, i) => ({
    messageId: `${prefix}-${i}`, address: '+966500000000', body: `نص ${offset + i}`, messageType: '1', messageTimestamp: '1700000000000', readState: '1'
  }));

  // A single oversized array is rejected as a whole; the phone must chunk to <=500.
  assert.throws(() => androidData.ingest(session, { messages: messages(501, 'a') }), /غير صالحة/);

  const first = androidData.ingest(session, { messages: messages(200, 'b'), contacts: [{ contactId: 'c1', displayName: 'اسم', phoneNumber: '0500000000' }] });
  assert.equal(first.messages, 200);
  assert.equal(first.contacts, 1);
  assert.equal(androidData.ingest(session, { messages: messages(200, 'c', 1000) }).messages, 200);

  // Re-sending an identical chunk upserts instead of duplicating.
  const again = androidData.ingest(session, { messages: messages(200, 'b') });
  assert.equal(again.messages, 0);
  assert.equal(again.duplicates, 200);
  assert.equal(androidData.summary().totals.messages, 400);
  db.close();
});


test('WhatsApp notification contract accepts both packages, rejects other apps and deduplicates', async () => {
  const { db, logs, events } = await setup();
  const androidData = createAndroidDataService({ db, logs, events });
  const devices = createDeviceService({ db, logs, events, autoApprove: true });
  const registered = devices.register({ deviceUuid: 'android-whatsapp-001', deviceName: 'هاتف WhatsApp' });
  const session = { deviceId: registered.device.id };
  const item = {
    notificationId: 'wa-1', fingerprint: 'fp-wa-1', packageName: 'com.whatsapp', source: 'whatsapp',
    sender: 'عميل', title: 'عميل', text: 'أهلًا', arrivalTime: 1700000000000,
    groupKey: null, isMessage: true, previewAvailable: true
  };
  const business = { ...item, notificationId: 'wab-1', fingerprint: 'fp-wab-1', packageName: 'com.whatsapp.w4b', source: 'whatsapp_business', previewAvailable: false, text: null };
  assert.equal(androidData.ingest(session, { whatsappNotifications: [item, business] }).whatsappNotifications, 2);
  assert.equal(androidData.ingest(session, { whatsappNotifications: [item] }).duplicates, 1);
  assert.throws(() => androidData.ingest(session, { whatsappNotifications: [{ ...item, notificationId: 'bad', fingerprint: 'bad', packageName: 'com.android.mms' }] }), /WhatsApp/);
  const rows = androidData.list('whatsappNotifications').items;
  assert.deepEqual(rows.map((row) => row.source).sort(), ['whatsapp', 'whatsapp_business']);
  assert.equal(rows.find((row) => row.source === 'whatsapp_business').previewAvailable, false);
  db.close();
});

test('Android notifications dedupe by content when arrival and source ids change', async () => {
  const { db, logs, events } = await setup();
  const androidData = createAndroidDataService({ db, logs, events });
  const devices = createDeviceService({ db, logs, events, autoApprove: true });
  const registered = devices.register({ deviceUuid: 'android-dedupe-001', deviceName: 'هاتف التكرار' });
  const session = { deviceId: registered.device.id };
  const base = {
    packageName: 'com.whatsapp', source: 'whatsapp', sender: 'عميل', title: 'عميل', text: 'رسالة مكررة',
    groupKey: 'g1', isMessage: true, previewAvailable: true
  };
  const first = androidData.ingest(session, { whatsappNotifications: [{ ...base, notificationId: 'n1', fingerprint: 'f1', arrivalTime: 1700000000000 }] });
  assert.equal(first.whatsappNotifications, 1);
  const sameBucket = androidData.ingest(session, { whatsappNotifications: [{ ...base, notificationId: 'n2', fingerprint: 'f2', arrivalTime: 1700000060000 }] });
  assert.equal(sameBucket.whatsappNotifications, 0);
  assert.equal(sameBucket.duplicates, 1);
  const later = androidData.ingest(session, { whatsappNotifications: [{ ...base, notificationId: 'n3', fingerprint: 'f3', arrivalTime: 1700000700000 }] });
  assert.equal(later.whatsappNotifications, 1);
  const rows = androidData.list('whatsappNotifications').items;
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.timestamp).sort(), ['1700000060000', '1700000700000']);
  db.close();
});

test('migration 35 removes duplicate Android notifications and recovers arrival time', async () => {
  const { db } = await setup();
  const createdAt = '2026-12-30T19:00:00.000Z';
  db.run(
    'INSERT INTO android_devices (device_uuid, device_name, platform, status, approval_status, registered_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
    ['android-dedupe-migration', 'هاتف الترحيل', 'android', 'active', 'approved', createdAt, createdAt, createdAt]
  );
  const deviceId = db.get('SELECT id FROM android_devices WHERE device_uuid = ?', ['android-dedupe-migration']).id;
  const insert = (sourceId, text, fingerprint) => db.run(
    `INSERT INTO android_notifications
      (device_id, source_id, package_name, source, sender, title, text, group_key, notification_timestamp, created_at, updated_at, fingerprint)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [deviceId, sourceId, 'com.whatsapp', 'whatsapp', 'عميل', 'عميل', text, 'g1', null, createdAt, createdAt, fingerprint]
  );
  insert('com.whatsapp:1:tag:1700000000000', 'نص مكرر', 'fp-1');
  insert('com.whatsapp:1:tag:1700000060000', 'نص مكرر', 'fp-2');
  insert('com.whatsapp:1:tag:1700000700000', 'نص مكرر', 'fp-3');
  insert('manual-1', 'نص يدوي', 'fp-4');
  for (const sourceId of ['contact-1', 'contact-2']) {
    db.run(
      'INSERT INTO android_contacts (device_id, source_id, display_name, phone_number, normalized_phone, created_at, updated_at) VALUES (?,?,?,?,?,?,?)',
      [deviceId, sourceId, 'اسم', '0500000000', '0500000000', createdAt, createdAt]
    );
  }
  for (const sourceId of ['message-1', 'message-2']) {
    db.run(
      'INSERT INTO android_messages (device_id, source_id, address, body, message_type, message_timestamp, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
      [deviceId, sourceId, '+966500000000', 'نص', '1', '1700000000000', createdAt, createdAt]
    );
  }
  for (const sourceId of ['call-1', 'call-2']) {
    db.run(
      'INSERT INTO android_calls (device_id, source_id, phone_number, call_type, duration_seconds, call_timestamp, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
      [deviceId, sourceId, '+966500000000', '1', '10', '1700000000000', createdAt, createdAt]
    );
  }
  db.run('DELETE FROM schema_migrations WHERE version = 35');
  db.applyMigrations();
  const rows = db.all('SELECT * FROM android_notifications ORDER BY id');
  assert.equal(rows.length, 3);
  const repeated = rows.filter((row) => row.text === 'نص مكرر');
  assert.deepEqual(repeated.map((row) => row.notification_timestamp).sort(), ['1700000000000', '1700000700000']);
  assert.deepEqual(repeated.map((row) => row.fingerprint).sort(), [
    'com.whatsapp|whatsapp|عميل|عميل|نص مكرر|g1|2833333',
    'com.whatsapp|whatsapp|عميل|عميل|نص مكرر|g1|2833334'
  ]);
  const manual = rows.find((row) => row.text === 'نص يدوي');
  assert.equal(manual.notification_timestamp, createdAt);
  assert.equal(manual.fingerprint, 'com.whatsapp|whatsapp|عميل|عميل|نص يدوي|g1|na');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM android_contacts').n, 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM android_messages').n, 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM android_calls').n, 1);
  db.close();
});

test('Android data list and summary collapse duplicates across devices', async () => {
  const { db, logs, events } = await setup();
  const androidData = createAndroidDataService({ db, logs, events });
  const devices = createDeviceService({ db, logs, events, autoApprove: true });
  const first = devices.register({ deviceUuid: 'android-cross-a', deviceName: 'هاتف أ' });
  const second = devices.register({ deviceUuid: 'android-cross-b', deviceName: 'هاتف ب' });
  const contact = { contactId: 'c1', displayName: 'اسم', phoneNumber: '0500000000', normalizedPhone: '0500000000' };
  const message = { messageId: 'm1', address: '+966500000000', body: 'نص', messageType: '1', messageTimestamp: '1700000000000' };
  const call = { callId: 'k1', phoneNumber: '+966500000000', callType: '1', durationSeconds: '10', callTimestamp: '1700000000000' };
  const notification = {
    notificationId: 'n1', packageName: 'com.whatsapp', source: 'whatsapp', sender: 'عميل', title: 'عميل',
    text: 'نص', groupKey: 'g1', isMessage: true, previewAvailable: true, arrivalTime: 1700000000000
  };
  androidData.ingest({ deviceId: first.device.id }, { contacts: [contact], messages: [message], calls: [call], whatsappNotifications: [notification] });
  androidData.ingest({ deviceId: second.device.id }, { contacts: [contact], messages: [message], calls: [call], whatsappNotifications: [{ ...notification, notificationId: 'n2' }] });
  const summary = androidData.summary();
  assert.equal(summary.totals.contacts, 1);
  assert.equal(summary.totals.messages, 1);
  assert.equal(summary.totals.calls, 1);
  assert.equal(summary.totals.notifications, 1);
  assert.equal(androidData.list('contacts').items.length, 1);
  assert.equal(androidData.list('messages').items.length, 1);
  assert.equal(androidData.list('calls').items.length, 1);
  assert.equal(androidData.list('notifications').items.length, 1);
  assert.equal(androidData.list('contacts', { deviceId: first.device.id }).items.length, 1);
  assert.equal(androidData.list('contacts', { deviceId: second.device.id }).items.length, 1);
  db.close();
});

test('Android device authentication is isolated, short-lived and rotates credentials', async () => {
  const { db, logs, events } = await setup();
  const deviceAuth = createDeviceAuthService({ db, config, logs, events });
  const devices = createDeviceService({ db, logs, events, deviceAuth });
  const pending = devices.register({ deviceUuid: 'android-auth-001', deviceName: 'هاتف المصادقة' });
  assert.throws(() => deviceAuth.authenticate('android-auth-001', 'not-issued'), /غير صالح/);
  const approval = devices.approve(pending.device.id, { id: 1 });
  const paired = devices.pair('android-auth-001', approval.pairingCode);
  const authenticated = deviceAuth.authenticate('android-auth-001', paired.credential);
  assert.match(authenticated.token, /^[A-Za-z0-9_-]{30,}$/);
  assert.equal(deviceAuth.authenticateSession(authenticated.token).deviceId, pending.device.id);
  assert.throws(() => deviceAuth.authenticateSession(security.newToken()), /غير صالحة/);

  const renewed = deviceAuth.renew(pending.device.id, authenticated.token);
  assert.match(renewed.credential, /^[A-Za-z0-9_-]{30,}$/);
  assert.notEqual(renewed.credential, paired.credential);
  assert.throws(() => deviceAuth.authenticateSession(authenticated.token), /غير صالحة/);
  assert.equal(deviceAuth.authenticateSession(renewed.token).deviceId, pending.device.id);
  assert.throws(() => deviceAuth.authenticate('android-auth-001', paired.credential), /غير صالح/);

  devices.setStatus(pending.device.id, 'disabled', { id: 1 });
  assert.throws(() => deviceAuth.authenticateSession(renewed.token), /غير صالحة|معطل/);
  db.close();
});

test('Android heartbeat updates presence and throttles repeated updates', async () => {
  const { db, logs, events } = await setup();
  const deviceAuth = createDeviceAuthService({ db, config, logs, events });
  const devices = createDeviceService({ db, logs, events, deviceAuth });
  const pending = devices.register({ deviceUuid: 'android-heartbeat-001', deviceName: 'هاتف النبض' });
  const approval = devices.approve(pending.device.id, { id: 1 });
  const paired = devices.pair(pending.device.deviceUuid, approval.pairingCode);
  const session = deviceAuth.authenticate(pending.device.deviceUuid, paired.credential);

  const first = deviceAuth.heartbeat(session.token, {
    appVersion: '1.2.0', osVersion: '14',
    whatsappAccessibilityEnabled: true,
    whatsappAccessibilityPackage: 'com.whatsapp.w4b'
  });
  assert.equal(first.accepted, true);
  assert.equal(first.throttled, false);
  assert.equal(first.device.appVersion, '1.2.0');
  assert.equal(first.device.osVersion, '14');
  assert.equal(first.device.whatsappAccessibilityEnabled, true);
  assert.equal(first.device.whatsappAccessibilityPackage, 'com.whatsapp.w4b');
  assert.ok(first.device.whatsappAccessibilitySeenAt);
  const second = deviceAuth.heartbeat(session.token, { appVersion: '1.2.1', osVersion: '15' });
  assert.equal(second.accepted, true);
  assert.equal(second.throttled, true);
  assert.equal(second.device.appVersion, '1.2.0');
  assert.equal(second.device.whatsappAccessibilityEnabled, true);
  const rejectedPackage = deviceAuth.heartbeat(session.token, {
    whatsappAccessibilityEnabled: true,
    whatsappAccessibilityPackage: 'com.whatsapp'
  });
  assert.equal(rejectedPackage.device.whatsappAccessibilityEnabled, true, 'throttled status remains last accepted state');
  assert.equal(db.get('SELECT whatsapp_accessibility_package FROM android_devices WHERE id = ?', [pending.device.id]).whatsapp_accessibility_package, 'com.whatsapp.w4b');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM android_device_sessions').n, 1);
  db.close();
});

test('Android read-only sync paginates snapshots and acknowledges cursors idempotently', async () => {
  const { db, logs, events } = await setup();
  const sync = createSyncService({ db });
  const deviceAuth = createDeviceAuthService({ db, config, logs, events });
  const devices = createDeviceService({ db, logs, events, deviceAuth });
  const registered = devices.register({ deviceUuid: 'android-sync-001', deviceName: 'هاتف المزامنة' });
  devices.approve(registered.device.id, { id: 1 });
  db.run("UPDATE android_devices SET sync_scope = 'all' WHERE id = ?", [registered.device.id]);
  db.run("INSERT INTO customers (name, phone, created_at, updated_at) VALUES ('عميل المزامنة','sync-1','now','now')");

  const first = sync.pull(registered.device.id, null, 1);
  assert.equal(first.mode, 'snapshot');
  assert.equal(first.customers.length, 1);
  assert.match(first.cursor, /^[A-Za-z0-9_-]+$/);
  assert.equal(sync.ack(registered.device.id, first.cursor).acknowledged, true);
  assert.equal(sync.ack(registered.device.id, first.cursor).acknowledged, true);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM android_sync_acks').n, 1);

  sync.record('customer', 1, { id: 1, name: 'عميل محدث' });
  let next = first;
  while (next.hasMore) next = sync.pull(registered.device.id, next.cursor, 1);
  const incremental = sync.pull(registered.device.id, next.cursor, 10);
  assert.equal(incremental.mode, 'changes');
  assert.equal(incremental.changes.length, 1);
  assert.equal(incremental.changes[0].entityType, 'customer');
  db.close();
});

test('Android sync defaults to the device own scope and hides unrelated customers', async () => {
  const { db, logs, events } = await setup();
  const sync = createSyncService({ db });
  const deviceAuth = createDeviceAuthService({ db, config, logs, events });
  const devices = createDeviceService({ db, logs, events, deviceAuth });
  const first = devices.register({ deviceUuid: 'android-scope-001', deviceName: 'هاتف أول' });
  const second = devices.register({ deviceUuid: 'android-scope-002', deviceName: 'هاتف ثان' });
  devices.approve(first.device.id, { id: 1 });
  devices.approve(second.device.id, { id: 1 });
  db.run("INSERT INTO customers (name, phone, created_at, updated_at) VALUES ('عميل الهاتف الأول','0501111111','now','now')");
  db.run("INSERT INTO customers (name, phone, created_at, updated_at) VALUES ('عميل الهاتف الثاني','0502222222','now','now')");
  db.run("INSERT INTO android_contacts (device_id, source_id, display_name, phone_number, created_at, updated_at) VALUES (?,?,?,?,?,?)", [first.device.id, 'c1', 'عميل الهاتف الأول', '0501111111', 'now', 'now']);

  const page = sync.pull(first.device.id, null, 50);
  assert.equal(page.customers.length, 1);
  assert.equal(page.customers[0].name, 'عميل الهاتف الأول');
  const other = sync.pull(second.device.id, null, 50);
  assert.equal(other.customers.length, 0);
  db.close();
});

test('Android message writes are idempotent per device and client message id', async () => {
  const { db, logs, events } = await setup();
  const messaging = createMessagingService({ db, logs, events });
  const androidMessages = createAndroidMessagesService({ db, messaging, logs });
  const devices = createDeviceService({ db, logs, events });
  const registered = devices.register({ deviceUuid: 'android-write-001', deviceName: 'هاتف الكتابة' });
  const conversation = messaging.inbound({ channelId: null, phone: 'write-1', name: 'عميل الكتابة', text: 'رسالة سابقة' }).conversation;
  const session = { deviceId: registered.device.id };

  const first = androidMessages.send(session, conversation.id, { clientMessageId: 'client-001', text: 'رسالة Android' });
  const duplicate = androidMessages.send(session, conversation.id, { clientMessageId: 'client-001', text: 'رسالة مختلفة' });
  assert.equal(first.duplicate, false);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.message.id, first.message.id);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM messages WHERE content = 'رسالة Android'").n, 1);
  assert.throws(() => androidMessages.send(session, conversation.id, { clientMessageId: 'bad id', text: 'مرفوضة' }), /غير صالحة/);
  db.close();
});

test('TOTP setup encrypts secret and protects login until valid code is supplied', async () => {
  const { db, logs, events } = await setup();
  const key = Buffer.alloc(32, 9);
  const auth = createAuthService({ db, config, logs, events, key });
  const employee = db.get("SELECT id FROM employees WHERE username = 'admin'");
  const setupResult = auth.setupTotp(employee.id);
  assert.match(setupResult.secret, /^[A-Z2-7]+$/);
  assert.match(db.get('SELECT totp_secret FROM employees WHERE id = ?', [employee.id]).totp_secret, /^v1:/);
  const code = security.totpCode(setupResult.secret);
  assert.equal(auth.enableTotp(employee.id, code).enabled, true);
  assert.throws(() => auth.login('admin', 'AdminPass1!'), /المصادقة الثنائية/);
  const session = auth.login('admin', 'AdminPass1!', { totpCode: security.totpCode(setupResult.secret) });
  assert.equal(session.user.username, 'admin');
  assert.equal(auth.disableTotp(employee.id, null, 'AdminPass1!').enabled, false);
  db.close();
});

test('role permissions are enforced', async () => {
  const { db, logs, events } = await setup();
  const auth = createAuthService({ db, config, logs, events });
  const agent = auth.login('admin', 'AdminPass1!');
  auth.requirePermission(auth.authenticate(agent.token), 'employees.manage');
  db.run("INSERT INTO employees (name, username, password_hash, role, status, created_at) VALUES ('موظف','agent',?,'support','active','now')", [security.hashPassword('AgentPass1!')]);
  const agentSession = auth.login('agent', 'AgentPass1!');
  assert.throws(() => auth.requirePermission(auth.authenticate(agentSession.token), 'employees.manage'), /صلاحية/);
  db.close();
});

test('inbound message creates customer and conversation, assignment and handoff', async () => {
  const { db, logs, events } = await setup();
  const messaging = createMessagingService({ db, logs, events });
  const result = messaging.inbound({ channelId: null, phone: '970123456', name: 'سامي', text: 'أبحث عن هاتف' });
  assert.equal(result.conversation.customer_id, result.customer.id);
  const again = messaging.inbound({ channelId: null, phone: '970123456', name: 'سامي', text: 'سؤال آخر' });
  assert.equal(again.conversation.id, result.conversation.id);
  messaging.addMessage(result.conversation.id, 'assistant', 'مرحبًا');
  assert.equal(messaging.getConversation(result.conversation.id).messages.length, 3);

  db.run("INSERT INTO employees (name, username, password_hash, role, status, created_at) VALUES ('وكيل','agent2',?,'support','active','now')", [security.hashPassword('AgentPass1!')]);
  const employeeId = db.lastId();
  const assigned = messaging.assign(result.conversation.id, employeeId);
  assert.equal(assigned.assigneeId, employeeId);
  assert.equal(assigned.status, 'assigned');

  const handoff = messaging.handoff(result.conversation.id, 'طلب العميل');
  assert.equal(handoff.aiEnabled, false);
  assert.equal(handoff.status, 'pending');
  db.close();
});

test('backup create, restore and delete', async () => {
  const { dir, db, logs } = await setup();
  const backup = createBackupService({ db, dataDir: dir, logs });
  db.run("INSERT INTO customers (name, phone, created_at, updated_at) VALUES ('قبل','111','now','now')");
  const created = backup.createBackup('test');
  assert.ok(fs.existsSync(path.join(backup.backupDir, created.filename)));
  db.run("DELETE FROM customers");
  backup.restoreBackup(created.filename);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM customers').n, 1);
  backup.deleteBackup(backup.listBackups()[0].id);
  assert.equal(backup.listBackups().length, 0);
  db.close();
});

test('local knowledge documents can be saved, searched, updated and backed up', async () => {
  const { dir, db, logs } = await setup();
  const store = createStoreService({
    db,
    logs,
    admin: { getConnectionSettings: () => ({}), getStoreSecret: () => null },
    bridge: {}
  });
  const created = store.saveKnowledgeDocument({ title: 'سياسة الشحن', kind: 'shipping', content: 'الشحن داخل صنعاء خلال يومين.' });
  assert.equal(created.title, 'سياسة الشحن');
  assert.equal(store.knowledgeStatus().documents, 1);
  assert.equal(store.searchLocalKnowledge('صنعاء')[0].id, created.id);
  const updated = store.saveKnowledgeDocument({ id: created.id, title: 'سياسة الشحن المحدثة', kind: 'shipping', content: 'الشحن داخل صنعاء خلال 24 ساعة.' });
  assert.equal(updated.title, 'سياسة الشحن المحدثة');
  const backup = createBackupService({ db, dataDir: dir, logs });
  const snapshot = backup.createBackup('knowledge-test');
  db.run('DELETE FROM knowledge_documents');
  backup.restoreBackup(snapshot.filename);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM knowledge_documents').n, 1);
  store.deleteKnowledgeDocument(created.id);
  assert.equal(store.knowledgeStatus().documents, 0);
  db.close();
});

test('cart cleanup removes expired guest sessions but keeps recent sessions', async () => {
  const { db, logs } = await setup();
  const store = createStoreService({
    db,
    logs,
    config: { maintenance: { cartRetentionDays: 7 } },
    admin: { getConnectionSettings: () => ({}), getStoreSecret: () => null },
    bridge: {}
  });
  const old = new Date(Date.now() - 8 * 86400000).toISOString();
  const recent = new Date(Date.now() - 2 * 86400000).toISOString();
  db.run('INSERT INTO cart_sessions (id, conversation_id, remote_session, created_at, updated_at) VALUES (?,?,?,?,?)', ['old-cart', null, 'old-guest', old, old]);
  db.run('INSERT INTO cart_sessions (id, conversation_id, remote_session, created_at, updated_at) VALUES (?,?,?,?,?)', ['recent-cart', null, 'recent-guest', recent, recent]);
  const result = store.cleanupCartSessions();
  assert.equal(result.deleted, 1);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM cart_sessions WHERE id = 'old-cart'").n, 0);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM cart_sessions WHERE id = 'recent-cart'").n, 1);
  db.close();
});

test('duplicate provider inbound messages are ignored', async () => {
  const { db, logs, events } = await setup();
  const messaging = createMessagingService({ db, logs, events });
  const first = messaging.inbound({
    channelId: 7, phone: '970999', name: 'عميل', text: 'رسالة',
    meta: { providerMessageId: 'wamid-123', source: 'whatsapp_cloud' }
  });
  const duplicate = messaging.inbound({
    channelId: 7, phone: '970999', name: 'عميل', text: 'رسالة',
    meta: { providerMessageId: 'wamid-123', source: 'whatsapp_cloud' }
  });
  assert.equal(first.duplicate, undefined);
  assert.equal(duplicate.duplicate, true);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM messages').n, 1);
  db.close();
});

test('logs redact sensitive fields and bearer credentials', async () => {
  const { db, logs } = await setup();
  logs.warn('test', 'Authorization: Bearer abc123 secret=hidden', {
    accessToken: 'token-value', safe: 'visible'
  });
  const row = db.get('SELECT message, meta FROM logs ORDER BY id DESC LIMIT 1');
  assert.match(row.message, /REDACTED/);
  assert.doesNotMatch(row.message, /abc123|hidden/);
  assert.match(row.meta, /REDACTED/);
  assert.match(row.meta, /visible/);
  db.close();
});

test('backup retention keeps the configured number of snapshots', async () => {
  const { dir, db, logs } = await setup();
  const backup = createBackupService({ db, dataDir: dir, logs, keep: 2 });
  backup.createBackup('one');
  backup.createBackup('two');
  backup.createBackup('three');
  assert.equal(backup.listBackups().length, 2);
  db.close();
});

test('report summary exports Arabic-safe CSV', async () => {
  const { db, logs, events } = await setup();
  const admin = createAdminService({ db, config: { store: {}, server: {} }, key: Buffer.alloc(32, 4), logs, events });
  const csv = admin.reportCsv(1);
  assert.ok(csv.startsWith('\uFEFFالتاريخ,المحادثات,الرسائل'));
  assert.match(csv, /\r\n/);
  db.close();
});

test('attachment validation rejects mismatched and oversized files', () => {
  assert.equal(validateAttachment({ name: 'photo.png', mimeType: 'image/png', size: 100 }).valid, true);
  assert.equal(validateAttachment({ name: 'photo.jpg', mimeType: 'image/png', size: 100 }).valid, false);
  assert.equal(validateAttachment({ name: 'file.pdf', mimeType: 'application/pdf', size: 11 * 1024 * 1024 }).valid, false);
});

test('AI prompt versions can be saved and activated', async () => {
  const { db, logs, events } = await setup();
  const admin = createAdminService({ db, config: { store: {}, server: {} }, key: Buffer.alloc(32, 4), logs, events });
  admin.saveAiPrompt({ content: 'تعليمات الإصدار الأول للمساعد والمتجر.' });
  admin.saveAiPrompt({ content: 'تعليمات الإصدار الثاني للمساعد والمتجر.' });
  assert.equal(admin.listAiPrompts().versions.length, 2);
  admin.activateAiPrompt(1);
  assert.match(admin.getActiveAiPrompt(), /الأول/);
  db.close();
});
