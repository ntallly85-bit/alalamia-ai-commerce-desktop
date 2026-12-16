'use strict';

const crypto = require('crypto');
const { now } = require('../db');
const { badRequest, notFound } = require('../../shared/errors');

const TERMINAL = new Set(['succeeded', 'partially_succeeded', 'failed', 'cancelled', 'expired', 'uncertain']);

function parseJson(value, fallback = {}) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

function createExecutionEngine({ db, logs, events, handlers = {}, workerId = crypto.randomUUID(), lockSeconds = 120 } = {}) {
  const registry = new Map(Object.entries(handlers));
  let running = false;

  function register(type, handler) {
    if (!type || typeof handler !== 'function') throw badRequest('معالج المهمة غير صالح');
    registry.set(String(type), handler);
  }

  function enqueue(type, payload = {}, { runAt = now(), maxAttempts = 3, idempotencyKey } = {}) {
    const key = String(idempotencyKey || `${type}:${crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex')}:${runAt}`);
    const existing = db.get('SELECT * FROM execution_jobs WHERE idempotency_key = ?', [key]);
    if (existing) return normalize(existing);
    const timestamp = now();
    db.run(`INSERT INTO execution_jobs (type, payload, status, run_at, attempts, max_attempts, idempotency_key, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)`, [String(type), JSON.stringify(payload || {}), 'pending', runAt, 0, Math.max(1, Math.min(20, Number(maxAttempts) || 3)), key, timestamp, timestamp]);
    const row = db.get('SELECT * FROM execution_jobs WHERE id = ?', [db.lastId()]);
    events?.emit('execution.job.enqueued', { jobId: row.id, type: row.type });
    return normalize(row);
  }

  function recoverStale() {
    const cutoff = new Date(Date.now() - Math.max(30, Number(lockSeconds) || 120) * 1000).toISOString();
    const stale = db.all("SELECT * FROM execution_jobs WHERE status='processing' AND locked_at < ?", [cutoff]);
    for (const job of stale) {
      db.run("UPDATE execution_jobs SET status='retrying', locked_by=NULL, locked_at=NULL, next_run_at=?, updated_at=?, last_error=? WHERE id=?", [now(), now(), 'تمت استعادة مهمة بقفل منتهي بعد إعادة التشغيل', job.id]);
    }
    return stale.length;
  }

  function due(limit = 10) {
    recoverStale();
    return db.all(`SELECT * FROM execution_jobs WHERE status IN ('pending','scheduled','retrying')
      AND run_at <= ? AND (next_run_at IS NULL OR next_run_at <= ?) ORDER BY run_at ASC, id ASC LIMIT ?`, [now(), now(), Math.min(100, Math.max(1, Number(limit) || 10))]).map(normalize);
  }

  function claim(id) {
    const lock = `${workerId}:${crypto.randomUUID()}`;
    const at = now();
    db.run("UPDATE execution_jobs SET status='processing', locked_by=?, locked_at=?, attempts=attempts+1, updated_at=? WHERE id=? AND status IN ('pending','scheduled','retrying')", [lock, at, at, Number(id)]);
    const row = db.get('SELECT * FROM execution_jobs WHERE id = ? AND locked_by = ?', [Number(id), lock]);
    return row ? { row: normalize(row), lock } : null;
  }

  async function runOne(job) {
    const claimed = claim(job.id);
    if (!claimed) return { id: job.id, skipped: true };
    const current = claimed.row;
    const handler = registry.get(current.type);
    const started = now();
    db.run('INSERT INTO execution_job_attempts (job_id, attempt_no, status, started_at) VALUES (?,?,?,?)', [current.id, current.attempts, 'processing', started]);
    const attemptId = db.lastId();
    if (!handler) return fail(current, attemptId, new Error(`لا يوجد معالج للمهمة: ${current.type}`));
    try {
      const result = await handler(current.payload, current);
      const status = result?.status === 'partially_succeeded' ? 'partially_succeeded' : 'succeeded';
      db.run('UPDATE execution_job_attempts SET status=?, result=?, finished_at=? WHERE id=?', [status, JSON.stringify(result || {}), now(), attemptId]);
      db.run('UPDATE execution_jobs SET status=?, completed_at=?, locked_by=NULL, locked_at=NULL, updated_at=? WHERE id=? AND locked_by=?', [status, now(), now(), current.id, claimed.lock]);
      events?.emit('execution.job.completed', { jobId: current.id, status });
      return normalize(db.get('SELECT * FROM execution_jobs WHERE id=?', [current.id]));
    } catch (error) {
      return fail(current, attemptId, error, claimed.lock);
    }
  }

  function fail(current, attemptId, error, lock = null) {
    const message = String(error?.message || error).slice(0, 1000);
    const uncertain = error?.code === 'UNCERTAIN_EXTERNAL_RESULT' || error?.uncertain === true;
    const terminal = uncertain || current.attempts >= current.max_attempts;
    const status = uncertain ? 'uncertain' : terminal ? 'failed' : 'retrying';
    const delay = Math.min(3600000, 1000 * 2 ** Math.max(0, current.attempts - 1));
    const next = terminal ? null : new Date(Date.now() + delay).toISOString();
    db.run('UPDATE execution_job_attempts SET status=?, error=?, finished_at=? WHERE id=?', [status, message, now(), attemptId]);
    db.run('UPDATE execution_jobs SET status=?, next_run_at=?, last_error=?, locked_by=NULL, locked_at=NULL, updated_at=? WHERE id=?' + (lock ? ' AND locked_by=?' : ''), lock ? [status, next, message, now(), current.id, lock] : [status, next, message, now(), current.id]);
    if (terminal && !uncertain) {
      db.run('INSERT INTO execution_dead_letters (job_id, type, payload, error, attempts, created_at) VALUES (?,?,?,?,?,?)', [current.id, current.type, JSON.stringify(current.payload || {}), message, current.attempts, now()]);
    }
    logs?.error('execution', 'فشل تنفيذ Job', { jobId: current.id, status, attempts: current.attempts, error: message });
    events?.emit('execution.job.failed', { jobId: current.id, status });
    return normalize(db.get('SELECT * FROM execution_jobs WHERE id=?', [current.id]));
  }

  async function process(limit = 10) {
    if (!running) return { processed: 0, results: [] };
    const results = [];
    for (const job of due(limit)) results.push(await runOne(job));
    return { processed: results.length, results };
  }

  function start() { running = true; recoverStale(); }
  function stop() { running = false; }
  function cancel(id) {
    const row = db.get('SELECT * FROM execution_jobs WHERE id=?', [Number(id)]);
    if (!row) throw notFound('Job غير موجود');
    if (TERMINAL.has(row.status)) throw badRequest('لا يمكن إلغاء Job نهائي');
    db.run("UPDATE execution_jobs SET status='cancelled', cancelled_at=?, locked_by=NULL, locked_at=NULL, updated_at=? WHERE id=?", [now(), now(), Number(id)]);
    return normalize(db.get('SELECT * FROM execution_jobs WHERE id=?', [Number(id)]));
  }
  function retry(id) {
    const row = db.get('SELECT * FROM execution_jobs WHERE id=?', [Number(id)]);
    if (!row) throw notFound('Job غير موجود');
    if (!['failed', 'uncertain', 'expired'].includes(row.status)) throw badRequest('لا يمكن إعادة محاولة Job بهذه الحالة');
    db.run("UPDATE execution_jobs SET status='pending', next_run_at=NULL, last_error=NULL, locked_by=NULL, locked_at=NULL, completed_at=NULL, cancelled_at=NULL, updated_at=? WHERE id=?", [now(), Number(id)]);
    return normalize(db.get('SELECT * FROM execution_jobs WHERE id=?', [Number(id)]));
  }
  function get(id) { const row = db.get('SELECT * FROM execution_jobs WHERE id=?', [Number(id)]); if (!row) throw notFound('Job غير موجود'); return normalize(row); }
  function list(limit = 50) { return db.all('SELECT * FROM execution_jobs ORDER BY id DESC LIMIT ?', [Math.min(100, Math.max(1, Number(limit) || 50))]).map(normalize); }
  function deadLetters(limit = 50) { return db.all('SELECT * FROM execution_dead_letters ORDER BY id DESC LIMIT ?', [Math.min(100, Math.max(1, Number(limit) || 50))]).map((row) => ({ ...row, payload: parseJson(row.payload) })); }
  function normalize(row) { return { ...row, payload: parseJson(row.payload) }; }

  return { register, enqueue, due, claim, runOne, process, start, stop, cancel, retry, get, list, deadLetters, recoverStale, isRunning: () => running };
}

module.exports = { createExecutionEngine, TERMINAL };
