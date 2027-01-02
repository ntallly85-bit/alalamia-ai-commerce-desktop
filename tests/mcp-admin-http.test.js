'use strict';
process.env.ALALAMIA_DISABLE_AUTO_BOOT = '1'; // supervisor boot timer must not fire after test DB close

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { start } = require('../src/backend');

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-mcp-http-'));
  process.env.ALALAMIA_ADMIN_PASSWORD = 'McpHttpTest1!';
  process.env.ALALAMIA_HOST = '127.0.0.1';
  const app = await start({ dataDir: dir, port: 0, backgroundEnabled: false });
  t.after(() => { app.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${app.address.port}`;
  const login = await app.services.auth.login('admin', 'McpHttpTest1!');
  const token = login.token;

  async function request(route, body) {
    const response = await fetch(base + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const data = await response.json();
    return { status: response.status, data: data.data, error: data.error };
  }
  async function send(text) {
    const response = await request('/api/ai/chat', { text });
    assert.equal(response.status, 200, JSON.stringify(response));
    return response.data;
  }

  const provider = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const payload = JSON.parse(body);
      const system = payload.messages?.[0]?.content || '';
      const user = payload.messages?.[1]?.content || '';
      let content;
      if (system.includes('محدد أدوات')) {
        content = user.includes('تخلّص')
          ? JSON.stringify({ tool: 'store_products_delete', arguments: {} })
          : JSON.stringify({ tool: 'store_products_search', arguments: { query: 'عسل' }, confidence: 0.9 });
      } else {
        content = 'رد محادثة عادي.';
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
  t.after(() => provider.close());
  app.services.admin.saveAiProvider({
    name: 'MCP test provider',
    type: 'openai_compatible',
    model: 'mcp-test',
    baseUrl: `http://127.0.0.1:${provider.address().port}/v1`,
    enabled: true
  });
  app.services.store.searchProducts = async ({ query, limit }) => ({
    total: 1,
    products: [{ id: 12, name: 'عسل سدر', price: 60, stock: 4 }],
    source: 'http-test',
    query,
    limit
  });
  return { app, request, send };
}

test('HTTP: admin chat executes a real MCP tool through the command center', async (t) => {
  const { app, send } = await setup(t);
  const response = await send('أي منتجات عسل متوفرة؟');
  assert.equal(response.state, 'completed_verified');
  assert.match(response.reply, /فهمت أنك تريد/);
  assert.match(response.reply, /store_products_search/);
  assert.match(response.reply, /عسل سدر/);

  const command = app.services.commandCenter.get(response.id);
  assert.ok(command);
  assert.equal(command.intent, 'capability:store.products.search');
  assert.equal(command.state, 'completed_verified');
  assert.equal(command.employeeId, 1);
  assert.equal(command.result.data.products[0].name, 'عسل سدر');
  assert.equal(command.result.data.query, 'عسل');
  assert.equal(command.result.data.source, 'جسر المتجر');
});

test('HTTP: an unregistered tool from the model is refused before any execution', async (t) => {
  const { app, send } = await setup(t);
  const response = await send('تخلّص من كل شيء في الكتالوج');
  assert.notEqual(response.state, 'completed_verified');
  assert.match(response.reply, /غير مسجلة/);
  assert.equal(app.services.commandCenter.list().length, 0);
});
