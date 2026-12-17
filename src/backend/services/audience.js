'use strict';

const crypto = require('crypto');
const { now } = require('../db');
const { badRequest, notFound } = require('../../shared/errors');

const MODES = Object.freeze({
  single: 'عميل واحد',
  selected: 'عملاء محددون',
  group: 'مجموعة محفوظة',
  segment: 'شريحة ديناميكية',
  all: 'جميع العملاء',
  customers: 'المستخدمون المسجلون',
  guests: 'الضيوف'
});

const SEGMENTS = Object.freeze({
  vip: { label: 'VIP', filters: { spend_min: 100000 } },
  repeat: { label: 'متكررون', filters: { orders_min: 2 } },
  inactive: { label: 'غير نشطين', filters: { orders_min: 1, inactive_days: 60 } },
  one_time: { label: 'اشتروا مرة واحدة', filters: { orders_min: 1, orders_max: 1 } },
  product_buyers: { label: 'مشترو منتج', filters: {} },
  cart_abandoners: { label: 'أصحاب سلال متروكة', filters: { carts_min: 1 } },
  registered_no_orders: { label: 'مسجلون بلا طلبات', filters: { orders_max: 0 } }
});

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  return value;
}

function fingerprint(value) {
  return crypto.createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
}

function normalizePhone(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const phone = raw.replace(/[^0-9+]/g, '');
  if (!phone) return null;
  if (phone.startsWith('00')) return `+${phone.slice(2)}`;
  if (phone.startsWith('0')) return `+967${phone.slice(1)}`;
  if (/^9[0-9]{8}$/.test(phone)) return `+967${phone}`;
  return /^\+[1-9][0-9]{7,14}$/.test(phone) ? phone : null;
}

function normalizeRecipient(row) {
  const phone = normalizePhone(row.phone);
  const isGuest = row.is_guest === true || row.isGuest === true || row.external_type === 'guest';
  const customerId = row.customer_id ?? row.customerId ?? null;
  const customerKey = String(row.customer_key || row.customerKey || (isGuest ? `guest:${phone || ''}` : `user:${customerId ?? ''}`));
  return {
    customerKey,
    customerId: customerId == null ? null : Number(customerId),
    contactId: row.contact_id ?? row.contactId ?? null,
    externalType: row.external_type || row.externalType || (isGuest ? 'guest' : 'user'),
    externalId: row.external_id ?? row.externalId ?? null,
    name: row.name || null,
    phone,
    rawPhone: row.raw_phone ?? row.rawPhone ?? null,
    email: row.email || null,
    isGuest,
    source: row.source || (isGuest ? 'store_guest_order' : 'store_user'),
    identitySources: Array.isArray(row.identity_sources) ? row.identity_sources : Array.isArray(row.identitySources) ? row.identitySources : [isGuest ? 'guest_order' : 'user'],
    metrics: {
      ordersCount: Number(row.orders_count ?? row.ordersCount ?? 0) || 0,
      totalSpent: Number(row.total_spent ?? row.totalSpent ?? 0) || 0,
      lastOrderAt: row.last_order_at ?? row.lastOrderAt ?? null,
      firstOrderAt: row.first_order_at ?? row.firstOrderAt ?? null,
      avgOrderValue: Number(row.avg_order_value ?? row.avgOrderValue ?? 0) || 0,
      productIds: Array.isArray(row.product_ids) ? row.product_ids : Array.isArray(row.productIds) ? row.productIds : [],
      productNames: Array.isArray(row.product_names) ? row.product_names : Array.isArray(row.productNames) ? row.productNames : [],
      categoryIds: Array.isArray(row.category_ids) ? row.category_ids : Array.isArray(row.categoryIds) ? row.categoryIds : [],
      abandonedCartCount: Number(row.abandoned_cart_count ?? row.abandonedCartCount ?? 0) || 0,
      lastCartAt: row.last_cart_at ?? row.lastCartAt ?? null,
      lastActivityAt: row.last_activity_at ?? row.lastActivityAt ?? null,
      registeredAt: row.registered_at ?? row.registeredAt ?? null
    },
    channels: row.channels && typeof row.channels === 'object' ? row.channels : { firebase: false, whatsapp: Boolean(phone), sms: Boolean(phone) },
    exclusions: row.exclusions && typeof row.exclusions === 'object' ? row.exclusions : {},
    optOut: row.opt_out || row.optOut || { status: 'unknown', source: null, changed_at: null }
  };
}

