'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { summarizeSales, compareSalesPeriods } = require('../src/backend/services/sales-analytics');
const { createStoreService } = require('../src/backend/services/store');

test('sales analytics calculates AOV and preserves period/source provenance', () => {
  const result = summarizeSales({
    days: 7,
    daily: [{ day: '2026-12-01', orders: 2, revenue: 100 }],
    totals: { orders: 2, revenue: 100 },
    currency: 'SAR',
    source: 'Laravel orders'
  }, { from: '2026-12-01', to: '2026-12-07' });
  assert.equal(result.aov, 50);
  assert.deepEqual(result.period, { from: '2026-12-01', to: '2026-12-07', days: 7 });
  assert.equal(result.source, 'Laravel orders');
  assert.equal(result.dataQuality.complete, true);
});

test('sales analytics compares two explicit periods and does not invent percentage for zero baseline', () => {
  const result = compareSalesPeriods(
    { totals: { orders: 4, revenue: 200 }, currency: 'SAR', source: 'Laravel orders' },
    { totals: { orders: 0, revenue: 0 }, currency: 'SAR', source: 'Laravel orders' },
    { current: { from: '2026-12-08', to: '2026-12-14' }, previous: { from: '2026-12-01', to: '2026-12-07' } }
  );
  assert.equal(result.comparison.orders.delta, 4);
  assert.equal(result.comparison.revenue.delta, 200);
  assert.equal(result.comparison.revenue.percentage, null);
  assert.equal(result.comparison.aov.current, 50);
  assert.equal(result.comparison.aov.previous, null);
  assert.equal(result.dataQuality.comparable, true);
});

test('sales analytics returns null metrics for missing revenue and flags incomplete data', () => {
  const result = summarizeSales({ totals: { orders: 3, revenue: null }, currency: 'SAR' });
  assert.equal(result.revenue, null);
  assert.equal(result.aov, null);
  assert.equal(result.dataQuality.complete, false);
});

test('sales analytics refuses cross-currency comparison instead of fabricating a delta', () => {
  const result = compareSalesPeriods(
    { totals: { orders: 2, revenue: 100 }, currency: 'SAR', source: 'Laravel orders' },
    { totals: { orders: 2, revenue: 80 }, currency: 'USD', source: 'Laravel orders' }
  );
  assert.equal(result.comparison.orders.current, 2);
  assert.equal(result.comparison.revenue.delta, null);
  assert.equal(result.dataQuality.comparable, false);
});

test('store comparison reads both explicit periods from Laravel Bridge', async () => {
  const calls = [];
  const store = createStoreService({
    bridge: { salesSummary: async (params) => { calls.push(params); return { data: { totals: params.from === '2026-12-08' ? { orders: 2, revenue: 100 } : { orders: 1, revenue: 40 }, currency: 'SAR', source: 'Laravel orders' } }; } },
    admin: { getConnectionSettings: () => ({}), getStoreSecret: () => null },
    db: {}, logs: {}
  });
  const result = await store.compareSalesPeriods({
    current: { from: '2026-12-08', to: '2026-12-14' },
    previous: { from: '2026-12-01', to: '2026-12-07' }
  });
  assert.deepEqual(calls, [
    { from: '2026-12-08', to: '2026-12-14' },
    { from: '2026-12-01', to: '2026-12-07' }
  ]);
  assert.equal(result.comparison.aov.current, 50);
  assert.equal(result.source.current, 'Laravel orders');
});
