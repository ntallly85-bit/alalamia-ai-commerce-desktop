'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPurchaseSegmentsService, normalizeInsight, matches, builtInConditions } = require('../src/backend/services/purchase-segments');

function fakeDb() {
  const rows = new Map();
  return {
    run(sql, params) { if (/INSERT INTO store_customer_insights/i.test(sql)) rows.set(Number(params[0]), { customer_id: Number(params[0]), name: params[1], phone: params[2], orders_count: params[3], total_spent: params[4], last_order_at: params[5], first_order_at: params[6], avg_order_value: params[7], product_ids: params[8], product_names: params[9], abandoned_cart_count: params[10], last_cart_at: params[11], source: params[12], refreshed_at: params[13] }); },
    all() { return [...rows.values()]; },
    get() { return { at: '2026-01-01T00:00:00.000Z' }; },
    size() { return rows.size; }
  };
}

const sample = [
  { customer_id: 1, name: 'VIP', phone: '0501234567', orders_count: 3, total_spent: 300, last_order_at: new Date().toISOString(), product_ids: [10], abandoned_cart_count: 0 },
  { customer_id: 2, name: 'Repeat cart', phone: '0507654321', orders_count: 2, total_spent: 120, last_order_at: new Date().toISOString(), product_ids: [10, 20], abandoned_cart_count: 1 },
  { customer_id: 3, name: 'One time', phone: '0551111111', orders_count: 1, total_spent: 20, last_order_at: '2020-01-01T00:00:00.000Z', product_ids: [20], abandoned_cart_count: 0 }
];

test('normalization and built-in segment conditions', () => {
  const row = normalizeInsight(sample[0]);
  assert.equal(row.customerId, 1);
  assert.equal(row.ordersCount, 3);
  assert.equal(matches(row, builtInConditions('repeat')), true);
  assert.equal(matches(row, builtInConditions('product_buyers', { productId: 10 })), true);
  assert.equal(matches(normalizeInsight(sample[2]), builtInConditions('one_time')), true);
  assert.equal(matches(normalizeInsight(sample[1]), builtInConditions('cart_abandoners')), true);
});

test('custom AND and OR rules', () => {
  const row = normalizeInsight(sample[1]);
  assert.equal(matches(row, { logic: 'AND', rules: [{ field: 'ordersCount', operator: 'gte', value: 2 }, { field: 'productIds', operator: 'contains', value: 20 }] }), true);
  assert.equal(matches(row, { logic: 'OR', rules: [{ field: 'totalSpent', operator: 'gt', value: 999 }, { field: 'productIds', operator: 'contains', value: 20 }] }), true);
});

test('refresh upserts by customer and preview masks phone', async () => {
  const db = fakeDb();
  let calls = 0;
  const service = createPurchaseSegmentsService({ db, store: { customerInsights: async () => { calls += 1; return { customers: sample, source: 'fixture:test-mode' }; } } });
  await service.refresh();
  await service.refresh();
  assert.equal(calls, 2);
  assert.equal(db.size(), 3);
  const result = service.preview({ segment: 'repeat', limit: 10 });
  assert.equal(result.safePreview, true);
  assert.equal(result.total, 2);
  assert.match(result.items[0].phone, /^\d{3}\*{4}\d{2}$/);
});
