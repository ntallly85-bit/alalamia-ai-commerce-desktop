'use strict';

const { now } = require('../db');
const { badRequest } = require('../../shared/errors');

function createSyncService({ db }) {
  function encodeCursor(value) {
    return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
  }

  function decodeCursor(value) {
    if (!value) return null;
    try { return JSON.parse(Buffer.from(String(value), 'base64url').toString('utf8')); } catch { throw badRequest('cursor غير صالح'); }
  }

  function record(entityType, entityId, payload, operation = 'upsert') {
    db.run(
      'INSERT INTO android_sync_changes (entity_type, entity_id, operation, payload, created_at) VALUES (?,?,?,?,?)',
      [String(entityType), Number(entityId), String(operation), JSON.stringify(payload), now()]
    );
  }

  function scopeOf(deviceId) {
    const row = db.get('SELECT sync_scope FROM android_devices WHERE id = ?', [Number(deviceId)]);
    return row?.sync_scope === 'all' ? 'all' : 'own';
  }

  function allowedFor(deviceId) {
    const customers = new Set(db.all(
      `SELECT DISTINCT c.id FROM customers c JOIN android_contacts a
       ON a.device_id = ? AND (a.phone_number = c.phone OR a.normalized_phone = c.phone
          OR REPLACE(REPLACE(REPLACE(c.phone,'+',''),' ',''),'-','') = REPLACE(REPLACE(REPLACE(a.phone_number,'+',''),' ',''),'-',''))`,
      [Number(deviceId)]
    ).map((row) => row.id));
    const conversationIds = customers.size
      ? new Set(db.all(`SELECT id FROM conversations WHERE customer_id IN (${[...customers].map(() => '?').join(',')})`, [...customers]).map((row) => row.id))
      : new Set();
    return { customers, conversations: conversationIds };
  }

  function snapshot(offset, limit, deviceId, scope) {
    if (scope === 'all') {
      const customers = db.all(
        'SELECT id, name, phone, channel_id, notes, created_at, updated_at FROM customers ORDER BY id LIMIT ? OFFSET ?',
        [limit, offset]
      );
      const conversations = db.all(
        'SELECT id, customer_id, channel_id, status, assignee_id, ai_enabled, subject, last_message_at, created_at, closed_at FROM conversations ORDER BY id LIMIT ? OFFSET ?',
        [limit, offset]
      );
      const messages = db.all(
        'SELECT id, conversation_id, role, content, meta, created_at FROM messages ORDER BY id LIMIT ? OFFSET ?',
        [limit, offset]
      );
      const counts = {
        customers: db.get('SELECT COUNT(*) AS n FROM customers')?.n || 0,
        conversations: db.get('SELECT COUNT(*) AS n FROM conversations')?.n || 0,
        messages: db.get('SELECT COUNT(*) AS n FROM messages')?.n || 0
      };
      return { customers, conversations, messages, hasMore: Object.values(counts).some((count) => count > offset + limit), counts };
    }

    const allowed = allowedFor(deviceId);
    const customerIds = [...allowed.customers];
    const conversationIds = [...allowed.conversations];
    const customers = customerIds.length
      ? db.all(`SELECT id, name, phone, channel_id, notes, created_at, updated_at FROM customers WHERE id IN (${customerIds.map(() => '?').join(',')}) ORDER BY id LIMIT ? OFFSET ?`, [...customerIds, limit, offset])
      : [];
    const conversations = conversationIds.length
      ? db.all(`SELECT id, customer_id, channel_id, status, assignee_id, ai_enabled, subject, last_message_at, created_at, closed_at FROM conversations WHERE id IN (${conversationIds.map(() => '?').join(',')}) ORDER BY id LIMIT ? OFFSET ?`, [...conversationIds, limit, offset])
      : [];
    const messages = conversationIds.length
      ? db.all(`SELECT id, conversation_id, role, content, meta, created_at FROM messages WHERE conversation_id IN (${conversationIds.map(() => '?').join(',')}) ORDER BY id LIMIT ? OFFSET ?`, [...conversationIds, limit, offset])
      : [];
    const counts = { customers: customerIds.length, conversations: conversationIds.length, messages: conversationIds.length ? db.get(`SELECT COUNT(*) AS n FROM messages WHERE conversation_id IN (${conversationIds.map(() => '?').join(',')})`, conversationIds)?.n || 0 : 0 };
    return { customers, conversations, messages, hasMore: Object.values(counts).some((count) => count > offset + limit), counts };
  }

  function pull(deviceId, cursor, requestedLimit = 50) {
    const limit = Math.min(100, Math.max(1, Number(requestedLimit) || 50));
    const decoded = decodeCursor(cursor);
    const scope = scopeOf(deviceId);
    if (!decoded) {
      const anchor = db.get('SELECT COALESCE(MAX(id), 0) AS id FROM android_sync_changes')?.id || 0;
      const page = snapshot(0, limit, deviceId, scope);
      const next = page.hasMore ? encodeCursor({ kind: 'snapshot', offset: limit, anchor }) : encodeCursor({ kind: 'changes', id: anchor });
      return { mode: 'snapshot', ...page, changes: [], cursor: next, hasMore: page.hasMore };
    }

    if (decoded.kind === 'snapshot') {
      const page = snapshot(Number(decoded.offset) || 0, limit, deviceId, scope);
      const next = page.hasMore
        ? encodeCursor({ kind: 'snapshot', offset: (Number(decoded.offset) || 0) + limit, anchor: Number(decoded.anchor) || 0 })
        : encodeCursor({ kind: 'changes', id: Number(decoded.anchor) || 0 });
      return { mode: 'snapshot', ...page, changes: [], cursor: next, hasMore: page.hasMore };
    }

    if (decoded.kind !== 'changes' || !Number.isInteger(Number(decoded.id)) || Number(decoded.id) < 0) {
      throw badRequest('cursor غير صالح');
    }
    const rows = db.all(
      'SELECT id, entity_type, entity_id, operation, payload, created_at FROM android_sync_changes WHERE id > ? ORDER BY id ASC LIMIT ?',
      [Number(decoded.id), limit]
    );
    const allowed = scope === 'all' ? null : allowedFor(deviceId);
    const changes = rows.filter((row) => {
      if (!allowed) return true;
      if (row.entity_type === 'customer') return allowed.customers.has(Number(row.entity_id));
      if (row.entity_type === 'conversation') return allowed.conversations.has(Number(row.entity_id));
      if (row.entity_type === 'message') return allowed.conversations.has(Number(safeJson(row.payload)?.conversation_id ?? -1));
      return false;
    }).map((row) => ({
      sequence: row.id,
      entityType: row.entity_type,
      entityId: row.entity_id,
      operation: row.operation,
      payload: safeJson(row.payload),
      createdAt: row.created_at
    }));
    const nextId = rows.length ? rows[rows.length - 1].id : Number(decoded.id);
    return { mode: 'changes', customers: [], conversations: [], messages: [], changes, cursor: encodeCursor({ kind: 'changes', id: nextId }), hasMore: rows.length === limit };
  }

  function ack(deviceId, cursor) {
    const normalized = String(cursor || '').trim();
    if (!normalized) throw badRequest('cursor مطلوب');
    db.run(
      'INSERT OR IGNORE INTO android_sync_acks (device_id, cursor, created_at) VALUES (?,?,?)',
      [Number(deviceId), normalized, now()]
    );
    return { acknowledged: true, cursor: normalized };
  }

  function safeJson(value) {
    try { return JSON.parse(value); } catch { return null; }
  }

  return { record, pull, ack };
}

module.exports = { createSyncService };
