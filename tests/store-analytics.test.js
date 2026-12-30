'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createStoreAnalyticsService } = require('../src/backend/services/store-analytics');

function dailyRows(days) {
  const rows = [];
  for (let index = days; index >= 1; index -= 1) {
    const date = new Date(Date.UTC(2026, 11, 30) - index * 86400000).toISOString().slice(0, 10);
    rows.push({ day: date, orders: index % 3 === 0 ? 2 : 1, revenue: index % 3 === 0 ? 20000 : 10000 });
  }
  return rows;
}

function fakeStore() {
  const calls = [];
  return {
    calls,
    async salesSummary({ days }) {
      calls.push(['salesSummary', days]);
      const rows = dailyRows(days);
      return { days, currency: 'YER', daily: rows, totals: { orders: rows.reduce((n, r) => n + r.orders, 0), revenue: rows.reduce((n, r) => n + r.revenue, 0) } };
    },
    async listOrders({ days, limit, offset }) {
      calls.push(['listOrders', days, limit, offset]);
      const all = [{ id: 3, status: 'completed', amount: 9000 }, { id: 2, status: 'pending', amount: 5000 }, { id: 1, status: 'completed', amount: 4000 }];
      const slice = all.slice(offset, offset + limit);
      return { orders: slice, total: all.length, nextOffset: offset + slice.length, hasMore: offset + slice.length < all.length };
    },
    async productsSales() { return { products: [{ name: 'خلطة سهيل', quantity_sold: 7, sales_total: 45000 }, { name: 'شوكو رويال', quantity_sold: 3, sales_total: 12000 }] }; },
    async lowStock() { return { items: [{ name: 'عسل سدر', stock: 2 }] }; }
  };
}

const storeCustomers = { async summary() { return { storeTotal: 125, registered: 64, guests: 61, orders: 119, revenue: 1324000 }; } };

test('يحسب اليوم و7 و30 يومًا والنمو والمتوسط', async () => {
  const service = createStoreAnalyticsService({ store: fakeStore(), storeCustomers, logs: { info() {} } });
  const data = await service.overview({ days: 60 });
  assert.equal(data.windowDays, 60);
  assert.equal(data.currency, 'YER');
  assert.equal(data.today.orders, 1);
  assert.ok(data.last7.orders >= 7);
  assert.ok(data.last30.orders >= 30);
  assert.equal(data.averageOrder, Math.round(data.last30.revenue / data.last30.orders));
  assert.equal(typeof data.growthPercent, 'number');
  assert.ok(data.bestDay.day);
});

test('يجمع المبيعات شهريًا ويحدّ النافذة بسقف الجسر', async () => {
  const service = createStoreAnalyticsService({ store: fakeStore(), storeCustomers });
  const data = await service.overview({ days: 365 });
  assert.equal(data.windowDays, 90, 'السقف 90 يومًا');
  assert.ok(data.months.length >= 3, 'ثلاثة أشهر على الأقل');
  const total = data.months.reduce((sum, month) => sum + month.revenue, 0);
  assert.equal(total, data.window.revenue, 'مجموع الأشهر يساوي مجموع النافذة');
  for (const month of data.months) assert.match(month.month, /^\d{4}-\d{2}$/);
});

test('يجمع حالات الطلبات وأفضل المنتجات والنواقص والعملاء', async () => {
  const store = fakeStore();
  const service = createStoreAnalyticsService({ store, storeCustomers });
  const data = await service.overview({ days: 30 });
  assert.equal(data.statuses.completed, 2);
  assert.equal(data.statuses.pending, 1);
  assert.equal(data.ordersInWindow, 3);
  assert.equal(data.topProducts[0].name, 'خلطة سهيل');
  assert.equal(data.topProducts[0].quantity, 7, 'يقرأ quantity_sold');
  assert.equal(data.topProducts[0].revenue, 45000, 'يقرأ sales_total');
  assert.equal(data.lowStock[0].stock, 2);
  assert.equal(data.customers.total, 125);
  assert.equal(data.customers.registered, 64);
  assert.ok(store.calls.some((call) => call[0] === 'listOrders'));
});

test('الكاش يمنع التكرار والتحديث القسري يعيد الحساب', async () => {
  const store = fakeStore();
  const service = createStoreAnalyticsService({ store, storeCustomers });
  await service.overview({ days: 30 });
  const callsAfterFirst = store.calls.length;
  await service.overview({ days: 30 });
  assert.equal(store.calls.length, callsAfterFirst, 'لا طلبات إضافية من الكاش');
  await service.overview({ days: 30, force: true });
  assert.ok(store.calls.length > callsAfterFirst, 'التحديث القسري يعيد الجلب');
});
