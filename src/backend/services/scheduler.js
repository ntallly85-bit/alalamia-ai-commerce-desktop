'use strict';

const crypto = require('crypto');
const { now } = require('../db');
const { badRequest, notFound } = require('../../shared/errors');

const KINDS = new Set(['once', 'after', 'interval', 'daily', 'weekly', 'monthly', 'event', 'reminder', 'campaign']);
const STATUSES = new Set(['active', 'paused', 'cancelled', 'completed', 'awaiting_approval']);

function json(value, fallback = {}) { try { return value ? JSON.parse(value) : fallback; } catch { return fallback; } }
function iso(value) { const d = new Date(value); if (Number.isNaN(d.getTime())) throw badRequest('وقت التنفيذ غير صالح'); return d.toISOString(); }
function clamp(n, min, max) { return Math.max(min, Math.min(max, Number(n) || min)); }
function timezoneParts(date, timezone) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  return Object.fromEntries(parts.filter((part) => part.type !== 'literal').map((part) => [part.type, Number(part.value)]));
}
function validTimezone(timezone) { try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(); return true; } catch { return false; } }
function addUtcDays(date, days) { const copy = new Date(date); copy.setUTCDate(copy.getUTCDate() + days); return copy; }
function zonedCandidates(local, timezone) {
  const naive = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute);
  const matches = [];
  for (let offset = -36 * 60; offset <= 36 * 60; offset += 15) {
    const candidate = new Date(naive + offset * 60000);
    const parts = timezoneParts(candidate, timezone);
    if (parts.year === local.year && parts.month === local.month && parts.day === local.day && parts.hour === local.hour && parts.minute === local.minute) matches.push(candidate);
  }
  return matches.sort((a, b) => a - b);
}
function resolveZoned(local, timezone) {
  for (let minute = 0; minute <= 180; minute += 1) {
    const naive = new Date(Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute) + minute * 60000);
    const shifted = { year: naive.getUTCFullYear(), month: naive.getUTCMonth() + 1, day: naive.getUTCDate(), hour: naive.getUTCHours(), minute: naive.getUTCMinutes() };
    const candidates = zonedCandidates(shifted, timezone);
    if (candidates.length) return candidates[0];
  }
  throw badRequest('تعذر حساب الموعد في المنطقة الزمنية المحددة');
}
function localDateAt(parts, hour, minute) { return { year: parts.year, month: parts.month, day: parts.day, hour, minute }; }

