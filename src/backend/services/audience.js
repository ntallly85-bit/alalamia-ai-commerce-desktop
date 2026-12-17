'use strict';

const crypto = require('crypto');
const { now } = require('../db');
const { badRequest, notFound } = require('../../shared/errors');
const { provenance, countStatuses, aggregateStatus } = require('./provenance');

const MODES = Object.freeze({
  single: 'عميل واحد',
  selected: 'عملاء محددون',
  group: 'مجموعة محفوظة',
  segment: 'شريحة ديناميكية',
  all: 'جميع العملاء',
  customers: 'المستخدمون المسجلون',
  guests: 'الضيوف',
  product_buyers: 'مشترو منتج محدد',
  inactive: 'العملاء غير النشطين',
  repeat: 'العملاء المتكررون',
  cart_abandoners: 'أصحاب السلال المتروكة',
  high_value: 'العملاء حسب قيمة المشتريات'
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
    optOut: row.opt_out || row.optOut || { status: 'unknown', source: null, changed_at: null },
    provenance: provenance({
      sourceSystem: row.provenance?.source_system || row.source_system || 'Laravel',
      sourceRecordId: row.provenance?.source_record_id || row.customer_key || row.customerKey,
      sourceReference: row.provenance?.source_reference || row.source_reference || null,
      fetchedAt: row.provenance?.fetched_at || row.fetched_at || null,
      verifiedAt: row.provenance?.verified_at || row.verified_at || null,
      status: row.provenance?.data_status || row.data_status || 'unverified',
      note: row.provenance?.note || null
    })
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
    let rulesSource = hasRules(input.rules) ? input.rules : (hasRules(input.filters?.rules) ? input.filters.rules : null);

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
        filters = mergeFilters(group.criteria.filters || {}, filters);
        segment = group.criteria.segment || segment;
        const groupRules = group.criteria.rules || group.criteria.filters?.rules;
        if (!rulesSource && hasRules(groupRules)) rulesSource = groupRules;
      }
    } else if (mode === 'product_buyers') {
      const productId = Number(input.productId ?? input.filters?.productId ?? filters.product_id);
      if (!Number.isSafeInteger(productId) || productId <= 0) throw badRequest('اختيار مشتري منتج يتطلب معرّف منتج صحيح');
      filters.product_id = productId;
      queryMode = 'all';
    } else if (mode === 'inactive') {
      filters.inactive_days = filters.inactive_days || 60;
      queryMode = 'all';
    } else if (mode === 'repeat') {
      filters.orders_min = Math.max(2, filters.orders_min || 2);
      queryMode = 'all';
    } else if (mode === 'cart_abandoners') {
      filters.carts_min = Math.max(1, filters.carts_min || 1);
      queryMode = 'all';
    } else if (mode === 'high_value') {
      const min = Number(input.minSpend ?? input.filters?.spendMin ?? filters.spend_min);
      if (!Number.isFinite(min) || min < 0) throw badRequest('جمهور قيمة المشتريات يتطلب حد إنفاق فعليًا');
      filters.spend_min = min;
      queryMode = 'all';
    } else if (mode === 'segment') {
      if (!segment) throw badRequest('اختر شريحة جمهور');
      if (segment === 'custom') {
        label = 'شريحة مخصصة';
      } else {
        const definition = SEGMENTS[segment];
        if (!definition) throw badRequest('الشريحة غير معروفة');
        label = definition.label;
        filters = mergeFilters(definition.filters, filters);
      }
      queryMode = segment === 'custom' ? 'all' : 'customers';
    }

    if (mode === 'customers') queryMode = 'customers';
    if (mode === 'guests') queryMode = 'guests';
    if (mode === 'all') queryMode = 'all';
    if (queryMode === 'registered') queryMode = 'customers';
    const rules = normalizeRules(rulesSource || {});

    const payload = {
      mode: queryMode,
      customer_ids: customerIds,
      customer_keys: customerKeys,
      filters: toBridgeFilters({ ...filters, rules: rules.conditions.length ? rules : undefined }),
      limit: Math.min(5000, Math.max(1, Number(input.limit) || Number(input.pageSize) || 1000)),
      page: Math.max(1, Number(input.page) || 1),
      page_size: Math.min(5000, Math.max(1, Number(input.pageSize) || Number(input.limit) || 1000))
    };
    const data = await store.audienceQuery(payload);
    const raw = Array.isArray(data.recipients) ? data.recipients : [];
    const result = dedupe(raw);
    // The deployed Laravel audience module (StoreAudienceQueryService) applies the
    // simple filters but ignores `filters.rules`. Rules are still sent to Laravel
    // (AND-composition with a future server-side implementation is idempotent),
    // and are always enforced locally so a segment never silently returns the
    // unfiltered list.
    const rulesAppliedLocally = rules.conditions.length > 0;
    const items = rulesAppliedLocally ? result.items.filter((item) => ruleMatches(item, rules)) : result.items;
    const summary = summarize(items, result.duplicates, data.summary || {});
    const bridgeMatching = Number(data.summary?.total_matching ?? data.pagination?.total ?? NaN);
    // With local rules, the bridge total is pre-rule. It is only trusted as the
    // matching total when the fetched page was full (more rows may exist).
    const fullPage = result.items.length >= payload.page_size;
    summary.matchingTotal = rulesAppliedLocally
      ? (fullPage && Number.isFinite(bridgeMatching) && bridgeMatching > summary.total ? bridgeMatching : summary.total)
      : (Number.isFinite(bridgeMatching) ? bridgeMatching : summary.total);
    if (rulesAppliedLocally) summary.rulesAppliedLocally = true;
    summary.pageCount = items.length;
    const fetchedAt = data.generated_at || now();
    const audienceStatus = aggregateStatus(summary.dataStatus);
    const sourceProvenance = provenance({
      sourceSystem: data.source || 'Laravel',
      sourceRecordId: null,
      sourceReference: 'crm.audience.query',
      fetchedAt,
      verifiedAt: audienceStatus === 'verified' ? fetchedAt : null,
      status: audienceStatus,
      note: audienceStatus === 'verified' ? null : 'audience_contains_non_verified_rows'
    });
    const pagination = data.pagination
      ? { ...data.pagination, supported: true }
      : { page: payload.page, pageSize: payload.page_size, total: summary.total, pages: 1, supported: false };
    const snapshotDefinition = { mode, label, segment, queryMode, customerIds: [...customerIds].sort((a, b) => a - b), customerKeys: [...customerKeys].sort(), filters, rules, page: payload.page, pageSize: payload.page_size };
    const memberSnapshot = items
      .map((item) => ({
        key: item.customerKey,
        phone: item.phone,
        name: item.name,
        metrics: item.metrics,
        channels: item.channels,
        exclusions: item.exclusions,
        optOut: item.optOut,
        provenance: item.provenance
      }))
      .sort((a, b) => a.key.localeCompare(b.key));
    const snapshotFingerprint = fingerprint({ definition: snapshotDefinition, members: memberSnapshot, source: data.source || 'Laravel' });
    const audience = {
      fingerprint: snapshotFingerprint,
      mode,
      label,
      segment,
      source: data.source || 'Laravel users/orders/order_details/products/carts',
      generatedAt: fetchedAt,
      items,
      summary,
      filters,
      rules,
      pagination,
      provenance: sourceProvenance,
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
      excluded,
      dataStatus: countStatuses(items)
    };
  }

  return { build, listGroups, getGroup, saveGroup, deleteGroup, listSegments, SEGMENTS, MODES };
}

