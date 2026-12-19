'use strict';

const { AppError } = require('../../shared/errors');

function createStoreOrdersService({ db, store, logs }) {
  function normalizeOrder(input) {
    const id = Number(input?.id);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    return {
      ...input,
      id,
      status: input.status == null ? null : String(input.status).slice(0, 80),
      payment_status: input.payment_status == null ? null : String(input.payment_status).slice(0, 80),
      amount: input.amount == null || input.amount === '' ? null : (Number.isFinite(Number(input.amount)) ? Number(input.amount) : null),
      customer_id: input.customer_id == null ? null : Number(input.customer_id),
      created_at: input.created_at ? String(input.created_at) : null
    };
  }

  function hydrate(row) {
    if (!row) return null;
    let source = {};
    try { source = JSON.parse(row.payload_json || '{}'); } catch { source = {}; }
    return {
      id: Number(row.id), status: row.status, payment_status: row.payment_status,
      amount: row.amount == null ? null : Number(row.amount), created_at: row.created_at,
      first_seen_at: row.first_seen_at, updated_at: row.updated_at, is_read: Boolean(row.is_read), source
    };
  }

  function list({ limit = 50, days = 30, unreadOnly = false, offset = 0 } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    const safeDays = Math.max(1, Math.min(90, Number(days) || 30));
    const safeOffset = Math.max(0, Math.min(1000000, Number(offset) || 0));
    const cutoff = new Date(Date.now() - safeDays * 86400000).toISOString();
    const rows = db.all(`SELECT * FROM store_orders WHERE (created_at IS NULL OR created_at >= ?)
      ${unreadOnly ? 'AND is_read=0' : ''} ORDER BY COALESCE(created_at, first_seen_at) DESC, id DESC LIMIT ? OFFSET ?`, [cutoff, safeLimit, safeOffset]);
    const total = Number(db.get(`SELECT COUNT(*) AS n FROM store_orders WHERE (created_at IS NULL OR created_at >= ?) ${unreadOnly ? 'AND is_read=0' : ''}`, [cutoff])?.n || 0);
    return { items: rows.map(hydrate), total, days: safeDays, offset: safeOffset, hasMore: safeOffset + rows.length < total };
  }

  async function sync({ limit = 50, days = 7, offset = 0 } = {}) {
    const safeLimit = Math.max(1, Math.min(50, Number(limit) || 50));
    const safeDays = Math.max(1, Math.min(90, Number(days) || 7));
    const safeOffset = Math.max(0, Math.min(1000000, Number(offset) || 0));
    try {
      const result = await store.listOrders({ days: safeDays, limit: safeLimit, offset: safeOffset });
      const incoming = (Array.isArray(result.orders) ? result.orders : []).map(normalizeOrder).filter(Boolean);
      const state = db.get('SELECT last_success_at FROM store_order_sync_state WHERE id=1');
      const isInitialized = Boolean(state?.last_success_at);
      const at = new Date().toISOString();
      const newOrders = [];
      db.transaction(() => {
        for (const order of incoming) {
          const exists = db.get('SELECT id FROM store_orders WHERE id=?', [order.id]);
          db.run(`INSERT INTO store_orders (id,status,payment_status,amount,created_at,payload_json,first_seen_at,updated_at,is_read)
            VALUES (?,?,?,?,?,?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET status=excluded.status,payment_status=excluded.payment_status,
              amount=excluded.amount,created_at=excluded.created_at,payload_json=excluded.payload_json,updated_at=excluded.updated_at`,
          [order.id, order.status, order.payment_status, order.amount, order.created_at, JSON.stringify(order), at, at, isInitialized ? 0 : 1]);
          if (isInitialized && !exists) newOrders.push(order);
        }
        db.run(`INSERT INTO store_order_sync_state (id,last_success_at,last_error,updated_at) VALUES (1,?,NULL,?)
          ON CONFLICT(id) DO UPDATE SET last_success_at=excluded.last_success_at,last_error=NULL,updated_at=excluded.updated_at`, [at, at]);
      });
      if (newOrders.length) logs?.info('store_orders', 'وصول طلبات متجر جديدة', { count: newOrders.length, ids: newOrders.map((item) => item.id) });
      return { ...list({ limit: safeLimit, days: safeDays, offset: safeOffset }), hasMore: result.hasMore ?? (safeOffset + incoming.length < (result.total || 0)), nextOffset: result.nextOffset ?? safeOffset + incoming.length, newOrders, syncedAt: at, source: result.source || 'جسر المتجر' };
    } catch (error) {
      const at = new Date().toISOString();
      const safeError = String(error.code || 'SYNC_FAILED').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 80) || 'SYNC_FAILED';
      try {
        db.run(`INSERT INTO store_order_sync_state (id,last_error,updated_at) VALUES (1,?,?)
          ON CONFLICT(id) DO UPDATE SET last_error=excluded.last_error,updated_at=excluded.updated_at`, [safeError, at]);
      } catch { /* keep original bridge error */ }
      logs?.warn('store_orders', 'تعذرت مزامنة طلبات المتجر', { code: error.code || null });
      throw error;
    }
  }

  function get(id) {
    const orderId = Number(id);
    if (!Number.isSafeInteger(orderId) || orderId <= 0) throw new AppError('INVALID_ORDER_ID', 'معرّف الطلب غير صالح', 400);
    const row = db.get('SELECT * FROM store_orders WHERE id=?', [orderId]);
    if (!row) throw new AppError('ORDER_NOT_FOUND', 'الطلب غير موجود في النسخة المحلية؛ حدّث القائمة أولًا', 404);
    return hydrate(row);
  }

  function markRead(id) {
    const orderId = Number(id);
    if (!Number.isSafeInteger(orderId) || orderId <= 0) throw new AppError('INVALID_ORDER_ID', 'معرّف الطلب غير صالح', 400);
    db.run('UPDATE store_orders SET is_read=1 WHERE id=?', [orderId]);
    return get(orderId);
  }

  async function refreshDetails(id) {
    const orderId = Number(id);
    if (!Number.isSafeInteger(orderId) || orderId <= 0) throw new AppError('INVALID_ORDER_ID', 'معرّف الطلب غير صالح', 400);
    const remote = await store.getOrderDetails({ orderId });
    const order = normalizeOrder(remote.order || remote);
    if (!order) throw new AppError('INVALID_ORDER', 'أعاد الجسر بيانات طلب غير صالحة', 502);
    const existing = db.get('SELECT * FROM store_orders WHERE id=?', [orderId]);
    const at = new Date().toISOString();
    db.run(`INSERT INTO store_orders (id,status,payment_status,amount,created_at,payload_json,first_seen_at,updated_at,is_read)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,payment_status=excluded.payment_status,
      amount=excluded.amount,created_at=excluded.created_at,payload_json=excluded.payload_json,updated_at=excluded.updated_at`,
    [order.id, order.status, order.payment_status, order.amount, order.created_at, JSON.stringify(order), existing?.first_seen_at || at, at, existing?.is_read || 0]);
    return get(orderId);
  }

  async function getDetails(id) {
    try { return await refreshDetails(id); }
    catch (error) {
      const cached = db.get('SELECT id FROM store_orders WHERE id=?', [Number(id)]);
      if (!cached) throw error;
      return { ...get(id), details_stale: true };
    }
  }

  async function updateStatus(id, status, employeeId = null) {
    const orderId = Number(id);
    const allowed = ['pending', 'processing', 'completed', 'canceled', 'returned', 'failed'];
    if (!Number.isSafeInteger(orderId) || orderId <= 0) throw new AppError('INVALID_ORDER_ID', 'معرّف الطلب غير صالح', 400);
    if (!allowed.includes(String(status))) throw new AppError('INVALID_ORDER_STATUS', 'حالة الطلب غير مدعومة', 400);
    const before = get(orderId);
    const result = await store.updateOrderStatus({ orderId, status: String(status) });
    const at = new Date().toISOString();
    const payload = { ...before.source, status: String(status) };
    db.run('UPDATE store_orders SET status=?,payload_json=?,updated_at=? WHERE id=?', [String(status), JSON.stringify(payload), at, orderId]);
    logs?.info('store_orders', 'تغيير حالة طلب المتجر', { orderId, from: before.status, to: String(status), employeeId: employeeId || null });
    return { ...get(orderId), remote: result };
  }

  function status() {
    const row = db.get('SELECT last_success_at,last_error,updated_at FROM store_order_sync_state WHERE id=1');
    return row || { last_success_at: null, last_error: null, updated_at: null };
  }

  return { list, sync, get, getDetails, refreshDetails, updateStatus, markRead, status };
}

module.exports = { createStoreOrdersService };
