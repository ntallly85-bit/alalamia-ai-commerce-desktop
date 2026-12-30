'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createStoreCustomersService } = require('../src/backend/services/store-customers');

function recipient(index, overrides = {}) {
  return {
    customer_key: `guest:+96770000${String(index).padStart(4, '0')}`,
    name: `عميل ${index}`,
    phone: `+96770000${String(index).padStart(4, '0')}`,
    is_guest: true,
    orders_count: 1,
    total_spent: 5000,
    avg_order_value: 5000,
    last_order_at: `2026-12-${String((index % 28) + 1).padStart(2, '0')} 10:00:00`,
    product_names: ['خلطة سهيل'],
    source: 'store_guest_order',
    ...overrides
  };
}

function fakeBridge(rows, { fail = false } = {}) {
  const calls = [];
  return {
    calls,
    async request(action, payload) {
      calls.push({ action, payload });
      if (fail) throw new Error('bridge down');
      assert.equal(action, 'crm.audience.query');
      const pageSize = payload.pageSize;
      const start = (payload.page - 1) * pageSize;
      return {
        data: {
          recipients: rows.slice(start, start + pageSize),
          pagination: { page: payload.page, pageSize, total: rows.length },
          summary: { total_matching: rows.length, registered: rows.filter((row) => !row.is_guest).length }
        }
      };
    }
  };
}

test('يجلب كل الصفحات ويوحّد شكل العميل', async () => {
  const rows = Array.from({ length: 250 }, (_, index) => recipient(index, { is_guest: index % 5 !== 0 }));
  const bridge = fakeBridge(rows);
  const service = createStoreCustomersService({ bridge });
  const result = await service.list({ pageSize: 10 });
  assert.equal(bridge.calls.length, 2, 'صفحتان: 200 + 50');
  assert.equal(result.total, 250);
  assert.equal(result.items.length, 10);
  const first = result.items[0];
  for (const key of ['key', 'name', 'phone', 'isGuest', 'orders', 'totalSpent', 'avgOrder', 'lastOrderAt']) {
    assert.ok(key in first, `الحقل ${key} موجود`);
  }
  assert.equal(first.orders, 1);
  assert.equal(first.totalSpent, 5000);
});

test('يرتّب بأحدث طلب ويقسّم الصفحات', async () => {
  const rows = [recipient(1, { last_order_at: '2026-11-01 09:00:00' }), recipient(2, { last_order_at: '2026-12-30 16:00:00' }), recipient(3, { last_order_at: '2026-12-05 12:00:00' })];
  const service = createStoreCustomersService({ bridge: fakeBridge(rows) });
  const page1 = await service.list({ pageSize: 2 });
  assert.equal(page1.items[0].lastOrderAt, '2026-12-30 16:00:00');
  assert.equal(page1.items[1].lastOrderAt, '2026-12-05 12:00:00');
  const page2 = await service.list({ page: 2, pageSize: 2 });
  assert.equal(page2.items.length, 1);
  assert.equal(page2.items[0].lastOrderAt, '2026-11-01 09:00:00');
});

test('البحث بالاسم أو بأرقام الهاتف والتصفية على المسجلين', async () => {
  const rows = [
    recipient(1, { name: 'محمد الأنسي', phone: '+967711111111', is_guest: false }),
    recipient(2, { name: 'سالم', phone: '+967733333333', is_guest: true })
  ];
  const service = createStoreCustomersService({ bridge: fakeBridge(rows) });
  const byName = await service.list({ search: 'الأنسي' });
  assert.equal(byName.total, 1);
  assert.equal(byName.items[0].name, 'محمد الأنسي');
  const byPhone = await service.list({ search: '7333' });
  assert.equal(byPhone.total, 1);
  assert.equal(byPhone.items[0].phone, '+967733333333');
  const registered = await service.list({ registeredOnly: true });
  assert.equal(registered.total, 1);
  assert.equal(registered.items[0].isGuest, false);
});

test('الملخص يجمع الطلبات والإيراد ويميّز المسجّل من الزائر', async () => {
  const rows = [
    recipient(1, { is_guest: false, orders_count: 3, total_spent: 21000 }),
    recipient(2, { is_guest: true, orders_count: 2, total_spent: 13500 })
  ];
  const service = createStoreCustomersService({ bridge: fakeBridge(rows) });
  const summary = await service.summary();
  assert.equal(summary.customers, 2);
  assert.equal(summary.registered, 1);
  assert.equal(summary.guests, 1);
  assert.equal(summary.orders, 5);
  assert.equal(summary.revenue, 34500);
  assert.equal(summary.storeTotal, 2);
});

test('الكاش يمنع تكرار الطلبات ويُبطَل عند التحديث القسري', async () => {
  const bridge = fakeBridge([recipient(1)]);
  const service = createStoreCustomersService({ bridge });
  await service.list();
  await service.list();
  assert.equal(bridge.calls.length, 1, 'الطلب الثاني من الكاش');
  await service.list({ force: true });
  assert.equal(bridge.calls.length, 2, 'التحديث القسري يعيد الجلب');
  service.invalidate();
  await service.list();
  assert.equal(bridge.calls.length, 3, 'الإبطال يعيد الجلب');
});

test('فشل الجسر يعطي خطأ 502 واضحًا بالعربية', async () => {
  const service = createStoreCustomersService({ bridge: fakeBridge([], { fail: true }), logs: { warn() {} } });
  await assert.rejects(() => service.list(), (error) => {
    assert.equal(error.status, 502);
    assert.match(error.message, /تعذر جلب عملاء المتجر/);
    return true;
  });
});
