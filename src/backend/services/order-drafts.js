'use strict';

const crypto = require('crypto');
const { now } = require('../db');
const { badRequest, notFound } = require('../../shared/errors');

const MAX_OPEN_DRAFTS_PER_PHONE = 3;
const ALLOWED_PAYMENT_METHODS = new Set(['cod', 'bank_transfer', 'local_wallet']);
const ALLOWED_INSIGHT_TYPES = new Set([
  'unknown_question',
  'out_of_stock',
  'not_found',
  'handoff',
  'draft_created',
  'draft_confirmed',
  'draft_approved',
  'draft_cancelled',
  'restock_interest'
]);

function cleanPhone(phone) {
  return String(phone || '').trim().replace(/[\s()-]/g, '').replace(/^\+/, '');
}

function isValidPhone(phone) {
  return /^\d{7,15}$/.test(cleanPhone(phone));
}

function parseJson(value, fallback = []) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

/**
 * خدمة مسودات الطلبات المساعدة وإحصاءات البوت.
 * - تحسب الأسعار والإجماليات برمجيًا من المتجر الحي فقط (ممنوع اعتماد أسعار من النموذج).
 * - تمنع تأكيد الطلب قبل عرض الملخص وتأكيد العميل الصريح.
 * - تمنع التكرار باستخدام idempotency_key وتحدّ عدد المسودات المفتوحة لكل رقم.
 */
