'use strict';

const { AppError, ERROR_CODES, badRequest, notFound } = require('../../shared/errors');

const OPEN_STATUSES = ['draft', 'pending_approval', 'approved'];
// Phase 2 Task 2: explicit local payment/order state machine layered on the
// existing draft lifecycle. Stored in the existing `status` column (no new
// migration): draft -> pending_approval -> approved -> awaiting_payment ->
// paid | failed | cancelled. COD drafts skip awaiting_payment (approved is
// their terminal operational state). No live payment is ever taken here;
// `paid`/`failed` are recorded from an external/manual confirmation only.
const PAYMENT_STATES = ['awaiting_payment', 'paid', 'failed'];
const ORDER_FLOW_STATES = ['draft', 'pending_approval', 'approved', 'awaiting_payment', 'paid', 'failed', 'cancelled'];
const PAYMENT_TRANSITIONS = {
  approved: ['awaiting_payment', 'cancelled'],
  awaiting_payment: ['paid', 'failed', 'cancelled'],
  paid: [],
  failed: ['awaiting_payment', 'cancelled'],
  cancelled: []
};
const ALLOWED_PAYMENT = new Set(['cod']);
const MAX_ITEMS = 20;
const MAX_QUANTITY = 99;

const nowIso = () => new Date().toISOString();
const round2 = (value) => Math.round(Number(value) * 100) / 100;

function invalid(reason, message, details = {}) {
  return new AppError(ERROR_CODES.VALIDATION, message, 400, { reason, ...details });
}

// أرقام اليمن: 7XXXXXXXX أو 07XXXXXXXX أو 9677XXXXXXXX أو 00967...
function normalizePhone(input) {
  const raw = String(input || '').trim();
  if (!raw) throw badRequest('رقم الهاتف مطلوب');
  let digits = raw.replace(/[^\d+]/g, '').replace(/^\+/, '');
  if (digits.startsWith('00967')) digits = digits.slice(2);
  if (digits.startsWith('967')) digits = digits.slice(3);
  else if (digits.startsWith('0')) digits = digits.slice(1);
  if (/^7\d{8}$/.test(digits)) return `967${digits}`;
  const international = raw.replace(/[^\d]/g, '');
  if (/^\d{9,15}$/.test(international)) return international;
  throw badRequest('رقم الهاتف غير صالح');
}

function readPrice(product) {
  const value = Number(product?.discounted_price ?? product?.unit_price ?? product?.price);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function readStock(product) {
  if (Array.isArray(product?.variation) && product.variation.length) {
    const raw = product?.current_stock ?? product?.stock ?? product?.quantity;
    if (raw === null || raw === undefined || raw === '') return { known: false, count: null };
    const count = Number(raw);
    return Number.isFinite(count) ? { known: true, count } : { known: false, count: null };
  }
  const raw = product?.current_stock ?? product?.stock ?? product?.quantity;
  if (raw === null || raw === undefined || raw === '') return { known: false, count: null };
  const count = Number(raw);
  return Number.isFinite(count) ? { known: true, count } : { known: false, count: null };
}

function readCurrency(product) {
  const formatted = String(product?.discounted_price_formatted || product?.unit_price_formatted || '');
  return (formatted.match(/^[A-Z]{3}/)?.[0]) || product?.currency || product?.currency_code || 'YER';
}

function normalizeItems(items) {
  if (!Array.isArray(items) || !items.length) throw badRequest('لا توجد منتجات في الطلب');
  if (items.length > MAX_ITEMS) throw badRequest(`عدد المنتجات في الطلب يجب ألا يتجاوز ${MAX_ITEMS}`);
  return items.map((item) => {
    const productId = Number(item?.product_id ?? item?.productId ?? item?.id);
    const quantity = Number(item?.quantity ?? 1);
    if (!Number.isInteger(productId) || productId <= 0) throw badRequest('معرّف المنتج غير صالح');
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
      throw badRequest(`الكمية يجب أن تكون رقمًا صحيحًا بين 1 و${MAX_QUANTITY}`);
    }
    return { productId, quantity };
  });
}

