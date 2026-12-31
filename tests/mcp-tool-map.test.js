'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCapabilitiesService } = require('../src/backend/services/capabilities');
const {
  capabilityToToolName,
  buildInputSchema,
  buildToolRegistry,
  EXPOSED_CAPABILITIES
} = require('../src/mcp/tool-map');

function capabilitiesWith(store = {}) {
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

test('MCP tool names are derived deterministically from capability ids', () => {
  assert.equal(capabilityToToolName('store.products.search'), 'store_products_search');
  assert.equal(capabilityToToolName('device.send_sms'), 'device_send_sms');
});

test('MCP input schema mirrors the capability input rules', () => {
  const capabilities = capabilitiesWith();
  const descriptor = capabilities.describe('store.products.search');
  assert.equal(descriptor.approval, false);
  assert.equal(descriptor.risk, 'low');
  assert.deepEqual(buildInputSchema(descriptor.inputs), {
    type: 'object',
    properties: {
      query: { type: 'string', maxLength: 120 },
      limit: { type: 'integer', minimum: 1, maximum: 20, default: 10 }
    },
    required: ['query'],
    additionalProperties: false
  });
});

test('MCP registry exposes exactly the read-only tool set', () => {
  const capabilities = capabilitiesWith();
  const registry = buildToolRegistry({ capabilities });
  assert.deepEqual([...registry.keys()], ['store_products_search', 'store_products_get', 'store_products_low_stock', 'inventory_check', 'store_products_sales', 'store_orders_today', 'store_orders_get', 'store_sales_summary', 'finance_profit_summary', 'composite_low_stock_report', 'crm_customers_search', 'crm_customers_get', 'crm_customers_segment_preview', 'crm_customers_insights', 'marketing_audience_preview', 'marketing_reminders_candidates', 'marketing_events_upcoming', 'marketing_campaigns_list', 'marketing_campaigns_get', 'marketing_templates_list', 'marketing_segments_list', 'marketing_groups_list', 'device_status_all', 'tasks_list', 'tasks_get', 'tasks_failed', 'system_health', 'android_devices_health', 'command_audit_search', 'mcp_usage_analytics', 'operations_daily_report', 'orders_create_draft', 'campaigns_create_draft', 'notifications_fcm_preview', 'messaging_preview']);
  assert.deepEqual([...EXPOSED_CAPABILITIES], ['store.products.search', 'store.products.get', 'store.products.low_stock', 'store.products.sales', 'store.orders.today', 'store.orders.get', 'store.sales.summary', 'finance.profit_summary', 'composite.low_stock_report', 'crm.customers.search', 'crm.customers.get', 'crm.customers.segment_preview', 'crm.customers.insights', 'marketing.audience.preview', 'marketing.reminders.candidates', 'marketing.events.upcoming', 'marketing.campaigns.list', 'marketing.campaigns.get', 'marketing.templates.list', 'marketing.segments.list', 'marketing.groups.list', 'device.status.all', 'tasks.list', 'tasks.get', 'tasks.failed', 'system.health', 'android.devices.health', 'command.audit.search', 'mcp.usage.analytics', 'operations.daily_report', 'orders.create_draft', 'campaigns.create_draft', 'notifications.fcm.preview']);
  for (const entry of registry.values()) {
    if (['orders.create_draft', 'campaigns.create_draft'].includes(entry.capability.id)) {
      assert.equal(entry.capability.approval, true);
      assert.equal(entry.capability.risk, 'medium');
    } else {
      assert.equal(entry.capability.approval, false);
      assert.equal(entry.capability.risk, 'low');
    }
    assert.equal(entry.capability.scope, 'desktop');
    assert.equal(entry.definition.annotations.readOnlyHint, !['orders.create_draft', 'campaigns.create_draft'].includes(entry.capability.id));
    assert.equal(entry.definition.annotations.destructiveHint, false);
  }
  const entry = registry.get('store_products_search');
  assert.equal(entry.capability.id, 'store.products.search');
});

test('MCP registry refuses approval-gated, high-risk, device and unknown capabilities', () => {
  const capabilities = capabilitiesWith();
  assert.throws(() => buildToolRegistry({ capabilities, exposed: ['device.send_sms'] }), /موافقة|نطاق/);
  assert.throws(() => buildToolRegistry({ capabilities, exposed: ['store.products.update'] }), /موافقة|خطورة/);
  assert.throws(() => buildToolRegistry({ capabilities, exposed: ['device.status'] }), /نطاق/);
  assert.throws(() => buildToolRegistry({ capabilities, exposed: ['store.products.missing'] }), /غير موجودة/);
});
