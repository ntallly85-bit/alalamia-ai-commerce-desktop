'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('../src/backend/db');
const { createLogService } = require('../src/backend/services/logs');
const { createDeviceService } = require('../src/backend/services/devices');
const { createDeviceAuthService } = require('../src/backend/services/device-auth');
const { createDeviceProvisioningService, isPrivateIp } = require('../src/backend/services/device-provisioning');

function makeConfig(overrides = {}) {
  return {
    server: { deviceSessionMinutes: 30, heartbeatMinIntervalSec: 0 },
    androidConnection: {
      externalBaseUrl: null,
      zeroTouch: {
        enabled: true,
        mode: 'auto-lan',
        trustProxy: false,
        trustedProxies: ['127.0.0.1', '::1'],
        maxDevicesPerIp: 5,
        registrationsPerHourPerIp: 20,
        accessTokenMinutes: 60,
        refreshTokenDays: 90,
        challengeSeconds: 60,
        ...overrides
      }
    }
  };
}

async function setup(overrides) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-zerotouch-'));
  const db = await new Database(dir).init();
  const config = makeConfig(overrides);
  const logs = createLogService({ db });
  const events = { emit: () => {} };
  const deviceAuth = createDeviceAuthService({ db, config, logs, events });
  const devices = createDeviceService({ db, logs, events, deviceAuth });
  const provisioning = createDeviceProvisioningService({ db, config, logs, events });
  return { db, config, devices, deviceAuth, provisioning };
}

function newKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return {
    publicKeyBase64: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privateKey,
    sign: (message) => crypto.sign('sha256', Buffer.from(message), privateKey).toString('base64')
  };
}

function provision(provisioning, key, installId, ip = '192.168.1.20') {
  return provisioning.provision({ installId, deviceName: 'Pixel 7', appVersion: '0.2.0', osVersion: '14', publicKey: key.publicKeyBase64 }, { ip });
}

function refresh(provisioning, key, deviceUuid, refreshToken) {
  const challenge = provisioning.challenge({ deviceUuid });
  const signature = key.sign(`ALALAMIA-REFRESH-V1|${deviceUuid}|${challenge.nonce}`);
  return provisioning.refresh({ deviceUuid, refreshToken, nonce: challenge.nonce, signature });
}

test('zero-touch: first launch connects without any user input', async () => {
  const { db, provisioning, deviceAuth } = await setup();
  const key = newKey();
  const result = provision(provisioning, key, 'install-first-0001');

  assert.equal(result.requiresApproval, false);
  assert.equal(result.device.approvalStatus, 'approved');
  assert.equal(result.device.autoApproved, true);
  assert.ok(result.accessToken && result.refreshToken);
  assert.ok(result.scopes.includes('device.data.write'));
  assert.ok(!result.scopes.some((scope) => scope.startsWith('admin')), 'devices never receive admin scopes');
  assert.equal(result.device.keyFingerprint, crypto.createHash('sha256')
    .update(Buffer.from(key.publicKeyBase64, 'base64')).digest('hex'));

  const session = deviceAuth.authenticateSession(result.accessToken);
  assert.equal(session.deviceId, result.device.id);
  db.close();
});

test('zero-touch: device registers once and reuses its identity', async () => {
  const { db, provisioning } = await setup();
  const key = newKey();
  const first = provision(provisioning, key, 'install-once-0001');
  const second = provision(provisioning, key, 'install-once-0001');

  assert.equal(second.device.id, first.device.id);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM android_devices').n, 1);
  assert.notEqual(second.accessToken, first.accessToken);
  db.close();
});

test('zero-touch: re-registering an install id with another key is rejected', async () => {
  const { db, provisioning } = await setup();
  const original = newKey();
  provision(provisioning, original, 'install-hijack-0001');

  const attacker = newKey();
  assert.throws(() => provision(provisioning, attacker, 'install-hijack-0001'), /مفتاح/);
  db.close();
});

test('zero-touch: reinstalling the same stable Android id rotates the key without duplicating the device', async () => {
  const { db, provisioning, deviceAuth } = await setup();
  const original = newKey();
  const first = provision(provisioning, original, 'android-9774d56d682e549c');
  assert.ok(deviceAuth.authenticateSession(first.accessToken));

  const reinstalled = newKey();
  const second = provision(provisioning, reinstalled, 'android-9774d56d682e549c');

  assert.equal(second.device.id, first.device.id);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM android_devices').n, 1);
  assert.throws(() => deviceAuth.authenticateSession(first.accessToken), /جلسة الجهاز غير صالحة/);
  assert.equal(db.get('SELECT device_key_fingerprint FROM android_devices WHERE id = ?', [first.device.id]).device_key_fingerprint,
    crypto.createHash('sha256').update(Buffer.from(reinstalled.publicKeyBase64, 'base64')).digest('hex'));
  db.close();
});

