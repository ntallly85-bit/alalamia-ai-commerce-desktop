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
  assert.deepEqual([...registry.keys()], ['store_products_search', 'store_orders_today', 'store_sales_summary', 'crm_customers_search']);
  assert.deepEqual([...EXPOSED_CAPABILITIES], ['store.products.search', 'store.orders.today', 'store.sales.summary', 'crm.customers.search']);
  for (const entry of registry.values()) {
    assert.equal(entry.capability.approval, false);
    assert.equal(entry.capability.risk, 'low');
    assert.equal(entry.capability.scope, 'desktop');
    assert.equal(entry.definition.annotations.readOnlyHint, true);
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
