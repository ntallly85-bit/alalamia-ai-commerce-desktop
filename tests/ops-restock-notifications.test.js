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
const { createRestockNotificationsService } = require('../src/backend/services/restock-notifications');

function pendingItem() {
  return {
    movement: { id: 7, product_id: 3, variant: null, quantity_before: 0, quantity_after: 4, occurred_at: '2026-12-17T06:00:00.000Z' },
    request: { restock_customer_id: 11, customer_id: 4, product_id: 3, variant: null, phone: '+967700000001', customer_name: 'عميل حقيقي' }
  };
}

test('restock notification requires explicit confirmation before any provider call', async () => {
  let called = false;
  const service = createRestockNotificationsService({
    ops: { unnotified: async () => [pendingItem()], markNotified: async () => { throw new Error('should not mark'); } },
    adapters: { get: () => ({ code: 'sms', status: () => ({ status: 'ready', errors: [] }), validate: () => ({ ok: true, message: { body: 'x' } }), sendBatch: async () => { called = true; } }) },
    logs: { warn() {} }
  });
  await assert.rejects(() => service.send({ movementId: 7, restockCustomerId: 11, channel: 'sms', message: { body: 'x' } }, 1), /تأكيد الإرسال الحقيقي مطلوب/);
  assert.equal(called, false);
});

test('restock notification sends through the real Android SMS adapter and marks queued', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ops-restock-sms-'));
  const db = await new Database(dir).init();
  const key = crypto.randomBytes(32);
  const logs = { info() {}, warn() {}, error() {} };
  const events = new EventEmitter();
  const channels = createChannelsService({ db, key, logs, events });
  channels.createChannel({ name: 'SMS Android', type: 'sms', status: 'active', config: { waitSeconds: 3 } });
  const at = new Date().toISOString();
  db.run(`INSERT INTO android_devices (device_uuid, device_name, platform, command_secret, status, approval_status, registered_at, last_seen_at, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`, ['ops-restock-device', 'هاتف الإشعارات', 'android', security.encryptSecret('device-secret', key), 'active', 'approved', at, at, at, at]);
  const capabilities = createCapabilitiesService({ db, key, logs, events, store: {}, messaging: {}, channels, purchaseSegments: {}, fcmCampaigns: {} });
  const adapters = createChannelAdapterRegistry({ channels, db, logs, getCapabilities: () => capabilities });
  adapters.get('sms').waitMilliseconds = () => 0;
  const marked = [];
  const service = createRestockNotificationsService({
    ops: { unnotified: async () => [pendingItem()], markNotified: async (...args) => marked.push(args) },
    adapters,
    logs
  });

  const result = await service.send({ movementId: 7, restockCustomerId: 11, channel: 'sms', message: { body: 'عاد المنتج إلى المخزون' }, confirmSend: true }, 9);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'queued');
  assert.equal(result.provider, 'android_sms');
  assert.deepEqual(marked, [[7, 11, 'queued']]);
  const command = db.get('SELECT * FROM android_commands ORDER BY id DESC LIMIT 1');
  assert.equal(command.capability, 'device.send_sms');
  assert.equal(JSON.parse(command.params).to, '+967700000001');
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
});

test('failed provider result leaves the request pending for retry', async () => {
  let marked = false;
  const service = createRestockNotificationsService({
    ops: { unnotified: async () => [pendingItem()], markNotified: async () => { marked = true; } },
    adapters: { get: () => ({
      code: 'sms',
      status: () => ({ status: 'ready', errors: [] }),
      validate: () => ({ ok: true, message: { body: 'x' } }),
      sendBatch: async () => ({ provider: 'fake', results: [{ status: 'failed', error: 'provider rejected' }] })
    }) },
    logs: { warn() {} }
  });
  const result = await service.send({ movementId: 7, restockCustomerId: 11, channel: 'sms', message: { body: 'x' }, confirmSend: true }, 9);
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.equal(marked, false);
});
