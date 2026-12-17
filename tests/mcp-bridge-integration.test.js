'use strict';

// Integration test: real MCP client + real capability registry + real store service
// + real BridgeClient (HMAC signing, retries, timeouts) against an HTTP server that
// implements the bridge contract. This is not a mocked store: the only fixture is
// the product payload the bridge returns, standing in for Laravel's products.search.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const { BridgeClient } = require('../src/store-integration/bridge-client');
const { createStoreService } = require('../src/backend/services/store');
const { createCapabilitiesService } = require('../src/backend/services/capabilities');
const { createInMemoryMcpClient } = require('../src/mcp/client');

const KEY_ID = 'windows-1';
const SECRET = 'test-secret-integration-1234567890';
const PRODUCTS = [
  { id: 11, name: 'عسل سدر جبلي', price: 180, current_stock: 6 },
  { id: 12, name: 'عسل زهور', price: 95, current_stock: 0 }
];

function parse(result) {
  return JSON.parse(result.content[0].text);
}

function startBridge({ secret = SECRET, keyId = KEY_ID, products = PRODUCTS, delayMs = 0, forceStatus = null } = {}) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const action = url.searchParams.get('action');
      let payload = {};
      try { payload = body ? JSON.parse(body) : {}; } catch { payload = {}; }
      calls.push({ action, payload });

      const send = (status, data) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      const reply = () => {
        if (forceStatus) return send(forceStatus, { ok: false, error: { code: 'UNAUTHORIZED', message: 'رفض الجسر التوقيع' } });
        const timestamp = req.headers['x-alamia-timestamp'];
        const nonce = req.headers['x-alamia-nonce'];
        const bodyHash = crypto.createHash('sha256').update(body).digest('hex');
        const canonical = ['ALAMIA1', 'POST', action, 'v1', timestamp, nonce, bodyHash].join('\n');
        const expected = crypto.createHmac('sha256', secret).update(canonical).digest('hex');
        if (req.headers['x-alamia-key-id'] !== keyId || req.headers['x-alamia-signature'] !== expected) {
          return send(401, { ok: false, error: { code: 'UNAUTHORIZED', message: 'توقيع الطلب غير صالح' } });
        }
        if (action !== 'products.search') {
          return send(404, { ok: false, error: { code: 'NOT_FOUND', message: 'action غير مدعوم في الاختبار' } });
        }
        const query = String(payload.query || '');
        if (!query) return send(422, { ok: false, error: { code: 'VALIDATION_ERROR', message: 'query مطلوب' } });
        const found = products.filter((product) => product.name.includes(query));
        const limit = Number(payload.limit) || 10;
        return send(200, { ok: true, data: { total: found.length, products: found.slice(0, limit) } });
      };
      if (delayMs > 0) setTimeout(reply, delayMs);
      else reply();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, calls, port: server.address().port }));
  });
}

function connectionFor(port, overrides = {}) {
  return {
    baseUrl: `http://127.0.0.1:${port}/ai-agent-bridge.php`,
    apiVersion: 'v1',
    keyId: KEY_ID,
    secret: SECRET,
    timeoutMs: 3000,
    connectTimeoutMs: 1000,
    retry: { attempts: 1, baseDelayMs: 10 },
    ...overrides
  };
}

async function setup(t, bridgeOptions = {}, connectionOverrides = {}) {
  const bridgeServer = await startBridge(bridgeOptions);
  t.after(() => new Promise((resolve) => bridgeServer.server.close(resolve)));
  const connection = connectionFor(bridgeServer.port, connectionOverrides);

  const bridge = new BridgeClient({
    getConfig: () => connection,
    logs: { info() {}, warn() {}, error() {} },
    connectTimeoutMs: connection.connectTimeoutMs,
    timeoutMs: connection.timeoutMs
  });
  const admin = {
    getConnectionSettings: () => ({
      baseUrl: connection.baseUrl,
      apiVersion: connection.apiVersion,
      keyId: connection.keyId,
      timeoutMs: connection.timeoutMs,
      retry: connection.retry
    }),
    getStoreSecret: () => connection.secret
  };
  const store = createStoreService({
    bridge,
    admin,
    db: { get: () => null, all: () => [], run: () => {} },
    logs: { info() {}, warn() {}, error() {} },
    config: {}
  });
  const capabilities = createCapabilitiesService({
    db: {},
    key: Buffer.alloc(32),
    logs: { info() {}, warn() {}, error() {} },
    events: { emit() {} },
    store,
    messaging: {},
    channels: {}
  });
  const mcp = await createInMemoryMcpClient({ capabilities, logs: { info() {}, warn() {}, error() {} } });
  t.after(() => mcp.close());
  return { mcp, calls: bridgeServer.calls, port: bridgeServer.port, bridgeServer };
}

test('MCP integration: real BridgeClient returns products from the bridge over signed HTTP', async (t) => {
  const { mcp, calls } = await setup(t);
  const result = await mcp.callTool('store_products_search', { query: 'عسل', limit: 1 });
  assert.notEqual(result.isError, true, result.content[0].text);
  const body = parse(result);
  assert.equal(body.ok, true);
  assert.equal(body.capability, 'store.products.search');
  assert.deepEqual(body.result.products, [PRODUCTS[0]]);
  assert.equal(body.result.total, 2);
  assert.equal(body.result.source, 'جسر المتجر');

  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, 'products.search');
  assert.deepEqual(calls[0].payload, { query: 'عسل', limit: 1 });
});

test('MCP integration: a rejecting bridge surfaces a structured error, not a fabricated result', async (t) => {
  const { mcp } = await setup(t, { forceStatus: 401 });
  const result = await mcp.callTool('store_products_search', { query: 'عسل' });
  assert.equal(result.isError, true);
  const body = parse(result);
  assert.equal(body.ok, false);
  assert.equal(body.code, 'UNAUTHORIZED');
  assert.equal(body.capability, 'store.products.search');
});

test('MCP integration: an unreachable bridge reports UPSTREAM_UNAVAILABLE', async (t) => {
  const { mcp, bridgeServer } = await setup(t);
  await new Promise((resolve) => bridgeServer.server.close(resolve));
  const result = await mcp.callTool('store_products_search', { query: 'عسل' });
  assert.equal(result.isError, true);
  assert.equal(parse(result).code, 'UPSTREAM_UNAVAILABLE');
});

test('MCP integration: a slow bridge is bounded by the bridge timeout', async (t) => {
  const { mcp } = await setup(t, { delayMs: 1500 }, { timeoutMs: 250, connectTimeoutMs: 150 });
  const result = await mcp.callTool('store_products_search', { query: 'عسل' });
  assert.equal(result.isError, true);
  assert.equal(parse(result).code, 'UPSTREAM_TIMEOUT');
});
