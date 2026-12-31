'use strict';

const fs = require('fs');
const path = require('path');
const { now } = require('../db');
const { badRequest, notFound } = require('../../shared/errors');

const TABLES = [
  'employees', 'customers', 'conversations', 'messages', 'channels', 'whatsapp_accounts',
  'ai_providers', 'settings', 'store_knowledge', 'knowledge_documents', 'logs', 'tasks', 'backups', 'cart_sessions',
  'assistant_order_drafts', 'bot_insights_events',
  'quick_sends', 'quick_send_recipients', 'quick_send_events'
];

function createBackupService({ db, dataDir, logs, keep = 14 }) {
  const backupDir = path.join(dataDir, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });

  function createBackup(reason = 'manual') {
    const snapshot = {
      format: 'alalamia-backup',
      version: 1,
      createdAt: now(),
      reason,
      tables: {}
    };
    for (const table of TABLES) {
      if (table === 'backups') continue;
      snapshot.tables[table] = db.all(`SELECT * FROM ${table}`);
    }
    const filename = `alalamia-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    const file = path.join(backupDir, filename);
    fs.writeFileSync(file, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
    const size = fs.statSync(file).size;
    db.run('INSERT INTO backups (filename, size, created_at) VALUES (?,?,?)', [filename, size, now()]);
    prune();
    logs.info('backup', 'إنشاء نسخة احتياطية', { filename, size, reason });
    return { filename, size, createdAt: snapshot.createdAt };
  }

  function prune() {
    const rows = db.all('SELECT * FROM backups ORDER BY id DESC');
    rows.slice(Math.max(1, Number(keep) || 14)).forEach((row) => {
      const file = path.join(backupDir, row.filename);
      if (fs.existsSync(file)) fs.unlinkSync(file);
      db.run('DELETE FROM backups WHERE id = ?', [row.id]);
    });
  }

  function listBackups() {
    return db.all('SELECT * FROM backups ORDER BY id DESC').map((row) => ({
      id: row.id, filename: row.filename, size: row.size, createdAt: row.created_at
    }));
  }

  function restoreBackup(filename) {
    const safeName = path.basename(String(filename));
    const file = path.join(backupDir, safeName);
    if (!fs.existsSync(file)) throw notFound('ملف النسخة الاحتياطية غير موجود');
    const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (snapshot.format !== 'alalamia-backup' || snapshot.version !== 1) throw badRequest('صيغة النسخة غير مدعومة');
    db.transaction(() => {
      for (const table of TABLES) {
        if (table === 'backups') continue;
        db.run(`DELETE FROM ${table}`);
        const rows = snapshot.tables[table] || [];
        for (const row of rows) insertRow(table, row);
      }
    });
    logs.warn('backup', 'استعادة نسخة احتياطية', { filename: safeName });
    return { restored: true, filename: safeName, createdAt: snapshot.createdAt };
  }

  function insertRow(table, row) {
    const columns = Object.keys(row);
    const placeholders = columns.map(() => '?').join(',');
    db.run(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${placeholders})`, columns.map((c) => row[c]));
  }

  function deleteBackup(id) {
    const row = db.get('SELECT * FROM backups WHERE id = ?', [id]);
    if (!row) throw notFound('النسخة غير موجودة');
    const file = path.join(backupDir, row.filename);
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