function createOrderDraftsService({ db, store, logs = null, maxOpenPerPhone = MAX_OPEN_DRAFTS_PER_PHONE }) {
  function recordInsight({ eventType, conversationId = null, phone = null, productId = null, query = null, details = {} }) {
    const type = ALLOWED_INSIGHT_TYPES.has(eventType) ? eventType : 'unknown_question';
    db.run(
      `INSERT INTO bot_insights_events (event_type, conversation_id, customer_phone, product_id, query_text, details_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        type,
        conversationId ? Number(conversationId) : null,
        phone ? cleanPhone(phone) : null,
        productId ? Number(productId) : null,
        query ? String(query).slice(0, 500) : null,
        JSON.stringify(details || {}),
        now()
      ]
    );
    return db.get('SELECT * FROM bot_insights_events WHERE id = ?', [db.lastId()]);
  }

  function hydrate(row) {
    if (!row) return null;
    return {
      id: Number(row.id),
      conversationId: row.conversation_id ? Number(row.conversation_id) : null,
      idempotencyKey: row.idempotency_key,
      customerName: row.customer_name,
      customerPhone: row.customer_phone,
      city: row.city,
      district: row.district,
      address: row.address,
      landmark: row.landmark,
      notes: row.notes,
      items: parseJson(row.items_json, []),
      subtotal: Number(row.subtotal) || 0,
      deliveryFee: Number(row.delivery_fee) || 0,
      total: Number(row.total) || 0,
      currency: row.currency,
      paymentMethod: row.payment_method,
      checkoutUrl: row.checkout_url,
      summaryShown: Boolean(row.summary_shown),
      status: row.status,
      approvedBy: row.approved_by,
      approvedAt: row.approved_at,
      cancelledBy: row.cancelled_by,
      cancelledAt: row.cancelled_at,
      cancelReason: row.cancel_reason,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  async function resolveVerifiedItems(rawItems) {
    if (!Array.isArray(rawItems) || !rawItems.length) {
      throw badRequest('يجب تحديد منتج واحد على الأقل');
    }
    const verified = [];
    let subtotal = 0;
    let currency = 'YER';

    for (const entry of rawItems) {
      const productId = Number(entry?.product_id ?? entry?.productId ?? entry?.id);
      const qty = Math.floor(Number(entry?.quantity ?? entry?.qty ?? 0));
      if (!Number.isSafeInteger(productId) || productId <= 0) {
        throw badRequest('معرّف المنتج غير صالح');
      }
      if (!Number.isFinite(qty) || qty <= 0 || qty > 100) {
        throw badRequest('الكمية يجب أن تكون بين 1 و 100');
      }
      if (!store || typeof store.getProduct !== 'function') {
        throw badRequest('مصدر بيانات المتجر غير متاح للتحقق من السعر والمخزون');
      }
      const res = await store.getProduct(productId);
      const product = res?.product || res;
      if (!product || !product.id) {
        recordInsight({ eventType: 'not_found', productId, details: { reason: 'product_missing' } });
        throw notFound(`المنتج #${productId} غير موجود في المتجر`);
      }

      const stock = product.stock ?? product.quantity ?? null;
      if (stock !== null && Number(stock) < qty) {
        recordInsight({ eventType: 'out_of_stock', productId, details: { requested: qty, available: Number(stock) } });
        throw badRequest(`المخزون غير كافٍ للمنتج «${product.name || productId}» (المتاح: ${stock})`);
      }

      const unitPrice = Number(product.price ?? product.unit_price);
      if (!Number.isFinite(unitPrice) || unitPrice < 0) {
        throw badRequest(`تعذر قراءة السعر الحي للمنتج «${product.name || productId}»`);
      }
      if (product.currency || product.currency_code) {
        currency = String(product.currency || product.currency_code);
      }
      const lineTotal = Math.round(unitPrice * qty * 100) / 100;
      subtotal = Math.round((subtotal + lineTotal) * 100) / 100;
      verified.push({
        productId: Number(product.id),
        name: String(product.name || `منتج #${product.id}`),
        quantity: qty,
        unitPrice,
        lineTotal
      });
    }

    return { items: verified, subtotal, currency };
  }

  function buildSummaryText(draft) {
    const itemLines = draft.items.map((i) => `- ${i.name} × ${i.quantity} = ${i.lineTotal} ${draft.currency}`).join('\n');
    return [
      `ملخص مسودة الطلب #${draft.id}:`,
      itemLines,
      `الإجمالي: ${draft.total} ${draft.currency} (${draft.paymentMethod === 'cod' ? 'الدفع عند الاستلام' : draft.paymentMethod})`,
      `الاسم: ${draft.customerName || '—'} | الهاتف: ${draft.customerPhone}`,
      `العنوان: ${[draft.city, draft.district, draft.address, draft.landmark].filter(Boolean).join(' - ') || '—'}`,
      'هل تؤكد إرسال هذا الطلب للمراجعة؟'
    ].join('\n');
  }

  async function startOrUpdateDraft(input = {}) {
    const phone = cleanPhone(input.customerPhone || input.phone);
    if (!isValidPhone(phone)) throw badRequest('رقم الهاتف غير صالح (يجب أن يكون 7-15 رقمًا)');

    const paymentMethod = String(input.paymentMethod || input.payment_method || 'cod');
    if (!ALLOWED_PAYMENT_METHODS.has(paymentMethod)) {
      throw badRequest('طريقة الدفع غير مدعومة داخل المحادثة (ممنوع الدفع الإلكتروني هنا)');
    }

    const idempotencyKey = String(
      input.idempotencyKey || input.idempotency_key || crypto.createHash('sha256').update(`${input.conversationId || 0}:${phone}:${JSON.stringify(input.items || [])}`).digest('hex').slice(0, 32)
    );

    const existing = db.get('SELECT * FROM assistant_order_drafts WHERE idempotency_key = ?', [idempotencyKey]);
    if (existing) {
      const hydrated = hydrate(existing);
      return { draft: hydrated, duplicate: true, summary: buildSummaryText(hydrated) };
    }

    // التحقق من حد الطلبات المفتوحة لكل رقم
    const openCount = Number(
      db.get("SELECT COUNT(*) AS n FROM assistant_order_drafts WHERE customer_phone = ? AND status IN ('draft','awaiting_confirmation')", [phone])?.n || 0
    );
    if (openCount >= maxOpenPerPhone) {
      throw badRequest(`تجاوزت الحد الأقصى للطلبات المفتوحة (${maxOpenPerPhone}) لهذا الرقم`);
    }

    const verified = await resolveVerifiedItems(input.items);
    const total = verified.subtotal; // الشحن يُحدد بعد تأكيد المدينة/الموظف

    let checkoutUrl = null;
    if (store && typeof store.getCheckoutLink === 'function' && input.conversationId) {
      try {
        const link = await store.getCheckoutLink(input.conversationId);
        checkoutUrl = link?.checkoutUrl || link?.checkout_url || null;
      } catch { /* بديل اختياري */ }
    }

    const ts = now();
    db.run(
      `INSERT INTO assistant_order_drafts (
        conversation_id, idempotency_key, customer_name, customer_phone, city, district, address, landmark, notes,
        items_json, subtotal, delivery_fee, total, currency, payment_method, checkout_url, summary_shown, status, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,'awaiting_confirmation',?,?)`,
      [
        input.conversationId ? Number(input.conversationId) : null,
        idempotencyKey,
        input.customerName || input.name || null,
        phone,
        input.city || null,
        input.district || null,
        input.address || null,
        input.landmark || null,
        input.notes || null,
        JSON.stringify(verified.items),
        verified.subtotal,
        0,
        total,
        verified.currency,
        paymentMethod,
        checkoutUrl,
        ts,
        ts
      ]
    );
    const draft = hydrate(db.get('SELECT * FROM assistant_order_drafts WHERE id = ?', [db.lastId()]));
    recordInsight({
      eventType: 'draft_created',
      conversationId: draft.conversationId,
      phone: draft.customerPhone,
      details: { draftId: draft.id, total: draft.total, currency: draft.currency }
    });
    logs?.info?.('order_drafts', 'إنشاء مسودة طلب مساعدة', { draftId: draft.id, phone, total });
    return { draft, duplicate: false, summary: buildSummaryText(draft) };
  }

  function confirmDraft({ draftId, confirmed = false }) {
    const row = db.get('SELECT * FROM assistant_order_drafts WHERE id = ?', [Number(draftId)]);
    if (!row) throw notFound('مسودة الطلب غير موجودة');
    if (row.status === 'confirmed') return { draft: hydrate(row), alreadyConfirmed: true };
    if (row.status === 'cancelled') throw badRequest('تم إلغاء هذه المسودة سابقًا');
    if (!row.summary_shown) throw badRequest('يجب عرض ملخص الطلب للعميل قبل التأكيد');
    if (confirmed !== true) throw badRequest('يتطلب تأكيد العميل الصريح (confirmed=true)');

    const ts = now();
    db.run("UPDATE assistant_order_drafts SET status = 'confirmed', updated_at = ? WHERE id = ?", [ts, row.id]);
    const draft = hydrate(db.get('SELECT * FROM assistant_order_drafts WHERE id = ?', [row.id]));
    recordInsight({
      eventType: 'draft_confirmed',
      conversationId: draft.conversationId,
      phone: draft.customerPhone,
      details: { draftId: draft.id, total: draft.total }
    });
    return { draft, confirmed: true };
  }

  function list({ status = null, limit = 50 } = {}) {
    const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
    const rows = status
      ? db.all('SELECT * FROM assistant_order_drafts WHERE status = ? ORDER BY id DESC LIMIT ?', [String(status), safeLimit])
      : db.all('SELECT * FROM assistant_order_drafts ORDER BY id DESC LIMIT ?', [safeLimit]);
    return rows.map(hydrate);
  }

  function approve(id, employeeId = null) {
    const row = db.get('SELECT * FROM assistant_order_drafts WHERE id = ?', [Number(id)]);
    if (!row) throw notFound('مسودة الطلب غير موجودة');
    if (row.status === 'cancelled') throw badRequest('لا يمكن اعتماد مسودة ملغاة');
    const ts = now();
    db.run("UPDATE assistant_order_drafts SET status='approved', approved_by=?, approved_at=?, updated_at=? WHERE id=?", [employeeId, ts, ts, row.id]);
    const draft = hydrate(db.get('SELECT * FROM assistant_order_drafts WHERE id = ?', [row.id]));
    recordInsight({ eventType: 'draft_approved', conversationId: draft.conversationId, phone: draft.customerPhone, details: { draftId: draft.id, approvedBy: employeeId } });
    return draft;
  }

  function cancel(id, employeeId = null, reason = null) {
    const row = db.get('SELECT * FROM assistant_order_drafts WHERE id = ?', [Number(id)]);
    if (!row) throw notFound('مسودة الطلب غير موجودة');
    const ts = now();
    db.run("UPDATE assistant_order_drafts SET status='cancelled', cancelled_by=?, cancelled_at=?, cancel_reason=?, updated_at=? WHERE id=?", [employeeId, ts, reason ? String(reason).slice(0, 300) : null, ts, row.id]);
    const draft = hydrate(db.get('SELECT * FROM assistant_order_drafts WHERE id = ?', [row.id]));
    recordInsight({ eventType: 'draft_cancelled', conversationId: draft.conversationId, phone: draft.customerPhone, details: { draftId: draft.id, cancelledBy: employeeId, reason } });
    return draft;
  }

  function getInsights(days = 30) {
    const safeDays = Math.min(365, Math.max(1, Number(days) || 30));
    const since = new Date(Date.now() - safeDays * 86400000).toISOString();
    const byType = db.all(
      'SELECT event_type, COUNT(*) AS count FROM bot_insights_events WHERE created_at >= ? GROUP BY event_type ORDER BY count DESC',
      [since]
    );
    const recent = db.all('SELECT * FROM bot_insights_events WHERE created_at >= ? ORDER BY id DESC LIMIT 50', [since]);
    const draftsByStatus = db.all('SELECT status, COUNT(*) AS count FROM assistant_order_drafts WHERE created_at >= ? GROUP BY status', [since]);
    return { days: safeDays, since, byType, draftsByStatus, recent };
  }

  return {
    startOrUpdateDraft,
    confirmDraft,
    recordInsight,
    list,
    approve,
    cancel,
    getInsights,
    buildSummaryText
  };
}

module.exports = { createOrderDraftsService, MAX_OPEN_DRAFTS_PER_PHONE, isValidPhone };
