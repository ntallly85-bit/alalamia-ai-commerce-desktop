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

test('database applies numbered migrations once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-migrations-'));
  const db = await new Database(dir).init();
  assert.equal(db.get('SELECT COUNT(*) AS n FROM schema_migrations').n, 1);
  assert.equal(db.get('SELECT name FROM schema_migrations WHERE version = 1').name, 'baseline-and-message-meta-index');
  db.close();
  const db2 = await new Database(dir).init();
  assert.equal(db2.get('SELECT COUNT(*) AS n FROM schema_migrations').n, 1);
  db2.close();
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
