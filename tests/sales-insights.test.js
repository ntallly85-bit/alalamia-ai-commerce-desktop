'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSalesRecommendations } = require('../src/backend/services/sales-insights');

test('sales recommendation carries source, period, currency and numeric evidence', () => {
  const result = buildSalesRecommendations({
    daily: [{ day: '2026-12-15', orders: 2, revenue: 100 }],
    totals: { orders: 2, revenue: 100 },
    currency: 'SAR',
    source: 'Laravel orders',
    period: { from: '2026-12-15', to: '2026-12-15' }
  });
  assert.equal(result.recommendations.length, 1);
  assert.deepEqual(result.recommendations[0].evidence, {
    orders: 2,
    revenue: 100,
    currency: 'SAR',
    source: 'Laravel orders',
    period: { from: '2026-12-15', to: '2026-12-15' }
  });
  assert.equal(result.blocked.length, 0);
});

test('sales recommendation exposes a factual declining trend with both supporting days', () => {
  const result = buildSalesRecommendations({
    daily: [
      { day: '2026-12-14', orders: 3, revenue: 180 },
      { day: '2026-12-15', orders: 1, revenue: 40 }
    ],
    totals: { orders: 4, revenue: 220 },
    currency: 'SAR',
    source: 'Laravel orders',
    days: 2
  });
  const trend = result.recommendations.find((item) => item.type === 'sales_trend_review');
  assert.ok(trend);
  assert.equal(trend.evidence.previous.revenue, 180);
  assert.equal(trend.evidence.latest.revenue, 40);
});

test('sales recommendation does not invent advice when metrics or source are missing', () => {
  const result = buildSalesRecommendations({
    totals: { orders: 3, revenue: null },
    currency: 'SAR',
    source: null,
    period: { days: 7 }
  });
  assert.deepEqual(result.recommendations, []);
  assert.equal(result.blocked.length, 1);
  assert.equal(result.blocked[0].missing.revenue, true);
  assert.equal(result.blocked[0].missing.source, true);
});