function dedupe(rows) {
  const seen = new Map();
  const items = [];
  let duplicates = 0;
  for (const row of rows) {
    const recipient = normalizeRecipient(row);
    const key = recipient.phone ? `phone:${recipient.phone}` : recipient.customerKey;
    if (seen.has(key)) {
      duplicates += 1;
      const index = seen.get(key);
      const primary = items[index];
      if (primary.isGuest && !recipient.isGuest) {
        items[index] = {
          ...recipient,
          metrics: {
            ...recipient.metrics,
            ordersCount: Math.max(primary.metrics?.ordersCount || 0, recipient.metrics?.ordersCount || 0),
            totalSpent: Math.max(primary.metrics?.totalSpent || 0, recipient.metrics?.totalSpent || 0),
            abandonedCartCount: Math.max(primary.metrics?.abandonedCartCount || 0, recipient.metrics?.abandonedCartCount || 0),
            productIds: [...new Set([...(primary.metrics?.productIds || []), ...(recipient.metrics?.productIds || [])])],
            categoryIds: [...new Set([...(primary.metrics?.categoryIds || []), ...(recipient.metrics?.categoryIds || [])])]
          },
          identitySources: [...new Set([...(primary.identitySources || []), ...(recipient.identitySources || [])])]
        };
      } else {
        primary.identitySources = [...new Set([...(primary.identitySources || []), ...(recipient.identitySources || [])])];
      }
      continue;
    }
    seen.set(key, items.length);
    items.push(recipient);
  }
  return { items, duplicates };
}

