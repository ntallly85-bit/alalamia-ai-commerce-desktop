'use strict';

const crypto = require('crypto');
const { now } = require('../db');
const { badRequest, notFound } = require('../../shared/errors');

const VARIABLE_PATTERN = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g;
// whatsapp = WhatsApp Business API (Meta Cloud)، whatsapp_device = واتساب التطبيق من الهاتف.
const CHANNELS = new Set(['firebase', 'whatsapp', 'whatsapp_device', 'sms']);
// قناة الهاتف تستخدم نفس موافقة الواتساب المسجلة للعميل.
const CONSENT_KEY = Object.freeze({ whatsapp_device: 'whatsapp' });

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  return value;
}

function fingerprint(value) {
  return crypto.createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
}

function messageHash(message) {
  return fingerprint(message || {});
}

// Product-bound messages fill their variables from the real product returned by
// Laravel (products.get). Recipient metrics (reminders) take precedence, and the
// product context fills anything the recipient row does not carry.
function renderTemplate(template, recipient, context = {}) {
  const missing = new Set();
  const values = {
    name: recipient.name,
    customer_name: recipient.name,
    phone: recipient.phone,
    orders_count: recipient.metrics?.ordersCount,
    total_spent: recipient.metrics?.totalSpent,
    last_order_at: recipient.metrics?.lastOrderAt,
    last_activity: recipient.metrics?.lastActivityAt,
    product_names: Array.isArray(recipient.metrics?.productNames) ? recipient.metrics.productNames.join('، ') : null,
    category_ids: Array.isArray(recipient.metrics?.categoryIds) ? recipient.metrics.categoryIds.join('، ') : null,
    product_id: recipient.metrics?.product_id,
    product_name: recipient.metrics?.product_name,
    last_purchased_at: recipient.metrics?.last_purchased_at,
    product_stock: recipient.metrics?.product_stock,
    product_price: recipient.metrics?.unit_price,
    last_cart_at: recipient.metrics?.last_cart_at,
    cart_items: Array.isArray(recipient.metrics?.items) ? recipient.metrics.items.map((item) => item.product_name).filter(Boolean).join('، ') : null,
    event_name: recipient.metrics?.event_name,
    event_date: recipient.metrics?.event_date
  };
  for (const [key, value] of Object.entries(context || {})) {
    if (values[key] === undefined || values[key] === null || values[key] === '') values[key] = value;
  }
  const rendered = String(template || '').replace(VARIABLE_PATTERN, (_, variable) => {
    const value = values[variable];
    if (value === undefined || value === null || value === '') {
      missing.add(variable);
      return `[[${variable}:مفقود]]`;
    }
    return String(value);
  });
  return { rendered, missing: [...missing] };
}

function normalizeProduct(product) {
  if (!product || typeof product !== 'object') return null;
  const id = Number(product.id);
  if (!Number.isSafeInteger(id) || id <= 0 || !String(product.name || '').trim()) return null;
  const price = product.discounted_price ?? product.unit_price ?? product.price ?? null;
  const stockRaw = product.current_stock ?? product.stock ?? product.quantity ?? null;
  const stock = stockRaw === null || stockRaw === undefined || stockRaw === '' || Number.isNaN(Number(stockRaw)) ? null : Number(stockRaw);
  const currency = product.currency || product.currency_code || null;
  return {
    id,
    name: String(product.name).trim(),
    price: price === null ? null : Number(price),
    priceLabel: product.discounted_price_formatted || product.unit_price_formatted || (price === null ? null : `${price}${currency ? ` ${currency}` : ''}`),
    currency,
    stock,
    status: product.status || null,
    slug: product.slug || null,
    sourceSystem: 'Laravel',
    sourceReference: `products.get:${id}`
  };
}

function productContext(product) {
  if (!product) return {};
  return {
    product_id: product.id,
    product_name: product.name,
    product_price: product.priceLabel || product.price,
    product_stock: product.stock,
    product_currency: product.currency
  };
}

