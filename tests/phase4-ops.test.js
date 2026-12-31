'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../src/backend/config');
const { createMarketingAutomationService } = require('../src/backend/services/marketing-automation');
const { createInventoryFinanceService } = require('../src/backend/services/inventory-finance');

test('Phase4 Task1: Termux profile applies only when explicitly selected', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-termux-'));
  try {
    delete process.env.ALALAMIA_PROFILE;
    const plain = loadConfig({ dataDir });
    assert.notEqual(plain.profile, 'termux');
    assert.ok(plain.maintenance.taskPollMs < 15000 || plain.maintenance.taskPollMs === 5000);

    process.env.ALALAMIA_PROFILE = 'termux';
    const termux = loadConfig({ dataDir });
    assert.equal(termux.profile, 'termux');
    assert.equal(termux.headless, true);
    assert.equal(termux.electron, false);
    assert.equal(termux.maintenance.taskPollMs, 15000);
    assert.equal(termux.resourceGuards.cappedFlushes, true);
    assert.equal(termux.resourceGuards.externalAiProviders, false);
    assert.equal(termux.notifications.fcm.mode, 'dry_run');
    assert.equal(termux.notifications.fcm.allowLive, false);
  } finally {
    delete process.env.ALALAMIA_PROFILE;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Phase4 Task3: abandoned-cart and win-back flows create dry-run drafts only', async () => {
  const calls = [];
  const service = createMarketingAutomationService({
    db: { all: () => [] },
    audience: {
      async build(input) {
        calls.push(['audience', input.mode]);
        return { summary: { matchingTotal: 3, pageCount: 10 }, items: [] };
      }
    },
    marketingPreflight: {
      async build(input) {
        calls.push(['preflight', input.channel]);
        return { id: 9, readiness: { ready: true, blockers: [] } };
      }
    },
    marketingTasks: {
      async create(input) {
        calls.push(['task', input.mode, input.serviceType]);
        return { id: 77, status: 'dry_run' };
      }
    },
    storeAnalytics: null,
    logs: { info() {}, warn() {}, error() {} }
  });

  const cart = await service.abandonedCartReminder({ body: 'سلتك بانتظارك', channel: 'whatsapp' });
  assert.equal(cart.mode, 'dry_run');
  assert.equal(cart.sendAttempted, false);
  assert.equal(cart.approved, false);
  assert.equal(cart.taskId, 77);

  const winback = await service.winBackCampaign({ body: 'رجعنا لك بعرض' });
  assert.equal(winback.sendAttempted, false);
  assert.deepEqual(calls.filter((c) => c[0] === 'audience').map((c) => c[1]), ['cart_abandoners', 'inactive']);
  assert.ok(calls.filter((c) => c[0] === 'task').every((c) => c[1] === 'dry_run'));
});

test('Phase4 Task3: monthly report is local-only with peak hours and cart conversion', async () => {
  const service = createMarketingAutomationService({
    db: {
      all(sql) {
        if (sql.includes('FROM conversations')) {
          return [
            { createdAt: '2026-12-30T10:15:00' },
            { createdAt: '2026-12-30T10:45:00' },
            { createdAt: '2026-12-30T21:05:00' }
          ];
        }
        return [
          { status: 'draft', n: 4 },
          { status: 'paid', n: 2 }
        ];
      }
    },
    audience: null,
    marketingPreflight: null,
    marketingTasks: null,
    storeAnalytics: {
      async overview() {
        return { orders: { total: 12 }, revenue: { total: 900 }, limitations: ['نافذة 90 يومًا'] };
      }
    },
    logs: { info() {}, warn() {}, error() {} }
  });

  const report = await service.monthlyReport({ days: 30 });
  assert.equal(report.localOnly, true);
  assert.equal(report.externalAiUsed, false);
  assert.equal(report.conversations, 3);
  assert.equal(report.peakHours[0].hour, 10);
  assert.equal(report.cartConversion.drafts, 6);
  assert.equal(report.cartConversion.confirmed, 2);
  assert.equal(report.sales.orders, 12);
});

test('Phase4 Task4: inventory/finance reporting is read-only and honest about missing costs', async () => {
  const service = createInventoryFinanceService({
    store: {
      async lowStock() {
        return {
          items: [
            { id: 1, name: 'عسل سدر', stock: 2 },
            { id: 2, name: 'تمور', stock: 1, cost_price: 40 }
          ],
          total: 2,
          threshold: 5,
          source: 'جسر المتجر',
          coverage: 'كامل'
        };
      },
      async salesSummary(params) {
        return { days: params.days, daily: [{ date: '2026-12-31', revenue: 300 }], totals: { revenue: 300 } };
      }
    }
  });

  const alerts = await service.lowStockAlerts({ threshold: 5 });
  assert.equal(alerts.priceChangesApplied, false);
  assert.equal(alerts.items[0].costPrice, null);
  assert.equal(alerts.items[1].costPrice, 40);

  const coverage = await service.costCoverage({});
  assert.equal(coverage.sampled, 2);
  assert.equal(coverage.withCost, 1);
  assert.match(coverage.limitation, /جزئية/);

  const profit = await service.profitSummary({ days: 7 });
  assert.equal(profit.profit, null);
  assert.equal(profit.profitComputable, false);
  assert.equal(profit.totals.revenue, 300);
});
