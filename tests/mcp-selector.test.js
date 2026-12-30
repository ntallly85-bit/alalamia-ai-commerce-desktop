'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCapabilitiesService } = require('../src/backend/services/capabilities');
const { buildToolRegistry } = require('../src/mcp/tool-map');
const { createMcpSelector, validateToolArguments } = require('../src/mcp/selector');

const PROVIDER_ROW = Object.freeze({
  id: 1, name: 'Ollama', type: 'ollama', model: 'qwen2.5:0.5b', enabled: true, priority: 1, baseUrl: 'http://127.0.0.1:1'
});

function tools() {
  const capabilities = createCapabilitiesService({
    db: {},
    key: Buffer.alloc(32),
    logs: { info() {}, warn() {}, error() {} },
    events: { emit() {} },
    store: {},
    messaging: {},
    channels: {}
  });
  return [...buildToolRegistry({ capabilities }).values()].map((entry) => entry.definition);
}

function scripted(responses) {
  let index = 0;
  return {
    name: 'scripted',
    model: 'scripted',
    async chat() {
      const next = responses[Math.min(index, responses.length - 1)];
      index += 1;
      if (next instanceof Error) throw next;
      return { content: typeof next === 'string' ? next : JSON.stringify(next) };
    }
  };
}

function selectorFor(provider, { settings = {}, toolsOverride = tools() } = {}) {
  const mcp = {
    tools: toolsOverride,
    callTool: async () => ({}),
    isClosed: () => false
  };
  return createMcpSelector({
    mcp,
    admin: { listAiProviders: () => [PROVIDER_ROW] },
    aiSettings: { get: () => ({ enabled: true, provider: 'auto', retries: 0, timeoutMs: 5000, ...settings }) },
    logs: { warn() {}, info() {} },
    providerFactory: () => provider
  });
}

test('selector chooses a registered product tool and extracts Arabic arguments', async () => {
  const selector = selectorFor(scripted([{ tool: 'store_products_search', arguments: { query: 'عسل', limit: '5' }, confidence: 0.9, reason: 'طلب بحث' }]));
  const decision = await selector.select('أي منتجات عسل متوفرة؟');
  assert.equal(decision.status, 'ready');
  assert.equal(decision.tool, 'store_products_search');
  assert.deepEqual(decision.arguments, { query: 'عسل', limit: 5 });
});

test('selector recognizes a read-only Meta WhatsApp templates request', async () => {
  const selector = selectorFor(scripted([{
    tool: 'meta_whatsapp_templates_list',
    arguments: { channelId: '2', limit: 10 }
  }]));
  const decision = await selector.select('اعرض قوالب واتساب من ميتا');
  assert.equal(decision.status, 'ready');
  assert.equal(decision.tool, 'meta_whatsapp_templates_list');
  assert.deepEqual(decision.arguments, { channelId: 2, limit: 10 });
});

test('selector refuses a tool that is not registered', async () => {
  const selector = selectorFor(scripted([{ tool: 'store_products_delete', arguments: {} }]));
  const decision = await selector.select('تخلّص من كل شيء في الكتالوج');
  assert.equal(decision.status, 'unknown_tool');
  assert.equal(decision.tool, 'store_products_delete');
});

test('selector asks for a missing required field instead of guessing', async () => {
  const selector = selectorFor(scripted([{ tool: 'store_products_search', arguments: {} }]));
  const decision = await selector.select('أي منتجات متوفرة؟');
  assert.equal(decision.status, 'needs_clarification');
  assert.deepEqual(decision.missing, ['query']);
  assert.match(decision.question, /اسم المنتج/);
});

test('selector returns no_match when the request is not a tool request', async () => {
  const selector = selectorFor(scripted([{ tool: null, arguments: {}, reason: 'محادثة عامة' }]));
  const decision = await selector.select('كيف حالك اليوم؟');
  assert.equal(decision.status, 'no_match');
});

test('selector reports an unavailable provider without throwing', async () => {
  const selector = selectorFor(scripted([new Error('provider down')]));
  const decision = await selector.select('أي منتجات عسل متوفرة؟');
  assert.equal(decision.status, 'unavailable');
  assert.match(decision.error, /provider down/);
});

test('selector is unavailable when AI is disabled or MCP is closed', async () => {
  const disabled = selectorFor(scripted([{ tool: null }]), { settings: { enabled: false } });
  assert.equal((await disabled.select('أي منتجات عسل متوفرة؟')).status, 'disabled');

  const mcp = { tools: tools(), callTool: async () => ({}), isClosed: () => true };
  const closed = createMcpSelector({
    mcp,
    admin: { listAiProviders: () => [PROVIDER_ROW] },
    aiSettings: { get: () => ({ enabled: true, provider: 'auto', retries: 0, timeoutMs: 5000 }) },
    logs: { warn() {} },
    providerFactory: () => scripted([{ tool: null }])
  });
  assert.equal((await closed.select('أي منتجات عسل متوفرة؟')).status, 'unavailable');
});

test('selector prompt lists only registered read-only tools', async () => {
  let system = '';
  const provider = {
    name: 'capture',
    model: 'capture',
    async chat({ messages }) {
      system = messages[0].content;
      return { content: JSON.stringify({ tool: null }) };
    }
  };
  await selectorFor(provider).select('أي منتجات عسل متوفرة؟');
  for (const name of ['store_products_search', 'store_products_get', 'store_products_low_stock', 'store_products_sales', 'store_orders_today', 'store_orders_get', 'store_sales_summary', 'composite_low_stock_report', 'crm_customers_search', 'crm_customers_get', 'crm_customers_segment_preview', 'crm_customers_insights', 'marketing_audience_preview', 'marketing_reminders_candidates', 'marketing_events_upcoming', 'marketing_campaigns_list', 'marketing_campaigns_get', 'marketing_templates_list', 'marketing_segments_list', 'marketing_groups_list', 'device_status_all', 'tasks_list', 'tasks_get', 'tasks_failed']) {
    assert.match(system, new RegExp(name));
  }
  assert.doesNotMatch(system, /device_send_sms|messaging_send_whatsapp|store_products_update|store_products_archive|marketing_campaign_prepare|marketing_reminder_create|crm_customers_update|store_orders_update_status/);
});

test('argument validation drops unknown keys and rejects out-of-range numbers', () => {
  const definition = tools().find((tool) => tool.name === 'store_products_search');
  const valid = validateToolArguments(definition, { query: 'عسل', limit: 5, injected: 'x' });
  assert.equal(valid.status, 'ready');
  assert.deepEqual(valid.arguments, { query: 'عسل', limit: 5 });

  const invalid = validateToolArguments(definition, { query: 'عسل', limit: 999 });
  assert.equal(invalid.status, 'needs_clarification');
  assert.deepEqual(invalid.missing, ['limit']);
});