test('zero-touch: public network registrations stay pending without a trusted gateway', async () => {
  const { db, provisioning } = await setup();
  const key = newKey();
  const result = provision(provisioning, key, 'install-public-0001', '203.0.113.9');

  assert.equal(result.requiresApproval, true);
  assert.equal(result.reason, 'untrusted-network');
  assert.equal(result.accessToken, undefined);
  assert.equal(result.device.approvalStatus, 'pending');
  db.close();
});

test('zero-touch: requests through a trusted HTTPS gateway are auto-approved', async () => {
  const { db, provisioning } = await setup({ trustProxy: true, trustedProxies: ['10.0.0.5'] });
  const key = newKey();
  const result = provisioning.provision(
    { installId: 'install-gateway-0001', deviceName: 'Pixel 8', publicKey: key.publicKeyBase64 },
    { ip: '198.51.100.7', viaTrustedProxy: true }
  );
  assert.equal(result.requiresApproval, false);
  assert.equal(result.device.autoApproved, true);
  db.close();
});

test('zero-touch: refresh requires a valid device signature and fresh challenge', async () => {
  const { db, provisioning } = await setup();
  const key = newKey();
  const issued = provision(provisioning, key, 'install-refresh-0001');

  const rotated = refresh(provisioning, key, issued.device.deviceUuid, issued.refreshToken);
  assert.ok(rotated.accessToken);
  assert.notEqual(rotated.accessToken, issued.accessToken);
  assert.notEqual(rotated.refreshToken, issued.refreshToken);

  const wrongKey = newKey();
  assert.throws(() => refresh(provisioning, wrongKey, issued.device.deviceUuid, rotated.refreshToken), /توقيع/);
  db.close();
});

test('zero-touch: a challenge nonce cannot be replayed', async () => {
  const { db, provisioning } = await setup();
  const key = newKey();
  const issued = provision(provisioning, key, 'install-replay-0001');

  const challenge = provisioning.challenge({ deviceUuid: issued.device.deviceUuid });
  const signature = key.sign(`ALALAMIA-REFRESH-V1|${issued.device.deviceUuid}|${challenge.nonce}`);
  const rotated = provisioning.refresh({ deviceUuid: issued.device.deviceUuid, refreshToken: issued.refreshToken, nonce: challenge.nonce, signature });
  assert.throws(
    () => provisioning.refresh({ deviceUuid: issued.device.deviceUuid, refreshToken: rotated.refreshToken, nonce: challenge.nonce, signature }),
    /تحدي/
  );
  db.close();
});

test('zero-touch: revoking a device blocks refresh and re-provisioning', async () => {
  const { db, provisioning, devices } = await setup();
  const key = newKey();
  const issued = provision(provisioning, key, 'install-revoke-0001');

  devices.revoke(issued.device.id, { id: 1 });

  assert.throws(() => refresh(provisioning, key, issued.device.deviceUuid, issued.refreshToken), /محظور|صلاحية|غير صالحة/);
  assert.throws(() => provision(provisioning, key, 'install-revoke-0001'), /محظور/);
  assert.equal(db.get('SELECT refresh_token_hash FROM android_devices WHERE id = ?', [issued.device.id]).refresh_token_hash, null);
  db.close();
});

test('zero-touch: disabled devices lose their sessions and cannot refresh', async () => {
  const { db, provisioning, devices, deviceAuth } = await setup();
  const key = newKey();
  const issued = provision(provisioning, key, 'install-disable-0001');

  devices.setStatus(issued.device.id, 'disabled', { id: 1 });

  assert.throws(() => deviceAuth.authenticateSession(issued.accessToken), /غير صالحة|معطل|مبطل/);
  assert.throws(() => refresh(provisioning, key, issued.device.deviceUuid, issued.refreshToken), /غير صالحة/);
  db.close();
});

test('zero-touch: registration attempts are rate limited per address', async () => {
  const { db, provisioning } = await setup({ registrationsPerHourPerIp: 2 });
  provision(provisioning, newKey(), 'install-rate-0001');
  provision(provisioning, newKey(), 'install-rate-0002');
  assert.throws(() => provision(provisioning, newKey(), 'install-rate-0003'), /محاولات التسجيل/);
  db.close();
});

test('zero-touch: per-address device limit falls back to manual approval', async () => {
  const { db, provisioning } = await setup({ maxDevicesPerIp: 2 });
  provision(provisioning, newKey(), 'install-limit-0001');
  provision(provisioning, newKey(), 'install-limit-0002');
  const third = provision(provisioning, newKey(), 'install-limit-0003');
  assert.equal(third.requiresApproval, true);
  assert.equal(third.reason, 'device-limit-reached');
  db.close();
});

