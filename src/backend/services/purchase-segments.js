'use strict';

const { now } = require('../db');
const { badRequest } = require('../../shared/errors');

const SEGMENTS = Object.freeze({
  vip: 'VIP',
  repeat: 'متكررون',
  inactive: 'غير نشطين',
  one_time: 'اشتروا مرة واحدة',
  product_buyers: 'مشترو منتج',
  cart_abandoners: 'أصحاب سلال متروكة'
});
const FIELDS = new Set(['ordersCount', 'totalSpent', 'lastOrderAt', 'firstOrderAt', 'avgOrderValue', 'abandonedCartCount', 'lastCartAt', 'productIds', 'customerName', 'phone']);
const OPERATORS = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'in', 'before', 'after', 'is_null', 'not_null']);

function asNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}
function dateValue(value) { return value ? Date.parse(value) : NaN; }
function normalizeInsight(row) {
  let rawProductIds = row.productIds ?? row.product_ids;
  if (typeof rawProductIds === 'string' && rawProductIds.trim().startsWith('[')) {
    try { rawProductIds = JSON.parse(rawProductIds); } catch { rawProductIds = []; }
  }
  const productIds = Array.isArray(rawProductIds) ? rawProductIds.map(Number).filter(Boolean) : String(rawProductIds || '').split(',').map((v) => Number(v)).filter(Boolean);
  let productNames = row.productNames ?? row.product_names;
  if (typeof productNames === 'string' && productNames.trim().startsWith('[')) {
    try { productNames = JSON.parse(productNames); } catch { productNames = []; }
  }
  return {
    customerId: Number(row.customerId ?? row.customer_id),
    name: row.name || row.customerName || null,
    phone: row.phone || null,
    ordersCount: asNumber(row.ordersCount ?? row.orders_count),
    totalSpent: asNumber(row.totalSpent ?? row.total_spent),
    lastOrderAt: row.lastOrderAt ?? row.last_order_at ?? null,
    firstOrderAt: row.firstOrderAt ?? row.first_order_at ?? null,
    avgOrderValue: asNumber(row.avgOrderValue ?? row.avg_order_value),
    productIds,
    productNames: Array.isArray(productNames) ? productNames : [],
    abandonedCartCount: asNumber(row.abandonedCartCount ?? row.abandoned_cart_count),
    lastCartAt: row.lastCartAt ?? row.last_cart_at ?? null,
    source: row.source || 'Laravel order/customer/cart aggregates'
  };
}
function fieldValue(row, field) {
  if (field === 'customerName') return row.name || '';
  if (field === 'phone') return row.phone || '';
  return row[field];
}
function compare(value, operator, expected) {
  if (operator === 'is_null') return value === null || value === undefined || value === '';
  if (operator === 'not_null') return value !== null && value !== undefined && value !== '';
  if (operator === 'contains') return Array.isArray(value) ? value.includes(Number(expected)) : String(value || '').toLowerCase().includes(String(expected || '').toLowerCase());
  if (operator === 'in') return (Array.isArray(expected) ? expected : [expected]).map(String).includes(String(value));
  if (operator === 'before' || operator === 'after') {
    const left = dateValue(value); const right = dateValue(expected);
    if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
    return operator === 'before' ? left < right : left > right;
  }
  const left = typeof value === 'number' ? value : Number(value);
  const right = typeof expected === 'number' ? expected : Number(expected);
  const numeric = Number.isFinite(left) && Number.isFinite(right) && value !== '';
  const a = numeric ? left : String(value ?? '').toLowerCase();
  const b = numeric ? right : String(expected ?? '').toLowerCase();
  return operator === 'eq' ? a === b : operator === 'neq' ? a !== b : operator === 'gt' ? a > b : operator === 'gte' ? a >= b : operator === 'lt' ? a < b : operator === 'lte' ? a <= b : false;
}
function validateRules(conditions = {}) {
  const logic = String(conditions.logic || 'AND').toUpperCase();
  if (!['AND', 'OR'].includes(logic)) throw badRequest('منطق الشروط يجب أن يكون AND أو OR');
  const rules = Array.isArray(conditions.rules) ? conditions.rules : [];
  if (rules.length > 20) throw badRequest('عدد الشروط أكبر من المسموح');
  return { logic, rules: rules.map((rule) => {
    const field = String(rule.field || ''); const operator = String(rule.operator || '');
    if (!FIELDS.has(field) || !OPERATORS.has(operator)) throw badRequest('حقل أو عامل شرط غير مدعوم');
    return { field, operator, value: rule.value };
  }) };
}
function matches(row, conditions) {
  const { logic, rules } = validateRules(conditions);
  if (!rules.length) return true;
  const values = rules.map((rule) => compare(fieldValue(row, rule.field), rule.operator, rule.value));
  return logic === 'AND' ? values.every(Boolean) : values.some(Boolean);
}
function builtInConditions(segment, { days = 60, minTotal = 0, productId = null } = {}) {
  const cutoff = new Date(Date.now() - Math.max(1, Number(days) || 60) * 86400000).toISOString();
  switch (segment) {
    case 'vip': return { logic: 'AND', rules: [{ field: 'totalSpent', operator: 'gte', value: Math.max(0, Number(minTotal) || 100000) }] };
    case 'repeat': return { logic: 'AND', rules: [{ field: 'ordersCount', operator: 'gte', value: 2 }] };
    case 'inactive': return { logic: 'AND', rules: [{ field: 'lastOrderAt', operator: 'before', value: cutoff }, { field: 'ordersCount', operator: 'gt', value: 0 }] };
    case 'one_time': return { logic: 'AND', rules: [{ field: 'ordersCount', operator: 'eq', value: 1 }] };
    case 'product_buyers': return { logic: 'AND', rules: [{ field: 'productIds', operator: 'contains', value: Number(productId) }] };
    case 'cart_abandoners': return { logic: 'AND', rules: [{ field: 'abandonedCartCount', operator: 'gt', value: 0 }] };
    default: return { logic: 'AND', rules: [] };
  }
}

