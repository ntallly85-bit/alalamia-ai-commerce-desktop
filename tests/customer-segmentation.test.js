'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('../src/backend/db');
const { createMessagingService } = require('../src/backend/services/messaging');

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-segments-'));
  const db = await new Database(dir).init();
  const messaging = createMessagingService({ db, logs: { warn() {} }, events: { emit() {} } });
  return { db, messaging };
}

function isoAgo(days) { return new Date(Date.now() - days * 86400000).toISOString(); }

function addCustomer(db, name, createdAt, activityAt = null, latestRole = null) {
  db.run('INSERT INTO customers (name, phone, created_at, updated_at) VALUES (?,?,?,?)', [name, name, createdAt, createdAt]);
  const id = db.lastId();
  if (activityAt) {
    db.run('INSERT INTO conversations (customer_id, status, last_message_at, created_at) VALUES (?,?,?,?)', [id, 'open', activityAt, activityAt]);
    const conversationId = db.lastId();
    if (latestRole) db.run('INSERT INTO messages (conversation_id, role, content, created_at) VALUES (?,?,?,?)', [conversationId, latestRole, 'رسالة اختبار', activityAt]);
  }
  return id;
}

test('customer segmentation classifies active, inactive and new customers without writing data', async () => {
  const { db, messaging } = await setup();
  addCustomer(db, 'active', isoAgo(90), isoAgo(2), 'assistant');
  addCustomer(db, 'inactive', isoAgo(90), isoAgo(60), 'assistant');
  addCustomer(db, 'new', isoAgo(2));
  const before = db.get('SELECT COUNT(*) AS n FROM customers').n;
  assert.deepEqual(messaging.segmentCustomers({ segment: 'active', days: 30 }).items.map((item) => item.name), ['active']);
  assert.deepEqual(messaging.segmentCustomers({ segment: 'inactive', days: 30 }).items.map((item) => item.name), ['inactive', 'new']);
  assert.deepEqual(messaging.segmentCustomers({ segment: 'new', days: 30 }).items.map((item) => item.name), ['new']);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM customers').n, before);
  db.close();
});

test('customer segmentation identifies latest customer message as unreplied', async () => {
  const { db, messaging } = await setup();
  addCustomer(db, 'needs-reply', isoAgo(20), isoAgo(1), 'user');
  addCustomer(db, 'answered', isoAgo(20), isoAgo(1), 'assistant');
  const result = messaging.segmentCustomers({ segment: 'unreplied', days: 30 });
  assert.deepEqual(result.items.map((item) => item.name), ['needs-reply']);
  assert.equal(result.source, 'قاعدة بيانات التطبيق');
  assert.match(result.criteria, /آخر رسالة/);
  db.close();
});

test('customer segmentation uses bounded period and explicit source for empty segments', async () => {
  const { db, messaging } = await setup();
  const result = messaging.segmentCustomers({ segment: 'active', days: 1, limit: 2 });
  assert.equal(result.items.length, 0);
  assert.equal(result.total, 0);
  assert.equal(result.days, 1);
  assert.ok(result.since);
  assert.equal(result.source, 'قاعدة بيانات التطبيق');
  db.close();
});
