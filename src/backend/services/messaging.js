'use strict';

const crypto = require('crypto');
const { now } = require('../db');
const { badRequest, notFound } = require('../../shared/errors');
const { buildCampaignPreview } = require('./campaign-preview');
const { createCampaignPlan, approveCampaignPlan, isPlanCurrent } = require('./campaign-workflow');

function createMessagingService({ db, logs, events, channels, sync }) {
  function upsertCustomer({ name, phone, channelId, notes }) {
    if (!phone) throw badRequest('رقم العميل مطلوب');
    const existing = db.get('SELECT * FROM customers WHERE phone = ? AND channel_id IS ?', [phone, channelId ?? null]);
    if (existing) {
      if (name && name !== existing.name) {
        db.run('UPDATE customers SET name = ?, updated_at = ? WHERE id = ?', [name, now(), existing.id]);
        sync?.record('customer', existing.id, db.get('SELECT id, name, phone, channel_id, notes, created_at, updated_at FROM customers WHERE id = ?', [existing.id]));
      }
      return db.get('SELECT * FROM customers WHERE id = ?', [existing.id]);
    }
    db.run(
      'INSERT INTO customers (name, phone, channel_id, notes, created_at, updated_at) VALUES (?,?,?,?,?,?)',
      [name || null, phone, channelId ?? null, notes || null, now(), now()]
    );
    const id = db.lastId();
    sync?.record('customer', id, db.get('SELECT id, name, phone, channel_id, notes, created_at, updated_at FROM customers WHERE id = ?', [id]));
    events?.emit('customer.created', { id });
    return db.get('SELECT * FROM customers WHERE id = ?', [id]);
  }

  function findOrCreateConversation({ customerId, channelId, subject }) {
    const open = db.get(
      `SELECT * FROM conversations WHERE customer_id = ? AND status != 'closed' ORDER BY id DESC LIMIT 1`,
      [customerId]
    );
    if (open) return open;
    db.run(
      `INSERT INTO conversations (customer_id, channel_id, status, subject, last_message_at, created_at)
       VALUES (?,?, 'open', ?, ?, ?)`,
      [customerId, channelId ?? null, subject || null, now(), now()]
    );
    const id = db.lastId();
    sync?.record('conversation', id, db.get('SELECT id, customer_id, channel_id, status, assignee_id, ai_enabled, subject, last_message_at, created_at, closed_at FROM conversations WHERE id = ?', [id]));
    events?.emit('conversation.created', { id });
    return db.get('SELECT * FROM conversations WHERE id = ?', [id]);
  }

  function addMessage(conversationId, role, content, meta = null) {
    const conversation = db.get('SELECT * FROM conversations WHERE id = ?', [conversationId]);
    if (!conversation) throw notFound('المحادثة غير موجودة');
    if (!content || !String(content).trim()) throw badRequest('نص الرسالة مطلوب');
    db.run(
      'INSERT INTO messages (conversation_id, role, content, meta, created_at) VALUES (?,?,?,?,?)',
      [conversationId, role, String(content), meta ? JSON.stringify(meta) : null, now()]
    );
    const id = db.lastId();
    db.run('UPDATE conversations SET last_message_at = ? WHERE id = ?', [now(), conversationId]);
    sync?.record('message', id, db.get('SELECT id, conversation_id, role, content, meta, created_at FROM messages WHERE id = ?', [id]));
    sync?.record('conversation', conversationId, db.get('SELECT id, customer_id, channel_id, status, assignee_id, ai_enabled, subject, last_message_at, created_at, closed_at FROM conversations WHERE id = ?', [conversationId]));
    events?.emit('message.created', { conversationId, id, role });
    return db.get('SELECT * FROM messages WHERE id = ?', [id]);
  }

  function listConversations({ status, assigneeId, q, limit = 50, offset = 0 }) {
    const where = [];
    const params = [];
    if (status) { where.push('c.status = ?'); params.push(status); }
    if (assigneeId) { where.push('c.assignee_id = ?'); params.push(assigneeId); }
    if (q) {
      where.push('(cu.name LIKE ? OR cu.phone LIKE ? OR m.content LIKE ?)');
      params.push(`%${q}%`, `%${q}%`, `%${q}%`);
    }
    const sql = `
      SELECT c.*, cu.name AS customer_name, cu.phone AS customer_phone,
             e.name AS assignee_name, ch.name AS channel_name, ch.type AS channel_type,
             (SELECT content FROM messages WHERE conversation_id = c.id ORDER BY id DESC LIMIT 1) AS last_message,
             (SELECT COUNT(*) FROM messages WHERE conversation_id = c.id) AS message_count
      FROM conversations c
      JOIN customers cu ON cu.id = c.customer_id
      LEFT JOIN employees e ON e.id = c.assignee_id
      LEFT JOIN channels ch ON ch.id = c.channel_id
      LEFT JOIN messages m ON m.conversation_id = c.id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      GROUP BY c.id
      ORDER BY c.last_message_at DESC
      LIMIT ? OFFSET ?`;
    params.push(Number(limit), Number(offset));
    const rows = db.all(sql, params);
    const total = db.get(`SELECT COUNT(*) AS n FROM conversations c JOIN customers cu ON cu.id = c.customer_id ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`,
      params.slice(0, -2));
    return { items: rows.map(mapConversation), total: total?.n || 0 };
  }

  function mapConversation(row) {
    return {
      id: row.id,
      customerId: row.customer_id,
      customerName: row.customer_name,
      customerPhone: row.customer_phone,
      channelId: row.channel_id,
      channelName: row.channel_name,
      channelType: row.channel_type,
      status: row.status,
      assigneeId: row.assignee_id,
      assigneeName: row.assignee_name,
      aiEnabled: !!row.ai_enabled,
      subject: row.subject,
      lastMessage: row.last_message,
      messageCount: row.message_count,
      lastMessageAt: row.last_message_at,
      createdAt: row.created_at
    };
  }

  function getConversation(id) {
    const row = db.get(
      `SELECT c.*, cu.name AS customer_name, cu.phone AS customer_phone, cu.id AS customer_id,
              e.name AS assignee_name, ch.name AS channel_name, ch.type AS channel_type
       FROM conversations c
       JOIN customers cu ON cu.id = c.customer_id
       LEFT JOIN employees e ON e.id = c.assignee_id
       LEFT JOIN channels ch ON ch.id = c.channel_id
       WHERE c.id = ?`, [id]);
    if (!row) throw notFound('المحادثة غير موجودة');
    const messages = db.all('SELECT * FROM messages WHERE conversation_id = ? ORDER BY id ASC', [id]);
    return {
      ...mapConversation(row),
      customer: { id: row.customer_id, name: row.customer_name, phone: row.customer_phone },
      messages: messages.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        meta: m.meta ? safeJson(m.meta) : null,
        createdAt: m.created_at
      }))
    };
  }

  function assign(id, employeeId) {
    const conversation = db.get('SELECT * FROM conversations WHERE id = ?', [id]);
    if (!conversation) throw notFound('المحادثة غير موجودة');
    if (employeeId) {
      const employee = db.get("SELECT * FROM employees WHERE id = ? AND status = 'active'", [employeeId]);
      if (!employee) throw badRequest('الموظف غير موجود أو معطّل');
      db.run("UPDATE conversations SET assignee_id = ?, status = 'assigned' WHERE id = ?", [employeeId, id]);
    } else {
      db.run('UPDATE conversations SET assignee_id = NULL WHERE id = ?', [id]);
    }
    sync?.record('conversation', id, db.get('SELECT id, customer_id, channel_id, status, assignee_id, ai_enabled, subject, last_message_at, created_at, closed_at FROM conversations WHERE id = ?', [id]));
    events?.emit('conversation.assigned', { id, employeeId });
    return getConversation(id);
  }

  function setStatus(id, status) {
    if (!['open', 'pending', 'assigned', 'closed'].includes(status)) throw badRequest('حالة غير صالحة');
    const conversation = db.get('SELECT * FROM conversations WHERE id = ?', [id]);
    if (!conversation) throw notFound('المحادثة غير موجودة');
    db.run('UPDATE conversations SET status = ?, closed_at = ? WHERE id = ?',
      [status, status === 'closed' ? now() : null, id]);
    sync?.record('conversation', id, db.get('SELECT id, customer_id, channel_id, status, assignee_id, ai_enabled, subject, last_message_at, created_at, closed_at FROM conversations WHERE id = ?', [id]));
    events?.emit('conversation.status', { id, status });
    return getConversation(id);
  }

  function setAiEnabled(id, enabled) {
    db.run('UPDATE conversations SET ai_enabled = ? WHERE id = ?', [enabled ? 1 : 0, id]);
    sync?.record('conversation', id, db.get('SELECT id, customer_id, channel_id, status, assignee_id, ai_enabled, subject, last_message_at, created_at, closed_at FROM conversations WHERE id = ?', [id]));
    return getConversation(id);
  }

  function handoff(id, reason) {
    const conversation = db.get('SELECT * FROM conversations WHERE id = ?', [id]);
    if (!conversation) throw notFound('المحادثة غير موجودة');
    db.run("UPDATE conversations SET status = 'pending', ai_enabled = 0 WHERE id = ?", [id]);
    sync?.record('conversation', id, db.get('SELECT id, customer_id, channel_id, status, assignee_id, ai_enabled, subject, last_message_at, created_at, closed_at FROM conversations WHERE id = ?', [id]));
    addMessage(id, 'system', `تم تحويل المحادثة إلى موظف${reason ? `: ${reason}` : ''}`);
    events?.emit('conversation.handoff', { id, reason });
    logs?.info('conversations', 'تحويل محادثة إلى موظف', { conversationId: id, reason });
    return getConversation(id);
  }

  function inbound({ channelId, phone, name, text, meta }) {
    if (!text || !String(text).trim()) throw badRequest('نص الرسالة الواردة مطلوب');
    const providerMessageId = meta?.providerMessageId ? String(meta.providerMessageId) : null;
    if (providerMessageId) {
      const duplicate = db.get(
        `SELECT m.*, c.id AS conversation_id FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         WHERE m.meta LIKE ? ORDER BY m.id DESC LIMIT 1`,
        [`%"providerMessageId":"${providerMessageId.replace(/[%_]/g, '')}"%`]
      );
      if (duplicate) {
        return {
          duplicate: true,
          customer: null,
          conversation: getConversation(duplicate.conversation_id),
          message: duplicate
        };
      }
    }
    const customer = upsertCustomer({ name, phone, channelId });
    const conversation = findOrCreateConversation({ customerId: customer.id, channelId });
    const message = addMessage(conversation.id, 'user', text, meta);
    events?.emit('conversation.inbound', { conversationId: conversation.id, messageId: message.id });
    return { customer, conversation, message };
  }

  const SIMULATOR_SUBJECT = 'محاكي العميل';

  function isSimulatorConversation(conversation) {
    return Boolean(conversation && conversation.subject === SIMULATOR_SUBJECT && String(conversation.customerPhone || '').startsWith('sim-'));
  }

  function createSimulatorConversation({ name } = {}) {
    const phone = `sim-${crypto.randomUUID()}`;
    const customer = upsertCustomer({ name: String(name || 'عميل محاكي').slice(0, 80), phone, channelId: null });
    const conversation = findOrCreateConversation({ customerId: customer.id, channelId: null, subject: SIMULATOR_SUBJECT });
    return getConversation(conversation.id);
  }

  function simulatorConversation(id) {
    const conversation = getConversation(Number(id));
    if (!isSimulatorConversation(conversation)) throw notFound('جلسة محاكي العميل غير موجودة');
    return conversation;
  }

  function listSimulatorConversations(limit = 20) {
    const rows = db.all(
      `SELECT c.id FROM conversations c JOIN customers cu ON cu.id = c.customer_id
       WHERE c.subject = ? AND cu.phone LIKE 'sim-%' ORDER BY c.last_message_at DESC LIMIT ?`,
      [SIMULATOR_SUBJECT, Math.min(50, Number(limit) || 20)]
    );
    return { items: rows.map((row) => getConversation(row.id)) };
  }

  function resetSimulatorConversation(id) {
    const conversation = simulatorConversation(id);
    // Only local customer-simulator state is discarded; no store/cart/channel API.
    db.run('DELETE FROM settings WHERE key = ?', [`dialogue.v1:customer:${encodeURIComponent(String(conversation.id))}:default`]);
    db.run('DELETE FROM messages WHERE conversation_id = ?', [conversation.id]);
    db.run("UPDATE conversations SET status='open', ai_enabled=1, closed_at=NULL, last_message_at=? WHERE id=?", [now(), conversation.id]);
    addMessage(conversation.id, 'system', 'أُعيد ضبط جلسة المحاكاة.');
    return getConversation(conversation.id);
  }

  function listCustomers({ q, limit = 100, offset = 0 }) {
    const where = q ? 'WHERE c.name LIKE ? OR c.phone LIKE ?' : '';
    const params = q ? [`%${q}%`, `%${q}%`] : [];
    const items = db.all(
      `SELECT c.*, ch.name AS channel_name,
        (SELECT COUNT(*) FROM conversations WHERE customer_id = c.id) AS conversations_count,
        (SELECT MAX(last_message_at) FROM conversations WHERE customer_id = c.id) AS last_activity
       FROM customers c LEFT JOIN channels ch ON ch.id = c.channel_id
       ${where} ORDER BY c.updated_at DESC LIMIT ? OFFSET ?`,
      [...params, Number(limit), Number(offset)]
    );
    const total = db.get(`SELECT COUNT(*) AS n FROM customers c ${where}`, params);
    return {
      items: items.map((c) => ({
        id: c.id, name: c.name, phone: c.phone, channelId: c.channel_id, channelName: c.channel_name,
        notes: c.notes, conversationsCount: c.conversations_count, lastActivity: c.last_activity,
        createdAt: c.created_at, updatedAt: c.updated_at
      })),
      total: total?.n || 0
    };
  }

  function getCustomer(id) {
    const customer = db.get('SELECT * FROM customers WHERE id = ?', [id]);
    if (!customer) throw notFound('العميل غير موجود');
    const conversations = db.all('SELECT id, status, last_message_at FROM conversations WHERE customer_id = ? ORDER BY id DESC', [id]);
    return { ...customer, conversations };
  }

  function segmentCustomers({ segment = 'active', days = 30, limit = 100 } = {}) {
    const allowed = new Set(['active', 'inactive', 'new', 'unreplied', 'all']);
    const selected = allowed.has(segment) ? segment : 'active';
    const windowDays = Math.min(365, Math.max(1, Number(days) || 30));
    const max = Math.min(500, Math.max(1, Number(limit) || 100));
    const since = new Date(Date.now() - windowDays * 86400000).toISOString();
    const lastActivity = '(SELECT MAX(last_message_at) FROM conversations WHERE customer_id = c.id)';
    const latestRole = `(SELECT role FROM messages m JOIN conversations cx ON cx.id = m.conversation_id
      WHERE cx.customer_id = c.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1)`;
    const conditions = {
      active: `${lastActivity} >= ?`,
      inactive: `(${lastActivity} IS NULL OR ${lastActivity} < ?)`,
      new: 'c.created_at >= ?',
      unreplied: `${latestRole} = 'user'`,
      all: '1 = 1'
    };
    const params = selected === 'unreplied' || selected === 'all' ? [] : [since];
    const rows = db.all(`SELECT c.id, c.name, c.phone, c.channel_id, ch.name AS channel_name, c.created_at,
      ${lastActivity} AS last_activity,
      (SELECT COUNT(*) FROM conversations WHERE customer_id = c.id) AS conversations_count
      FROM customers c LEFT JOIN channels ch ON ch.id = c.channel_id WHERE ${conditions[selected]}
      ORDER BY last_activity DESC, c.updated_at DESC LIMIT ?`, [...params, max]);
    return {
      segment: selected,
      days: windowDays,
      since: selected === 'unreplied' || selected === 'all' ? null : since,
      source: 'قاعدة بيانات التطبيق',
      criteria: selected === 'active' ? 'آخر نشاط داخل الفترة' : selected === 'inactive' ? 'لا نشاط أو آخر نشاط خارج الفترة' : selected === 'new' ? 'تاريخ إنشاء العميل داخل الفترة' : selected === 'unreplied' ? 'آخر رسالة من العميل دون رد' : 'كل العملاء',
      total: rows.length,
      items: rows.map((row) => ({ id: row.id, name: row.name, phone: row.phone, channelId: row.channel_id, channelName: row.channel_name || null, createdAt: row.created_at, lastActivity: row.last_activity, conversationsCount: row.conversations_count }))
    };
  }

  function updateCustomer(id, patch) {
    const customer = db.get('SELECT * FROM customers WHERE id = ?', [id]);
    if (!customer) throw notFound('العميل غير موجود');
    db.run('UPDATE customers SET name = ?, phone = ?, notes = ?, updated_at = ? WHERE id = ?',
      [patch.name ?? customer.name, patch.phone ?? customer.phone, patch.notes ?? customer.notes, now(), id]);
    sync?.record('customer', id, db.get('SELECT id, name, phone, channel_id, notes, created_at, updated_at FROM customers WHERE id = ?', [id]));
    return getCustomer(id);
  }

  function previewCampaign({ segment = 'active', days = 30, limit = 100, message = '', channel = null, scheduledAt = null, campaignType = 'broadcast' } = {}) {
    const audience = segmentCustomers({ segment, days, limit });
    return buildCampaignPreview({ audience, message, channel, scheduledAt, campaignType });
  }

  function isCampaignPreviewCurrent(preview, input = {}) {
    const current = previewCampaign(input);
    return { current: current.previewId === preview?.previewId, previewId: current.previewId, preview: current };
  }

  function planCampaign(preview, schedule) {
    return createCampaignPlan(preview, schedule);
  }

  function approveCampaignPlanLocal(plan, approval) {
    return approveCampaignPlan(plan, approval);
  }

  function isCampaignPlanCurrent(plan, preview) {
    return isPlanCurrent(plan, preview);
  }

  function stats() {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return {
      conversationsOpen: db.get("SELECT COUNT(*) AS n FROM conversations WHERE status != 'closed'")?.n || 0,
      conversationsToday: db.get('SELECT COUNT(*) AS n FROM conversations WHERE created_at >= ?', [today.toISOString()])?.n || 0,
      messagesToday: db.get('SELECT COUNT(*) AS n FROM messages WHERE created_at >= ?', [today.toISOString()])?.n || 0,
      customers: db.get('SELECT COUNT(*) AS n FROM customers')?.n || 0,
      employeesActive: db.get("SELECT COUNT(*) AS n FROM employees WHERE status = 'active'")?.n || 0,
      channelsActive: db.get("SELECT COUNT(*) AS n FROM channels WHERE status = 'active'")?.n || 0,
      aiRepliesToday: db.get("SELECT COUNT(*) AS n FROM messages WHERE role = 'assistant' AND created_at >= ?", [today.toISOString()])?.n || 0
    };
  }

  function safeJson(value) {
    try { return JSON.parse(value); } catch { return value; }
  }

  return {
    upsertCustomer, findOrCreateConversation, addMessage, listConversations, getConversation,
    assign, setStatus, setAiEnabled, handoff, inbound, listCustomers, segmentCustomers, previewCampaign, isCampaignPreviewCurrent, planCampaign, approveCampaignPlanLocal, isCampaignPlanCurrent, getCustomer, updateCustomer, stats,
    createSimulatorConversation, simulatorConversation, listSimulatorConversations, resetSimulatorConversation, isSimulatorConversation
  };
}

module.exports = { createMessagingService };
