'use strict';

const fs = require('fs');
const path = require('path');
const initSqlJs = require('sql.js');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS employees (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'support',
  status TEXT NOT NULL DEFAULT 'active',
  phone TEXT,
  created_at TEXT NOT NULL,
  last_login_at TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id INTEGER NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT,
  phone TEXT,
  channel_id INTEGER,
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(phone, channel_id)
);
CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL,
  channel_id INTEGER,
  status TEXT NOT NULL DEFAULT 'open',
  assignee_id INTEGER,
  ai_enabled INTEGER NOT NULL DEFAULT 1,
  subject TEXT,
  last_message_at TEXT,
  created_at TEXT NOT NULL,
  closed_at TEXT,
  FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  meta TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, id);
CREATE TABLE IF NOT EXISTS channels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'inactive',
  config TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS whatsapp_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id INTEGER,
  phone TEXT NOT NULL,
  label TEXT,
  status TEXT NOT NULL DEFAULT 'inactive',
  session_data TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ai_providers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  base_url TEXT,
  model TEXT,
  api_key TEXT,
  enabled INTEGER NOT NULL DEFAULT 0,
  priority INTEGER NOT NULL DEFAULT 10,
  params TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT,
  encrypted INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS store_knowledge (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(type, ref_id)
);
CREATE TABLE IF NOT EXISTS knowledge_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'general',
  content TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  level TEXT NOT NULL,
  source TEXT NOT NULL,
  message TEXT NOT NULL,
  meta TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_logs_created ON logs(created_at);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  payload TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  run_at TEXT NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS backups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  filename TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cart_sessions (
  id TEXT PRIMARY KEY,
  conversation_id INTEGER,
  remote_session TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

const now = () => new Date().toISOString();

const MIGRATIONS = [
  { version: 1, name: 'baseline-and-message-meta-index', sql: 'CREATE INDEX IF NOT EXISTS idx_messages_meta_provider ON messages(meta);' },
  { version: 2, name: 'employee-totp-fields', sql: 'ALTER TABLE employees ADD COLUMN totp_secret TEXT; ALTER TABLE employees ADD COLUMN totp_enabled INTEGER NOT NULL DEFAULT 0;' },
  { version: 3, name: 'android-device-management', sql: `
    CREATE TABLE IF NOT EXISTS android_devices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_uuid TEXT NOT NULL UNIQUE,
      device_name TEXT NOT NULL,
      platform TEXT NOT NULL DEFAULT 'android',
      app_version TEXT,
      os_version TEXT,
      device_public_key TEXT,
      credential_hash TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      approval_status TEXT NOT NULL DEFAULT 'pending',
      registered_at TEXT NOT NULL,
      last_seen_at TEXT,
      last_sync_at TEXT,
      revoked_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_android_devices_status ON android_devices(status, approval_status);
    CREATE INDEX IF NOT EXISTS idx_android_devices_last_seen ON android_devices(last_seen_at);
  ` },
  { version: 4, name: 'android-device-sessions', sql: `
    CREATE TABLE IF NOT EXISTS android_device_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id INTEGER NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      FOREIGN KEY (device_id) REFERENCES android_devices(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_android_device_sessions_device ON android_device_sessions(device_id);
    CREATE INDEX IF NOT EXISTS idx_android_device_sessions_expiry ON android_device_sessions(expires_at);
  ` },
  { version: 5, name: 'android-sync-journal', sql: `
    CREATE TABLE IF NOT EXISTS android_sync_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type TEXT NOT NULL,
      entity_id INTEGER NOT NULL,
      operation TEXT NOT NULL DEFAULT 'upsert',
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_android_sync_changes_id ON android_sync_changes(id);
    CREATE TABLE IF NOT EXISTS android_sync_acks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id INTEGER NOT NULL,
      cursor TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(device_id, cursor),
      FOREIGN KEY (device_id) REFERENCES android_devices(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_android_sync_acks_device ON android_sync_acks(device_id);
  ` },
  { version: 6, name: 'android-write-idempotency', sql: `
    CREATE TABLE IF NOT EXISTS android_write_idempotency (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id INTEGER NOT NULL,
      client_message_id TEXT NOT NULL,
      response TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(device_id, client_message_id),
      FOREIGN KEY (device_id) REFERENCES android_devices(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_android_write_idempotency_device ON android_write_idempotency(device_id);
  ` },
  { version: 7, name: 'android-device-push-token-hashes', sql: `
    CREATE TABLE IF NOT EXISTS android_device_push_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id INTEGER NOT NULL UNIQUE,
      provider TEXT NOT NULL DEFAULT 'fcm',
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (device_id) REFERENCES android_devices(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_android_device_push_tokens_device ON android_device_push_tokens(device_id);
  ` }
];

class Database {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'alalamia.db');
    this.db = null;
    this.dirty = false;
    this.flushTimer = null;
    this.flushIntervalMs = 1500;
  }

  async init() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const SQL = await initSqlJs({
      locateFile: (file) => require.resolve(`sql.js/dist/${file}`)
    });
    const buffer = fs.existsSync(this.file) ? fs.readFileSync(this.file) : null;
    this.db = buffer ? new SQL.Database(buffer) : new SQL.Database();
    this.db.run('PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    this.applyMigrations();
    this.seed();
    this.flush();
    this.flushTimer = setInterval(() => this.flush(), this.flushIntervalMs);
    this.flushTimer.unref?.();
    return this;
  }

  applyMigrations() {
    for (const migration of MIGRATIONS) {
      if (this.get('SELECT version FROM schema_migrations WHERE version = ?', [migration.version])) continue;
      this.transaction(() => {
        this.exec(migration.sql);
        this.run('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?,?,?)', [migration.version, migration.name, now()]);
      });
    }
  }

  seed() {
    const row = this.get('SELECT COUNT(*) AS n FROM employees');
    if (row && row.n > 0) return;
    const security = require('./security');
    const password = process.env.ALALAMIA_ADMIN_PASSWORD || security.randomPassword(14);
    this.run(
      'INSERT INTO employees (name, username, password_hash, role, status, created_at) VALUES (?,?,?,?,?,?)',
      ['مدير النظام', 'admin', security.hashPassword(password), 'admin', 'active', now()]
    );
    this.setSetting('setup.admin_initial_password_created', '1');
    fs.writeFileSync(
      path.join(this.dataDir, 'INITIAL_ADMIN_PASSWORD.txt'),
      `اسم المستخدم: admin\nكلمة المرور المؤقتة: ${password}\nغيّر كلمة المرور فور أول تسجيل دخول.\n`,
      { mode: 0o600 }
    );
  }

  ensure() {
    if (!this.db) throw new Error('Database is not initialized');
    return this.db;
  }

  run(sql, params = []) {
    this.ensure().run(sql, sanitizeParams(params));
    this.dirty = true;
    return this;
  }

  get(sql, params = []) {
    const stmt = this.ensure().prepare(sql);
    try {
      stmt.bind(sanitizeParams(params));
      if (!stmt.step()) return null;
      return stmt.getAsObject();
    } finally {
      stmt.free();
    }
  }

  all(sql, params = []) {
    const stmt = this.ensure().prepare(sql);
    const rows = [];
    try {
      stmt.bind(sanitizeParams(params));
      while (stmt.step()) rows.push(stmt.getAsObject());
      return rows;
    } finally {
      stmt.free();
    }
  }

  exec(sql) {
    this.ensure().exec(sql);
    this.dirty = true;
  }

  lastId() {
    const row = this.get('SELECT last_insert_rowid() AS id');
    return row ? row.id : null;
  }

  transaction(fn) {
    this.ensure().run('BEGIN');
    try {
      const result = fn();
      this.ensure().run('COMMIT');
      this.dirty = true;
      return result;
    } catch (error) {
      this.ensure().run('ROLLBACK');
      throw error;
    }
  }

  setSetting(key, value, encrypted = false) {
    this.run(
      `INSERT INTO settings (key, value, encrypted, updated_at) VALUES (?,?,?,?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value, encrypted=excluded.encrypted, updated_at=excluded.updated_at`,
      [key, value, encrypted ? 1 : 0, now()]
    );
  }

  getSetting(key, fallback = null) {
    const row = this.get('SELECT value, encrypted FROM settings WHERE key = ?', [key]);
    return row ? row.value : fallback;
  }

  flush() {
    if (!this.db || !this.dirty) return;
    const data = Buffer.from(this.db.export());
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, this.file);
    this.dirty = false;
  }

  close() {
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.flush();
    if (this.db) this.db.close();
    this.db = null;
  }
}

module.exports = { Database, now };

function sanitizeParams(params) {
  return (params || []).map((value) => {
    if (value === undefined) return null;
    if (typeof value === 'boolean') return value ? 1 : 0;
    return value;
  });
}
