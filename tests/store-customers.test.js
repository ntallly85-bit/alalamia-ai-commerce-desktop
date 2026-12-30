'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('../src/backend/db');
const { createStoreCustomersService } = require('../src/backend/services/store-customers');

async function setup(responses) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-store-customers-'));
  const db = await new Database(dir).init();
  let index = 0;
  const calls = [];
  const store = {
    async audienceQuery(payload) {
      calls.push(payload);
      const value = responses[Math.min(index, responses.length - 1)];
      index += 1;
      return value;
    }
  };
  const service = createStoreCustomersService({ db, store, logs: { info() {}, warn() {} } });
  return { db, service, calls, dir };
}

function recipient(key, id, name, phone, { isGuest = false, orders = 1, spent = 50 } = {}) {
  return {
    customer_key: key,
    customer_id: id,
    name,
    phone,
    is_guest: isGuest,
    orders_count: orders,
    total_spent: spent,
    last_order_at: '2026-12-20T10:00:00.000Z',
    first_order_at: '2026-01-01T10:00:00.000Z',
    avg_order_value: orders ? spent / orders : 0,
    abandoned_cart_count: 0,
    provenance: { source_system: 'Laravel', source_reference: isGuest ? 'orders.guest_shipping_address' : `users/${id}`, data_status: 'verified', fetched_at: '2026-12-20T10:00:00.000Z' }
  };
}

test('store customer sync caches normalized rows, dedupes and lists them', async () => {
  const { db, service } = await setup([
    {
      source: 'Laravel users/orders',
      generated_at: '2026-12-20T10:00:00.000Z',
      recipients: [
        recipient('user:1', 1, 'عميل مسجل', '0501234567', { orders: 3, spent: 350 }),
        recipient('guest:+967777000111', null, 'ضيف', '+967777000111', { isGuest: true, orders: 1, spent: 80 }),
        recipient('user:1', 1, 'عميل مسجل', '+967501234567', { orders: 3, spent: 350 })
      ],
      summary: { total_matching: 2 },
      pagination: { page: 1, pageSize: 2, total: 2 }
    }
  ]);
  const result = await service.sync({ pageSize: 2 });
  assert.equal(result.complete, true);
  assert.equal(result.fetched, 2);
  assert.equal(result.duplicates, 1);

  const listed = service.list();
  assert.equal(listed.total, 2);
  assert.equal(listed.items[0].name, 'عميل مسجل');
  assert.equal(listed.items[0].phone, '+967501234567');
  assert.equal(listed.items[0].totalSpent, 350);
  assert.equal(listed.items[0].dataStatus, 'verified');
  assert.equal(listed.items[1].isGuest, true);
  assert.equal(service.status().count, 2);
  assert.equal(service.status().guests, 1);
  assert.equal(service.status().registered, 1);
  db.close();
});

test('store customer sync prunes stale rows only after a complete pass', async () => {
  const { db, service } = await setup([
    { recipients: [recipient('user:1', 1, 'قديم', '0500000001')], summary: { total_matching: 1 } },
    {
      recipients: [recipient('user:2', 2, 'جزئي أ', '0500000002'), recipient('user:3', 3, 'جزئي ب', '0500000003')],
      summary: { total_matching: 100 }
    },
    {
      recipients: [recipient('user:2', 2, 'جزئي أ', '0500000002'), recipient('user:3', 3, 'جزئي ب', '0500000003')],
      summary: { total_matching: 2 }
    }
  ]);
  await service.sync({ pageSize: 10 });
  assert.equal(service.list().total, 1);

  const partial = await service.sync({ pageSize: 2, maxPages: 1 });
  assert.equal(partial.complete, false);
  assert.equal(service.list().total, 3);

  const complete = await service.sync({ pageSize: 10 });
  assert.equal(complete.complete, true);
  assert.equal(service.list().total, 2);
  assert.deepEqual(service.list().items.map((item) => item.name), ['جزئي أ', 'جزئي ب']);
  db.close();
});

test('store customer list searches by name or phone', async () => {
  const { db, service } = await setup([
    {
      recipients: [
        recipient('user:1', 1, 'أحمد', '0501111111'),
        recipient('user:2', 2, 'سارة', '0502222222')
      ],
      summary: { total_matching: 2 }
    }
  ]);
  await service.sync({ pageSize: 10 });
  assert.deepEqual(service.list({ q: 'سارة' }).items.map((item) => item.name), ['سارة']);
  assert.deepEqual(service.list({ q: '2222' }).items.map((item) => item.name), ['سارة']);
  db.close();
});