test('zero-touch: manual mode never auto-approves', async () => {
  const { db, provisioning } = await setup({ mode: 'manual' });
  const result = provision(provisioning, newKey(), 'install-manual-0001');
  assert.equal(result.requiresApproval, true);
  assert.equal(result.reason, 'manual-approval-required');
  db.close();
});

test('zero-touch: non-EC public keys are rejected', async () => {
  const { db, provisioning } = await setup();
  const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const base64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  assert.throws(
    () => provisioning.provision({ installId: 'install-rsa-0001', deviceName: 'RSA', publicKey: base64 }, { ip: '192.168.1.20' }),
    /EC P-256/
  );
  db.close();
});

test('zero-touch: heartbeat updates last seen for provisioned devices', async () => {
  const { db, provisioning, deviceAuth } = await setup();
  const key = newKey();
  const issued = provision(provisioning, key, 'install-heartbeat-0001');
  const result = deviceAuth.heartbeat(issued.accessToken, { appVersion: '0.2.1', osVersion: '14' });
  assert.equal(result.accepted, true);
  assert.equal(result.device.appVersion, '0.2.1');
  db.close();
});

test('zero-touch: private address detection covers LAN ranges but not loopback', () => {
  for (const ip of ['192.168.1.5', '10.1.2.3', '172.16.0.9', '169.254.1.1', 'fd00::1', 'fe80::1', '::ffff:192.168.0.7']) {
    assert.equal(isPrivateIp(ip), true, `${ip} should be private`);
  }
  for (const ip of ['127.0.0.1', '::1', 'localhost', '8.8.8.8', '203.0.113.9', '172.32.0.1', '2001:db8::1']) {
    assert.equal(isPrivateIp(ip), false, `${ip} should be public`);
  }
});

test('zero-touch: loopback reverse-proxy traffic stays pending without an explicitly trusted proxy', async () => {
  const { db, provisioning } = await setup({ trustProxy: false });
  const result = provision(provisioning, newKey(), 'android-proxy0001', '127.0.0.1');
  assert.equal(result.requiresApproval, true);
  assert.equal(result.reason, 'untrusted-network');
  assert.equal(result.device.approvalStatus, 'pending');
  db.close();
});

test('zero-touch: forwarded headers are ignored unless the proxy is trusted', async () => {
  const { db, provisioning, config } = await setup({ trustProxy: false, trustedProxies: ['127.0.0.1'] });
  const untrusted = provisioning.resolveClient({ socket: { remoteAddress: '192.168.1.9' }, headers: { 'x-forwarded-for': '203.0.113.9' } });
  assert.equal(untrusted.ip, '192.168.1.9');
  assert.equal(untrusted.viaTrustedProxy, false);

  config.androidConnection.zeroTouch.trustProxy = true;
  const trusted = provisioning.resolveClient({ socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: { 'x-forwarded-for': '203.0.113.9' } });
  assert.equal(trusted.ip, '203.0.113.9');
  assert.equal(trusted.viaTrustedProxy, true);
  db.close();
});

test('zero-touch: two phones sharing one install id do not kick each other off', async () => {
  const { db, provisioning, deviceAuth } = await setup();
  const phoneOne = newKey();
  const first = provision(provisioning, phoneOne, 'android-shared0001', '192.168.1.20');
  assert.ok(deviceAuth.authenticateSession(first.accessToken));

  // A second physical phone with the same ANDROID_ID registers from another address seconds later.
  const phoneTwo = newKey();
  assert.throws(() => provision(provisioning, phoneTwo, 'android-shared0001', '192.168.1.77'),
    (error) => error.code === 'DEVICE_ID_CONFLICT' && error.status === 409);
  // The first phone keeps its session and refresh token.
  assert.ok(deviceAuth.authenticateSession(first.accessToken));
  const challenge = provisioning.challenge({ deviceUuid: 'android-shared0001' });
  const refreshed = provisioning.refresh({ deviceUuid: 'android-shared0001', refreshToken: first.refreshToken, nonce: challenge.nonce, signature: phoneOne.sign(`ALALAMIA-REFRESH-V1|android-shared0001|${challenge.nonce}`) });
  assert.ok(refreshed.accessToken);
  db.close();
});

test('zero-touch: a reinstall from the same address still rotates the key in place', async () => {
  const { db, provisioning } = await setup();
  const first = provision(provisioning, newKey(), 'android-reinstall01', '192.168.1.20');
  const second = provision(provisioning, newKey(), 'android-reinstall01', '192.168.1.20');
  assert.equal(second.device.id, first.device.id);
  db.close();
});
