'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Database } = require('../src/backend/db');
const { createStoreOrdersService } = require('../src/backend/services/store-orders');
const dashboard = fs.readFileSync(path.join(__dirname, '../src/dashboard/app.js'), 'utf8');

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-orders-'));
  const db = await new Database(dir).init();
  const store = { orders: [], async listOrders() { return { orders: this.orders, total: this.orders.length, source: 'fixture' }; }, async getOrderDetails({ orderId }) { return { id: orderId, status: 'processing', customer: { name: 'عميل اختبار', phone: '0501234567' }, items: [{ name: 'منتج اختبار', quantity: 2 }] }; }, async updateOrderStatus({ orderId, status }) { return { order_id: orderId, status }; } };
  const service = createStoreOrdersService({ db, store, logs: { info() {}, warn() {} } });
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { db, store, service };
}

test('initial sync imports existing orders without treating history as new alerts', async (t) => {
  const f = await fixture(t);
  f.store.orders = [{ id: 101, customer_id: 7, status: 'processing', payment_status: 'paid', amount: 150, created_at: new Date().toISOString() }];
  const result = await f.service.sync();
  assert.equal(result.items.length, 1);
  assert.deepEqual(result.newOrders, []);
  assert.equal(result.items[0].source.customer_id, 7);
  assert.equal(result.source, 'fixture');
  assert.ok(f.service.status().last_success_at);
});

test('later sync reports only newly seen IDs, updates cache idempotently and marks read', async (t) => {
  const f = await fixture(t);
  f.store.orders = [{ id: 101, status: 'processing', amount: 150, created_at: new Date().toISOString() }];
  await f.service.sync();
  f.store.orders = [
    { id: 101, status: 'completed', amount: 150, created_at: new Date().toISOString() },
    { id: 102, status: 'pending', payment_status: 'unpaid', amount: 50, customer_id: 9, created_at: new Date().toISOString() }
  ];
  const result = await f.service.sync();
  assert.deepEqual(result.newOrders.map((row) => row.id), [102]);
  assert.equal(result.items.length, 2);
  assert.equal(f.service.get(101).status, 'completed');
  assert.equal(f.service.get(102).source.customer_id, 9);
  f.service.markRead(102);
  assert.equal(f.service.get(102).is_read, true);
  assert.equal(f.service.list({ unreadOnly: true }).total, 0);
  const repeated = await f.service.sync();
  assert.deepEqual(repeated.newOrders, []);
  assert.equal(f.db.get('SELECT COUNT(*) AS n FROM store_orders').n, 2);
});

test('sync failure preserves cached data and reports a sync error without exposing secrets', async (t) => {
  const f = await fixture(t);
  f.store.orders = [{ id: 201, status: 'pending', created_at: new Date().toISOString() }];
  await f.service.sync();
  f.store.listOrders = async () => { throw Object.assign(new Error('network down'), { code: 'UPSTREAM_UNAVAILABLE' }); };
  await assert.rejects(f.service.sync(), /network down/);
  assert.equal(f.service.list().total, 1);
  assert.equal(f.service.status().last_error, 'UPSTREAM_UNAVAILABLE');
});

test('detail refresh persists customer name, phone and items; status update validates and updates cache', async (t) => {
  const f = await fixture(t);
  f.store.orders = [{ id: 303, status: 'pending', amount: 100, created_at: new Date().toISOString() }];
  await f.service.sync();
  const detailed = await f.service.refreshDetails(303);
  assert.equal(detailed.source.customer.name, 'عميل اختبار');
  assert.equal(detailed.source.customer.phone, '0501234567');
  assert.equal(detailed.source.items[0].name, 'منتج اختبار');
  const updated = await f.service.updateStatus(303, 'completed', 1);
  assert.equal(updated.status, 'completed');
  assert.equal(updated.remote.status, 'completed');
  f.store.updateOrderStatus = async () => { throw Object.assign(new Error('bridge unavailable'), { code: 'UPSTREAM_UNAVAILABLE' }); };
  await assert.rejects(f.service.updateStatus(303, 'failed', 1), /bridge unavailable/);
  assert.equal(f.service.get(303).status, 'completed');
  await assert.rejects(f.service.updateStatus(303, 'made-up', 1), { code: 'INVALID_ORDER_STATUS' });
});

test('local order list supports offset pagination and reports remaining rows', async (t) => {
  const f = await fixture(t);
  const created_at = new Date().toISOString();
  f.store.orders = [401, 402, 403].map((id) => ({ id, status: 'pending', created_at }));
  await f.service.sync({ limit: 50 });
  const first = f.service.list({ limit: 2, offset: 0 });
  const second = f.service.list({ limit: 2, offset: 2 });
  assert.equal(first.items.length, 2);
  assert.equal(first.hasMore, true);
  assert.equal(second.items.length, 1);
  assert.equal(second.hasMore, false);
});

test('dashboard connects new-order results to local sound, details modal and minute polling', () => {
  assert.match(dashboard, /function playNewOrderSound\(\)/);
  assert.match(dashboard, /window\.AudioContext \|\| window\.webkitAudioContext/);
  assert.match(dashboard, /function showNewOrderModal\(/);
  assert.match(dashboard, /data-open-order=/);
  assert.match(dashboard, /orderCustomerPhone/);
  assert.match(dashboard, /store\.manage/);
  assert.match(dashboard, /\/status`/);
  assert.match(dashboard, /if \(notify && result\.newOrders\?\.length\)/);
  assert.match(dashboard, /S\.ordersPollTimer = setInterval\([\s\S]*?60000\)/);
});
