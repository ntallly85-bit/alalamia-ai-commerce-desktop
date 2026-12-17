'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { Database } = require('../src/backend/db');
const security = require('../src/backend/security');
const { createChannelsService } = require('../src/backend/services/channels');
const { createCapabilitiesService } = require('../src/backend/services/capabilities');
const { createChannelAdapterRegistry } = require('../src/backend/services/channel-adapters');

test('Android SMS adapter dispatches a real signed command and maps the phone result', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketing-sms-real-'));
  const db = await new Database(dir).init();
  const key = crypto.randomBytes(32);
  const logs = { info() {}, warn() {}, error() {} };
  const events = new EventEmitter();
  const channels = createChannelsService({ db, key, logs, events });
  channels.createChannel({ name: 'SMS Android', type: 'sms', status: 'active', config: { waitSeconds: 3 } });
  const now = new Date().toISOString();
  db.run(`INSERT INTO android_devices (device_uuid, device_name, platform, command_secret, status, approval_status, registered_at, last_seen_at, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`, ['android-real-1', 'هاتف حقيقي', 'android', security.encryptSecret('device-secret', key), 'active', 'approved', now, now, now, now]);
  const device = db.get("SELECT * FROM android_devices WHERE device_uuid='android-real-1'");
  const capabilities = createCapabilitiesService({ db, key, logs, events, store: {}, messaging: {}, channels, purchaseSegments: {}, fcmCampaigns: {} });
  const adapters = createChannelAdapterRegistry({ channels, db, logs, getCapabilities: () => capabilities });
  const sms = adapters.get('sms');
  sms.waitMilliseconds = () => 0;

  const batch = await sms.sendBatch({
    recipients: [{ customerKey: 'user:1', phone: '+967700000001' }],
    message: { body: 'رسالة اختبار عبر الهاتف' },
    task: { approvedBy: 1, liveConfirmedBy: 1 }
  });
  assert.equal(batch.provider, 'android_sms');
  assert.equal(batch.results[0].status, 'queued');
  assert.equal(batch.results[0].deviceId, device.id);
  const command = db.get('SELECT * FROM android_commands WHERE id=?', [batch.results[0].commandId]);
  assert.equal(command.capability, 'device.send_sms');
  assert.equal(command.status, 'queued');
  assert.equal(JSON.parse(command.params).to, '+967700000001');
  assert.match(command.signature, /^[a-f0-9]{64}$/);

  const accepted = capabilities.reportResult(device.id, command.id, {
    status: 'succeeded',
    result: { ok: true, data: { messageId: 'sms-real-1', delivery: 'dispatched', sent: true } }
  });
  assert.equal(accepted.accepted, true);
  const polled = await sms.pollOne({ customerKey: 'user:1', commandId: command.id });
  assert.equal(polled.status, 'sent');
  assert.equal(polled.providerMessageId, 'sms-real-1');
  assert.equal(polled.providerStatus, 'dispatched');
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
});
