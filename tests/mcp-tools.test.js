'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCapabilitiesService } = require('../src/backend/services/capabilities');
const { createInMemoryMcpClient } = require('../src/mcp/client');

const logs = { info() {}, warn() {}, error() {} };

async function setup(t) {
  const db = {
    get: () => null,
    all: (sql) => sql.includes('android_devices')
      ? [{
        id: 1,
        device_uuid: 'uuid-1',
        device_name: 'Pixel',
        status: 'active',
        approval_status: 'approved',
        last_seen_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      }]
      : [],
    run: () => {}
  };
  const store = {
    searchProducts: async ({ query, limit }) => ({ total: 1, products: [{ id: 12, name: 'عسل سدر', price: 60, stock: 4 }], query, limit, source: 'bridge' }),
    getProduct: async (id) => ({ product: { id, name: 'عسل سدر', price: 60, stock: 4 } }),
    lowStock: async () => ({ items: [{ id: 12, name: 'عسل سدر', stock: 2 }], source: 'bridge', coverage: 'all' }),
    listOrders: async ({ days }) => ({ total: 1, orders: [{ id: 7, status: 'processing' }], days, source: 'bridge' }),
    getOrderStatus: async ({ orderId }) => ({ order: { id: orderId, status: 'completed' } }),
    salesSummary: async ({ days }) => ({ daily: [], totals: { orders: 1, revenue: 60 }, days, currency: 'SAR', source: 'bridge' }),
    productsSales: async ({ days, limit }) => ({ period: { days }, currency: 'YER', products: [{ product_id: 12, name: 'عسل سدر', quantity_sold: 9, sales_total: 540, currency: 'YER' }], total: 1, days, limit, source: 'bridge' })
  };
  const messaging = {
    listCustomers: ({ q }) => ({ total: 1, items: [{ id: 5, name: 'أحمد', phone: '0500000000' }], q, source: 'db' }),
    getCustomer: (id) => ({ id, name: 'أحمد', phone: '0500000000', conversations: [] })
  };
  const scheduler = {
    list: () => [
      // Keep the active task out of the overdue branch regardless of the runner's current date.
      { id: 3, name: 'تقرير يومي', status: 'active', nextRunAt: '2099-12-18T09:00:00.000Z' },
      { id: 4, name: 'تذكير السلات', status: 'failed', lastError: 'bridge timeout' }
    ],
    get: (id) => ({ id, name: 'تقرير يومي', status: 'failed', lastError: 'bridge timeout' }),
    history: () => ({ items: [{ id: 1, status: 'failed', error: 'bridge timeout' }] })
  };
  const audience = {
    build: async () => ({
      summary: { total: 12, matchingTotal: 12, pageCount: 12, registered: 10, guests: 2, excluded: 1, dataStatus: 'ok' },
      pagination: {},
      source: 'laravel',
      provenance: {},
      items: []
    }),
    listSegments: () => [{ id: 'vip', name: 'VIP' }],
    listGroups: () => [{ id: 1, name: 'عملاء العسل', kind: 'static', members: [] }]
  };
  const marketingTasks = {
    list: () => [{ id: 9, serviceType: 'campaign', channel: 'whatsapp', status: 'awaiting_approval' }],
    get: (id) => ({ id, serviceType: 'campaign', channel: 'whatsapp', status: 'awaiting_approval', recipients: [{ id: 1, phone: '0501234567', status: 'pending' }] })
  };
  const templates = {
    list: () => [{ id: 2, name: 'قالب ترحيب', channel: 'whatsapp', status: 'active', body: 'مرحبًا' }]
  };
  const purchaseSegments = {
    refresh: async () => ({ count: 12, source: 'laravel' }),
    preview: () => ({ safePreview: true, total: 3, items: [{ id: 5, name: 'أحمد' }], source: 'local' })
  };
  const reminders = { preview: () => ({ candidates: [{ customerId: 5, name: 'أحمد' }], source: 'laravel', sendAttempted: false }) };
  const eventCalendar = { upcoming: () => [{ id: 1, name: 'اليوم الوطني', date: '2026-09-23' }] };
  const capabilities = createCapabilitiesService({
    db,
    key: Buffer.alloc(32),
    logs,
    events: { emit() {} },
    store,
    messaging,
    channels: {},
    scheduler,
    audience,
    purchaseSegments,
    reminders,
    eventCalendar,
    marketingTasks,
    templates
  });
  const mcp = await createInMemoryMcpClient({ capabilities, logs });
  t.after(() => mcp.close());
  async function call(name, args) {
    const raw = await mcp.callTool(name, args);
    return { raw, body: JSON.parse(raw.content[0].text) };
  }
  return { mcp, call };
}