function normalizePaymentMethod(value) {
  const method = String(value || 'cod').trim().toLowerCase();
  if (method === 'cash_on_delivery' || method === 'cod') return 'cod';
  throw invalid('ELECTRONIC_PAYMENT_NOT_ALLOWED', 'لا يُسمح بالدفع الإلكتروني داخل المحادثة؛ المتاح الدفع عند الاستلام فقط');
}

// الأسعار والمخزون تُقرأ من المتجر فقط، ولا تُقبل من النموذج أو العميل.
async function buildLines(store, items) {
  const lines = [];
  for (const item of items) {
    let product;
    try {
      product = await store.getProduct(item.productId);
    } catch (error) {
      throw invalid('PRODUCT_LOOKUP_FAILED', 'تعذر التحقق من المنتج من المتجر الآن', { productId: item.productId, error: error.message });
    }
    const record = product?.product || product;
    if (!record || !record.id) throw invalid('PRODUCT_NOT_FOUND', 'المنتج غير موجود في المتجر', { productId: item.productId });
    const unitPrice = readPrice(record);
    if (unitPrice === null) throw invalid('PRICE_UNAVAILABLE', 'سعر المنتج غير متاح من المتجر', { productId: item.productId });
    const stock = readStock(record);
    if (!stock.known) throw invalid('STOCK_UNKNOWN', 'المخزون غير مؤكد من المتجر؛ يلزم تأكيد الموظف', { productId: item.productId });
    if (stock.count < item.quantity) {
      throw invalid('INSUFFICIENT_STOCK', 'الكمية المطلوبة أكبر من المخزون المتاح', {
        productId: item.productId, available: stock.count, requested: item.quantity
      });
    }
    lines.push({
      product_id: Number(record.id),
      name: String(record.name || 'منتج'),
      quantity: item.quantity,
      unit_price: unitPrice,
      line_total: round2(unitPrice * item.quantity),
      currency: readCurrency(record)
    });
  }
  return lines;
}

function computeTotals(lines) {
  const currencies = new Set(lines.map((line) => line.currency));
  if (currencies.size > 1) throw invalid('MIXED_CURRENCY', 'منتجات الطلب بعملات مختلفة؛ يلزم مراجعة الموظف');
  const subtotal = round2(lines.reduce((sum, line) => sum + line.line_total, 0));
  return { subtotal, total: subtotal, currency: [...currencies][0] || 'YER' };
}

function buildSummary(draft) {
  const items = (draft.items || [])
    .map((line) => `${line.name} × ${line.quantity} = ${line.line_total} ${line.currency}`)
    .join('\n');
  return [
    'ملخص الطلب:',
    `• الاسم: ${draft.customerName} — الهاتف: ${draft.phone}`,
    `• العنوان: ${[draft.city, draft.district, draft.address, draft.nearestLandmark].filter(Boolean).join(' - ')}`,
    `• المنتجات:\n${items}`,
    `• الإجمالي: ${draft.total} ${draft.currency}`,
    `• الدفع: ${draft.paymentMethod === 'cod' ? 'عند الاستلام' : draft.paymentMethod}`
  ].join('\n');
}