// Rule fields resolve against the normalized recipient (normalizeRecipient), so
// the same rule is evaluated identically whether Laravel or this process filters.
const DATE_FIELDS = new Set(['last_order_at', 'first_order_at', 'last_activity_at', 'last_cart_at', 'registered_at']);
const RULE_FIELDS = Object.freeze({
  orders_count: (r) => r.metrics.ordersCount,
  orders: (r) => r.metrics.ordersCount,
  total_spent: (r) => r.metrics.totalSpent,
  spent: (r) => r.metrics.totalSpent,
  avg_order_value: (r) => r.metrics.avgOrderValue,
  last_order_at: (r) => r.metrics.lastOrderAt,
  first_order_at: (r) => r.metrics.firstOrderAt,
  last_activity_at: (r) => r.metrics.lastActivityAt,
  last_cart_at: (r) => r.metrics.lastCartAt,
  registered_at: (r) => r.metrics.registeredAt,
  abandoned_cart_count: (r) => r.metrics.abandonedCartCount,
  carts_count: (r) => r.metrics.abandonedCartCount,
  product_ids: (r) => r.metrics.productIds,
  product_names: (r) => r.metrics.productNames,
  category_ids: (r) => r.metrics.categoryIds,
  name: (r) => r.name,
  phone: (r) => r.phone,
  email: (r) => r.email,
  source: (r) => r.source,
  is_guest: (r) => r.isGuest,
  customer_id: (r) => r.customerId
});