function createScheduler({ db, execution, logs, workerId = crypto.randomUUID(), clock = () => new Date() } = {}) {
  if (!db || !execution) throw new Error('Scheduler requires db and execution engine');
  let running = false;
  let leaseSeconds = 90;

  function nextAt(task, from) {
    const base = new Date(from || clock());
    const timezone = task.timezone || 'UTC';
    if (!validTimezone(timezone)) throw badRequest(`المنطقة الزمنية غير مدعومة: ${timezone}`);
    if (task.scheduleKind === 'once') return task.runAt || base.toISOString();
    if (task.scheduleKind === 'after') return new Date(base.getTime() + clamp(task.intervalMinutes, 1, 525600) * 60000).toISOString();
    if (task.scheduleKind === 'interval' || task.scheduleKind === 'reminder' || task.scheduleKind === 'campaign') return new Date(base.getTime() + clamp(task.intervalMinutes, 1, 525600) * 60000).toISOString();
    const local = timezoneParts(base, timezone);
    const [hour, minute] = String(task.timeOfDay || '09:00').split(':').map(Number);
    if (task.scheduleKind === 'daily') {
      for (let day = 0; day <= 370; day += 1) {
        const date = addUtcDays(new Date(Date.UTC(local.year, local.month - 1, local.day)), day);
        const candidate = resolveZoned(localDateAt({ year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() }, hour, minute), timezone);
        if (candidate > base) return candidate.toISOString();
      }
    }
    if (task.scheduleKind === 'weekly' || task.scheduleKind === 'monthly') {
      const target = task.scheduleKind === 'weekly' ? clamp(task.dayOfWeek, 0, 6) : clamp(task.dayOfMonth, 1, 31);
      for (let day = 0; day <= 370; day += 1) {
        const date = addUtcDays(new Date(Date.UTC(local.year, local.month - 1, local.day)), day);
        const matches = task.scheduleKind === 'weekly' ? date.getUTCDay() === target : date.getUTCDate() === target;
        if (!matches) continue;
        const candidate = resolveZoned(localDateAt({ year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() }, hour, minute), timezone);
        if (candidate > base) return candidate.toISOString();
      }
    }
    return null;
  }

  function map(row) {
    const payload = json(row.payload);
    const fcm = ['notifications.fcm.send', 'notifications.fcm.simulate'].includes(row.job_type);
    const pending = ['active', 'paused', 'awaiting_approval'].includes(row.status);
    const mode = fcm ? (payload.mode || (pending ? (row.job_type === 'notifications.fcm.send' ? 'live' : 'dry_run') : 'unknown')) : null;
    const name = fcm && pending && row.job_type === 'notifications.fcm.send' && /^FCM Dry Run/.test(row.name)
      ? row.name.replace(/^FCM Dry Run/, 'FCM Live Campaign (requires independent confirmation)') : row.name;
    return { id: row.id, name, mode, taskType: row.task_type, jobType: row.job_type, payload, scheduleKind: row.schedule_kind, runAt: row.run_at, intervalMinutes: row.interval_minutes, timeOfDay: row.time_of_day, dayOfWeek: row.day_of_week, dayOfMonth: row.day_of_month, timezone: row.timezone, status: row.status, approvalRequired: !!row.approval_required, approvalStatus: row.approval_status, missedPolicy: row.missed_policy, nextRunAt: row.next_run_at, lastRunAt: row.last_run_at, runCount: row.run_count, lastJobId: row.last_job_id, lastError: row.last_error, createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at };
  }
  function get(id) { const row = db.get('SELECT * FROM scheduler_tasks WHERE id=?', [Number(id)]); if (!row) throw notFound('المهمة المجدولة غير موجودة'); return map(row); }
  function list(limit = 100) { return db.all('SELECT * FROM scheduler_tasks ORDER BY CASE WHEN next_run_at IS NULL THEN 1 ELSE 0 END, next_run_at ASC, id DESC LIMIT ?', [clamp(limit, 1, 200)]).map(map); }
  function history(id, limit = 50) { get(id); return { items: db.all('SELECT * FROM scheduler_runs WHERE task_id=? ORDER BY id DESC LIMIT ?', [Number(id), clamp(limit, 1, 200)]) }; }

  function normalize(input, existing) {
    const scheduleKind = String(input.scheduleKind || existing?.scheduleKind || 'once');
    if (!KINDS.has(scheduleKind)) throw badRequest('نوع الجدولة غير مدعوم');
    const name = String(input.name ?? existing?.name ?? '').trim();
    const jobType = String(input.jobType ?? existing?.jobType ?? '').trim();
    if (!name || !jobType) throw badRequest('اسم المهمة ونوع Job مطلوبان');
    const runAt = input.runAt || existing?.runAt || null;
    if (['once', 'event'].includes(scheduleKind) && scheduleKind === 'once' && !runAt) throw badRequest('المهمة مرة واحدة تحتاج runAt');
    const timeOfDay = input.timeOfDay ?? existing?.timeOfDay ?? null;
    if (['daily', 'weekly', 'monthly'].includes(scheduleKind) && !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(timeOfDay || ''))) throw badRequest('الوقت يجب أن يكون بصيغة HH:MM');
    const status = String(input.status || existing?.status || 'active');
    if (!STATUSES.has(status)) throw badRequest('حالة المهمة غير مدعومة');
    const approvalRequired = input.approvalRequired === undefined ? !!existing?.approvalRequired : !!input.approvalRequired;
    const approvalStatus = approvalRequired ? String(input.approvalStatus || existing?.approvalStatus || 'pending') : 'not_required';
    const payload = input.payload === undefined ? (existing?.payload || {}) : input.payload;
    const timezone = String(input.timezone || existing?.timezone || 'UTC');
    if (!validTimezone(timezone)) throw badRequest(`المنطقة الزمنية غير مدعومة: ${timezone}`);
    return { name, taskType: String(input.taskType || existing?.taskType || 'task'), jobType, payload: JSON.stringify(payload || {}), scheduleKind, runAt: runAt ? iso(runAt) : null, intervalMinutes: clamp(input.intervalMinutes ?? existing?.intervalMinutes, 1, 525600), timeOfDay, dayOfWeek: input.dayOfWeek ?? existing?.dayOfWeek ?? null, dayOfMonth: input.dayOfMonth ?? existing?.dayOfMonth ?? null, timezone, status: approvalRequired && approvalStatus !== 'approved' ? 'awaiting_approval' : status, approvalRequired, approvalStatus, missedPolicy: String(input.missedPolicy || existing?.missedPolicy || 'skip_missed') };
  }

  function save(input, employeeId) {
    const existing = input.id ? get(input.id) : null;
    const task = normalize(input, existing);
    const next = task.status === 'active' ? nextAt(task, task.scheduleKind === 'once' ? task.runAt : clock()) : null;
    const at = now();
    if (existing) {
      db.run(`UPDATE scheduler_tasks SET name=?, task_type=?, job_type=?, payload=?, schedule_kind=?, run_at=?, interval_minutes=?, time_of_day=?, day_of_week=?, day_of_month=?, timezone=?, status=?, approval_required=?, approval_status=?, missed_policy=?, next_run_at=?, updated_at=? WHERE id=?`, [task.name, task.taskType, task.jobType, task.payload, task.scheduleKind, task.runAt, task.intervalMinutes, task.timeOfDay, task.dayOfWeek, task.dayOfMonth, task.timezone, task.status, task.approvalRequired ? 1 : 0, task.approvalStatus, task.missedPolicy, next, at, existing.id]);
      return get(existing.id);
    }
    db.run(`INSERT INTO scheduler_tasks (name, task_type, job_type, payload, schedule_kind, run_at, interval_minutes, time_of_day, day_of_week, day_of_month, timezone, status, approval_required, approval_status, missed_policy, next_run_at, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [task.name, task.taskType, task.jobType, task.payload, task.scheduleKind, task.runAt, task.intervalMinutes, task.timeOfDay, task.dayOfWeek, task.dayOfMonth, task.timezone, task.status, task.approvalRequired ? 1 : 0, task.approvalStatus, task.missedPolicy, next, employeeId || null, at, at]);
    return get(db.lastId());
  }

  function setStatus(id, status) {
    const task = get(id); if (!['active', 'paused', 'cancelled'].includes(status)) throw badRequest('حالة Scheduler غير صالحة');
    const next = status === 'active' ? nextAt(task, clock()) : null;
    db.run('UPDATE scheduler_tasks SET status=?, next_run_at=?, lease_owner=NULL, lease_until=NULL, updated_at=? WHERE id=?', [status, next, now(), task.id]);
    return get(task.id);
  }
  function approve(id) { const task = get(id); db.run("UPDATE scheduler_tasks SET approval_status='approved', status='active', next_run_at=?, updated_at=? WHERE id=?", [nextAt(task, clock()), now(), task.id]); return get(task.id); }
  function pause(id) { return setStatus(id, 'paused'); }
  function resume(id) { return setStatus(id, 'active'); }
  function cancel(id) { return setStatus(id, 'cancelled'); }
  function runNow(id) { const task = get(id); if (task.status === 'cancelled') throw badRequest('المهمة ملغاة'); db.run('UPDATE scheduler_tasks SET next_run_at=?, status=?, updated_at=? WHERE id=?', [clock().toISOString(), task.approvalRequired && task.approvalStatus !== 'approved' ? 'awaiting_approval' : 'active', now(), task.id]); return get(task.id); }

  function claim(task) {
    const until = new Date(clock().getTime() + leaseSeconds * 1000).toISOString();
    db.run("UPDATE scheduler_tasks SET lease_owner=?, lease_until=?, updated_at=? WHERE id=? AND status='active' AND next_run_at<=? AND (lease_until IS NULL OR lease_until<?)", [workerId, until, now(), task.id, clock().toISOString(), clock().toISOString()]);
    const row = db.get('SELECT * FROM scheduler_tasks WHERE id=? AND lease_owner=?', [task.id, workerId]);
    return row ? map(row) : null;
  }
  function scheduleOne(task) {
    const claimed = claim(task); if (!claimed) return { skipped: true, taskId: task.id };
    const scheduledFor = claimed.nextRunAt;
    if (claimed.approvalRequired && claimed.approvalStatus !== 'approved') {
      db.run("UPDATE scheduler_tasks SET status='awaiting_approval', lease_owner=NULL, lease_until=NULL, updated_at=? WHERE id=?", [now(), claimed.id]);
      return { taskId: claimed.id, status: 'awaiting_approval' };
    }
    const key = `scheduler:${claimed.id}:${scheduledFor}`;
    try {
      const job = execution.enqueue(claimed.jobType, claimed.payload, { runAt: now(), idempotencyKey: key });
      const next = claimed.scheduleKind === 'once' ? null : nextAt(claimed, new Date());
      const status = next ? 'active' : 'completed';
      db.run('UPDATE scheduler_tasks SET status=?, next_run_at=?, last_run_at=?, run_count=run_count+1, last_job_id=?, lease_owner=NULL, lease_until=NULL, last_error=NULL, updated_at=? WHERE id=? AND lease_owner=?', [status, next, scheduledFor, job.id, now(), claimed.id, workerId]);
      db.run('INSERT INTO scheduler_runs (task_id, job_id, status, scheduled_for, created_at) VALUES (?,?,?,?,?)', [claimed.id, job.id, 'queued', scheduledFor, now()]);
      return { taskId: claimed.id, jobId: job.id, status: 'queued' };
    } catch (error) {
      db.run('UPDATE scheduler_tasks SET lease_owner=NULL, lease_until=NULL, last_error=?, updated_at=? WHERE id=? AND lease_owner=?', [String(error.message).slice(0, 500), now(), claimed.id, workerId]);
      db.run('INSERT INTO scheduler_runs (task_id, status, scheduled_for, error, created_at) VALUES (?,?,?,?,?)', [claimed.id, 'failed', scheduledFor, String(error.message).slice(0, 500), now()]);
      logs?.warn('scheduler', 'فشل وضع المهمة في Queue', { taskId: claimed.id, error: error.message });
      return { taskId: claimed.id, status: 'failed' };
    }
  }
  function tick(limit = 20) { if (!running) return { processed: 0, results: [] }; const rows = db.all("SELECT * FROM scheduler_tasks WHERE status='active' AND next_run_at<=? AND (lease_until IS NULL OR lease_until<?) ORDER BY next_run_at ASC, id ASC LIMIT ?", [clock().toISOString(), clock().toISOString(), clamp(limit, 1, 100)]); return { processed: rows.length, results: rows.map(scheduleOne) }; }
  function start() { running = true; return { recovered: recover() }; }
  function stop() { running = false; db.run('UPDATE scheduler_tasks SET lease_owner=NULL, lease_until=NULL, updated_at=? WHERE lease_owner=?', [now(), workerId]); }
  function recover() { db.run('UPDATE scheduler_tasks SET lease_owner=NULL, lease_until=NULL WHERE lease_until IS NOT NULL AND lease_until<?', [clock().toISOString()]); return db.lastId(); }
  function status() { return { running, workerId, due: db.get("SELECT COUNT(*) AS n FROM scheduler_tasks WHERE status='active' AND next_run_at<=?", [clock().toISOString()]).n, active: db.get("SELECT COUNT(*) AS n FROM scheduler_tasks WHERE status='active'", []).n }; }

  return { save, get, list, history, approve, pause, resume, cancel, runNow, tick, start, stop, recover, status, isRunning: () => running };
}

module.exports = { createScheduler };