test('MCP store tools return real store results', async (t) => {
  const { call } = await setup(t);

  const product = await call('store_products_get', { id: 12 });
  assert.equal(product.body.ok, true);
  assert.equal(product.body.result.product.name, 'عسل سدر');

  const lowStock = await call('store_products_low_stock', { threshold: 5 });
  assert.equal(lowStock.body.ok, true);
  assert.equal(lowStock.body.result.items[0].stock, 2);

  const bestSelling = await call('store_products_sales', { days: 7, limit: 5 });
  assert.equal(bestSelling.body.ok, true);
  assert.equal(bestSelling.body.result.total, 1);
  assert.equal(bestSelling.body.result.products[0].name, 'عسل سدر');
  assert.equal(bestSelling.body.result.products[0].quantity_sold, 9);
  assert.equal(bestSelling.body.result.currency, 'YER');

  const order = await call('store_orders_get', { orderId: 7, phone: '0500000000' });
  assert.equal(order.body.ok, true);
  assert.equal(order.body.result.order.status, 'completed');

  const report = await call('composite_low_stock_report', { threshold: 5 });
  assert.equal(report.body.ok, true);
  assert.match(report.body.result.report, /عسل سدر/);
});

test('MCP CRM tools return customer data and safe previews', async (t) => {
  const { call } = await setup(t);

  const customer = await call('crm_customers_get', { id: 5 });
  assert.equal(customer.body.ok, true);
  assert.equal(customer.body.result.customer.name, 'أحمد');

  const segment = await call('crm_customers_segment_preview', { segment: 'vip' });
  assert.equal(segment.body.ok, true);
  assert.equal(segment.body.result.safePreview, true);
  assert.equal(segment.body.result.total, 3);

  const insights = await call('crm_customers_insights', {});
  assert.equal(insights.body.ok, true);
  assert.equal(insights.body.result.count, 12);
});

test('MCP marketing tools preview audiences and reminders without sending', async (t) => {
  const { call } = await setup(t);

  const audience = await call('marketing_audience_preview', { mode: 'product_buyers', productId: 12 });
  assert.equal(audience.body.ok, true);
  assert.equal(audience.body.result.total, 12);
  assert.equal(audience.body.result.sendAttempted, false);

  const reminders = await call('marketing_reminders_candidates', { type: 'product_repurchase' });
  assert.equal(reminders.body.ok, true);
  assert.equal(reminders.body.result.candidates.length, 1);
  assert.equal(reminders.body.result.sendAttempted, false);

  const events = await call('marketing_events_upcoming', {});
  assert.equal(events.body.ok, true);
  assert.equal(events.body.result.items.length, 1);
  assert.equal(events.body.result.sendAttempted, false);
});

test('MCP marketing read tools return campaigns, templates, segments and groups', async (t) => {
  const { call } = await setup(t);

  const campaigns = await call('marketing_campaigns_list', {});
  assert.equal(campaigns.body.ok, true);
  assert.equal(campaigns.body.result.total, 1);
  assert.equal(campaigns.body.result.items[0].serviceType, 'campaign');

  const campaign = await call('marketing_campaigns_get', { id: 9 });
  assert.equal(campaign.body.ok, true);
  assert.equal(campaign.body.result.task.id, 9);
  assert.match(campaign.body.result.task.recipients[0].phone, /•/);

  const templates = await call('marketing_templates_list', {});
  assert.equal(templates.body.ok, true);
  assert.equal(templates.body.result.items[0].name, 'قالب ترحيب');

  const segments = await call('marketing_segments_list', {});
  assert.equal(segments.body.ok, true);
  assert.equal(segments.body.result.items[0].id, 'vip');

  const groups = await call('marketing_groups_list', {});
  assert.equal(groups.body.ok, true);
  assert.equal(groups.body.result.items[0].name, 'عملاء العسل');
});

test('MCP device and task tools read the existing services', async (t) => {
  const { call } = await setup(t);

  const devices = await call('device_status_all', {});
  assert.equal(devices.body.ok, true);
  assert.equal(devices.body.result.devices[0].connected, true);

  const tasks = await call('tasks_list', {});
  assert.equal(tasks.body.ok, true);
  assert.equal(tasks.body.result.total, 2);

  const task = await call('tasks_get', { id: 3 });
  assert.equal(task.body.ok, true);
  assert.equal(task.body.result.task.id, 3);
  assert.equal(task.body.result.runs.length, 1);

  const failed = await call('tasks_failed', {});
  assert.equal(failed.body.ok, true);
  assert.equal(failed.body.result.total, 1);
  assert.equal(failed.body.result.items[0].id, 4);
});

test('MCP refuses approval-gated tools even when called directly', async (t) => {
  const { call } = await setup(t);
  for (const name of ['messaging_send_whatsapp', 'device_send_sms', 'store_products_update', 'store_products_archive', 'marketing_campaign_prepare', 'marketing_reminder_create']) {
    const result = await call(name, {});
    assert.equal(result.raw.isError, true);
    assert.equal(result.body.code, 'UNKNOWN_TOOL');
  }
});
