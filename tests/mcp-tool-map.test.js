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

test('MCP registry exposes exactly the phase-3 read-only capability', () => {
  const capabilities = capabilitiesWith();
  const registry = buildToolRegistry({ capabilities });
  assert.deepEqual([...registry.keys()], ['store_products_search']);
  assert.deepEqual([...EXPOSED_CAPABILITIES], ['store.products.search']);
  const entry = registry.get('store_products_search');
  assert.equal(entry.capability.id, 'store.products.search');
  assert.equal(entry.definition.annotations.readOnlyHint, true);
  assert.equal(entry.definition.annotations.destructiveHint, false);
});

test('MCP registry refuses approval-gated, high-risk, device and unknown capabilities', () => {
  const capabilities = capabilitiesWith();
  assert.throws(() => buildToolRegistry({ capabilities, exposed: ['device.send_sms'] }), /موافقة|نطاق/);
  assert.throws(() => buildToolRegistry({ capabilities, exposed: ['store.products.update'] }), /موافقة|خطورة/);
  assert.throws(() => buildToolRegistry({ capabilities, exposed: ['device.status'] }), /نطاق/);
  assert.throws(() => buildToolRegistry({ capabilities, exposed: ['store.products.missing'] }), /غير موجودة/);
});
