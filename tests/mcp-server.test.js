'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCapabilitiesService } = require('../src/backend/services/capabilities');
const { createInMemoryMcpClient } = require('../src/mcp/client');

const PRODUCTS = Object.freeze([
  { id: 7, name: 'عسل سدر', price: 120, stock: 3, unit_price_formatted: '120 SAR' }
]);

function parse(result) {
  return JSON.parse(result.content[0].text);
}

async function setup(t) {
  const calls = [];
  const dispatched = [];
  const store = {
    async searchProducts(params) {
      calls.push(params);
      return { total: PRODUCTS.length, products: PRODUCTS };
    }
  };
  const capabilities = createCapabilitiesService({
    db: {},
    key: Buffer.alloc(32),
    logs: { info() {}, warn() {}, error() {} },
    events: { emit() {} },
    store,
    messaging: {},
    channels: {}
  });
  const original = capabilities.dispatch;
  capabilities.dispatch = async (input) => {
    dispatched.push(input.capability);
    return original(input);
  };
  const mcp = await createInMemoryMcpClient({ capabilities, logs: { info() {}, warn() {}, error() {} } });
  t.after(() => mcp.close());
  return { mcp, calls, dispatched, store };
}

test('MCP: tools/list exposes the read-only tool set with JSON Schemas', async (t) => {
  const { mcp } = await setup(t);
  const { tools } = await mcp.listTools();
  assert.deepEqual(tools.map((tool) => tool.name), ['store_products_search', 'store_products_get', 'store_products_low_stock', 'inventory_check', 'store_products_sales', 'store_orders_today', 'store_orders_get', 'store_sales_summary', 'finance_profit_summary', 'composite_low_stock_report', 'crm_customers_search', 'crm_customers_get', 'crm_customers_segment_preview', 'crm_customers_insights', 'marketing_audience_preview', 'marketing_reminders_candidates', 'marketing_events_upcoming', 'marketing_campaigns_list', 'marketing_campaigns_get', 'marketing_templates_list', 'marketing_segments_list', 'marketing_groups_list', 'device_status_all', 'tasks_list', 'tasks_get', 'tasks_failed', 'system_health', 'android_devices_health', 'command_audit_search', 'mcp_usage_analytics', 'operations_daily_report', 'orders_create_draft', 'campaigns_create_draft', 'notifications_fcm_preview', 'messaging_preview']);
  const productTool = tools.find((tool) => tool.name === 'store_products_search');
  assert.equal(productTool.inputSchema.type, 'object');
  assert.deepEqual(productTool.inputSchema.required, ['query']);
  assert.equal(productTool.inputSchema.properties.limit.maximum, 20);
  assert.equal(productTool.inputSchema.additionalProperties, false);
  for (const tool of tools) {
    assert.equal(tool.annotations.readOnlyHint, !['orders_create_draft', 'campaigns_create_draft'].includes(tool.name));
    assert.equal(tool.annotations.destructiveHint, false);
  }
});

test('MCP: tools/call reaches the existing store service and returns its real result', async (t) => {
  const { mcp, calls, dispatched } = await setup(t);
  const result = await mcp.callTool('store_products_search', { query: 'عسل', limit: 2 });
  assert.notEqual(result.isError, true);
  const body = parse(result);
  assert.equal(body.ok, true);
  assert.equal(body.capability, 'store.products.search');
  assert.equal(body.status, 'succeeded');
  assert.deepEqual(body.result.products, PRODUCTS);
  assert.equal(body.result.total, 1);
  assert.equal(body.result.source, 'جسر المتجر');
  assert.deepEqual(calls, [{ query: 'عسل', limit: 2 }]);
  assert.deepEqual(dispatched, ['store.products.search']);
});

test('MCP: invalid input is rejected by the capability validator', async (t) => {
  const { mcp, calls } = await setup(t);
  const invalid = [
    {},
    { query: '' },
    { query: 'عسل', limit: 0 },
    { query: 'عسل', limit: 21 },
    { query: 'x'.repeat(121) }
  ];
  for (const args of invalid) {
    const result = await mcp.callTool('store_products_search', args);
    assert.equal(result.isError, true, `expected rejection for ${JSON.stringify(args)}`);
    assert.equal(parse(result).code, 'VALIDATION_ERROR');
  }
  assert.deepEqual(calls, [], 'no invalid input may reach the store');
});

test('MCP: unregistered tool names are refused without execution', async (t) => {
  const { mcp, calls, dispatched } = await setup(t);
  for (const name of ['store_products_delete', 'device_send_sms', '']) {
    const result = await mcp.callTool(name, { query: 'عسل' });
    assert.equal(result.isError, true);
    assert.equal(parse(result).code, 'UNKNOWN_TOOL');
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(dispatched, []);
});

test('MCP: closing the connection releases it and rejects further calls', async (t) => {
  const { mcp } = await setup(t);
  assert.equal(mcp.isClosed(), false);
  await mcp.close();
  assert.equal(mcp.isClosed(), true);
  await mcp.close();
  await assert.rejects(() => mcp.callTool('store_products_search', { query: 'عسل' }));
});