function mapRow(row) {
  if (!row) return null;
  let items = [];
  try { items = row.items_json ? JSON.parse(row.items_json) : []; } catch { items = []; }
  let meta = {};
  try { meta = row.meta_json ? JSON.parse(row.meta_json) : {}; } catch { meta = {}; }
  return {
    id: row.id,
    conversationId: row.conversation_id ?? null,
    customerName: row.customer_name,
    phone: row.phone,
    city: row.city,
    district: row.district || '',
    address: row.address || '',
    nearestLandmark: row.nearest_landmark || '',
    notes: row.notes || '',
    items,
    subtotal: Number(row.subtotal) || 0,
    total: Number(row.total) || 0,
    currency: row.currency || 'YER',
    paymentMethod: row.payment_method || 'cod',
    status: row.status,
    paymentState: PAYMENT_STATES.includes(row.status) ? row.status : (row.status === 'approved' ? (row.payment_method && row.payment_method !== 'cod' ? 'awaiting_payment' : 'cod_pending') : null),
    flowState: ORDER_FLOW_STATES.includes(row.status) ? row.status : 'draft',
    checkoutLink: row.checkout_link || null,
    idempotencyKey: row.idempotency_key,
    summaryShownAt: row.summary_shown_at || null,
    confirmedAt: row.confirmed_at || null,
    approvedBy: row.approved_by ?? null,
    approvedAt: row.approved_at || null,
    cancelledAt: row.cancelled_at || null,
    cancelReason: row.cancel_reason || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.type ? { type: row.type, query: row.query || '', meta, productId: row.product_id ?? null, draftId: row.draft_id ?? null } : {})
  };
}

function mapEvent(row) {
  let meta = {};
  try { meta = row.meta_json ? JSON.parse(row.meta_json) : {}; } catch { meta = {}; }
  return {
    id: row.id,
    type: row.type,
    conversationId: row.conversation_id ?? null,
    draftId: row.draft_id ?? null,
    productId: row.product_id ?? null,
    query: row.query || '',
    meta,
    createdAt: row.created_at
  };
}

