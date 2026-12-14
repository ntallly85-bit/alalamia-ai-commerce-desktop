'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');
const { now } = require('../db');
const { badRequest, notFound } = require('../../shared/errors');

// Parent tables first so restore respects foreign keys.
const TABLES = [
  'employees',
  'customers',
  'channels',
  'conversations',
  'messages',
  'whatsapp_accounts',
  'ai_providers',
  'settings',
  'store_knowledge',
  'knowledge_documents',
  'logs',
  'tasks',
  'cart_sessions',
  'ai_agents',
  'ai_commands',
  'ai_approvals',
  'ai_automations',
  'android_devices',
  'android_device_push_tokens',
  'android_sync_changes',
  'android_sync_acks',
  'android_write_idempotency',
  'android_contacts',
  'android_messages',
  'android_calls',
  'android_notifications'
];

// Sessions are credentials, not data; schema_migrations is managed by the running app.
const EXCLUDED_TABLES = ['backups', 'sessions', 'android_device_sessions', 'schema_migrations'];

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

function createBackupService({ db, dataDir, logs, keep = 14 }) {
  const backupDir = path.join(dataDir, 'backups');
  const columnCache = new Map();
  fs.mkdirSync(backupDir, { recursive: true });

  function createBackup(reason = 'manual') {
    const createdAt = now();
    const snapshot = {
      format: 'alalamia-backup',
      version: 2,
      createdAt,
      reason,
      tables: {}
    };
    for (const table of TABLES) snapshot.tables[table] = db.all(`SELECT * FROM ${table}`);
    const databaseBuffer = Buffer.from(JSON.stringify(snapshot, null, 2));
    const manifest = {
      format: 'alalamia-backup-manifest',
      version: 2,
      createdAt,
      reason,
      tables: Object.fromEntries(TABLES.map((table) => [table, snapshot.tables[table].length])),
      excludedTables: EXCLUDED_TABLES,
      sha256: sha256(databaseBuffer),
      size: databaseBuffer.length
    };
    const zip = new AdmZip();
    zip.addFile('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2)));
    zip.addFile('database.json', databaseBuffer);
    const filename = `alalamia-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.zip`;
    const file = path.join(backupDir, filename);
    zip.writeZip(file);
    fs.chmodSync(file, 0o600);
    const size = fs.statSync(file).size;
    db.run('INSERT INTO backups (filename, size, created_at) VALUES (?,?,?)', [filename, size, now()]);
    prune();
    logs.info('backup', 'إنشاء نسخة احتياطية', { filename, size, sha256: manifest.sha256, reason });
    return { filename, size, createdAt, sha256: manifest.sha256 };
  }

  function prune() {
    const rows = db.all('SELECT * FROM backups ORDER BY id DESC');
    rows.slice(Math.max(1, Number(keep) || 14)).forEach((row) => {
      const file = path.join(backupDir, path.basename(row.filename));
      if (fs.existsSync(file)) fs.unlinkSync(file);
      db.run('DELETE FROM backups WHERE id = ?', [row.id]);
    });
  }

  function listBackups() {
    return db.all('SELECT * FROM backups ORDER BY id DESC').map((row) => ({
      id: row.id, filename: row.filename, size: row.size, createdAt: row.created_at
    }));
  }

  function readBackup(file) {
    let zip;
    try { zip = new AdmZip(file); } catch { throw badRequest('تعذر قراءة ملف النسخة الاحتياطية'); }
    const manifestEntry = zip.getEntry('manifest.json');
    const databaseEntry = zip.getEntry('database.json');
    if (!manifestEntry || !databaseEntry) throw badRequest('النسخة الاحتياطية تفتقد manifest.json أو database.json');
    let manifest;
    try { manifest = JSON.parse(zip.readAsText('manifest.json')); } catch { throw badRequest('manifest.json غير صالح'); }
    if (manifest.format !== 'alalamia-backup-manifest' || manifest.version !== 2) throw badRequest('صيغة manifest غير مدعومة');
    const databaseBuffer = zip.readFile('database.json');
    if (!databaseBuffer || sha256(databaseBuffer) !== manifest.sha256) throw badRequest('فشل التحقق من SHA-256 للنسخة الاحتياطية');
    let snapshot;
    try { snapshot = JSON.parse(databaseBuffer.toString('utf8')); } catch { throw badRequest('database.json غير صالح'); }
    if (snapshot.format !== 'alalamia-backup' || snapshot.version !== 2) throw badRequest('صيغة النسخة غير مدعومة');
    return { manifest, snapshot };
  }

  function restoreBackup(filename) {
    const safeName = path.basename(String(filename));
    const file = path.join(backupDir, safeName);
    if (!fs.existsSync(file)) throw notFound('ملف النسخة الاحتياطية غير موجود');
    const { manifest, snapshot } = readBackup(file);
    db.run('PRAGMA foreign_keys = OFF');
    try {
      db.transaction(() => {
        for (const table of [...TABLES].reverse()) db.run(`DELETE FROM ${table}`);
        for (const table of ['sessions', 'android_device_sessions']) db.run(`DELETE FROM ${table}`);
        for (const table of TABLES) {
          const rows = Array.isArray(snapshot.tables?.[table]) ? snapshot.tables[table] : [];
          for (const row of rows) insertRow(table, row);
        }
      });
    } finally {
      db.run('PRAGMA foreign_keys = ON');
    }
    logs.warn('backup', 'استعادة نسخة احتياطية', { filename: safeName, sha256: manifest.sha256 });
    return { restored: true, filename: safeName, createdAt: snapshot.createdAt, sha256: manifest.sha256 };
  }

  function columnsFor(table) {
    if (!columnCache.has(table)) {
      columnCache.set(table, db.all(`PRAGMA table_info(${table})`).map((column) => column.name));
    }
    return columnCache.get(table);
  }

  function insertRow(table, row) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return;
    const allowed = new Set(columnsFor(table));
    const columns = Object.keys(row).filter((column) => allowed.has(column));
    if (!columns.length) return;
    const placeholders = columns.map(() => '?').join(',');
    db.run(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${placeholders})`, columns.map((column) => row[column]));
  }

  function deleteBackup(id) {
    const row = db.get('SELECT * FROM backups WHERE id = ?', [id]);
    if (!row) throw notFound('النسخة غير موجودة');
    const file = path.join(backupDir, path.basename(row.filename));
    if (fs.existsSync(file)) fs.unlinkSync(file);
    db.run('DELETE FROM backups WHERE id = ?', [id]);
  }

  return { createBackup, listBackups, restoreBackup, deleteBackup, backupDir };
}

function createTaskService({ db, logs }) {
  function enqueue(type, payload = {}, runAt = now()) {
    db.run(
      'INSERT INTO tasks (type, payload, status, attempts, run_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?)',
      [type, JSON.stringify(payload), 'pending', 0, runAt, now(), now()]
    );
    return db.lastId();
  }

  function due(limit = 10) {
    return db.all(
      "SELECT * FROM tasks WHERE status IN ('pending','retrying') AND run_at <= ? ORDER BY run_at ASC LIMIT ?",
      [now(), limit]
    );
  }

  function markDone(id) {
    db.run("UPDATE tasks SET status = 'done', updated_at = ? WHERE id = ?", [now(), id]);
  }

  function markFailed(id, error, attempts, maxAttempts = 5) {
    const next = attempts + 1;
    const status = next >= maxAttempts ? 'failed' : 'retrying';
    const delay = Math.min(300000, 5000 * 2 ** next);
    const runAt = new Date(Date.now() + delay).toISOString();
    db.run('UPDATE tasks SET status = ?, attempts = ?, last_error = ?, run_at = ?, updated_at = ? WHERE id = ?',
      [status, next, String(error).slice(0, 500), runAt, now(), id]);
    if (status === 'failed') logs.error('tasks', 'فشل تنفيذ مهمة', { id, error: String(error).slice(0, 300) });
  }

  function list(limit = 50) {
    return db.all('SELECT * FROM tasks ORDER BY id DESC LIMIT ?', [Number(limit)]).map((t) => ({
      ...t, payload: t.payload ? JSON.parse(t.payload) : null
    }));
  }

  return { enqueue, due, markDone, markFailed, list };
}

module.exports = { createBackupService, createTaskService };