function createAudienceService({ db, store, logs } = {}) {
  function listSegments() {
    return Object.entries(SEGMENTS).map(([id, item]) => ({ id, name: item.label }));
  }

  function getGroup(id) {
    const row = db.get('SELECT * FROM audience_groups WHERE id=?', [Number(id)]);
    if (!row) throw notFound('مجموعة الجمهور غير موجودة');
    return normalizeGroup(row);
  }

  function listGroups() {
    return db.all('SELECT * FROM audience_groups ORDER BY id DESC').map(normalizeGroup);
  }

  function saveGroup({ id = null, name, description = null, kind = 'static', criteria = {}, members = [] } = {}, employeeId = null) {
    const groupName = String(name || '').trim();
    if (!groupName) throw badRequest('اسم مجموعة الجمهور مطلوب');
    if (!['static', 'dynamic'].includes(kind)) throw badRequest('نوع المجموعة يجب أن يكون static أو dynamic');
    const memberKeys = [...new Set((Array.isArray(members) ? members : []).map((item) => typeof item === 'string' ? item : item?.customerKey).filter(Boolean))];
    const criteriaJson = JSON.stringify(criteria && typeof criteria === 'object' ? criteria : {});
    const membersJson = JSON.stringify(memberKeys);
    const at = now();
    if (id) {
      getGroup(id);
      db.run('UPDATE audience_groups SET name=?, description=?, kind=?, criteria_json=?, members_json=?, updated_at=? WHERE id=?', [groupName, description, kind, criteriaJson, membersJson, at, Number(id)]);
      return getGroup(id);
    }
    db.run('INSERT INTO audience_groups (name, description, kind, criteria_json, members_json, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', [groupName, description, kind, criteriaJson, membersJson, employeeId || null, at, at]);
    return getGroup(db.lastId());
  }

  function deleteGroup(id) {
    getGroup(id);
    db.run('DELETE FROM audience_groups WHERE id=?', [Number(id)]);
    return { deleted: true };
  }

  function normalizeGroup(row) {
    return {
      id: Number(row.id),
      name: row.name,
      description: row.description || null,
      kind: row.kind,
      criteria: parseJson(row.criteria_json),
      members: parseJson(row.members_json, []),
      createdBy: row.created_by || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  async function build(input = {}) {
    const mode = String(input.mode || 'all');
    if (!MODES[mode]) throw badRequest('نوع اختيار الجمهور غير مدعوم');
    let queryMode = mode;
    let customerIds = Array.isArray(input.customerIds) ? input.customerIds.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0) : [];
    let customerKeys = Array.isArray(input.customerKeys) ? input.customerKeys.map(String).filter(Boolean) : [];
    let filters = normalizeFilters(input.filters || {});
    let label = MODES[mode];
    let segment = input.segment || null;

    if (mode === 'single') {
      if (customerIds.length !== 1) throw badRequest('اختيار عميل واحد يتطلب معرف عميل واحد');
      queryMode = 'specific';
    } else if (mode === 'selected') {
      if (customerIds.length === 0 && customerKeys.length === 0) throw badRequest('اختر عميلًا واحدًا على الأقل');
      queryMode = 'specific';
    } else if (mode === 'group') {
      if (!input.groupId) throw badRequest('معرّف المجموعة مطلوب');
      const group = getGroup(input.groupId);
      label = `مجموعة: ${group.name}`;
      if (group.kind === 'static') {
        queryMode = 'specific';
        customerKeys = group.members;
      } else {
        queryMode = group.criteria.mode || 'all';
        customerIds = Array.isArray(group.criteria.customerIds) ? group.criteria.customerIds : [];
        customerKeys = Array.isArray(group.criteria.customerKeys) ? group.criteria.customerKeys : [];
        filters = normalizeFilters({ ...(group.criteria.filters || {}), ...filters });
        segment = group.criteria.segment || segment;
      }
    } else if (mode === 'segment') {
      if (!segment) throw badRequest('اختر شريحة جمهور');
      if (segment === 'custom') {
        label = 'شريحة مخصصة';
      } else {
        const definition = SEGMENTS[segment];
        if (!definition) throw badRequest('الشريحة غير معروفة');
        label = definition.label;
        filters = normalizeFilters({ ...definition.filters, ...filters });
      }
      queryMode = segment === 'custom' ? 'all' : 'customers';
    }

    if (mode === 'customers') queryMode = 'customers';
    if (mode === 'guests') queryMode = 'guests';
    if (mode === 'all') queryMode = 'all';
    if (queryMode === 'registered') queryMode = 'customers';

    const payload = {
      mode: queryMode,
      customer_ids: customerIds,
      customer_keys: customerKeys,
      filters: toBridgeFilters(filters),
      limit: Math.min(5000, Math.max(1, Number(input.limit) || 1000))
    };
    const data = await store.audienceQuery(payload);
    const raw = Array.isArray(data.recipients) ? data.recipients : [];
    const result = dedupe(raw);
    const summary = summarize(result.items, result.duplicates, data.summary || {});
    const snapshotDefinition = { mode, label, segment, queryMode, customerIds: [...customerIds].sort((a, b) => a - b), customerKeys: [...customerKeys].sort(), filters };
    const snapshotFingerprint = fingerprint({ definition: snapshotDefinition, members: result.items.map((item) => item.customerKey).sort(), source: data.source || 'Laravel' });
    const audience = {
      fingerprint: snapshotFingerprint,
      mode,
      label,
      segment,
      source: data.source || 'Laravel users/orders/order_details/products/carts',
      generatedAt: data.generated_at || now(),
      items: result.items,
      summary,
      filters,
      definition: snapshotDefinition,
      sendAttempted: false,
      localOnly: true
    };
    logs?.info('audience', 'بناء جمهور موحد من بيانات المتجر', { mode, total: summary.total, registered: summary.registered, guests: summary.guests, fingerprint: snapshotFingerprint });
    return audience;
  }

  function summarize(items, duplicates, bridgeSummary = {}) {
    const perChannel = { firebase: 0, whatsapp: 0, sms: 0 };
    const excluded = {};
    let registered = 0;
    let guests = 0;
    let invalidPhones = 0;
    for (const item of items) {
      item.isGuest ? guests++ : registered++;
      if (!item.phone) invalidPhones++;
      for (const channel of Object.keys(perChannel)) {
        if (item.channels?.[channel] === true) perChannel[channel]++;
        const reason = item.exclusions?.[channel];
        if (reason) excluded[reason] = (excluded[reason] || 0) + 1;
      }
    }
    return {
      total: items.length,
      registered,
      guests,
      duplicates: Number(bridgeSummary.duplicates || 0) + duplicates,
      invalidPhones: Number(bridgeSummary.invalid_phones || 0) + invalidPhones,
      perChannel,
      excluded
    };
  }

  return { build, listGroups, getGroup, saveGroup, deleteGroup, listSegments, SEGMENTS, MODES };
}

function normalizeFilters(filters = {}) {
  const number = (value) => value === '' || value == null ? undefined : Number(value);
  return {
    orders_min: number(filters.ordersMin ?? filters.orders_min),
    orders_max: number(filters.ordersMax ?? filters.orders_max),
    spend_min: number(filters.spendMin ?? filters.spend_min),
    spend_max: number(filters.spendMax ?? filters.spend_max),
    carts_min: number(filters.cartsMin ?? filters.carts_min),
    last_activity_days: number(filters.lastActivityDays ?? filters.last_activity_days),
    inactive_days: number(filters.inactiveDays ?? filters.inactive_days),
    registered_days: number(filters.registeredDays ?? filters.registered_days),
    product_id: number(filters.productId ?? filters.product_id) || null,
    category_id: number(filters.categoryId ?? filters.category_id) || null,
    search: String(filters.search || '').trim() || null,
    source: String(filters.source || '').trim() || null
  };
}

function toBridgeFilters(filters) {
  return Object.fromEntries(Object.entries(filters).filter(([, value]) => value !== undefined && value !== null && value !== ''));
}

function parseJson(value, fallback = {}) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

module.exports = { createAudienceService, MODES, SEGMENTS, normalizePhone, dedupe, fingerprint };
