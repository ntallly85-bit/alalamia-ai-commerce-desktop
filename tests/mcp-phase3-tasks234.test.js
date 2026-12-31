'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCapabilitiesService } = require('../src/backend/services/capabilities');
const { createInMemoryMcpClient } = require('../src/mcp/client');
const { createMcpGateway } = require('../src/mcp/gateway');
const { createExternalMcpClient } = require('../src/mcp/external-client');
const { systemPrompt } = require('../src/mcp/selector');

function parse(result) { return JSON.parse(result.content[0].text); }

function makeStore() {
  return {
    async lowStock() {
      return { items: [{ id: 7, name: 'عسل سدر', stock: 3 }], total: 1, threshold: 5, source: 'جسر المتجر', coverage: 'كامل' };
    },
    async getProduct(id) { return { id, name: 'عسل سدر', price: 120, stock: 3 }; }
  };
}

function makeCapabilities({ store = makeStore(), orderDrafts } = {}) {
  return createCapabilitiesService({
    db: {},
    key: Buffer.alloc(32),
    logs: { info() {}, warn() {}, error() {} },
    events: { emit() {} },
    store,
    messaging: {},
    channels: {},
    orderDrafts,
    fcmCampaigns: {
      async preview(params) {
        return { localOnly: true, sendAttempted: false, audience: { tokenCount: 0 }, content: params };
      }
    }
  });
}

const silentLogs = { info() {}, warn() {}, error() {} };

test('Phase3 Task2: gateway separates read vs draft scopes per client', () => {
  const audit = [];
  const gateway = createMcpGateway({
    clients: [
      { id: 'reader', scopes: ['read'] },
      { id: 'drafter', scopes: ['read', 'draft'], draftEnabled: true },
      { id: 'draft-no-enable', scopes: ['read', 'draft'] }
    ],
    tokens: { reader: 'reader-secret-token' },
    audit: (entry) => audit.push(entry),
    logs: silentLogs
  });
  const reader = gateway.authenticate({ clientId: 'reader', token: 'reader-secret-token' });
  assert.equal(reader.ok, true);
  assert.equal(gateway.authorize({ client: reader.client, tool: 'inventory_check', tier: 'read' }).allowed, true);
  assert.equal(gateway.authorize({ client: reader.client, tool: 'orders_create_draft', tier: 'draft' }).allowed, false);

  const drafter = gateway.authenticate({ clientId: 'drafter' }).client;
  assert.equal(gateway.authorize({ client: drafter, tool: 'orders_create_draft', tier: 'draft' }).allowed, true);

  const notEnabled = gateway.authenticate({ clientId: 'draft-no-enable' }).client;
  assert.equal(gateway.authorize({ client: notEnabled, tool: 'orders_create_draft', tier: 'draft' }).allowed, false);

  const bad = gateway.authenticate({ clientId: 'reader', token: 'wrong' });
  assert.equal(bad.ok, false);

  assert.ok(audit.length >= 4, 'every decision must be audited');
  assert.ok(audit.every((e) => e.at && e.clientId && e.result));
});

test('Phase3 Task2: default backend client is read-only and draft calls are forbidden', async (t) => {
  const capabilities = makeCapabilities();
  const mcp = await createInMemoryMcpClient({ capabilities, logs: silentLogs });
  t.after(() => mcp.close());
  const read = await mcp.callTool('inventory_check', { threshold: 5 });
  assert.equal(parse(read).ok, true);
  const draft = await mcp.callTool('orders_create_draft', {
    customerName: 'عميل', phone: '07700000000', city: 'بغداد', items: [{ productId: 7, quantity: 1 }]
  });
  assert.equal(draft.isError, true);
  assert.equal(parse(draft).code, 'FORBIDDEN');
});

