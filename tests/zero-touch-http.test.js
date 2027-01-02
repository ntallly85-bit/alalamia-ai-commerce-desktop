'use strict';
process.env.ALALAMIA_DISABLE_AUTO_BOOT = '1'; // supervisor boot timer must not fire after test DB close

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { start } = require('../src/backend');

let app;
let base;

test.before(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-zt-http-'));
  process.env.ALALAMIA_ADMIN_PASSWORD = 'ZeroTouchPass1!';
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    androidConnection: { zeroTouch: { mode: 'auto-any' } }
  }));
  app = await start({ dataDir, port: 0 });
  base = `http://127.0.0.1:${app.address.port}`;
});

test.after(() => app?.stop());

function newKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return {
    publicKeyBase64: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    sign: (message) => crypto.sign('sha256', Buffer.from(message), privateKey).toString('base64')
  };
}

async function call(path, { method = 'POST', body, token } = {}) {
  const response = await fetch(base + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: response.status, json: await response.json() };
}

test('zero-touch HTTP: install -> auto-provision -> heartbeat -> sync pull', async () => {
  const key = newKey();
  const provisioned = await call('/api/v1/android/provision', {
    body: {
      installId: 'http-install-0001',
      deviceName: 'Pixel HTTP',
      platform: 'android',
      appVersion: '0.2.0',
      osVersion: '14',
      publicKey: key.publicKeyBase64,
      keyAlgorithm: 'ES256'
    }
  });
  assert.equal(provisioned.status, 200);
  assert.equal(provisioned.json.data.requiresApproval, false);
  const { accessToken, refreshToken, device } = provisioned.json.data;
  assert.ok(accessToken && refreshToken);
  assert.equal(device.approvalStatus, 'approved');
  assert.equal(device.autoApproved, true);

  const heartbeat = await call('/api/v1/android/devices/heartbeat', {
    body: { appVersion: '0.2.0', osVersion: '14' },
    token: accessToken
  });
  assert.equal(heartbeat.status, 200);
  assert.equal(heartbeat.json.data.accepted, true);

  const sync = await call('/api/v1/android/sync?limit=10', { method: 'GET', token: accessToken });
  assert.equal(sync.status, 200);
});

test('zero-touch HTTP: challenge + signed refresh rotates tokens', async () => {
  const key = newKey();
  const provisioned = await call('/api/v1/android/provision', {
    body: { installId: 'http-install-0002', deviceName: 'Pixel Refresh', publicKey: key.publicKeyBase64 }
  });
  const { device, refreshToken } = provisioned.json.data;

  const challenge = await call('/api/v1/android/devices/challenge', { body: { deviceUuid: device.deviceUuid } });
  assert.equal(challenge.status, 200);
  const nonce = challenge.json.data.nonce;
  const signature = key.sign(`ALALAMIA-REFRESH-V1|${device.deviceUuid}|${nonce}`);

  const refreshed = await call('/api/v1/android/devices/refresh', {
    body: { deviceUuid: device.deviceUuid, refreshToken, nonce, signature }
  });
  assert.equal(refreshed.status, 200);
  assert.ok(refreshed.json.data.accessToken);
  assert.notEqual(refreshed.json.data.accessToken, provisioned.json.data.accessToken);

  const replay = await call('/api/v1/android/devices/refresh', {
    body: { deviceUuid: device.deviceUuid, refreshToken: refreshed.json.data.refreshToken, nonce, signature }
  });
  assert.equal(replay.status, 401);
});

