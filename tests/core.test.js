'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const security = require('../src/backend/security');
const { Database } = require('../src/backend/db');

test('password hashing verifies correct password only', () => {
  const hash = security.hashPassword('Str0ng!Pass');
  assert.ok(hash.startsWith('scrypt$'));
  assert.equal(security.verifyPassword('Str0ng!Pass', hash), true);
  assert.equal(security.verifyPassword('wrong', hash), false);
});

test('secret encryption roundtrip and tamper detection', () => {
  const key = Buffer.alloc(32, 7);
  const encrypted = security.encryptSecret('bridge-secret-value', key);
  assert.equal(security.decryptSecret(encrypted, key), 'bridge-secret-value');
  const tampered = encrypted.slice(0, -2) + 'AA';
  assert.equal(security.decryptSecret(tampered, key), null);
});

test('TOTP generates and verifies six digit codes with drift tolerance', () => {
  const secret = security.generateTotpSecret();
  const timestamp = 1700000000000;
  const code = security.totpCode(secret, timestamp);
  assert.match(code, /^\d{6}$/);
  assert.equal(security.verifyTotp(secret, code, timestamp), true);
  assert.equal(security.verifyTotp(secret, code, timestamp + 120000), false);
});

test('database seeds admin and persists settings', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-db-'));
  const db = await new Database(dir).init();
  const admin = db.get("SELECT * FROM employees WHERE username = 'admin'");
  assert.ok(admin);
  assert.equal(admin.role, 'admin');
  db.setSetting('test.key', 'value');
  db.flush();
  db.close();

  const db2 = await new Database(dir).init();
  assert.equal(db2.getSetting('test.key'), 'value');
  db2.close();
});

test('database flushes a mutation at the end of the event loop', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-db-flush-'));
  const db = await new Database(dir).init();
  db.setSetting('flush.without.manual.call', 'saved');
  await new Promise((resolve) => setImmediate(resolve));
  db.close();

  const db2 = await new Database(dir).init();
  assert.equal(db2.getSetting('flush.without.manual.call'), 'saved');
  db2.close();
});

test('database applies numbered migrations once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-migrations-'));
  const db = await new Database(dir).init();
  assert.equal(db.get('SELECT COUNT(*) AS n FROM schema_migrations').n, 43);
  assert.equal(db.get('SELECT name FROM schema_migrations WHERE version = 1').name, 'baseline-and-message-meta-index');
  assert.equal(db.get('SELECT name FROM schema_migrations WHERE version = 2').name, 'employee-totp-fields');
  assert.equal(db.get('SELECT name FROM schema_migrations WHERE version = 3').name, 'android-device-management');
  assert.equal(db.get('SELECT name FROM schema_migrations WHERE version = 14').name, 'android-command-execution');
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'android_devices'"));
  assert.equal(db.get('SELECT name FROM schema_migrations WHERE version = 4').name, 'android-device-sessions');
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'android_device_sessions'"));
  assert.equal(db.get('SELECT name FROM schema_migrations WHERE version = 21').name, 'durable-scheduler');
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'scheduler_tasks'"));
  assert.equal(db.get('SELECT name FROM schema_migrations WHERE version = 5').name, 'android-sync-journal');
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'android_sync_changes'"));
  assert.equal(db.get('SELECT name FROM schema_migrations WHERE version = 6').name, 'android-write-idempotency');
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'android_write_idempotency'"));
  assert.equal(db.get('SELECT name FROM schema_migrations WHERE version = 8').name, 'ai-command-center');
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ai_commands'"));
  assert.equal(db.get('SELECT name FROM schema_migrations WHERE version = 11').name, 'android-data-sync');
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'android_contacts'"));
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ai_approvals'"));
  assert.equal(db.get('SELECT name FROM schema_migrations WHERE version = 9').name, 'ai-agent-registry');
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ai_agents'"));
  assert.equal(db.get('SELECT name FROM schema_migrations WHERE version = 10').name, 'ai-automations');
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ai_automations'"));
  assert.equal(db.get('SELECT name FROM schema_migrations WHERE version = 15').name, 'admin-task-engine');
  assert.equal(db.get('SELECT name FROM schema_migrations WHERE version = 16').name, 'android-whatsapp-accessibility-status');
  assert.equal(db.get('SELECT name FROM schema_migrations WHERE version = 17').name, 'android-whatsapp-notification-contract');
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ai_task_runs'"));
  assert.equal(db.get('SELECT name FROM schema_migrations WHERE version = 22').name, 'fcm-explicit-live-approval-and-attempts');
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='notification_campaign_attempts'"));
  assert.equal(db.get('SELECT name FROM schema_migrations WHERE version = 30').name, 'local-store-orders-inbox');
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='store_orders'"));
  assert.equal(db.get('SELECT name FROM schema_migrations WHERE version = 35').name, 'whatsapp-foundation-compliance-events');
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='whatsapp_opt_ins'"));
  assert.equal(db.get('SELECT name FROM schema_migrations WHERE version = 36').name, 'whatsapp-sales-core');
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='wa_cod_confirmations'"));
  assert.equal(db.get('SELECT name FROM schema_migrations WHERE version = 37').name, 'whatsapp-experience-ai');
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='faq_candidates'"));
  assert.equal(db.get('SELECT name FROM schema_migrations WHERE version = 38').name, 'whatsapp-operations-localization');
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='template_experiments'"));
  assert.equal(db.get('SELECT name FROM schema_migrations WHERE version = 39').name, 'whatsapp-localization-dialects-payments');
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='arabic_dialects'"));
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='payment_methods'"));
  assert.equal(db.get('SELECT name FROM schema_migrations WHERE version = 40').name, 'whatsapp-payment-receipts-matching');
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='payment_receipts'"));
  assert.equal(db.get('SELECT name FROM schema_migrations WHERE version = 41').name, 'whatsapp-payment-methods-priority');
  assert.equal(db.get('SELECT name FROM schema_migrations WHERE version = 42').name, 'whatsapp-payment-receipts-rejection-reason');
  assert.equal(db.get('SELECT name FROM schema_migrations WHERE version = 43').name, 'assistant-order-drafts-and-bot-insights');
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='assistant_order_drafts'"));
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='bot_insights_events'"));
  db.close();
  const db2 = await new Database(dir).init();
  assert.equal(db2.get('SELECT COUNT(*) AS n FROM schema_migrations').n, 43);
  db2.close();
});

test('database copies the file before applying pending migrations', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-premigration-'));
  const db = await new Database(dir).init();
  db.run('DELETE FROM schema_migrations WHERE version = 23');
  db.close();
  const reopened = await new Database(dir).init();
  const backups = fs.readdirSync(path.join(dir, 'backups'));
  assert.ok(backups.some((name) => /^snapshot-pre-migration-v23-/.test(name)));
  reopened.close();
});

test('transaction rollback keeps previous data', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-db-'));
  const db = await new Database(dir).init();
  db.run("INSERT INTO customers (name, phone, created_at, updated_at) VALUES ('a','1','now','now')");
  assert.throws(() => db.transaction(() => {
    db.run("INSERT INTO customers (name, phone, created_at, updated_at) VALUES ('b','2','now','now')");
    throw new Error('rollback');
  }));
  assert.equal(db.get('SELECT COUNT(*) AS n FROM customers').n, 1);
  db.close();
});
