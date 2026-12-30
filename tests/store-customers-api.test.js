'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { start } = require('../src/backend');

const received = [];
let fakeBridge;
let app;
let token;

test.before(async () => {
  fakeBridge = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      received.push({ url: req.url, body });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        ok: true,
        data: {
          recipients: [{
            customer_key: 'user:1',
            customer_id: 1,
            name: 'عميل المتجر',
            phone: '0501234567',
            is_guest: false,
            orders_count: 2,
            total_spent: 200,
            last_order_at: '2026-12-20T10:00:00.000Z',
            provenance: { source_system: 'Laravel', source_reference: 'users/1', data_status: 'verified', fetched_at: '2026-12-20T10:00:00.000Z' }
          }],
          summary: { total_matching: 1, dataStatus: { verified: 1 } },
          pagination: { page: 1, pageSize: 300, total: 1, pages: 1 },
          source: 'Laravel users/orders'
        },
        meta: {},
        correlation_id: 'test'
      }));
    });
  });
  await new Promise((resolve) => fakeBridge.listen(0, '127.0.0.1', resolve));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-store-cust-api-'));
  process.env.ALALAMIA_ADMIN_PASSWORD = 'StoreCustPass1!';
  app = await start({ dataDir, port: 0 });

  const login = await fetch(`http://127.0.0.1:${app.address.port}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'StoreCustPass1!' })
  }).then((res) => res.json());
  token = login.data.token;

  const saved = await fetch(`http://127.0.0.1:${app.address.port}/api/settings/connection`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      baseUrl: `http://127.0.0.1:${fakeBridge.address().port}/bridge.php`,
      keyId: 'windows-1',
      secret: 'test-secret-value-with-padding-1234'
    })
  });
  assert.equal(saved.status, 200);
});

test.after(async () => {
  app?.stop();
  await new Promise((resolve) => fakeBridge.close(resolve));
});

function call(method, url, body) {
  return fetch(`http://127.0.0.1:${app.address.port}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body ? JSON.stringify(body) : undefined
  }).then(async (res) => ({ status: res.status, json: await res.json() }));
}

test('store customers API syncs from the bridge and lists cached rows', async () => {
  received.length = 0;
  const sync = await call('POST', '/api/store/customers/sync', { pageSize: 300 });
  assert.equal(sync.status, 200);
  assert.equal(sync.json.data.count, 1);
  assert.equal(sync.json.data.complete, true);

  const audienceCall = received.find((item) => item.url.includes('action=crm.audience.query'));
  assert.ok(audienceCall, 'bridge received crm.audience.query');
  assert.match(audienceCall.body, /"mode":"all"/);

  const list = await call('GET', '/api/store/customers');
  assert.equal(list.status, 200);
  assert.equal(list.json.data.total, 1);
  assert.equal(list.json.data.items[0].name, 'عميل المتجر');
  assert.equal(list.json.data.items[0].phone, '+967501234567');
  assert.equal(list.json.data.source, 'Laravel (crm.audience.query)');

  const status = await call('GET', '/api/store/customers/status');
  assert.equal(status.status, 200);
  assert.equal(status.json.data.count, 1);
  assert.equal(status.json.data.lastSync.complete, true);
});

test('store customers API search filters cached rows', async () => {
  const found = await call('GET', `/api/store/customers?q=${encodeURIComponent('المتجر')}`);
  assert.equal(found.status, 200);
  assert.equal(found.json.data.total, 1);

  const missing = await call('GET', '/api/store/customers?q=zzzz');
  assert.equal(missing.status, 200);
  assert.equal(missing.json.data.total, 0);
});