test('zero-touch HTTP: revoked device is rejected on refresh and re-provision', async () => {
  const key = newKey();
  const provisioned = await call('/api/v1/android/provision', {
    body: { installId: 'http-install-0003', deviceName: 'Pixel Revoked', publicKey: key.publicKeyBase64 }
  });
  const { device, refreshToken } = provisioned.json.data;

  app.services.devices.revoke(device.id, { id: 1 });

  const challenge = await call('/api/v1/android/devices/challenge', { body: { deviceUuid: device.deviceUuid } });
  assert.equal(challenge.status, 401);

  const retry = await call('/api/v1/android/devices/refresh', {
    body: { deviceUuid: device.deviceUuid, refreshToken, nonce: 'x', signature: 'y' }
  });
  assert.equal(retry.status, 401);

  const reprovision = await call('/api/v1/android/provision', {
    body: { installId: 'http-install-0003', deviceName: 'Pixel Revoked', publicKey: key.publicKeyBase64 }
  });
  assert.equal(reprovision.status, 409);
});

test('zero-touch HTTP: device tokens cannot reach admin endpoints', async () => {
  const key = newKey();
  const provisioned = await call('/api/v1/android/provision', {
    body: { installId: 'http-install-0004', deviceName: 'Pixel Scope', publicKey: key.publicKeyBase64 }
  });
  const { accessToken } = provisioned.json.data;
  const admin = await call('/api/android/devices', { method: 'GET', token: accessToken });
  assert.equal(admin.status, 401);
});

test('zero-touch HTTP: signed command -> ack -> verified result -> completed AI command', async () => {
  const key = newKey();
  const provisioned = await call('/api/v1/android/provision', {
    body: { installId: 'http-install-cmd-1', deviceName: 'Pixel Commands', publicKey: key.publicKeyBase64 }
  });
  const { accessToken, device } = provisioned.json.data;

  const login = await call('/api/auth/login', { body: { username: 'admin', password: 'ZeroTouchPass1!' } });
  assert.equal(login.status, 200);
  const employeeToken = login.json.data.token;

  const keyResponse = await call('/api/v1/android/devices/command-key', { token: accessToken });
  assert.equal(keyResponse.status, 200);
  const secret = keyResponse.json.data.commandSecret;
  assert.ok(secret);

  const submitted = await call(`/api/android/devices/${device.id}/commands`, {
    token: employeeToken,
    body: { capability: 'device.status', params: {} }
  });
  assert.equal(submitted.status, 200);
  assert.equal(submitted.json.data.status, 'queued');

  const pulled = await call('/api/v1/android/commands', { method: 'GET', token: accessToken });
  assert.equal(pulled.status, 200);
  assert.equal(pulled.json.data.items.length, 1);
  const item = pulled.json.data.items[0];
  const canonical = ['ALAMIA-CMD1', item.id, String(device.id), item.capability, item.paramsHash, item.expiresAt, item.nonce].join('\n');
  assert.equal(item.signature, crypto.createHmac('sha256', secret).update(canonical).digest('hex'));
  assert.equal(crypto.createHash('sha256').update(item.paramsCanonical).digest('hex'), item.paramsHash);

  const ack = await call(`/api/v1/android/commands/${item.id}/ack`, { token: accessToken });
  assert.equal(ack.status, 200);
  const result = await call(`/api/v1/android/commands/${item.id}/result`, {
    token: accessToken,
    body: {
      status: 'succeeded',
      result: { ok: true, data: { model: 'Pixel', battery: { level: 77, charging: false }, network: { type: 'wifi' }, storage: { freeMb: 2048 } } }
    }
  });
  assert.equal(result.status, 200);
  assert.equal(result.json.data.accepted, true);

  const commands = await call('/api/android/commands?limit=5', { method: 'GET', token: employeeToken });
  assert.equal(commands.status, 200);
  assert.equal(commands.json.data.items[0].status, 'succeeded');

  const scoped = await call(`/api/android/devices/${device.id}/sync-scope`, { token: employeeToken, body: { scope: 'all' } });
  assert.equal(scoped.status, 200);
  assert.equal(scoped.json.data.syncScope, 'all');
  const devices = await call('/api/android/devices', { method: 'GET', token: employeeToken });
  assert.equal(devices.json.data.items.find((item) => item.id === device.id).syncScope, 'all');
});
