'use strict';

// Exercises the standalone STDIO entrypoint the way MCP Inspector does: spawn the
// script, speak MCP over stdin/stdout, discover and call the tool, then shut down.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const ROOT = path.join(__dirname, '..');
const SECRET = 'stdio-secret-1234567890';
const KEY_ID = 'windows-1';
const PRODUCTS = [{ id: 31, name: 'عسل جبلي فاخر', price: 210, current_stock: 4 }];

function startBridge() {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const action = new URL(req.url, 'http://127.0.0.1').searchParams.get('action');
      const bodyHash = crypto.createHash('sha256').update(body).digest('hex');
      const canonical = ['ALAMIA1', 'POST', action, 'v1', req.headers['x-alamia-timestamp'], req.headers['x-alamia-nonce'], bodyHash].join('\n');
      const expected = crypto.createHmac('sha256', SECRET).update(canonical).digest('hex');
      const send = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
      if (req.headers['x-alamia-key-id'] !== KEY_ID || req.headers['x-alamia-signature'] !== expected) {
        return send(401, { ok: false, error: { code: 'UNAUTHORIZED', message: 'توقيع غير صالح' } });
      }
      const payload = body ? JSON.parse(body) : {};
      const found = PRODUCTS.filter((product) => product.name.includes(String(payload.query || '')));
      return send(200, { ok: true, data: { total: found.length, products: found } });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

test('MCP STDIO: a spawned server discovers and executes store_products_search', async (t) => {
  const bridge = await startBridge();
  t.after(() => new Promise((resolve) => bridge.server.close(resolve)));

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, 'scripts', 'mcp-server.js')],
    env: {
      ...process.env,
      ALALAMIA_BRIDGE_URL: `http://127.0.0.1:${bridge.port}/ai-agent-bridge.php`,
      ALALAMIA_BRIDGE_KEY_ID: KEY_ID,
      ALALAMIA_BRIDGE_SECRET: SECRET,
      ALALAMIA_BRIDGE_TIMEOUT_MS: '3000',
      ALALAMIA_BRIDGE_RETRY_ATTEMPTS: '1'
    },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'stdio-test', version: '0.0.1' }, { capabilities: {} });
  t.after(() => client.close());
  await client.connect(transport);

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name), ['store_products_search', 'store_products_get', 'store_products_low_stock', 'inventory_check', 'store_products_sales', 'store_orders_today', 'store_orders_get', 'store_sales_summary', 'finance_profit_summary', 'composite_low_stock_report']);

  const result = await client.callTool({ name: 'store_products_search', arguments: { query: 'عسل', limit: 5 } });
  assert.notEqual(result.isError, true);
  const body = JSON.parse(result.content[0].text);
  assert.equal(body.ok, true);
  assert.deepEqual(body.result.products, PRODUCTS);
});
