'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('../src/backend/db');
const security = require('../src/backend/security');
const { createLogService } = require('../src/backend/services/logs');
const { createDeviceService } = require('../src/backend/services/devices');
const { createDeviceAuthService } = require('../src/backend/services/device-auth');
const { createAndroidPushTokenService } = require('../src/backend/services/android-push-tokens');

const config = { server: { deviceSessionMinutes: 30, heartbeatMinIntervalSec: 10 } };

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-stage11-'));
  const db = await new Database(dir).init();
  const logs = createLogService({ db });
  const events = { emit: () => {} };
  const deviceAuth = createDeviceAuthService({ db, config, logs, events });
  const pushTokens = createAndroidPushTokenService({ db, logs, events });
  const devices = createDeviceService({ db, logs, events, deviceAuth, pushTokens });
  return { db, devices, deviceAuth, pushTokens };
}

test('stage 10: FCM registration is optional, session-bound, hash-only, replaceable and deletable', async () => {
  const { db, devices, deviceAuth, pushTokens } = await setup();
  const pending = devices.register({ deviceUuid: 'stage10-device-001', deviceName: 'قبول FCM' });
  assert.throws(() => pushTokens.register(pending.device.id, 'f'.repeat(40)), /غير معتمد/);
  const approval = devices.approve(pending.device.id, { id: 1 });
  const paired = devices.pair(pending.device.deviceUuid, approval.pairingCode);
  const session = deviceAuth.authenticate(pending.device.deviceUuid, paired.credential);
  const token = 'fcm-token-value-that-must-not-be-stored-001';
  const deviceId = pending.device.id;
  assert.deepEqual(pushTokens.register(deviceId, token), { registered: true, provider: 'fcm' });
  const stored = db.get('SELECT * FROM android_device_push_tokens WHERE device_id = ?', [deviceId]);
  assert.equal(stored.provider, 'fcm');
  assert.equal(stored.token_hash, security.sha256(token));
  assert.notEqual(stored.token_hash, token);
  assert.equal(Object.prototype.hasOwnProperty.call(stored, 'token'), false);
  const replacement = `${token}-replacement`;
  pushTokens.register(deviceId, replacement);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM android_device_push_tokens WHERE device_id = ?', [deviceId]).n, 1);
  assert.equal(pushTokens.remove(deviceId, replacement).removed, true);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM android_device_push_tokens WHERE device_id = ?', [deviceId]).n, 0);
  db.close();
});

test('stage 11: automatic registration, approval, disable and revoke invalidate access and tokens', async () => {
  const { db, devices, deviceAuth, pushTokens } = await setup();
  const pending = devices.register({ deviceUuid: 'stage11-device-001', deviceName: 'قبول دورة الحياة' });
  assert.equal(pending.requiresApproval, true);
  const approval = devices.approve(pending.device.id, { id: 1 });
  const paired = devices.pair(pending.device.deviceUuid, approval.pairingCode);
  const session = deviceAuth.authenticate(pending.device.deviceUuid, paired.credential);
  const deviceId = pending.device.id;
  pushTokens.register(deviceId, 'fcm-stage11-token-001-abcdefghijklmnopqrstuvwxyz');
  devices.setStatus(deviceId, 'disabled', { id: 1 });
  assert.throws(() => deviceAuth.authenticateSession(session.token), /غير صالحة|معطل/);
  devices.setStatus(deviceId, 'active', { id: 1 });
  const renewed = deviceAuth.authenticate(session.device.deviceUuid, paired.credential);
  devices.revoke(renewed.device.id, { id: 1 });
  assert.throws(() => deviceAuth.authenticateSession(renewed.token), /غير صالحة|معطل/);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM android_device_push_tokens WHERE device_id = ?', [renewed.device.id]).n, 0);
  assert.throws(() => devices.register({ deviceUuid: pending.device.deviceUuid, deviceName: 'إعادة غير مسموحة' }), /مبطل/);
  db.close();
});

const androidRoot = process.env.ALALAMIA_ANDROID_ROOT || path.resolve(__dirname, '../../alalamia-ai-commerce-android');
const androidConnection = path.join(androidRoot, 'app/src/main/java/com/alalamia/aicommerce/ConnectionManager.kt');
const androidClient = path.join(androidRoot, 'app/src/main/java/com/alalamia/aicommerce/DeviceApiClient.kt');

test('stage 11: Android local/external connection and secret-protection invariants are present', {
  skip: !fs.existsSync(androidConnection) || !fs.existsSync(androidClient)
    ? `Android checkout not found at ${androidRoot}`
    : false
}, () => {
  const connection = fs.readFileSync(androidConnection, 'utf8');
  const client = fs.readFileSync(androidClient, 'utf8');
  const server = fs.readFileSync(path.join(__dirname, '../src/backend/server.js'), 'utf8');
  assert.match(connection, /BuildConfig\.BACKEND_BASE_URL/);
  assert.match(connection, /require\(local \|\| uri\.scheme == "https"\)/);
  // The Windows hub is reached over the LAN, so private ranges must count as local.
  assert.match(connection, /a == 192 && b == 168/);
  assert.match(connection, /a == 172 && b in 16\.\.31/);
  assert.match(connection, /a == 10\b/);
  assert.match(connection, /healthPath/);
  assert.doesNotMatch(connection, /DatagramSocket|discover\(\)/);
  assert.match(client, /push-token/);
  assert.match(client, /registerFcmToken/);
  assert.match(client, /deleteFcmToken/);
  assert.match(server, /android\/devices\/push-token/);
  assert.match(server, /url\.pathname === '\/api\/v1\/android\/devices\/push-token'/);
  assert.doesNotMatch(client, /google-services|apiKey|private_key|client_email|service_account/i);
  assert.equal(fs.existsSync(path.join(androidRoot, 'app/google-services.json')), false);
});
