'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const crypto = require('crypto');
const { OpsBridgeClient, deriveOpsBaseUrl } = require('../src/store-integration/ops-bridge-client');

function createMockOpsBridge() {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const action = url.searchParams.get('action');
      const canonical = ['ALAMIA1', 'POST', action, 'v1', req.headers['x-alamia-timestamp'], req.headers['x-alamia-nonce'], crypto.createHash('sha256').update(body).digest('hex')].join('\n');
      const expected = crypto.createHmac('sha256', 'ops-secret').update(canonical).digest('hex');
      seen.push({ action, body, signature: req.headers['x-alamia-signature'] });
      if (expected !== req.headers['x-alamia-signature']) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: { code: 'UNAUTHORIZED', message: 'bad signature' } }));
      }
      if (action === 'ops.inventory.stats') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: { code: 'OPS_ERROR', message: 'ops unavailable' } }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, data: { action, echo: JSON.parse(body) } }));
    });
  });
  return { server, seen };
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

test('deriveOpsBaseUrl replaces the existing bridge filename', () => {
  assert.equal(deriveOpsBaseUrl('https://alalamia.shop/ai-agent-bridge.php'), 'https://alalamia.shop/ops-bridge.php');
  assert.equal(deriveOpsBaseUrl('https://alalamia.shop/bridge.php'), 'https://alalamia.shop/ops-bridge.php');
  assert.equal(deriveOpsBaseUrl('https://alalamia.shop/'), 'https://alalamia.shop/ops-bridge.php');
});

test('ops bridge client signs snapshot requests and returns data', async () => {
  const { server, seen } = createMockOpsBridge();
  const port = await listen(server);
  const client = new OpsBridgeClient({
    getConfig: () => ({ baseUrl: `http://127.0.0.1:${port}/ops-bridge.php`, keyId: 'windows-1', secret: 'ops-secret' }),
    logs: { warn: () => {} }
  });
  const result = await client.snapshot();
  assert.equal(result.action, 'ops.inventory.snapshot');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].action, 'ops.inventory.snapshot');
  server.close();
});

test('ops bridge client reports upstream errors', async () => {
  const { server } = createMockOpsBridge();
  const port = await listen(server);
  const client = new OpsBridgeClient({
    getConfig: () => ({ baseUrl: `http://127.0.0.1:${port}/ops-bridge.php`, keyId: 'windows-1', secret: 'ops-secret' }),
    logs: { warn: () => {} }
  });
  await assert.rejects(() => client.stats(), /ops unavailable/);
  server.close();
});

test('ops bridge client rejects missing configuration', () => {
  const client = new OpsBridgeClient({ getConfig: () => ({ baseUrl: '', keyId: '', secret: '' }), logs: { warn: () => {} } });
  assert.throws(() => client.config(), /غير مهيأ/);
});