function createMarketingPreflightService({ db, audience, adapters, store, logs } = {}) {
  async function resolveProduct(productId) {
    const id = Number(productId);
    if (!Number.isSafeInteger(id) || id <= 0) throw badRequest('معرّف المنتج غير صالح');
    if (typeof store?.getProduct !== 'function') throw badRequest('قراءة المنتجات من المتجر غير متاحة');
    const raw = await store.getProduct(id);
    const product = normalizeProduct(raw?.product || raw);
    if (!product || product.id !== id) throw badRequest(`المنتج ${id} غير موجود في المتجر`);
    return product;
  }

  // allowUnverifiedData: quick send only. The operator explicitly acknowledged that
  // the source rows carry no verification status (deployed Laravel module does not
  // send data_status), so those rows are not excluded and the data-status blocker is
  // reported separately as `dataStatusBlockers` instead of a hard blocker.
  async function build({ audience: audienceInput, channel, accountId = null, message = {}, employeeId = null, productId = null, persist = true, fullLists = false, allowUnverifiedData = false } = {}) {
    const code = String(channel || '');
    if (!CHANNELS.has(code)) throw badRequest('قناة ما قبل الإرسال غير مدعومة');
    if (!audienceInput) throw badRequest('جمهور الحملة مطلوب');
    const audienceData = Array.isArray(audienceInput.items) ? audienceInput : await audience.build(audienceInput);
    const adapter = adapters.get(code);
    const adapterStatus = adapter.status(accountId);
    const validation = adapter.validate(message, accountId);
    const product = productId != null && productId !== '' ? await resolveProduct(productId) : null;
    const context = productContext(product);
    // Quick send never persists the resolved audience: persist=false skips the
    // snapshot and the marketing_preflights row entirely.
    const snapshotId = persist ? persistSnapshot(audienceData, employeeId) : null;

    let fcmTargets = new Map();
    if (code === 'firebase') {
      const ids = audienceData.items.map((item) => Number(item.customerId)).filter((id) => Number.isSafeInteger(id) && id > 0);
      if (ids.length) {
        const targetData = await store.customerNotificationTargets(ids);
        for (const target of Array.isArray(targetData.targets) ? targetData.targets : []) fcmTargets.set(Number(target.customer_id), target);
      }
    }

    const checked = audienceData.items.map((item) => checkRecipient({ item, code, adapterStatus, validation, fcmTargets, allowUnverifiedData }));
    const eligible = checked.filter((item) => item.eligible);
    const excluded = checked.filter((item) => !item.eligible);
    const previewItems = checked.slice(0, 100).map((item) => {
      const template = code === 'firebase' ? `${message.title || ''}\n${message.body || ''}` : String(message.body || '');
      const rendered = renderTemplate(template, item.recipient, context);
      return { customerKey: item.recipient.customerKey, name: item.recipient.name, phone: item.recipient.phone, content: rendered.rendered, missing: rendered.missing, eligible: item.eligible };
    });
    const missingVariables = [...new Set(previewItems.flatMap((item) => item.missing))];
    const exclusionCounts = {};
    for (const item of excluded) exclusionCounts[item.reason] = (exclusionCounts[item.reason] || 0) + 1;
    const blockers = [];
    if (!adapterStatus.configured) blockers.push('channel_not_configured');
    if (validation.ok !== true) blockers.push(...(validation.errors || ['message_invalid']));
    if (eligible.length === 0) blockers.push('no_eligible_recipients');
    if (missingVariables.length) blockers.push('missing_variables');
    if (product && product.status && product.status !== 'active') blockers.push('product_inactive');
    if (adapterStatus.status !== 'ready') blockers.push(`channel_${adapterStatus.status}`);
    const dataStatusCounts = audienceData.summary?.dataStatus || {};
    const nonVerifiedStatuses = Object.entries(dataStatusCounts)
      .filter(([status, count]) => status !== 'verified' && Number(count) > 0)
      .map(([status]) => status);
    const dataStatusBlockers = [];
    if (nonVerifiedStatuses.length) dataStatusBlockers.push(...nonVerifiedStatuses.map((status) => `audience_data_${status}`));
    else if (audienceData.provenance?.data_status && audienceData.provenance.data_status !== 'verified') {
      dataStatusBlockers.push(`audience_data_${audienceData.provenance.data_status}`);
    }
    if (!allowUnverifiedData) blockers.push(...dataStatusBlockers);
    const report = {
      channel: { code, label: adapter.label, accountId: accountId ? Number(accountId) : null, status: adapterStatus.status, adapterStatus },
      audience: {
        snapshotId,
        persisted: persist === true,
        fingerprint: audienceData.fingerprint,
        mode: audienceData.mode,
        label: audienceData.label,
        total: audienceData.summary?.matchingTotal ?? audienceData.summary?.total ?? audienceData.items.length,
        matchingTotal: audienceData.summary?.matchingTotal ?? audienceData.summary?.total ?? audienceData.items.length,
        pageCount: audienceData.summary?.pageCount ?? audienceData.items.length,
        pagination: audienceData.pagination || null,
        registered: audienceData.summary?.registered ?? 0,
        guests: audienceData.summary?.guests ?? 0,
        duplicates: audienceData.summary?.duplicates ?? 0,
        invalidPhones: audienceData.summary?.invalidPhones ?? 0,
        source: audienceData.source,
        provenance: audienceData.provenance || null,
        dataStatus: audienceData.summary?.dataStatus || null,
        rulesAppliedLocally: audienceData.summary?.rulesAppliedLocally === true
      },
      message: { ...message, hash: messageHash(message) },
      product,
      eligible: eligible.map((item) => ({ customerKey: item.recipient.customerKey, customerId: item.recipient.customerId, name: item.recipient.name, phone: item.recipient.phone, isGuest: item.recipient.isGuest })),
      eligibleCount: eligible.length,
      excludedCount: excluded.length,
      excluded: exclusionCounts,
      excludedSample: excluded.slice(0, 100).map((item) => ({ customerKey: item.recipient.customerKey, reason: item.reason, detail: item.detail || null })),
      consent: consentSummary(checked),
      preview: { template: code === 'firebase' ? `${message.title || ''}\n${message.body || ''}` : String(message.body || ''), items: previewItems, missingVariables },
      readiness: { ready: blockers.length === 0, blockers: [...new Set(blockers)] },
      dataStatusBlockers: [...new Set(dataStatusBlockers)],
      dataStatusAcknowledged: allowUnverifiedData === true && dataStatusBlockers.length > 0,
      ...(fullLists ? { excludedItems: excluded.map((item) => ({ customerKey: item.recipient.customerKey, reason: item.reason, detail: item.detail || null })) } : {}),
      sendAttempted: false,
      localOnly: persist === true,
      generatedAt: now()
    };
    const reportHash = fingerprint({ ...report, generatedAt: null });
    let id = null;
    if (persist) {
      const createdAt = now();
      db.run(`INSERT INTO marketing_preflights (snapshot_id, channel, account_id, message_json, report_json, report_hash, status, created_by, created_at)
        VALUES (?,?,?,?,?,?,?,?,?)`, [snapshotId, code, accountId ? Number(accountId) : null, JSON.stringify(message), JSON.stringify({ ...report, reportHash }), reportHash, report.readiness.ready ? 'ready' : 'blocked', employeeId || null, createdAt]);
      id = db.lastId();
      logs?.info('marketing_preflight', 'تقرير اختبار جمهور بدون إرسال', { preflightId: id, channel: code, eligible: eligible.length, excluded: excluded.length, ready: report.readiness.ready });
    } else {
      logs?.info('marketing_preflight', 'معاينة إرسال سريع من دون حفظ جمهور أو تقرير دائم', { channel: code, eligible: eligible.length, excluded: excluded.length, ready: report.readiness.ready, productId: product?.id || null });
    }
    return { id, reportHash, ...report };
  }

  function checkRecipient({ item, code, adapterStatus, validation, fcmTargets, allowUnverifiedData = false }) {
    const reasons = [];
    if (!allowUnverifiedData && item.provenance?.data_status && item.provenance.data_status !== 'verified') reasons.push(`data_${item.provenance.data_status}`);
    if (!item.phone && code !== 'firebase') reasons.push('phone_invalid');
    if (item.optOut?.status === 'opted_out') reasons.push('opted_out');
    const consentKey = CONSENT_KEY[code] || code;
    if (item.channels?.[consentKey] !== true) reasons.push(item.exclusions?.[consentKey] || 'channel_not_available');
    if (!adapterStatus.configured) reasons.push('channel_not_configured');
    if (validation.ok !== true) reasons.push(...(validation.errors || []));
    if (code === 'firebase') {
      if (item.isGuest) reasons.push('guest_not_fcm');
      else {
        const target = fcmTargets.get(Number(item.customerId));
        if (!target) reasons.push('fcm_target_missing');
        else if (target.eligible !== true) reasons.push(...(Array.isArray(target.blockers) && target.blockers.length ? target.blockers : ['fcm_ineligible']));
        if (target?.opt_out === true) reasons.push('opted_out');
      }
    }
    const unique = [...new Set(reasons)];
    return { recipient: item, eligible: unique.length === 0, reason: unique[0] || null, detail: unique.slice(1).join(', ') || null };
  }

  function consentSummary(items) {
    const summary = { optedIn: 0, optedOut: 0, unknown: 0 };
    for (const item of items) {
      const status = item.recipient.optOut?.status || 'unknown';
      if (status === 'opted_in') summary.optedIn++;
      else if (status === 'opted_out') summary.optedOut++;
      else summary.unknown++;
    }
    return summary;
  }

  function persistSnapshot(audienceData, employeeId) {
    const existing = db.get('SELECT id FROM audience_snapshots WHERE fingerprint=?', [audienceData.fingerprint]);
    if (existing) return Number(existing.id);
    const at = now();
    db.run('INSERT INTO audience_snapshots (fingerprint, mode, label, definition_json, summary_json, source, created_by, created_at) VALUES (?,?,?,?,?,?,?,?)', [
      audienceData.fingerprint, audienceData.mode, audienceData.label, JSON.stringify(audienceData.definition || {}),
      JSON.stringify(audienceData.summary || {}), audienceData.source || null, employeeId || null, at
    ]);
    const snapshotId = db.lastId();
    for (const item of audienceData.items) {
      db.run(`INSERT INTO audience_snapshot_members (snapshot_id, customer_key, customer_id, contact_id, external_type, external_id, name, phone, email, is_guest, source, metrics_json, channels_json, exclusions_json, opt_out_json, provenance_json, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
        snapshotId, item.customerKey, item.customerId, item.contactId, item.externalType, item.externalId == null ? null : String(item.externalId),
        item.name, item.phone, item.email, item.isGuest ? 1 : 0, item.source, JSON.stringify(item.metrics || {}),
        JSON.stringify(item.channels || {}), JSON.stringify(item.exclusions || {}), JSON.stringify(item.optOut || {}),
        JSON.stringify(item.provenance || {}), at
      ]);
    }
    return Number(snapshotId);
  }

  function get(id) {
    const row = db.get('SELECT * FROM marketing_preflights WHERE id=?', [Number(id)]);
    if (!row) throw notFound('تقرير ما قبل الإرسال غير موجود');
    return {
      id: Number(row.id),
      snapshotId: Number(row.snapshot_id),
      channel: row.channel,
      accountId: row.account_id,
      message: parseJson(row.message_json),
      report: parseJson(row.report_json),
      reportHash: row.report_hash,
      status: row.status,
      createdBy: row.created_by,
      createdAt: row.created_at
    };
  }

  function assertCurrent(preflightId, { audience: audienceData, message, channel, accountId = null } = {}) {
    const current = get(preflightId);
    if (!audienceData?.fingerprint || current.report?.audience?.fingerprint !== audienceData.fingerprint) throw badRequest('تغير الجمهور بعد الاختبار؛ أعد تشغيل ما قبل الإرسال');
    if (current.channel !== channel || Number(current.accountId || 0) !== Number(accountId || 0)) throw badRequest('تغيرت القناة أو حساب الإرسال بعد الاختبار');
    if (current.message.hash !== messageHash(message)) throw badRequest('تغيرت الرسالة بعد الاختبار؛ أعد تشغيل ما قبل الإرسال');
    return current;
  }

  async function testSend(id, { employeeId, confirmTest = false, testCustomerId = null } = {}) {
    if (confirmTest !== true) throw badRequest('إرسال رسالة الاختبار يتطلب تأكيدًا صريحًا');
    const current = get(id);
    if (current.status !== 'ready') throw badRequest('تقرير ما قبل الإرسال غير جاهز');
    const employee = db.get('SELECT id, name, phone FROM employees WHERE id=?', [Number(employeeId)]);
    if (!employee) throw badRequest('هوية الموظف مطلوبة');
    const adapter = adapters.get(current.channel);
    let recipient;
    if (current.channel === 'firebase') {
      const customerId = Number(testCustomerId);
      if (!Number.isSafeInteger(customerId) || customerId <= 0) throw badRequest('اختبار FCM يتطلب عميل اختبار معتمدًا صراحةً');
      recipient = { customerId, customerKey: `user:${customerId}` };
    } else {
      if (!employee.phone) throw badRequest('رقم هاتف المسؤول غير مسجل؛ أضفه أولًا لإرسال رسالة اختبار');
      recipient = { phone: employee.phone, customerKey: `employee:${employee.id}` };
    }
    const result = await adapter.sendTest({ recipient, message: current.message, confirmTest: true, accountId: current.accountId, employeeId: Number(employeeId) });
    db.run('INSERT INTO marketing_audit (task_id, action, employee_id, details_json, created_at) VALUES (?,?,?,?,?)', [null, 'preflight.test_send', Number(employeeId), JSON.stringify({ preflightId: Number(id), channel: current.channel, recipient: current.channel === 'firebase' ? `customer:${testCustomerId}` : 'employee', result }), now()]);
    logs?.info('marketing_preflight', 'إرسال رسالة اختبار منفصلة', { preflightId: Number(id), channel: current.channel, employeeId: Number(employeeId), sent: result.sent === true });
    return { preflightId: Number(id), channel: current.channel, recipient: current.channel === 'firebase' ? { customerId: Number(testCustomerId) } : { employeeId: Number(employee.id) }, result };
  }

  return { build, get, assertCurrent, testSend, messageHash, resolveProduct };
}

function parseJson(value, fallback = {}) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

module.exports = { createMarketingPreflightService, renderTemplate, messageHash, normalizeProduct, productContext };