function createSqlRepository(db) {
  return {
    findByKey(key) {
      return mapRow(db.get('SELECT * FROM assistant_order_drafts WHERE idempotency_key = ?', [key]));
    },
    getById(id) {
      return mapRow(db.get('SELECT * FROM assistant_order_drafts WHERE id = ?', [Number(id)]));
    },
    list({ status, phone, limit = 50 } = {}) {
      const where = [];
      const params = [];
      if (status) { where.push('status = ?'); params.push(status); }
      if (phone) { where.push('phone = ?'); params.push(normalizePhone(phone)); }
      params.push(Math.min(Math.max(Number(limit) || 50, 1), 200));
      const rows = db.all(
        `SELECT * FROM assistant_order_drafts ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`,
        params
      );
      return rows.map(mapRow);
    },
    insert(draft) {
      db.run(
        `INSERT INTO assistant_order_drafts (conversation_id, customer_name, phone, city, district, address, nearest_landmark,
          notes, items_json, subtotal, total, currency, payment_method, status, checkout_link, idempotency_key,
          summary_shown_at, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [draft.conversationId ?? null, draft.customerName, draft.phone, draft.city, draft.district || null,
          draft.address || null, draft.nearestLandmark || null, draft.notes || null, JSON.stringify(draft.items || []),
          draft.subtotal, draft.total, draft.currency, draft.paymentMethod, draft.status, draft.checkoutLink || null,
          draft.idempotencyKey, draft.summaryShownAt || null, draft.createdAt, draft.updatedAt]
      );
      return this.getById(db.lastId());
    },
    update(id, patch) {
      const columns = {
        items: ['items_json', (value) => JSON.stringify(value)],
        customerName: ['customer_name'],
        phone: ['phone'],
        city: ['city'],
        district: ['district'],
        address: ['address'],
        nearestLandmark: ['nearest_landmark'],
        notes: ['notes'],
        subtotal: ['subtotal'],
        total: ['total'],
        currency: ['currency'],
        paymentMethod: ['payment_method'],
        status: ['status'],
        checkoutLink: ['checkout_link'],
        summaryShownAt: ['summary_shown_at'],
        confirmedAt: ['confirmed_at'],
        approvedBy: ['approved_by'],
        approvedAt: ['approved_at'],
        cancelledAt: ['cancelled_at'],
        cancelReason: ['cancel_reason'],
        updatedAt: ['updated_at']
      };
      const sets = [];
      const params = [];
      for (const [field, [column, transform]] of Object.entries(columns)) {
        if (patch[field] === undefined) continue;
        sets.push(`${column} = ?`);
        params.push(transform ? transform(patch[field]) : patch[field]);
      }
      if (!sets.length) return this.getById(id);
      params.push(Number(id));
      db.run(`UPDATE assistant_order_drafts SET ${sets.join(', ')} WHERE id = ?`, params);
      return this.getById(id);
    },
    countOpenByPhone(phone) {
      const placeholders = OPEN_STATUSES.map(() => '?').join(',');
      const row = db.get(
        `SELECT COUNT(*) AS n FROM assistant_order_drafts WHERE phone = ? AND status IN (${placeholders})`,
        [phone, ...OPEN_STATUSES]
      );
      return Number(row?.n || 0);
    },
    recordEvent(event) {
      db.run(
        'INSERT INTO bot_insights_events (type, conversation_id, draft_id, product_id, query, meta_json, created_at) VALUES (?,?,?,?,?,?,?)',
        [event.type, event.conversationId ?? null, event.draftId ?? null, event.productId ?? null,
          event.query || null, JSON.stringify(event.meta || {}), event.createdAt || nowIso()]
      );
      return db.lastId();
    },
    listEvents({ since, limit = 200 } = {}) {
      const rows = since
        ? db.all('SELECT * FROM bot_insights_events WHERE created_at >= ? ORDER BY id DESC LIMIT ?', [since, limit])
        : db.all('SELECT * FROM bot_insights_events ORDER BY id DESC LIMIT ?', [limit]);
      return rows.map(mapEvent);
    },
    countsByType({ since } = {}) {
      return since
        ? db.all('SELECT type, COUNT(*) AS n FROM bot_insights_events WHERE created_at >= ? GROUP BY type', [since])
        : db.all('SELECT type, COUNT(*) AS n FROM bot_insights_events GROUP BY type');
    }
  };
}

function createMemoryRepository() {
  const drafts = new Map();
  const events = [];
  let seq = 0;
  const clone = (draft) => {
    if (!draft) return null;
    const copy = { ...draft, items: (draft.items || []).map((line) => ({ ...line })) };
    copy.paymentState = PAYMENT_STATES.includes(copy.status)
      ? copy.status
      : (copy.status === 'approved' ? (copy.paymentMethod && copy.paymentMethod !== 'cod' ? 'awaiting_payment' : 'cod_pending') : null);
    copy.flowState = ORDER_FLOW_STATES.includes(copy.status) ? copy.status : 'draft';
    return copy;
  };
  return {
    drafts,
    events,
    findByKey: (key) => clone([...drafts.values()].find((draft) => draft.idempotencyKey === key)),
    getById: (id) => clone(drafts.get(Number(id))),
    list({ status, phone, limit = 50 } = {}) {
      return [...drafts.values()]
        .filter((draft) => (!status || draft.status === status) && (!phone || draft.phone === phone))
        .sort((a, b) => b.id - a.id)
        .slice(0, limit)
        .map(clone);
    },
    insert(draft) {
      const id = ++seq;
      const record = { ...clone(draft), id };
      drafts.set(id, record);
      return clone(record);
    },
    update(id, patch) {
      const record = drafts.get(Number(id));
      if (!record) return null;
      Object.assign(record, patch);
      return clone(record);
    },
    countOpenByPhone: (phone) => [...drafts.values()].filter((draft) => draft.phone === phone && OPEN_STATUSES.includes(draft.status)).length,
    recordEvent(event) {
      events.push({ id: events.length + 1, createdAt: event.createdAt || nowIso(), ...event });
      return events.length;
    },
    listEvents({ since, limit = 200 } = {}) {
      return events.filter((event) => !since || event.createdAt >= since).slice(-limit).reverse();
    },
    countsByType({ since } = {}) {
      const counts = new Map();
      for (const event of events) {
        if (since && event.createdAt < since) continue;
        counts.set(event.type, (counts.get(event.type) || 0) + 1);
      }
      return [...counts.entries()].map(([type, n]) => ({ type, n }));
    }
  };
}

function paymentStateOf(draft) {
  if (PAYMENT_STATES.includes(draft?.status)) return draft.status;
  if (draft?.status === 'approved' && draft.paymentMethod && draft.paymentMethod !== 'cod') return 'awaiting_payment';
  if (draft?.status === 'approved') return 'cod_pending';
  return null;
}

function orderFlowStateOf(draft) {
  return ORDER_FLOW_STATES.includes(draft?.status) ? draft.status : 'draft';
}

function createOrderDraftsService({ db, store, logs, config, repository, conversionsApi } = {}) {
  const repo = repository || createSqlRepository(db);
  const maxOpenPerPhone = Number(config?.orders?.maxOpenDraftsPerPhone) > 0 ? Number(config.orders.maxOpenDraftsPerPhone) : 3;

  function recordInsight(type, payload = {}) {
    try {
      repo.recordEvent({ type: String(type), createdAt: nowIso(), ...payload });
    } catch (error) {
      logs?.warn?.('orders', 'تعذر تسجيل حدث إحصاءات البوت', { type, error: error.message });
    }
  }

  async function resolveCheckoutLink(conversationId, provided) {
    if (provided) return provided;
    if (!conversationId || typeof store?.checkoutLink !== 'function') return null;
    try {
      const result = await store.checkoutLink(conversationId);
      return result?.checkout_url || result?.checkoutUrl || result?.url || null;
    } catch (error) {
      logs?.warn?.('orders', 'تعذر تجهيز رابط الشراء كبديل', { conversationId, error: error.message });
      return null;
    }
  }

  async function startOrUpdate(input = {}) {
    const customerName = String(input.name || input.customerName || '').trim();
    if (!customerName) throw badRequest('اسم العميل مطلوب');
    const phone = normalizePhone(input.phone);
    const city = String(input.city || '').trim();
    if (!city) throw badRequest('المدينة مطلوبة');
    const paymentMethod = normalizePaymentMethod(input.paymentMethod);
    const items = normalizeItems(input.items);
    const idempotencyKey = String(input.idempotencyKey || '').trim() ||
      `draft:${input.conversationId ?? 'chat'}:${phone}:${items.map((item) => `${item.productId}x${item.quantity}`).join(',')}`;

    const draftId = Number(input.draftId);
    if (draftId) {
      const current = repo.getById(draftId);
      if (!current) throw notFound('مسودة الطلب غير موجودة');
      if (current.status !== 'draft') throw invalid('DRAFT_NOT_EDITABLE', 'لا يمكن تعديل مسودة بعد تأكيدها أو إلغائها');
      const updatedLines = await buildLines(store, items);
      const updatedTotals = computeTotals(updatedLines);
      const checkoutLink = await resolveCheckoutLink(input.conversationId ?? current.conversationId, input.checkoutLink);
      const updated = repo.update(draftId, {
        customerName,
        phone,
        city,
        district: String(input.district || '').trim(),
        address: String(input.address || '').trim(),
        nearestLandmark: String(input.nearestLandmark || input.nearest_landmark || '').trim(),
        notes: String(input.notes || '').trim(),
        items: updatedLines,
        subtotal: updatedTotals.subtotal,
        total: updatedTotals.total,
        currency: updatedTotals.currency,
        paymentMethod,
        status: 'draft',
        checkoutLink,
        summaryShownAt: nowIso(),
        updatedAt: nowIso()
      });
      return { draft: updated, created: false, updated: true, duplicate: false, checkoutLink, fallback: checkoutLink ? 'checkout_link' : 'chat_order', summary: buildSummary(updated) };
    }

    const existing = repo.findByKey(idempotencyKey);
    if (existing) return { draft: existing, created: false, duplicate: true, checkoutLink: existing.checkoutLink, fallback: existing.checkoutLink ? 'checkout_link' : 'chat_order' };

    const lines = await buildLines(store, items);
    const totals = computeTotals(lines);

    const open = repo.countOpenByPhone(phone);
    if (open >= maxOpenPerPhone) {
      throw invalid('TOO_MANY_OPEN_DRAFTS', 'لدى هذا الرقم عدد كبير من الطلبات المفتوحة؛ يلزم مراجعة الموظف', { open, max: maxOpenPerPhone });
    }

    const checkoutLink = await resolveCheckoutLink(input.conversationId, input.checkoutLink);
    const timestamp = nowIso();
    const draft = repo.insert({
      conversationId: input.conversationId ?? null,
      customerName,
      phone,
      city,
      district: String(input.district || '').trim(),
      address: String(input.address || '').trim(),
      nearestLandmark: String(input.nearestLandmark || input.nearest_landmark || '').trim(),
      notes: String(input.notes || '').trim(),
      items: lines,
      subtotal: totals.subtotal,
      total: totals.total,
      currency: totals.currency,
      paymentMethod,
      status: 'draft',
      checkoutLink,
      idempotencyKey,
      summaryShownAt: timestamp,
      createdAt: timestamp,
      updatedAt: timestamp
    });
    recordInsight('draft_created', { conversationId: input.conversationId, draftId: draft.id, meta: { total: draft.total, currency: draft.currency, items: lines.length } });
    logs?.info?.('orders', 'إنشاء مسودة طلب', { draftId: draft.id, total: draft.total, currency: draft.currency });
    return { draft, created: true, duplicate: false, checkoutLink, fallback: checkoutLink ? 'checkout_link' : 'chat_order', summary: buildSummary(draft) };
  }

  async function confirm({ draftId, confirmed = false, conversationId } = {}) {
    const draft = repo.getById(draftId);
    if (!draft) throw notFound('مسودة الطلب غير موجودة');
    if (draft.status === 'cancelled') throw badRequest('المسودة ملغاة ولا يمكن تأكيدها');
    if (draft.status === 'pending_approval' || draft.status === 'approved') {
      return { draft, alreadyConfirmed: true, summary: buildSummary(draft) };
    }
    if (confirmed !== true) {
      throw invalid('CONFIRMATION_REQUIRED', 'لا يمكن تأكيد الطلب قبل موافقة العميل الصريحة بعد عرض الملخص');
    }
    if (!draft.summaryShownAt) {
      throw invalid('SUMMARY_NOT_SHOWN', 'يجب عرض ملخص الطلب على العميل أولًا');
    }
    const lines = await buildLines(store, draft.items.map((line) => ({ productId: line.product_id, quantity: line.quantity })));
    const totals = computeTotals(lines);
    if (totals.total !== draft.total || totals.currency !== draft.currency) {
      // تغيّر السعر أو المخزون: نعيد الملخص ونطلب تأكيدًا جديدًا بدل الاعتماد على رقم قديم.
      const updated = repo.update(draft.id, {
        items: lines, subtotal: totals.subtotal, total: totals.total, currency: totals.currency,
        status: 'draft', summaryShownAt: nowIso(), updatedAt: nowIso()
      });
      return { draft: updated, requiresReconfirmation: true, summary: buildSummary(updated) };
    }
    const updated = repo.update(draft.id, { status: 'pending_approval', confirmedAt: nowIso(), updatedAt: nowIso() });
    recordInsight('draft_confirmed', { conversationId: conversationId ?? draft.conversationId, draftId: draft.id });
    return { draft: updated, alreadyConfirmed: false, summary: buildSummary(updated) };
  }

  function approve(draftId, employee) {
    const draft = repo.getById(draftId);
    if (!draft) throw notFound('مسودة الطلب غير موجودة');
    if (draft.status === 'approved') return draft;
    if (draft.status === 'cancelled') throw badRequest('المسودة ملغاة');
    if (draft.status !== 'pending_approval') throw invalid('NOT_CONFIRMED', 'لا يمكن اعتماد مسودة لم يؤكدها العميل بعد');
    const nextStatus = draft.paymentMethod && draft.paymentMethod !== 'cod' ? 'awaiting_payment' : 'approved';
    const updated = repo.update(draft.id, { status: nextStatus, approvedBy: employee?.id ?? null, approvedAt: nowIso(), updatedAt: nowIso() });
    recordInsight('draft_approved', { conversationId: draft.conversationId, draftId: draft.id, meta: { employeeId: employee?.id ?? null } });
    // إرسال حدث الشراء إلى ميتا لا يوقف الاعتماد إن فشل.
    if (conversionsApi) {
      Promise.resolve()
        .then(() => conversionsApi.sendEvent({
          eventName: 'Purchase',
          eventId: `draft-${draft.id}`,
          userData: { phone: draft.phone, externalId: `draft-${draft.id}` },
          customData: { value: Number(draft.total) || 0, currency: draft.currency || 'SAR', content_type: 'product' }
        }))
        .catch((error) => logs?.warn?.('order-drafts', 'تعذر إرسال حدث الشراء إلى ميتا', { draftId: draft.id, error: error.message }));
    }
    return updated;
  }

  function cancel(draftId, { employee, reason = '' } = {}) {
    const draft = repo.getById(draftId);
    if (!draft) throw notFound('مسودة الطلب غير موجودة');
    if (draft.status === 'cancelled') return draft;
    const updated = repo.update(draft.id, { status: 'cancelled', cancelledAt: nowIso(), cancelReason: String(reason || '').slice(0, 200), updatedAt: nowIso() });
    recordInsight('draft_cancelled', { conversationId: draft.conversationId, draftId: draft.id, meta: { employeeId: employee?.id ?? null } });
    return updated;
  }

  function getFlow(draftId) {
    const draft = repo.getById(draftId);
    if (!draft) throw notFound('مسودة الطلب غير موجودة');
    const allEvents = repo.listEvents ? repo.listEvents({ limit: 500 }) : [];
    const events = allEvents.filter((event) => Number(event.draftId) === Number(draftId)).reverse();
    return {
      draftId: draft.id,
      flowState: orderFlowStateOf(draft),
      paymentState: paymentStateOf(draft),
      status: draft.status,
      paymentMethod: draft.paymentMethod,
      checkoutLink: draft.checkoutLink || null,
      total: draft.total,
      currency: draft.currency,
      conversationId: draft.conversationId ?? null,
      phone: draft.phone,
      itemsCount: Array.isArray(draft.items) ? draft.items.length : 0,
      timeline: events.map((event) => ({
        type: event.type,
        at: event.createdAt,
        meta: event.meta || {}
      }))
    };
  }

  function transitionPayment(draftId, target, { employee, reason = '', source = 'manual' } = {}) {
    const draft = repo.getById(draftId);
    if (!draft) throw notFound('مسودة الطلب غير موجودة');
    const allowed = PAYMENT_TRANSITIONS[draft.status] || [];
    if (!allowed.includes(target)) {
      throw invalid('INVALID_PAYMENT_TRANSITION', `لا يمكن نقل الطلب من حالة ${draft.status} إلى ${target}`, { from: draft.status, to: target, allowed });
    }
    const updated = repo.update(draft.id, { status: target, updatedAt: nowIso() });
    recordInsight(target === 'paid' ? 'payment_paid' : target === 'failed' ? 'payment_failed' : 'payment_cancelled', {
      conversationId: draft.conversationId,
      draftId: draft.id,
      meta: { from: draft.status, to: target, source, employeeId: employee?.id ?? null, reason: String(reason || '').slice(0, 200) }
    });
    return updated;
  }

  function markAwaitingPayment(draftId, options = {}) {
    return transitionPayment(draftId, 'awaiting_payment', options);
  }

  function markPaid(draftId, options = {}) {
    return transitionPayment(draftId, 'paid', options);
  }

  function markFailed(draftId, options = {}) {
    return transitionPayment(draftId, 'failed', options);
  }

  function list(options = {}) {
    return { items: repo.list(options) };
  }

  function recordRestockInterest({ conversationId, productId, productName, query, type } = {}) {
    const kind = type === 'not_found' ? 'not_found' : 'out_of_stock';
    recordInsight(kind, { conversationId, productId: productId ? Number(productId) : null, query: String(query || '').slice(0, 200), meta: { productName: String(productName || '').slice(0, 120) } });
    return { status: 'recorded', type: kind };
  }

  function insights({ days = 7 } = {}) {
    const windowDays = Math.min(Math.max(Number(days) || 7, 1), 90);
    const since = new Date(Date.now() - windowDays * 86400000).toISOString();
    const counts = Object.fromEntries(repo.countsByType({ since }).map((row) => [row.type, Number(row.n) || 0]));
    const events = repo.listEvents({ since, limit: 500 });
    const top = (values, limit = 5) => {
      const tally = new Map();
      for (const value of values) {
        const key = String(value || '').trim();
        if (!key) continue;
        tally.set(key, (tally.get(key) || 0) + 1);
      }
      return [...tally.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([value, count]) => ({ value, count }));
    };
    const total = Object.values(counts).reduce((sum, value) => sum + value, 0);
    return {
      windowDays,
      since,
      counts: {
        questions: counts.question || 0,
        notFound: counts.not_found || 0,
        outOfStock: counts.out_of_stock || 0,
        handoff: counts.handoff || 0,
        draftsCreated: counts.draft_created || 0,
        draftsConfirmed: counts.draft_confirmed || 0,
        draftsApproved: counts.draft_approved || 0,
        draftsCancelled: counts.draft_cancelled || 0,
        total
      },
      topQuestions: top(events.filter((event) => event.type === 'question').map((event) => event.query)),
      topMissing: top(events.filter((event) => event.type === 'not_found').map((event) => event.query)),
      topOutOfStock: top(events.filter((event) => event.type === 'out_of_stock').map((event) => event.meta?.productName)),
      recent: events.slice(0, 20)
    };
  }

  // Phase 6: Jeeb payment review queue — read-only listing of the
  // payment_needs_review insight events recorded by the Jeeb matcher
  // (ambiguous amount, no match, or amount not extractable). Each row is
  // enriched with its candidate drafts so a human can resolve it through
  // the existing guarded payment endpoints. Never changes order state.
  function paymentReviewQueue({ limit = 100 } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 100, 1), 200);
    const events = repo.listEvents({ limit: 500 })
      .filter((event) => event.type === 'payment_needs_review')
      .slice(0, cap);
    const items = events.map((event) => {
      const candidateIds = Array.isArray(event.meta?.candidateDraftIds)
        ? event.meta.candidateDraftIds.map((id) => Number(id)).filter(Boolean)
        : [];
      const primaryId = event.draftId || candidateIds[0] || null;
      let draft = null;
      try { draft = primaryId ? repo.getById(primaryId) : null; } catch { draft = null; }
      return {
        id: event.id,
        createdAt: event.createdAt,
        reason: event.meta?.reason || 'unknown',
        amount: event.meta?.amount ?? null,
        phoneLast9: event.meta?.phoneLast9 || null,
        packageName: event.meta?.packageName || null,
        source: event.meta?.source || null,
        conversationId: event.conversationId ?? null,
        candidateDraftIds: candidateIds,
        draft: draft ? {
          id: draft.id,
          customerName: draft.customerName,
          phone: draft.phone,
          total: draft.total,
          currency: draft.currency,
          status: draft.status,
          paymentMethod: draft.paymentMethod
        } : null
      };
    });
    return { items, total: items.length };
  }

  return { startOrUpdate, confirm, approve, cancel, list, get: (id) => repo.getById(id), getFlow, transitionPayment, markAwaitingPayment, markPaid, markFailed, recordRestockInterest, recordInsight, insights, paymentReviewQueue, repository: repo };
}

module.exports = {
  createOrderDraftsService,
  createMemoryRepository,
  normalizePhone,
  normalizeItems,
  normalizePaymentMethod,
  computeTotals,
  buildSummary,
  OPEN_STATUSES,
  PAYMENT_STATES,
  ORDER_FLOW_STATES,
  PAYMENT_TRANSITIONS
};