function createPurchaseSegmentsService({ db, store, logs } = {}) {
  async function refresh({ from, to, limit = 5000 } = {}) {
    const data = await store.customerInsights({ from, to, limit });
    const customers = (data.customers || data.items || []).map(normalizeInsight).filter((row) => row.customerId > 0);
    for (const row of customers) {
      db.run(`INSERT INTO store_customer_insights
        (customer_id, name, phone, orders_count, total_spent, last_order_at, first_order_at, avg_order_value, product_ids, product_names, abandoned_cart_count, last_cart_at, source, refreshed_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(customer_id) DO UPDATE SET name=excluded.name, phone=excluded.phone, orders_count=excluded.orders_count,
        total_spent=excluded.total_spent, last_order_at=excluded.last_order_at, first_order_at=excluded.first_order_at,
        avg_order_value=excluded.avg_order_value, product_ids=excluded.product_ids, product_names=excluded.product_names,
        abandoned_cart_count=excluded.abandoned_cart_count, last_cart_at=excluded.last_cart_at, source=excluded.source, refreshed_at=excluded.refreshed_at`,
      [row.customerId, row.name, row.phone, row.ordersCount, row.totalSpent, row.lastOrderAt, row.firstOrderAt, row.avgOrderValue,
        JSON.stringify(row.productIds), JSON.stringify(row.productNames), row.abandonedCartCount, row.lastCartAt, row.source, now()]);
    }
    logs?.info('purchase_segments', 'تحديث مؤشرات العملاء الشرائية', { count: customers.length, from: from || null, to: to || null });
    return { count: customers.length, source: data.source || 'Laravel', refreshedAt: now() };
  }
  function rows() {
    return db.all('SELECT * FROM store_customer_insights ORDER BY total_spent DESC, customer_id ASC').map((row) => normalizeInsight({ ...row, productIds: JSON.parse(row.product_ids || '[]'), productNames: JSON.parse(row.product_names || '[]') }));
  }
  function preview({ segment = null, days = 60, minTotal = 0, productId = null, conditions = {}, limit = 100 } = {}) {
    const selected = segment && segment !== 'custom' ? builtInConditions(segment, { days, minTotal, productId }) : validateRules(conditions);
    const all = rows();
    const matched = all.filter((row) => matches(row, selected));
    return {
      segment: segment || 'custom', label: SEGMENTS[segment] || 'شروط مخصصة', conditions: selected,
      total: matched.length, refreshedAt: db.get('SELECT MAX(refreshed_at) AS at FROM store_customer_insights')?.at || null,
      items: matched.slice(0, Math.min(500, Math.max(1, Number(limit) || 100))).map((row) => ({ ...row, phone: row.phone ? `${row.phone.slice(0, 3)}****${row.phone.slice(-2)}` : null })),
      source: 'SQLite محلي بعد تجميع Laravel', safePreview: true
    };
  }
  function listSegments() { return Object.entries(SEGMENTS).map(([id, name]) => ({ id, name })); }
  return { refresh, preview, listSegments, matches, validateRules, normalizeInsight, builtInConditions };
}

module.exports = { createPurchaseSegmentsService, SEGMENTS, validateRules, matches, builtInConditions, normalizeInsight };
