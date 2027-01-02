'use strict';
process.env.ALALAMIA_DISABLE_AUTO_BOOT = '1'; // supervisor boot timer must not fire after test DB close

// يضمن أن مسارات عملاء/مبيعات المتجر الحقيقية مسجّلة فعلاً (401 لا 404)، لأن 404 يعني خادمًا قديمًا.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { start } = require('../src/backend');

let app;
let base;
let token;

async function call(route, options = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  const res = await fetch(`${base}${route}`, { method: options.method || 'GET', headers, body: options.body ? JSON.stringify(options.body) : undefined });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

test.before(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-store-routes-'));
  process.env.ALALAMIA_ADMIN_PASSWORD = 'StoreRoutesPass1!';
  app = await start({ dataDir, port: 0, backgroundEnabled: false });
  base = `http://127.0.0.1:${app.address.port}`;
  const login = await call('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'StoreRoutesPass1!' } });
  token = login.json.data.token;
});

test.after(() => { app?.stop(); });

test('المسارات الجديدة تتطلب تسجيل دخول ولا تُرجع 404', async () => {
  for (const route of ['/api/store/customers', '/api/store/customers/summary', '/api/store/sales/summary?days=30']) {
    const res = await call(route);
    assert.equal(res.status, 401, `${route} يطلب مصادقة`);
    assert.equal(res.json.error.code, 'UNAUTHORIZED');
    assert.notEqual(res.json.error.code, 'NOT_FOUND', `${route} مسار مسجّل`);
  }
});

test('مع تسجيل الدخول يعطي خطأ جسر واضحًا لا 404', async () => {
  for (const route of ['/api/store/customers', '/api/store/customers/summary', '/api/store/sales/summary?days=30']) {
    const res = await call(route, { token });
    assert.notEqual(res.status, 404, `${route} ليس مسارًا مفقودًا`);
    assert.notEqual(res.json.error?.code, 'NOT_FOUND', `${route} مسجّل`);
    assert.ok([200, 502, 503].includes(res.status), `${route} حالة متوقعة: ${res.status}`);
  }
});
