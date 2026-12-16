'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('../src/backend/db');
const { createMessagingService } = require('../src/backend/services/messaging');

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-customer-update-'));
  const db = await new Database(dir).init();
  const messaging = createMessagingService({ db, logs: { warn() {} }, events: { emit() {} } });
  db.run('INSERT INTO customers (name, phone, notes, created_at, updated_at) VALUES (?,?,?,?,?)', ['قبل', '0500000000', 'قديم', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z']);
  return { db, messaging, id: db.lastId() };
}

test('customer update changes only permitted profile fields and preserves identity', async () => {
  const { db, messaging, id } = await setup();
  const updated = messaging.updateCustomer(id, { name: 'بعد', notes: 'محدث', ignored: 'لا يحفظ' });
  assert.equal(updated.name, 'بعد');
  assert.equal(updated.phone, '0500000000');
  assert.equal(updated.notes, 'محدث');
  assert.equal(Object.prototype.hasOwnProperty.call(updated, 'ignored'), false);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM customers').n, 1);
  db.close();
});
