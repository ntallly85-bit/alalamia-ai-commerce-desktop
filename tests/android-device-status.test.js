'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('../src/backend/db');
const { createLogService } = require('../src/backend/services/logs');
const { createDeviceService, derivePresence, ONLINE_WINDOW_MS } = require('../src/backend/services/devices');
const { createAndroidPushTokenService } = require('../src/backend/services/android-push-tokens');

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-dev-'));
  const db = await new Database(dir).init();
  const logs = createLogService({ db });
  const events = { emit: () => {} };
  return { dir, db, logs, events };
}

test('derivePresence: online within window, offline after, never_seen without heartbeat', () => {
  const nowMs = Date.parse('2026-12-31T10:00:00.000Z');
  assert.equal(derivePresence({}, nowMs), 'never_seen');
  assert.equal(derivePresence({ last_seen_at: '2026-12-31T09:59:00.000Z' }, nowMs), 'online');
  assert.equal(
    derivePresence({ last_seen_at: new Date(nowMs - ONLINE_WINDOW_MS - 1000).toISOString() }, nowMs),
    'offline'
  );
});

test('device list exposes presence and FCM token registration without leaking tokens', async () => {
  const { db, logs, events } = await setup();
  const pushTokens = createAndroidPushTokenService({ db, logs, events });
  const devices = createDeviceService({ db, logs, events, pushTokens });

  const registered = devices.register({ deviceUuid: 'android-status-001', deviceName: 'هاتف الحالة' });
  devices.approve(registered.device.id, { id: 1 });
  // Registration itself stamps last_seen_at; clear it to exercise never_seen.
  db.run('UPDATE android_devices SET last_seen_at = NULL WHERE id = ?', [registered.device.id]);

  let listed = devices.list().find((d) => d.id === registered.device.id);
  assert.equal(listed.presence, 'never_seen');
  assert.equal(listed.pushTokenRegistered, false);

  const token = 'fcm-token-value-that-is-long-enough-1234567890';
  pushTokens.register(registered.device.id, token);

  listed = devices.list().find((d) => d.id === registered.device.id);
  assert.equal(listed.pushTokenRegistered, true);
  assert.equal(JSON.stringify(listed).includes(token), false);

  // Fresh heartbeat timestamp -> online in the status view.
  db.run('UPDATE android_devices SET last_seen_at = ? WHERE id = ?', [new Date().toISOString(), registered.device.id]);
  listed = devices.get(registered.device.id);
  assert.equal(listed.presence, 'online');

  pushTokens.removeForDevice(registered.device.id);
  listed = devices.get(registered.device.id);
  assert.equal(listed.pushTokenRegistered, false);
  db.close();
});
