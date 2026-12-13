'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('../src/backend/db');
const security = require('../src/backend/security');
const { createLogService } = require('../src/backend/services/logs');
const { createAuthService } = require('../src/backend/services/auth');
const { createMessagingService } = require('../src/backend/services/messaging');
const { createBackupService } = require('../src/backend/services/backup');

const config = { server: { sessionHours: 12 } };

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-svc-'));
  const db = await new Database(dir).init();
  db.run('UPDATE employees SET password_hash = ? WHERE username = ?', [security.hashPassword('AdminPass1!'), 'admin']);
  const logs = createLogService({ db });
  const events = { emit: () => {} };
  return { dir, db, logs, events };
}

test('login, authenticate, wrong password and logout', async () => {
  const { db, logs, events } = await setup();
  const auth = createAuthService({ db, config, logs, events });
  assert.throws(() => auth.login('admin', 'nope'), /غير صحيحة/);
  const session = auth.login('admin', 'AdminPass1!');
  assert.equal(session.user.username, 'admin');
  const employee = auth.authenticate(session.token);
  assert.equal(employee.role, 'admin');
  auth.logout(session.token);
  assert.throws(() => auth.authenticate(session.token), /جلسة غير صالحة/);
  db.close();
});

test('role permissions are enforced', async () => {
  const { db, logs, events } = await setup();
  const auth = createAuthService({ db, config, logs, events });
  const agent = auth.login('admin', 'AdminPass1!');
  auth.requirePermission(auth.authenticate(agent.token), 'employees.manage');
  db.run("INSERT INTO employees (name, username, password_hash, role, status, created_at) VALUES ('موظف','agent',?,'support','active','now')", [security.hashPassword('AgentPass1!')]);
  const agentSession = auth.login('agent', 'AgentPass1!');
  assert.throws(() => auth.requirePermission(auth.authenticate(agentSession.token), 'employees.manage'), /صلاحية/);
  db.close();
});

test('inbound message creates customer and conversation, assignment and handoff', async () => {
  const { db, logs, events } = await setup();
  const messaging = createMessagingService({ db, logs, events });
  const result = messaging.inbound({ channelId: null, phone: '970123456', name: 'سامي', text: 'أبحث عن هاتف' });
  assert.equal(result.conversation.customer_id, result.customer.id);
  const again = messaging.inbound({ channelId: null, phone: '970123456', name: 'سامي', text: 'سؤال آخر' });
  assert.equal(again.conversation.id, result.conversation.id);
  messaging.addMessage(result.conversation.id, 'assistant', 'مرحبًا');
  assert.equal(messaging.getConversation(result.conversation.id).messages.length, 3);

  db.run("INSERT INTO employees (name, username, password_hash, role, status, created_at) VALUES ('وكيل','agent2',?,'support','active','now')", [security.hashPassword('AgentPass1!')]);
  const employeeId = db.lastId();
  const assigned = messaging.assign(result.conversation.id, employeeId);
  assert.equal(assigned.assigneeId, employeeId);
  assert.equal(assigned.status, 'assigned');

  const handoff = messaging.handoff(result.conversation.id, 'طلب العميل');
  assert.equal(handoff.aiEnabled, false);
  assert.equal(handoff.status, 'pending');
  db.close();
});

test('backup create, restore and delete', async () => {
  const { dir, db, logs } = await setup();
  const backup = createBackupService({ db, dataDir: dir, logs });
  db.run("INSERT INTO customers (name, phone, created_at, updated_at) VALUES ('قبل','111','now','now')");
  const created = backup.createBackup('test');
  assert.ok(fs.existsSync(path.join(backup.backupDir, created.filename)));
  db.run("DELETE FROM customers");
  backup.restoreBackup(created.filename);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM customers').n, 1);
  backup.deleteBackup(backup.listBackups()[0].id);
  assert.equal(backup.listBackups().length, 0);
  db.close();
});
