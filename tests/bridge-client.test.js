'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const crypto = require('crypto');
const { BridgeClient } = require('../src/store-integration/bridge-client');

function createMockBridge() {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const action = url.searchParams.get('action');
      const canonical = ['ALAMIA1', 'POST', action, 'v1', req.headers['x-alamia-timestamp'], req.headers['x-alamia-nonce'], crypto.createHash('sha256').update(body).digest('hex')].join('\n');
      const expected = crypto.createHmac('sha256', 'test-secret').update(canonical).digest('hex');
      seen.push({ action, signature: req.headers['x-alamia-signature'], body });
      if (expected !== req.headers['x-alamia-signature']) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: { code: 'UNAUTHORIZED', message: 'bad signature' } }));
      }
      if (action === 'fail') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: { code: 'UPSTREAM_UNAVAILABLE', message: 'down' } }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, data: { action, echo: JSON.parse(body) }, correlation_id: 'cor_test' }));
    });
  });
  return { server, seen };
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

test('bridge client signs and sends requests correctly', async () => {
  const { server, seen } = createMockBridge();
  const port = await listen(server);
  const client = new BridgeClient({
    getConfig: () => ({ baseUrl: `http://127.0.0.1:${port}/bridge.php`, keyId: 'windows-1', secret: 'test-secret', retry: { attempts: 1 } }),
    logs: { warn: () => {} }
  });
  const result = await client.searchProducts({ query: 'هاتف', limit: 3 });
  assert.equal(result.data.echo.query, 'هاتف');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].action, 'products.search');
  server.close();
});

test('bridge client retries transient failures and gives up', async () => {
  const { server, seen } = createMockBridge();
  const port = await listen(server);
  const client = new BridgeClient({
    getConfig: () => ({ baseUrl: `http://127.0.0.1:${port}/bridge.php`, keyId: 'windows-1', secret: 'test-secret', retry: { attempts: 2, baseDelayMs: 10 } }),
    logs: { warn: () => {} }
  });
  await assert.rejects(() => client.request('fail', {}, { retries: 2 }), /down/);
  assert.equal(seen.length, 2);
  server.close();
});

test('bridge client rejects bad configuration', async () => {
  const client = new BridgeClient({ getConfig: () => ({ baseUrl: '', keyId: '', secret: '' }), logs: { warn: () => {} } });
  const result = await client.health();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'BRIDGE_NOT_CONFIGURED');
  assert.match(result.error, /غير مهيأ/);
});

test('bridge client sends guest_id for cart actions', async () => {
  const { server, seen } = createMockBridge();
  const port = await listen(server);
  const client = new BridgeClient({
    getConfig: () => ({ baseUrl: `http://127.0.0.1:${port}/bridge.php`, keyId: 'windows-1', secret: 'test-secret', retry: { attempts: 1 } }),
    logs: { warn: () => {} }
  });
  await client.getCart(123);
  await client.addToCart(123, 34, 2, 'أحمر', { options: { size: 'L' }, buy_now: true });
  assert.deepEqual(JSON.parse(seen[0].body), { guest_id: 123 });
  const added = JSON.parse(seen[1].body);
  assert.equal(added.guest_id, 123);
  assert.equal(added.product_id, 34);
  assert.equal(added.color, 'أحمر');
  assert.deepEqual(added.options, { size: 'L' });
  assert.equal(added.buy_now, true);
  server.close();
});
