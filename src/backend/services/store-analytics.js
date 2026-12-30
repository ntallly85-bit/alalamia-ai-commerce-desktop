'use strict';

// إحصاءات المتجر الحقيقية: مبيعات يومية/شهرية وحالات الطلبات وأفضل المنتجات والنواقص.
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_WINDOW_DAYS = 90; // سقف الجسر الحالي لأي نافذة زمنية
const ORDERS_PAGE = 50;

function monthOf(value) {
  return String(value || '').slice(0, 7);
}

function sum(rows, key) {
  return rows.reduce((total, row) => total + (Number(row[key]) || 0), 0);
}

function createStoreAnalyticsService({ store, storeCustomers, logs }) {
  let cache = { key: null, at: 0, data: null };

  async function fetchOrders(days, maxPages = 12) {
    const orders = [];
    let offset = 0;
    let total = 0;
    for (let page = 0; page < maxPages; page += 1) {
      const result = await store.listOrders({ days, limit: ORDERS_PAGE, offset });
      const batch = Array.isArray(result.orders) ? result.orders : [];
      orders.push(...batch);
      total = Number(result.total) || orders.length;
      if (!result.hasMore || batch.length === 0) break;
      offset = Number(result.nextOffset) || offset + batch.length;
    }
    return { orders, total };
  }

  function normalizeProducts(data) {
    const rows = data?.products || data?.items || data?.rows || [];
    return rows.map((row) => ({
      name: row.name || row.product_name || row.title || '—',
      quantity: Number(row.quantity_sold ?? row.quantity ?? row.qty ?? row.units ?? row.sold ?? 0),
      revenue: Number(row.sales_total ?? row.revenue ?? row.amount ?? row.total ?? 0)
    })).filter((row) => row.quantity || row.revenue);
  }

  async function overview({ days = 90, force = false } = {}) {
    const window = Math.min(MAX_WINDOW_DAYS, Math.max(1, Number(days) || MAX_WINDOW_DAYS));
    const key = String(window);
    if (!force && cache.key === key && Date.now() - cache.at < CACHE_TTL_MS) return cache.data;

    const [sales, ordersResult, products, lowStock, customers] = await Promise.all([
      store.salesSummary({ days: window }).catch((error) => ({ error: error.message })),
      fetchOrders(window).catch((error) => ({ orders: [], total: 0, error: error.message })),
      store.productsSales({ days: window, limit: 10 }).catch(() => null),
      store.lowStock({ threshold: 5, limit: 10 }).catch(() => null),
      storeCustomers?.summary?.().catch(() => null) || null
    ]);

    if (sales?.error) throw new Error(`تعذر جلب ملخص المبيعات: ${sales.error}`);

    const daily = (Array.isArray(sales?.daily) ? sales.daily : []).map((row) => ({
      day: String(row.day || '').slice(0, 10),
      orders: Number(row.orders) || 0,
      revenue: Number(row.revenue) || 0
    }));
    const byDay = (count) => daily.slice(-count);
    const totalsOf = (rows) => {
      const orders = sum(rows, 'orders');
      const revenue = sum(rows, 'revenue');
      return { orders, revenue, avgOrder: orders ? Math.round(revenue / orders) : 0 };
    };

    const monthly = new Map();
    for (const row of daily) {
      const key2 = monthOf(row.day);
      if (!key2) continue;
      const current = monthly.get(key2) || { month: key2, orders: 0, revenue: 0 };
      current.orders += row.orders;
      current.revenue += row.revenue;
      monthly.set(key2, current);
    }
    const months = [...monthly.values()].sort((a, b) => a.month.localeCompare(b.month))
      .map((row) => ({ ...row, avgOrder: row.orders ? Math.round(row.revenue / row.orders) : 0 }));

    const last30 = totalsOf(byDay(30));
    const prev30 = totalsOf(daily.slice(-60, -30));
    const growth = prev30.revenue ? Math.round(((last30.revenue - prev30.revenue) / prev30.revenue) * 1000) / 10 : null;

    const statuses = {};
    for (const order of ordersResult.orders || []) {
      const status = String(order.status || 'unknown');
      statuses[status] = (statuses[status] || 0) + 1;
    }

    const data = {
      windowDays: window,
      currency: sales?.currency || 'YER',
      today: totalsOf(daily.slice(-1)),
      last7: totalsOf(byDay(7)),
      last30,
      previous30: prev30,
      growthPercent: growth,
      window: totalsOf(daily),
      averageOrder: last30.avgOrder,
      bestDay: daily.slice().sort((a, b) => b.revenue - a.revenue)[0] || null,
      daily: daily.slice(-30),
      months,
      ordersInWindow: ordersResult.total || (ordersResult.orders || []).length,
      statuses,
      topProducts: normalizeProducts(products).slice(0, 10),
      lowStock: (lowStock?.items || []).slice(0, 10).map((item) => ({ name: item.name || item.title || '—', stock: item.stock ?? item.quantity ?? null })),
      customers: customers ? {
        total: customers.storeTotal ?? customers.customers ?? 0,
        registered: customers.registered ?? 0,
        guests: customers.guests ?? 0,
        orders: customers.orders ?? 0,
        revenue: customers.revenue ?? 0
      } : null,
      limitations: [`نافذة الجسر الحالية ${MAX_WINDOW_DAYS} يومًا كحد أقصى؛ الأشهر الأقدم تحتاج إجراء جسر إضافيًا.`],
      generatedAt: new Date().toISOString()
    };
    cache = { key, at: Date.now(), data };
    logs?.info?.('store', 'إحصاءات المتجر جاهزة', { window, months: months.length });
    return data;
  }

  function invalidate() { cache = { key: null, at: 0, data: null }; }

  return { overview, invalidate, MAX_WINDOW_DAYS };
}

module.exports = { createStoreAnalyticsService, MAX_WINDOW_DAYS };
