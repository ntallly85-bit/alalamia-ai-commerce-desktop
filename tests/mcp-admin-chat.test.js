'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { Database } = require('../src/backend/db');
const security = require('../src/backend/security');
const { createLogService } = require('../src/backend/services/logs');
const { createAdminService } = require('../src/backend/services/admin');
const { createMessagingService } = require('../src/backend/services/messaging');
const { createCapabilitiesService } = require('../src/backend/services/capabilities');
const { createCommandCenter } = require('../src/backend/services/command-center');
const { createAdminDialogue } = require('../src/backend/services/admin-dialogue');
const { createDialogueStore } = require('../src/ai-engine/dialogue');
const { createInMemoryMcpClient } = require('../src/mcp/client');
const { createMcpSelector } = require('../src/mcp/selector');

const AI = Object.freeze({ enabled: true, provider: 'auto', retries: 0, timeoutMs: 5000, temperature: 0, maxContextMessages: 24 });
const PROVIDER_ROW = Object.freeze({
  id: 1, name: 'Ollama', type: 'ollama', model: 'qwen2.5:0.5b', enabled: true, priority: 1, baseUrl: 'http://127.0.0.1:1'
});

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

async function setup(t, { responses = [], providerFactory, aiSettings: aiOverride, ...overrides } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-mcp-chat-'));
  const db = await new Database(dir).init();
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const key = Buffer.alloc(32, 23);
  const logs = createLogService({ db });
  const events = new EventEmitter();
  const admin = createAdminService({ db, config: {}, key, logs, events });
  admin.listAiProviders = () => [PROVIDER_ROW];
  const messaging = createMessagingService({ db, logs, events, sync: null });
  const calls = { searches: [], orders: [], sales: [], customers: [] };
  const store = {
    searchProducts: async (params) => {
      calls.searches.push(params);
      return { total: 1, products: [{ id: 12, name: 'عسل سدر', price: 60, stock: 4 }], source: 'test-store' };
    },
    listOrders: async (params) => {
      calls.orders.push(params);
      return { total: 1, orders: [{ id: 7, status: 'processing' }], days: params.days, source: 'test-store' };
    },
    salesSummary: async (params) => {
      calls.sales.push(params);
      return { daily: [{ day: '2026-12-15', orders: 2, revenue: 120 }], totals: { orders: 2, revenue: 120 }, days: params.days, currency: 'SAR', source: 'test-store' };
    },
    lowStock: async () => ({ items: [] }),
    health: async () => ({ ok: true }),
    searchStatus: () => ({ ok: true })
  };
  messaging.listCustomers = (params) => {
    calls.customers.push(params);
    return { total: 1, items: [{ id: 5, name: 'أحمد', phone: '0500000000' }], source: 'test-db' };
  };
  const capabilities = createCapabilitiesService({ db, key, logs, events, store, messaging, channels: {} });
  const aiSettings = { get: () => ({ ...AI, ...(aiOverride || {}) }) };
  const commandCenter = createCommandCenter({ db, logs, admin, messaging, store, capabilities, aiSettings });
  const mcp = await createInMemoryMcpClient({
    capabilities,
    logs,
    execute: (input) => commandCenter.submitCapability({ ...input, employeeId: 1 })
  });
  t.after(() => mcp.close());
  const factory = providerFactory || (() => scripted(responses));
  const mcpSelector = createMcpSelector({ mcp, admin, aiSettings, logs, providerFactory: factory });
  const dialogueStore = createDialogueStore({ db });
  const dialogue = createAdminDialogue({ db, commandCenter, capabilities, admin, store, messaging, dialogueStore, logs, mcp, mcpSelector, ...overrides });
  const send = (text, more = {}) => dialogue.send({ text, employeeId: 1, ...more });
  return { db, logs, admin, messaging, store, calls, capabilities, commandCenter, mcp, mcpSelector, dialogue, send };
}

test('admin chat selects an MCP tool for an Arabic request and returns the real store result', async (t) => {
  const f = await setup(t, { responses: [{ tool: 'store_products_search', arguments: { query: 'عسل' }, confidence: 0.9 }] });
  const response = await f.send('أي منتجات عسل متوفرة؟');
  assert.equal(response.state, 'completed_verified');
  assert.match(response.reply, /فهمت أنك تريد/);
  assert.match(response.reply, /store_products_search/);
  assert.match(response.reply, /عسل سدر/);
  assert.deepEqual(f.calls.searches, [{ query: 'عسل', limit: 10 }]);

  const command = f.commandCenter.get(response.id);
  assert.ok(command);
  assert.equal(command.intent, 'capability:store.products.search');
  assert.equal(command.state, 'completed_verified');
});

