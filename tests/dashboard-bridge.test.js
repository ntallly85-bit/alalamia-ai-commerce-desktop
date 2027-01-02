'use strict';
process.env.ALALAMIA_DISABLE_AUTO_BOOT = '1'; // supervisor boot timer must not fire after test DB close

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { start } = require('../src/backend');
const { queryParams } = require('../src/backend/server');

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
      res.end(JSON.stringify({ ok: true, data: { products: [], total: 0 }, meta: {}, correlation_id: 'test' }));
    });
  });
  await new Promise((resolve) => fakeBridge.listen(0, '127.0.0.1', resolve));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-dash-'));
  process.env.ALALAMIA_ADMIN_PASSWORD = 'DashPass1!';
  app = await start({ dataDir, port: 0 });

  const login = await fetch(`http://127.0.0.1:${app.address.port}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'DashPass1!' })
  }).then((res) => res.json());
  token = login.data.token;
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

test('query context supports property and URLSearchParams access', () => {
  const params = queryParams(new URLSearchParams('q=عباية&limit=3&q=ثاني'));
  assert.equal(params.q, 'عباية');
  assert.equal(params.get('q'), 'عباية');
  assert.equal(Number(params.limit), 3);
  assert.equal(params.get('missing'), null);
});

test('pasted secret and key id are trimmed before storage', async () => {
  const saved = await call('PUT', '/api/settings/connection', {
    baseUrl: `  http://127.0.0.1:${fakeBridge.address().port}/bridge.php  `,
    keyId: '  windows-1  ',
    secret: '  test-secret-value-with-padding-1234\n'
  });
  assert.equal(saved.status, 200);
  const settings = app.services.admin.getConnectionSettings();
  assert.equal(settings.baseUrl, `http://127.0.0.1:${fakeBridge.address().port}/bridge.php`);
  assert.equal(settings.keyId, 'windows-1');
  assert.equal(app.services.admin.getStoreSecret(), 'test-secret-value-with-padding-1234');
});

test('dashboard search forwards q and limit to the store bridge', async () => {
  received.length = 0;
  const search = await call('GET', `/api/store/products/search?q=${encodeURIComponent('عباية')}&limit=3`);
  assert.equal(search.status, 200);
  const searchCall = received.find((item) => item.url.includes('action=products.search'));
  assert.ok(searchCall, 'bridge received products.search');
  assert.match(searchCall.body, /عباية/);
  assert.match(searchCall.body, /"limit":3/);
});

test('dashboard brands and vendors forward their filters', async () => {
  received.length = 0;
  const brands = await call('GET', `/api/store/brands?q=${encodeURIComponent('نايك')}&limit=5`);
  assert.equal(brands.status, 200);
  const brandsCall = received.find((item) => item.url.includes('action=catalog.brands'));
  assert.ok(brandsCall, 'bridge received catalog.brands');
  assert.match(brandsCall.body, /نايك/);

  received.length = 0;
  const vendors = await call('GET', `/api/store/vendors?q=${encodeURIComponent('متجر')}&limit=4`);
  assert.equal(vendors.status, 200);
  const vendorsCall = received.find((item) => item.url.includes('action=catalog.vendors'));
  assert.ok(vendorsCall, 'bridge received catalog.vendors');
  assert.match(vendorsCall.body, /متجر/);
});