function toNumber(value) {
  if (value === '' || value === null || value === undefined || typeof value === 'boolean') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}
const toText = (value) => String(value ?? '').trim().toLowerCase();
const toList = (value) => (Array.isArray(value) ? value : value === '' || value === null || value === undefined ? [] : String(value).split(','))
  .map((item) => String(item).trim()).filter(Boolean);
const toTime = (value) => {
  const time = Date.parse(String(value ?? ''));
  return Number.isFinite(time) ? time : null;
};

function ruleMatches(item, rules) {
  if (!rules?.conditions?.length) return true;
  const evaluate = (condition) => {
    const actual = RULE_FIELDS[condition.field](item);
    const { value } = condition;
    const numericCompare = (compare) => {
      if (DATE_FIELDS.has(condition.field)) {
        const left = toTime(actual);
        const right = toTime(value);
        return left !== null && right !== null && compare(left, right);
      }
      const left = toNumber(actual);
      const right = toNumber(value);
      return left !== null && right !== null && compare(left, right);
    };
    const equals = () => (Array.isArray(actual)
      ? actual.map(toText).includes(toText(value))
      : toNumber(actual) !== null && toNumber(value) !== null ? toNumber(actual) === toNumber(value) : toText(actual) === toText(value));
    const contains = () => (Array.isArray(actual)
      ? actual.map(toText).includes(toText(value))
      : toText(actual).includes(toText(value)));
    const inList = () => {
      const wanted = toList(value).map(toText);
      return Array.isArray(actual) ? actual.some((entry) => wanted.includes(toText(entry))) : wanted.includes(toText(actual));
    };
    const bought = () => toList(item.metrics?.productIds).map(String).includes(String(value));
    switch (condition.operator) {
      case 'eq': return equals();
      case 'neq': return !equals();
      case 'gt': return numericCompare((a, b) => a > b);
      case 'gte': return numericCompare((a, b) => a >= b);
      case 'lt': return numericCompare((a, b) => a < b);
      case 'lte': return numericCompare((a, b) => a <= b);
      case 'contains': return contains();
      case 'not_contains': return !contains();
      case 'in': return inList();
      case 'not_in': return !inList();
      case 'within_days': {
        const at = toTime(actual);
        const days = toNumber(value);
        return at !== null && days !== null && at >= Date.now() - days * 86400000;
      }
      case 'before': return numericCompare((a, b) => a < b);
      case 'after': return numericCompare((a, b) => a > b);
      case 'bought': return bought();
      case 'not_bought': return !bought();
      case 'is_true': return actual === true || actual === 1;
      case 'is_false': return !(actual === true || actual === 1);
      default: return false;
    }
  };
  return rules.operator === 'OR' ? rules.conditions.some(evaluate) : rules.conditions.every(evaluate);
}

function normalizeRules(value = {}) {
  const operator = String(value.operator || 'AND').toUpperCase() === 'OR' ? 'OR' : 'AND';
  const allowed = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'not_contains', 'in', 'not_in', 'within_days', 'before', 'after', 'bought', 'not_bought', 'is_true', 'is_false']);
  const conditions = (Array.isArray(value.conditions) ? value.conditions : []).map((condition) => {
    const field = String(condition?.field || '').trim();
    const op = String(condition?.operator || 'eq').trim();
    if (!field || !allowed.has(op)) throw badRequest('شرط جمهور غير صالح');
    if (!RULE_FIELDS[field]) throw badRequest(`حقل شرط الجمهور غير معروف: ${field}`);
    return { field, operator: op, value: condition.value ?? null, value2: condition.value2 ?? null };
  });
  return { operator, conditions };
}

function hasRules(value) {
  return Boolean(value && typeof value === 'object' && Array.isArray(value.conditions) && value.conditions.length > 0);
}

function mergeFilters(base = {}, override = {}) {
  const merged = { ...(base || {}) };
  for (const [key, value] of Object.entries(override || {})) {
    if (value !== undefined && value !== null && value !== '') merged[key] = value;
  }
  return normalizeFilters(merged);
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
    source: String(filters.source || '').trim() || null,
    rules: filters.rules && typeof filters.rules === 'object' ? filters.rules : undefined
  };
}

function toBridgeFilters(filters) {
  return Object.fromEntries(Object.entries(filters).filter(([, value]) => value !== undefined && value !== null && value !== ''));
}

function parseJson(value, fallback = {}) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

module.exports = { createAudienceService, MODES, SEGMENTS, normalizePhone, dedupe, fingerprint, ruleMatches, RULE_FIELDS };
