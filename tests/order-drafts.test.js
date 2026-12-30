'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Database } = require('../src/backend/db');
const { createOrderDraftsService } = require('../src/backend/services/order-drafts');
const { createToolExecutor } = require('../src/ai-engine/tools');

async function makeEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alalamia-drafts-'));
  const db = await new Database(dir, { forceSqlJs: true }).init();
  const catalog = {
    10: { id: 10, name: 'شاحن أصلي', price: 5000, stock: 5, currency: 'YER' },
    20: { id: 20, name: 'سماعة', price: 12000, stock: 1, currency: 'YER' }
  };
  const store = {
    async getProduct(id) { return catalog[id] || null; },
    async getCheckoutLink() { return { checkout_url: 'https://alalamia.shop/checkout/mock' }; }
  };
  const orderDrafts = createOrderDraftsService({ db, store, logs: null });
  return {
    db,
    store,
    orderDrafts,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('creates draft with live calculated totals, blocks duplicate idempotency_key, enforces explicit confirm', async () => {
  const env = await makeEnv();
  try {
    const res = await env.orderDrafts.startOrUpdateDraft({
      conversationId: 1,
      customerName: 'خالد',
      customerPhone: '967770001234',
      city: 'صنعاء',
      district: 'السبعين',
      address: 'شارع حدة',
      idempotencyKey: 'idem-001',
      items: [{ product_id: 10, quantity: 2 }, { product_id: 20, quantity: 1 }]
    });
    assert.equal(res.duplicate, false);
    assert.equal(res.draft.subtotal, 22000);
    assert.equal(res.draft.total, 22000);
    assert.equal(res.draft.status, 'awaiting_confirmation');
    assert.equal(res.draft.checkoutUrl, 'https://alalamia.shop/checkout/mock');
    assert.match(res.summary, /22000/);

    // نفس idempotency_key لا يُنشئ نسخة ثانية
    const dup = await env.orderDrafts.startOrUpdateDraft({
      conversationId: 1,
      customerPhone: '967770001234',
      idempotencyKey: 'idem-001',
      items: [{ product_id: 10, quantity: 2 }]
    });
    assert.equal(dup.duplicate, true);
    assert.equal(dup.draft.id, res.draft.id);

    // منع التأكيد بدون confirmed=true
    assert.throws(() => env.orderDrafts.confirmDraft({ draftId: res.draft.id, confirmed: false }));

    // تأكيد صريح ثم اعتماد وإلغاء مسودة أخرى
    const confirmed = env.orderDrafts.confirmDraft({ draftId: res.draft.id, confirmed: true });
    assert.equal(confirmed.draft.status, 'confirmed');
    const approved = env.orderDrafts.approve(res.draft.id, 7);
    assert.equal(approved.status, 'approved');
  } finally {
    env.cleanup();
  }
});

test('rejects invalid phone, out-of-stock quantity, electronic payment, and enforces open draft limit', async () => {
  const env = await makeEnv();
  try {
    await assert.rejects(() => env.orderDrafts.startOrUpdateDraft({ customerPhone: '123', items: [{ product_id: 10, quantity: 1 }] }));
    await assert.rejects(() => env.orderDrafts.startOrUpdateDraft({ customerPhone: '967770009999', paymentMethod: 'credit_card', items: [{ product_id: 10, quantity: 1 }] }));
    await assert.rejects(() => env.orderDrafts.startOrUpdateDraft({ customerPhone: '967770009999', items: [{ product_id: 20, quantity: 3 }] }));

    // إنشاء 3 مسودات مفتوحة بنجاح ثم رفض الرابعة
    for (let i = 1; i <= 3; i += 1) {
      await env.orderDrafts.startOrUpdateDraft({
        customerPhone: '967770008888',
        idempotencyKey: `limit-${i}`,
        items: [{ product_id: 10, quantity: 1 }]
      });
    }
    await assert.rejects(() => env.orderDrafts.startOrUpdateDraft({
      customerPhone: '967770008888',
      idempotencyKey: 'limit-4',
      items: [{ product_id: 10, quantity: 1 }]
    }));

    const insights = env.orderDrafts.getInsights(30);
    assert.ok(insights.byType.some((r) => r.event_type === 'out_of_stock'));
    assert.ok(insights.byType.some((r) => r.event_type === 'draft_created'));
  } finally {
    env.cleanup();
  }
});

test('AI tools execute start_or_update_order_draft, confirm_order_draft, and record_restock_interest', async () => {
  const env = await makeEnv();
  try {
    const exec = createToolExecutor({
      store: env.store,
      messaging: {},
      conversationId: 55,
      customerPhone: '967770007777',
      orderDrafts: env.orderDrafts
    });
    const created = await exec('start_or_update_order_draft', {
      customer_name: 'منى',
      customer_phone: '967770007777',
      city: 'عدن',
      items: [{ product_id: 10, quantity: 1 }]
    });
    assert.equal(created.draft.total, 5000);
    const confirmed = await exec('confirm_order_draft', { draft_id: created.draft.id, confirmed: true });
    assert.equal(confirmed.draft.status, 'confirmed');
    const restock = await exec('record_restock_interest', { product_id: 20, query: 'سماعة سوداء' });
    assert.equal(restock.status, 'recorded');
  } finally {
    env.cleanup();
  }
});
