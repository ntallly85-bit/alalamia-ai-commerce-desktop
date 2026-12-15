'use strict';

const { now } = require('../db');
const { badRequest, notFound } = require('../../shared/errors');

const TASK_TYPES = new Set(['instant', 'scheduled', 'recurring', 'event', 'approval']);
const SCHEDULE_KINDS = new Set(['once', 'interval', 'daily']);
const STATUSES = new Set(['active', 'paused', 'cancelled', 'completed', 'awaiting_approval', 'failed']);
const SAFE_INTENTS = new Set(['sales_analysis', 'top_products', 'unanswered_messages', 'agents_review', 'weekly_report', 'system_status', 'bridge_check', 'low_stock', 'orders_today', 'sales_report', 'customer_search', 'device_status', 'price_policy']);

function isSafeIntent(intent) {
  return SAFE_INTENTS.has(intent?.type) && !(intent?.type === 'price_policy' && intent?.approval === true);
}

function safeJson(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

function parseTimeOfDay(value) {
  const match = String(value || '').match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  return match ? `${match[1]}:${match[2]}` : null;
}

function nextDaily(timeOfDay, from = Date.now()) {
  const [hour, minute] = String(timeOfDay || '09:00').split(':').map(Number);
  const next = new Date(from);
  next.setHours(hour, minute, 0, 0);
  if (next.getTime() <= from) next.setDate(next.getDate() + 1);
  return next.toISOString();
}

function computeNext({ scheduleKind, intervalMinutes, runAt, timeOfDay, enabled, status }, from = Date.now()) {
  if (!enabled || status !== 'active') return null;
  if (scheduleKind === 'once') return runAt || new Date(from).toISOString();
  if (scheduleKind === 'daily') return nextDaily(timeOfDay, from);
  return new Date(from + Math.max(5, Number(intervalMinutes) || 60) * 60000).toISOString();
}

function createAutomationCenter({ db, logs, commandCenter }) {
  function map(row) {
    return {
      id: row.id,
      name: row.name,
      description: row.description || null,
      commandText: row.command_text,
      taskType: row.task_type || 'recurring',
      scheduleKind: row.schedule_kind || 'interval',
      intervalMinutes: row.interval_minutes,
      runAt: row.run_at || null,
      timeOfDay: row.time_of_day || null,
      conditions: safeJson(row.conditions, {}),
      priority: row.priority ?? 5,
      status: row.status || (row.enabled ? 'active' : 'paused'),
      enabled: !!row.enabled,
      nextRunAt: row.next_run_at,
      lastRunAt: row.last_run_at,
      lastStatus: row.last_status,
      lastError: row.last_error,
      lastResult: safeJson(row.last_result, null),
      lastCommandId: row.last_command_id || null,
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  function list({ status } = {}) {
    const rows = status
      ? db.all('SELECT * FROM ai_automations WHERE status = ? ORDER BY priority ASC, id DESC', [String(status)])
      : db.all('SELECT * FROM ai_automations ORDER BY priority ASC, id DESC');
    return rows.map(map);
  }

  function get(id) {
    const row = db.get('SELECT * FROM ai_automations WHERE id = ?', [Number(id)]);
    return row ? map(row) : null;
  }

  function normalize(payload, existing = null) {
    const name = String(payload.name ?? existing?.name ?? '').trim();
    const commandText = String(payload.commandText ?? payload.command_text ?? existing?.commandText ?? '').trim();
    if (!name || !commandText) throw badRequest('اسم المهمة والأمر مطلوبان');
    const taskType = String(payload.taskType || existing?.taskType || 'recurring');
    if (!TASK_TYPES.has(taskType)) throw badRequest('نوع المهمة غير مدعوم');
    const intervalMinutes = Math.max(5, Math.min(43200, Number(payload.intervalMinutes ?? existing?.intervalMinutes) || 60));
    let runAt = payload.runAt || existing?.runAt || null;
    const timeOfDay = parseTimeOfDay(payload.timeOfDay || existing?.timeOfDay) || (taskType === 'scheduled' ? '09:00' : null);
    let scheduleKind = String(payload.scheduleKind || existing?.scheduleKind || '');
    if (!SCHEDULE_KINDS.has(scheduleKind)) {
      scheduleKind = runAt ? 'once' : timeOfDay ? 'daily' : 'interval';
    }
    if (taskType === 'instant') {
      scheduleKind = 'once';
      runAt = new Date().toISOString();
    }
    if (scheduleKind === 'once' && !runAt) throw badRequest('المهمة المجدولة مرة واحدة تحتاج وقت تنفيذ');
    if (scheduleKind === 'daily' && !timeOfDay) throw badRequest('المهمة اليومية تحتاج وقتًا بصيغة HH:MM');
    const status = String(payload.status || existing?.status || (payload.enabled === false ? 'paused' : 'active'));
    if (!STATUSES.has(status)) throw badRequest('حالة المهمة غير مدعومة');
    const enabled = status === 'active' && (payload.enabled === undefined ? true : payload.enabled === true || payload.enabled === 'on');
    const priority = Math.max(1, Math.min(10, Number(payload.priority ?? existing?.priority) || 5));
    const conditions = payload.conditions === undefined
      ? existing?.conditions || {}
      : (typeof payload.conditions === 'string' ? safeJson(payload.conditions, {}) : payload.conditions);
    return {
      name,
      description: String(payload.description ?? existing?.description ?? '').trim() || null,
      commandText,
      taskType,
      scheduleKind,
      intervalMinutes,
      runAt: scheduleKind === 'once' ? runAt : null,
      timeOfDay: scheduleKind === 'daily' ? timeOfDay : null,
      conditions: JSON.stringify(conditions || {}),
      priority,
      status: enabled ? 'active' : status === 'active' ? 'paused' : status,
      enabled
    };
  }

  function save(payload, employeeId) {
    const existing = payload.id ? get(payload.id) : null;
    if (payload.id && !existing) throw notFound('المهمة غير موجودة');
    const task = normalize(payload, existing);
    const intent = commandCenter.classify(task.commandText);
    const safeTaskList = /^(اعرض|عرض)\s+(المهام|مهام)/.test(String(task.commandText).trim());
    if (task.taskType !== 'approval' && !isSafeIntent(intent) && !safeTaskList) {
      throw badRequest('الأتمتة التلقائية مسموحة للاستعلامات الآمنة فقط؛ استخدم نوع «مهمة تحتاج موافقة» للإجراءات الحساسة');
    }
    const next = computeNext(task);
    if (existing) {
      db.run(
        `UPDATE ai_automations SET name=?, description=?, command_text=?, task_type=?, schedule_kind=?,
         interval_minutes=?, run_at=?, time_of_day=?, conditions=?, priority=?, status=?, enabled=?,
         next_run_at=?, paused_at=?, updated_at=? WHERE id=?`,
        [task.name, task.description, task.commandText, task.taskType, task.scheduleKind,
          task.intervalMinutes, task.runAt, task.timeOfDay, task.conditions, task.priority,
          task.status, task.enabled ? 1 : 0, next, task.status === 'paused' ? now() : null, now(), existing.id]
      );
      return get(existing.id);
    }
    db.run(
      `INSERT INTO ai_automations (name, description, command_text, task_type, schedule_kind,
       interval_minutes, run_at, time_of_day, conditions, priority, status, enabled, next_run_at,
       created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [task.name, task.description, task.commandText, task.taskType, task.scheduleKind,
        task.intervalMinutes, task.runAt, task.timeOfDay, task.conditions, task.priority,
        task.status, task.enabled ? 1 : 0, next, employeeId || null, now(), now()]
    );
    return get(db.lastId());
  }

  function setStatus(id, status, employeeId) {
    const item = get(id);
    if (!item) throw notFound('المهمة غير موجودة');
    if (!STATUSES.has(status)) throw badRequest('حالة المهمة غير مدعومة');
    const enabled = status === 'active';
    const next = computeNext({ ...item, status, enabled });
    db.run('UPDATE ai_automations SET status=?, enabled=?, next_run_at=?, paused_at=?, updated_at=? WHERE id=?',
      [status, enabled ? 1 : 0, next, status === 'paused' ? now() : null, now(), item.id]);
    logs.info('ai_automation', 'تحديث حالة مهمة', { automationId: item.id, status, by: employeeId || null });
    return get(item.id);
  }

  function pause(id, employeeId) { return setStatus(id, 'paused', employeeId); }
  function resume(id, employeeId) { return setStatus(id, 'active', employeeId); }
  function cancel(id, employeeId) { return setStatus(id, 'cancelled', employeeId); }

  function remove(id) {
    if (!get(id)) throw notFound('المهمة غير موجودة');
    db.run('DELETE FROM ai_task_runs WHERE automation_id = ?', [Number(id)]);
    db.run('DELETE FROM ai_automations WHERE id = ?', [Number(id)]);
    return { deleted: true };
  }

  function history(id, limit = 50) {
    const item = get(id);
    if (!item) throw notFound('المهمة غير موجودة');
    return {
      items: db.all('SELECT * FROM ai_task_runs WHERE automation_id = ? ORDER BY id DESC LIMIT ?', [item.id, Math.min(200, Number(limit) || 50)])
        .map((row) => ({
          id: row.id,
          commandId: row.command_id,
          status: row.status,
          result: safeJson(row.result, null),
          error: row.error,
          startedAt: row.started_at,
          finishedAt: row.finished_at
        }))
    };
  }

  function startRun(item) {
    db.run('INSERT INTO ai_task_runs (automation_id, status, started_at) VALUES (?,?,?)', [item.id, 'running', now()]);
    return db.lastId();
  }

  function finishRun(runId, status, command, error = null) {
    db.run('UPDATE ai_task_runs SET status=?, command_id=?, result=?, error=?, finished_at=? WHERE id=?',
      [status, command?.id || null, command ? JSON.stringify(command) : null, error, now(), runId]);
  }

  async function run(id, employeeId) {
    const item = get(id);
    if (!item) throw notFound('المهمة غير موجودة');
    if (item.status === 'cancelled') throw badRequest('المهمة ملغاة ولا يمكن تشغيلها');
    const runId = startRun(item);
    try {
      const result = await commandCenter.submit({ text: item.commandText, execute: true, employeeId });
      let runStatus = 'failed';
      if (result.status === 'awaiting_approval') runStatus = 'awaiting_approval';
      else if (['completed', 'queued'].includes(result.status)) runStatus = 'succeeded';
      else if (['planned', 'needs_clarification'].includes(result.status)) runStatus = 'needs_attention';
      finishRun(runId, runStatus, result, result.status === 'failed' ? result.result?.message || null : null);
      const nextStatus = runStatus === 'awaiting_approval' ? 'awaiting_approval' : item.status;
      const nextEnabled = runStatus === 'awaiting_approval' ? false : item.enabled;
      const next = computeNext({ ...item, status: nextStatus, enabled: nextEnabled });
      db.run(
        `UPDATE ai_automations SET last_run_at=?, last_status=?, last_error=?, last_result=?, last_command_id=?,
         status=?, enabled=?, next_run_at=?, updated_at=? WHERE id=?`,
        [now(), runStatus, result.status === 'failed' ? (result.result?.message || 'فشل') : null,
          JSON.stringify(result), result.id || null, nextStatus, nextEnabled ? 1 : 0, next, now(), item.id]
      );
      logs.info('ai_automation', 'تنفيذ مهمة إدارية', { automationId: item.id, status: runStatus, commandId: result.id });
      return { ...result, task: get(item.id), runStatus };
    } catch (error) {
      finishRun(runId, 'failed', null, String(error.message).slice(0, 500));
      db.run('UPDATE ai_automations SET last_run_at=?, last_status=?, last_error=?, updated_at=? WHERE id=?',
        [now(), 'failed', String(error.message).slice(0, 500), now(), item.id]);
      throw error;
    }
  }

  async function runDue(employeeId) {
    const due = db.all(
      "SELECT id FROM ai_automations WHERE enabled = 1 AND status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY priority ASC, next_run_at ASC LIMIT 10",
      [now()]
    );
    const results = [];
    for (const row of due) {
      try { results.push(await run(row.id, employeeId)); }
      catch (error) { logs.warn('ai_automation', 'فشل تشغيل مهمة', { automationId: row.id, error: error.message }); }
    }
    return results;
  }

  return { list, get, save, remove, run, runDue, pause, resume, cancel, history };
}

module.exports = { createAutomationCenter };
