'use strict';

// عملاء المتجر الحقيقيون من Laravel عبر جسر CRM، مع كاش قصير ثم تصفية وترتيب محليًا.
const { AppError, ERROR_CODES } = require('../../shared/errors');

const CACHE_TTL_MS = 60000;
const PAGE_SIZE = 200;
const MAX_PAGES = 5;

function clamp(value, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return min;
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

function createStoreCustomersService({ bridge, logs }) {
  let cache = { at: 0, items: [], summary: {}, total: 0 };

  function normalize(row = {}) {
    return {
      key: String(row.customer_key || row.phone || ''),
      name: String(row.name || '').trim() || null,
      phone: String(row.phone || row.raw_phone || ''),
      isGuest: row.is_guest === true || row.external_type === 'guest',
      orders: Number(row.orders_count) || 0,
      totalSpent: Number(row.total_spent) || 0,
      avgOrder: Number(row.avg_order_value) || 0,
      lastOrderAt: row.last_order_at || null,
      firstOrderAt: row.first_order_at || null,
      products: Array.isArray(row.product_names) ? row.product_names.filter(Boolean).slice(0, 5) : [],
      source: row.source || null
    };
  }

  async function fetchAll() {
    const rows = [];
    let summary = {};
    let total = 0;
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const result = await bridge.request('crm.audience.query', { page, pageSize: PAGE_SIZE, limit: PAGE_SIZE });
      const data = result?.data || {};
      const recipients = Array.isArray(data.recipients) ? data.recipients : [];
      if (!summary || Object.keys(summary).length === 0) summary = data.summary || {};
      total = Number(data.pagination?.total ?? summary.total_matching ?? recipients.length) || recipients.length;
      rows.push(...recipients);
      if (recipients.length < PAGE_SIZE || rows.length >= total) break;
    }
    return { items: rows.map(normalize), summary, total: total || rows.length };
  }

  async function load({ force = false } = {}) {
    if (!force && cache.at && Date.now() - cache.at < CACHE_TTL_MS) return cache;
    try {
      const { items, summary, total } = await fetchAll();
      cache = { at: Date.now(), items, summary, total };
      return cache;
    } catch (error) {
      logs?.warn?.('store', 'تعذر جلب عملاء المتجر من الجسر', { error: error.message });
      if (error instanceof AppError) throw error;
      throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE, 'تعذر جلب عملاء المتجر من Laravel', 502);
    }
  }

  function totals(items) {
    const base = { customers: items.length, registered: 0, guests: 0, orders: 0, revenue: 0 };
    for (const customer of items) {
      base.orders += customer.orders;
      base.revenue += customer.totalSpent;
      if (customer.isGuest) base.guests += 1; else base.registered += 1;
    }
    return base;
  }

  async function list({ search = '', page = 1, pageSize = 50, registeredOnly = null, force = false } = {}) {
    const data = await load({ force });
    const term = String(search || '').trim();
    const digits = term.replace(/\D+/g, '');
    let items = data.items;
    if (registeredOnly === true) items = items.filter((customer) => !customer.isGuest);
    if (registeredOnly === false) items = items.filter((customer) => customer.isGuest);
    if (term) {
      const needle = term.toLowerCase();
      items = items.filter((customer) => (customer.name || '').toLowerCase().includes(needle)
        || (digits.length >= 3 && customer.phone.replace(/\D+/g, '').includes(digits)));
    }
    const ordered = items.slice().sort((a, b) => String(b.lastOrderAt || '').localeCompare(String(a.lastOrderAt || '')));
    const size = clamp(pageSize, 1, 200);
    const current = clamp(page, 1, 100000);
    return {
      items: ordered.slice((current - 1) * size, current * size),
      total: ordered.length,
      page: current,
      pageSize: size,
      summary: { ...totals(data.items), storeTotal: data.total },
      fetchedAt: new Date(data.at).toISOString()
    };
  }

  async function summary({ force = false } = {}) {
    const data = await load({ force });
    return { ...totals(data.items), storeTotal: data.total, bridge: data.summary, fetchedAt: new Date(data.at).toISOString() };
  }

  function invalidate() { cache = { at: 0, items: [], summary: {}, total: 0 }; }

  return { list, summary, invalidate };
}

module.exports = { createStoreCustomersService, CACHE_TTL_MS };