test('Phase3 Task4: draft-tier tool requires the approving execute path', async (t) => {
  const capabilities = makeCapabilities({
    orderDrafts: {
      async startOrUpdate(input) {
        return {
          draft: { id: 42, status: 'draft', customerName: input.customerName, phone: input.phone, total: 120, currency: 'IQD', items: input.items },
          created: true,
          duplicate: false,
          summary: 'مسودة'
        };
      }
    }
  });
  const executed = [];
  const mcp = await createInMemoryMcpClient({
    capabilities,
    logs: silentLogs,
    clients: [{ id: 'approver', scopes: ['read', 'draft'], draftEnabled: true }],
    execute: async (input) => {
      executed.push(input.capability);
      // dispatch returns the capability result directly; wrap it in the
      // command-center-like outcome shape the MCP server normalizes.
      const result = await capabilities.dispatch(input);
      return { status: 'succeeded', result };
    }
  });
  t.after(() => mcp.close());

  // Without draft scope for this client id: forbidden before any execution.
  const denied = await mcp.callTool('orders_create_draft', {
    customerName: 'عميل', phone: '07700000000', city: 'بغداد', items: [{ productId: 7, quantity: 1 }]
  }, { clientId: 'alalamia-backend' });
  assert.equal(parse(denied).code, 'FORBIDDEN');
  assert.deepEqual(executed, []);

  // With draft scope + approving path: creates a draft only, never approved/sent.
  const allowed = await mcp.callTool('orders_create_draft', {
    customerName: 'عميل', phone: '07700000000', city: 'بغداد', items: [{ productId: 7, quantity: 1 }]
  }, { clientId: 'approver' });
  const body = parse(allowed);
  assert.equal(body.ok, true);
  const payload = body.result.result || body.result;
  assert.equal(payload.draft.status, 'draft');
  assert.equal(payload.sendAttempted, false);
  assert.equal(payload.approved, false);
  assert.deepEqual(executed, ['orders.create_draft']);
});

test('Phase3 Task4: messaging_preview alias resolves to the local-only FCM preview', async (t) => {
  const seen = [];
  const capabilities = makeCapabilities({
    store: makeStore()
  });
  const original = capabilities.dispatch;
  capabilities.dispatch = async (input) => {
    seen.push(input.capability);
    return original(input);
  };
  const mcp = await createInMemoryMcpClient({ capabilities, logs: silentLogs });
  t.after(() => mcp.close());
  const { tools } = await mcp.listTools();
  assert.ok(tools.some((tool) => tool.name === 'messaging_preview'));
  const result = await mcp.callTool('messaging_preview', { title: 'عرض', body: 'خصم اليوم' });
  const body = parse(result);
  assert.equal(body.ok, true);
  assert.equal(body.capability, 'notifications.fcm.preview');
  assert.equal(body.result.sendAttempted, false);
  assert.deepEqual(seen, ['notifications.fcm.preview']);
});

test('Phase3 Task3: external MCP client adds no server by default and can disable instantly', async () => {
  const external = createExternalMcpClient({ logs: silentLogs });
  assert.deepEqual(external.configured(), []);
  assert.ok(external.candidates().length >= 3);
  assert.ok(external.candidates().every((c) => c.requiresOwnerApproval === true));
  await assert.rejects(() => external.connect('filesystem'), /غير معروف|معطّل/);

  const withServer = createExternalMcpClient({
    servers: [{ id: 'demo', name: 'Demo', enabled: true, transport: 'stdio', command: 'node', args: ['-e', 'process.exit(0)'] }],
    logs: silentLogs
  });
  assert.equal(withServer.isEnabled('demo'), true);
  await withServer.disable('demo');
  assert.equal(withServer.isEnabled('demo'), false);
  await assert.rejects(() => withServer.connect('demo'), /معطّل/);
});

test('Phase3 review: selector prompt never claims every tool is read-only', () => {
  const prompt = systemPrompt([{ name: 'inventory_check', title: 'فحص مخزون', description: 'قراءة', inputSchema: { type: 'object', properties: {} } }]);
  assert.equal(prompt.includes('كل الأدوات قراءة فقط'), false);
  assert.match(prompt, /orders_create_draft/);
  assert.match(prompt, /موافقة بشرية لاحقة/);
});
