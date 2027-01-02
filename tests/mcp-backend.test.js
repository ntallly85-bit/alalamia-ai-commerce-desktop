'use strict';
process.env.ALALAMIA_DISABLE_AUTO_BOOT = '1'; // supervisor boot timer must not fire after test DB close

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { start } = require('../src/backend');

test('MCP is wired in-process on the existing backend without a second listener', async (t) => {
  process.env.ALALAMIA_HOST = '127.0.0.1';
  process.env.ALALAMIA_ADMIN_PASSWORD = 'McpBackendPass1!';
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-mcp-backend-'));
  const app = await start({ dataDir, port: 0, backgroundEnabled: false });
  t.after(() => {
    try { app.stop(); } catch { /* already stopped */ }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  assert.equal(app.services.mcp.unavailable, undefined, app.services.mcp.error || '');
  assert.deepEqual(app.services.mcp.toolNames, ['store_products_search', 'store_products_get', 'store_products_low_stock', 'inventory_check', 'store_products_sales', 'store_orders_today', 'store_orders_get', 'store_sales_summary', 'finance_profit_summary', 'composite_low_stock_report', 'crm_customers_search', 'crm_customers_get', 'crm_customers_segment_preview', 'crm_customers_insights', 'marketing_audience_preview', 'marketing_reminders_candidates', 'marketing_events_upcoming', 'marketing_campaigns_list', 'marketing_campaigns_get', 'marketing_templates_list', 'marketing_segments_list', 'marketing_groups_list', 'device_status_all', 'tasks_list', 'tasks_get', 'tasks_failed', 'system_health', 'android_devices_health', 'command_audit_search', 'mcp_usage_analytics', 'operations_daily_report', 'orders_create_draft', 'campaigns_create_draft', 'notifications_fcm_preview', 'messaging_preview']);

  const { tools } = await app.services.mcp.listTools();
  assert.equal(tools.length, 35);
  assert.equal(tools[0].name, 'store_products_search');
  assert.equal(app.services.mcp.toolMetadata[0].capability, 'store.products.search');

  // The MCP tool must call the same store service instance the backend exposes.
  const product = { id: 21, name: 'عسل جبلي', price: 150, stock: 5 };
  let received = null;
  app.services.store.searchProducts = async (params) => {
    received = params;
    return { total: 1, products: [product] };
  };
  const result = await app.services.mcp.callTool('store_products_search', { query: 'عسل', limit: 3 });
  const body = JSON.parse(result.content[0].text);
  assert.equal(body.ok, true);
  assert.deepEqual(body.result.products, [product]);
  assert.deepEqual(received, { query: 'عسل', limit: 3 });

  const health = await fetch(`http://127.0.0.1:${app.address.port}/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);

  // Existing REST authorization is unchanged: capabilities still require a session.
  const capabilities = await fetch(`http://127.0.0.1:${app.address.port}/api/capabilities`);
  assert.equal(capabilities.status, 401);

  const login = await fetch(`http://127.0.0.1:${app.address.port}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: process.env.ALALAMIA_ADMIN_PASSWORD })
  });
  assert.equal(login.status, 200);
  const session = await login.json();
  const mcpStatus = await fetch(`http://127.0.0.1:${app.address.port}/api/mcp/status`, {
    headers: { authorization: `Bearer ${session.data.token}` }
  });
  assert.equal(mcpStatus.status, 200);
  const mcpResponse = await mcpStatus.json();
  const mcpPayload = mcpResponse.data;
  assert.equal(mcpPayload.available, true);
  assert.equal(mcpPayload.toolCount, 35);
  assert.equal(mcpPayload.tools[0].name, 'store_products_search');
  assert.ok(mcpPayload.tools[0].inputSchema);
  assert.equal(mcpPayload.diagnostics.server, 'connected');
  assert.equal(mcpPayload.stats.total, 1);
  assert.equal(mcpPayload.calls[0].tool, 'store_products_search');

  const healthResult = await app.services.mcp.callTool('system_health', {});
  const healthBody = JSON.parse(healthResult.content[0].text);
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.result.ok, false);
  assert.equal(healthBody.result.checks.database.ok, true);

  const analyticsResult = await app.services.mcp.callTool('mcp_usage_analytics', { days: 7 });
  const analyticsBody = JSON.parse(analyticsResult.content[0].text);
  assert.equal(analyticsBody.ok, true);
  assert.ok(analyticsBody.result.totals);

  // Sensitive capabilities remain unavailable through MCP and keep the approval path.
  const sensitiveResult = await app.services.mcp.callTool('store_products_update', { id: 1, unitPrice: 10 });
  const sensitiveBody = JSON.parse(sensitiveResult.content[0].text);
  assert.equal(sensitiveBody.ok, false);

  app.stop();
  assert.equal(app.services.mcp.isClosed(), true);
});
