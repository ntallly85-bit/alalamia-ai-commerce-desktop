'use strict';

const { now } = require('../db');
const { badRequest, notFound } = require('../../shared/errors');

const READ_ONLY_INTENTS = new Set(['sales_analysis', 'top_products', 'unanswered_messages', 'agents_review', 'weekly_report', 'system_status', 'bridge_check']);

function isSafeIntent(intent) {
  return READ_ONLY_INTENTS.has(intent.type) || (intent.type === 'price_policy' && intent.approval === false);
}

function createAutomationCenter({ db, logs, commandCenter }) {
  function map(row) {
    return { id: row.id, name: row.name, commandText: row.command_text, intervalMinutes: row.interval_minutes, enabled: !!row.enabled, nextRunAt: row.next_run_at, lastRunAt: row.last_run_at, lastStatus: row.last_status, lastError: row.last_error, createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at };
  }
  function list() { return db.all('SELECT * FROM ai_automations ORDER BY id DESC').map(map); }
  function get(id) { const row = db.get('SELECT * FROM ai_automations WHERE id = ?', [Number(id)]); return row ? map(row) : null; }
  function save(payload, employeeId) {
    const name = String(payload.name || '').trim();
    const commandText = String(payload.commandText || payload.command_text || '').trim();
    const intervalMinutes = Math.max(5, Math.min(10080, Number(payload.intervalMinutes) || 60));
    if (!name || !commandText) throw badRequest('اسم الأتمتة والأمر مطلوبان');
    const intent = commandCenter.classify(commandText);
    if (!isSafeIntent(intent)) throw badRequest('الأتمتة التلقائية مسموحة للاستعلامات الآمنة فقط');
    const enabled = payload.enabled === true || payload.enabled === 'on';
    const next = enabled ? new Date(Date.now() + intervalMinutes * 60000).toISOString() : null;
    if (payload.id) {
      if (!get(payload.id)) throw notFound('الأتمتة غير موجودة');
      db.run('UPDATE ai_automations SET name=?, command_text=?, interval_minutes=?, enabled=?, next_run_at=?, updated_at=? WHERE id=?', [name, commandText, intervalMinutes, enabled ? 1 : 0, next, now(), Number(payload.id)]);
      return get(payload.id);
    }
    db.run('INSERT INTO ai_automations (name, command_text, interval_minutes, enabled, next_run_at, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', [name, commandText, intervalMinutes, enabled ? 1 : 0, next, employeeId || null, now(), now()]);
    return get(db.lastId());
  }
  function remove(id) { if (!get(id)) throw notFound('الأتمتة غير موجودة'); db.run('DELETE FROM ai_automations WHERE id = ?', [Number(id)]); return { deleted: true }; }
  async function run(id, employeeId) {
    const item = get(id); if (!item) throw notFound('الأتمتة غير موجودة');
    const intent = commandCenter.classify(item.commandText);
    if (!isSafeIntent(intent)) throw badRequest('تم منع تشغيل أتمتة غير آمنة');
    try {
      const result = await commandCenter.submit({ text: item.commandText, execute: true, employeeId });
      db.run('UPDATE ai_automations SET last_run_at=?, last_status=?, last_error=?, next_run_at=?, updated_at=? WHERE id=?', [now(), result.status, null, item.enabled ? new Date(Date.now() + item.intervalMinutes * 60000).toISOString() : null, now(), item.id]);
      logs.info('ai_automation', 'تنفيذ أتمتة AI آمنة', { automationId: item.id, status: result.status });
      return result;
    } catch (error) {
      db.run('UPDATE ai_automations SET last_run_at=?, last_status=?, last_error=?, updated_at=? WHERE id=?', [now(), 'failed', String(error.message).slice(0, 500), now(), item.id]);
      throw error;
    }
  }
  async function runDue(employeeId) {
    const due = db.all("SELECT id FROM ai_automations WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC LIMIT 10", [now()]);
    const results = [];
    for (const row of due) { try { results.push(await run(row.id, employeeId)); } catch (error) { logs.warn('ai_automation', 'فشل تشغيل أتمتة', { automationId: row.id, error: error.message }); } }
    return results;
  }
  return { list, get, save, remove, run, runDue };
}

module.exports = { createAutomationCenter };