test('admin chat uses MCP for orders, sales and customer search', async (t) => {
  const orders = await setup(t, { responses: [{ tool: 'store_orders_today', arguments: { days: 1 } }] });
  const orderResponse = await orders.send('كم طلب وصلنا اليوم؟');
  assert.equal(orderResponse.state, 'completed_verified');
  assert.equal(orders.calls.orders[0].days, 1);
  assert.match(orderResponse.reply, /طلب/);

  const sales = await setup(t, { responses: [{ tool: 'store_sales_summary', arguments: { days: 30 } }] });
  const salesResponse = await sales.send('كم بعنا هذا الشهر؟');
  assert.equal(salesResponse.state, 'completed_verified');
  assert.equal(sales.calls.sales[0].days, 30);
  assert.match(salesResponse.reply, /الإيراد/);

  const customers = await setup(t, { responses: [{ tool: 'crm_customers_search', arguments: { query: 'أحمد' } }] });
  const customerResponse = await customers.send('من هو العميل أحمد؟');
  assert.equal(customerResponse.state, 'completed_verified');
  assert.deepEqual(customers.calls.customers, [{ q: 'أحمد', limit: 20 }]);
  assert.match(customerResponse.reply, /أحمد/);
});

test('admin chat asks for a missing MCP argument and executes after the answer', async (t) => {
  const f = await setup(t, {
    responses: [
      { tool: 'store_products_search', arguments: {} },
      { tool: 'store_products_search', arguments: { query: 'عسل' } }
    ]
  });
  const first = await f.send('أي منتجات متوفرة؟');
  assert.equal(first.status, 'needs_clarification');
  assert.match(first.reply, /ما اسم المنتج/);
  assert.equal(f.calls.searches.length, 0);

  const second = await f.send('عسل');
  assert.equal(second.state, 'completed_verified');
  assert.deepEqual(f.calls.searches, [{ query: 'عسل', limit: 10 }]);
});

test('admin chat refuses an unregistered tool proposed by the model', async (t) => {
  const f = await setup(t, { responses: [{ tool: 'store_products_delete', arguments: {} }] });
  const response = await f.send('تخلّص من كل شيء في الكتالوج');
  assert.notEqual(response.state, 'completed_verified');
  assert.match(response.reply, /غير مسجلة/);
  assert.equal(f.calls.searches.length, 0);
  assert.equal(f.db.all('SELECT id FROM ai_commands').length, 0);
});

test('MCP execution does not duplicate a repeated request', async (t) => {
  const f = await setup(t, { responses: [{ tool: 'store_products_search', arguments: { query: 'عسل' } }] });
  const first = await f.send('أي منتجات عسل متوفرة؟');
  const second = await f.send('أي منتجات عسل متوفرة؟');
  assert.equal(first.id, second.id);
  assert.equal(f.calls.searches.length, 1);
});

test('a provider failure does not block deterministic admin commands', async (t) => {
  const f = await setup(t, {
    providerFactory: () => ({ name: 'down', model: 'down', chat: async () => { throw new Error('provider down'); } })
  });
  const deterministic = await f.send('اعرض طلبات اليوم');
  assert.equal(deterministic.state, 'completed_verified');

  const ambiguous = await f.send('حدثني عن نفسك');
  assert.notEqual(ambiguous.state, 'completed_verified');
  assert.match(ambiguous.reply, /غير متاح|تعذر|مزود/);
});

test('an MCP transport failure returns a clear error and does not claim success', async (t) => {
  const f = await setup(t, { responses: [{ tool: 'store_products_search', arguments: { query: 'عسل' } }] });
  f.mcp.callTool = async () => { throw new Error('MCP transport closed'); };
  const response = await f.send('أي منتجات عسل متوفرة؟');
  assert.equal(response.status, 'failed');
  assert.match(response.reply, /تعذر الوصول إلى MCP/);
  assert.equal(f.calls.searches.length, 0);
});

test('a closed MCP client does not block the core admin chat', async (t) => {
  const f = await setup(t, { responses: [{ tool: 'store_products_search', arguments: { query: 'عسل' } }] });
  await f.mcp.close();
  const response = await f.send('اعرض طلبات اليوم');
  assert.equal(response.state, 'completed_verified');
});

test('MCP exposes only read-only tools and never an approval capability', async (t) => {
  const f = await setup(t);
  assert.deepEqual(f.mcp.toolNames, ['store_products_search', 'store_orders_today', 'store_sales_summary', 'crm_customers_search']);
  for (const name of ['device_send_sms', 'messaging_send_whatsapp', 'store_products_update', 'store_products_archive']) {
    assert.equal(f.mcp.toolNames.includes(name), false);
  }
});

test('an admin MCP request leaves the customer simulator conversation untouched', async (t) => {
  const f = await setup(t, { responses: [{ tool: 'store_products_search', arguments: { query: 'عسل' } }] });
  const simulator = f.messaging.createSimulatorConversation({ name: 'عميل المحاكي' });
  f.messaging.addMessage(simulator.id, 'user', 'هل عندكم عسل؟');
  const before = f.messaging.simulatorConversation(simulator.id).messages.length;

  await f.send('أي منتجات عسل متوفرة؟');

  const after = f.messaging.simulatorConversation(simulator.id).messages;
  assert.equal(after.length, before);
  assert.equal(after[0].content, 'هل عندكم عسل؟');
});
