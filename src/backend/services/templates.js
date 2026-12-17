'use strict';

const { now } = require('../db');
const { badRequest, notFound } = require('../../shared/errors');

const CHANNELS = new Set(['firebase', 'whatsapp', 'sms']);
const VARIABLE = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g;

function parseJson(value, fallback = []) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

function createTemplateService({ db } = {}) {
  function list({ channel = null, reminderType = null, eventType = null, status = 'active' } = {}) {
    const clauses = [];
    const params = [];
    if (channel) { clauses.push('channel=?'); params.push(channel); }
    if (reminderType) { clauses.push('reminder_type=?'); params.push(reminderType); }
    if (eventType) { clauses.push('event_type=?'); params.push(eventType); }
    if (status) { clauses.push('status=?'); params.push(status); }
    return db.all(`SELECT * FROM message_templates${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''} ORDER BY id DESC`, params).map(normalize);
  }

  function get(id) {
    const row = db.get('SELECT * FROM message_templates WHERE id=?', [Number(id)]);
    if (!row) throw notFound('القالب غير موجود');
    return normalize(row);
  }

  function getByKey(key) {
    const row = db.get('SELECT * FROM message_templates WHERE template_key=?', [String(key || '').toLowerCase()]);
    if (!row) throw notFound('القالب غير موجود');
    return normalize(row);
  }

  function save(input = {}, employeeId = null) {
    const id = input.id ? Number(input.id) : null;
    const existingById = id ? db.get('SELECT * FROM message_templates WHERE id=?', [id]) : null;
    if (id && !existingById) throw notFound('القالب غير موجود');
    const key = String(input.templateKey || input.template_key || existingById?.template_key || '').trim().toLowerCase();
    const name = String(input.name || existingById?.name || '').trim();
    const channel = String(input.channel || existingById?.channel || '');
    const body = String(input.body || existingById?.body || '').trim();
    if (!/^[a-z0-9][a-z0-9_-]{2,80}$/.test(key)) throw badRequest('معرّف القالب غير صالح');
    if (!name) throw badRequest('اسم القالب مطلوب');
    if (!CHANNELS.has(channel)) throw badRequest('قناة القالب غير مدعومة');
    if (!body) throw badRequest('نص القالب مطلوب');
    const variables = [...new Set([...body.matchAll(VARIABLE)].map((match) => match[1]))];
    const at = now();
    const existing = existingById || db.get('SELECT id FROM message_templates WHERE template_key=?', [key]);
    const values = [key, name, channel, input.reminderType ?? existingById?.reminder_type ?? null, input.eventType ?? existingById?.event_type ?? null, body, JSON.stringify(variables), input.status || existingById?.status || 'active', 'admin', employeeId || null, at, at];
    if (existing) {
      db.run(`UPDATE message_templates SET template_key=?, name=?, channel=?, reminder_type=?, event_type=?, body=?, variables_json=?, status=?, source='admin', created_by=COALESCE(created_by, ?), updated_at=? WHERE id=?`,
        [...values.slice(0, 8), values[9], at, existing.id]);
      return get(existing.id);
    }
    db.run(`INSERT INTO message_templates (template_key, name, channel, reminder_type, event_type, body, variables_json, status, source, created_by, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, values);
    return get(db.lastId());
  }

  function remove(id) {
    get(id);
    db.run('DELETE FROM message_templates WHERE id=?', [Number(id)]);
    return { deleted: true };
  }

  function normalize(row) {
    return {
      id: Number(row.id),
      templateKey: row.template_key,
      name: row.name,
      channel: row.channel,
      reminderType: row.reminder_type,
      eventType: row.event_type,
      body: row.body,
      variables: parseJson(row.variables_json),
      status: row.status,
      source: row.source,
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  return { list, get, getByKey, save, remove, CHANNELS };
}

module.exports = { createTemplateService };
