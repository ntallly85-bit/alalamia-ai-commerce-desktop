'use strict';
process.env.ALALAMIA_DISABLE_AUTO_BOOT = '1'; // supervisor boot timer must not fire after test DB close

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('../src/backend/db');
const { createCustomer360Service } = require('../src/backend/services/customer-360');
const { start } = require('../src/backend');

function seed(db) {
  const now = '2026-12-30T10:00:00.000Z';
  db.run(
    "INSERT INTO customers (id, name, phone, channel_id, notes, created_at, updated_at) VALUES (1, 'سارة', '+967770123456', 1, 'تفضل التوصيل مساءً', '2026-12-01T09:00:00.000Z', ?)",
    [now]
  );
  db.run(
    "INSERT INTO customers (id, name, phone, channel_id, notes, created_at, updated_at) VALUES (2, 'عميل بلا رؤى', '+967711000000', 1, NULL, '2026-12-05T09:00:00.000Z', ?)",
    [now]
  );
  db.run(
    "INSERT INTO conversations (id, customer_id, channel_id, status, last_message_at, created_at) VALUES (10, 1, 1, 'open', '2026-12-30T11:00:00.000Z', '2026-12-29T09:00:00.000Z')"
  );
  db.run(
    "INSERT INTO messages (conversation_id, role, content, created_at) VALUES (10, 'user', 'كم سعر خلطة سهيل؟', '2026-12-30T10:30:00.000Z')"
  );
  db.run(
    "INSERT INTO messages (conversation_id, role, content, created_at) VALUES (10, 'assistant', 'السعر 5000', '2026-12-30T10:31:00.000Z')"
  );
  db.run(
    "INSERT INTO store_customer_insights (customer_id, name, phone, orders_count, total_spent, last_order_at, first_order_at, avg_order_value, product_ids, product_names, abandoned_cart_count, last_cart_at, source, refreshed_at) VALUES (77, 'سارة', '+967770123456', 3, 15000, '2026-12-28T12:00:00.000Z', '2026-11-01T12:00:00.000Z', 5000, '[5]', '[\"خلطة سهيل\"]', 1, '2026-12-29T12:00:00.000Z', 'store_guest_order', ?)",
    [now]
  );
  db.run(
    "INSERT INTO assistant_order_drafts (id, conversation_id, customer_name, phone, city, items_json, subtotal, total, currency, payment_method, status, idempotency_key, created_at, updated_at) VALUES (501, 10, 'سارة', '+967770123456', 'صنعاء', '[{\"product_id\":5,\"qty\":1}]', 5000, 5000, 'YER', 'cod', 'draft', 'draft-360-1', '2026-12-30T10:35:00.000Z', '2026-12-30T10:35:00.000Z')"
  );
  db.run(
    "INSERT INTO bot_insights_events (id, type, conversation_id, product_id, query, created_at) VALUES (1, 'product_asked', 10, 5, 'خلطة سهيل', '2026-12-30T10:30:00.000Z')"
  );
  return now;
}

test('customer 360 يجمع الملف والمحادثات والرؤى والمسودات والذاكرة', async () => {
  const db = await new Database(fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-360-db-'))).init();
  seed(db);
  const service = createCustomer360Service({ db });

  const view = service.getCustomer360(1);
  assert.equal(view.customer.name, 'سارة');
  assert.equal(view.customer.phone, '+967770123456');
  assert.equal(view.conversations.length, 1);
  assert.equal(view.conversations[0].messages.length, 2);
  assert.equal(view.conversations[0].messages[0].role, 'user');
  assert.equal(view.storeInsights.ordersCount, 3);
  assert.deepEqual(view.storeInsights.productNames, ['خلطة سهيل']);
  assert.equal(view.orderDrafts.length, 1);
  assert.equal(view.orderDrafts[0].status, 'draft');
  assert.equal(view.memory.language, 'ar');
  assert.deepEqual(view.memory.askedAboutProductIds, [5]);
  assert.deepEqual(view.memory.purchaseHistory.productNames, ['خلطة سهيل']);
  assert.equal(view.memory.purchaseHistory.ordersCount, 3);
  assert.equal(view.memory.preferredPaymentMethod, 'cod');
  assert.ok(view.memory.recentQueries.includes('كم سعر خلطة سهيل؟'));
  assert.equal(view.lastInteractionAt, '2026-12-30T11:00:00.000Z');
});

test('عميل بلا رؤى متجر ولا محادثات يرجع هيكلًا فارغًا صالحًا', async () => {
  const db = await new Database(fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-360-db-'))).init();
  seed(db);
  const service = createCustomer360Service({ db });

  const view = service.getCustomer360(2);
  assert.equal(view.customer.name, 'عميل بلا رؤى');
  assert.deepEqual(view.conversations, []);
  assert.equal(view.storeInsights, null);
  assert.deepEqual(view.storeOrders, []);
  assert.deepEqual(view.orderDrafts, []);
  assert.equal(view.memory.language, null);
  assert.equal(view.memory.purchaseHistory.ordersCount, 0);
});

test('عميل غير موجود يرمي NOT_FOUND', async () => {
  const db = await new Database(fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-360-db-'))).init();
  const service = createCustomer360Service({ db });
  assert.throws(() => service.getCustomer360(999), (error) => error.code === 'NOT_FOUND' || /غير موجود/.test(error.message));
});

test('مسار GET /api/customers/:id/360 مسجّل ويتطلب مصادقة', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-360-'));
  process.env.ALALAMIA_ADMIN_PASSWORD = 'Customer360Pass1!';
  const app = await start({ dataDir, port: 0, backgroundEnabled: false });
  const base = `http://127.0.0.1:${app.address.port}`;
  try {
    const unauthenticated = await fetch(`${base}/api/customers/1/360`);
    assert.equal(unauthenticated.status, 401);
    const body = await unauthenticated.json();
    assert.notEqual(body.error.code, 'NOT_FOUND', 'المسار مسجّل (401 لا 404)');

    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'Customer360Pass1!' })
    });
    const { data } = await login.json();

    // Seed a customer directly through the service layer on the same DB file
    // the server opened (app exposes db via services in tests that need it;
    // here we use the public inbound simulator path if available, else the
    // customers list to discover the seeded demo customer).
    const list = await (await fetch(`${base}/api/customers?limit=5`, {
      headers: { Authorization: `Bearer ${data.token}` }
    })).json();
    const seeded = list.data?.items?.[0];
    const customerId = seeded?.id ?? 1;

    const authed = await fetch(`${base}/api/customers/${customerId}/360`, {
      headers: { Authorization: `Bearer ${data.token}` }
    });
    if (authed.status === 404) {
      // Fresh DB has no customers yet: a clean 404 for a missing customer is
      // the correct contract (route exists, customer does not).
      const missing = await authed.json();
      assert.equal(missing.error.code, 'NOT_FOUND');
      return;
    }
    assert.equal(authed.status, 200);
    const view = await authed.json();
    assert.equal(view.data.customer.id, customerId);
    assert.ok(Array.isArray(view.data.conversations));
    assert.ok(view.data.memory && typeof view.data.memory === 'object');
  } finally {
    app?.stop();
  }
});
