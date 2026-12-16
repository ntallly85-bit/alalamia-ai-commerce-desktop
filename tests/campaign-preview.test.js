'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('../src/backend/db');
const { createMessagingService } = require('../src/backend/services/messaging');

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-campaign-preview-'));
  const db = await new Database(dir).init();
  const messaging = createMessagingService({ db, logs: { warn() {} }, events: { emit() {} } });
  return { db, messaging };
}

function addCustomer(db, name, phone, daysAgo = 1) {
  const at = new Date(Date.now() - daysAgo * 86400000).toISOString();
  db.run('INSERT INTO customers (name, phone, created_at, updated_at) VALUES (?,?,?,?)', [name, phone, at, at]);
  const id = db.lastId();
  db.run('INSERT INTO conversations (customer_id, status, last_message_at, created_at) VALUES (?,?,?,?)', [id, 'open', at, at]);
  return id;
}

test('campaign preview returns empty audience with criteria and never writes or sends', async () => {
  const { db, messaging } = await setup();
  const before = { customers: db.get('SELECT COUNT(*) AS n FROM customers').n, messages: db.get('SELECT COUNT(*) AS n FROM messages').n };
  const preview = messaging.previewCampaign({ segment: 'active', days: 1, message: 'مرحبًا {{name}}', channel: 'local', scheduledAt: '2026-12-20T10:00:00Z' });
  assert.equal(preview.audience.total, 0);
  assert.equal(preview.audience.source, 'قاعدة بيانات التطبيق');
  assert.equal(preview.content.recipients.length, 0);
  assert.equal(preview.sendAttempted, false);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM customers').n, before.customers);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM messages').n, before.messages);
  db.close();
});

test('campaign preview renders supported variables and marks missing values explicitly', async () => {
  const { db, messaging } = await setup();
  addCustomer(db, 'أحمد', '0500000000');
  const preview = messaging.previewCampaign({ segment: 'active', days: 7, message: 'مرحبًا {{name}} هاتفك {{phone}} قناة {{channel}} نشاط {{last_activity}} {{unknown}}', channel: 'local' });
  assert.equal(preview.audience.total, 1);
  const recipient = preview.content.recipients[0];
  assert.match(recipient.content, /أحمد/);
  assert.match(recipient.content, /0500000000/);
  assert.match(recipient.content, /نشاط/);
  assert.ok(recipient.missingVariables.includes('channel'));
  assert.ok(recipient.missingVariables.includes('unknown'));
  assert.equal(recipient.ready, false);
  db.close();
});

test('campaign preview fingerprint changes when content or audience changes and stale preview is rejected', async () => {
  const { db, messaging } = await setup();
  addCustomer(db, 'أحمد', '0500000000');
  const first = messaging.previewCampaign({ segment: 'active', days: 7, message: 'النص الأول', channel: 'local', scheduledAt: '2026-12-20T10:00:00Z' });
  const changed = messaging.isCampaignPreviewCurrent(first, { segment: 'active', days: 7, message: 'النص الثاني', channel: 'local', scheduledAt: '2026-12-20T10:00:00Z' });
  assert.equal(changed.current, false);
  assert.notEqual(changed.previewId, first.previewId);
  const current = messaging.isCampaignPreviewCurrent(first, { segment: 'active', days: 7, message: 'النص الأول', channel: 'local', scheduledAt: '2026-12-20T10:00:00Z' });
  assert.equal(current.current, true);
  db.close();
});
