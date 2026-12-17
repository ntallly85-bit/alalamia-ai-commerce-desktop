'use strict';

// Phase 3 exposes one read-only capability. Adding a capability here is the only
// way it becomes reachable over MCP; nothing is inferred from a model request.
const EXPOSED_CAPABILITIES = Object.freeze(['store.products.search']);

const TOOL_NAME_PATTERN = /^[a-z0-9_]{1,64}$/;
const EXPOSABLE_SCOPES = new Set(['desktop']);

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
  if (capability.approval === true) throw new Error(`القدرة ${capability.id} تتطلب موافقة ولا تُعرض عبر MCP في هذه المرحلة`);
  if (capability.risk !== 'low') throw new Error(`القدرة ${capability.id} بخطورة ${capability.risk} ولا تُعرض عبر MCP في هذه المرحلة`);
  return capability;
}

function buildToolDefinition(capability) {
  return {
    name: capabilityToToolName(capability.id),
    title: capability.name,
    description: `${capability.description} — capability: ${capability.id}`,
    inputSchema: buildInputSchema(capability.inputs),
    annotations: {
      readOnlyHint: true,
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
  }
  return registry;
}

module.exports = {
  EXPOSED_CAPABILITIES,
  capabilityToToolName,
  ruleToJsonSchema,
  buildInputSchema,
  assertExposable,
  buildToolDefinition,
  buildToolRegistry
};
