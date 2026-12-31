'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCapabilitiesService } = require('../src/backend/services/capabilities');
const { createInMemoryMcpClient } = require('../src/mcp/client');
const { createRateLimiter } = require('../src/mcp/server');
const { createMcpHttpServer } = require('../src/mcp/http-transport');
const { createMcpServer } = require('../src/mcp/server');

function parse(result) { return JSON.parse(result.content[0].text); }

function makeStore() {
  return {
    async salesSummary(params) {
      return {
        days: params.days || 7,
        from: null,
        to: null,
        source: 'جسر المتجر',
        daily: [{ date: '2026-12-31', revenue: 500, orders: 4 }],
        totals: { revenue: 500, orders: 4 }
      };
    },
    async lowStock(params) {
      return { items: [{ id: 7, name: 'عسل سدر', stock: 3 }], total: 1, threshold: params.threshold ?? 5, source: 'جسر المتجر', coverage: 'كامل' };
    }
  };
}

function makeCapabilities(store) {
  return createCapabilitiesService({
    db: {},
    key: Buffer.alloc(32),
    logs: { info() {}, warn() {}, error() {} },
    events: { emit() {} },
    store,
    messaging: {},
    channels: {}
  });
}

test('Phase3: finance.profit_summary is read-only and honestly reports no cost data', async (t) => {
  const capabilities = makeCapabilities(makeStore());
  const descriptor = capabilities.describe('finance.profit_summary');
  assert.equal(descriptor.risk, 'low');
  assert.equal(descriptor.approval, false);
  assert.equal(descriptor.scope, 'desktop');

  const mcp = await createInMemoryMcpClient({ capabilities, logs: { info() {}, warn() {}, error() {} } });
  t.after(() => mcp.close());
  const result = await mcp.callTool('finance_profit_summary', { days: 7 });
  assert.notEqual(result.isError, true);
  const body = parse(result);
  assert.equal(body.capability, 'finance.profit_summary');
  assert.equal(body.result.profit, null);
  assert.equal(body.result.profitComputable, false);
  assert.match(body.result.limitation, /لا توجد حقول تكلفة/);
  assert.equal(body.result.totals.revenue, 500);
});

test('Phase3: inventory_check alias resolves to store.products.low_stock', async (t) => {
  const capabilities = makeCapabilities(makeStore());
  const mcp = await createInMemoryMcpClient({ capabilities, logs: { info() {}, warn() {}, error() {} } });
  t.after(() => mcp.close());
  const { tools } = await mcp.listTools();
  const alias = tools.find((tool) => tool.name === 'inventory_check');
  assert.ok(alias, 'inventory_check must be listed');
  const result = await mcp.callTool('inventory_check', { threshold: 5, limit: 10 });
  const body = parse(result);
  assert.equal(body.ok, true);
  assert.equal(body.capability, 'store.products.low_stock');
  assert.equal(body.result.items[0].name, 'عسل سدر');
});

test('Phase3: per-tool rate limit rejects excess calls with a clear code', async (t) => {
  const capabilities = makeCapabilities(makeStore());
  const mcp = await createInMemoryMcpClient({
    capabilities,
    logs: { info() {}, warn() {}, error() {} },
    rateLimit: { windowMs: 60000, maxCalls: 2 }
  });
  t.after(() => mcp.close());
  const first = parse(await mcp.callTool('inventory_check', { threshold: 5 }));
  const second = parse(await mcp.callTool('store_products_low_stock', { threshold: 5 }));
  const third = await mcp.callTool('inventory_check', { threshold: 5 });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true, 'alias shares the canonical budget');
  assert.equal(third.isError, true);
  assert.equal(parse(third).code, 'RATE_LIMITED');
  // A different tool still has its own budget.
  const other = parse(await mcp.callTool('finance_profit_summary', { days: 3 }));
  assert.equal(other.ok, true);
});

test('Phase3: rate limiter window resets after expiry', () => {
  const limiter = createRateLimiter({ windowMs: 1000, maxCalls: 1 });
  assert.equal(limiter.tryAcquire('store.products.low_stock', 1000), true);
  assert.equal(limiter.tryAcquire('store.products.low_stock', 1500), false);
  assert.equal(limiter.tryAcquire('store.products.low_stock', 2000), true);
});

test('Phase3: resources list and read go through existing read-only capabilities', async (t) => {
  const capabilities = makeCapabilities(makeStore());
  const mcp = await createInMemoryMcpClient({ capabilities, logs: { info() {}, warn() {}, error() {} } });
  t.after(() => mcp.close());
  const { resources } = await mcp.listResources();
  assert.deepEqual(
    resources.map((r) => r.uri).sort(),
    ['alalamia://inventory/low-stock', 'alalamia://operations/daily-report', 'alalamia://store/sales-summary', 'alalamia://system/health']
  );
  const read = await mcp.readResource('alalamia://inventory/low-stock');
  assert.equal(read.contents[0].uri, 'alalamia://inventory/low-stock');
  assert.match(read.contents[0].text, /عسل سدر/);
  await assert.rejects(() => mcp.readResource('alalamia://unknown'), /غير موجود|not found|RESOURCE_NOT_FOUND/i);
});

test('Phase3: five prompt templates are listed and rendered without execution', async (t) => {
  const capabilities = makeCapabilities(makeStore());
  const mcp = await createInMemoryMcpClient({ capabilities, logs: { info() {}, warn() {}, error() {} } });
  t.after(() => mcp.close());
  const { prompts } = await mcp.listPrompts();
  assert.deepEqual(
    prompts.map((p) => p.name).sort(),
    ['campaign_draft_prep', 'customer_analysis', 'inventory_analysis', 'management_report', 'sales_analysis']
  );
  const sales = await mcp.getPrompt('sales_analysis', { days: '14' });
  assert.match(sales.messages[0].content.text, /14/);
  assert.match(sales.messages[0].content.text, /store_sales_summary/);
  const campaign = await mcp.getPrompt('campaign_draft_prep', {});
  assert.match(campaign.messages[0].content.text, /ممنوع الإرسال/);
  await assert.rejects(() => mcp.getPrompt('missing_prompt', {}));
});

test('Phase3: HTTP transport refuses non-loopback hosts and serves /mcp on localhost', async (t) => {
  const capabilities = makeCapabilities(makeStore());
  await assert.rejects(
    () => createMcpHttpServer({
      createBundle: () => createMcpServer({ capabilities, logs: { info() {}, warn() {}, error() {} } }),
      host: '0.0.0.0',
      port: 0
    }),
    /127\.0\.0\.1/
  );

  const httpBundle = await createMcpHttpServer({
    createBundle: () => createMcpServer({ capabilities, logs: { info() {}, warn() {}, error() {} } }),
    host: '127.0.0.1',
    port: 0,
    logs: { info() {}, warn() {}, error() {} }
  });
  t.after(() => httpBundle.close());
  assert.equal(httpBundle.host, '127.0.0.1');
  assert.ok(httpBundle.port > 0);

  const notFound = await fetch(`http://127.0.0.1:${httpBundle.port}/other`);
  assert.equal(notFound.status, 404);

  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const client = new Client({ name: 'phase3-test', version: '0.1.0' }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(httpBundle.url));
  await client.connect(transport);
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.ok(tools.some((tool) => tool.name === 'inventory_check'));
  const result = await client.callTool({ name: 'inventory_check', arguments: { threshold: 5 } });
  assert.notEqual(result.isError, true);
});
