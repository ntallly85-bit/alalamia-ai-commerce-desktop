'use strict';

// Only these read-only capabilities are reachable over MCP. Adding a capability
// here is the only way it becomes reachable; nothing is inferred from a model
// request, and approval-gated capabilities are rejected by assertExposable.
const EXPOSED_CAPABILITIES = Object.freeze([
  'store.products.search',
  'store.products.get',
  'store.products.low_stock',
  'store.products.sales',
  'store.orders.today',
  'store.orders.get',
  'store.sales.summary',
  'finance.profit_summary',
  'composite.low_stock_report',
  'crm.customers.search',
  'crm.customers.get',
  'crm.customers.segment_preview',
  'crm.customers.insights',
  'marketing.audience.preview',
  'marketing.reminders.candidates',
  'marketing.events.upcoming',
  'marketing.campaigns.list',
  'marketing.campaigns.get',
  'marketing.templates.list',
  'marketing.segments.list',
  'marketing.groups.list',
  'device.status.all',
  'tasks.list',
  'tasks.get',
  'tasks.failed',
  'system.health',
  'android.devices.health',
  'command.audit.search',
  'mcp.usage.analytics',
  'operations.daily_report',
  // Phase 3 Task 4 (draft tier, owner-approved): approval-gated capabilities that
  // create local drafts/dry-run tasks only. They are exposed here but the MCP
  // server refuses to execute them without an independent human approval record
  // (see server.js APPROVAL_REQUIRED path); execution stays on the audited
  // commandCenter path. Never any live send from this tier.
  'orders.create_draft',
  'campaigns.create_draft',
  'notifications.fcm.preview'
]);

// The STDIO inspection process only wires the store bridge, so it advertises the
// subset that has a real execution path there. The backend advertises all of the
// capabilities above through its in-process client.
const STANDALONE_EXPOSED_CAPABILITIES = Object.freeze([
  'store.products.search',
  'store.products.get',
  'store.products.low_stock',
  'store.products.sales',
  'store.orders.today',
  'store.orders.get',
  'store.sales.summary',
  'finance.profit_summary',
  'composite.low_stock_report'
]);

const TOOL_NAME_PATTERN = /^[a-z0-9_]{1,64}$/;
const EXPOSABLE_SCOPES = new Set(['desktop']);

// Phase 3 Task 4: draft-tier capabilities are approval-gated (risk medium).
// They may be *listed* so a human approver can see them, but listing is not
// execution: the server still requires the approval path for every call.
const DRAFT_TIER_CAPABILITIES = Object.freeze([
  'orders.create_draft',
  'campaigns.create_draft'
]);

// Phase 3 Task 1: prompt-named aliases for capabilities that already exist.
// inventory_check is the same read-only low-stock check (store.products.low_stock);
// the alias is only a second registry name, never a second execution path.
const TOOL_ALIASES = Object.freeze({
  store_products_low_stock: 'inventory_check',
  // Task 4 naming from the Phase 3 prompt: messaging.preview is the existing
  // FCM preview capability (local-only, sendAttempted:false by construction).
  notifications_fcm_preview: 'messaging_preview'
});

function capabilityToToolName(id) {
  return String(id || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
}

function ruleToJsonSchema(rule = {}) {
  switch (rule.type) {
    case 'string': {
      const schema = { type: 'string' };
      if (Number.isFinite(rule.max) && rule.max > 0) schema.maxLength = rule.max;
      return schema;
    }
    case 'phone':
      return { type: 'string', pattern: '^\\+?[0-9]{6,15}$' };
    case 'integer': {
      const schema = { type: 'integer' };
      if (Number.isFinite(rule.min)) schema.minimum = rule.min;
      if (Number.isFinite(rule.max)) schema.maximum = rule.max;
      return schema;
    }
    case 'number': {
      const schema = { type: 'number' };
      if (Number.isFinite(rule.min)) schema.minimum = rule.min;
      if (Number.isFinite(rule.max)) schema.maximum = rule.max;
      return schema;
    }
    case 'enum':
      return { type: 'string', enum: [...(rule.values || [])] };
    case 'boolean':
      return { type: 'boolean' };
    case 'object':
      return { type: 'object', additionalProperties: true };
    case 'array':
      return { type: 'array', minItems: 1, items: { type: 'object', additionalProperties: true } };
    case 'package':
      return { type: 'string', pattern: '^[a-zA-Z][a-zA-Z0-9._]{2,100}$' };
    default:
      return { type: 'string' };
  }
}

function buildInputSchema(inputs = {}) {
  const properties = {};
  const required = [];
  for (const [name, rule] of Object.entries(inputs || {})) {
    const schema = ruleToJsonSchema(rule);
    if (Object.prototype.hasOwnProperty.call(rule, 'default')) schema.default = rule.default;
    properties[name] = schema;
    if (rule.required) required.push(name);
  }
  const output = { type: 'object', properties, additionalProperties: false };
  if (required.length) output.required = required;
  return output;
}

function assertExposable(capability) {
  if (!capability) throw new Error('القدرة غير موجودة في السجل');
  if (capability.available === false) throw new Error(`القدرة ${capability.id} غير متاحة`);
  if (!EXPOSABLE_SCOPES.has(capability.scope)) throw new Error(`لا تُعرض قدرة بنطاق ${capability.scope} عبر MCP في هذه المرحلة`);
  if (DRAFT_TIER_CAPABILITIES.includes(capability.id)) return capability;
  if (capability.approval === true) throw new Error(`القدرة ${capability.id} تتطلب موافقة ولا تُعرض عبر MCP في هذه المرحلة`);
  if (capability.risk !== 'low') throw new Error(`القدرة ${capability.id} بخطورة ${capability.risk} ولا تُعرض عبر MCP في هذه المرحلة`);
  return capability;
}

function buildToolDefinition(capability) {
  const isDraftTier = DRAFT_TIER_CAPABILITIES.includes(capability.id);
  return {
    name: capabilityToToolName(capability.id),
    title: capability.name,
    description: `${capability.description} — capability: ${capability.id}`,
    inputSchema: buildInputSchema(capability.inputs),
    annotations: {
      readOnlyHint: !isDraftTier,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    }
  };
}

function buildToolRegistry({ capabilities, exposed = EXPOSED_CAPABILITIES } = {}) {
  if (!capabilities || typeof capabilities.describe !== 'function') {
    throw new Error('بناء سجل أدوات MCP يتطلب خدمة القدرات مع describe()');
  }
  const registry = new Map();
  for (const id of exposed) {
    const capability = assertExposable(capabilities.describe(id));
    const definition = buildToolDefinition(capability);
    if (!TOOL_NAME_PATTERN.test(definition.name)) throw new Error(`اسم أداة MCP غير صالح: ${definition.name}`);
    if (registry.has(definition.name)) throw new Error(`اسم أداة MCP مكرر: ${definition.name}`);
    registry.set(definition.name, { capability, definition });
    const alias = TOOL_ALIASES[definition.name];
    if (alias && !registry.has(alias)) {
      registry.set(alias, { capability, definition: { ...definition, name: alias }, aliasOf: definition.name });
    }
  }
  return registry;
}

module.exports = {
  EXPOSED_CAPABILITIES,
  STANDALONE_EXPOSED_CAPABILITIES,
  DRAFT_TIER_CAPABILITIES,
  TOOL_ALIASES,
  capabilityToToolName,
  ruleToJsonSchema,
  buildInputSchema,
  assertExposable,
  buildToolDefinition,
  buildToolRegistry
};
