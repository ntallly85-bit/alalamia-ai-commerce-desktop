'use strict';

const { now } = require('../db');
const { dedupe } = require('./audience');

const SOURCE = 'Laravel (crm.audience.query)';
const LAST_SYNC_KEY = 'store.customers.last_sync';

function createStoreCustomersService({ db, store, logs } = {}) {
  function parseJson(value) {
    try { return value ? JSON.parse(value) : null; } catch { return null; }
  }

  function clamp(value, min, max, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.floor(number))) : fallback;
  }

  function upsert(item, runAt) {
    const metrics = item.metrics || {};
    db.run(
      `INSERT INTO store_customers
        (customer_key, customer_id, is_guest, name, phone, email, orders_count, total_spent,
         last_order_at, first_order_at, avg_order_value, abandoned_cart_count, last_cart_at,
         source_system, source_reference, data_status, fetched_at, refreshed_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(customer_key) DO UPDATE SET
         customer_id=excluded.customer_id, is_guest=excluded.is_guest, name=excluded.name,
         phone=excluded.phone, email=excluded.email, orders_count=excluded.orders_count,
         total_spent=excluded.total_spent, last_order_at=excluded.last_order_at,
         first_order_at=excluded.first_order_at, avg_order_value=excluded.avg_order_value,
         abandoned_cart_count=excluded.abandoned_cart_count, last_cart_at=excluded.last_cart_at,
         source_system=excluded.source_system, source_reference=excluded.source_reference,
         data_status=excluded.data_status, fetched_at=excluded.fetched_at, refreshed_at=excluded.refreshed_at`,
      [
        item.customerKey,
        item.customerId == null ? null : Number(item.customerId),
        item.isGuest ? 1 : 0,
        item.name || null,
        item.phone || null,
        item.email || null,
        Number(metrics.ordersCount || 0),
        Number(metrics.totalSpent || 0),
        metrics.lastOrderAt || null,
        metrics.firstOrderAt || null,
        Number(metrics.avgOrderValue || 0),
        Number(metrics.abandonedCartCount || 0),
        metrics.lastCartAt || null,
        item.provenance?.source_system || null,
        item.provenance?.source_reference || null,
        item.provenance?.data_status || null,
        item.provenance?.fetched_at || null,
        runAt
      ]
    );
  }

  /**
   * Pulls one page at a time from the signed bridge and caches the normalized
   * rows locally. A partial pass never deletes rows; only a full pass prunes
   * customers that disappeared from the store.
   */
  async function sync({ pageSize = 500, maxPages = 20 } = {}) {
    const size = clamp(pageSize, 1, 1000, 500);
    const pages = clamp(maxPages, 1, 50, 20);
    const runAt = now();
    const seen = new Set();
    let fetched = 0;
    let duplicates = 0;
    let source = SOURCE;
    let fetchedAt = null;
    let complete = false;
    let pagesRead = 0;

    for (let page = 1; page <= pages; page += 1) {
      const data = await store.audienceQuery({ mode: 'all', limit: size, page, page_size: size });
      const raw = Array.isArray(data?.recipients) ? data.recipients : [];
      const result = dedupe(raw);
      duplicates += result.duplicates;
      for (const item of result.items) {
        upsert(item, runAt);
        seen.add(item.customerKey);
      }
      fetched += result.items.length;
      pagesRead = page;
      if (typeof data?.source === 'string' && data.source) source = data.source;
      if (typeof data?.generated_at === 'string' && data.generated_at) fetchedAt = data.generated_at;

      const bridgeTotal = Number(data?.summary?.total_matching ?? data?.pagination?.total ?? NaN);
      if (raw.length < size) { complete = true; break; }
      if (Number.isFinite(bridgeTotal) && page * size >= bridgeTotal) { complete = true; break; }
    }

    if (complete) db.run('DELETE FROM store_customers WHERE refreshed_at <> ?', [runAt]);

    const lastSync = {
      at: runAt,
      count: Number(db.get('SELECT COUNT(*) AS n FROM store_customers')?.n || 0),
      fetched,
      duplicates,
      pages: pagesRead,
      complete,
      source,
      fetchedAt
    };
    db.setSetting(LAST_SYNC_KEY, JSON.stringify(lastSync));
    logs?.info('store_customers', 'مزامنة عملاء المتجر', { fetched, duplicates, pages: pagesRead, complete });
    return lastSync;
  }

  function mapRow(row) {
    return {
      customerKey: row.customer_key,
      customerId: row.customer_id == null ? null : Number(row.customer_id),
      isGuest: !!row.is_guest,
      name: row.name || null,
      phone: row.phone || null,
      email: row.email || null,
      ordersCount: Number(row.orders_count || 0),
      totalSpent: Number(row.total_spent || 0),
      lastOrderAt: row.last_order_at || null,
      firstOrderAt: row.first_order_at || null,
      avgOrderValue: Number(row.avg_order_value || 0),
      abandonedCartCount: Number(row.abandoned_cart_count || 0),
      lastCartAt: row.last_cart_at || null,
      sourceSystem: row.source_system || null,
      sourceReference: row.source_reference || null,
      dataStatus: row.data_status || null,
      fetchedAt: row.fetched_at || null,
      refreshedAt: row.refreshed_at || null
    };
  }

  function list({ q, limit = 200, offset = 0 } = {}) {
    const where = q ? 'WHERE name LIKE ? OR phone LIKE ?' : '';
    const params = q ? [`%${q}%`, `%${q}%`] : [];
    const max = clamp(limit, 1, 500, 200);
    const skip = clamp(offset, 0, 1000000, 0);
    const items = db.all(
      `SELECT * FROM store_customers ${where} ORDER BY total_spent DESC, customer_id ASC, customer_key ASC LIMIT ? OFFSET ?`,
      [...params, max, skip]
    ).map(mapRow);
    const total = Number(db.get(`SELECT COUNT(*) AS n FROM store_customers ${where}`, params)?.n || 0);
    return { items, total, offset: skip, nextOffset: skip + items.length, hasMore: skip + items.length < total, lastSync: parseJson(db.getSetting(LAST_SYNC_KEY)), source: SOURCE };
  }

  function status() {
    const count = Number(db.get('SELECT COUNT(*) AS n FROM store_customers')?.n || 0);
    const guests = Number(db.get('SELECT COUNT(*) AS n FROM store_customers WHERE is_guest = 1')?.n || 0);
    return { count, guests, registered: count - guests, lastSync: parseJson(db.getSetting(LAST_SYNC_KEY)), source: SOURCE };
  }

  return { sync, list, status };
}

module.exports = { createStoreCustomersService, SOURCE };
