'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const AdmZip = require('adm-zip');
const { Database, now } = require('../src/backend/db');
const { loadConfig } = require('../src/backend/config');
const { createLogService } = require('../src/backend/services/logs');
const { createMessagingService } = require('../src/backend/services/messaging');
const { createBackupService } = require('../src/backend/services/backup');
const { APP_VERSION } = require('../src/shared/constants');
const pkg = require('../package.json');

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-p1-'));
  const db = await new Database(dir).init();
  const logs = createLogService({ db });
  return { dir, db, logs };
}

test('conversation search counts message-content matches', async () => {
  const { db, logs } = await setup();
  const messaging = createMessagingService({ db, logs, events: { emit: () => {} }, channels: {}, sync: null });
  const customer = messaging.upsertCustomer({ name: 'عميل بحث', phone: '770000001' });
  const conversation = messaging.findOrCreateConversation({ customerId: customer.id });
  messaging.addMessage(conversation.id, 'user', 'أريد الاستفسار عن كلمة فريدة داخل الرسالة');

  const found = messaging.listConversations({ q: 'فريدة' });
  assert.equal(found.total, 1);
  assert.equal(found.items.length, 1);
  assert.equal(found.items[0].id, conversation.id);

  const missing = messaging.listConversations({ q: 'كلمة-غير-موجودة' });
  assert.equal(missing.total, 0);
  assert.equal(missing.items.length, 0);
  db.close();
});

test('backups are ZIP archives with a SHA-256 manifest and full table coverage', async () => {
  const { dir, db, logs } = await setup();
  db.run("INSERT INTO channels (name, type, status, config, created_at) VALUES ('قناة اختبار', 'manual', 'active', NULL, ?)", [now()]);
  const channelId = db.lastId();
  db.run("INSERT INTO customers (name, phone, channel_id, created_at, updated_at) VALUES ('عميل', '770000002', ?, ?, ?)", [channelId, now(), now()]);
  const customerId = db.lastId();
  db.run("INSERT INTO conversations (customer_id, channel_id, status, last_message_at, created_at) VALUES (?, ?, 'open', ?, ?)", [customerId, channelId, now(), now()]);
  db.run("INSERT INTO ai_agents (agent_key, name, capabilities, autonomy, enabled, created_at, updated_at) VALUES ('test_agent', 'وكيل', '[]', 'assistant', 1, ?, ?)", [now(), now()]);
  db.run("INSERT INTO android_devices (device_uuid, device_name, platform, status, approval_status, registered_at, created_at, updated_at) VALUES ('uuid-p1', 'جهاز', 'android', 'active', 'approved', ?, ?, ?)", [now(), now(), now()]);
  const admin = db.get('SELECT id FROM employees LIMIT 1');
  db.run("INSERT INTO sessions (employee_id, token_hash, created_at, expires_at, last_seen_at) VALUES (?, 'hash-p1', ?, ?, ?)", [admin.id, now(), now(), now()]);

  const backup = createBackupService({ db, dataDir: dir, logs });
  const created = backup.createBackup('p1-test');
  assert.match(created.filename, /\.zip$/);
  assert.match(created.sha256, /^[a-f0-9]{64}$/);

  const zip = new AdmZip(path.join(backup.backupDir, created.filename));
  const manifest = JSON.parse(zip.readAsText('manifest.json'));
  assert.equal(manifest.format, 'alalamia-backup-manifest');
  assert.equal(manifest.sha256, created.sha256);
  assert.ok(manifest.tables.channels >= 1);
  assert.ok(manifest.tables.ai_agents >= 1);
  assert.ok(manifest.tables.android_devices >= 1);
  assert.deepEqual([...manifest.excludedTables].sort(), ['android_device_sessions', 'backups', 'schema_migrations', 'sessions']);

  db.run('DELETE FROM conversations');
  db.run('DELETE FROM customers');
  db.run('DELETE FROM channels');
  db.run('DELETE FROM ai_agents');
  db.run('DELETE FROM android_devices');

  const restored = backup.restoreBackup(created.filename);
  assert.equal(restored.sha256, created.sha256);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM channels').n, 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM conversations').n, 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM ai_agents').n, 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM android_devices').n, 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM sessions').n, 0);

  const tampered = path.join(backup.backupDir, 'tampered.zip');
  const badZip = new AdmZip();
  badZip.addFile('manifest.json', Buffer.from(JSON.stringify({ ...manifest, sha256: '0'.repeat(64) })));
  badZip.addFile('database.json', Buffer.from('{}'));
  badZip.writeZip(tampered);
  assert.throws(() => backup.restoreBackup('tampered.zip'), /SHA-256/);
  fs.unlinkSync(tampered);
  db.close();
});

test('legacy 0.0.0.0 config is migrated to localhost and version follows package.json', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-config-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ app: { version: '1.0.0' }, server: { host: '0.0.0.0' } }));
  const config = loadConfig({ dataDir: dir, defaultsPath: path.join(__dirname, '..', 'config', 'default.json') });
  assert.equal(config.server.host, '127.0.0.1');
  assert.equal(config.app.version, pkg.version);
  assert.equal(config.__hostMigrated, true);
  const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  assert.equal(persisted.server.host, '127.0.0.1');
  assert.equal(APP_VERSION, pkg.version);
});
