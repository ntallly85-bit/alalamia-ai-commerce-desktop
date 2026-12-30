'use strict';

const crypto = require('crypto');
const { now } = require('../db');
const { badRequest, AppError, ERROR_CODES } = require('../../shared/errors');
const { aggregateFcmResult } = require('./fcm-result');

function createStoreService({ bridge, admin, db, logs, config: runtimeConfig = {} }) {
  const searchCache = new Map();
  let searchState = { ok: null, query: null, count: null, at: null, error: null };

  function config() {
    const connection = admin.getConnectionSettings();
    return {
      baseUrl: connection.baseUrl,
      apiVersion: connection.apiVersion,
      keyId: connection.keyId,
      timeoutMs: connection.timeoutMs,
      retry: connection.retry,
      secret: admin.getStoreSecret()
    };
  }

  async function health() {
    try {
      if (!admin.getStoreSecret()) {
        return { ok: false, error: 'لم يتم ضبط سر الجسر بعد', code: ERROR_CODES.BRIDGE_CONFIG, stage: 'config', checkedAt: new Date().toISOString() };
      }
    } catch (error) {
      return { ok: false, error: error.message, code: error.code, stage: 'config', checkedAt: new Date().toISOString() };
    }
    return bridge.health();
  }

  function getCartSession(conversationId) {
    return db.get('SELECT * FROM cart_sessions WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 1', [conversationId]);
  }

  function cleanupCartSessions() {
    const retentionDays = Math.max(1, Number(runtimeConfig.maintenance?.cartRetentionDays) || 30);
    const cutoff = new Date(Date.now() - retentionDays * 86400000).toISOString();
    const before = Number(db.get('SELECT COUNT(*) AS count FROM cart_sessions WHERE updated_at < ?', [cutoff])?.count || 0);
    db.run('DELETE FROM cart_sessions WHERE updated_at < ?', [cutoff]);
    const after = Number(db.get('SELECT COUNT(*) AS count FROM cart_sessions WHERE updated_at < ?', [cutoff])?.count || 0);
    const deleted = Math.max(0, before - after);
    if (deleted) logs?.info('maintenance', 'تنظيف جلسات سلال الضيوف القديمة', { deleted, retentionDays });
    return { deleted, retentionDays, cutoff };
  }

  async function ensureCart(conversationId) {
    let session = getCartSession(conversationId);
    if (session && session.remote_session) return session.remote_session;
    const result = await bridge.createCart();
    const guestId = String(result.data?.guest_id || '');
    if (!guestId) throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'لم يُرجع المتجر معرّف جلسة ضيف صالحًا', 502);
    const id = crypto.randomUUID();
    db.run('INSERT INTO cart_sessions (id, conversation_id, remote_session, created_at, updated_at) VALUES (?,?,?,?,?)',
      [id, conversationId, guestId, now(), now()]);
    return guestId;
  }

  async function searchProducts(params) {
    const key = JSON.stringify(params);
    const cached = searchCache.get(key);
    if (cached && cached.expires > Date.now()) return cached.data;
    try {
      const result = await bridge.searchProducts(params);
      searchCache.set(key, { data: result.data, expires: Date.now() + 120000 });
      if (searchCache.size > 200) searchCache.delete(searchCache.keys().next().value);
      searchState = { ok: true, query: params?.query || '', count: result.data?.total ?? result.data?.products?.length ?? 0, at: new Date().toISOString(), error: null };
      return result.data;
    } catch (error) {
      searchState = { ok: false, query: params?.query || '', count: 0, at: new Date().toISOString(), error: error.message, code: error.code };
      throw error;
    }
  }

  function searchStatus() {
    return searchState;
  }

  async function getProduct(id) {
    if (!id) throw badRequest('معرّف المنتج مطلوب');
    return (await bridge.getProduct(Number(id))).data;
  }

  async function similarProducts(id, limit = 5) {
    return (await bridge.similarProducts(Number(id))).data;
  }

  async function listCategories() {
    return (await bridge.listCategories()).data;
  }

  async function listBrands(query, limit) {
    return (await bridge.listBrands({ query, limit })).data;
  }

  async function listVendors(query, limit) {
    return (await bridge.listVendors({ query, limit })).data;
  }

  async function listOffers(params = {}) {
    return (await bridge.listOffers(params)).data;
  }

  function productStock(product) {
    const value = product?.current_stock ?? product?.stock ?? product?.quantity ?? product?.qty;
    return value === null || value === undefined || value === '' ? null : Number(value);
  }

  function normalizeProduct(product) {
    return { ...product, stock: productStock(product) };
  }

  async function lowStock({ threshold = 5, limit = 20 } = {}) {
    const max = Math.min(50, Math.max(1, Number(limit) || 20));
    const maxStock = Math.max(0, Number(threshold) || 0);
    try {
      const result = await bridge.lowStock({ threshold: maxStock, limit: max });
      const items = (result.data?.products || result.data?.items || []).map(normalizeProduct);
      return { items, total: items.length, threshold: maxStock, source: 'جسر المتجر', coverage: 'كامل (مصدر المخزون)' };
    } catch (error) {
      if (!['NOT_FOUND', ERROR_CODES.UPSTREAM_UNAVAILABLE].includes(error.code) && ![404, 501].includes(error.status)) throw error;
    }

    const categories = (await bridge.listCategories()).data?.categories || [];
    const seen = new Set();
    const items = [];
    let scanned = 0;
    for (const category of categories.slice(0, 12)) {
      const name = String(category.name || '').trim();
      if (!name) continue;
      scanned += 1;
      for (const query of [name, name.split(' ')[0]]) {
        try {
          const result = await bridge.searchProducts({ query, limit: 20, sort: 'popularity' });
          for (const product of result.data?.products || []) {
            const id = product.id ?? product.product_id;
            if (!id || seen.has(id)) continue;
            const stock = productStock(product);
            if (stock === null || stock > maxStock) continue;
            seen.add(id);
            items.push(normalizeProduct(product));
          }
          break;
        } catch { /* try the next query */ }
      }
      if (items.length >= max) break;
    }
    items.sort((a, b) => (a.stock ?? 0) - (b.stock ?? 0));
    return {
      items: items.slice(0, max),
      total: items.length,
      threshold: maxStock,
      source: 'جسر المتجر (بحث بالأقسام)',
      coverage: categories.length ? `${scanned}/${categories.length} قسم` : 'غير متاح',
      note: 'الفحص يعتمد على بحث الأقسام لأن جسر المتجر لا يوفر قائمة مخزون كاملة.'
    };
  }

  async function listOrders({ days = 1, limit = 20, offset = 0 } = {}) {
    const result = await bridge.listOrders({ days, limit, offset });
    const orders = result.data?.orders || [];
    return { orders, total: result.data?.total ?? orders.length, days, offset, nextOffset: result.data?.next_offset ?? offset + orders.length, hasMore: result.data?.has_more ?? (offset + orders.length < (result.data?.total ?? orders.length)), source: 'جسر المتجر' };
  }

  async function getOrderDetails({ orderId } = {}) {
    const result = await bridge.request('orders.get', { order_id: Number(orderId) });
    return { ...(result.data?.order || result.data || {}), source: 'جسر المتجر' };
  }

  async function getOrderStatus({ orderId, phone, email = null } = {}) {
    const result = await bridge.getOrderStatus({ order_id: orderId, phone, email });
    return { ...result.data, source: 'جسر المتجر' };
  }

  async function updateProduct({ id, name, unitPrice, currentStock, status } = {}) {
    const fields = {};
    if (name !== undefined) fields.name = name;
    if (unitPrice !== undefined) fields.unit_price = unitPrice;
    if (currentStock !== undefined) fields.current_stock = currentStock;
    if (status !== undefined) fields.status = status === 'active' ? 1 : 0;
    if (!Object.keys(fields).length) throw badRequest('لا توجد حقول للتعديل');
    const result = await bridge.request('products.update', { id, fields });
    return { ...result.data, updated: true, source: 'جسر المتجر' };
  }

  async function archiveProduct(id) {
    const result = await bridge.request('products.archive', { id });
    return { ...result.data, archived: true, source: 'جسر المتجر' };
  }

  async function updateOrderStatus({ orderId, status } = {}) {
    const result = await bridge.request('orders.update_status', { order_id: orderId, status });
    return { ...result.data, updated: true, source: 'جسر المتجر' };
  }

  async function salesSummary({ days = 7, from, to } = {}) {
    const params = { days };
    if (from) params.from = from;
    if (to) params.to = to;
    const result = await bridge.salesSummary(params);
    return { ...result.data, days, from: from || result.data?.from || null, to: to || result.data?.to || null, source: result.data?.source || 'جسر المتجر' };
  }

  async function productsSales({ days = 30, limit = 20 } = {}) {
    const result = await bridge.productsSales({ days, limit });
    return { ...result.data, days, source: result.data?.source || 'جسر المتجر' };
  }

  async function customerInsights({ from, to, limit = 5000 } = {}) {
    const result = await bridge.request('crm.customers.insights', {
      ...(from ? { from } : {}), ...(to ? { to } : {}),
      limit: Math.min(5000, Math.max(1, Number(limit) || 5000))
    });
    return { ...result.data, source: result.data?.source || 'Laravel' };
  }

  async function customerNotificationTargets(customerIds = []) {
    const ids = Array.isArray(customerIds) ? customerIds.map(Number).filter((id) => Number.isInteger(id) && id > 0).slice(0, 5000) : [];
    const result = await bridge.request('crm.customers.notification_targets', { customer_ids: ids });
    return { ...result.data, source: result.data?.source || 'Laravel' };
  }

  async function audienceQuery(payload = {}) {
    const result = await bridge.request('crm.audience.query', payload);
    return { ...result.data, source: result.data?.source || 'Laravel' };
  }

  async function reminderCandidates(payload = {}) {
    const result = await bridge.request('crm.reminders.query', payload);
    return { ...result.data, source: result.data?.source || 'Laravel' };
  }

  // قاعدة منصة التسويق المستقلة على السيرفر — قراءة فقط عبر الجسر.
  const PLATFORM_MARKETING_ENTITIES = Object.freeze(['campaigns', 'audiences', 'segments', 'templates', 'quick_sends', 'reminders', 'ai_plans', 'tasks']);

  async function marketingPlatformStatus() {
    const result = await bridge.request('marketing.status', {});
    return { ...result.data, source: result.data?.source || 'قاعدة منصة التسويق' };
  }

  async function marketingPlatformList(entity, { status, limit = 20 } = {}) {
    const key = String(entity || '').trim();
    if (!PLATFORM_MARKETING_ENTITIES.includes(key)) throw badRequest('كيان منصة التسويق غير معروف');
    const payload = { entity: key, limit: Math.min(100, Math.max(1, Number(limit) || 20)) };
    if (status) payload.status = String(status);
    const result = await bridge.request('marketing.list', payload);
    return { ...result.data, source: result.data?.source || 'قاعدة منصة التسويق' };
  }

  async function sendFcmCampaign({ customerIds = [], title, body, data = {}, campaignId = null, planId = null, correlationId, idempotencyKey, approvedBy, approvedAt, liveConfirmedBy, liveConfirmedAt } = {}) {
    const ids = Array.isArray(customerIds) ? customerIds.map(Number).filter((id) => Number.isInteger(id) && id > 0).slice(0, 5000) : [];
    if (!ids.length) throw Object.assign(badRequest('لا يوجد عملاء مؤهلون للإرسال'), { uncertain: false, retryable: false, sendAttempted: false });
    if (!title || !body) throw Object.assign(badRequest('عنوان ونص الإشعار مطلوبان'), { uncertain: false, retryable: false, sendAttempted: false });
    const correlation = correlationId || `cor_fcm_${crypto.randomUUID()}`;
    const trace = {
      campaign_id: campaignId, plan_id: planId, correlation_id: correlation,
      ...(approvedBy != null ? { approved_by: approvedBy } : {}),
      ...(approvedAt != null ? { approved_at: approvedAt } : {}),
      ...(liveConfirmedBy != null ? { live_confirmed_by: liveConfirmedBy } : {}),
      ...(liveConfirmedAt != null ? { live_confirmed_at: liveConfirmedAt } : {})
    };
    let result;
    try {
      result = await bridge.request('notifications.fcm.send', {
        customer_ids: ids, title: String(title), body: String(body),
        data: data && typeof data === 'object' && !Array.isArray(data) ? data : {}, ...trace
      }, { idempotencyKey: idempotencyKey || `fcm-live:${planId || campaignId || 'manual'}:${ids.join(',')}:${crypto.createHash('sha256').update(`${title}\n${body}`).digest('hex').slice(0, 16)}`, correlationId: correlation, retries: 1 });
    } catch (error) {
      const definite = error?.uncertain !== true && error?.code !== 'UNCERTAIN_EXTERNAL_RESULT'
        && (error?.uncertain === false || ['VALIDATION_ERROR', 'UPSTREAM_AUTH_ERROR', 'UNAUTHORIZED', 'FORBIDDEN', 'BRIDGE_NOT_CONFIGURED', 'STORE_SECRET_UNREADABLE', 'FCM_PROVIDER_REJECTED'].includes(error?.code)
          || [400, 401, 403, 404, 422, 429].includes(error?.status));
      const failure = new AppError(definite ? error?.code || 'FCM_PROVIDER_REJECTED' : 'UNCERTAIN_EXTERNAL_RESULT',
        definite ? 'رفض إرسال FCM؛ لم يتم تأكيد قبول المزود' : 'نتيجة إرسال FCM غير مؤكدة؛ لا تعِد الإرسال قبل المصالحة',
        definite ? error?.status || 502 : 502);
      failure.uncertain = !definite;
      failure.retryable = false;
      failure.sendAttempted = error?.sendAttempted ?? !definite;
      failure.correlationId = error?.correlationId || correlation;
      throw failure;
    }
    const provider = result?.data;
    const aggregate = aggregateFcmResult(provider);
    const receiptId = (value) => typeof value === 'string' ? value.slice(0, 256)
      : typeof value === 'number' && Number.isFinite(value) ? value : null;
    const receipt = {
      message_id: receiptId(aggregate.message_id),
      delivery_id: receiptId(aggregate.delivery_id),
      attempt_status: aggregate.attempt_status,
      provider_attempt_status: aggregate.attempt_status,
      provider_delivery_status: aggregate.delivery_status,
      delivered_at_present: aggregate.delivered_at_present,
      read_at_present: aggregate.read_at_present,
      delivery_count: aggregate.delivery_count
    };
    if (aggregate.dry_run) {
      const error = new AppError('FCM_DRY_RUN_NOT_LIVE', 'الجسر نفّذ محاكاة Dry-run؛ لا تُعرض كنتيجة إرسال حقيقي', 502);
      error.uncertain = false;
      error.retryable = false;
      error.sendAttempted = false;
      error.dryRun = true;
      error.correlationId = result?.correlationId || correlation;
      error.fcmResult = { provider: 'fcm_v1_http', status: 'dry_run', dry_run: true,
        successes: 0, failures: 0, acceptedByProvider: false, sendAttempted: false };
      throw error;
    }
    const rejected = aggregate.status === 'failed' || aggregate.status === 'blocked'
      || aggregate.send_attempted === false
      || (aggregate.successes === 0 && aggregate.failures > 0);
    const uncertain = aggregate.status === 'uncertain'
      || (aggregate.uncertain && aggregate.succeeded_customers === 0)
      || aggregate.status === 'unknown'
      || (aggregate.successes === 0 && aggregate.failures === 0);
    if (rejected || uncertain) {
      const error = new AppError(uncertain ? 'UNCERTAIN_EXTERNAL_RESULT' : 'FCM_PROVIDER_REJECTED',
        uncertain ? 'نتيجة إرسال FCM غير مؤكدة؛ لا تعِد الإرسال قبل المصالحة' : 'لم يقبل المزود إرسال FCM', 502);
      error.uncertain = uncertain;
      error.retryable = false;
      error.sendAttempted = aggregate.send_attempted;
      error.correlationId = result?.correlationId || correlation;
      if (provider && typeof provider === 'object') {
        error.fcmResult = {
          provider: typeof provider.provider === 'string' ? provider.provider.slice(0, 100) : null,
          successes: aggregate.successes, failures: aggregate.failures,
          message_id: receipt.message_id, delivery_id: receipt.delivery_id,
          acceptedByProvider: false, sendAttempted: error.sendAttempted !== false
        };
      }
      throw error;
    }
    return { ...provider, ...trace, ...receipt, correlationId: result.correlationId || correlation,
      mode: aggregate.mode, status: aggregate.status,
      sendAttempted: aggregate.send_attempted, acceptedByProvider: aggregate.accepted_by_provider,
      delivered: false, delivery_status: 'unknown', dry_run: false,
      customers_total: aggregate.customers_total, succeeded_customers: aggregate.succeeded_customers,
      failed_customers: aggregate.failed_customers, blocked_customers: aggregate.blocked_customers,
      uncertain_customers: aggregate.uncertain_customers, partial: aggregate.partial,
      uncertain: aggregate.uncertain,
      source: provider.source || 'Laravel Notification Center' };
  }

  async function compareSalesPeriods({ current, previous } = {}) {
    if (!current?.from || !current?.to || !previous?.from || !previous?.to) {
      throw new Error('يجب تحديد بداية ونهاية الفترتين للمقارنة');
    }
    const [{ data: currentData }, { data: previousData }] = await Promise.all([
      bridge.salesSummary({ from: current.from, to: current.to }),
      bridge.salesSummary({ from: previous.from, to: previous.to })
    ]);
    const { compareSalesPeriods: compare } = require('./sales-analytics');
    return compare(
      { ...currentData, from: current.from, to: current.to, source: currentData?.source || 'جسر المتجر' },
      { ...previousData, from: previous.from, to: previous.to, source: previousData?.source || 'جسر المتجر' },
      { current, previous }
    );
  }

  async function getCart(conversationId) {
    const guestId = await ensureCart(conversationId);
    return (await bridge.getCart(guestId)).data;
  }

  async function addToCart(conversationId, args) {
    const guestId = await ensureCart(conversationId);
    const result = await bridge.addToCart(guestId, Number(args.product_id), Number(args.quantity) || 1, args.color || null, {
      options: args.options || {},
      variations: args.variations,
      buy_now: Boolean(args.buy_now),
      idempotencyKey: `cart_add_${conversationId}_${args.product_id}_${Date.now()}`
    });
    return result.data;
  }

  async function updateCartQuantity(conversationId, itemId, quantity) {
    const guestId = await ensureCart(conversationId);
    return (await bridge.updateCartQuantity(guestId, Number(itemId), Number(quantity))).data;
  }

  async function removeCartItem(conversationId, itemId) {
    const guestId = await ensureCart(conversationId);
    return (await bridge.removeCartItem(guestId, Number(itemId))).data;
  }

  async function checkoutLink(conversationId) {
    const guestId = await ensureCart(conversationId);
    return (await bridge.checkoutLink(guestId)).data;
  }

  async function syncKnowledge() {
    const started = Date.now();
    const summary = { categories: 0, brands: 0, vendors: 0, errors: [] };
    const jobs = [
      ['category', listCategories, (d) => d.categories || []],
      ['brand', listBrands, (d) => d.brands || []],
      ['vendor', listVendors, (d) => d.vendors || []]
    ];
    for (const [type, loader, extract] of jobs) {
      try {
        const data = extract(await loader());
        summary[`${type}s`] = data.length;
        for (const item of data) {
          const refId = String(item.id || item.name);
          db.run(
            `INSERT INTO store_knowledge (type, ref_id, data, updated_at) VALUES (?,?,?,?)
             ON CONFLICT(type, ref_id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at`,
            [type, refId, JSON.stringify(item), now()]
          );
        }
      } catch (error) {
        summary.errors.push(`${type}: ${error.message}`);
        logs.warn('knowledge', `فشل مزامنة ${type}`, { error: error.message });
      }
    }
    summary.durationMs = Date.now() - started;
    db.setSetting('knowledge.last_sync', now());
    logs.info('knowledge', 'مزامنة معرفة المتجر', summary);
    return summary;
  }

  function knowledgeStatus() {
    const counts = {};
    for (const row of db.all('SELECT type, COUNT(*) AS n FROM store_knowledge GROUP BY type')) counts[row.type] = row.n;
    return {
      lastSync: db.getSetting('knowledge.last_sync'),
      counts,
      documents: db.get('SELECT COUNT(*) AS n FROM knowledge_documents')?.n || 0,
      total: Object.values(counts).reduce((sum, n) => sum + n, 0)
    };
  }

  function searchKnowledge(type, query, limit = 50) {
    const params = [`%${query || ''}%`, Number(limit)];
    return db.all(
      'SELECT type, ref_id, data, updated_at FROM store_knowledge WHERE type = ? AND data LIKE ? ORDER BY updated_at DESC LIMIT ?',
      [type, ...params]
    ).map((row) => ({ ...JSON.parse(row.data), updatedAt: row.updated_at }));
  }

  function listKnowledgeDocuments(limit = 100) {
    return db.all(
      'SELECT id, title, kind, content, created_at, updated_at FROM knowledge_documents ORDER BY updated_at DESC LIMIT ?',
      [Math.min(100, Math.max(1, Number(limit) || 100))]
    ).map((row) => ({ id: row.id, title: row.title, kind: row.kind, content: row.content, createdAt: row.created_at, updatedAt: row.updated_at }));
  }

  function saveKnowledgeDocument({ id, title, kind = 'general', content }) {
    const cleanTitle = String(title || '').trim();
    const cleanContent = String(content || '').trim();
    if (!cleanTitle || !cleanContent) throw badRequest('عنوان ومحتوى مستند المعرفة مطلوبان');
    if (cleanTitle.length > 200) throw badRequest('عنوان المستند طويل جدًا');
    if (cleanContent.length > 200000) throw badRequest('حجم مستند المعرفة يتجاوز 200KB');
    const cleanKind = String(kind || 'general').trim().slice(0, 40) || 'general';
    if (id) {
      const existing = db.get('SELECT id FROM knowledge_documents WHERE id = ?', [Number(id)]);
      if (!existing) throw badRequest('مستند المعرفة غير موجود');
      db.run('UPDATE knowledge_documents SET title = ?, kind = ?, content = ?, updated_at = ? WHERE id = ?', [cleanTitle, cleanKind, cleanContent, now(), Number(id)]);
      return listKnowledgeDocuments(100).find((doc) => doc.id === Number(id));
    }
    db.run('INSERT INTO knowledge_documents (title, kind, content, created_at, updated_at) VALUES (?,?,?,?,?)', [cleanTitle, cleanKind, cleanContent, now(), now()]);
    return listKnowledgeDocuments(100).find((doc) => doc.id === db.lastId());
  }

  function deleteKnowledgeDocument(id) {
    const existing = db.get('SELECT id FROM knowledge_documents WHERE id = ?', [Number(id)]);
    if (!existing) throw badRequest('مستند المعرفة غير موجود');
    db.run('DELETE FROM knowledge_documents WHERE id = ?', [Number(id)]);
  }

  function searchLocalKnowledge(query, limit = 5) {
    const q = String(query || '').trim();
    if (!q) return [];
    return db.all(
      'SELECT id, title, kind, content, updated_at FROM knowledge_documents WHERE title LIKE ? OR content LIKE ? ORDER BY updated_at DESC LIMIT ?',
      [`%${q}%`, `%${q}%`, Math.min(5, Math.max(1, Number(limit) || 5))]
    ).map((row) => ({ id: row.id, title: row.title, kind: row.kind, content: row.content, updatedAt: row.updated_at }));
  }

  return {
    config, health, ensureCart, searchProducts, getProduct, similarProducts, listCategories,
    listBrands, listVendors, listOffers, cleanupCartSessions, getCart, addToCart, updateCartQuantity, removeCartItem,
    checkoutLink, lowStock, listOrders, getOrderDetails, salesSummary, productsSales, customerInsights, customerNotificationTargets, audienceQuery, reminderCandidates, sendFcmCampaign,
    marketingPlatformStatus, marketingPlatformList, platformMarketingEntities: () => [...PLATFORM_MARKETING_ENTITIES], compareSalesPeriods, getOrderStatus, updateProduct, archiveProduct, updateOrderStatus, syncKnowledge, knowledgeStatus, searchKnowledge, listKnowledgeDocuments,
    saveKnowledgeDocument, deleteKnowledgeDocument, searchLocalKnowledge, searchStatus
  };
}

module.exports = { createStoreService };
